# Admin Live Agent Run Control — Design

Date: 2026-12-10
Status: Accepted
Branch: `feat/admin-agent-session-state`

## Problem

Admins have no single place to see which agent sessions are executing right now and no way to
intervene when a run misbehaves. Historical usage exists (`/agents/stats`), but it is aggregated
after the fact. What is missing is live operational state: who is running, on which agent, notebook
and model, for how long, with how many tokens spent, and one control: stop the current run.

The panel must not expose chat content, prompts, tool arguments, SQL, or message bodies. Only
identifying titles and counters.

## Non-goals

- No transcripts, message previews, prompts, tool arguments, or cell/query content.
- No durable per-run history table. Hourly stats already cover historical usage; a run history can
  be a later feature on top of the same lifecycle hooks.
- No per-tool kill switch. Cancellation is cooperative at the engine's next context check.
- No new deployment dependency or configuration: the existing Redis and Postgres are reused.
- No CLI subcommands in v1. The HTTP API is the surface; a `aether agents runs list|stop`
  addition can follow without touching the backend.

## Why the current state cannot answer this

- `agent_sessions` persists sessions, but its `ended_at` is informational and nothing derives
  "running" from it.
- Running state is per pod: the WebSocket handler keeps a `processing` bool per connection and the
  server keeps `sessionCancels` in memory; the REST `POST /sessions/{id}/messages` path starts its
  own goroutine with no shared marker.
- Redis session stream keys are 2-hour replay buffers, not liveness indicators.

A multi-replica deployment therefore needs an explicit run registry and a cross-replica cancel
signal.

## Decision

**Redis run registry with a heartbeat, plus a pub/sub cancel bus.** Considered alternatives:

- **Derive from existing state** (local map, warm stream, `ended_at`): cheapest, but local-only,
  no start time, no waiting states, and the stream buffer would report finished runs for two hours.
- **Postgres `agent_runs` table**: durable and queryable, but a heartbeat UPDATE per live run
  (write amplification), a sweeper for abandoned rows, and `LISTEN/NOTIFY` for cancellation. The
  durability buys nothing that hourly stats do not already provide today.
- **Redis registry (chosen)**: keys expire on their own when a pod dies, listing is one SCAN plus
  one enrichment query, and cancellation rides the same Redis instance as the session streams.

## Architecture

### Single choke point

`agent.Engine.ProcessMessage` is the only entry point for top-level turns (WebSocket and REST both
call it). Registration therefore lives in the engine, not in the two HTTP handlers, so every caller
is tracked by construction.

On entry, after the session and agent rows are loaded, the engine:

1. Derives a cancelable child context (`context.WithCancel(ctx)`) and uses it for the whole turn.
2. Registers a local run record `{run_id, session_id, cancel, state}` in an in-memory map.
3. Writes `aether:agent:run:{run_id}` to Redis with a 90s TTL.
4. Starts a heartbeat that rewrites `updated_at` and refreshes the TTL every 20s.
5. On exit, in a defer: removes the local record, stops the heartbeat, deletes the Redis key, and
   publishes the terminal stream event when the turn ended because an admin stopped it.

Concurrent turns on one session (only reachable through concurrent REST calls) are each registered
under their own `run_id` and listed as separate rows. The UI treats `session_id` as the grouping
key for actions: stop/end target every live run of that session.

### Run states

```
running ──> waiting_confirmation ──> running
   │            (tool confirm)         │
   ├────────> waiting_answer ──────────┘
   │            (ask_question)
   └────────> cancelling ──> (removed)
```

- `running`: the model/tool loop is executing.
- `waiting_confirmation`: the engine is blocked on a `tool_confirm` response.
- `waiting_answer`: the engine is blocked on `ask_question`.
- `cancelling`: a stop was accepted and the context is unwinding.

State transitions are recorded both locally and in the Redis entry, with `state_since`.

### Registry entry

JSON under `aether:agent:run:{run_id}`, TTL 90s, heartbeat 20s (both are package vars so tests can
shorten them):

