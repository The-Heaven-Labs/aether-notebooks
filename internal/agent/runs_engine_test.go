package agent

import (
	"context"
	"encoding/json"
	"net"
	"sync"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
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
	runs := engine.ListRuns(context.Background())
	require.Len(t, runs, 1)
	require.Equal(t, RunStateWaitingConfirmation, runs[0].State)

	engine.ResolveToolConfirm("sess-state", true, "tool")
	runs = engine.ListRuns(context.Background())
	require.Len(t, runs, 1)
	require.Equal(t, RunStateRunning, runs[0].State)

	engine.SetQuestionPending("sess-state", make(chan string, 1))
	runs = engine.ListRuns(context.Background())
	require.Len(t, runs, 1)
	require.Equal(t, RunStateWaitingAnswer, runs[0].State)

	engine.ResolveQuestion("sess-state", "answer")
	runs = engine.ListRuns(context.Background())
	require.Len(t, runs, 1)
	require.Equal(t, RunStateRunning, runs[0].State)
}

// TestEngineRunMethodsDegradeWithoutRegistryOrStreams pins the nil-handle
// invariant the run registry is built around: a bare engine (no registry, no
// stream manager) answers empty lists and zero transitions instead of
// panicking, and a cancel that has a registry but no stream manager still
// cancels without a publish.
func TestEngineRunMethodsDegradeWithoutRegistryOrStreams(t *testing.T) {
	bare := &Engine{}

	runs := bare.ListRuns(context.Background())
	require.Empty(t, runs)
	require.NotNil(t, runs, "an empty list must serialise as [] rather than null")
	require.Equal(t, 0, bare.CancelSessionRuns("sess-bare", "stopped_by_admin"))
	bareCancelled, bareErr := bare.StopSessionRun(context.Background(), "sess-bare", "tester")
	require.Zero(t, bareCancelled)
	require.NoError(t, bareErr, "the no-Redis path is local-only and cannot fail")

	handle, runCtx := bare.startRun(context.Background(), RunMeta{SessionID: "sess-bare"})
	require.Nil(t, handle)
	require.NoError(t, runCtx.Err(), "without a registry the caller's context is used unchanged")
	require.NotPanics(t, handle.Finish)

	noStreams := &Engine{runs: NewRunRegistry(nil)}
	h, cancelCtx := noStreams.runs.Start(context.Background(), RunMeta{SessionID: "sess-no-streams", OrgID: "org-1"})
	defer h.Finish()

	require.Equal(t, 1, noStreams.CancelSessionRuns("sess-no-streams", "stopped_by_admin"))
	require.ErrorIs(t, cancelCtx.Err(), context.Canceled)
}

// TestEngineStopSessionRunCancelsLocallyWhenPublishFails covers the degraded
// Redis fallback: neither the intent key nor the broadcast can be written, so
// the call must report the failure (the handler answers 503) while the replica
// that holds the run still stops it and tells its attached clients.
func TestEngineStopSessionRunCancelsLocallyWhenPublishFails(t *testing.T) {
	// Nothing listens on port 1, so the publish fails fast.
	rdb := redis.NewClient(&redis.Options{
		Addr:        "127.0.0.1:1",
		DialTimeout: 100 * time.Millisecond,
		MaxRetries:  -1,
	})
	t.Cleanup(func() { _ = rdb.Close() })

	engine := &Engine{rdb: rdb, runs: NewRunRegistry(nil), streams: NewStreamManager(nil)}
	sessionID := uniqueRunSession()
	handle, runCtx := engine.runs.Start(context.Background(), RunMeta{SessionID: sessionID, OrgID: "org-1"})
	defer handle.Finish()
	sub, unsub := engine.SubscribeSession(sessionID, 8, true)
	defer unsub()

	cancelled, err := engine.StopSessionRun(context.Background(), sessionID, "tester")
	require.Error(t, err, "an unpersisted stop must not be reported as delivered")
	require.Equal(t, 1, cancelled, "this pod still stops the run it holds")
	require.ErrorIs(t, runCtx.Err(), context.Canceled)

	select {
	case evt := <-sub:
		msg, ok := evt.Msg.(map[string]any)
		require.True(t, ok, "cancelled event must be a map, got %T", evt.Msg)
		require.Equal(t, "cancelled", msg["type"])
		require.Equal(t, "stopped_by_admin", msg["reason"])
	default:
		t.Fatal("expected a local cancelled event even when the broadcast fails")
	}
}

