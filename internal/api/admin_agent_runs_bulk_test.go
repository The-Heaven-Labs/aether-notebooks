package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/agent"
	"github.com/the-heaven-labs/aether/internal/api"
)

// startExtraRun registers one more live run for the fixture's org, so a bulk
// stop has two sessions to act on.
func startExtraRun(t *testing.T, f *runsFixture) string {
	t.Helper()
	sessionID := createAgentSession(t, f.srv, f.token, f.agentID, "")
	registry := agent.NewRunRegistry(setupTestCache(t).Client())
	handle, _ := registry.Start(context.Background(), agent.RunMeta{
		SessionID: sessionID, OrgID: f.orgID, AgentID: f.agentID, UserID: f.userID, MaxTurns: 90,
	})
	t.Cleanup(handle.Finish)
	return sessionID
}

func doBulkStop(t *testing.T, srv *api.Server, token string, ids []string) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	payload, err := json.Marshal(map[string]any{"session_ids": ids})
	require.NoError(t, err)
	req := httptest.NewRequest("POST", "/api/v1/admin/agent-runs/stop", bytes.NewReader(payload))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	body := map[string]any{}
	if rec.Body.Len() > 0 {
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
	}
	return rec, body
}

func bulkResults(t *testing.T, body map[string]any) []map[string]any {
	t.Helper()
	raw, ok := body["results"].([]any)
	require.True(t, ok, "results must be an array")
	out := make([]map[string]any, 0, len(raw))
	for _, item := range raw {
		out = append(out, item.(map[string]any))
	}
	return out
}

func TestAdminAgentRunsBulkStopStopsEverySession(t *testing.T) {
	f := setupRunsFixture(t)
	second := startExtraRun(t, f)

	rec, body := doBulkStop(t, f.srv, f.token, []string{f.sessionID, second})
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	require.Equal(t, float64(2), body["stopped"])

	results := bulkResults(t, body)
	require.Len(t, results, 2)
	for _, result := range results {
		require.Equal(t, "cancelling", result["state"], "each listed session must be cancelled")
		require.NotContains(t, result, "error")
	}

	// Every session gets its own audit row: a batch must not collapse the
	// forensic trail into a single summary the way a client-side loop would not.
	var audits int
	require.NoError(t, f.srv.DB().Pool.QueryRow(context.Background(),
		`SELECT count(*) FROM audit_logs WHERE action = 'agent_run.admin_stop' AND resource_id = ANY($1)`,
		[]string{f.sessionID, second}).Scan(&audits))
	require.Equal(t, 2, audits)
}

func TestAdminAgentRunsBulkStopReportsPerSessionFailures(t *testing.T) {
	f := setupRunsFixture(t)

	// A live session that belongs to another org: its existence must stay
	// hidden, but the batch must still stop the sessions it may reach.
	otherToken := registerAndGetToken(t, f.srv,
		fmt.Sprintf("runs-bulk-other-%d@example.com", time.Now().UnixNano()), "Bulk Other Org")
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

	rec, body := doBulkStop(t, f.srv, f.token, []string{f.sessionID, otherSession, "not-a-uuid"})
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	require.Equal(t, float64(1), body["stopped"], "one batch may succeed while others fail")

	bySession := map[string]map[string]any{}
	for _, result := range bulkResults(t, body) {
		bySession[result["session_id"].(string)] = result
	}
	require.Len(t, bySession, 3)
	require.Equal(t, "cancelling", bySession[f.sessionID]["state"])
	require.Equal(t, "session not found", bySession[otherSession]["error"])
	require.Equal(t, "session not found", bySession["not-a-uuid"]["error"])
}

func TestAdminAgentRunsBulkStopDedupesSessionIDs(t *testing.T) {
	f := setupRunsFixture(t)

	rec, body := doBulkStop(t, f.srv, f.token, []string{f.sessionID, f.sessionID})
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	require.Len(t, bulkResults(t, body), 1, "a repeated id must not be stopped twice")

	var audits int
	require.NoError(t, f.srv.DB().Pool.QueryRow(context.Background(),
		`SELECT count(*) FROM audit_logs WHERE action = 'agent_run.admin_stop' AND resource_id = $1`,
		f.sessionID).Scan(&audits))
	require.Equal(t, 1, audits)
}

func TestAdminAgentRunsBulkStopValidatesInput(t *testing.T) {
	f := setupRunsFixture(t)

	rec, _ := doBulkStop(t, f.srv, f.token, []string{})
	require.Equal(t, http.StatusBadRequest, rec.Code, "an empty batch is a client error")

	tooMany := make([]string, 101)
	for i := range tooMany {
		tooMany[i] = uuidForBulkTest(i)
	}
	rec, _ = doBulkStop(t, f.srv, f.token, tooMany)
	require.Equal(t, http.StatusBadRequest, rec.Code, "the batch cap must be enforced")

	req := httptest.NewRequest("POST", "/api/v1/admin/agent-runs/stop", bytes.NewReader([]byte("{")))
	req.Header.Set("Authorization", "Bearer "+f.token)
	rec = httptest.NewRecorder()
	f.srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusBadRequest, rec.Code)
}

func TestAdminAgentRunsBulkStopRejectsNonAdmins(t *testing.T) {
	f := setupRunsFixture(t)

	viewerID := insertUser(t, f.srv, fmt.Sprintf("runs-bulk-viewer-%d@example.com", time.Now().UnixNano()), "Viewer")
	addOrgMember(t, f.srv, f.orgID, viewerID, "non-admin")
	viewerToken := issueToken(t, viewerID, f.orgID, "non-admin")

	rec, _ := doBulkStop(t, f.srv, viewerToken, []string{f.sessionID})
	require.Equal(t, http.StatusForbidden, rec.Code)
}

// uuidForBulkTest builds a syntactically valid id for the cap test; the ids
// never need to exist because validation rejects the batch first.
func uuidForBulkTest(i int) string {
	return fmt.Sprintf("00000000-0000-4000-8000-%012d", i)
}
