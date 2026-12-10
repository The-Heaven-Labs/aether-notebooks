package agent

import (
	"context"
	"encoding/json"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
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

// TestRunRegistryCancellingIsTerminal pins that a stop wins over every later
// transition: a confirm or question resolving after the cancel used to relabel
// the run running/waiting_*, which made a cancelled turn read as live.
func TestRunRegistryCancellingIsTerminal(t *testing.T) {
	reg := NewRunRegistry(nil)
	handle, _ := reg.Start(context.Background(), RunMeta{SessionID: "sess-terminal", OrgID: "org-1"})
	defer handle.Finish()

	require.Equal(t, 1, reg.CancelSession("sess-terminal"))
	handle.SetState(RunStateWaitingConfirmation)
	handle.SetState(RunStateRunning)
	handle.SetTurn(4)

	runs, err := reg.List(context.Background())
	require.NoError(t, err)
	require.Len(t, runs, 1)
	require.Equal(t, RunStateCancelling, runs[0].State, "cancelling must stay terminal")
	require.Equal(t, 4, runs[0].Turn, "turn accounting still advances on a cancelled run")
}

// runsRedisURL returns the Redis URL for run registry tests, skipping when the
// environment does not configure one (unit-only runs, no Redis available).
//
// This duplicates redisStreamURL in stream_redis_test.go on purpose: that file
// is package agent_test (external) while this one is package agent, so the two
// test packages cannot share helpers through the same identifier space.
func runsRedisURL(t *testing.T) string {
	t.Helper()
	url := os.Getenv("AETHER_REDIS_URL")
	if url == "" {
		t.Skip("AETHER_REDIS_URL not set")
	}
	return url
}

// newRunsRedisClient returns a client for direct key assertions plus a
// per-test cleanup.
func newRunsRedisClient(t *testing.T) *redis.Client {
	t.Helper()
	opt, err := redis.ParseURL(runsRedisURL(t))
	require.NoError(t, err)
	rdb := redis.NewClient(opt)
	require.NoError(t, rdb.Ping(context.Background()).Err())
	t.Cleanup(func() { _ = rdb.Close() })
	return rdb
}

// cleanupCancelIntentKey removes a durable stop when the test ends, so a
// failing assertion cannot leak an intent into the next test.
func cleanupCancelIntentKey(t *testing.T, rdb *redis.Client, sessionID string) {
	t.Helper()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = rdb.Del(ctx, runCancelIntentPrefix+sessionID).Err()
	})
}

// uniqueRunSession returns a session id no other test or replica uses, so
// assertions never depend on the shared run keyspace being empty.
func uniqueRunSession() string {
	return "test-runs-" + uuid.NewString()
}

// cleanupRunKey removes a run key when the test ends, so a failing assertion
// cannot leak state into the next run.
func cleanupRunKey(t *testing.T, rdb *redis.Client, runID string) {
	t.Helper()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = rdb.Del(ctx, runKeyPrefix+runID).Err()
	})
}

// shortenRunTimings narrows the registry timings for the duration of one test.
// The restore runs after the test's own defers, so every run started here has
// already finished its heartbeat before the production values come back.
func shortenRunTimings(t *testing.T, ttl, heartbeat, timeout time.Duration) {
	t.Helper()
	prevTTL, prevHeartbeat, prevTimeout := runEntryTTL, runHeartbeatEvery, runRedisTimeout
	runEntryTTL, runHeartbeatEvery, runRedisTimeout = ttl, heartbeat, timeout
	t.Cleanup(func() {
		runEntryTTL, runHeartbeatEvery, runRedisTimeout = prevTTL, prevHeartbeat, prevTimeout
	})
}

// findRunEntry returns the entry for runID, ignoring unrelated foreign runs.
func findRunEntry(entries []RunEntry, runID string) (RunEntry, bool) {
	for _, entry := range entries {
		if entry.RunID == runID {
			return entry, true
		}
	}
	return RunEntry{}, false
}

func runIDOf(handle *RunHandle) string { return handle.run.runID }

