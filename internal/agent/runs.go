package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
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

// Reasons attached to the cancelled stream event, so an attached client renders
// why a turn stopped instead of receiving a bare event.
const (
	RunCancelReasonAdmin = "stopped_by_admin"
	RunCancelReasonUser  = "stopped_by_user"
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
	// also the ceiling on how long a stale stop lingers: Start clears an intent
	// that provably belongs to a previous turn, so a leftover cannot stop a
	// later run.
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

	// onCancelIntent applies a durable admin stop to this pod's runs: runIDs are
	// the runs the stored intent names (nil when it names none, so every local
	// run of the session is a candidate), so a run that started after the stop
	// is never caught by the heartbeat either. The reason comes from the stored
	// intent, so the stream event attached clients render says why the turn
	// stopped. It is wired to the engine's cancel path, so a stop whose
	// broadcast was lost is still applied by the heartbeat. A nil handler (a
	// bare registry in tests) never cancels anything.
	onCancelIntent func(sessionID, reason string, runIDs []string) bool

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
	// heartbeat tick. Cleared before the run becomes visible to the heartbeat,
	// and only when it provably belongs to a previous turn (see
	// clearCancelIntentForStart).
	r.clearCancelIntentForStart(meta.SessionID)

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
			// the turn would keep running until the client gave up on it. The
			// intent is compared against the live local runs this registry holds,
			// which always includes this one, so no start time is passed in.
			r.consumeCancelIntent(run.sessionID, run.runID)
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

// cancelIntentRead is one read of a durable stop: the bytes read, the decoded
// payload, and whether those bytes were decodable. raw is empty when there is
// no intent or the read failed; the compare-and-delete needs it to prove the
// payload did not change under it.
type cancelIntentRead struct {
	raw string
	req runCancelRequest
}

// readCancelIntent reads the durable stop for a session. It reports ok=false
// when there is no intent, the read failed, or the payload cannot be decoded;
// raw and req are still returned for the last case, because the heartbeat
// applies an unreadable payload with the default reason exactly as before.
func (r *RunRegistry) readCancelIntent(ctx context.Context, sessionID string) (cancelIntentRead, bool) {
	raw, err := r.rdb.Get(ctx, runCancelIntentPrefix+sessionID).Result()
	if errors.Is(err, redis.Nil) {
		return cancelIntentRead{}, false
	}
	if err != nil {
		slog.Warn("agent runs: read cancel intent", "session_id", sessionID, "error", err)
		return cancelIntentRead{}, false
	}
	var req runCancelRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		return cancelIntentRead{raw: raw}, false
	}
	return cancelIntentRead{raw: raw, req: req}, true
}

// sameCancelIntent reports whether the stored stop is the one a release
// belongs to: the same run set and the same request timestamp. A stop issued
// later carries a newer requested_at (and usually other run IDs), so a late
// release for stop #1 can never claim stop #2 as its own.
func sameCancelIntent(stored runCancelRequest, runIDs []string, requestedAt time.Time) bool {
	return stored.RequestedAt.Equal(requestedAt) && slices.Equal(stored.RunIDs, runIDs)
}

// deleteCancelIntentIfUnchanged removes a durable stop only while the stored
// bytes are still the ones the caller inspected. Checking and deleting inside
// one script is what makes a release idempotent without racing the SET that
// installs the next stop for the same session.
var deleteCancelIntentIfUnchanged = redis.NewScript(`
if redis.call('GET', KEYS[1]) == ARGV[1] then
	return redis.call('DEL', KEYS[1])
end
return 0
`)

// deleteCancelIntent is the compare-and-delete: it drops the stop only when its
// stored value is still raw, so a release that lost the race with a newer stop
// leaves that newer stop intact.
func (r *RunRegistry) deleteCancelIntent(ctx context.Context, sessionID, raw string) {
	if err := deleteCancelIntentIfUnchanged.Run(ctx, r.rdb,
		[]string{runCancelIntentPrefix + sessionID}, raw).Err(); err != nil {
		slog.Warn("agent runs: delete cancel intent", "session_id", sessionID, "error", err)
	}
}

