# Live Agent Runs (Admin)

Admins use the **Live runs** sidebar item (`/agents/live`) to see agent turns that are executing right now
and to stop one. The page never shows prompts, messages, tool arguments, or cell content: only the
session title, notebook title, agent, model, user, org, state, elapsed time, and token totals.

- **Org admins** see their own organization.
- **Platform admins** see every organization and can narrow the page with its org filter.
- **Stop run** cancels the runs the listing showed. It is cooperative: the engine stops at its next
  context check and keeps any partial output. The session stays usable; sending a new message
  continues it.

HTTP API:

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/admin/agent-runs` | List live runs (`?state=`, `?agent_id=`, `?org_id=` for platform admins) |
| POST | `/api/v1/admin/agent-runs/{session_id}/stop` | Stop the live runs of the session that the listing saw |
| POST | `/api/v1/admin/agent-runs/stop` | Stop up to 100 sessions in one request (bulk) |

Both require an org admin or platform admin token. `org_id`, `agent_id`, and `state` are validated
(`400` on a malformed uuid or an unknown state) instead of being passed through to the query. An org
admin without an org claim has nothing to be scoped to and receives `403`; so does any caller who is
neither an org admin nor a platform admin.

`POST .../stop` is scoped to the runs the admin listed: a turn of the same session that starts
after the stop keeps running. It answers `200` with `state: "cancelling"` when this request
stopped a live run, or when the stop was persisted/broadcast and the session had a listed run; it
answers `state: "not_running"` when there was nothing left to stop, `404` for an unknown session or
one belonging to another org, `403` as above, and `503` when the durable stop intent cannot be
persisted — claiming a stop that cannot be delivered would be a lie. Stops are audited as `agent_run.admin_stop` (metadata: `delivered`,
`runs_cancelled_local`, `active_runs`).

`POST .../stop` (bulk, `{"session_ids": ["…"]}`) answers `200` even when individual sessions
fail: `{"stopped": N, "results": [{"session_id", "state", "runs_cancelled", "error"}]}`. Each
session is scoped, stopped, and audited exactly like the single-session call (`404`-equivalent
failures become a per-item `error` of `session not found`, which keeps a foreign-org session's
existence private). An empty list, more than 100 ids, or an invalid body is a `400`. Duplicate ids
are deduplicated rather than audited twice. The page's checkbox selection and its select-all
(scoped to the active filters) drive this endpoint.

Operational notes:

- Runs live in Redis as `aether:agent:run:{run_id}` with a 90s TTL refreshed every 20s. The entry
  carries identifiers, state (`running`, `waiting_confirmation`, `waiting_answer`, `cancelling`),
  timestamps, pod id, and turn counters — never content. A crashed pod disappears within 90s; no
  cleanup job is needed.
- Stop is durable, not just broadcast. Before publishing, the handler writes
  `aether:agent:run-cancel:{session_id}` (2 min TTL; JSON with `reason`, `requested_by`,
  `requested_at`, and the target `run_ids`). The owning replica consumes that intent from its 20s
  heartbeat, so a pub/sub broadcast lost while a replica was reconnecting is recovered.
- The broadcast on `aether:agent:admin-cancel` is the fast path; every replica subscribes from
  `StartBackgroundJobs` and the subscription is joined in `Server.Close`. Both paths cancel exactly
  the runs the intent names, and both mark them `cancelling`, so the admin view shows the turn
  winding down instead of still running.
- A user cancel (`cancel` over the session WebSocket) shares this lifecycle: the run is marked
  `cancelling` and a reason-bearing `cancelled` event reaches attached clients
  (`stopped_by_admin` / `stopped_by_user`) before the older bare acknowledgement is used as the
  fallback.
- With Redis unavailable the listing degrades to the runs of the replica serving the request (logged,
  never blank), and a stop only reaches the replica that served the request. A registry write failure never fails an agent
  turn; the turn simply runs untracked.
- Titles, emails, org names, message counts, and token totals are enriched from Postgres at read
  time, so the registry never stores content and an admin view cannot show stale names.