func TestRunRegistryRedisVisibilityAndExpiry(t *testing.T) {
	rdb := newRunsRedisClient(t)
	sessionID := uniqueRunSession()

	regA := NewRunRegistry(rdb)
	regB := NewRunRegistry(rdb)
	handleA, _ := regA.Start(context.Background(), RunMeta{
		SessionID: sessionID, OrgID: "org-1", AgentID: "agent-1", UserID: "user-1", MaxTurns: 10,
	})
	defer handleA.Finish()
	runID := runIDOf(handleA)
	cleanupRunKey(t, rdb, runID)

	runsB, err := regB.List(context.Background())
	require.NoError(t, err)
	entry, found := findRunEntry(runsB, runID)
	require.True(t, found, "run %s must be visible to another registry", runID)
	require.Equal(t, sessionID, entry.SessionID)
	require.Equal(t, RunStateRunning, entry.State)

	ttl, err := rdb.TTL(context.Background(), runKeyPrefix+runID).Result()
	require.NoError(t, err)
	require.Greater(t, ttl, time.Duration(0))

	handleA.SetState(RunStateWaitingAnswer)
	runsB, err = regB.List(context.Background())
	require.NoError(t, err)
	entry, found = findRunEntry(runsB, runID)
	require.True(t, found)
	require.Equal(t, RunStateWaitingAnswer, entry.State)

	handleA.Finish()
	runsB, err = regB.List(context.Background())
	require.NoError(t, err)
	_, found = findRunEntry(runsB, runID)
	require.False(t, found, "a finished run must disappear from remote listings")

	exists, err := rdb.Exists(context.Background(), runKeyPrefix+runID).Result()
	require.NoError(t, err)
	require.Zero(t, exists, "Finish must delete the redis entry")
}

// TestRunRegistryCancelSkipsFinishedRun covers the window inside finish(): the
// done channel is closed before the map entry is deleted, so a stop landing
// there must not report — or publish — a cancellation for a turn that already
// finished.
func TestRunRegistryCancelSkipsFinishedRun(t *testing.T) {
	reg := NewRunRegistry(nil)
	handle, runCtx := reg.Start(context.Background(), RunMeta{SessionID: "sess-finished", OrgID: "org-1"})

	// Recreate the finish() window: done closed, entry still registered.
	close(handle.run.done)

	require.Equal(t, 0, reg.CancelSession("sess-finished"),
		"a finished run must not be reported as transitioned")
	require.NoError(t, runCtx.Err(), "a finished run must not be cancelled")

	// Tidy up without re-closing done (Finish would).
	handle.run.cancel()
	reg.mu.Lock()
	delete(reg.runs, handle.run.runID)
	reg.mu.Unlock()
}

// TestRunRegistryHeartbeatRefreshesTTL proves the heartbeat keeps extending the
// entry TTL (the whole reason a crashed pod's runs eventually expire).
func TestRunRegistryHeartbeatRefreshesTTL(t *testing.T) {
	rdb := newRunsRedisClient(t)
	shortenRunTimings(t, 2*time.Second, 100*time.Millisecond, time.Second)

	reg := NewRunRegistry(rdb)
	handle, _ := reg.Start(context.Background(), RunMeta{SessionID: uniqueRunSession(), OrgID: "org-1"})
	defer handle.Finish()
	runID := runIDOf(handle)
	cleanupRunKey(t, rdb, runID)
	key := runKeyPrefix + runID

	// Without the heartbeat the entry would be down to ~500ms of TTL here.
	time.Sleep(1500 * time.Millisecond)

	ttl, err := rdb.TTL(context.Background(), key).Result()
	require.NoError(t, err)
	require.Greater(t, ttl, time.Second, "heartbeat must refresh the entry TTL")

	payload, err := rdb.Get(context.Background(), key).Result()
	require.NoError(t, err)
	var persisted RunEntry
	require.NoError(t, json.Unmarshal([]byte(payload), &persisted))
	require.Equal(t, runID, persisted.RunID)
	require.True(t, persisted.UpdatedAt.After(persisted.StartedAt), "heartbeat must advance updated_at")
}

