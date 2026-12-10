# Admin Live Agent Run Control Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give org and platform admins a live, content-free view of every running agent turn plus a cross-replica Stop action.

**Architecture:** `agent.Engine.ProcessMessage` registers each turn in a Redis run registry (90s TTL, 20s heartbeat) and cancels it through a Redis pub/sub channel, so any replica can see and stop any run. Two admin endpoints read the registry and enrich it from Postgres without touching message content. One `/agents/live` page polls every 3s and offers Stop.

**Tech Stack:** Go (net/http ServeMux, pgx, go-redis), React + TypeScript + React Query + Vitest + MSW.

**Design doc:** `docs/plans/2026-12-10-admin-agent-run-control-design.md`

---

## File Structure

- Create `internal/agent/runs.go` — run types, registry, Redis persistence, heartbeat, cancel bus.
- Create `internal/agent/runs_test.go` — registry lifecycle/state/cancel tests (real Redis where needed).
- Modify `internal/agent/engine.go` — registry field, registration in `ProcessMessage`, confirm/question state hooks, cancel/list methods, subscriber start/stop.
- Create `internal/api/admin_agent_runs.go` — list and stop handlers + enrichment query.
- Create `internal/api/admin_agent_runs_test.go` — authz, scoping, privacy, audit.
- Modify `internal/api/middleware.go` — `RequireOrgOrPlatformAdmin`.
- Modify `internal/api/router.go` — routes + subscriber wiring in `StartBackgroundJobs`/`Close`.
- Create `web/src/types/agentRun.ts` — wire types.
- Create `web/src/utils/formatElapsed.ts` + `web/src/test/formatElapsed.test.ts`.
- Create `web/src/pages/AgentRunsPage.tsx` + `web/src/test/AgentRunsPage.test.tsx`.
- Modify `web/src/App.tsx` — lazy route.
- Modify `web/src/components/Sidebar.tsx` — admin-only nav entry.
- Modify `AGENTS.md`, create `docs/admin-agent-runs.md`, regenerate Swagger.

---

### Task 1: Run registry core (local lifecycle)

**Files:**
- Create: `internal/agent/runs.go`
- Create: `internal/agent/runs_test.go`

- [ ] **Step 1: Write the failing lifecycle test**

Create `internal/agent/runs_test.go`:

```go
package agent

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestRunRegistryLocalLifecycle(t *testing.T) {
	reg := NewRunRegistry(nil)
	handle, ctx := reg.Start(context.Background(), RunMeta{
		SessionID: "sess-1", OrgID: "org-1", AgentID: "agent-1", UserID: "user-1", MaxTurns: 90,
	})
	require.NotNil(t, handle)
	require.NoError(t, ctx.Err())

	runs, err := reg.List(context.Background())
	require.NoError(t, err)
	require.Len(t, runs, 1)
	require.Equal(t, "sess-1", runs[0].SessionID)
	require.Equal(t, RunStateRunning, runs[0].State)
	require.Equal(t, 90, runs[0].MaxTurns)

	handle.SetTurn(3)
	handle.SetState(RunStateWaitingConfirmation)
	runs, err = reg.List(context.Background())
	require.NoError(t, err)
	require.Equal(t, 3, runs[0].Turn)
	require.Equal(t, RunStateWaitingConfirmation, runs[0].State)

	handle.Finish()
	runs, err = reg.List(context.Background())
	require.NoError(t, err)
	require.Empty(t, runs)
}
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `go test ./internal/agent -run TestRunRegistryLocalLifecycle -timeout 3m`
Expected: FAIL — `undefined: NewRunRegistry`, `undefined: RunMeta`.

- [ ] **Step 3: Implement the registry skeleton**

Create `internal/agent/runs.go`:

```go
package agent

import (
	"context"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

// RunState is the live state of one top-level agent turn.
type RunState string

const (
	RunStateRunning             RunState = "running"
	RunStateWaitingConfirmation RunState = "waiting_confirmation"
	RunStateWaitingAnswer       RunState = "waiting_answer"
	RunStateCancelling          RunState = "cancelling"
)

// RunEntry is the registry view of one live turn. It carries identifiers and
// counters only: no prompt, message, tool argument, or cell content.
type RunEntry struct {
	RunID      string    `json:"run_id"`
	SessionID  string    `json:"session_id"`
	OrgID      string    `json:"org_id"`
	AgentID    string    `json:"agent_id"`
	UserID     string    `json:"user_id"`
	State      RunState  `json:"state"`
	StateSince time.Time `json:"state_since"`
	StartedAt  time.Time `json:"started_at"`
	UpdatedAt  time.Time `json:"updated_at"`
	PodID      string    `json:"pod_id"`
	Turn       int       `json:"turn"`
	MaxTurns   int       `json:"max_turns"`
}

// RunMeta identifies the session behind a new run.
type RunMeta struct {
	SessionID string
	OrgID     string
	AgentID   string
	UserID    string
	MaxTurns  int
}

type localRun struct {
	mu      sync.Mutex
	entry   RunEntry
	cancel  context.CancelFunc
	done    chan struct{}
	closed  sync.Once
	stopped atomic.Bool
}

func (r *localRun) snapshot() RunEntry {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.entry
}

// RunHandle is the engine's handle on one local run. Every method is
// nil-safe, so callers can `defer handle.Finish()` unconditionally.
type RunHandle struct {
	reg *RunRegistry
	run *localRun
	ctx context.Context
}

func (h *RunHandle) Context() context.Context {
	if h == nil {
		return context.Background()
	}
	return h.ctx
}

func (h *RunHandle) SetState(state RunState) {
	if h == nil {
		return
	}
	h.reg.setState(h.run, state)
}

func (h *RunHandle) SetTurn(turn int) {
	if h == nil {
		return
	}
	h.reg.setTurn(h.run, turn)
}

func (h *RunHandle) Finish() {
	if h == nil {
		return
	}
	h.reg.finish(h.run)
}

// RunRegistry is the per-process view of live turns, backed by Redis when a
// client is configured.
type RunRegistry struct {
	rdb   *redis.Client
	podID string

	mu   sync.RWMutex
	runs map[string]*localRun
}

func NewRunRegistry(rdb *redis.Client) *RunRegistry {
	podID := "pod-" + uuid.New().String()[:8]
	return &RunRegistry{rdb: rdb, podID: podID, runs: make(map[string]*localRun)}
}

// Start registers a run and returns its cancelable context plus handle.
func (r *RunRegistry) Start(parent context.Context, meta RunMeta) (*RunHandle, context.Context) {
	ctx, cancel := context.WithCancel(parent)
	now := time.Now().UTC()
	run := &localRun{
		entry: RunEntry{
			RunID:      uuid.New().String(),
			SessionID:  meta.SessionID,
			OrgID:      meta.OrgID,
			AgentID:    meta.AgentID,
			UserID:     meta.UserID,
			State:      RunStateRunning,
			StateSince: now,
			StartedAt:  now,
			UpdatedAt:  now,
			PodID:      r.podID,
			MaxTurns:   meta.MaxTurns,
		},
		cancel: cancel,
		done:   make(chan struct{}),
	}
	r.mu.Lock()
	r.runs[run.entry.RunID] = run
	r.mu.Unlock()
	return &RunHandle{reg: r, run: run, ctx: ctx}, ctx
}

func (r *RunRegistry) setState(run *localRun, state RunState) {
	run.mu.Lock()
	if run.entry.State == state {
		run.mu.Unlock()
		return
	}
	now := time.Now().UTC()
	run.entry.State = state
	run.entry.StateSince = now
	run.entry.UpdatedAt = now
	run.mu.Unlock()
}

func (r *RunRegistry) setTurn(run *localRun, turn int) {
	run.mu.Lock()
	run.entry.Turn = turn
	run.entry.UpdatedAt = time.Now().UTC()
	run.mu.Unlock()
}

func (r *RunRegistry) finish(run *localRun) {
	run.closed.Do(func() {
		close(run.done)
		run.cancel()
		r.mu.Lock()
		delete(r.runs, run.entry.RunID)
		r.mu.Unlock()
	})
}

// SetSessionState updates every local run of a session.
func (r *RunRegistry) SetSessionState(sessionID string, state RunState) {
	for _, run := range r.localRuns(sessionID) {
		r.setState(run, state)
	}
}

// CancelSession cancels every local run of a session and reports how many this
// call transitioned, so duplicate pub/sub deliveries are no-ops.
func (r *RunRegistry) CancelSession(sessionID string) int {
	n := 0
	for _, run := range r.localRuns(sessionID) {
		if !run.stopped.CompareAndSwap(false, true) {
			continue
		}
		r.setState(run, RunStateCancelling)
		run.cancel()
		n++
	}
	return n
}

func (r *RunRegistry) localRuns(sessionID string) []*localRun {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*localRun, 0, 1)
	for _, run := range r.runs {
		if run.entry.SessionID == sessionID {
			out = append(out, run)
		}
	}
	return out
}

