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
