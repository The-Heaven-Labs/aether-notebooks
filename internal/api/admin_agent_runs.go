package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"sort"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/the-heaven-labs/aether/internal/agent"
	"github.com/the-heaven-labs/aether/internal/audit"
)

const agentRunListLimit = 500

type agentRunEnrichment struct {
	SessionTitle   *string
	NotebookID     *string
	NotebookTitle  *string
	AgentName      string
	ModelName      string
	UserEmail      string
	OrgID          string
	OrgName        string
	TokensIn       int64
	TokensOut      int64
	TokensReason   int64
	TokensCache    int64
	TokensSubIn    int64
	TokensSubOut   int64
	ModelCalls     int
	MessageCount   int
	LastActivityAt *time.Time
}

// @Summary List live agent runs
// @Description Org admins see their own org's live turns; platform admins see the whole instance and may narrow it with org_id. Returns identifiers, counts and token totals; never message content.
// @Tags admin
// @Produce json
// @Param org_id query string false "Filter to one org (platform admins only)"
// @Param state query string false "Filter by run state (running, waiting_confirmation, waiting_answer, cancelling)"
// @Param agent_id query string false "Filter by agent ID"
// @Success 200 {object} map[string]any
// @Failure 400 {object} map[string]string
// @Failure 403 {object} map[string]string
// @Failure 500 {object} map[string]string
// @Security BearerAuth
// @Router /admin/agent-runs [get]
func (s *Server) handleAdminListAgentRuns(w http.ResponseWriter, r *http.Request) {
	// The auth middleware and RequireOrgOrPlatformAdmin already guarantee claims.
	claims := ClaimsFromContext(r.Context())
	if s.agentEngine == nil {
		writeError(w, http.StatusInternalServerError, "agent engine not configured")
		return
	}

	orgFilter, agentFilter, stateFilter, ok := parseAgentRunFilters(w, r)
	if !ok {
		return
	}

	// Org admins are hard-scoped to their token's org; an org admin without an
	// org claim cannot be scoped at all, and an instance-wide view is
	// platform-admin only.
	scopeOrg := claims.OrgID
	if claims.IsPlatformAdmin {
		// Platform admins may narrow the instance-wide view with ?org_id=.
		scopeOrg = orgFilter
	} else if claims.OrgID == "" {
		writeError(w, http.StatusForbidden, "org context required")
		return
	}

	// ListRuns degrades to this pod's runs on a Redis failure instead of
	// failing, so there is no error branch here on purpose: blanking a listing
	// that already has correct local snapshots would be the worse answer.
	entries := s.agentEngine.ListRuns(r.Context())

	filtered := make([]agent.RunEntry, 0, len(entries))
	for _, entry := range entries {
		if scopeOrg != "" && entry.OrgID != scopeOrg {
			continue
		}
		if stateFilter != "" && string(entry.State) != stateFilter {
			continue
		}
		if agentFilter != "" && entry.AgentID != agentFilter {
			continue
		}
		filtered = append(filtered, entry)
	}
	// Newest first, with the run ID as a tie-break: the same order RunRegistry.List
	// returns, so truncating at agentRunListLimit is deterministic.
	sort.Slice(filtered, func(i, j int) bool {
		if !filtered[i].StartedAt.Equal(filtered[j].StartedAt) {
			return filtered[i].StartedAt.After(filtered[j].StartedAt)
		}
		return filtered[i].RunID < filtered[j].RunID
	})
	if len(filtered) > agentRunListLimit {
		filtered = filtered[:agentRunListLimit]
	}

	sessionIDs := make([]string, 0, len(filtered))
	for _, entry := range filtered {
		sessionIDs = append(sessionIDs, entry.SessionID)
	}
	enrichment, err := s.loadAgentRunEnrichment(r.Context(), sessionIDs, scopeOrg)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load runs")
		return
	}

	now := time.Now().UTC()
	runs := make([]map[string]any, 0, len(filtered))
	for _, entry := range filtered {
		extra, ok := enrichment[entry.SessionID]
		if !ok {
			continue // session row purged while the run lingered
		}
		runs = append(runs, map[string]any{
			"run_id":         entry.RunID,
			"session_id":     entry.SessionID,
			"state":          entry.State,
			"state_since":    entry.StateSince,
			"started_at":     entry.StartedAt,
			"elapsed_ms":     now.Sub(entry.StartedAt).Milliseconds(),
			"current_turn":   entry.Turn,
			"max_turns":      entry.MaxTurns,
			"session_title":  extra.SessionTitle,
			"notebook_id":    extra.NotebookID,
			"notebook_title": extra.NotebookTitle,
			"agent_id":       entry.AgentID,
			"agent_name":     extra.AgentName,
			"model_name":     extra.ModelName,
			"user_id":        entry.UserID,
			"user_email":     extra.UserEmail,
			"org_id":         extra.OrgID,
			"org_name":       extra.OrgName,
			"tokens": map[string]int64{
				"input":           extra.TokensIn,
				"output":          extra.TokensOut,
				"reasoning":       extra.TokensReason,
				"cache_read":      extra.TokensCache,
				"subagent_input":  extra.TokensSubIn,
				"subagent_output": extra.TokensSubOut,
			},
			"model_calls":      extra.ModelCalls,
			"message_count":    extra.MessageCount,
			"last_activity_at": extra.LastActivityAt,
		})
	}

	writeJSON(w, http.StatusOK, map[string]any{"generated_at": now, "runs": runs})
}

