package api

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/the-heaven-labs/aether/internal/audit"
	"github.com/the-heaven-labs/aether/internal/folders"
)

const starterDashboardName = "Your first dashboard"

type starterWidget struct {
	kind   string
	query  string
	config map[string]any
	layout map[string]any
}

// starterDashboardWidgets is the sample dashboard the Dashboards tour runs on:
// a metric, a bar chart, and a line chart, all reading the built-in demo
// dataset so every widget renders without any connector setup.
func starterDashboardWidgets() []starterWidget {
	return []starterWidget{
		{
			kind:  "metric",
			query: `SELECT ROUND(SUM(revenue), 2) AS revenue FROM sales`,
			config: map[string]any{
				"metric": map[string]any{
					"value_column": "revenue",
					"aggregation":  "sum",
					"label":        "Total revenue",
					"format":       map[string]any{"style": "currency", "currency": "USD", "decimals": 0},
				},
			},
			layout: map[string]any{"row": 0, "col": 0, "width": 4, "height": 4},
		},
		{
			kind:  "chart",
			query: `SELECT region, ROUND(SUM(revenue), 2) AS revenue FROM sales GROUP BY region ORDER BY revenue DESC`,
			config: map[string]any{
				"chartType": "bar",
				"xAxis":     "region",
				"yAxis":     []string{"revenue"},
				"title":     "Revenue by region",
			},
			layout: map[string]any{"row": 0, "col": 4, "width": 8, "height": 8},
		},
		{
			kind:  "chart",
			query: `SELECT date, ROUND(SUM(revenue), 2) AS revenue FROM sales GROUP BY date ORDER BY date`,
			config: map[string]any{
				"chartType": "line",
				"xAxis":     "date",
				"yAxis":     []string{"revenue"},
				"title":     "Daily revenue",
			},
			layout: map[string]any{"row": 8, "col": 0, "width": 12, "height": 8},
		},
	}
}

// @Summary Ensure the starter dashboard exists
// @Description Idempotently creates the caller's sample dashboard (demo data, three widgets) and returns its id.
// @Tags onboarding
// @Produce json
// @Success 200 {object} object
// @Failure 500 {object} map[string]string
// @Security BearerAuth
// @Router /onboarding/starter-dashboard [post]
func (s *Server) handleCreateStarterDashboard(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	ctx := r.Context()

	// Seeding the demo connector is optional: a failure creates the dashboard
	// without a connector instead of failing the whole request.
	demoID, seedErr := s.ensureDemoConnector(ctx, s.db.Pool, claims.OrgID)
	if seedErr != nil {
		slog.Warn("seed demo connector for starter dashboard", "org_id", claims.OrgID, "error", seedErr)
		demoID = ""
	}

	tx, err := s.db.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create starter dashboard")
		return
	}
	defer tx.Rollback(ctx)

	var raw []byte
	if err := tx.QueryRow(ctx,
		`SELECT onboarding FROM users WHERE id = $1 FOR UPDATE`, claims.UserID).Scan(&raw); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create starter dashboard")
		return
	}
	doc, err := decodeOnboardingForWrite(raw)
	if errors.Is(err, errOnboardingNewer) {
		writeError(w, http.StatusConflict, "onboarding document is newer")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load onboarding")
		return
	}

	if raw := doc.StarterDashboardID; raw != "" {
		if parsed, perr := uuid.Parse(raw); perr == nil {
			canonical := parsed.String()
			var trashed bool
			err := tx.QueryRow(ctx,
				`SELECT deleted_at IS NOT NULL FROM dashboards
				 WHERE id = $1 AND org_id = $2 AND created_by = $3`,
				canonical, claims.OrgID, claims.UserID).Scan(&trashed)
			switch {
			case err == nil && !trashed:
				writeJSON(w, http.StatusOK, map[string]any{
					"dashboard_id": canonical, "created": false,
				})
				return
			case err == nil || errors.Is(err, pgx.ErrNoRows):
				// trashed or missing: fall through to create
			default:
				writeError(w, http.StatusInternalServerError, "failed to create starter dashboard")
				return
			}
		}
	}

	homeID, err := folders.EnsureHome(ctx, tx, claims.OrgID, claims.UserID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to resolve home folder")
		return
	}

	var connectorID *string
	if demoID != "" {
		connectorID = &demoID
	}

	var dashboardID string
	if err := tx.QueryRow(ctx,
		`INSERT INTO dashboards (org_id, title, settings, created_by, folder_id)
		 VALUES ($1, $2, '{}'::jsonb, $3, $4) RETURNING id`,
		claims.OrgID, starterDashboardName, claims.UserID, homeID,
	).Scan(&dashboardID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create starter dashboard")
		return
	}

	if _, err := tx.Exec(ctx,
		`INSERT INTO acl_entries (org_id, resource_type, resource_id, subject_type, subject_id, actions)
		 VALUES ($1, 'dashboard', $2::uuid, 'user', $3, ARRAY['view','view_with_data','edit','delete','share'])`,
		claims.OrgID, dashboardID, claims.UserID,
	); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to grant dashboard access")
		return
	}

	for _, wgt := range starterDashboardWidgets() {
		configJSON, _ := json.Marshal(wgt.config)
		layoutJSON, _ := json.Marshal(wgt.layout)
		if _, err := tx.Exec(ctx,
			`INSERT INTO widgets (dashboard_id, connector_id, query, language, type, layout, config)
			 VALUES ($1, $2, $3, 'sql', $4, $5::jsonb, $6::jsonb)`,
			dashboardID, connectorID, wgt.query, wgt.kind, layoutJSON, configJSON,
		); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to create starter widgets")
			return
		}
	}

	doc.StarterDashboardID = dashboardID
	encoded, err := encodeOnboardingMerged(raw, doc)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to record starter dashboard")
		return
	}
	if _, err := tx.Exec(ctx, `UPDATE users SET onboarding = $1 WHERE id = $2`, encoded, claims.UserID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to record starter dashboard")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create starter dashboard")
		return
	}

	s.audit.Log(ctx, audit.Entry{
		OrgID: claims.OrgID, UserID: claims.UserID,
		Action: "dashboard.create", ResourceType: "dashboard", ResourceID: dashboardID,
		Metadata: map[string]any{"starter": true},
	})
	writeJSON(w, http.StatusOK, map[string]any{"dashboard_id": dashboardID, "created": true})
}
