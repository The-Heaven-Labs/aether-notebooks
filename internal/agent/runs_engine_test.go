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