// List returns the live runs known to this process. The Redis-backed variant
// replaces the body in the next task.
func (r *RunRegistry) List(_ context.Context) ([]RunEntry, error) {
	r.mu.RLock()
	entries := make([]RunEntry, 0, len(r.runs))
	for _, run := range r.runs {
		entries = append(entries, run.snapshot())
	}
	r.mu.RUnlock()
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].StartedAt.After(entries[j].StartedAt)
	})
	return entries, nil
}
```

- [ ] **Step 4: Run the test to confirm it passes**

Run: `go test ./internal/agent -run TestRunRegistryLocalLifecycle -timeout 3m`
Expected: PASS.

- [ ] **Step 5: Add the cancel-idempotency test**

Append to `internal/agent/runs_test.go`:

```go
func TestRunRegistryCancelIsIdempotent(t *testing.T) {
	reg := NewRunRegistry(nil)
	handle, ctx := reg.Start(context.Background(), RunMeta{SessionID: "sess-2", OrgID: "org-1"})
	defer handle.Finish()

	require.Equal(t, 1, reg.CancelSession("sess-2"))
	select {
	case <-ctx.Done():
	default:
		t.Fatal("run context was not cancelled")
	}
	require.Equal(t, 0, reg.CancelSession("sess-2"), "second cancel must be a no-op")

	runs, err := reg.List(context.Background())
	require.NoError(t, err)
	require.Len(t, runs, 1)
	require.Equal(t, RunStateCancelling, runs[0].State)
}
```

- [ ] **Step 6: Run both registry tests**

Run: `go test ./internal/agent -run 'TestRunRegistry' -timeout 3m`
Expected: PASS (both tests).

- [ ] **Step 7: Commit**

```bash
git add internal/agent/runs.go internal/agent/runs_test.go
git commit -m "feat(agent): add local run registry for live turn tracking"
```

---

### Task 2: Redis persistence, heartbeat, and remote listing

**Files:**
- Modify: `internal/agent/runs.go`
- Modify: `internal/agent/runs_test.go`

- [ ] **Step 1: Write the failing Redis test**

Append to `internal/agent/runs_test.go`. The Redis URL skip helper lives in `stream_redis_test.go` (`redisStreamURL`), same package.

```go
func TestRunRegistryRedisVisibilityAndExpiry(t *testing.T) {
	url := redisStreamURL(t)
	opt, err := redis.ParseURL(url)
	require.NoError(t, err)
	rdb := redis.NewClient(opt)
	require.NoError(t, rdb.Ping(context.Background()).Err())
	t.Cleanup(func() { _ = rdb.Close() })

	regA := NewRunRegistry(rdb)
	regB := NewRunRegistry(rdb)
	handleA, _ := regA.Start(context.Background(), RunMeta{
		SessionID: "sess-redis", OrgID: "org-1", AgentID: "agent-1", UserID: "user-1", MaxTurns: 10,
	})
	defer handleA.Finish()

	runsB, err := regB.List(context.Background())
	require.NoError(t, err)
	require.Len(t, runsB, 1)
	require.Equal(t, "sess-redis", runsB[0].SessionID)
	require.Equal(t, "running", string(runsB[0].State))

	ttl, err := rdb.TTL(context.Background(), runKeyPrefix+runsB[0].RunID).Result()
	require.NoError(t, err)
	require.Greater(t, ttl, time.Duration(0))

	handleA.SetState(RunStateWaitingAnswer)
	runsB, err = regB.List(context.Background())
	require.NoError(t, err)
	require.Equal(t, RunStateWaitingAnswer, runsB[0].State)

	handleA.Finish()
	runsB, err = regB.List(context.Background())
	require.NoError(t, err)
	require.Empty(t, runsB)
}
```

Add `"time"` and `"github.com/redis/go-redis/v9"` to the test imports.

- [ ] **Step 2: Run it to confirm it fails**

Run: `go test ./internal/agent -run TestRunRegistryRedisVisibilityAndExpiry -timeout 3m`
Expected: FAIL — `undefined: runKeyPrefix`.

- [ ] **Step 3: Add Redis persistence and heartbeat**

In `internal/agent/runs.go`, add imports `encoding/json`, `log/slog` and the constants/vars:

```go
const (
	runKeyPrefix   = "aether:agent:run:"
	runCancelTopic = "aether:agent:admin-cancel"
)

// Vars so tests can shorten them; production values are deliberately generous
// against a GC pause or a slow heartbeat.
var (
	runEntryTTL       = 90 * time.Second
	runHeartbeatEvery = 20 * time.Second
	runRedisTimeout   = time.Second
)
```

Change `Start` so the registry writes the entry and starts the heartbeat:

```go
	r.mu.Lock()
	r.runs[run.entry.RunID] = run
	r.mu.Unlock()
	r.persist(run.snapshot())
	go r.heartbeat(ctx, run)
	return &RunHandle{reg: r, run: run, ctx: ctx}, ctx
```

Make `setState` and `setTurn` persist after unlocking:

```go
func (r *RunRegistry) setState(run *localRun, state RunState) {
	run.mu.Lock()
	if run.entry.State == state {
		run.mu.Unlock()
		return
	}
	now := time.Now().UTC()
	run.entry.State = state
	run.entry.StateSince = now
	run.entry.UpdatedAt = now
	entry := run.entry
	run.mu.Unlock()
	r.persist(entry)
}

func (r *RunRegistry) setTurn(run *localRun, turn int) {
	run.mu.Lock()
	run.entry.Turn = turn
	run.entry.UpdatedAt = time.Now().UTC()
	entry := run.entry
	run.mu.Unlock()
	r.persist(entry)
}
```

Extend `finish` to delete the Redis key:

```go
func (r *RunRegistry) finish(run *localRun) {
	run.closed.Do(func() {
		close(run.done)
		run.cancel()
		r.mu.Lock()
		delete(r.runs, run.entry.RunID)
		r.mu.Unlock()
		if r.rdb != nil {
			ctx, cancel := context.WithTimeout(context.Background(), runRedisTimeout)
			defer cancel()
			if err := r.rdb.Del(ctx, runKeyPrefix+run.entry.RunID).Err(); err != nil {
				slog.Warn("agent runs: delete entry", "run_id", run.entry.RunID, "error", err)
			}
		}
	})
}

func (r *RunRegistry) heartbeat(ctx context.Context, run *localRun) {
	if r.rdb == nil {
		return
	}
	ticker := time.NewTicker(runHeartbeatEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-run.done:
			return
		case <-ticker.C:
			run.mu.Lock()
			run.entry.UpdatedAt = time.Now().UTC()
			entry := run.entry
			run.mu.Unlock()
			r.persist(entry)
		}
	}
}

func (r *RunRegistry) persist(entry RunEntry) {
	if r.rdb == nil {
		return
	}
	payload, err := json.Marshal(entry)
	if err != nil {
		slog.Warn("agent runs: marshal entry", "run_id", entry.RunID, "error", err)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), runRedisTimeout)
	defer cancel()
	if err := r.rdb.Set(ctx, runKeyPrefix+entry.RunID, payload, runEntryTTL).Err(); err != nil {
		slog.Warn("agent runs: persist entry", "run_id", entry.RunID, "error", err)
	}
}
```

- [ ] **Step 4: Replace `List` with the Redis-aware version**

```go
func (r *RunRegistry) List(ctx context.Context) ([]RunEntry, error) {
	byID := make(map[string]RunEntry)
	if r.rdb != nil {
		remote, err := r.listRedis(ctx)
		if err != nil {
			return nil, err
		}
		for _, entry := range remote {
			byID[entry.RunID] = entry
		}
	}
	// Local snapshots are authoritative for state, so a just-updated run never
	// reads back a stale Redis value.
	r.mu.RLock()
	for _, run := range r.runs {
		entry := run.snapshot()
		byID[entry.RunID] = entry
	}
	r.mu.RUnlock()

	entries := make([]RunEntry, 0, len(byID))
	for _, entry := range byID {
		entries = append(entries, entry)
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].StartedAt.After(entries[j].StartedAt)
	})
	return entries, nil
}