// TestRunRegistryCancellingRunStaysVisiblePastTTL pins the guarantee behind the
// heartbeat's done-only stop: a run that is unwinding after a cancel keeps
// refreshing its entry, so another replica still reads it as "cancelling"
// instead of losing it to the TTL mid-unwind.
func TestRunRegistryCancellingRunStaysVisiblePastTTL(t *testing.T) {
	rdb := newRunsRedisClient(t)
	shortenRunTimings(t, time.Second, 50*time.Millisecond, time.Second)

	sessionID := uniqueRunSession()
	reg := NewRunRegistry(rdb)
	handle, runCtx := reg.Start(context.Background(), RunMeta{SessionID: sessionID, OrgID: "org-1"})
	defer handle.Finish()
	runID := runIDOf(handle)
	cleanupRunKey(t, rdb, runID)
	key := runKeyPrefix + runID

	require.Equal(t, 1, reg.CancelSession(sessionID))
	require.ErrorIs(t, runCtx.Err(), context.Canceled)

	// Well past the TTL: without the heartbeat the key would be gone here.
	time.Sleep(1500 * time.Millisecond)

	payload, err := rdb.Get(context.Background(), key).Result()
	require.NoError(t, err, "a cancelling run must stay visible past the entry TTL")
	var persisted RunEntry
	require.NoError(t, json.Unmarshal([]byte(payload), &persisted))
	require.Equal(t, RunStateCancelling, persisted.State)

	runs, err := NewRunRegistry(rdb).List(context.Background())
	require.NoError(t, err)
	entry, found := findRunEntry(runs, runID)
	require.True(t, found, "another replica must still see the unwinding run")
	require.Equal(t, RunStateCancelling, entry.State)
}

// TestRunRegistryFinishBoundsHeartbeatDrain pins the bound on the drain in
// finish(): a heartbeat goroutine that returns without closing heartbeatDone
// must not block every deferred Finish forever.
func TestRunRegistryFinishBoundsHeartbeatDrain(t *testing.T) {
	shortenRunTimings(t, time.Second, time.Minute, 50*time.Millisecond)

	reg := NewRunRegistry(nil)
	now := time.Now().UTC()
	run := &localRun{
		runID:         uuid.NewString(),
		sessionID:     "sess-bounded-drain",
		done:          make(chan struct{}),
		cancel:        func() {},
		heartbeatDone: make(chan struct{}), // never closed: the goroutine is gone
	}
	run.entry = RunEntry{
		RunID: run.runID, SessionID: run.sessionID,
		State: RunStateRunning, StateSince: now, StartedAt: now, UpdatedAt: now,
	}
	reg.mu.Lock()
	reg.runs[run.runID] = run
	reg.mu.Unlock()

	start := time.Now()
	reg.finish(run)
	elapsed := time.Since(start)

	require.Less(t, elapsed, time.Second,
		"finish must bound its wait on heartbeatDone (waited %s)", elapsed)
	reg.mu.RLock()
	_, stillRegistered := reg.runs[run.runID]
	reg.mu.RUnlock()
	require.False(t, stillRegistered, "finish must unregister the run")
}

// TestRunRegistryFinishWinsOverConcurrentWrites is the resurrection guard: a
// heartbeat tick or a setState racing Finish must never re-create the key that
// Finish deleted.
func TestRunRegistryFinishWinsOverConcurrentWrites(t *testing.T) {
	rdb := newRunsRedisClient(t)
	shortenRunTimings(t, 5*time.Second, 10*time.Millisecond, time.Second)

	reg := NewRunRegistry(rdb)
	handle, _ := reg.Start(context.Background(), RunMeta{SessionID: uniqueRunSession(), OrgID: "org-1"})
	runID := runIDOf(handle)
	cleanupRunKey(t, rdb, runID)
	key := runKeyPrefix + runID

	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			for j := 0; j < 50; j++ {
				handle.SetTurn(j)
				if j%2 == 0 {
					handle.SetState(RunStateWaitingAnswer)
				} else {
					handle.SetState(RunStateRunning)
				}
			}
		}(i)
	}
	close(start)

	handle.Finish()
	wg.Wait()

	require.Never(t, func() bool {
		exists, err := rdb.Exists(context.Background(), key).Result()
		return err == nil && exists > 0
	}, 200*time.Millisecond, 10*time.Millisecond, "a finished run must never be resurrected in redis")
}