// clearCancelIntentForStart drops the durable stop left for a previous turn
// before a new run becomes visible to the heartbeat. Only an unscoped intent
// (or an unreadable one, which names no runs) or an intent whose named runs are
// all gone is provably spent for the new turn: a stop that still names a live
// run is kept, because it belongs to that run — a stop can land while a run of
// this session is still unwinding — and deleting it would lose a stop the
// admin issued. A failed read or degraded listing keeps it and
// runCancelIntentTTL is the fallback.
func (r *RunRegistry) clearCancelIntentForStart(sessionID string) {
	if r.rdb == nil || sessionID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), runRedisTimeout)
	defer cancel()
	stored, ok := r.readCancelIntent(ctx, sessionID)
	if stored.raw == "" {
		return
	}
	if ok && len(stored.req.RunIDs) > 0 && !r.cancelIntentSpent(ctx, sessionID, stored.raw, stored.req.RunIDs) {
		// A named run is still live, so this stop is not aimed at the new turn.
		return
	}
	r.deleteCancelIntent(ctx, sessionID, stored.raw)
}

// consumeCancelIntent applies a durable admin stop to this pod's runs and
// reports whether one was delivered.
//
// runID identifies the run whose heartbeat noticed the intent. When the intent
// names the runs the admin targeted (RunIDs), it applies to those runs only: a
// turn that started after the stop can never be caught by a skewed clock, and
// an intent naming a run this pod does not hold is left for the replica that
// does. An unscoped intent (older payload shape, or a degraded listing that
// could not name its runs) falls back to the timestamp rule: it is stale when
// it was requested before every live run of this session on this pod started,
// which places it in a previous turn (StopSessionRun's SET can land after
// Start's DEL). Once it is provably spent — delivered, or stale — the key is
// deleted; an intent still waiting for a named run elsewhere is left until
// runCancelIntentTTL expires.
func (r *RunRegistry) consumeCancelIntent(sessionID string, runID string) bool {
	if r.rdb == nil || r.onCancelIntent == nil || sessionID == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), runRedisTimeout)
	defer cancel()
	stored, ok := r.readCancelIntent(ctx, sessionID)
	if stored.raw == "" {
		return false
	}

	// The reason and the target set travel with the intent so a stop recovered
	// from the key behaves exactly like one delivered by the broadcast; an
	// empty or corrupt payload names no runs and falls back to the admin
	// default reason.
	req := stored.req
	reason := RunCancelReasonAdmin
	if !ok {
		req = runCancelRequest{}
	}
	if req.Reason != "" {
		reason = req.Reason
	}
	if len(req.RunIDs) > 0 && runID != "" {
		// A stop that names its runs targets exactly those runs. This is the
		// authoritative case: it removes the cross-pod wall-clock comparison
		// entirely, so skew can neither cancel a turn the admin never targeted
		// nor discard a stop aimed at a still-live one.
		if !slices.Contains(req.RunIDs, runID) {
			return false
		}
	} else if !req.RequestedAt.IsZero() {
		// Unscoped intent: compare against the earliest live turn rather than
		// only the run whose heartbeat noticed it, so a stop issued while an
		// older run was live stays applicable when a newer run ticks first.
		if earliest, ok := r.earliestLocalRun(sessionID); ok && req.RequestedAt.Before(earliest) {
			// The stop predates every live run of this session on this pod, so
			// it was aimed at a turn that already ended. Release it instead of
			// leaving it to be re-read and logged on every heartbeat tick until
			// it expires.
			slog.Info("agent runs: discarding stale cancel intent",
				"session_id", sessionID, "requested_at", req.RequestedAt,
				"earliest_run_started_at", earliest)
			r.releaseCancelIntent(sessionID, req.RunIDs, req.RequestedAt)
			return false
		}
	}

	if !r.onCancelIntent(sessionID, reason, req.RunIDs) {
		return false
	}
	if !ok {
		// An unreadable payload carries no run IDs and no timestamp, so there is
		// no identity to compare. The bytes this tick applied are the ones it
		// read, and the compare-and-delete refuses to touch anything that
		// replaced them in the meantime.
		r.deleteCancelIntent(ctx, sessionID, stored.raw)
		return true
	}
	r.releaseCancelIntent(sessionID, req.RunIDs, req.RequestedAt)
	return true
}

// earliestLocalRun is the start time of the oldest live run of a session on
// this pod: the turn an unscoped stop must predate to belong to a previous
// turn. It reports false when this pod holds no run for the session, which a
// heartbeat cannot see (it is running inside one of them), so the timestamp
// rule always has the production evidence it needs.
func (r *RunRegistry) earliestLocalRun(sessionID string) (time.Time, bool) {
	local := r.localRuns(sessionID)
	if len(local) == 0 {
		return time.Time{}, false
	}
	earliest := local[0].snapshot().StartedAt
	for _, run := range local[1:] {
		if started := run.snapshot().StartedAt; started.Before(earliest) {
			earliest = started
		}
	}
	return earliest, true
}

