package agent

import (
	"context"
	"os"
	"testing"
	"time"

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

// runsRedisURL returns the Redis URL for run registry tests, skipping when the
// environment does not configure one (unit-only runs, no Redis available).
func runsRedisURL(t *testing.T) string {
	t.Helper()
	url := os.Getenv("AETHER_REDIS_URL")
	if url == "" {
		t.Skip("AETHER_REDIS_URL not set")
	}
	return url
}

func TestRunRegistryRedisVisibilityAndExpiry(t *testing.T) {
	url := runsRedisURL(t)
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
	<-writer
}
