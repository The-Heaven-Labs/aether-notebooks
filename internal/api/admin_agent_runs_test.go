package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/agent"
	"github.com/the-heaven-labs/aether/internal/api"
)

type runsFixture struct {
	srv       *api.Server
	token     string
	userID    string
	orgID     string
	agentID   string
	sessionID string
	handle    *agent.RunHandle
}

func setupRunsFixture(t *testing.T) *runsFixture {
	t.Helper()
	srv := setupTestServer(t)
	ts := time.Now().UnixNano()
	token := registerAndGetToken(t, srv, fmt.Sprintf("runs-admin-%d@example.com", ts), "Runs Org")
	userID := userIDFromToken(t, srv, token)
	orgID := orgIDFromUser(t, srv, userID)
	mcID := createModelConfig(t, srv, token)
	agentID := createAgent(t, srv, token, mcID)
	sessionID := createAgentSession(t, srv, token, agentID, "")

	_, err := srv.DB().Pool.Exec(context.Background(),
		`UPDATE agent_sessions SET title = $1 WHERE id = $2`, "Churn investigation", sessionID)
	require.NoError(t, err)
	_, err = srv.DB().Pool.Exec(context.Background(),
		`INSERT INTO agent_messages (id, session_id, role, content) VALUES ($1,$2,'user',$3)`,
		uuid.NewString(), sessionID, "SECRET_PROMPT_CONTENT")
	require.NoError(t, err)

	redisCache := setupTestCache(t)
	registry := agent.NewRunRegistry(redisCache.Client())
	handle, _ := registry.Start(context.Background(), agent.RunMeta{
		SessionID: sessionID, OrgID: orgID, AgentID: agentID, UserID: userID, MaxTurns: 90,
	})
	t.Cleanup(handle.Finish)

	return &runsFixture{
		srv: srv, token: token, userID: userID, orgID: orgID,
		agentID: agentID, sessionID: sessionID, handle: handle,
	}
}

func doRunsRequest(t *testing.T, srv *api.Server, method, path, token string) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, path, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	body := map[string]any{}
	if rec.Body.Len() > 0 {
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
	}
	return rec, body
}

func TestAdminAgentRunsListReturnsLiveRunWithoutContent(t *testing.T) {
	f := setupRunsFixture(t)

	rec, body := doRunsRequest(t, f.srv, "GET", "/api/v1/admin/agent-runs", f.token)
	require.Equal(t, http.StatusOK, rec.Code)
	runs, ok := body["runs"].([]any)
	require.True(t, ok)
	require.Len(t, runs, 1)
	row := runs[0].(map[string]any)
	require.Equal(t, f.sessionID, row["session_id"])
	require.Equal(t, "running", row["state"])
	require.Equal(t, "Churn investigation", row["session_title"])
	require.Equal(t, f.agentID, row["agent_id"])
	require.NotContains(t, row, "content")
	require.NotContains(t, row, "messages")
	require.NotContains(t, rec.Body.String(), "SECRET_PROMPT_CONTENT")
}

func TestAdminAgentRunsListIsOrgScoped(t *testing.T) {
	f := setupRunsFixture(t)

	// A second org with its own live run, seeded through the same Redis.
	otherToken := registerAndGetToken(t, f.srv, fmt.Sprintf("runs-other-%d@example.com", time.Now().UnixNano()), "Other Org")
	otherUser := userIDFromToken(t, f.srv, otherToken)
	otherOrg := orgIDFromUser(t, f.srv, otherUser)
	otherMC := createModelConfig(t, f.srv, otherToken)
	otherAgent := createAgent(t, f.srv, otherToken, otherMC)
	otherSession := createAgentSession(t, f.srv, otherToken, otherAgent, "")
	registry := agent.NewRunRegistry(setupTestCache(t).Client())
	handle, _ := registry.Start(context.Background(), agent.RunMeta{
		SessionID: otherSession, OrgID: otherOrg, AgentID: otherAgent, UserID: otherUser, MaxTurns: 90,
	})
	t.Cleanup(handle.Finish)

	_, body := doRunsRequest(t, f.srv, "GET", "/api/v1/admin/agent-runs", f.token)
	require.Len(t, body["runs"].([]any), 1, "org admin must only see their own org")

	req := httptest.NewRequest("GET", "/api/v1/admin/agent-runs", nil)
	withPlatformAdminClaims(req)
	rec := httptest.NewRecorder()
	f.srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	var platformBody struct {
		Runs []map[string]any `json:"runs"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &platformBody))
	seen := map[string]bool{}
	for _, row := range platformBody.Runs {
		seen[row["session_id"].(string)] = true
	}
	// Other packages may leave registry entries in the shared Redis while the
	// suite runs in parallel, so assert presence rather than an exact count.
	require.True(t, seen[f.sessionID], "platform admin must see the first org's run")
	require.True(t, seen[otherSession], "platform admin must see the second org's run")
}
