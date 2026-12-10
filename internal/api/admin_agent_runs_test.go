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
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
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

func TestAdminAgentRunsStopAuditsAndReportsState(t *testing.T) {
	f := setupRunsFixture(t)

	rec, body := doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", f.token)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, f.sessionID, body["session_id"])
	require.Equal(t, "cancelling", body["state"])

	var action, resourceID, auditOrgID, auditUserID string
	require.NoError(t, f.srv.DB().Pool.QueryRow(context.Background(),
		`SELECT action, resource_id, org_id, user_id FROM audit_logs WHERE resource_id = $1 ORDER BY created_at DESC LIMIT 1`,
		f.sessionID).Scan(&action, &resourceID, &auditOrgID, &auditUserID))
	require.Equal(t, "agent_run.admin_stop", action)
	require.Equal(t, f.sessionID, resourceID)
	require.Equal(t, f.orgID, auditOrgID, "the audit row must carry the session's org")
	require.Equal(t, f.userID, auditUserID, "the audit row must blame the acting admin")
}

// TestAdminAgentRunsStopLeavesSessionEndedAtUntouched pins that a stop stops
// the turn, not the session: the session stays resumable, so ended_at must not
// move.
func TestAdminAgentRunsStopLeavesSessionEndedAtUntouched(t *testing.T) {
	f := setupRunsFixture(t)
	endedAt := time.Now().UTC().Add(-time.Hour).Truncate(time.Microsecond)
	_, err := f.srv.DB().Pool.Exec(context.Background(),
		`UPDATE agent_sessions SET ended_at = $2 WHERE id = $1`, f.sessionID, endedAt)
	require.NoError(t, err)

	rec, body := doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", f.token)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "cancelling", body["state"])

	var got *time.Time
	require.NoError(t, f.srv.DB().Pool.QueryRow(context.Background(),
		`SELECT ended_at FROM agent_sessions WHERE id = $1`, f.sessionID).Scan(&got))
	require.NotNil(t, got)
	require.True(t, endedAt.Equal(*got), "a stop must not end the session (ended_at moved to %s)", got)
}

// TestAdminAgentRunsStopAllowsPlatformAdminAcrossOrgs covers the instance-wide
// side of the stop guard: a platform admin whose token is scoped to a different
// org may stop this session, and the stop is recorded against a real user. The
// actor is a created user on purpose — audit_logs.user_id references users(id),
// so a synthetic claim subject would make the audit insert fail while the
// handler still answered 200, hiding the very record this test is about.
func TestAdminAgentRunsStopAllowsPlatformAdminAcrossOrgs(t *testing.T) {
	f := setupRunsFixture(t)

	adminToken := registerAndGetToken(t, f.srv,
		fmt.Sprintf("runs-platform-%d@example.com", time.Now().UnixNano()), "Platform Admin Org")
	adminUserID := userIDFromToken(t, f.srv, adminToken)
	adminOrgID := orgIDFromUser(t, f.srv, adminUserID)
	require.NotEqual(t, f.orgID, adminOrgID, "the platform admin must be scoped to another org")
	_, err := f.srv.DB().Pool.Exec(context.Background(),
		`UPDATE users SET is_platform_admin = true WHERE id = $1`, adminUserID)
	require.NoError(t, err)

	// A platform-admin token scoped to the admin's own org, exactly like the
	// instance-wide console issues it.
	token, err := testJWT.IssuePlatformAdmin(adminUserID, adminOrgID, "admin")
	require.NoError(t, err)

	rec, body := doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", token)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	require.Equal(t, f.sessionID, body["session_id"])
	require.Equal(t, "cancelling", body["state"])

	var action, auditOrgID, auditUserID string
	require.NoError(t, f.srv.DB().Pool.QueryRow(context.Background(),
		`SELECT action, org_id, user_id FROM audit_logs WHERE resource_id = $1 ORDER BY created_at DESC LIMIT 1`,
		f.sessionID).Scan(&action, &auditOrgID, &auditUserID))
	require.Equal(t, "agent_run.admin_stop", action)
	require.Equal(t, f.orgID, auditOrgID,
		"the audit row must carry the stopped session's org, not the admin's")
	require.Equal(t, adminUserID, auditUserID, "the audit row must blame the platform admin")
}

func TestAdminAgentRunsStopWithoutActiveRun(t *testing.T) {
	f := setupRunsFixture(t)
	f.handle.Finish()

	rec, body := doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", f.token)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "not_running", body["state"])
}

