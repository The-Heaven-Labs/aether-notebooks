package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/api"
)

type starterDashboardResponse struct {
	DashboardID string `json:"dashboard_id"`
	Created     bool   `json:"created"`
}

func postStarterDashboard(t *testing.T, srv *api.Server, token string) (int, starterDashboardResponse) {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/onboarding/starter-dashboard", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	var out starterDashboardResponse
	if rec.Code == http.StatusOK {
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	}
	return rec.Code, out
}

func TestStarterDashboardCreatesFunctionalSample(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "starter-dashboard@example.com", "Starter Dashboard Org")
	ctx := context.Background()

	code, first := postStarterDashboard(t, srv, token)
	require.Equal(t, http.StatusOK, code)
	require.NotEmpty(t, first.DashboardID)
	require.True(t, first.Created)

	code, second := postStarterDashboard(t, srv, token)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, first.DashboardID, second.DashboardID)
	require.False(t, second.Created)

	var title string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT title FROM dashboards WHERE id = $1`, first.DashboardID).Scan(&title))
	require.Equal(t, "Your first dashboard", title)

	var isHome bool
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT f.is_home FROM dashboards d JOIN folders f ON f.id = d.folder_id WHERE d.id = $1`,
		first.DashboardID).Scan(&isHome))
	require.True(t, isHome)

	type widgetShape struct {
		Type        string
		Query       *string
		Config      []byte
		ConnectorID *string
	}
	rows, err := srv.DB().Pool.Query(ctx,
		`SELECT type, query, config, connector_id FROM widgets WHERE dashboard_id = $1 ORDER BY layout->>'row', layout->>'col'`,
		first.DashboardID)
	require.NoError(t, err)
	defer rows.Close()

	var widgets []widgetShape
	for rows.Next() {
		var w widgetShape
		require.NoError(t, rows.Scan(&w.Type, &w.Query, &w.Config, &w.ConnectorID))
		widgets = append(widgets, w)
	}
	require.NoError(t, rows.Err())
	require.Len(t, widgets, 3)

	types := map[string]int{}
	var chartTypes []string
	for _, w := range widgets {
		types[w.Type]++
		require.NotNil(t, w.Query)
		require.Contains(t, *w.Query, "FROM sales")
		require.NotNil(t, w.ConnectorID)
		var cfg map[string]any
		require.NoError(t, json.Unmarshal(w.Config, &cfg))
		if w.Type == "chart" {
			chartTypes = append(chartTypes, cfg["chartType"].(string))
			require.NotEmpty(t, cfg["xAxis"])
			require.NotEmpty(t, cfg["yAxis"])
		}
		if w.Type == "metric" {
			metric, ok := cfg["metric"].(map[string]any)
			require.True(t, ok, "metric config must be nested under config.metric")
			require.Equal(t, "revenue", metric["value_column"])
			require.Equal(t, "sum", metric["aggregation"])
		}
	}
	require.Equal(t, 1, types["metric"])
	require.Equal(t, 2, types["chart"])
	require.ElementsMatch(t, []string{"bar", "line"}, chartTypes)

	var connectorType string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT c.type FROM widgets w JOIN connectors c ON c.id = w.connector_id WHERE w.dashboard_id = $1 LIMIT 1`,
		first.DashboardID).Scan(&connectorType))
	require.Equal(t, "demo", connectorType)

	var actions []string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT actions FROM acl_entries
		  WHERE resource_type = 'dashboard' AND resource_id = $1::uuid
		    AND subject_type = 'user'
		  LIMIT 1`, first.DashboardID).Scan(&actions))
	require.ElementsMatch(t, []string{"view", "view_with_data", "edit", "delete", "share"}, actions)

	var storedID string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT onboarding->>'starter_dashboard_id' FROM users WHERE email = $1`,
		"starter-dashboard@example.com").Scan(&storedID))
	require.Equal(t, first.DashboardID, storedID)
}