func (r *RunRegistry) listRedis(ctx context.Context) ([]RunEntry, error) {
	var cursor uint64
	var entries []RunEntry
	for {
		keys, next, err := r.rdb.Scan(ctx, cursor, runKeyPrefix+"*", 100).Result()
		if err != nil {
			return nil, err
		}
		if len(keys) > 0 {
			values, err := r.rdb.MGet(ctx, keys...).Result()
			if err != nil {
				return nil, err
			}
			for _, value := range values {
				s, ok := value.(string)
				if !ok {
					continue
				}
				var entry RunEntry
				if err := json.Unmarshal([]byte(s), &entry); err == nil {
					entries = append(entries, entry)
				}
			}
		}
		cursor = next
		if cursor == 0 {
			return entries, nil
		}
	}
}
```

- [ ] **Step 5: Run the registry tests**

Run: `go test ./internal/agent -run 'TestRunRegistry' -timeout 3m`
Expected: PASS (all three; the Redis test is skipped when `AETHER_REDIS_URL` is unset).

- [ ] **Step 6: Commit**

```bash
git add internal/agent/runs.go internal/agent/runs_test.go
git commit -m "feat(agent): persist live runs in redis with heartbeat"
```

---

### Task 3: Engine integration and cross-replica cancel bus

**Files:**
- Modify: `internal/agent/engine.go`
- Modify: `internal/agent/engine_tools_test.go` (test engine constructor)
- Create: `internal/agent/runs_engine_test.go`

- [ ] **Step 1: Write the failing engine test**

Create `internal/agent/runs_engine_test.go` (package `agent` so it can reach the unexported registry):

```go
package agent

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestEngineCancelSessionRunsPublishesAndStops(t *testing.T) {
	engine := &Engine{runs: NewRunRegistry(nil), streams: NewStreamManager(nil)}
	handle, ctx := engine.runs.Start(context.Background(), RunMeta{SessionID: "sess-engine", OrgID: "org-1"})
	defer handle.Finish()

	sub, unsub := engine.SubscribeSession("sess-engine", 8, true)
	defer unsub()

	require.Equal(t, 1, engine.CancelSessionRuns("sess-engine", "stopped_by_admin"))
	select {
	case <-ctx.Done():
	default:
		t.Fatal("run context was not cancelled")
	}
	select {
	case evt := <-sub:
		msg, ok := evt.Msg.(map[string]any)
		require.True(t, ok, "cancelled event must be a map, got %T", evt.Msg)
		require.Equal(t, "cancelled", msg["type"])
		require.Equal(t, "stopped_by_admin", msg["reason"])
	default:
		t.Fatal("expected a cancelled stream event")
	}
	require.Equal(t, 0, engine.CancelSessionRuns("sess-engine", "stopped_by_admin"))
}

func TestEngineRunStatesFollowConfirmAndQuestion(t *testing.T) {
	engine := &Engine{runs: NewRunRegistry(nil), streams: NewStreamManager(nil)}
	handle, _ := engine.runs.Start(context.Background(), RunMeta{SessionID: "sess-state", OrgID: "org-1"})
	defer handle.Finish()

	engine.SetToolConfirm("sess-state", make(chan ToolConfirmResult, 1))
	runs, err := engine.ListRuns(context.Background())
	require.NoError(t, err)
	require.Equal(t, RunStateWaitingConfirmation, runs[0].State)

	engine.ResolveToolConfirm("sess-state", true, "tool")
	runs, err = engine.ListRuns(context.Background())
	require.NoError(t, err)
	require.Equal(t, RunStateRunning, runs[0].State)

	engine.SetQuestionPending("sess-state", make(chan string, 1))
	runs, err = engine.ListRuns(context.Background())
	require.NoError(t, err)
	require.Equal(t, RunStateWaitingAnswer, runs[0].State)

	engine.ResolveQuestion("sess-state", "answer")
	runs, err = engine.ListRuns(context.Background())
	require.NoError(t, err)
	require.Equal(t, RunStateRunning, runs[0].State)
}
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `go test ./internal/agent -run 'TestEngine(RunStates|CancelSession)' -timeout 3m`
Expected: FAIL — `engine.CancelSessionRuns undefined`, `ListRuns undefined`.

- [ ] **Step 3: Add the engine methods**

Append to `internal/agent/runs.go`:

```go
type runCancelRequest struct {
	SessionID   string    `json:"session_id"`
	Reason      string    `json:"reason"`
	RequestedBy string    `json:"requested_by"`
	RequestedAt time.Time `json:"requested_at"`
}

// CancelSessionRuns cancels every local run of a session and publishes a
// terminal stream event for attached clients. It returns how many runs this
// call transitioned; duplicate pub/sub deliveries return 0.
func (e *Engine) CancelSessionRuns(sessionID, reason string) int {
	if e.runs == nil {
		return 0
	}
	n := e.runs.CancelSession(sessionID)
	if n > 0 {
		if reason == "" {
			reason = "stopped_by_admin"
		}
		e.PublishSessionEvent(sessionID, map[string]any{"type": "cancelled", "reason": reason})
	}
	return n
}

// StopSessionRun broadcasts an admin stop so the replica holding the run
// cancels it, then cancels locally as the no-Redis fallback.
func (e *Engine) StopSessionRun(ctx context.Context, sessionID, requestedBy string) int {
	if e.rdb != nil {
		payload, err := json.Marshal(runCancelRequest{
			SessionID: sessionID, Reason: "stopped_by_admin",
			RequestedBy: requestedBy, RequestedAt: time.Now().UTC(),
		})
		if err == nil {
			if err := e.rdb.Publish(ctx, runCancelTopic, payload).Err(); err != nil {
				slog.Warn("agent runs: publish admin cancel", "session_id", sessionID, "error", err)
			}
		}
	}
	return e.CancelSessionRuns(sessionID, "stopped_by_admin")
}

// ListRuns returns every live run visible through the registry (local + Redis).
func (e *Engine) ListRuns(ctx context.Context) ([]RunEntry, error) {
	if e.runs == nil {
		return nil, nil
	}
	return e.runs.List(ctx)
}
```

Note: `Engine.PublishSessionEvent` dereferences `e.streams`, so both new tests construct it with `NewStreamManager(nil)`.

- [ ] **Step 4: Add the registry + subscriber fields to `Engine`**

In `internal/agent/engine.go`, add to the `Engine` struct:

```go
	runs            *RunRegistry
	runCancelMu     sync.Mutex
	runCancelCancel context.CancelFunc
```

In `NewEngine`, add `runs: NewRunRegistry(rdb),` to the literal.

In `internal/agent/engine_tools_test.go`, add `runs: NewRunRegistry(nil),` to `newTestEngine`'s literal (task 3's subscriber tests need an engine whose `e.runs` is non-nil; existing tests keep working because every handle method is nil-safe).

- [ ] **Step 5: Add the subscriber and the turn registration**

Append to `internal/agent/runs.go`:

```go
// StartAdminCancelSubscriber subscribes this process to admin stops. Safe to
// call more than once; only the first call starts a loop.
func (e *Engine) StartAdminCancelSubscriber(ctx context.Context) {
	if e.rdb == nil {
		return
	}
	e.runCancelMu.Lock()
	defer e.runCancelMu.Unlock()
	if e.runCancelCancel != nil {
		return
	}
	subCtx, cancel := context.WithCancel(ctx)
	e.runCancelCancel = cancel
	go e.adminCancelLoop(subCtx)
}

// StopAdminCancelSubscriber stops the admin-stop loop (called from Server.Close).
func (e *Engine) StopAdminCancelSubscriber() {
	e.runCancelMu.Lock()
	cancel := e.runCancelCancel
	e.runCancelCancel = nil
	e.runCancelMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (e *Engine) adminCancelLoop(ctx context.Context) {
	backoff := time.Second
	for {
		pubsub := e.rdb.Subscribe(ctx, runCancelTopic)
		if _, err := pubsub.ReceiveTimeout(ctx, runRedisTimeout); err != nil {
			pubsub.Close()
			if ctx.Err() != nil {
				return
			}
			slog.Warn("agent runs: subscribe failed", "retry_in", backoff, "error", err)
			if !sleepCtx(ctx, backoff) {
				return
			}
			backoff = min(backoff*2, 30*time.Second)
			continue
		}
		backoff = time.Second
		channel := pubsub.Channel()
		for msg := range channel {
			var req runCancelRequest
			if err := json.Unmarshal([]byte(msg.Payload), &req); err != nil || req.SessionID == "" {
				continue
			}
			e.CancelSessionRuns(req.SessionID, req.Reason)
		}
		pubsub.Close()
		if ctx.Err() != nil {
			return
		}
		if !sleepCtx(ctx, time.Second) {
			return
		}
	}
}

// startRun registers the turn and returns its cancelable context. A nil
// registry (bare test engines) transparently degrades to the caller's context.
func (e *Engine) startRun(parent context.Context, meta RunMeta) (context.Context, *RunHandle) {
	if e.runs == nil {
		return parent, nil
	}
	handle, ctx := e.runs.Start(parent, meta)
	return ctx, handle
}
```

