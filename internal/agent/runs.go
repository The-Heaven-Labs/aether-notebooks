package agent

import (
	"context"
	"encoding/json"
	"log/slog"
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
	// runID and sessionID are set at construction and never mutated, so they
	// are safe to read without holding mu.
	runID     string
	sessionID string

	mu     sync.Mutex
	entry  RunEntry
	cancel context.CancelFunc
	done   chan struct{}

	// Two flags, two jobs: finishOnce makes Finish idempotent, while
	// cancelRequested makes a repeated cancel delivery (pub/sub can duplicate)
	// a no-op without consuming the one-shot Finish.
	finishOnce      sync.Once
	cancelRequested atomic.Bool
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
	runID := uuid.New().String()
	run := &localRun{
		runID:     runID,
		sessionID: meta.SessionID,
		entry: RunEntry{
			RunID:      runID,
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
	r.runs[run.runID] = run
	r.mu.Unlock()
	r.persist(run.snapshot())
	go r.heartbeat(ctx, run)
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

func (r *RunRegistry) finish(run *localRun) {
	run.finishOnce.Do(func() {
		close(run.done)
		run.cancel()
		r.mu.Lock()
		delete(r.runs, run.runID)
		r.mu.Unlock()
		if r.rdb != nil {
			ctx, cancel := context.WithTimeout(context.Background(), runRedisTimeout)
			defer cancel()
			if err := r.rdb.Del(ctx, runKeyPrefix+run.runID).Err(); err != nil {
				slog.Warn("agent runs: delete entry", "run_id", run.runID, "error", err)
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
		if !run.cancelRequested.CompareAndSwap(false, true) {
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
		if run.sessionID == sessionID {
			out = append(out, run)
		}
	}
	return out
}

// List returns every live run known to this process or to Redis.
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
		if !entries[i].StartedAt.Equal(entries[j].StartedAt) {
			return entries[i].StartedAt.After(entries[j].StartedAt)
		}
		return entries[i].RunID < entries[j].RunID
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
