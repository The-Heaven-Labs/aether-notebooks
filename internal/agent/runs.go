package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	// runCancelIntentPrefix keys a durable admin stop. The pub/sub broadcast is
	// fire-and-forget — a stop published while the owning pod is reconnecting
	// its subscription is lost — so the intent key is what the admin actually
	// relies on: the owning pod applies it from its next heartbeat tick.
	runCancelIntentPrefix = "aether:agent:run-cancel:"
)

// Vars so tests can shorten them; production values are deliberately generous
// against a GC pause or a slow heartbeat.
var (
	runEntryTTL       = 90 * time.Second
	runHeartbeatEvery = 20 * time.Second
	// runCancelIntentTTL outlives several heartbeat periods, so an intent
	// written just before the owning pod's next tick is still readable. It is
	// also the ceiling on how long a stale stop lingers: Start clears the key
	// for every new turn, so a leftover intent can never stop a later run.
	runCancelIntentTTL = 2 * time.Minute
	// runRedisTimeout bounds each best-effort Redis write. Those writes are
	// synchronous on purpose: the persisted view must be current before the
	// caller moves on (a state transition, a deferred Finish), so a degraded
	// Redis can add up to this much latency per transition. That is a bounded
	// and deliberate trade-off, not an oversight.
	runRedisTimeout = time.Second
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

	// writeMu serializes this run's Redis writes so a heartbeat tick, a state
	// transition and finish() can never interleave. closed is set under
	// writeMu by finish() and turns every later write into a no-op, so a write
	// that captured its snapshot before the run finished cannot resurrect the
	// key after it was deleted. lastWritten is the newest UpdatedAt this pod
	// successfully stored, so a slow writer holding an older snapshot cannot
	// regress what other pods read.
	writeMu     sync.Mutex
	closed      bool
	lastWritten time.Time

	// heartbeatDone is closed when the heartbeat goroutine returns, so finish()
	// can prove no heartbeat write is still in flight before it deletes the key.
	heartbeatDone chan struct{}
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

	// onCancelIntent applies a durable admin stop to this pod's runs. The reason
	// comes from the stored intent, so the stream event attached clients render
	// says why the turn stopped. It is wired to the engine's cancel path, so a
	// stop whose broadcast was lost is still applied by the heartbeat. A nil
	// handler (a bare registry in tests) never cancels anything.
	onCancelIntent func(sessionID, reason string) bool

	mu   sync.RWMutex
	runs map[string]*localRun
}

func NewRunRegistry(rdb *redis.Client) *RunRegistry {
	podID := "pod-" + uuid.New().String()[:8]
	return &RunRegistry{rdb: rdb, podID: podID, runs: make(map[string]*localRun)}
}

// Start registers a run and returns its cancelable context plus handle.
func (r *RunRegistry) Start(parent context.Context, meta RunMeta) (*RunHandle, context.Context) {
	// A new turn must never inherit a stop aimed at a previous turn: the intent
	// key is per session, so a leftover would kill this run on its first
	// heartbeat tick. Cleared before the run becomes visible to the heartbeat.
	r.clearCancelIntent(meta.SessionID)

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
		cancel:        cancel,
		done:          make(chan struct{}),
		heartbeatDone: make(chan struct{}),
	}
	r.mu.Lock()
	r.runs[run.runID] = run
	r.mu.Unlock()
	r.persist(run, run.snapshot())
	go r.heartbeat(run)
	return &RunHandle{reg: r, run: run, ctx: ctx}, ctx
}

func (r *RunRegistry) setState(run *localRun, state RunState) {
	run.mu.Lock()
	if run.entry.State == state {
		run.mu.Unlock()
		return
	}
	// cancelling is terminal: a stop that lands while a confirm or question is
	// pending must not be regressed back to running/waiting_* by the resolve
	// path that follows, or the admin view would report a cancelled turn as
	// live until it unwinds.
	if run.entry.State == RunStateCancelling {
		run.mu.Unlock()
		return
	}
	now := time.Now().UTC()
	run.entry.State = state
	run.entry.StateSince = now
	run.entry.UpdatedAt = now
	entry := run.entry
	run.mu.Unlock()
	r.persist(run, entry)
}