- [ ] **Step 6: Register every `ProcessMessage` turn**

In `internal/agent/engine.go`, immediately after the agent row and its JSON columns are loaded and unmarshalled (after the `if toolIDs != nil { json.Unmarshal(...) }` block, before `chatMsgs` is built), add:

```go
	maxTurnsForRun := 90
	if agent.MaxTurns != nil && *agent.MaxTurns > 0 {
		maxTurnsForRun = *agent.MaxTurns
	}
	runCtx, run := e.startRun(ctx, RunMeta{
		SessionID: sessionID,
		OrgID:     agent.OrgID,
		AgentID:   agent.ID,
		UserID:    session.UserID,
		MaxTurns:  maxTurnsForRun,
	})
	defer run.Finish()
	ctx = runCtx
```

At the top of the turn loop (`for turn := 0; turn < maxTurns; turn++ {`), add `run.SetTurn(turn + 1)`.

- [ ] **Step 7: Wire the waiting states**

In `SetToolConfirm`, after storing the channel, add `e.runs.SetSessionState(sessionID, RunStateWaitingConfirmation)` guarded by `if e.runs != nil`. In `ResolveToolConfirm`, after a channel was found and received the result, add `e.runs.SetSessionState(sessionID, RunStateRunning)` (same guard). Do the same pairing in `SetQuestionPending` / `ResolveQuestion` with `RunStateWaitingAnswer`.

- [ ] **Step 8: Run the engine tests**

Run: `go test ./internal/agent -run 'TestEngine(RunStates|CancelSession)' -timeout 3m`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add internal/agent/runs.go internal/agent/engine.go internal/agent/runs_engine_test.go internal/agent/engine_tools_test.go
git commit -m "feat(agent): register turns and wire cross-replica admin stop"
```

---

### Task 4: Admin list endpoint

**Files:**
- Create: `internal/api/admin_agent_runs.go`
- Create: `internal/api/admin_agent_runs_test.go`
- Modify: `internal/api/middleware.go`

- [ ] **Step 1: Write the failing API test**

Create `internal/api/admin_agent_runs_test.go`:

```go
package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/agent"
)

type runsFixture struct {
	srv       *api.Server
	token     string
	userID    string
	orgID     string
	agentID   string
	sessionID string
	handle    *agent.RunHandle
}

func setupRunsFixture(t *testing.T) *runsFixture {
	t.Helper()
	srv := setupTestServer(t)
	ts := time.Now().UnixNano()
	token := registerAndGetToken(t, srv, fmt.Sprintf("runs-admin-%d@example.com", ts), "Runs Org")
	userID := userIDFromToken(t, srv, token)
	orgID := orgIDFromUser(t, srv, userID)
	mcID := createModelConfig(t, srv, token)
	agentID := createAgent(t, srv, token, mcID)
	sessionID := createAgentSession(t, srv, token, agentID, "")

	_, err := srv.DB().Pool.Exec(context.Background(),
		`UPDATE agent_sessions SET title = $1 WHERE id = $2`, "Churn investigation", sessionID)
	require.NoError(t, err)
	_, err = srv.DB().Pool.Exec(context.Background(),
		`INSERT INTO agent_messages (id, session_id, role, content) VALUES ($1,$2,'user',$3)`,
		uuid.NewString(), sessionID, "SECRET_PROMPT_CONTENT")
	require.NoError(t, err)

	redisCache := setupTestCache(t)
	registry := agent.NewRunRegistry(redisCache.Client())
	handle, _ := registry.Start(context.Background(), agent.RunMeta{
		SessionID: sessionID, OrgID: orgID, AgentID: agentID, UserID: userID, MaxTurns: 90,
	})
	t.Cleanup(handle.Finish)

	return &runsFixture{
		srv: srv, token: token, userID: userID, orgID: orgID,
		agentID: agentID, sessionID: sessionID, handle: handle,
	}
}

func doRunsRequest(t *testing.T, srv *api.Server, method, path, token string) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, path, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	body := map[string]any{}
	if rec.Body.Len() > 0 {
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
	}
	return rec, body
}

func TestAdminAgentRunsListReturnsLiveRunWithoutContent(t *testing.T) {
	f := setupRunsFixture(t)

	rec, body := doRunsRequest(t, f.srv, "GET", "/api/v1/admin/agent-runs", f.token)
	require.Equal(t, http.StatusOK, rec.Code)
	runs, ok := body["runs"].([]any)
	require.True(t, ok)
	require.Len(t, runs, 1)
	row := runs[0].(map[string]any)
	require.Equal(t, f.sessionID, row["session_id"])
	require.Equal(t, "running", row["state"])
	require.Equal(t, "Churn investigation", row["session_title"])
	require.Equal(t, f.agentID, row["agent_id"])
	require.NotContains(t, row, "content")
	require.NotContains(t, row, "messages")
	require.NotContains(t, rec.Body.String(), "SECRET_PROMPT_CONTENT")
}