// parseAgentRunFilters validates the listing's query params before they reach
// SQL: a malformed uuid used to reach Postgres and surface as a 500, and an
// unknown state silently matched nothing. Ids are normalised to canonical uuid
// form so they compare against the canonical ids the registry stores.
func parseAgentRunFilters(w http.ResponseWriter, r *http.Request) (orgID, agentID, state string, ok bool) {
	query := r.URL.Query()
	if raw := query.Get("org_id"); raw != "" {
		parsed, err := uuid.Parse(raw)
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid org_id")
			return "", "", "", false
		}
		orgID = parsed.String()
	}
	if raw := query.Get("agent_id"); raw != "" {
		parsed, err := uuid.Parse(raw)
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid agent_id")
			return "", "", "", false
		}
		agentID = parsed.String()
	}
	state = query.Get("state")
	if state != "" && !isKnownRunState(state) {
		writeError(w, http.StatusBadRequest, "invalid state")
		return "", "", "", false
	}
	return orgID, agentID, state, true
}

// isKnownRunState reports whether raw names a live run state, so an unknown
// value is rejected instead of quietly matching nothing.
func isKnownRunState(raw string) bool {
	switch agent.RunState(raw) {
	case agent.RunStateRunning, agent.RunStateWaitingConfirmation,
		agent.RunStateWaitingAnswer, agent.RunStateCancelling:
		return true
	}
	return false
}

func (s *Server) loadAgentRunEnrichment(ctx context.Context, sessionIDs []string, scopeOrg string) (map[string]agentRunEnrichment, error) {
	out := make(map[string]agentRunEnrichment, len(sessionIDs))
	if len(sessionIDs) == 0 {
		return out, nil
	}
	rows, err := s.db.Pool.Query(ctx, `
		SELECT s.id, s.title, s.notebook_id, n.title, a.name, COALESCE(mc.name, ''),
			u.email, a.org_id, o.name,
			COALESCE(s.total_input, 0), COALESCE(s.total_output, 0),
			COALESCE(s.total_reasoning, 0), COALESCE(s.total_cache_read, 0),
			COALESCE(s.total_subagent_input, 0), COALESCE(s.total_subagent_output, 0),
			COALESCE(s.total_model_calls, 0),
			(SELECT COUNT(*) FROM agent_messages m WHERE m.session_id = s.id),
			(SELECT MAX(m.created_at) FROM agent_messages m WHERE m.session_id = s.id)
		FROM agent_sessions s
		JOIN agents a ON a.id = s.agent_id
		JOIN orgs o ON o.id = a.org_id
		JOIN users u ON u.id = s.user_id
		LEFT JOIN notebooks n ON n.id = s.notebook_id
		LEFT JOIN model_configs mc ON mc.id = a.model_config_id
		WHERE s.id = ANY($1::uuid[])
			AND ($2 = '' OR a.org_id = NULLIF($2, '')::uuid)
	`, sessionIDs, scopeOrg)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var (
			sessionID string
			extra     agentRunEnrichment
		)
		if err := rows.Scan(&sessionID, &extra.SessionTitle, &extra.NotebookID, &extra.NotebookTitle,
			&extra.AgentName, &extra.ModelName, &extra.UserEmail, &extra.OrgID, &extra.OrgName,
			&extra.TokensIn, &extra.TokensOut, &extra.TokensReason, &extra.TokensCache,
			&extra.TokensSubIn, &extra.TokensSubOut, &extra.ModelCalls,
			&extra.MessageCount, &extra.LastActivityAt); err != nil {
			return nil, err
		}
		out[sessionID] = extra
	}
	return out, rows.Err()
}