func TestAdminAgentRunsStopRejectsNonAdminsAndForeignOrgs(t *testing.T) {
	f := setupRunsFixture(t)

	viewerID := insertUser(t, f.srv, fmt.Sprintf("runs-viewer-%d@example.com", time.Now().UnixNano()), "Viewer")
	addOrgMember(t, f.srv, f.orgID, viewerID, "non-admin")
	viewerToken := issueToken(t, viewerID, f.orgID, "non-admin")
	rec, _ := doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", viewerToken)
	require.Equal(t, http.StatusForbidden, rec.Code)

	otherToken := registerAndGetToken(t, f.srv, fmt.Sprintf("runs-outsider-%d@example.com", time.Now().UnixNano()), "Outsider Org")
	rec, _ = doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", otherToken)
	require.Equal(t, http.StatusNotFound, rec.Code, "foreign-org sessions must not leak existence")
}

// TestAdminAgentRunsStopPersistsDurableIntent pins the carry-over fix: the
// broadcast alone is fire-and-forget, so a stop must leave an intent key that
// the owning replica's heartbeat can recover.
func TestAdminAgentRunsStopPersistsDurableIntent(t *testing.T) {
	f := setupRunsFixture(t)
	rdb := setupTestCache(t).Client()
	key := "aether:agent:run-cancel:" + f.sessionID
	require.NoError(t, rdb.Del(context.Background(), key).Err())
	t.Cleanup(func() { _ = rdb.Del(context.Background(), key).Err() })

	rec, body := doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", f.token)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "cancelling", body["state"])

	exists, err := rdb.Exists(context.Background(), key).Result()
	require.NoError(t, err)
	require.Equal(t, int64(1), exists, "the stop must survive a lost broadcast")

	// The intent names the runs the admin saw, so the owning pod applies it to
	// exactly those turns instead of guessing from cross-pod wall clocks.
	raw, err := rdb.Get(context.Background(), key).Result()
	require.NoError(t, err)
	var payload struct {
		RunIDs []string `json:"run_ids"`
	}
	require.NoError(t, json.Unmarshal([]byte(raw), &payload))
	listed := agent.NewRunRegistry(rdb).List(context.Background())
	var listedRunID string
	for _, entry := range listed {
		if entry.SessionID == f.sessionID {
			listedRunID = entry.RunID
		}
	}
	require.NotEmpty(t, listedRunID, "the fixture's run must be visible in the listing")
	require.Contains(t, payload.RunIDs, listedRunID,
		"the stop must target the runs the admin listed, not any later turn")
}

// TestAdminAgentRunsStopAuditsAppliedLocalCancelOn503 pins the degraded path
// end to end: the durable write fails (the registry's Redis client points at a
// dead address), this pod still cancels the run it holds, and the handler must
// answer 503 while writing the audit row for the stop it applied — the exact
// combination the response/audit decision guards.
func TestAdminAgentRunsStopAuditsAppliedLocalCancelOn503(t *testing.T) {
	f := setupRunsFixture(t)

	// Nothing listens on port 1, so the intent SET fails fast and delivery is
	// reported as failed while the local cancel still applies.
	rdb := redis.NewClient(&redis.Options{
		Addr:                  "127.0.0.1:1",
		DialTimeout:           100 * time.Millisecond,
		MaxRetries:            -1,
		ContextTimeoutEnabled: true,
	})
	t.Cleanup(func() { _ = rdb.Close() })

	engine := agent.NewEngine(context.Background(), f.srv.DB().Pool, rdb)
	handle, runCtx := engine.RunRegistry().Start(context.Background(), agent.RunMeta{
		SessionID: f.sessionID, OrgID: f.orgID, AgentID: f.agentID, UserID: f.userID, MaxTurns: 90,
	})
	t.Cleanup(handle.Finish)
	f.srv.SetAgentEngineForTest(engine)

	rec, _ := doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", f.token)
	require.Equal(t, http.StatusServiceUnavailable, rec.Code)
	require.ErrorIs(t, runCtx.Err(), context.Canceled, "the run this pod holds must still stop")

	var action, auditOrgID, auditUserID, metadata string
	require.NoError(t, f.srv.DB().Pool.QueryRow(context.Background(),
		`SELECT action, org_id, user_id, metadata::text FROM audit_logs WHERE resource_id = $1 ORDER BY created_at DESC LIMIT 1`,
		f.sessionID).Scan(&action, &auditOrgID, &auditUserID, &metadata))
	require.Equal(t, "agent_run.admin_stop", action)
	require.Equal(t, f.orgID, auditOrgID, "the audit row must carry the session's org")
	require.Equal(t, f.userID, auditUserID, "the audit row must blame the acting admin")
	require.Contains(t, metadata, `"delivered": false`)
	require.Contains(t, metadata, `"runs_cancelled_local": 1`)
}