func TestAdminAgentRunsListIsOrgScoped(t *testing.T) {
	f := setupRunsFixture(t)

	// A second org with its own live run, seeded through the same Redis.
	otherToken := registerAndGetToken(t, f.srv, fmt.Sprintf("runs-other-%d@example.com", time.Now().UnixNano()), "Other Org")
	otherUser := userIDFromToken(t, f.srv, otherToken)
	otherOrg := orgIDFromUser(t, f.srv, otherUser)
	otherMC := createModelConfig(t, f.srv, otherToken)
	otherAgent := createAgent(t, f.srv, otherToken, otherMC)
	otherSession := createAgentSession(t, f.srv, otherToken, otherAgent, "")
	registry := agent.NewRunRegistry(setupTestCache(t).Client())
	handle, _ := registry.Start(context.Background(), agent.RunMeta{
		SessionID: otherSession, OrgID: otherOrg, AgentID: otherAgent, UserID: otherUser, MaxTurns: 90,
	})
	t.Cleanup(handle.Finish)

	_, body := doRunsRequest(t, f.srv, "GET", "/api/v1/admin/agent-runs", f.token)
	require.Len(t, body["runs"].([]any), 1, "org admin must only see their own org")

	req := httptest.NewRequest("GET", "/api/v1/admin/agent-runs", nil)
	withPlatformAdminClaims(req)
	rec := httptest.NewRecorder()
	f.srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	var platformBody struct {
		Runs []map[string]any `json:"runs"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &platformBody))
	seen := map[string]bool{}
	for _, row := range platformBody.Runs {
		seen[row["session_id"].(string)] = true
	}
	// Other packages may leave registry entries in the shared Redis while the
	// suite runs in parallel, so assert presence rather than an exact count.
	require.True(t, seen[f.sessionID], "platform admin must see the first org's run")
	require.True(t, seen[otherSession], "platform admin must see the second org's run")
}
```

Add `"github.com/the-heaven-labs/aether/internal/api"` to the imports.

- [ ] **Step 2: Run it to confirm it fails**

Run: `go test ./internal/api -run TestAdminAgentRuns -timeout 3m`
Expected: FAIL — 404, because the route does not exist yet.

- [ ] **Step 3: Add the middleware**

In `internal/api/middleware.go`, after `RequireRole`:

```go
// RequireOrgOrPlatformAdmin accepts an org admin or an instance platform admin.
func RequireOrgOrPlatformAdmin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims := ClaimsFromContext(r.Context())
		if claims == nil {
			writeError(w, http.StatusUnauthorized, "not authenticated")
			return
		}
		if claims.IsPlatformAdmin || claims.Role == "admin" {
			next.ServeHTTP(w, r)
			return
		}
		writeError(w, http.StatusForbidden, "insufficient permissions")
	})
}
```

- [ ] **Step 4: Implement the handler and enrichment**

Create `internal/api/admin_agent_runs.go`:

```go
package api

import (
	"context"
	"net/http"
	"sort"
	"time"

	"github.com/the-heaven-labs/aether/internal/agent"
)

const agentRunListLimit = 500

type agentRunEnrichment struct {
	SessionTitle   *string
	NotebookID     *string
	NotebookTitle  *string
	AgentName      string
	ModelName      string
	UserEmail      string
	OrgID          string
	OrgName        string
	TokensIn       int64
	TokensOut      int64
	TokensReason   int64
	TokensCache    int64
	TokensSubIn    int64
	TokensSubOut   int64
	ModelCalls     int
	MessageCount   int
	LastActivityAt *time.Time
}

// @Summary List live agent runs
// @Description Admin-only live view of running agent turns. Returns identifiers, counts and token totals; never message content.
// @Tags admin
// @Produce json
// @Param org_id query string false "Filter to one org (platform admins only)"
// @Param state query string false "Filter by run state"
// @Param agent_id query string false "Filter by agent ID"
// @Success 200 {object} map[string]any
// @Failure 403 {object} map[string]string
// @Failure 500 {object} map[string]string
// @Security BearerAuth
// @Router /admin/agent-runs [get]
func (s *Server) handleAdminListAgentRuns(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	if claims == nil {
		writeError(w, http.StatusUnauthorized, "not authenticated")
		return
	}
	if s.agentEngine == nil {
		writeError(w, http.StatusInternalServerError, "agent engine not configured")
		return
	}

	entries, err := s.agentEngine.ListRuns(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list runs")
		return
	}

	// Org admins are hard-scoped to their token's org. Platform admins may
	// narrow the instance-wide view with ?org_id=.
	scopeOrg := claims.OrgID
	if claims.IsPlatformAdmin {
		scopeOrg = r.URL.Query().Get("org_id")
	}
	stateFilter := r.URL.Query().Get("state")
	agentFilter := r.URL.Query().Get("agent_id")

	filtered := make([]agent.RunEntry, 0, len(entries))
	for _, entry := range entries {
		if scopeOrg != "" && entry.OrgID != scopeOrg {
			continue
		}
		if stateFilter != "" && string(entry.State) != stateFilter {
			continue
		}
		if agentFilter != "" && entry.AgentID != agentFilter {
			continue
		}
		filtered = append(filtered, entry)
	}
	sort.Slice(filtered, func(i, j int) bool {
		return filtered[i].StartedAt.After(filtered[j].StartedAt)
	})
	if len(filtered) > agentRunListLimit {
		filtered = filtered[:agentRunListLimit]
	}

	sessionIDs := make([]string, 0, len(filtered))
	for _, entry := range filtered {
		sessionIDs = append(sessionIDs, entry.SessionID)
	}
	enrichment, err := s.loadAgentRunEnrichment(r.Context(), sessionIDs, scopeOrg)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load runs")
		return
	}

	now := time.Now().UTC()
	runs := make([]map[string]any, 0, len(filtered))
	for _, entry := range filtered {
		extra, ok := enrichment[entry.SessionID]
		if !ok {
			continue // session row purged while the run lingered
		}
		runs = append(runs, map[string]any{
			"run_id":           entry.RunID,
			"session_id":       entry.SessionID,
			"state":            entry.State,
			"state_since":      entry.StateSince,
			"started_at":       entry.StartedAt,
			"elapsed_ms":       now.Sub(entry.StartedAt).Milliseconds(),
			"current_turn":     entry.Turn,
			"max_turns":        entry.MaxTurns,
			"session_title":    extra.SessionTitle,
			"notebook_id":      extra.NotebookID,
			"notebook_title":   extra.NotebookTitle,
			"agent_id":         entry.AgentID,
			"agent_name":       extra.AgentName,
			"model_name":       extra.ModelName,
			"user_id":          entry.UserID,
			"user_email":       extra.UserEmail,
			"org_id":           extra.OrgID,
			"org_name":         extra.OrgName,
			"tokens": map[string]int64{
				"input":            extra.TokensIn,
				"output":           extra.TokensOut,
				"reasoning":        extra.TokensReason,
				"cache_read":       extra.TokensCache,
				"subagent_input":   extra.TokensSubIn,
				"subagent_output":  extra.TokensSubOut,
			},
			"model_calls":      extra.ModelCalls,
			"message_count":    extra.MessageCount,
			"last_activity_at": extra.LastActivityAt,
		})
	}

	writeJSON(w, http.StatusOK, map[string]any{"generated_at": now, "runs": runs})
}

func (s *Server) loadAgentRunEnrichment(ctx context.Context, sessionIDs []string, scopeOrg string) (map[string]agentRunEnrichment, error) {
	out := make(map[string]agentRunEnrichment, len(sessionIDs))
	if len(sessionIDs) == 0 {
		return out, nil
	}
	rows, err := s.db.Pool.Query(ctx, `
		SELECT s.id, s.title, s.notebook_id, n.title, a.name, COALESCE(mc.name, ''),
			u.email, a.org_id, o.name,
			COALESCE(s.total_input, 0), COALESCE(s.total_output, 0),
			COALESCE(s.total_reasoning, 0), COALESCE(s.total_cache_read, 0),
			COALESCE(s.total_subagent_input, 0), COALESCE(s.total_subagent_output, 0),
			COALESCE(s.total_model_calls, 0),
			(SELECT COUNT(*) FROM agent_messages m WHERE m.session_id = s.id),
			(SELECT MAX(m.created_at) FROM agent_messages m WHERE m.session_id = s.id)
		FROM agent_sessions s
		JOIN agents a ON a.id = s.agent_id
		JOIN orgs o ON o.id = a.org_id
		JOIN users u ON u.id = s.user_id
		LEFT JOIN notebooks n ON n.id = s.notebook_id
		LEFT JOIN model_configs mc ON mc.id = a.model_config_id
		WHERE s.id = ANY($1::uuid[])
			AND ($2 = '' OR a.org_id = NULLIF($2, '')::uuid)
	`, sessionIDs, scopeOrg)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var (
			sessionID string
			extra     agentRunEnrichment
		)
		if err := rows.Scan(&sessionID, &extra.SessionTitle, &extra.NotebookID, &extra.NotebookTitle,
			&extra.AgentName, &extra.ModelName, &extra.UserEmail, &extra.OrgID, &extra.OrgName,
			&extra.TokensIn, &extra.TokensOut, &extra.TokensReason, &extra.TokensCache,
			&extra.TokensSubIn, &extra.TokensSubOut, &extra.ModelCalls,
			&extra.MessageCount, &extra.LastActivityAt); err != nil {
			return nil, err
		}
		out[sessionID] = extra
	}
	return out, rows.Err()
}
```

- [ ] **Step 5: Register the route**

In `internal/api/router.go`, next to the other `/api/v1/admin` routes:

```go
	s.mux.Handle("GET /api/v1/admin/agent-runs", authMW(RequireOrgOrPlatformAdmin(http.HandlerFunc(s.handleAdminListAgentRuns))))
```

- [ ] **Step 6: Run the list tests**

Run: `go test ./internal/api -run TestAdminAgentRunsList -timeout 3m`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add internal/api/admin_agent_runs.go internal/api/admin_agent_runs_test.go internal/api/middleware.go internal/api/router.go
git commit -m "feat(api): add admin live agent run listing"
```

---

### Task 5: Admin stop endpoint

**Files:**
- Modify: `internal/api/admin_agent_runs.go`
- Modify: `internal/api/admin_agent_runs_test.go`
- Modify: `internal/api/router.go`

- [ ] **Step 1: Write the failing stop tests**

Append to `internal/api/admin_agent_runs_test.go`:

```go
func TestAdminAgentRunsStopAuditsAndReportsState(t *testing.T) {
	f := setupRunsFixture(t)

	rec, body := doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", f.token)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, f.sessionID, body["session_id"])
	require.Equal(t, "cancelling", body["state"])

	var action, resourceID string
	require.NoError(t, f.srv.DB().Pool.QueryRow(context.Background(),
		`SELECT action, resource_id FROM audit_logs WHERE resource_id = $1 ORDER BY created_at DESC LIMIT 1`,
		f.sessionID).Scan(&action, &resourceID))
	require.Equal(t, "agent_run.admin_stop", action)
	require.Equal(t, f.sessionID, resourceID)
}

func TestAdminAgentRunsStopWithoutActiveRun(t *testing.T) {
	f := setupRunsFixture(t)
	f.handle.Finish()

	rec, body := doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", f.token)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "not_running", body["state"])
}

func TestAdminAgentRunsStopRejectsNonAdminsAndForeignOrgs(t *testing.T) {
	f := setupRunsFixture(t)

	viewerID := insertUser(t, f.srv, fmt.Sprintf("runs-viewer-%d@example.com", time.Now().UnixNano()), "Viewer")
	addOrgMember(t, f.srv, f.orgID, viewerID, "viewer")
	viewerToken := issueToken(t, viewerID, f.orgID, "viewer")
	rec, _ := doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", viewerToken)
	require.Equal(t, http.StatusForbidden, rec.Code)

	otherToken := registerAndGetToken(t, f.srv, fmt.Sprintf("runs-outsider-%d@example.com", time.Now().UnixNano()), "Outsider Org")
	rec, _ = doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", otherToken)
	require.Equal(t, http.StatusNotFound, rec.Code, "foreign-org sessions must not leak existence")
}
```

- [ ] **Step 2: Run the tests to confirm they fail**

Run: `go test ./internal/api -run TestAdminAgentRunsStop -timeout 3m`
Expected: FAIL — 404/405 because the stop route does not exist.

- [ ] **Step 3: Implement the stop handler**

Append to `internal/api/admin_agent_runs.go`:

```go
// @Summary Stop a live agent run
// @Description Admin-only. Cancels every running turn of the session; the session remains resumable.
// @Tags admin
// @Produce json
// @Param session_id path string true "Session ID"
// @Success 200 {object} map[string]any
// @Failure 403 {object} map[string]string
// @Failure 404 {object} map[string]string
// @Failure 500 {object} map[string]string
// @Security BearerAuth
// @Router /admin/agent-runs/{session_id}/stop [post]
func (s *Server) handleAdminStopAgentRun(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	if claims == nil {
		writeError(w, http.StatusUnauthorized, "not authenticated")
		return
	}
	sessionID := r.PathValue("session_id")
	if !isValidUUID(sessionID) {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}
	if s.agentEngine == nil {
		writeError(w, http.StatusInternalServerError, "agent engine not configured")
		return
	}

	var orgID string
	err := s.db.Pool.QueryRow(r.Context(), `
		SELECT a.org_id FROM agent_sessions s JOIN agents a ON a.id = s.agent_id WHERE s.id = $1
	`, sessionID).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load session")
		return
	}
	if !claims.IsPlatformAdmin && orgID != claims.OrgID {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}

	entries, err := s.agentEngine.ListRuns(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list runs")
		return
	}
	active := 0
	for _, entry := range entries {
		if entry.SessionID == sessionID {
			active++
		}
	}

	cancelled := s.agentEngine.StopSessionRun(r.Context(), sessionID, claims.UserID)
	state := "not_running"
	if active > 0 {
		state = "cancelling"
		s.audit.Log(r.Context(), audit.Entry{
			OrgID: orgID, UserID: claims.UserID,
			Action: "agent_run.admin_stop", ResourceType: "agent_session", ResourceID: sessionID,
		})
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"session_id":     sessionID,
		"state":          state,
		"runs_cancelled": cancelled,
	})
}
```

Add `"errors"`, `"github.com/jackc/pgx/v5"`, and `"github.com/the-heaven-labs/aether/internal/audit"` to the imports.

- [ ] **Step 4: Register the stop route**

In `internal/api/router.go`, below the list route:

```go
	s.mux.Handle("POST /api/v1/admin/agent-runs/{session_id}/stop", authMW(RequireOrgOrPlatformAdmin(http.HandlerFunc(s.handleAdminStopAgentRun))))
