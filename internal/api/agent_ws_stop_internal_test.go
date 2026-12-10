package api

// White-box WebSocket tests for stopping a running agent turn. They live in
// package api because they drive s.agentEngine directly (the admin stop entry
// point) and reuse the internal session-permission seeders; the external
// api_test helpers cannot reach the engine.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/agent"
	"github.com/the-heaven-labs/aether/internal/crypto"
)

// seedStoppableSession inserts an org, owner, notebook, model config pointed at
// llmURL, an agent with max_turns 10 and a session owned by the caller. It
// returns the session ID and a token for the owner.
func seedStoppableSession(t *testing.T, s *Server, llmURL string) (sessionID, token string) {
	t.Helper()
	ctx := context.Background()

	orgID := insertSessionPermOrg(t, s, "ws-stop")
	ownerID := insertSessionPermUser(t, s, "owner")
	addSessionPermMember(t, s, orgID, ownerID, "editor")

	notebookID := uuid.New()
	_, err := s.db.Pool.Exec(ctx,
		`INSERT INTO notebooks (id, org_id, title, created_by) VALUES ($1, $2, $3, $4)`,
		notebookID.String(), orgID.String(), "Stop Notebook", ownerID.String())
	require.NoError(t, err)

	encKey, err := crypto.Encrypt([]byte("sk-test"), s.masterKey)
	require.NoError(t, err)
	modelConfigID := uuid.New()
	_, err = s.db.Pool.Exec(ctx, `
		INSERT INTO model_configs (id, org_id, name, provider, base_url, model, api_key_encrypted, default_params, context_window, created_by, created_at, updated_at)
		VALUES ($1, $2, 'Stop Model', 'openai', $3, 'gpt-4', $4, '{}', 64000, $5, NOW(), NOW())
	`, modelConfigID.String(), orgID.String(), llmURL, encKey, ownerID.String())
	require.NoError(t, err)

	agentID := uuid.New()
	_, err = s.db.Pool.Exec(ctx,
		`INSERT INTO agents (id, org_id, name, description, system_prompt, model_config_id, max_turns, created_by) VALUES ($1, $2, 'Stop Agent', '', '', $3, 10, $4)`,
		agentID.String(), orgID.String(), modelConfigID.String(), ownerID.String())
	require.NoError(t, err)

	sessionID = uuid.New().String()
	_, err = s.db.Pool.Exec(ctx,
		`INSERT INTO agent_sessions (id, agent_id, notebook_id, user_id) VALUES ($1, $2, $3, $4)`,
		sessionID, agentID.String(), notebookID.String(), ownerID.String())
	require.NoError(t, err)

	token, err = s.jwt.Issue(ownerID.String(), orgID.String(), "editor")
	require.NoError(t, err)
	return sessionID, token
}

// blockingLLM accepts the chat call and parks until the turn is cancelled, so a
// stop always lands mid-turn.
func blockingLLM(t *testing.T) (url string, hit <-chan struct{}, closeServer func()) {
	t.Helper()
	hits := make(chan struct{}, 1)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case hits <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	return srv.URL, hits, func() {
		// Release a parked handler before Close, which itself waits for
		// outstanding requests to finish.
		close(release)
		srv.Close()
	}
}

func dialAgentWSForTest(t *testing.T, ts *httptest.Server, sessionID, token string) *websocket.Conn {
	t.Helper()
	url := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws/agents/" + sessionID + "?token=" + token
	conn, _, err := websocket.DefaultDialer.Dial(url, nil)
	require.NoError(t, err)
	t.Cleanup(func() { conn.Close() })
	return conn
}

// readWSFrameOfType reads frames until one of wantType arrives.
func readWSFrameOfType(t *testing.T, conn *websocket.Conn, wantType string, timeout time.Duration) map[string]any {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		require.True(t, time.Now().Before(deadline), "timed out waiting for a %q frame", wantType)
		require.NoError(t, conn.SetReadDeadline(deadline))
		_, data, err := conn.ReadMessage()
		require.NoError(t, err)
		var m map[string]any
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		if m["type"] == wantType {
			return m
		}
	}
}

// sessionHasRun reports whether the registry holds a live run for sessionID.
// Assertions use it instead of the listing's length because the shared Redis
// run keyspace also carries runs other packages' tests started.
func sessionHasRun(engine *agent.Engine, sessionID string) bool {
	for _, entry := range engine.ListRuns(context.Background()) {
		if entry.SessionID == sessionID {
			return true
		}
	}
	return false
}