// releaseCancelIntent deletes a delivered stop once it is spent, and only while
// the stored intent is still the one this release belongs to: a late release
// for stop #1 must never consume stop #2, which the admin issued afterwards.
// The stored payload decides that — same run_ids and requested_at, or nothing
// happens. A scoped intent is spent only when no run it names is still live: a
// stop that named runs on several replicas must survive this pod cancelling its
// share, or the replica holding the rest depends on the fire-and-forget
// broadcast — the exact failure the intent exists to cover. The listing is the
// only view that spans replicas, so when it degrades the key is kept and
// runCancelIntentTTL is the fallback.
func (r *RunRegistry) releaseCancelIntent(sessionID string, runIDs []string, requestedAt time.Time) {
	if r.rdb == nil || sessionID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), runRedisTimeout)
	defer cancel()
	stored, ok := r.readCancelIntent(ctx, sessionID)
	if stored.raw == "" {
		return
	}
	if !ok || !sameCancelIntent(stored.req, runIDs, requestedAt) {
		// A newer stop replaced the one this release belongs to; an unreadable
		// payload cannot prove it is ours. Neither is deleted by this release.
		return
	}
	if !r.cancelIntentSpent(ctx, sessionID, stored.raw, stored.req.RunIDs) {
		return
	}
	r.deleteCancelIntent(ctx, sessionID, stored.raw)
}

// cancelIntentSpent reports whether the stop the caller inspected is still the
// stored one (the payload has not been replaced under it) and every run it
// names has been transitioned. A run still readable in a non-cancelling state
// still needs the stop, a newer stop is not this release's to consume, and a
// degraded listing cannot prove either way.
func (r *RunRegistry) cancelIntentSpent(ctx context.Context, sessionID, raw string, runIDs []string) bool {
	current, err := r.rdb.Get(ctx, runCancelIntentPrefix+sessionID).Result()
	if errors.Is(err, redis.Nil) {
		return false // already gone; there is nothing left to release
	}
	if err != nil {
		slog.Warn("agent runs: read cancel intent", "session_id", sessionID, "error", err)
		return false
	}
	if current != raw {
		// A newer stop replaced the one this release belongs to.
		return false
	}
	entries, complete := r.list(ctx)
	if !complete {
		return false
	}
	for _, entry := range entries {
		if entry.SessionID != sessionID || entry.State == RunStateCancelling {
			continue
		}
		if slices.Contains(runIDs, entry.RunID) {
			return false
		}
	}
	return true
}

