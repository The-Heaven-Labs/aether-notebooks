package api

import (
	"context"
	"net/http"
	"sort"
	"time"

	"github.com/the-heaven-labs/aether/internal/agent"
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
// @Description Admin-only live view of running agent turns. Returns identifiers, counts and token totals; never message content.
// @Tags admin
// @Produce json
// @Param org_id query string false "Filter to one org (platform admins only)"
// @Param state query string false "Filter by run state"
// @Param agent_id query string false "Filter by agent ID"
// @Success 200 {object} map[string]any
// @Failure 403 {object} map[string]string
// @Failure 500 {object} map[string]string
// @Security BearerAuth
// @Router /admin/agent-runs [get]
func (s *Server) handleAdminListAgentRuns(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	if claims == nil {
		writeError(w, http.StatusUnauthorized, "not authenticated")
		return
	}
	if s.agentEngine == nil {
		writeError(w, http.StatusInternalServerError, "agent engine not configured")
		return
	}

	entries, err := s.agentEngine.ListRuns(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list runs")
		return
	}

	// Org admins are hard-scoped to their token's org. Platform admins may
	// narrow the instance-wide view with ?org_id=.
	scopeOrg := claims.OrgID
	if claims.IsPlatformAdmin {
		scopeOrg = r.URL.Query().Get("org_id")
	}
	stateFilter := r.URL.Query().Get("state")
	agentFilter := r.URL.Query().Get("agent_id")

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
	sort.Slice(filtered, func(i, j int) bool {
		return filtered[i].StartedAt.After(filtered[j].StartedAt)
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