// TestRunRegistryListFallsBackToLocalOnRedisError pins the degraded mode: a
// Redis outage keeps this pod's runs visible instead of blanking the list.
func TestRunRegistryListFallsBackToLocalOnRedisError(t *testing.T) {
	shortenRunTimings(t, 2*time.Second, time.Minute, 200*time.Millisecond)

	// Nothing listens on port 1, so every command fails fast.
	rdb := redis.NewClient(&redis.Options{
		Addr:        "127.0.0.1:1",
		DialTimeout: 100 * time.Millisecond,
		MaxRetries:  -1,
	})
	t.Cleanup(func() { _ = rdb.Close() })

	reg := NewRunRegistry(rdb)
	handle, _ := reg.Start(context.Background(), RunMeta{SessionID: uniqueRunSession(), OrgID: "org-1"})
	defer handle.Finish()

	runs, err := reg.List(context.Background())
	require.NoError(t, err, "a redis failure must degrade to local entries, not fail the listing")
	require.Len(t, runs, 1)
	require.Equal(t, runIDOf(handle), runs[0].RunID)
	require.Equal(t, RunStateRunning, runs[0].State)
}

// TestRunRegistryListSkipsMalformedEntry covers the unparseable-value skip in
// listRedis: one corrupt key must not hide the healthy ones.
func TestRunRegistryListSkipsMalformedEntry(t *testing.T) {
	rdb := newRunsRedisClient(t)
	ctx := context.Background()
	sessionID := uniqueRunSession()
	validID := "test-valid-" + uuid.NewString()
	brokenID := "test-broken-" + uuid.NewString()
	cleanupRunKey(t, rdb, validID)
	cleanupRunKey(t, rdb, brokenID)

	now := time.Now().UTC()
	payload, err := json.Marshal(RunEntry{
		RunID: validID, SessionID: sessionID, OrgID: "org-1",
		State: RunStateRunning, StateSince: now, StartedAt: now, UpdatedAt: now,
	})
	require.NoError(t, err)
	require.NoError(t, rdb.Set(ctx, runKeyPrefix+validID, payload, runEntryTTL).Err())
	require.NoError(t, rdb.Set(ctx, runKeyPrefix+brokenID, "not-json", runEntryTTL).Err())

	reg := NewRunRegistry(rdb)
	runs, err := reg.List(ctx)
	require.NoError(t, err)

	entry, found := findRunEntry(runs, validID)
	require.True(t, found)
	require.Equal(t, sessionID, entry.SessionID)
	_, found = findRunEntry(runs, brokenID)
	require.False(t, found, "a malformed entry must be skipped, not surfaced")
}