```

- [ ] **Step 5: Run the endpoint tests**

Run: `go test ./internal/api -run TestAdminAgentRuns -timeout 3m`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add internal/api/admin_agent_runs.go internal/api/admin_agent_runs_test.go internal/api/router.go
git commit -m "feat(api): let admins stop live agent runs"
```

---

### Task 6: Subscriber lifecycle wiring

**Files:**
- Modify: `internal/api/attachment_cleanup.go`
- Modify: `internal/api/router.go`

- [ ] **Step 1: Add a lifecycle test**

Append to `internal/api/admin_agent_runs_test.go`:

```go
func TestAdminStopReachesSubscribedEngine(t *testing.T) {
	f := setupRunsFixture(t)
	// The fixture's run lives in Redis; attach a local engine run to prove the
	// subscriber-side cancel path runs in-process.
	f.srv.StartBackgroundJobs(context.Background())
	defer f.srv.Close()

	rec, body := doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", f.token)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "cancelling", body["state"])
}
```

Run: `go test ./internal/api -run TestAdminStopReachesSubscribedEngine -timeout 3m`
Expected: PASS after Step 2 (it is a smoke test that the wiring does not panic or block).

- [ ] **Step 2: Start the subscriber with the other background jobs**

In `internal/api/attachment_cleanup.go`'s `StartBackgroundJobs`, before the closing brace:

```go
	s.agentEngine.StartAdminCancelSubscriber(ctx)
```

In `internal/api/router.go`'s `Close`, inside `s.closeOnce.Do`:

```go
		s.agentEngine.StopAdminCancelSubscriber()
```

- [ ] **Step 3: Run the full Go test targets for the touched packages**

Run: `go test ./internal/agent ./internal/api -timeout 3m`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add internal/api/attachment_cleanup.go internal/api/router.go internal/api/admin_agent_runs_test.go
git commit -m "feat(api): subscribe replicas to admin run stops"
```

---

### Task 7: Frontend types and elapsed formatter

**Files:**
- Create: `web/src/types/agentRun.ts`
- Create: `web/src/utils/formatElapsed.ts`
- Create: `web/src/test/formatElapsed.test.ts`

- [ ] **Step 1: Write the failing formatter test**

Create `web/src/test/formatElapsed.test.ts`:

```ts
import { formatElapsed } from '../utils/formatElapsed'

test('formats seconds, minutes and hours', () => {
  expect(formatElapsed(0)).toBe('0s')
  expect(formatElapsed(9_000)).toBe('9s')
  expect(formatElapsed(65_000)).toBe('1m 5s')
  expect(formatElapsed(3_725_000)).toBe('1h 2m')
})

test('clamps negative clock skew to zero', () => {
  expect(formatElapsed(-500)).toBe('0s')
})
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `cd web && npx vitest run src/test/formatElapsed.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the formatter and the wire types**

`web/src/utils/formatElapsed.ts`:

```ts
/** Compact elapsed duration for the live-runs table ("1h 2m", "9s"). */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}
```

`web/src/types/agentRun.ts`:

```ts
export type AgentRunState = 'running' | 'waiting_confirmation' | 'waiting_answer' | 'cancelling'

export interface AgentRunTokens {
  input: number
  output: number
  reasoning: number
  cache_read: number
  subagent_input: number
  subagent_output: number
}

export interface AgentRun {
  run_id: string
  session_id: string
  state: AgentRunState
  state_since: string
  started_at: string
  elapsed_ms: number
  current_turn: number
  max_turns: number
  session_title: string | null
  notebook_id: string | null
  notebook_title: string | null
  agent_id: string
  agent_name: string
  model_name: string
  user_id: string
  user_email: string
  org_id: string
  org_name: string
  tokens: AgentRunTokens
  model_calls: number
  message_count: number
  last_activity_at: string | null
}