// TestEngineStopSessionRunBoundsRedisWrites pins the stop path to the same
// per-write budget as the rest of the registry: a Redis that accepts the
// connection and then never answers must not hold the HTTP handler for the
// driver's read timeout, and a stalled write must not swallow the local cancel.
func TestEngineStopSessionRunBoundsRedisWrites(t *testing.T) {
	shortenRunTimings(t, time.Minute, time.Minute, 150*time.Millisecond)

	// Accept connections and hold them without ever replying, so every command
	// waits for its own deadline.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	var (
		connMu sync.Mutex
		conns  []net.Conn
	)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			connMu.Lock()
			conns = append(conns, conn)
			connMu.Unlock()
		}
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		connMu.Lock()
		defer connMu.Unlock()
		for _, conn := range conns {
			_ = conn.Close()
		}
	})

	// ContextTimeoutEnabled matches the production client (cache.New sets it):
	// without it the driver would ignore the command deadline and wait out
	// ReadTimeout instead, which is the behaviour this test rules out.
	rdb := redis.NewClient(&redis.Options{
		Addr:                  listener.Addr().String(),
		DialTimeout:           time.Second,
		ReadTimeout:           30 * time.Second,
		MaxRetries:            -1,
		ContextTimeoutEnabled: true,
	})
	t.Cleanup(func() { _ = rdb.Close() })

	engine := &Engine{rdb: rdb, runs: NewRunRegistry(rdb)}
	sessionID := uniqueRunSession()
	handle, runCtx := engine.runs.Start(context.Background(), RunMeta{SessionID: sessionID, OrgID: "org-1"})
	defer handle.Finish()

	start := time.Now()
	cancelled, stopErr := engine.StopSessionRun(context.Background(), sessionID, "tester")
	elapsed := time.Since(start)

	require.Error(t, stopErr, "an unanswered write must surface as a delivery failure")
	require.Equal(t, 1, cancelled, "the local cancel still applies")
	require.ErrorIs(t, runCtx.Err(), context.Canceled)
	require.Less(t, elapsed, 2*time.Second,
		"the stop must be bounded by runRedisTimeout, not the driver's read timeout (took %s)", elapsed)
}

// TestEngineStopSessionRunPersistsThroughCancelledCallerContext pins
// context.WithoutCancel on the stop path: a client hanging up mid-request must
// not fail an otherwise deliverable stop and turn it into a 503.
func TestEngineStopSessionRunPersistsThroughCancelledCallerContext(t *testing.T) {
	rdb := newRunsRedisClient(t)
	sessionID := uniqueRunSession()
	cleanupCancelIntentKey(t, rdb, sessionID)
	engine := &Engine{rdb: rdb, runs: NewRunRegistry(rdb)}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	cancelled, err := engine.StopSessionRun(ctx, sessionID, "tester")
	require.NoError(t, err, "the caller's cancellation must not fail the durable write")
	require.Zero(t, cancelled, "this registry holds no run")

	exists, err := rdb.Exists(context.Background(), runCancelIntentPrefix+sessionID).Result()
	require.NoError(t, err)
	require.Equal(t, int64(1), exists,
		"the intent must be persisted despite the cancelled request context")
}

// publishAdminStop broadcasts an admin stop without touching any local registry,
// exactly like another replica would. runIDs are the runs the admin listed; none
// means the stop could not name them. It returns the publish error so a retry
// loop can fold it into its condition instead of failing from inside it.
func publishAdminStop(rdb *redis.Client, sessionID string, runIDs ...string) error {
	payload, err := json.Marshal(runCancelRequest{
		SessionID: sessionID, Reason: RunCancelReasonAdmin,
		RunIDs: runIDs, RequestedBy: "tester", RequestedAt: time.Now().UTC(),
	})
	if err != nil {
		return err
	}
	return rdb.Publish(context.Background(), runCancelTopic, payload).Err()
}

func cleanupRunStreamKeys(t *testing.T, rdb *redis.Client, sessionID string) {
	t.Helper()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = rdb.Del(ctx, sessionStreamSeqKey(sessionID), sessionStreamBufferKey(sessionID)).Err()
	})
}

// TestEngineAdminCancelSubscriberStopJoinsLoop covers the joinable shutdown:
// Stop must wait for the loop goroutine to exit, so a closing server cannot
// leave a Redis subscription behind. The done channel is the seam — no stack
// scan, so the assertion is deterministic.
func TestEngineAdminCancelSubscriberStopJoinsLoop(t *testing.T) {
	rdb := newRunsRedisClient(t)
	engine := &Engine{rdb: rdb, runs: NewRunRegistry(rdb), streams: NewStreamManager(rdb)}

	engine.StartAdminCancelSubscriber(context.Background())
	engine.StartAdminCancelSubscriber(context.Background()) // idempotent: one loop only

	done := engine.AdminCancelSubscriberDone()
	require.NotNil(t, done, "a started subscriber must expose its joinable done channel")

	engine.StopAdminCancelSubscriber()
	select {
	case <-done:
	case <-time.After(adminCancelStopTimeout):
		t.Fatal("StopAdminCancelSubscriber must wait for the loop to exit")
	}
	require.Nil(t, engine.AdminCancelSubscriberDone(),
		"a stopped subscriber must report no running loop")
}