// TestRunRegistryConsumeCancelIntentCarriesReasonAndDropsStaleStop pins the
// durable-stop payload contract: the stored reason reaches the cancel callback
// instead of a hardcoded one, and an intent requested before the run started
// (Start's DEL losing the race with the stop's SET) is ignored for this run
// instead of cancelling a turn the admin never targeted. The intent is not
// deleted because a stop is session-scoped: another run that started earlier
// may still be live and still need it. Payloads with no usable timestamp stay
// applicable and fall back to the admin reason.
func TestRunRegistryConsumeCancelIntentCarriesReasonAndDropsStaleStop(t *testing.T) {
	rdb := newRunsRedisClient(t)
	sessionID := uniqueRunSession()
	cleanupCancelIntentKey(t, rdb, sessionID)

	reg := NewRunRegistry(rdb)
	var reasons []string
	reg.onCancelIntent = func(_ string, reason string) bool {
		reasons = append(reasons, reason)
		return true
	}
	startedAt := time.Now().UTC()
	key := runCancelIntentPrefix + sessionID

	write := func(req runCancelRequest) {
		t.Helper()
		payload, err := json.Marshal(req)
		require.NoError(t, err)
		require.NoError(t, rdb.Set(context.Background(), key, payload, runCancelIntentTTL).Err())
	}
	intentExists := func() bool {
		t.Helper()
		n, err := rdb.Exists(context.Background(), key).Result()
		require.NoError(t, err)
		return n > 0
	}

	require.False(t, reg.consumeCancelIntent(sessionID, startedAt, ""), "no intent means nothing to consume")

	// Requested before Start: the intent belongs to the previous turn.
	write(runCancelRequest{
		SessionID: sessionID, Reason: "stopped_by_admin",
		RequestedAt: startedAt.Add(-time.Second),
	})
	require.False(t, reg.consumeCancelIntent(sessionID, startedAt, ""))
	require.Empty(t, reasons, "a pre-start intent must not cancel the new turn")
	require.True(t, intentExists(),
		"a stale intent must be left readable: another live run of the session may still need it")

	// Requested after Start: applies, and the stored reason reaches the engine.
	write(runCancelRequest{
		SessionID: sessionID, Reason: "stopped_by_user",
		RequestedAt: startedAt.Add(time.Second),
	})
	require.True(t, reg.consumeCancelIntent(sessionID, startedAt, ""))
	require.Equal(t, []string{"stopped_by_user"}, reasons)
	require.False(t, intentExists(), "a delivered intent must be consumed")

	// A corrupt payload has no timestamp: it stays applicable with the default.
	require.NoError(t, rdb.Set(context.Background(), key, "not-json", runCancelIntentTTL).Err())
	require.True(t, reg.consumeCancelIntent(sessionID, startedAt, ""))
	require.Equal(t, []string{"stopped_by_user", "stopped_by_admin"}, reasons)

	// A zero timestamp (older payload shape) is applicable too.
	write(runCancelRequest{SessionID: sessionID})
	require.True(t, reg.consumeCancelIntent(sessionID, startedAt, ""))
	require.Equal(t, []string{"stopped_by_user", "stopped_by_admin", "stopped_by_admin"}, reasons)
}

// TestRunRegistryCancelIntentUsesEarliestLocalRun pins the session-scoped
// freshness rule behind the concurrent-turn scenario: run A live since t0, an
// admin stop at t1, run B started at t2. If B's heartbeat reads the intent
// first, comparing only against B's StartedAt would call the stop stale and
// leave A running. The comparison uses the earliest local run instead, so the
// stop still applies.
func TestRunRegistryCancelIntentUsesEarliestLocalRun(t *testing.T) {
	rdb := newRunsRedisClient(t)
	sessionID := uniqueRunSession()
	cleanupCancelIntentKey(t, rdb, sessionID)
	reg := NewRunRegistry(rdb)

	older, _ := reg.Start(context.Background(), RunMeta{SessionID: sessionID, OrgID: "org-1"})
	defer older.Finish()
	newer, _ := reg.Start(context.Background(), RunMeta{SessionID: sessionID, OrgID: "org-1"})
	defer newer.Finish()

	// Deterministic ordering: the newer run starts two seconds after the older.
	olderStart := older.run.snapshot().StartedAt
	newerStart := olderStart.Add(2 * time.Second)
	newer.run.mu.Lock()
	newer.run.entry.StartedAt = newerStart
	newer.run.mu.Unlock()

	var reasons []string
	reg.onCancelIntent = func(_ string, reason string) bool {
		reasons = append(reasons, reason)
		return true
	}
	payload, err := json.Marshal(runCancelRequest{
		SessionID: sessionID, Reason: "stopped_by_admin",
		RequestedAt: olderStart.Add(time.Second),
	})
	require.NoError(t, err)
	require.NoError(t, rdb.Set(context.Background(), runCancelIntentPrefix+sessionID, payload, runCancelIntentTTL).Err())

	require.True(t, reg.consumeCancelIntent(sessionID, newerStart, ""),
		"a stop requested while the older run was live must still apply")
	require.Equal(t, []string{"stopped_by_admin"}, reasons)
}