```json
{
  "run_id": "uuid",
  "session_id": "uuid",
  "org_id": "uuid",
  "agent_id": "uuid",
  "user_id": "uuid",
  "state": "running",
  "state_since": "RFC3339",
  "started_at": "RFC3339",
  "updated_at": "RFC3339",
  "pod_id": "hostname-or-random",
  "turn": 3,
  "max_turns": 90
}
```

IDs and counters only. Titles, emails, and token totals are resolved from Postgres at read time so
they are never stale or duplicated in Redis, and so a deleted session's orphan entry can be dropped.

When Redis is unavailable the registry degrades to the in-memory map: listing shows local runs and
cancel works locally. The degradation is logged; no turn is ever failed because registry writes
failed.

### Cancellation bus

Channel: `aether:agent:admin-cancel`, payload `{session_id, reason, run_ids, requested_by,
requested_at}`.

1. The admin handler authorizes the session, writes the durable intent
   `aether:agent:run-cancel:{session_id}` (2 min TTL, same payload) **before** publishing, then
   publishes the payload, then calls `engine.CancelSession` locally (works when no Redis is
   configured). The intent is what makes the stop durable: the publish is fire-and-forget, so a
   broadcast that lands while the owning replica is reconnecting would otherwise be lost. A failed
   intent write is answered `503` instead of a claimed stop.
2. Every replica subscribes in `StartBackgroundJobs` and the subscription is joined in `Close`. On
   receipt it cancels the local runs the payload names (or every local run of the session when
   `run_ids` is empty) and marks them `cancelling`. A stop is scoped to the runs the admin listed: a
   turn of the same session that starts afterwards keeps running.
3. The owning replica's 20s heartbeat also consumes a persisted intent, so a broadcast lost while
   that replica was reconnecting is still applied. A spent intent is compare-and-deleted, and the
   2 min TTL bounds a stale one (a new turn clears an intent that provably targeted a previous turn).
4. The owning replica's engine defer publishes `{"type":"cancelled","reason":"stopped_by_admin"}` /
   `"stopped_by_user"` on the session stream, so an attached WebSocket client updates immediately.
   The additive `reason` field is ignored by older clients.

Cancellation is cooperative: the turn stops at the next context check. Tools that use the request
context (HTTP/webhook, SQL drivers) abort promptly; a tool blocked in a non-context-aware call
finishes first. This is identical to the user-facing Cancel behavior and is documented in the UI
copy.

### One action, not two

An earlier draft had "Stop run" and "End session". They collapse into one. Because a session is
always resumable — a later message continues normally — "ending the session state" is exactly
stopping the current turn, plus a transient `ended_at` marker that the next turn would have to
clear again. The marker changes no behavior, so it is dropped: **one action, Stop run**, and
`ended_at` is never touched.

Stop cancels the turn cooperatively: partial output is kept, exactly as a user cancel does, and the
session can be used again immediately. `SessionStore.EndSession` stays unused.

## API

New middleware `RequireOrgOrPlatformAdmin` accepts `claims.Role == "admin"` or
`claims.IsPlatformAdmin`.

### `GET /api/v1/admin/agent-runs`

- Org admins are hard-scoped to their token's org.
- Platform admins see every org; optional `?org_id=` filter.
- Optional `?state=`, `?agent_id=`.
- One row per live run, `started_at` descending, response capped at 500 rows:

```json
{
  "generated_at": "RFC3339",
  "runs": [{
    "run_id": "uuid",
    "session_id": "uuid",
    "state": "running",
    "state_since": "RFC3339",
    "started_at": "RFC3339",
    "elapsed_ms": 91234,
    "current_turn": 3,
    "max_turns": 90,
    "session_title": "Churn investigation",
    "notebook_id": "uuid",
    "notebook_title": "Q4 churn",
    "agent_id": "uuid",
    "agent_name": "Analytics",
    "model_name": "claude-sonnet",
    "user_id": "uuid",
    "user_email": "nova@heaven-labs.com",
    "org_id": "uuid",
    "org_name": "Heaven Labs",
    "tokens": {"input": 1200, "output": 340, "cache_read": 900, "reasoning": 120,
               "subagent_input": 0, "subagent_output": 0},
    "model_calls": 4,
    "message_count": 11,
    "last_activity_at": "RFC3339"
  }]
}
```