// TestEngineAdminCancelSubscriberStartStopStart covers the restart rule twice:
// an exited loop must not be treated as permanently started, so a later Start
// subscribes again and consumes broadcasts, and every Stop still joins the loop
// it stopped.
func TestEngineAdminCancelSubscriberStartStopStart(t *testing.T) {
	rdb := newRunsRedisClient(t)
	sessionID := uniqueRunSession()
	cleanupRunStreamKeys(t, rdb, sessionID)
	cleanupCancelIntentKey(t, rdb, sessionID)

	engine := &Engine{rdb: rdb, runs: NewRunRegistry(rdb), streams: NewStreamManager(rdb)}

	for cycle := 0; cycle < 2; cycle++ {
		engine.StartAdminCancelSubscriber(context.Background())
		done := engine.AdminCancelSubscriberDone()
		require.NotNil(t, done, "cycle %d: Start must subscribe", cycle)

		handle, runCtx := engine.runs.Start(context.Background(), RunMeta{SessionID: sessionID, OrgID: "org-1"})
		// Retried because the subscription may not be established on the first
		// publish (pub/sub has no replay); duplicate deliveries are no-ops.
		require.Eventually(t, func() bool {
			if err := publishAdminStop(rdb, sessionID); err != nil {
				return false
			}
			select {
			case <-runCtx.Done():
				return true
			default:
				return false
			}
		}, 10*time.Second, 100*time.Millisecond,
			"cycle %d: a started subscriber must consume broadcasts", cycle)
		handle.Finish()

		engine.StopAdminCancelSubscriber()
		select {
		case <-done:
		case <-time.After(adminCancelStopTimeout):
			t.Fatalf("cycle %d: Stop must join the loop", cycle)
		}
	}
}

// TestEngineAdminCancelBroadcastTargetsListedRuns covers the pub/sub half of
// the scoping the durable intent already had: the broadcast carries the run IDs
// the admin listed, so a turn of the same session that started on the receiving
// pod after the stop is never cancelled by it. Without the scoping, the
// broadcast cancelled every local run of the session — the carry-over race the
// timestamp rule closes on the heartbeat path only.
func TestEngineAdminCancelBroadcastTargetsListedRuns(t *testing.T) {
	rdb := newRunsRedisClient(t)
	sessionID := uniqueRunSession()
	cleanupRunStreamKeys(t, rdb, sessionID)
	cleanupCancelIntentKey(t, rdb, sessionID)

	engine := &Engine{rdb: rdb, runs: NewRunRegistry(rdb), streams: NewStreamManager(rdb)}
	engine.StartAdminCancelSubscriber(context.Background())
	defer engine.StopAdminCancelSubscriber()

	listed, listedCtx := engine.runs.Start(context.Background(), RunMeta{SessionID: sessionID, OrgID: "org-1"})
	defer listed.Finish()
	later, laterCtx := engine.runs.Start(context.Background(), RunMeta{SessionID: sessionID, OrgID: "org-1"})
	defer later.Finish()

	require.Eventually(t, func() bool {
		// Retried because the subscription may not be established on the first
		// publish (pub/sub has no replay); duplicate deliveries are no-ops.
		if err := publishAdminStop(rdb, sessionID, listed.run.runID); err != nil {
			return false
		}
		select {
		case <-listedCtx.Done():
			return true
		default:
			return false
		}
	}, 10*time.Second, 100*time.Millisecond, "the run the stop named must be cancelled")

	require.Never(t, func() bool {
		return laterCtx.Err() != nil
	}, 300*time.Millisecond, 20*time.Millisecond,
		"a turn that started after the stop must not be cancelled by a scoped broadcast")
}