// requireNoFrameOfTypesAfterTurn drains frames until the read deadline and fails
// if any of the forbidden types shows up.
func requireNoFrameOfTypes(t *testing.T, conn *websocket.Conn, window time.Duration, forbidden ...string) {
	t.Helper()
	require.NoError(t, conn.SetReadDeadline(time.Now().Add(window)))
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return // nothing else arrived inside the window
		}
		var m map[string]any
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		for _, bad := range forbidden {
			if m["type"] == bad {
				t.Fatalf("unexpected %q frame after a stopped turn: %v", bad, m)
			}
		}
	}
}

// TestAgentWSAdminStopIsNotAnError pins the fix for a stopped run being reported
// as a failure: an admin stop cancels the run's child context, leaving the
// per-message context alive, so the handler must classify the returned
// context.Canceled as a stop instead of publishing an error frame.
func TestAgentWSAdminStopIsNotAnError(t *testing.T) {
	llmURL, llmHit, closeLLM := blockingLLM(t)
	defer closeLLM()

	s := newSessionPermissionTestServer(t)
	ts := httptest.NewServer(s)
	// Cleanup ordering matters: httptest.Server.Close waits for outstanding
	// requests, and a hijacked WebSocket never completes, so the connection must
	// be closed first (dialAgentWSForTest registers its cleanup after this one,
	// and cleanups run last-registered-first).
	t.Cleanup(ts.Close)

	sessionID, token := seedStoppableSession(t, s, llmURL)
	conn := dialAgentWSForTest(t, ts, sessionID, token)

	require.NoError(t, conn.WriteJSON(map[string]string{"type": "message", "content": "hi"}))
	select {
	case <-llmHit:
	case <-time.After(20 * time.Second):
		t.Fatal("the turn never reached the model")
	}

	// StopSessionRun now reports (cancelled, error): the durable intent write is
	// part of the stop, so a failure surfaces instead of being swallowed.
	cancelledRuns, stopErr := s.agentEngine.StopSessionRun(context.Background(), sessionID, "tester")
	require.NoError(t, stopErr)
	require.Equal(t, 1, cancelledRuns, "the stop must transition the registered run")

	cancelled := readWSFrameOfType(t, conn, "cancelled", 10*time.Second)
	require.Equal(t, "stopped_by_admin", cancelled["reason"])

	// The handler returns as soon as the turn unwinds; once the registry is
	// empty, any error frame would already be on its way to the socket.
	require.Eventually(t, func() bool {
		// Scoped to this session: other packages share the Redis run keyspace,
		// so an empty global listing is not what "unregistered" means.
		return !sessionHasRun(s.agentEngine, sessionID)
	}, 15*time.Second, 20*time.Millisecond, "the stopped turn must unregister")

	// 500ms is enough: the handler unregisters the run before it returns, and
	// the window is only there to catch a frame already on its way.
	requireNoFrameOfTypes(t, conn, 500*time.Millisecond, "error", "done")
}

// TestAgentWSCancelFrameSharesStopLifecycle pins the symmetry fix: a user cancel
// goes through the run registry too, so the run is marked cancelling and the
// event carries a reason instead of only cancelling the connection context.
func TestAgentWSCancelFrameSharesStopLifecycle(t *testing.T) {
	llmURL, llmHit, closeLLM := blockingLLM(t)
	defer closeLLM()

	s := newSessionPermissionTestServer(t)
	ts := httptest.NewServer(s)
	t.Cleanup(ts.Close) // see TestAgentWSAdminStopIsNotAnError for the ordering

	sessionID, token := seedStoppableSession(t, s, llmURL)
	conn := dialAgentWSForTest(t, ts, sessionID, token)

	require.NoError(t, conn.WriteJSON(map[string]string{"type": "message", "content": "hi"}))
	select {
	case <-llmHit:
	case <-time.After(20 * time.Second):
		t.Fatal("the turn never reached the model")
	}

	// The run must be registered before the cancel frame: the handler routes the
	// stop through the registry first, so the reason-bearing event can only come
	// from that path — never from the direct-ack fallback, which carries no
	// reason. Asserting the registration up front removes the timing window the
	// event used to depend on.
	require.Eventually(t, func() bool {
		return sessionHasRun(s.agentEngine, sessionID)
	}, 10*time.Second, 20*time.Millisecond, "the turn must be registered before the cancel frame")

	require.NoError(t, conn.WriteJSON(map[string]string{"type": "cancel"}))

	cancelled := readWSFrameOfType(t, conn, "cancelled", 10*time.Second)
	require.Equal(t, "stopped_by_user", cancelled["reason"],
		"a user cancel must share the admin stop lifecycle and carry its reason")

	require.Eventually(t, func() bool {
		return !sessionHasRun(s.agentEngine, sessionID)
	}, 15*time.Second, 20*time.Millisecond, "the cancelled turn must unregister")
}