func (r *RunRegistry) setTurn(run *localRun, turn int) {
	run.mu.Lock()
	run.entry.Turn = turn
	run.entry.UpdatedAt = time.Now().UTC()
	entry := run.entry
	run.mu.Unlock()
	r.persist(run, entry)
}

func (r *RunRegistry) finish(run *localRun) {
	run.finishOnce.Do(func() {
		close(run.done)
		run.cancel()

		// Wait out a heartbeat tick that is already writing, so no heartbeat
		// write can land after the delete below. Only this wait is bounded by
		// the timer: the tail can still add one persist's worth of time under
		// writeMu plus the delete's own budget, so a degraded Redis can stretch
		// a deferred Finish to roughly 3x runRedisTimeout. That is a deliberate
		// upper bound — the alternative (racing the write) resurrects the key
		// of a finished run.
		timer := time.NewTimer(runRedisTimeout)
		select {
		case <-run.heartbeatDone:
			timer.Stop()
		case <-timer.C:
		}

		// Close the run under its write lock: a persist already holding the
		// lock finishes first and is then deleted here, while a persist that
		// arrives afterwards sees closed and skips, so the key stays deleted
		// instead of being resurrected for a full runEntryTTL.
		run.writeMu.Lock()
		defer run.writeMu.Unlock()
		run.closed = true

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

func (r *RunRegistry) heartbeat(run *localRun) {
	defer close(run.heartbeatDone)
	if r.rdb == nil {
		return
	}
	ticker := time.NewTicker(runHeartbeatEvery)
	defer ticker.Stop()
	// Only run.done stops the heartbeat, never the run context: a cancelled run
	// keeps refreshing its entry until Finish deletes it, so a turn that takes
	// longer than the TTL to unwind still reads as "cancelling" on other pods.
	for {
		select {
		case <-run.done:
			return
		case <-ticker.C:
			// The durable stop is applied here, not only in the pub/sub loop: a
			// broadcast that lands while this pod is reconnecting is lost, and
			// the turn would keep running until the client gave up on it.
			r.consumeCancelIntent(run.sessionID, run.snapshot().StartedAt)
			run.mu.Lock()
			run.entry.UpdatedAt = time.Now().UTC()
			entry := run.entry
			run.mu.Unlock()
			r.persist(run, entry)
		}
	}
}

func (r *RunRegistry) persist(run *localRun, entry RunEntry) {
	if r.rdb == nil {
		return
	}
	payload, err := json.Marshal(entry)
	if err != nil {
		slog.Warn("agent runs: marshal entry", "run_id", entry.RunID, "error", err)
		return
	}

	run.writeMu.Lock()
	defer run.writeMu.Unlock()
	if run.closed {
		// finish() already deleted the key; a write from an in-flight heartbeat
		// tick or a concurrent setState/setTurn would bring a finished run back
		// for every pod until the TTL expires.
		return
	}
	if entry.UpdatedAt.Before(run.lastWritten) {
		// A concurrent writer holding an older snapshot (heartbeat tick racing a
		// state transition) must not overwrite a newer state with a stale one.
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), runRedisTimeout)
	defer cancel()
	if err := r.rdb.Set(ctx, runKeyPrefix+entry.RunID, payload, runEntryTTL).Err(); err != nil {
		slog.Warn("agent runs: persist entry", "run_id", entry.RunID, "error", err)
		return
	}
	run.lastWritten = entry.UpdatedAt
}

// clearCancelIntent best-effort drops the durable stop for a session. A failed
// delete is harmless: the key expires with runCancelIntentTTL and Start clears
// it for the next turn, so a leftover intent can never stop a later run.
func (r *RunRegistry) clearCancelIntent(sessionID string) {
	if r.rdb == nil || sessionID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), runRedisTimeout)
	defer cancel()
	if err := r.rdb.Del(ctx, runCancelIntentPrefix+sessionID).Err(); err != nil {
		slog.Warn("agent runs: delete cancel intent", "session_id", sessionID, "error", err)
	}
}

