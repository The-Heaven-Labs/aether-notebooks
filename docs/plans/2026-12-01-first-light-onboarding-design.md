# First Light — Onboarding Design

**Date:** 2026-12-01
**Status:** ✅ Accepted (implemented 2026-12-02)
**Related:** `DESIGN.md` (The Observatory; Empty States; Navigation; Builder Guidance voice),
`PRODUCT.md`, `FRONTEND.md`, `internal/agent/tools_seed.go` (builtin tool catalog),
`docs/plans/2026-10-14-search-and-favorites-design.md` (ACL/list patterns)

## Problem

Aether's capability is invisible on first contact. A new user lands on an empty Files page and
sees a sidebar of nouns — *Files, Dashboards, Connectors, Warehouses, Groups, Agents, Models,
Tools, Skills, MCPs* — with no explanation of how they relate, and no signal about where to start.
The empty state says "Use the buttons above", which answers *how* but not *why* or *in what order*.

Consequences reported by users:

1. **No mental model.** "Notebook" and "cell" are Jupyter vocabulary the product never teaches;
   the relationship notebook → cell → connector → dashboard is discovered by trial and error.
2. **A dead end at the first action.** Connector creation is `RequireRole("admin")`. A non-admin
   in a fresh org cannot run a single query, and nothing tells them that — or tells the admin
   where to begin.
3. **The differentiator is unlabeled.** The agent panel opens as an empty box behind a floating
   button; its 55 builtin tools, per-agent skills, confirmation model, and session sharing are
   all invisible until someone guesses them.
4. **Nothing teaches contextually.** The app has `EmptyState`, `HelpTip`, MOTD banners, and a
   shortcuts modal — none of them teach a workflow. There is no tour engine and no notion of
   onboarding progress.

## Goals

- A **hands-on first-run notebook flow** that gets a user from login to a real query result in
  under two minutes, and does it by *doing*, not by reading a slide deck.
- **Contextual first-visit tours** for the five surfaces on the core path, each ≤7 steps,
  dismissible, resumable, and replayable.
- An **Agents tour** that teaches the agent's actual configured tools and skills — only in orgs
  where an agent exists.
- A **built-in sample dataset** so the first query always works, without polluting any picker.
- **Server-side progress** so onboarding follows the person across browsers and devices.
- **A permanent door**: a Guides menu with every tour's status and a replay action.

## Non-goals

- No hard gate. The first-run tour auto-opens but the app remains usable and `Skip tour` is always
  visible (product decision).
- No video, no external help center, no analytics pipeline (the app has no analytics infra).
- No tours for admin-only surfaces (Members, Groups, Audit, Models, Tools, Skills, MCPs,
  Warehouses, Admin, Trash) in this wave.
- No localization work; strings ship in English like the rest of the product.
- No change to ACL semantics. The demo connector is granted through a normal ACL row.
- No mobile-native client; responsive web only.

## Decisions