// TestRunRegistryCancelIntentTargetsListedRuns pins the authoritative scoping
// that replaces the wall-clock heuristic when the stop names its runs: a run
// the admin never listed is not cancelled even if a skewed clock makes the
// request look newer, while a named run is cancelled even if the clock makes
// the request look older than its start.
func TestRunRegistryCancelIntentTargetsListedRuns(t *testing.T) {
	rdb := newRunsRedisClient(t)
	sessionID := uniqueRunSession()
	cleanupCancelIntentKey(t, rdb, sessionID)
	reg := NewRunRegistry(rdb)
	var reasons []string
	reg.onCancelIntent = func(_ string, reason string) bool {
		reasons = append(reasons, reason)
		return true
	}

	startedAt := time.Now().UTC()
	named, unnamed := uuid.NewString(), uuid.NewString()
	key := runCancelIntentPrefix + sessionID
	write := func(requestedAt time.Time) {
		t.Helper()
		payload, err := json.Marshal(runCancelRequest{
			SessionID: sessionID, Reason: "stopped_by_admin",
			RunIDs: []string{named}, RequestedAt: requestedAt,
		})
		require.NoError(t, err)
		require.NoError(t, rdb.Set(context.Background(), key, payload, runCancelIntentTTL).Err())
	}

	write(startedAt.Add(time.Hour))
	require.False(t, reg.consumeCancelIntent(sessionID, startedAt, unnamed),
		"a run the stop did not name must not be cancelled")
	require.Empty(t, reasons)
	exists, err := rdb.Exists(context.Background(), key).Result()
	require.NoError(t, err)
	require.Equal(t, int64(1), exists, "the intent must stay for the run it names")

	write(startedAt.Add(-time.Hour))
	require.True(t, reg.consumeCancelIntent(sessionID, startedAt, named),
		"an explicitly named run is targeted regardless of the timestamp")
	require.Equal(t, []string{"stopped_by_admin"}, reasons)
}

func TestRunHandleNilSafe(t *testing.T) {
	var handle *RunHandle
	require.NotPanics(t, func() {
		handle.Finish()
		handle.SetState(RunStateWaitingAnswer)
		handle.SetTurn(4)
	})
	require.NotNil(t, handle.Context())
	require.NoError(t, handle.Context().Err())
}

func TestRunRegistryListOrderingIsDeterministic(t *testing.T) {
	reg := NewRunRegistry(nil)
	first, _ := reg.Start(context.Background(), RunMeta{SessionID: "sess-order-a", OrgID: "org-1"})
	defer first.Finish()
	second, _ := reg.Start(context.Background(), RunMeta{SessionID: "sess-order-b", OrgID: "org-1"})
	defer second.Finish()

	runs, err := reg.List(context.Background())
	require.NoError(t, err)
	require.Len(t, runs, 2)
	require.False(t, runs[0].StartedAt.Before(runs[1].StartedAt), "newest run must sort first")
}

func TestRunRegistryConcurrentSetTurnListCancel(t *testing.T) {
	reg := NewRunRegistry(nil)
	handle, _ := reg.Start(context.Background(), RunMeta{SessionID: "sess-race", OrgID: "org-1"})
	defer handle.Finish()

	writer := make(chan struct{})
	// Registered before the loop so a failed assertion still joins the writer
	// instead of leaving it running past the test.
	t.Cleanup(func() { <-writer })
	go func() {
		defer close(writer)
		for i := 0; i < 200; i++ {
			handle.SetTurn(i)
			handle.SetState(RunStateWaitingAnswer)
		}
	}()

	for i := 0; i < 200; i++ {
		runs, err := reg.List(context.Background())
		require.NoError(t, err)
		require.Len(t, runs, 1)
	}
	require.Equal(t, 1, reg.CancelSession("sess-race"))
}