// TestEngineStopSessionRunReachesOtherReplica is the cross-replica path: replica
// A (which holds no run) broadcasts, replica B's subscriber cancels its run and
// publishes the cancelled event that attached clients render.
func TestEngineStopSessionRunReachesOtherReplica(t *testing.T) {
	rdb := newRunsRedisClient(t)
	sessionID := uniqueRunSession()
	cleanupRunStreamKeys(t, rdb, sessionID)

	engineA := &Engine{rdb: rdb, runs: NewRunRegistry(rdb), streams: NewStreamManager(rdb)}
	engineB := &Engine{rdb: rdb, runs: NewRunRegistry(rdb), streams: NewStreamManager(rdb)}

	subCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	engineB.StartAdminCancelSubscriber(subCtx)
	defer engineB.StopAdminCancelSubscriber()

	handleB, runCtx := engineB.runs.Start(context.Background(), RunMeta{SessionID: sessionID, OrgID: "org-1"})
	defer handleB.Finish()
	sub, unsub := engineB.SubscribeSession(sessionID, 16, false)
	defer unsub()

	// A holds no run, so its own registry transitions nothing; the run lives on
	// B and only the broadcast can stop it.
	stopped, err := engineA.StopSessionRun(context.Background(), sessionID, "tester")
	require.NoError(t, err)
	require.Equal(t, 0, stopped)
	require.Eventually(t, func() bool {
		// Retried because B's subscription may not be established on the first
		// publish (pub/sub has no replay); duplicate deliveries are no-ops.
		_, _ = engineA.StopSessionRun(context.Background(), sessionID, "tester")
		select {
		case <-runCtx.Done():
			return true
		default:
			return false
		}
	}, 10*time.Second, 100*time.Millisecond,
		"the replica holding the run must cancel it from another replica's broadcast")

	select {
	case evt := <-sub:
		msg, ok := evt.Msg.(map[string]any)
		require.True(t, ok, "cancelled event must be a map, got %T", evt.Msg)
		require.Equal(t, "cancelled", msg["type"])
		require.Equal(t, "stopped_by_admin", msg["reason"])
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for the cancelled stream event")
	}
}

// TestRunStopIsDurableThroughCancelIntent pins the carry-over fix: the pub/sub
// broadcast is fire-and-forget, so a stop must survive a subscriber that never
// sees it. Replica A (which holds no run) writes the intent key; replica B —
// whose admin-cancel subscriber is deliberately never started — picks the
// intent up on its heartbeat, stops the run, and consumes the key.
func TestRunStopIsDurableThroughCancelIntent(t *testing.T) {
	rdb := newRunsRedisClient(t)
	shortenRunTimings(t, 30*time.Second, 50*time.Millisecond, time.Second)
	sessionID := uniqueRunSession()
	cleanupRunStreamKeys(t, rdb, sessionID)
	cleanupCancelIntentKey(t, rdb, sessionID)

	engineA := &Engine{rdb: rdb, runs: NewRunRegistry(rdb), streams: NewStreamManager(rdb)}
	engineB := &Engine{rdb: rdb, runs: NewRunRegistry(rdb), streams: NewStreamManager(rdb)}
	engineB.wireRunCancelIntent()

	handleB, runCtx := engineB.runs.Start(context.Background(), RunMeta{SessionID: sessionID, OrgID: "org-1"})
	defer handleB.Finish()

	// No StartAdminCancelSubscriber call anywhere in this test.
	cancelled, err := engineA.StopSessionRun(context.Background(), sessionID, "tester")
	require.NoError(t, err)
	require.Zero(t, cancelled, "A holds no run to cancel locally")

	require.Eventually(t, func() bool {
		select {
		case <-runCtx.Done():
			return true
		default:
			return false
		}
	}, 5*time.Second, 20*time.Millisecond,
		"the owning replica's heartbeat must apply the persisted stop")

	require.Eventually(t, func() bool {
		exists, err := rdb.Exists(context.Background(), runCancelIntentPrefix+sessionID).Result()
		return err == nil && exists == 0
	}, 5*time.Second, 20*time.Millisecond,
		"a delivered stop must consume the intent key")
}

// TestRunRegistryStartClearsStaleCancelIntent pins the other half: an intent
// left behind by a previous turn (the pod that owned it died mid-stop) must not
// cancel the next turn of the same session.
func TestRunRegistryStartClearsStaleCancelIntent(t *testing.T) {
	rdb := newRunsRedisClient(t)
	shortenRunTimings(t, 30*time.Second, 20*time.Millisecond, time.Second)
	sessionID := uniqueRunSession()
	ctx := context.Background()
	cleanupCancelIntentKey(t, rdb, sessionID)

	require.NoError(t, rdb.Set(ctx, runCancelIntentPrefix+sessionID, `{"session_id":"`+sessionID+`"}`, runCancelIntentTTL).Err())

	engine := &Engine{rdb: rdb, runs: NewRunRegistry(rdb), streams: NewStreamManager(rdb)}
	engine.wireRunCancelIntent()

	handle, runCtx := engine.runs.Start(ctx, RunMeta{SessionID: sessionID, OrgID: "org-1"})
	defer handle.Finish()

	exists, err := rdb.Exists(ctx, runCancelIntentPrefix+sessionID).Result()
	require.NoError(t, err)
	require.Zero(t, exists, "Start must drop a stop aimed at a previous turn")

	require.Never(t, func() bool {
		return runCtx.Err() != nil
	}, 300*time.Millisecond, 20*time.Millisecond,
		"a stale intent must never cancel the next turn")
}