The enrichment query selects titles, names, emails, and counters — never `agent_messages.content`,
tool payloads, or notebook cell data. Runs whose session row no longer exists are omitted.

### `POST /api/v1/admin/agent-runs/{session_id}/stop`

Authorizes the session's org, broadcasts the cancel, audits
`agent_run.admin_stop`. Idempotent:

- `200 {"session_id":"...","state":"cancelling"}` when a live run existed.
- `200 {"session_id":"...","state":"not_running"}` when it just finished.
- `404` for an unknown or foreign-org session.
- `403` for a non-admin.

## Frontend

New lazy route `/agents/live` plus a nav entry visible only to org admins and platform admins
(`user.role === "admin"` or `aether_is_platform_admin`).

- **KPI strip:** active runs, awaiting input, longest run, total tokens in flight.
- **Table:** State chip, Session, Notebook, Agent · Model, User, Running for (ticking), Turns,
  Tokens in/out (cache and reasoning in a tooltip), Last activity, Actions.
- **Platform-only:** Org column and org filter.
- **Filters:** state and agent, applied client-side to the polled page.
- **Polling:** React Query `refetchInterval: 3000`, no cache reuse; the poll pauses in a hidden tab.
- **Actions:** `Stop run` while active. Inline result plus
  accessible status announcement; the row updates on the next poll.
- Empty state, error banner, skeleton loading, responsive card fallback under a narrow breakpoint.
- Tokens are formatted with the existing helpers in `utils/agentStats`; dates with the app's
  relative-time helper.

## Privacy and security

- The API response cannot leak content: the query and the registry never read message or cell data.
- Authorization is resolved from the session → agent → org, not from client input. Foreign-org
  sessions return `404` to avoid existence leaks; platform admins bypass.
- The stop action is audited with actor, org, and session.
- Rate/volume: only live runs are listed and the response is capped; no unbounded SCAN result is
  returned.

## Failure modes

| Scenario | Behavior |
|---|---|
| Pod dies mid-run | Redis entry expires within 90s; no manual cleanup |
| Redis down | Local registry fallback; cancel reaches only the local replica; warning logged |
| Registry write fails | Run continues untracked; turn never fails because of telemetry |
| Cancel during a blocking tool | Stops at the next context check; documented in UI copy |
| Concurrent turns on one session | Listed separately; actions target the session |
| Session purged while running | Enrichment omits it; engine defer removes the entry |
| GC pause longer than heartbeat | 90s TTL tolerates ~4 missed heartbeats |

## Testing

- **Engine/registry (real Redis, matching the stream tests):** register/unregister, state
  transitions, heartbeat + TTL with shortened seams, cancel via `CancelSession` aborts
  `ProcessMessage` and publishes the `cancelled` event, in-memory fallback without Redis.
- **API:** authz matrix (org admin in/out of org, platform admin, viewer, anonymous), org scoping,
  response contains no content fields, stop idempotence, audit rows written, and `ended_at`
  untouched by a stop.
- **Docs:** the design must match the implementation; a stop never mutates session lifecycle
  columns.
- **Frontend:** Vitest for gating, rendering, filters, confirm flows, and poll-driven refresh;
  real-browser validation with `agent-browser` is mandatory for the UI.
- **Gate:** `task check`, `cd web && npx tsc --noEmit`, `cd web && npm run build`,
  `cd relay && npm run build`, then the focused E2E spec if one is added.

## Documentation and rollout

- No migrations and no new environment variables; additive endpoints and a new page.
- Update `AGENTS.md` with the run-registry/cancel-bus architecture, and add
  `docs/admin-agent-runs.md` for operators.
- Regenerate Swagger (`swag init ...`) and commit the generated docs.
- Conventional commits; one branch, merged via PR.