// TestAdminCancelSubscriberJoinsOnServerClose pins the server lifecycle: the
// admin-stop loop StartBackgroundJobs starts must be joined by Server.Close,
// not merely asked to stop, so a closed server cannot leave a Redis
// subscription (and its goroutine) behind. The engine's done channel is the
// joinable seam, so this asserts the join instead of scanning stacks.
func TestAdminCancelSubscriberJoinsOnServerClose(t *testing.T) {
	f := setupRunsFixture(t)

	local := agent.NewEngine(context.Background(), f.srv.DB().Pool, f.srv.Cache.Client())
	f.srv.SetAgentEngineForTest(local)

	jobsCtx, stopJobs := context.WithCancel(context.Background())
	t.Cleanup(stopJobs)
	f.srv.StartBackgroundJobs(jobsCtx)

	done := local.AdminCancelSubscriberDone()
	require.NotNil(t, done, "StartBackgroundJobs must start the admin-stop subscriber")

	f.srv.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Server.Close must wait for the admin-stop subscriber loop to exit")
	}
}

func TestAdminAgentRunsListRejectsUnauthenticated(t *testing.T) {
	f := setupRunsFixture(t)

	req := httptest.NewRequest("GET", "/api/v1/admin/agent-runs", nil)
	rec := httptest.NewRecorder()
	f.srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusUnauthorized, rec.Code)
}

func TestAdminAgentRunsListRejectsNonAdmins(t *testing.T) {
	f := setupRunsFixture(t)

	viewerID := insertUser(t, f.srv, fmt.Sprintf("runs-list-viewer-%d@example.com", time.Now().UnixNano()), "Viewer")
	addOrgMember(t, f.srv, f.orgID, viewerID, "non-admin")
	viewerToken := issueToken(t, viewerID, f.orgID, "non-admin")

	rec, _ := doRunsRequest(t, f.srv, "GET", "/api/v1/admin/agent-runs", viewerToken)
	require.Equal(t, http.StatusForbidden, rec.Code)
}

// TestAdminAgentRunsListRejectsOrgAdminWithoutOrgClaim covers the fall-through
// that used to turn an empty org claim into an instance-wide listing.
func TestAdminAgentRunsListRejectsOrgAdminWithoutOrgClaim(t *testing.T) {
	f := setupRunsFixture(t)

	rec, _ := doRunsRequest(t, f.srv, "GET", "/api/v1/admin/agent-runs", issueToken(t, f.userID, "", "admin"))
	require.Equal(t, http.StatusForbidden, rec.Code,
		"an admin without an org claim must never see the instance-wide view")
}

func TestAdminAgentRunsListValidatesFilters(t *testing.T) {
	f := setupRunsFixture(t)

	for _, path := range []string{
		"/api/v1/admin/agent-runs?org_id=not-a-uuid",
		"/api/v1/admin/agent-runs?agent_id=not-a-uuid",
		"/api/v1/admin/agent-runs?state=exploded",
	} {
		req := httptest.NewRequest("GET", path, nil)
		withPlatformAdminClaims(req)
		rec := httptest.NewRecorder()
		f.srv.ServeHTTP(rec, req)
		require.Equal(t, http.StatusBadRequest, rec.Code, "malformed filter in %q must be rejected", path)
	}
}