// wireRunCancelIntent connects the heartbeat's intent check to the engine's
// cancel path, so a stop that arrives by intent key is applied exactly like one
// that arrives by pub/sub. Called once from NewEngine, before any run starts.
func (e *Engine) wireRunCancelIntent() {
	if e.runs == nil {
		return
	}
	e.runs.onCancelIntent = func(sessionID, reason string, runIDs []string) bool {
		return e.cancelSessionRuns(sessionID, reason, runIDs) > 0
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
	return r.cancelRuns(sessionID, nil)
}

// cancelRuns cancels the local runs of a session that runIDs names, or every
// local run when runIDs is empty. The scoping is what keeps a stop issued for
// the runs an admin listed from cancelling a turn of the same session that
// started afterwards on this replica.
func (r *RunRegistry) cancelRuns(sessionID string, runIDs []string) int {
	n := 0
	for _, run := range r.localRuns(sessionID) {
		if len(runIDs) > 0 && !slices.Contains(runIDs, run.runID) {
			continue
		}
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
// under-report runs owned by other pods; it never fabricates state, so there
// is no error to report. A caller that must know whether the listing was
// complete uses list directly — the admin stop path does, because narrowing a
// stop to a partial listing would leave the run it targeted untouched.
func (r *RunRegistry) List(ctx context.Context) []RunEntry {
	entries, _ := r.list(ctx)
	return entries
}

// list is List plus whether the Redis half of the listing was readable. A
// degraded listing is served from local snapshots and can under-report runs
// owned by other pods, which a caller must know before it narrows a
// session-scoped action to the run IDs it happened to see.
func (r *RunRegistry) list(ctx context.Context) ([]RunEntry, bool) {
	complete := true
	byID := make(map[string]RunEntry)
	if r.rdb != nil {
		remote, err := r.listRedis(ctx)
		if err != nil {
			complete = false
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
	return entries, complete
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
	SessionID string `json:"session_id"`
	Reason    string `json:"reason"`
	// RunIDs are the runs the admin listed as live when the stop was issued.
	// Empty means the listing could not name its runs (or the payload predates
	// this field), so the owning pod falls back to the timestamp rule.
	RunIDs      []string  `json:"run_ids,omitempty"`
	RequestedBy string    `json:"requested_by"`
	RequestedAt time.Time `json:"requested_at"`
}

// CancelSessionRuns cancels every local run of a session and publishes a
// terminal stream event for attached clients. It returns how many runs this
// call transitioned; duplicate pub/sub deliveries return 0.
func (e *Engine) CancelSessionRuns(sessionID, reason string) int {
	return e.cancelSessionRuns(sessionID, reason, nil)
}

// cancelSessionRuns is CancelSessionRuns narrowed to the runs runIDs names, or
// every local run when runIDs is empty. The narrowed form is what applies a
// stop that named its targets: the runs the admin listed transition, and a turn
// of the same session that started afterwards does not.
func (e *Engine) cancelSessionRuns(sessionID, reason string, runIDs []string) int {
	if e.runs == nil {
		return 0
	}
	n := e.runs.cancelRuns(sessionID, runIDs)
	if n > 0 {
		if reason == "" {
			reason = RunCancelReasonAdmin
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
// runIDs are the runs the caller listed as live for the session. When
// provided, the durable intent targets exactly those runs, so a turn that
// starts after the stop can never inherit it (and cross-pod clock skew cannot
// misclassify the stop). Pass none when the listing could not be trusted.
func (e *Engine) StopSessionRun(ctx context.Context, sessionID, requestedBy string, runIDs ...string) (int, error) {
	var persistErr error
	// The timestamp identifies this stop among all stops of the session: the
	// release compares it before deleting the key, so a late release for an
	// earlier stop can never consume a newer one. It is set even when there is
	// no Redis client, where the release below is a no-op.
	requestedAt := time.Now().UTC()
	if e.rdb != nil {
		// The request context dies with the client, but the stop must not: a
		// browser that hangs up mid-request would otherwise fail the durable
		// write and turn an applied stop into a 503. Both writes are bounded by
		// runRedisTimeout like every other registry write, so a Redis that
		// accepts the connection and then stalls cannot hang the handler either.
		// Separate budgets: a SET that consumes its whole timeout must not
		// guarantee that the follow-up publish fails too, or the warning would
		// claim the broadcast failed on a stop the intent will still deliver.
		setCtx, cancelSet := context.WithTimeout(context.WithoutCancel(ctx), runRedisTimeout)
		payload, err := json.Marshal(runCancelRequest{
			SessionID: sessionID, Reason: RunCancelReasonAdmin,
			RunIDs: runIDs, RequestedBy: requestedBy, RequestedAt: requestedAt,
		})
		if err != nil {
			cancelSet()
			return 0, err
		}
		err = e.rdb.Set(setCtx, runCancelIntentPrefix+sessionID, payload, runCancelIntentTTL).Err()
		cancelSet()
		if err != nil {
			persistErr = err
			slog.Warn("agent runs: persist admin cancel intent", "session_id", sessionID, "error", err)
		} else {
			slog.Info("agent runs: admin stop requested",
				"session_id", sessionID, "requested_by", requestedBy)
			pubCtx, cancelPub := context.WithTimeout(context.WithoutCancel(ctx), runRedisTimeout)
			err = e.rdb.Publish(pubCtx, runCancelTopic, payload).Err()
			cancelPub()
			if err != nil {
				slog.Warn("agent runs: publish admin cancel", "session_id", sessionID, "error", err)
			}
		}
	}

	cancelled := e.cancelSessionRuns(sessionID, RunCancelReasonAdmin, runIDs)
	if cancelled > 0 && e.runs != nil {
		// This pod applied its share of the stop. A scoped intent that also
		// named runs on another replica is not spent until that replica
		// transitions them, so releaseCancelIntent keeps it readable for them.
		e.runs.releaseCancelIntent(sessionID, runIDs, requestedAt)
	}
	if persistErr != nil {
		return cancelled, fmt.Errorf("persist admin stop: %w", persistErr)
	}
	return cancelled, nil
}

// RunRegistry exposes the live-run registry for callers that need to register
// or inspect a turn outside ProcessMessage. The admin-run handler tests are the
// only such caller, and they need a live run in the very engine the server was
// handed: Go compiles another package's _test.go files away, so a seam in
// internal/api/export_test.go cannot reach e.runs, and this narrow accessor is
// the alternative to dropping the handler-level coverage of a stop applied
// while its durable write failed. The engine's own run lifecycle is unchanged.
func (e *Engine) RunRegistry() *RunRegistry {
	return e.runs
}

// ListRunsForStop returns the live runs visible to this pod and whether the
// listing was complete. A false complete means a Redis failure degraded it to
// this pod's runs, so a stop must not be narrowed to the returned IDs: the
// turn it targets may live on another replica.
func (e *Engine) ListRunsForStop(ctx context.Context) ([]RunEntry, bool) {
	if e.runs == nil {
		return []RunEntry{}, true
	}
	return e.runs.list(ctx)
}

// ListRuns returns every live run visible through the registry (local + Redis).
// A degraded listing falls back to this pod's runs rather than failing, so the
// admin view keeps the snapshots it already has instead of going blank.
func (e *Engine) ListRuns(ctx context.Context) []RunEntry {
	if e.runs == nil {
		// Empty, not nil: the admin endpoint serialises this straight to JSON,
		// and a nil slice would render as null instead of [].
		return []RunEntry{}
	}
	return e.runs.List(ctx)
}

// adminCancelStopTimeout bounds how long StopAdminCancelSubscriber waits for
// the loop goroutine to exit. The loop only parks on its own context or on a
// Redis read already bounded by runRedisTimeout, so this is a backstop against
// a wedged driver rather than the expected wait.
var adminCancelStopTimeout = 5 * time.Second

// StartAdminCancelSubscriber subscribes this process to admin stops. It is
// called from Server.StartBackgroundJobs, so every replica applies a stop
// aimed at a run it holds. Safe to call more than once; only the first call
// starts a loop, and once that loop has exited a later call subscribes again
// instead of treating the exited loop as permanently started.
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
	done := make(chan struct{})
	e.runCancelCancel = cancel
	e.runCancelDone = done
	go func() {
		defer close(done)
		e.adminCancelLoop(subCtx)
		// The loop exited on its own (its context was cancelled, or the process
		// context that spawned it was): release the started slot so a later
		// Start subscribes again. Guarded by the identity of this loop's done
		// channel, so a loop that stopped while Start had already installed a
		// newer one leaves the newer one alone.
		e.runCancelMu.Lock()
		if e.runCancelDone == done {
			e.runCancelDone = nil
			e.runCancelCancel = nil
		}
		e.runCancelMu.Unlock()
	}()
}

// StopAdminCancelSubscriber stops the admin-stop loop and waits for it to exit;
// Server.Close calls it so the subscription and its goroutine cannot outlive
// the server. The wait is bounded: Server.Close must not hang on a wedged
// Redis driver, and a loop that misses the deadline is logged instead.
func (e *Engine) StopAdminCancelSubscriber() {
	e.runCancelMu.Lock()
	cancel := e.runCancelCancel
	done := e.runCancelDone
	e.runCancelCancel = nil
	e.runCancelDone = nil
	e.runCancelMu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done == nil {
		return
	}
	timer := time.NewTimer(adminCancelStopTimeout)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
		slog.Warn("agent runs: admin-stop subscriber did not exit in time",
			"timeout", adminCancelStopTimeout)
	}
}

// AdminCancelSubscriberDone returns the channel closed when the admin-stop
// loop exits, or nil when no loop is running. It is a test seam: Server.Close
// is expected to join the loop, and this lets a test assert that without
// scanning goroutine stacks.
func (e *Engine) AdminCancelSubscriberDone() <-chan struct{} {
	e.runCancelMu.Lock()
	defer e.runCancelMu.Unlock()
	return e.runCancelDone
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
			// The broadcast carries the same run IDs as the durable intent, so
			// it cancels exactly the runs the admin listed: a turn that started
			// on this pod after the stop is left alone. An unscoped payload
			// (the admin's listing was degraded, so it could not name runs)
			// stays session-scoped here; the durable intent's timestamp rule is
			// what keeps that shape from catching a later turn.
			if n := e.cancelSessionRuns(req.SessionID, req.Reason, req.RunIDs); n > 0 && e.runs != nil {
				// The broadcast delivered this pod's share of the stop; the
				// intent is spent once no run it names is still live.
				e.runs.releaseCancelIntent(req.SessionID, req.RunIDs, req.RequestedAt)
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