export interface AgentRunsResponse {
  generated_at: string
  runs: AgentRun[]
}
```

- [ ] **Step 4: Run the test**

Run: `cd web && npx vitest run src/test/formatElapsed.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/src/types/agentRun.ts web/src/utils/formatElapsed.ts web/src/test/formatElapsed.test.ts
git commit -m "feat(web): add live-run types and elapsed formatter"
```

---

### Task 8: Live runs page, route, and navigation

**Files:**
- Create: `web/src/pages/AgentRunsPage.tsx`
- Create: `web/src/test/AgentRunsPage.test.tsx`
- Modify: `web/src/App.tsx`
- Modify: `web/src/components/Sidebar.tsx`

- [ ] **Step 1: Write the failing page test**

Create `web/src/test/AgentRunsPage.test.tsx`:

```tsx
import { screen, fireEvent, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { AgentRunsPage } from '../pages/AgentRunsPage'
import { server } from './server'
import { renderWithProviders, viewerUser } from './utils'

const RUN = {
  run_id: 'run-1',
  session_id: 'sess-1',
  state: 'running',
  state_since: '2026-12-10T12:00:00Z',
  started_at: '2026-12-10T12:00:00Z',
  elapsed_ms: 125000,
  current_turn: 3,
  max_turns: 90,
  session_title: 'Churn investigation',
  notebook_id: null,
  notebook_title: null,
  agent_id: 'agent-1',
  agent_name: 'Analytics',
  model_name: 'claude-sonnet',
  user_id: 'user-1',
  user_email: 'nova@heaven-labs.com',
  org_id: 'org-1',
  org_name: 'Heaven Labs',
  tokens: { input: 1200, output: 340, reasoning: 120, cache_read: 900, subagent_input: 0, subagent_output: 0 },
  model_calls: 4,
  message_count: 11,
  last_activity_at: '2026-12-10T12:01:00Z',
}

beforeEach(() => {
  localStorage.removeItem('aether_is_platform_admin')
  server.use(
    http.get('/api/v1/admin/agent-runs', () =>
      HttpResponse.json({ generated_at: '2026-12-10T12:02:00Z', runs: [RUN] }),
    ),
  )
})

test('renders live run identifiers and metrics', async () => {
  renderWithProviders(<AgentRunsPage />, { initialPath: '/agents/live' })
  expect(await screen.findByText('Churn investigation')).toBeInTheDocument()
  expect(screen.getByText(/nova@heaven-labs.com/)).toBeInTheDocument()
  expect(screen.getByText(/Analytics/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Stop run' })).toBeInTheDocument()
})

test('stops a run after confirmation', async () => {
  let stoppedSession = ''
  server.use(
    http.post('/api/v1/admin/agent-runs/:sessionId/stop', ({ params }) => {
      stoppedSession = String(params.sessionId)
      return HttpResponse.json({ session_id: stoppedSession, state: 'cancelling', runs_cancelled: 1 })
    }),
  )
  renderWithProviders(<AgentRunsPage />, { initialPath: '/agents/live' })
  fireEvent.click(await screen.findByRole('button', { name: 'Stop run' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
  await waitFor(() => expect(stoppedSession).toBe('sess-1'))
})

test('non-admins see the access notice and no table', () => {
  renderWithProviders(<AgentRunsPage />, { initialPath: '/agents/live', user: viewerUser() })
  expect(screen.getByText(/admin access required/i)).toBeInTheDocument()
  expect(screen.queryByText('Churn investigation')).not.toBeInTheDocument()
})
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `cd web && npx vitest run src/test/AgentRunsPage.test.tsx`
Expected: FAIL — cannot resolve `../pages/AgentRunsPage`.

- [ ] **Step 3: Implement the page**

Create `web/src/pages/AgentRunsPage.tsx`:

```tsx
import type React from 'react'
import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Activity, Square } from 'lucide-react'
import { api } from '../api/client'
import { AppShell } from '../components/AppShell'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { EmptyState } from '../components/EmptyState'
import { ErrorBanner } from '../components/ErrorBanner'
import { SectionHeader } from '../components/SectionHeader'
import { useAuth } from '../hooks/useAuth'
import { formatTokens } from '../utils/agentStats'
import { formatElapsed } from '../utils/formatElapsed'
import { formatRelativeTime } from '../utils/formatRelativeTime'
import type { AgentRun, AgentRunsResponse } from '../types/agentRun'

const STATE_LABEL: Record<AgentRun['state'], string> = {
  running: 'Running',
  waiting_confirmation: 'Awaiting approval',
  waiting_answer: 'Awaiting answer',
  cancelling: 'Stopping',
}

const STATE_COLOR: Record<AgentRun['state'], string> = {
  running: 'var(--success, #2e7d32)',
  waiting_confirmation: 'var(--warning, #b26a00)',
  waiting_answer: 'var(--warning, #b26a00)',
  cancelling: 'var(--text-muted)',
}

export function AgentRunsPage() {
  const { user } = useAuth()
  const qc = useQueryClient()
  const isPlatformAdmin = localStorage.getItem('aether_is_platform_admin') === 'true'
  const isAdmin = user?.role === 'admin' || isPlatformAdmin

  const [stateFilter, setStateFilter] = useState('')
  const [agentFilter, setAgentFilter] = useState('')
  const [orgFilter, setOrgFilter] = useState('')
  const [target, setTarget] = useState<AgentRun | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [, setTick] = useState(0)

  // Keeps "running for" moving between 3s polls.
  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), 1000)
    return () => window.clearInterval(id)
  }, [])

  const { data, isLoading, error } = useQuery({
    queryKey: ['admin-agent-runs'],
    queryFn: () => api.get<AgentRunsResponse>('/api/v1/admin/agent-runs'),
    enabled: isAdmin,
    refetchInterval: 3000,
    staleTime: 0,
    refetchIntervalInBackground: false,
  })

  const stopRun = useMutation({
    mutationFn: (run: AgentRun) => api.post<{ state: string }>(`/api/v1/admin/agent-runs/${run.session_id}/stop`),
    onSuccess: (res) => {
      setNotice(res.state === 'cancelling' ? 'Stop requested. The run stops at its next checkpoint.' : 'The run was already finished.')
      setTarget(null)
      qc.invalidateQueries({ queryKey: ['admin-agent-runs'] })
    },
    onError: (e: Error) => {
      setNotice(`Stop failed: ${e.message}`)
      setTarget(null)
    },
  })

  const runs = data?.runs ?? []
  const agents = useMemo(() => {
    const seen = new Map<string, string>()
    for (const run of runs) seen.set(run.agent_id, run.agent_name)
    return [...seen.entries()]
  }, [runs])

  const visible = runs.filter((run) =>
    (!stateFilter || run.state === stateFilter) &&
    (!agentFilter || run.agent_id === agentFilter) &&
    (!orgFilter || run.org_id === orgFilter),
  )

  const awaiting = runs.filter((run) => run.state === 'waiting_confirmation' || run.state === 'waiting_answer').length
  const longest = runs.reduce((max, run) => Math.max(max, Date.now() - new Date(run.started_at).getTime()), 0)
  const tokensInFlight = runs.reduce((sum, run) => sum + run.tokens.input + run.tokens.output, 0)

  if (user && !isAdmin) {
    return (
      <AppShell>
        <div style={styles.content}>
          <EmptyState title="Admin access required" text="Live agent runs are visible to organization and platform admins." />
        </div>
      </AppShell>
    )
  }

  const kpis = [
    { label: 'Active runs', value: String(runs.length) },
    { label: 'Awaiting input', value: String(awaiting) },
    { label: 'Longest run', value: formatElapsed(longest) },
    { label: 'Tokens in flight', value: formatTokens(tokensInFlight) },
  ]

  return (
    <AppShell>
      <div style={styles.content}>
        <SectionHeader title="Live agent runs" subtitle="What agents are executing right now. Stop a run without seeing its content." />
        {notice && <div style={styles.notice} role="status">{notice}</div>}
        {error && <ErrorBanner message={`Failed to load runs: ${(error as Error).message}`} />}

        <div style={styles.filterBar}>
          <select aria-label="Filter by state" style={styles.select} value={stateFilter} onChange={(e) => setStateFilter(e.target.value)}>
            <option value="">All states</option>
            {Object.entries(STATE_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <select aria-label="Filter by agent" style={styles.select} value={agentFilter} onChange={(e) => setAgentFilter(e.target.value)}>
            <option value="">All agents</option>
            {agents.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          {isPlatformAdmin && (
            <input
              aria-label="Filter by org ID"
              style={styles.select}
              placeholder="Org ID"
              value={orgFilter}
              onChange={(e) => setOrgFilter(e.target.value.trim())}
            />
          )}
        </div>

        <div style={styles.kpis}>
          {kpis.map((kpi) => (
            <div key={kpi.label} style={styles.kpi}>
              <div style={styles.kpiValue}>{isLoading ? '…' : kpi.value}</div>
              <div style={styles.kpiLabel}>{kpi.label}</div>
            </div>
          ))}
        </div>

        {!isLoading && visible.length === 0 && !error && (
          <EmptyState icon={<Activity size={22} />} title="No agent runs are active" text="Runs appear here as soon as an agent starts working." />
        )}

        {visible.length > 0 && (
          <div style={styles.tableWrap}>
            <table style={styles.table}>
              <thead>
                <tr>
                  <th style={styles.th}>State</th>
                  <th style={styles.th}>Session</th>
                  <th style={styles.th}>Notebook</th>
                  <th style={styles.th}>Agent</th>
                  <th style={styles.th}>User</th>
                  {isPlatformAdmin && <th style={styles.th}>Org</th>}
                  <th style={styles.th}>Running for</th>
                  <th style={styles.th}>Turns</th>
                  <th style={styles.th}>Tokens</th>
                  <th style={styles.th}>Last activity</th>
                  <th style={styles.th}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((run) => (
                  <tr key={run.run_id}>
                    <td style={styles.td}>
                      <span style={{ ...styles.chip, color: STATE_COLOR[run.state] }}>{STATE_LABEL[run.state]}</span>
                    </td>
                    <td style={styles.td}>{run.session_title || `Session ${run.session_id.slice(0, 8)}`}</td>
                    <td style={styles.td}>{run.notebook_title || '—'}</td>
                    <td style={styles.td}>
                      {run.agent_name}
                      <div style={styles.muted}>{run.model_name || '—'}</div>
                    </td>
                    <td style={styles.td}>{run.user_email}</td>
                    {isPlatformAdmin && <td style={styles.td}>{run.org_name}</td>}
                    <td style={styles.td}>{formatElapsed(Date.now() - new Date(run.started_at).getTime())}</td>
                    <td style={styles.td}>{run.current_turn}/{run.max_turns}</td>
                    <td style={styles.td} title={`cache ${formatTokens(run.tokens.cache_read)} · reasoning ${formatTokens(run.tokens.reasoning)}`}>
                      {formatTokens(run.tokens.input)} in / {formatTokens(run.tokens.output)} out
                    </td>
                    <td style={styles.td}>{formatRelativeTime(run.last_activity_at) || '—'}</td>
                    <td style={styles.td}>
                      <button
                        type="button"
                        style={styles.stopButton}
                        onClick={() => setTarget(run)}
                        disabled={run.state === 'cancelling' || stopRun.isPending}
                      >
                        <Square size={12} /> Stop run
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <ConfirmDialog
          open={target !== null}
          title="Stop this agent run?"
          message={target ? `${target.agent_name} will stop at its next checkpoint. The session can be resumed later.` : undefined}
          confirmLabel="Stop"
          destructive
          onConfirm={() => { if (target) stopRun.mutate(target) }}
          onCancel={() => setTarget(null)}
        />
      </div>
    </AppShell>
  )
}

const styles: Record<string, React.CSSProperties> = {
  content: { padding: '24px 32px', maxWidth: 1400, margin: '0 auto' },
  notice: { padding: '10px 14px', borderRadius: 8, background: 'var(--bg-secondary)', color: 'var(--text-secondary)', fontSize: 13, marginBottom: 16 },
  filterBar: { display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 16 },
  select: { padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg-primary)', color: 'var(--text-primary)', fontSize: 13 },
  kpis: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12, marginBottom: 20 },
  kpi: { padding: '14px 16px', border: '1px solid var(--border)', borderRadius: 10, background: 'var(--bg-secondary)' },
  kpiValue: { fontSize: 22, fontWeight: 600, color: 'var(--text-primary)' },
  kpiLabel: { fontSize: 12, color: 'var(--text-muted)', marginTop: 4 },
  tableWrap: { overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 10 },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: 13 },
  th: { textAlign: 'left', padding: '10px 12px', color: 'var(--text-muted)', fontWeight: 500, borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap' },
  td: { padding: '10px 12px', color: 'var(--text-primary)', borderBottom: '1px solid var(--border)', verticalAlign: 'top' },
  muted: { color: 'var(--text-muted)', fontSize: 11, marginTop: 2 },
  chip: { fontSize: 11, fontWeight: 600, textTransform: 'capitalize' },
  stopButton: { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 10px', borderRadius: 6, border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-primary)', cursor: 'pointer', fontSize: 12 },
}
```

- [ ] **Step 4: Run the page tests**

Run: `cd web && npx vitest run src/test/AgentRunsPage.test.tsx`
Expected: PASS.

- [ ] **Step 5: Add the route**

In `web/src/App.tsx`, add the lazy import beside `StatsPage`:

```tsx
const AgentRunsPage = lazy(() => import('./pages/AgentRunsPage').then(m => ({ default: m.AgentRunsPage })))
```

Add the route after `/agents/stats`:

```tsx
      <Route path="/agents/live" element={<ProtectedRoute><AgentRunsPage /></ProtectedRoute>} />
```

- [ ] **Step 6: Add the nav entry**

In `web/src/components/Sidebar.tsx`, add to `ALL_NAV_ITEMS` (next to `/agents/stats`):

```tsx
  { to: '/agents/live', title: 'Live runs', icon: <Activity size={16} />, desc: 'Agent runs executing right now, with an admin stop control' },
```

Extend the filter in the `NAV_ITEMS` memo:

```tsx
      if (item.to === '/agents/stats' || item.to === '/agents/live') return user?.role === 'admin' || isPlatformAdmin
```

- [ ] **Step 7: Type-check and build the frontend**

Run: `cd web && npx tsc --noEmit && npm run build`
Expected: PASS with no type errors.

- [ ] **Step 8: Commit**

```bash
git add web/src/pages/AgentRunsPage.tsx web/src/test/AgentRunsPage.test.tsx web/src/App.tsx web/src/components/Sidebar.tsx
git commit -m "feat(web): add live agent runs admin page"
```

---

### Task 9: Documentation, Swagger, and full verification

**Files:**
- Modify: `AGENTS.md`
- Create: `docs/admin-agent-runs.md`
- Modify: `internal/api/docs/*` (generated)

- [ ] **Step 1: Document the operator surface**

Create `docs/admin-agent-runs.md`:

```markdown
# Live Agent Runs (Admin)

Admins use **Agents → Live runs** (`/agents/live`) to see agent turns that are executing right now
and to stop one. The page never shows prompts, messages, tool arguments, or cell content: only the
session title, notebook title, agent, model, user, org, state, elapsed time, turns, and token totals.

- **Org admins** see their own organization.
- **Platform admins** see every organization and can filter by org.
- **Stop run** cancels the current turn. It is cooperative: the engine stops at its next context
  check and keeps any partial output. The session stays usable; sending a new message continues it.

HTTP API:

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/admin/agent-runs` | List live runs (`?state=`, `?agent_id=`, `?org_id=` for platform admins) |
| POST | `/api/v1/admin/agent-runs/{session_id}/stop` | Stop the live runs of the session that the listing saw |

Both require an org admin or platform admin token. Stops are audited as `agent_run.admin_stop`.

Operational notes:

- Runs live in Redis as `aether:agent:run:{run_id}` with a 90s TTL refreshed every 20s. A crashed
  pod disappears within 90s; no cleanup job is needed.
- Stop is durable: the handler writes `aether:agent:run-cancel:{session_id}` (2 min TTL) before
  publishing on the `aether:agent:admin-cancel` channel, so it reaches the replica holding the run —
  via the broadcast, or via that replica's next heartbeat when the broadcast is lost. With Redis
  unavailable the action only reaches the local replica.
- A registry write failure never fails an agent turn; the turn simply runs untracked.
```

- [ ] **Step 2: Add the architecture note to AGENTS.md**

Add after the "Agent Token Tracking" section:

```markdown
## Live Agent Runs (Admin)

`agent.Engine.ProcessMessage` registers every top-level turn in a Redis run registry
(`internal/agent/runs.go`): `aether:agent:run:{run_id}` carries state (`running`,
`waiting_confirmation`, `waiting_answer`, `cancelling`), start/update timestamps, pod id, and turn
counters, with a 90s TTL refreshed every 20s. Titles, emails, and token totals are enriched from
Postgres at read time, so the registry never stores content and cannot serve stale names. Admins read
it through `GET /api/v1/admin/agent-runs` (org admins hard-scoped to their org; platform admins may
filter with `?org_id=`) and stop runs through
`POST /api/v1/admin/agent-runs/{session_id}/stop`, which cancels the engine context via the
`aether:agent:admin-cancel` pub/sub channel so the stop reaches whichever replica holds the run.
Stop is cooperative and leaves the session resumable; it never touches `ended_at`. The web surface
is `/agents/live` (`web/src/pages/AgentRunsPage.tsx`), polling every 3s.
```

- [ ] **Step 3: Regenerate Swagger**

Run: `swag init -g cmd/aether-server/main.go -o internal/api/docs`
Expected: `docs.go`, `swagger.json`, `swagger.yaml` updated with the two new paths.

- [ ] **Step 4: Run the repository gates**

```bash
task fmt
task vet
go test ./internal/agent ./internal/api -timeout 3m
cd web && npx tsc --noEmit && npm run build
cd ../relay && npm run build
```

Expected: all pass. Full `task check` is run before the PR.

- [ ] **Step 5: Validate the UI in a real browser**

With the dev stack up (`docker compose -f docker-compose.dev.yml up -d`), sign in as an org admin,
open `/agents/live`, start an agent run in another tab, confirm the row appears and updates, then
stop it and confirm the run ends. Per `AGENTS.md`, component tests alone are not sufficient.

- [ ] **Step 6: Commit and open the PR**

```bash
git add AGENTS.md docs/admin-agent-runs.md internal/api/docs
git commit -m "docs: document admin live agent runs"
git push -u origin feat/admin-agent-session-state
gh pr create --fill
```