func TestAdminAgentRunsListAppliesStateAndAgentFilters(t *testing.T) {
	f := setupRunsFixture(t)
	foreign := uuid.NewString()

	platformRuns := func(path string) map[string]bool {
		t.Helper()
		req := httptest.NewRequest("GET", path, nil)
		withPlatformAdminClaims(req)
		rec := httptest.NewRecorder()
		f.srv.ServeHTTP(rec, req)
		require.Equal(t, http.StatusOK, rec.Code, path)
		var body struct {
			Runs []map[string]any `json:"runs"`
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
		seen := map[string]bool{}
		for _, row := range body.Runs {
			seen[row["session_id"].(string)] = true
		}
		return seen
	}

	require.True(t, platformRuns("/api/v1/admin/agent-runs?state=running")[f.sessionID],
		"the fixture's run is running")
	require.False(t, platformRuns("/api/v1/admin/agent-runs?state=cancelling")[f.sessionID],
		"a cancelling filter must not match a running run")
	require.True(t, platformRuns("/api/v1/admin/agent-runs?agent_id=" + f.agentID)[f.sessionID])
	require.False(t, platformRuns("/api/v1/admin/agent-runs?agent_id=" + foreign)[f.sessionID])
	require.True(t, platformRuns("/api/v1/admin/agent-runs?org_id=" + f.orgID)[f.sessionID],
		"a platform admin may narrow to one org")
	require.False(t, platformRuns("/api/v1/admin/agent-runs?org_id=" + foreign)[f.sessionID])
	require.True(t, platformRuns("/api/v1/admin/agent-runs")[f.sessionID],
		"a platform admin without ?org_id sees every org")
}

// TestAdminAgentRunsListReportsEnrichmentValues asserts the enriched values
// themselves (counts, token totals, activity timestamp), not just key presence.
func TestAdminAgentRunsListReportsEnrichmentValues(t *testing.T) {
	f := setupRunsFixture(t)
	_, err := f.srv.DB().Pool.Exec(context.Background(), `
		UPDATE agent_sessions SET total_input = 321, total_output = 45, total_model_calls = 2
		WHERE id = $1`, f.sessionID)
	require.NoError(t, err)

	rec, body := doRunsRequest(t, f.srv, "GET", "/api/v1/admin/agent-runs", f.token)
	require.Equal(t, http.StatusOK, rec.Code)

	var row map[string]any
	for _, raw := range body["runs"].([]any) {
		candidate := raw.(map[string]any)
		if candidate["session_id"] == f.sessionID {
			row = candidate
			break
		}
	}
	require.NotNil(t, row, "the fixture's live run must be listed")

	require.Equal(t, "Churn investigation", row["session_title"])
	require.Equal(t, float64(1), row["message_count"], "the seeded message must be counted")
	tokens, ok := row["tokens"].(map[string]any)
	require.True(t, ok, "tokens must be an object, got %T", row["tokens"])
	require.Equal(t, float64(321), tokens["input"])
	require.Equal(t, float64(45), tokens["output"])
	require.Equal(t, float64(2), row["model_calls"])

	lastActivity, ok := row["last_activity_at"].(string)
	require.True(t, ok, "last_activity_at must be a timestamp string, got %T", row["last_activity_at"])
	parsed, err := time.Parse(time.RFC3339Nano, lastActivity)
	require.NoError(t, err)
	require.WithinDuration(t, time.Now(), parsed, 10*time.Minute)
}

// TestAdminStopReachesSubscribedEngine pins the replica lifecycle wiring: the
// admin-stop subscriber is started by StartBackgroundJobs and stopped by
// Server.Close, so a stop written by another pod (or by this process on its
// behalf) actually reaches the pod holding the run.
//
// The handler call alone is a smoke test — the fixture's run lives in Redis
// only, so nothing local would prove a subscription exists. The second half
// registers a run on this very engine and stops it from a second engine on the
// same Redis. Only the pub/sub broadcast can cancel it before the run's 20s
// heartbeat, so prompt cancellation is what proves the wiring is live.
func TestAdminStopReachesSubscribedEngine(t *testing.T) {
	f := setupRunsFixture(t)
	rdb := f.srv.Cache.Client()

	// Swap the engine before the jobs start so Server.Close stops the very
	// subscriber StartBackgroundJobs starts (and the local run below lives in
	// the engine the server actually serves).
	local := agent.NewEngine(context.Background(), f.srv.DB().Pool, rdb)
	f.srv.SetAgentEngineForTest(local)

	jobsCtx, stopJobs := context.WithCancel(context.Background())
	t.Cleanup(stopJobs)
	f.srv.StartBackgroundJobs(jobsCtx)
	defer f.srv.Close()
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = rdb.Del(cleanupCtx, "aether:agent:run-cancel:"+f.sessionID).Err()
	})

	rec, body := doRunsRequest(t, f.srv, "POST", "/api/v1/admin/agent-runs/"+f.sessionID+"/stop", f.token)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "cancelling", body["state"])

	// A turn of the same session on *this* pod. Starting it clears the intent
	// key the smoke stop left behind, so only the broadcast below can reach it
	// inside this test's window.
	handle, runCtx := local.RunRegistry().Start(context.Background(), agent.RunMeta{
		SessionID: f.sessionID, OrgID: f.orgID, AgentID: f.agentID, UserID: f.userID, MaxTurns: 90,
	})
	defer handle.Finish()

	// Another replica holds no run: it persists the stop and broadcasts it, and
	// this pod can only learn about it through its subscriber. Retried because
	// pub/sub has no replay and the subscription may not be attached on the
	// first publish; duplicate deliveries are no-ops.
	other := agent.NewEngine(context.Background(), f.srv.DB().Pool, rdb)
	// EventuallyWithT, not require inside the condition: a failed assertion
	// there must fail the test with its message instead of aborting the helper
	// goroutine the condition runs on.
	require.EventuallyWithT(t, func(c *assert.CollectT) {
		cancelled, err := other.StopSessionRun(context.Background(), f.sessionID, f.userID)
		require.NoError(c, err)
		require.Zero(c, cancelled, "the other replica holds no run to cancel locally")
		require.Error(c, runCtx.Err(),
			"the subscribed replica must cancel its local run from the broadcast, well before the 20s heartbeat")
	}, 5*time.Second, 50*time.Millisecond)
}