// @Summary Stop a live agent run
// @Description Admin-only. Stops the live runs of the session the admin listing saw; a turn that started afterwards keeps running, and the session remains resumable.
// @Tags admin
// @Produce json
// @Param session_id path string true "Session ID"
// @Success 200 {object} map[string]any
// @Failure 403 {object} map[string]string
// @Failure 404 {object} map[string]string
// @Failure 500 {object} map[string]string
// @Failure 503 {object} map[string]string
// @Security BearerAuth
// @Router /admin/agent-runs/{session_id}/stop [post]
func (s *Server) handleAdminStopAgentRun(w http.ResponseWriter, r *http.Request) {
	// The auth middleware and RequireOrgOrPlatformAdmin already guarantee claims.
	claims := ClaimsFromContext(r.Context())
	if s.agentEngine == nil {
		writeError(w, http.StatusInternalServerError, "agent engine not configured")
		return
	}
	sessionID := r.PathValue("session_id")
	if !isValidUUID(sessionID) {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}

	var orgID string
	err := s.db.Pool.QueryRow(r.Context(), `
		SELECT a.org_id FROM agent_sessions s JOIN agents a ON a.id = s.agent_id WHERE s.id = $1
	`, sessionID).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load session")
		return
	}
	if !claims.IsPlatformAdmin && orgID != claims.OrgID {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}

	entries, complete := s.agentEngine.ListRunsForStop(r.Context())
	active := 0
	runIDs := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.SessionID == sessionID {
			active++
			runIDs = append(runIDs, entry.RunID)
		}
	}
	if !complete {
		// The listing is this pod's runs only. Naming them would exclude the
		// turn the admin actually targeted on another replica, so leave the
		// intent unscoped and let the timestamp rule guard it.
		runIDs = nil
	}

	cancelled, stopErr := s.agentEngine.StopSessionRun(r.Context(), sessionID, claims.UserID, runIDs...)

	// A stop this pod applied is auditable even when the durable write failed:
	// the run is stopping and its clients were told, so the audit row must not
	// depend on the delivery outcome. The response state follows the same rule.
	//
	// active can under-count on a degraded Redis: ListRuns falls back to this
	// pod's runs, so a stop this pod did not apply and did not list reports
	// "not_running" without an audit row even though the persisted intent may
	// still stop a remote run. The handler has no evidence of that run, so it
	// must not claim one; the metadata on the rows it does write (delivered,
	// runs_cancelled_local, active_runs) keeps the two paths distinguishable.
	applied := adminStopOutcome(cancelled, stopErr == nil, active)
	if applied {
		// Detached and bounded: the stop has already been applied, so a client
		// that hung up mid-request must not also lose the audit row. The write
		// is synchronous so a failure is logged instead of silently dropped.
		auditCtx, auditCancel := context.WithTimeout(context.WithoutCancel(r.Context()), adminStopAuditTimeout)
		defer auditCancel()
		if err := s.audit.Log(auditCtx, audit.Entry{
			OrgID: orgID, UserID: claims.UserID,
			Action: "agent_run.admin_stop", ResourceType: "agent_session", ResourceID: sessionID,
			Metadata: map[string]any{
				"delivered": stopErr == nil,
				// The audit row covers the stop this pod applied, while the
				// durable intent may also name runs on other replicas; the key
				// says "local" so the two are never confused.
				"runs_cancelled_local": cancelled,
				"active_runs":          active,
			},
		}); err != nil {
			slog.Warn("admin agent run stop: write audit", "session_id", sessionID, "error", err)
		}
	}
	if stopErr != nil {
		// The stop could not be persisted, so it may never reach the replica
		// holding the run: reporting success would be a lie.
		writeError(w, http.StatusServiceUnavailable, "could not deliver stop")
		return
	}

	state := "not_running"
	if applied {
		state = "cancelling"
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session_id":     sessionID,
		"state":          state,
		"runs_cancelled": cancelled,
	})
}

// adminStopAuditTimeout bounds the detached audit write so a degraded database
// cannot extend the stop response indefinitely now that the row no longer
// shares the request's lifetime.
const adminStopAuditTimeout = 2 * time.Second

// adminStopOutcome reports whether the stop was applied from the caller's
// point of view and must therefore be audited and answered as "cancelling".
// active is the pre-stop count of listed runs for the session and delivered
// says whether the durable write and broadcast succeeded. A cancel this pod
// applied counts even when delivery failed — the turn is stopping locally — so
// a degraded Redis cannot hide an applied stop from the audit log.
func adminStopOutcome(cancelled int, delivered bool, active int) bool {
	return cancelled > 0 || (delivered && active > 0)
}