// consumeCancelIntent applies a durable admin stop to this pod's runs and
// reports whether one was delivered. The intent key is deleted only when the
// engine's handler actually transitioned a run: an intent this pod cannot act
// on (the run lives on another replica, or already finished) is left readable
// for the pod that owns it, until runCancelIntentTTL expires.
//
// startedAt is this run's start time. An intent requested before it belongs to
// a previous turn — StopSessionRun's SET can land after Start's DEL — and is
// dropped instead of cancelling a turn the admin never targeted. A payload
// with no (or an unparseable) timestamp carries no such evidence, so it stays
// applicable.
func (r *RunRegistry) consumeCancelIntent(sessionID string, startedAt time.Time) bool {
	if r.rdb == nil || r.onCancelIntent == nil || sessionID == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), runRedisTimeout)
	defer cancel()
	raw, err := r.rdb.Get(ctx, runCancelIntentPrefix+sessionID).Result()
	if errors.Is(err, redis.Nil) {
		return false
	}
	if err != nil {
		slog.Warn("agent runs: read cancel intent", "session_id", sessionID, "error", err)
		return false
	}

	// The reason travels with the intent so a stop recovered from the key
	// reports the same cause as one delivered by the broadcast; an empty or
	// corrupt payload falls back to the admin default.
	reason := "stopped_by_admin"
	var req runCancelRequest
	if err := json.Unmarshal([]byte(raw), &req); err == nil {
		if req.Reason != "" {
			reason = req.Reason
		}
		if !req.RequestedAt.IsZero() && req.RequestedAt.Before(startedAt) {
			// Stale intent from a turn that has already ended. Dropping it keeps
			// the same guarantee Start's delete intends.
			r.clearCancelIntent(sessionID)
			return false
		}
	}

	if !r.onCancelIntent(sessionID, reason) {
		return false
	}
	r.clearCancelIntent(sessionID)
	return true
}

// wireRunCancelIntent connects the heartbeat's intent check to the engine's
// cancel path, so a stop that arrives by intent key is applied exactly like one
// that arrives by pub/sub. Called once from NewEngine, before any run starts.
func (e *Engine) wireRunCancelIntent() {
	if e.runs == nil {
		return
	}
	e.runs.onCancelIntent = func(sessionID, reason string) bool {
		return e.CancelSessionRuns(sessionID, reason) > 0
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
		// A stop that lands just as a turn completes must not report the run as
		// transitioned: finish() closes done but never sets cancelRequested, so
		// the CAS below would otherwise relabel a finished turn "cancelled" and
		// publish that to attached clients. The window between this check and
		// the CAS stays tiny by design; the cheap guard removes the common case.
		select {
		case <-run.done:
			continue
		default:
		}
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
//
// A Redis failure degrades the list to the runs owned by this pod (logged as a
// warning) instead of returning nothing: an outage must not blank an admin view
// that already has correct local snapshots. The degraded list can therefore
// under-report runs owned by other pods; it never fabricates state.
func (r *RunRegistry) List(ctx context.Context) ([]RunEntry, error) {
	byID := make(map[string]RunEntry)
	if r.rdb != nil {
		remote, err := r.listRedis(ctx)
		if err != nil {
			slog.Warn("agent runs: list remote entries, serving this pod's runs only", "error", err)
		} else {
			for _, entry := range remote {
				byID[entry.RunID] = entry
			}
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

// listRedis scans the whole run keyspace. Entries that are not readable JSON
// are skipped: a foreign or corrupted key must never fail the listing.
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
		// A bare test engine can hold a registry without a stream manager; the
		// cancel itself must still work there instead of panicking.
		if e.streams != nil {
			e.PublishSessionEvent(sessionID, map[string]any{"type": "cancelled", "reason": reason})
		}
	}
	return n
}

// StopSessionRun persists an admin stop and broadcasts it so the replica
// holding the run cancels it, then cancels locally as the no-Redis fallback.
//
// The intent key is written before the broadcast and is what makes the stop
// durable: the publish is fire-and-forget, so a stop that lands while the
// owning pod is reconnecting would otherwise be lost while this call reported
// success. A failure to persist is returned so the caller can answer 503
// instead of claiming a stop that cannot be delivered; a failed publish stays
// best-effort because the intent key covers it. The local cancel still runs on
// that failure path — this pod can stop a run it holds even with Redis down.
func (e *Engine) StopSessionRun(ctx context.Context, sessionID, requestedBy string) (int, error) {
	var persistErr error
	if e.rdb != nil {
		// The request context dies with the client, but the stop must not: a
		// browser that hangs up mid-request would otherwise fail the durable
		// write and turn an applied stop into a 503. Both writes are bounded by
		// runRedisTimeout like every other registry write, so a Redis that
		// accepts the connection and then stalls cannot hang the handler either.
		writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), runRedisTimeout)
		defer cancel()

		payload, err := json.Marshal(runCancelRequest{
			SessionID: sessionID, Reason: "stopped_by_admin",
			RequestedBy: requestedBy, RequestedAt: time.Now().UTC(),
		})
		if err != nil {
			return 0, err
		}
		if err := e.rdb.Set(writeCtx, runCancelIntentPrefix+sessionID, payload, runCancelIntentTTL).Err(); err != nil {
			persistErr = err
			slog.Warn("agent runs: persist admin cancel intent", "session_id", sessionID, "error", err)
		} else {
			slog.Info("agent runs: admin stop requested",
				"session_id", sessionID, "requested_by", requestedBy)
			if err := e.rdb.Publish(writeCtx, runCancelTopic, payload).Err(); err != nil {
				slog.Warn("agent runs: publish admin cancel", "session_id", sessionID, "error", err)
			}
		}
	}

	cancelled := e.CancelSessionRuns(sessionID, "stopped_by_admin")
	if cancelled > 0 && e.runs != nil {
		// This pod delivered the stop, so the durable intent is already spent.
		e.runs.clearCancelIntent(sessionID)
	}
	if persistErr != nil {
		return cancelled, fmt.Errorf("persist admin stop: %w", persistErr)
	}
	return cancelled, nil
}

// ListRuns returns every live run visible through the registry (local + Redis).
func (e *Engine) ListRuns(ctx context.Context) ([]RunEntry, error) {
	if e.runs == nil {
		// Empty, not nil: the admin endpoint serialises this straight to JSON,
		// and a nil slice would render as null instead of [].
		return []RunEntry{}, nil
	}
	return e.runs.List(ctx)
}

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
		drained := e.pumpAdminCancels(ctx, pubsub.Channel())
		pubsub.Close()
		if !drained {
			return
		}
		if !sleepCtx(ctx, time.Second) {
			return
		}
	}
}

