package agent_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/agent"
)

// TestProcessMessageRegistersRunAndMaxTurns pins the turn registration added to
// ProcessMessage: the run is visible in the registry for the whole turn, tracks
// the loop's turn counter, reports the agent's max_turns (the same value the
// loop is bounded by), and is removed when the turn returns.
func TestProcessMessageRegistersRunAndMaxTurns(t *testing.T) {
	llmHit := make(chan struct{}, 1)
	release := make(chan struct{})
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case llmHit <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer llm.Close()
	defer close(release)

	env := setupUsageTestEnv(t, llm.URL, "{}", 64000)

	done := make(chan error, 1)
	go func() {
		_, _, _, _, _, err := env.engine.ProcessMessage(context.Background(), env.sessionID, "hello", nil, nil, env.masterKey, nil,
			func(string) {},
			func(string) {},
			func(string, string, string, string, int) {},
			func(string, string, string, string, string, int, int) {},
			func(agent.EngineEvent) {},
		)
		done <- err
	}()

	select {
	case <-llmHit:
	case <-time.After(20 * time.Second):
		t.Fatal("ProcessMessage never reached the model")
	}

	runs, err := env.engine.ListRuns(context.Background())
	require.NoError(t, err)
	require.Len(t, runs, 1, "a running turn must be registered")
	require.Equal(t, env.sessionID, runs[0].SessionID)
	require.Equal(t, 1, runs[0].Turn)
	require.Equal(t, 10, runs[0].MaxTurns, "the registry must carry the same bound the loop uses")

	require.Equal(t, 1, env.engine.CancelSessionRuns(env.sessionID, "stopped_by_user"))
	select {
	case err := <-done:
		require.ErrorIs(t, err, context.Canceled)
	case <-time.After(20 * time.Second):
		t.Fatal("ProcessMessage did not return after the run was cancelled")
	}

	runs, err = env.engine.ListRuns(context.Background())
	require.NoError(t, err)
	require.Empty(t, runs, "a returned turn must be removed from the registry")
}