| Decision | Choice | Alternatives rejected |
|---|---|---|
| First-run shape | Hands-on: create a real starter notebook in the home folder, spotlight steps over real controls, advance on real actions | Passive spotlight over a pre-seeded notebook (no win, no memory); standalone tutorial notebook (a separate mode disconnected from the product) |
| Enforcement | Auto-opens on first authenticated load; `Skip tour` always visible; durable skip; replay from Guides | Hard gate blocking the app (resentment, a11y failure); skippable-but-dead (no replay) |
| Progress storage | `users.onboarding` JSONB + small API | localStorage only (per-browser; replay on every new device); server with local fallback (double source of truth) |
| Tour engine | In-house (~300 lines): four-rect scrim, rect cutout, popover, placement util | `driver.js` / React Joyride (own radius/scrim/animation vocabulary, harder to gate on app events, extra bundle) |
| Anchors | `data-tour` attributes from a shared `anchors.ts` constant map | CSS selectors / DOM traversal (brittle, untestable); React refs registration (couples every component to the tour) |
| Missing anchor | Step renders as a centered card | Skip the step (silently drops content); highlight nothing (looks broken) |
| Tour state machine | `unseen` (absent) → `seen` → `completed` \| `skipped`; `step` stores the resume point | Boolean `done` (can't distinguish skip from completion or resume) |
| Existing users | Migration backfills `{"version":1,"legacy":true}`; no auto tours | Show everyone the tour on deploy (spam to the entire installed base) |
| Sample data | New `demo` connector type backed by embedded SQLite (`modernc.org/sqlite`), seeded deterministically per org | Hand-rolled mini-SQL (confusing failures at the core experience); canned result sets (not hands-on); no demo (dead end) |
| Demo visibility | Closed by default: hidden from pickers/lists; reachable through the starter notebook, Files "Start here", Connectors footer card, and Guides | Always in pickers (clutter the owner explicitly rejected); hidden entirely (nobody can find it later) |
| Agent tour trigger | First opening of the agent panel, and only when `GET /agents` is non-empty | Tour the admin Agents page (that's configuration, not usage); auto-open the panel (intrusive) |
| Agent tool copy | Derived from `selectedAgent.tool_ids` and `skill_ids` | A generic capability list (lies for a restricted agent) |
| Kill switch | `localStorage['aether:onboarding:disabled']` short-circuits auto-start | No escape hatch (E2E suites and support screenshots get hijacked) |

## Design

### 1. The three surfaces

**1.1 First Light — the first notebook.** On the first authenticated load, if the user has no
`notebook` tour progress and is not `legacy`, the app ensures the starter notebook exists and
navigates to it once with `?tour=first-notebook`. The tour is seven steps over real controls;
steps 2, 4, and 6 advance when the user actually runs the cell, adds a cell, or switches the output
view. `Skip tour` is visible on every step.

**1.2 Contextual first-visit tours.** Five more definitions — Files, Connectors, Dashboards,
Sharing, Agents. Each auto-starts on first entry to its context if unseen and its readiness
predicate passes. One tour is active globally; a second request is ignored and re-evaluated on the
next entry. Skipping is durable.

**1.3 Guides — the permanent door.** A `Compass` icon button beside the keyboard-shortcuts button
in `TopBar` opens a popover listing every tour with its status (`Done`, `Not started`, `Skipped`,
or `Needs an agent`), plus `Open the sample notebook` and `Keyboard shortcuts`. This is both the
replay path and the answer to "where do I learn this again".

**1.4 Empty states.** Files gets a first-use `StartHereCard` (dismissible) until the first
notebook exists; Connectors gets a secondary "No data handy? Open the sample notebook" action for
admins. Both reuse the existing `EmptyState` anatomy (56px icon tile, 18px/700 title, 14px
description, one primary action).

### 2. Tour engine

Module layout (`web/src/onboarding/`):

```
anchors.ts        → TOUR_ANCHOR constants (single source for data-tour values)
types.ts          → TourStep, TourDefinition, TourProgress, TourStatus
tours/notebook.ts
tours/files.ts
tours/connectors.ts
tours/dashboards.ts
tours/sharing.ts
tours/agents.ts
TourProvider.tsx  → active tour, step index, start/next/back/skip/complete, progress mutations
TourOverlay.tsx   → scrim, cutout, reticle, popover, focus + keyboard handling
computePlacement.ts → pure placement/flip/clamp function (unit-tested)
events.ts         → tiny event bus: emitTourEvent / useTourEvent
useTourAutoStart.ts → per-context first-entry trigger
GuidesMenu.tsx
StartHereCard.tsx
progressApi.ts    → GET/PATCH /api/v1/onboarding wrappers
```

**Step model.**

```ts
type TourStep = {
  id: string
  anchor?: string            // TOUR_ANCHOR value; omitted → centered card
  title: string
  body: string
  placement?: 'auto' | 'top' | 'bottom' | 'left' | 'right'
  advanceOn?: TourEventName  // 'cell.run' | 'cell.added' | 'cell.view.changed' | 'session.created' | 'slash.opened'
  primaryLabel?: string
  primary?: 'next' | { type: 'click'; anchor: string } | { type: 'navigate'; to: string }
  padding?: number           // cutout padding, default 6
}
```

Components consume anchors from the shared constant (`data-tour={TOUR_ANCHOR.notebook.run}`), so
renaming an anchor breaks compilation instead of silently disabling a step. Action-gated steps
listen through `events.ts`; only three producers call `emitTourEvent(...)` (cell run, cell add,
view toggle) plus the two panel producers (session created, slash picker opened). Every producer
call is unconditional — the engine is a no-op when no tour is active.

**Anchor resolution.** `TourOverlay` resolves `[data-tour="…"]` on each step change after a paint,
scrolls it to center (`block: 'center'`), then measures. If the element is missing or has zero
rect (hidden at this breakpoint, not yet rendered), the step renders as a centered card with no
cutout. Re-measure on `resize` and on relevant `scroll` via `requestAnimationFrame`, cleaned up on
step change.

**State machine.** Absent = unseen. Opening marks `seen` and records `step`. Completion sets
`completed` + `completed_at`. Skip sets `skipped` + `step`. Resume opens at the stored step when
`0 < step < len`, otherwise at 0. Replay from Guides always starts at 0 and does not reset
`completed_at` unless it is re-completed.

**Trigger rules.** Auto-start only when: (a) the tour's status is unseen, or `seen` with
`0 < step < len` (resume), (b) the user is not `legacy`, (c)
`aether:onboarding:disabled` is unset, (d) no other tour is active, (e) no modal or agent panel is
capturing focus, (f) the readiness predicate passes. The first-run notebook redirect runs at most
once per browser session (`sessionStorage['aether:firstLightRedirected']`) and only from `/`.
Guides replay does not start a context tour in place: it writes `sessionStorage['aether:tour:replay']`,
navigates to the tour's page (or leaves the user to open its panel), and the destination starts it
with `force` once ready. The notebook tour also auto-starts on any notebook entry once its cells
load, not only through the redirect.

**Readiness predicates.** Files/Connectors/Dashboards: list query settled. Notebook: notebook and
cells loaded. Sharing: the permissions dialog is open. Agents: agent list non-empty and a session
exists (steps 1–2 may run before a session, see §6.6).

**Persistence.** React Query key `['onboarding']`, `staleTime: Infinity`; PATCH is optimistic with
rollback on error, then invalidates. A failed GET sets a client-only `unavailable` state and
suppresses auto-start — onboarding never spams when the API is unhealthy. Write failures are
silent to the user and retried on the next transition.

### 3. Visual and interaction spec

**Scrim and cutout.** Four flat rectangles in `var(--bg-overlay)` around a cutout sized to the
anchor rect plus 6px. The cutout is a real hole: the anchored control stays clickable; everything
under the scrim is not. The cutout carries a 1px `var(--accent)` hairline at 4px radius and four
10px corner brackets drawn 2px outside it at 1.5px stroke — the instrument reticle that makes this
Aether's tour rather than a generic spotlight. Scrim and brackets are `aria-hidden`.

**Popover anatomy.** 340px wide surface card, 4px radius, 1px `var(--border)`, floating shadow
(`var(--shadow-lg)`), 16px padding.

| Slot | Spec |
|---|---|
| Header | Instrument Label: `02 / 07 · RUNNING A CELL` — 10px, uppercase, 700, letter-spaced JetBrains Mono, `var(--text-muted)`; close X at 18px, 4px hit padding |
| Title | 17px / 600 / DM Sans, `-0.2px`, `var(--text-primary)` |
| Body | 13px / 1.55 DM Sans, `var(--text-secondary)`; field and key names in mono |
| Progress | 2px track, `var(--border-light)` trough, `var(--accent)` fill, 0.2s width |
| Footer | `Skip tour` text button left (secondary ink); `Back` secondary + primary right; primary is the only amethyst fill |
| Waiting | Label becomes `WAITING FOR RUN`; progress fill at 60% opacity; a quiet `or run it for me` text action appears — no spinner, no pulse. The primary reads `Skip for now` (still enabled): a waiting step is skippable, never a dead end |

**Motion.** Cutout position/size and popover opacity + 4px translate, `0.15s ease`. Nothing else.
`prefers-reduced-motion: reduce` removes the transition. No scale, bounce, or spring.

**Responsive.** ≤768px: popover docks to the viewport bottom (full width, 4px top radius,
`--shadow-lg`), the anchor scrolls to center through `scrollIntoView` (which walks its real
scrollable ancestor, so nested cursors work), and the reticle stays. The close X
stays reachable above the safe area.

**Scrolling.** The scrim is paint-only (`pointer-events: none`): wheel and touch scroll the page
under it normally. Outside pointer interaction is stopped by a document capture guard on
`mousedown`/`click` (the popover and the cutout are exempt), so the page is readable and
scrollable without becoming clickable.

**Accessibility.** `role="dialog"` + `aria-labelledby` (title) + `aria-describedby` (body), not
`aria-modal` (the page must stay usable); a polite live region announces `Step N of M: <title>`;
focus moves to the popover container on open and returns to the invoking element on close; `←` /
`→` step, `Esc` skips, `Enter` activates the primary; all controls use the global 2px amethyst
focus ring at 2px offset; the popover traps Tab only within itself; the underlying page remains
reachable by pointer through the cutout and by the Skip control.

**Theme and restraint.** Amethyst only (hairline, progress, primary, brackets). No new radius, no
gradient, no glow, no off-palette state color; the chrome stays the darkest surface; the accent
stays under roughly 10% of the screen.

### 4. Sample data — the demo connector

**Type.** `models.ConnectorDemo = "demo"`. Reserved: `POST /api/v1/connectors` rejects `demo`
(400 `"connector type is reserved"`), and no admin-created row of this type can exist.

**Executor.** `internal/executor/demo.go` + `demo_driver.go`, registered like every other driver.
Backed by `modernc.org/sqlite` (pure Go, no CGO) opening an in-memory database, seeded on first
use from a fixed PRNG seed so every machine returns identical rows.

Schema (dataset `aether_retail_v1`):

| Table | Columns |
|---|---|
| `sales` | `date` (ISO date), `region`, `channel`, `product`, `revenue` REAL, `units` INTEGER, `margin` REAL — ~1,200 rows over 12 months |
| `regions` | `region`, `manager` |
| `products` | `product`, `category`, `unit_price` REAL |

Behavior: `TestConnection` returns nil; `Databases` → `["main"]` (SQLite's real, queryable schema
name — a label like `sample` would make the agent and SQL completion emit unqueryable
`sample.sales`); `Schema` returns the three tables under `main` with column types; `Execute`
resolves parameters, rejects anything that is not exactly one statement (a scanner splits outside
strings and comments; `SELECT 1; PRAGMA query_only = OFF` is rejected), applies `ApplyLimit` and
`OutputLimits`, and is **read-only** at two layers: the statement guard plus
`PRAGMA query_only = ON` on the pinned connection.

**Seeding.** `ensureDemoConnector(ctx, orgID)`:
1. `INSERT INTO connectors (org_id, name, type, config_encrypted, is_demo, max_rows, timeout_seconds)`
   with name `Sample data`, encrypted config `{"dataset":"aether_retail_v1"}`, guarded by the
   partial unique index.
2. Upsert an `acl_entries` row: `resource_type='connector'`, subject = the org's `Everyone` group,
   actions `{view, use}`.

Called from org creation (same transaction as the Everyone group), the startup backfill loop for
every existing org, and defensively inside the starter-notebook handler. Idempotent at every call
site.

**Visibility matrix.**

| Surface | Demo connector | Mechanism |
|---|---|---|
| Connectors management list | Hidden | `ConnectorsPage` filters `!is_demo` |
| Connector pickers (notebook, cell, dashboard widget) | Hidden by default; shown when it is the resource's current value, or when the org has zero real connectors | `executableConnectorOptions` gains the demo rule; `ConnectorSelector` always renders the current value |
| Files "Start here" card | Reachable via "Open the sample notebook" | `StartHereCard` |
| Connectors page footer | One quiet `SAMPLE` card, not a managed row — no edit/delete/permissions | `DemoConnectorCard` |
| Guides menu | Reachable via "Open the sample notebook" | `GuidesMenu` |
| Search | Excluded from connector results | `is_demo = false` predicate in the connector branch |
| Trash | Never listed; never soft-deleted | `DELETE` returns 400 for `is_demo`; the trash listing filters `is_demo = false`; seeding resurrects a soft-deleted demo row in place |
| Agent/MCP `list_connectors` | Included with `is_demo: true` | Agents working in the sample notebook can inspect it; humans' pickers do not |
| Warehouse sync | Untouched (no `warehouse_id`) | Existing unmanaged path |

**Why this answers the owner's concern.** The demo never appears in a dropdown as a peer of real
data, so it adds no clutter. It is always one deliberate action away (starter notebook, Start here,
Connectors footer, Guides), so someone who wants it later can find it. The single exception —
pickers fall back to it when the org has no real connector — exists so a brand-new user is never
stuck.

**Model and API changes.** `models.Connector` gains `IsDemo bool \`json:"is_demo,omitempty"\``;
the connector list query selects `is_demo`. Health recording is unchanged (harmless; the row is
not surfaced). Execution routing needs no special case: the demo is unmanaged and the `use` grant
comes from the normal ACL row.

### 5. The starter notebook

Created by `POST /api/v1/onboarding/starter-notebook`, idempotent via `SELECT … FOR UPDATE` on the
user row inside one transaction that reads `onboarding->>'starter_notebook_id'`, creates the
notebook when absent (or when the referenced notebook is trashed), and writes the id back.

- **Title:** `Your first notebook`
- **Folder:** the user's home folder (created on join, already seeded with the owner ACL)
- **Connector:** the demo connector (`notebooks.connector_id`); cells inherit it
- **Cell 1 — markdown:** "## Your first notebook" / "Cells are the unit of work. This one is
  text; the next one asks a question. The data is a built-in sample dataset — nothing to connect."
- **Cell 2 — SQL:**
  ```sql
  SELECT region, channel, ROUND(SUM(revenue), 2) AS revenue, SUM(units) AS units
  FROM sales
  GROUP BY region, channel
  ORDER BY revenue DESC
  ```
- **Cell 3 — markdown:** "Switch the output to a chart, then keep it. Dashboards read from cells
  like this one."
- **ACL:** the normal create path (owner full access); no sharing beyond that.

### 6. Tour content

Copy follows the Builder Guidance voice: quiet instrument, second person, one idea per line, mono
for field/token names, no exclamation, no "just/simply".

#### 6.1 Notebook — first run (7 steps)

Trigger: first authenticated load (redirect) or first notebook entry; readiness = notebook + cells
loaded. Step counter shown as `N / 7`.

| # | Anchor | Title | Body | Advances on |
|---|---|---|---|---|
| 1 | `notebook.cell` | A notebook is a document you run | Each block is a cell. Text explains; SQL asks. Run them in order and the answers stay in the page. | Next |
| 2 | `cell.run` | Run this cell | This cell asks the sample dataset a question. Press Run — or let me press it for you. | `cell.run` event |
| 3 | `cell.output` | The answer is a table | Rows, columns, timing. Sort by any header; nothing here is a screenshot. | Next |
| 4 | `notebook.addCell` | Add your own cell | Add a code cell and ask a different question. Not sure how? The agent can write it for you. | `cell.added` event |
| 5 | `notebook.connector` | Where the data comes from | A connector is a database link. This notebook reads the built-in sample data; your team's connectors appear here once an admin adds one. | Next |
| 6 | `cell.viewToggle` | Turn the answer into a chart | Switch the output to Chart. Charts can be pinned to dashboards. | `cell.view.changed` event |
| 7 | `notebook.share` | Notebooks are for teams | Share with people, groups, or everyone in the org. ⌘K finds anything later. | Complete |

Completion actions: `Build a dashboard`, `Connect your data` (admin) / `Ask an admin to connect
data` (member), and `Ask the agent` (only when the org has an agent; otherwise the admin variant
`Set up an agent`).

#### 6.2 Files (4 steps)

| # | Anchor | Title | Body |
|---|---|---|---|
| 1 | `sidebar.files` | Everything starts here | Files holds notebooks, dashboards, and folders. Your home folder is yours; team folders are shared. |
| 2 | `files.toolbar` | Create from here | New notebook, new dashboard, new folder. A notebook opens in the editor; a dashboard opens in the builder. |
| 3 | `topbar.search` | Find anything | ⌘K searches titles and SQL across the org and jumps straight to the result. |
| 4 | `files.row` | The same actions everywhere | Open, favorite, share, move, or delete. Every resource behaves the same way. |

#### 6.3 Connectors (4 steps)

| # | Anchor | Title | Body |
|---|---|---|---|
| 1 | `connectors.list` | Connectors are your data | Each row is a database link — Postgres, ClickHouse, OpenSearch, or Databricks. The status tells you whether it answered last time. |
| 2a | `connectors.new` (admin) | Add one | Host, credentials, and a test before saving. Credentials are encrypted at rest. |
| 2b | `connectors.new` (member) | Ask an admin | Connectors are created by org admins. Once one exists, it appears in every notebook's picker. |
| 3 | `connectors.rowActions` | Test, edit, permissions | Test writes the health timeline. Permissions decide who may run through it — view alone never executes. |
| 4 | `connectors.sample` | No data yet? | The sample dataset runs anywhere. Open the sample notebook to try SQL before your own data is connected. |

#### 6.4 Dashboards (4 steps, editor)

The tour runs in the editor, not the catalog. The scrim blocks page navigation, so a tour cannot span the list and a dashboard; the editor is where widgets, filters, and publishing mean anything. The Files tour already covers creating a dashboard.

| # | Anchor | Title | Body |
|---|---|---|---|
| 1 | `dashboard.widgets` | Dashboards publish what notebooks find | A dashboard is a page of widgets: charts, tables, metrics, text, or a custom panel. |
| 2 | `dashboard.addWidget` | Add a widget | Chart, table, metric, text, HTML panel, custom component. Each one reads a query — none of them stores a screenshot. |
| 3 | `dashboard.variables` | One filter, every widget | Variables interpolate server-side, so a filter means the same number everywhere. |
| 4 | `dashboard.publish` | Draft, then publish | Publish freezes a version. Viewers see the latest published one; you keep editing the draft. Restore any version. |

#### 6.5 Sharing (4 steps)

Runs inside the open `PermissionsPanel`; readiness = panel visible.

| # | Anchor | Title | Body |
|---|---|---|---|
| 1 | `share.open` | Access is explicit | Roles don't grant access. Every resource has an owner and an ACL — nothing else. |
| 2 | `share.subjects` | People, groups, everyone | Grant to a person, a group, or the whole org. Folder grants carry down to everything inside. |
| 3 | `share.actions` | The smallest grant that works | View reads. Edit changes. Run executes. Share re-grants. Give only what the task needs. |
| 4 | `share.subjects` | Invite before they arrive | Add an email that has no account yet. The access lands the first time they sign in. |

The pending-email option only exists while typing an address, and the scrim blocks the composer once step 2 is behind you; the final step therefore anchors the composer (where the invite starts) instead of the transient option.

#### 6.6 Agents (6 steps)

Trigger: first time the agent panel opens **and** `GET /agents` is non-empty. The panel is opened by
the user (FAB or ⌘J) — never by the tour. Readiness: agents settled; steps 2–6 need an active
session (steps render as centered cards until one exists).

| # | Anchor | Title | Body | Advances on |
|---|---|---|---|---|
| 1 | `agent.selector` | Your org's agent | Each agent carries its own model, instructions, skills, and tools. Pick one to open a session. | `session.created` |
| 2 | `agent.composer` | It works in your notebook | Ask in plain language. The agent sees the notebook you have open — reading cells, writing SQL, adding charts. | Next |
| 3 | — (centered) | What this agent carries | The tools depend on how your org configured this agent — cells, SQL, charts, dashboards, permissions, schedules, and search are the vocabulary. The exact set is on the Agents page. | Next |
| 4 | `agent.composer` | Skills are the playbook | Skills carry your team's method — a prompt and rules attached to an agent. Type `/skills` to list them, `/skill:<name>` to run one. Listed by name when attached. | `slash.opened` |
| 5 | `agent.controls` | You stay in control | Changes to your notebook ask first — you see a diff before an edit lands. Auto-Approve skips it. The meter shows what the session costs. | Next |
| 6 | `agent.sessionActions` | Sessions are shareable | Resume any conversation, or share it read-only with teammates or anyone who can view the notebook. | Complete |

Step 3 is **truthful static copy**: the tour does not read the selected agent's `tool_ids` yet, so it
never claims a tool count. Deriving per-agent nouns and counts through a noun map (`notebook_*` →
Cells, `execute_sql`/`create_chart` → Queries/Charts, `*_dashboard*` → Dashboards,
`*_permissions`/`create_schedule` → Team, `search_resources` → Search, `import_*`/`export_*` →
Files) is **deferred, not implemented** — it needs a step-extra channel from the panel into the
overlay. The Agents page remains the source of truth for the exact set.

### 7. Data model and API

**Migration `V140__onboarding.sql`.**

```sql
ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE connectors ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS idx_connectors_demo_per_org
  ON connectors (org_id) WHERE is_demo;
UPDATE users SET onboarding = '{"version":1,"legacy":true}'::jsonb
  WHERE onboarding = '{}'::jsonb;
```

The demo slot deliberately includes soft-deleted rows: a trashed demo keeps the slot, so a second
one can never exist and a generic trash restore cannot hit a unique violation. Seeding therefore
resurrects rather than re-inserts (`ON CONFLICT (org_id) WHERE is_demo DO UPDATE SET deleted_at =
NULL RETURNING id`), and the generic trash listing filters `is_demo = false` as defense in depth.
The `ON CONFLICT` predicate must match the index exactly; a mismatch fails with SQLSTATE 42P10.

The backfill runs once, before any new account exists on a fresh install, so it only touches the
installed base; it must never be re-applied after new accounts exist.

**Progress document.**

```json
{
  "version": 1,
  "legacy": false,
  "tours": {
    "notebook": { "status": "completed", "step": 7, "completed_at": "2026-12-01T10:22:31Z" },
    "files": { "status": "skipped", "step": 2 }
  },
  "starter_notebook_id": "…",
  "checklist_dismissed": false
}
```

**Endpoints** (all authenticated, caller-scoped, no admin mode):

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/v1/onboarding` | — | the document above (missing keys defaulted) |
| PATCH | `/api/v1/onboarding` | `{tour?: "notebook"\|"files"\|"connectors"\|"dashboards"\|"sharing"\|"agents", status?: "seen"\|"completed"\|"skipped", step?: 0..20, checklist_dismissed?: bool}` | merged document |
| POST | `/api/v1/onboarding/starter-notebook` | — | `{notebook_id, created: bool}` |

Validation: unknown tour id → 400; unknown status → 400; `step` outside `0..20` → 400. PATCH is a
single atomic `jsonb_set` merge under the user row lock (or an equivalent upsert) so two tabs
cannot lose each other's writes. `legacy` is never writable by the client.

**Error behavior.** GET failure → client treats onboarding as unavailable, no auto-start, Guides
shows "Unavailable"; PATCH failure → optimistic rollback + silent retry on the next transition;
starter-notebook failure → no redirect, Files shows the normal empty state.

### 8. Edge cases

| Case | Behavior |
|---|---|
| Existing user at deploy | `legacy: true` → no auto tours; Guides works; replay marks normal completion |
| User skips the notebook tour | Durable; direct entry to a notebook does not re-open it; Guides can replay |
| User navigates away mid-tour | `seen` + `step` persisted; next entry resumes at that step |
| Two tabs | Server merge; each tab refetches before starting a tour |
| Deep link on first login (`/dashboards/…`) | No redirect hijack; the notebook tour starts on the first `/` visit |
| Org with no agents | Agents tour never auto-starts; Guides row reads `Needs an agent`; notebook completion hides "Ask the agent" |
| Org with no real connectors | Pickers fall back to the demo connector; the Connectors tour's admin/member branch still runs |
| Restricted agent | Tool list is derived from `tool_ids`; no over-promising |
| Demo seeding failure | Starter-notebook handler degrades: notebook still created, tour step 2 shows the connector hint instead of running |
| Admin-mode user | Tours do not change any ACL behavior; demo ACL is an ordinary row |
| Public/embed surfaces | No provider, no tours (they render outside `AppShell`) |
| `aether:onboarding:disabled` set | Auto-start suppressed everywhere; Guides still functional |

### 9. Testing and verification

**Go.** Onboarding GET/PATCH (defaults, merge isolation, validation, `legacy` immutability,
cross-user isolation); starter-notebook idempotency under concurrent calls and after trash;
`ensureDemoConnector` idempotency and backfill; demo executor (schema, aggregate query, LIMIT,
OutputLimits truncation, read-only rejection, parameter substitution, deterministic row count);
reserved type rejection on `POST /connectors`; `DELETE` on a demo connector; demo excluded from
management/search predicates; ACL grant makes `use` resolve for a regular member.

**Vitest.** `computePlacement` (each side, flip, clamp, viewport smaller than popover); progress
merge/rollback; step state machine (resume, skip durability, replay); `TOUR_ANCHOR` coverage (every
step's anchor is a declared constant); capability derivation from `tool_ids`; Guides status labels.

**E2E (`e2e/onboarding.spec.ts`).** Fresh registration → lands on the starter notebook → tour
visible → Run advances the step → completes → progress persisted. First entry to Connectors opens
its tour. Guides replay works. Skip survives reload. Existing helpers updated to set
`aether:onboarding:disabled` via `addInitScript` so current suites are unaffected; the onboarding
spec opts back in.

**Real browser (required by AGENTS.md).** Docker dev stack, log in as `nova@heaven-labs.com`,
walk all six tours at 1440px and 390px, capture light and dark, confirm every anchor lands, the
reticle tracks scroll/resize, focus order and Esc/arrow keys work, and no console errors. Then run
the Impeccable detector over the changed files.

### 10. Rollout

- Additive migration; no downtime, no data rewrite beyond the one-time `legacy` backfill.
- Demo connector backfill is one insert per org at startup; safe to re-run.
- New accounts get the flow automatically; the installed base keeps a quiet, replayable Guides menu.
- Release type: `feat:` → minor bump by the release convention.
- Follow-ups (explicitly out of this wave): admin "setup checklist" for connectors/models/agents;
  tour analytics; localized tours; a tour step for the dashboard App builder.

## Risks

| Risk | Mitigation |
|---|---|
| Anchor drift breaks a step silently | Shared `TOUR_ANCHOR` constants + compile-time references; missing anchors degrade to centered cards, never a broken highlight |
| The first-run redirect annoys returning users | One redirect per browser session, only from `/`, only when unseen, plus `legacy` and the kill switch |
| SQLite grows the binary/build | Pure Go, no CGO; release cross-compile unchanged; measured in the PR |
| Demo data drifts between machines | Fixed PRNG seed; a test asserts exact row counts and a checksum of the aggregate query |
| Tours break existing E2E suites | Kill switch in the shared fixture, onboarding spec opts in |
| Modal/overlay conflicts (MOTD, agent panel, permissions) | Single active tour, focus checks before auto-start, deferred until the surface closes |