// pumpAdminCancels delivers admin-stop messages until ctx is cancelled (returns
// false — the caller must stop) or the channel closes and the loop should
// reconnect (returns true).
//
// It selects on ctx.Done() instead of ranging over the channel on purpose:
// go-redis feeds pubsub.Channel() from Receive(context.TODO()) and only closes
// the channel on pubsub.Close(), which the caller reaches after this returns.
// A plain range would therefore outlive cancellation, leaking the goroutine and
// its Redis subscription for the process lifetime, so a Stop -> Start cycle
// leaves a second permanently-subscribed loop. pumpSessionLive in stream.go
// follows the same convention.
func (e *Engine) pumpAdminCancels(ctx context.Context, channel <-chan *redis.Message) bool {
	for {
		select {
		case <-ctx.Done():
			return false
		case msg, ok := <-channel:
			if !ok {
				return ctx.Err() == nil
			}
			var req runCancelRequest
			if err := json.Unmarshal([]byte(msg.Payload), &req); err != nil || req.SessionID == "" {
				continue
			}
			if n := e.CancelSessionRuns(req.SessionID, req.Reason); n > 0 && e.runs != nil {
				// The broadcast delivered the stop, so the durable intent is
				// spent; leaving it would re-cancel on a later heartbeat.
				e.runs.clearCancelIntent(req.SessionID)
			}
		}
	}
}

// startRun registers the turn. A nil registry (bare test engines)
// transparently degrades to the caller's context with a nil handle.
//
// The result order matches RunRegistry.Start (handle, then context) so the two
// cannot be swapped silently at a call site.
func (e *Engine) startRun(parent context.Context, meta RunMeta) (*RunHandle, context.Context) {
	if e.runs == nil {
		return nil, parent
	}
	return e.runs.Start(parent, meta)
}
