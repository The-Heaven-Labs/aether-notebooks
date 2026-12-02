package agent_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/agent"
)

// TestListConnectorsToolFlagsDemoAndSkipsTrashed exercises the real
// list_connectors tool against the database: the demo row is included with
// is_demo true so agents can inspect it, and soft-deleted rows are excluded.
func TestListConnectorsToolFlagsDemoAndSkipsTrashed(t *testing.T) {
	db := setupTestDB(t)
	ctx := context.Background()
	orgID, _ := createTestOrgAndUser(t, db.Pool)

	insert := func(name, ctype string, isDemo bool, deletedAt *time.Time) string {
		t.Helper()
		var id string
		require.NoError(t, db.Pool.QueryRow(ctx,
			`INSERT INTO connectors (org_id, name, type, config_encrypted, is_demo, deleted_at)
			 VALUES ($1, $2, $3, '\x00'::bytea, $4, $5)
			 RETURNING id`,
			orgID, name, ctype, isDemo, deletedAt).Scan(&id))
		return id
	}
	deleted := time.Now()
	demoID := insert("Sample data", "demo", true, nil)
	liveID := insert("Live", "postgres", false, nil)
	trashedID := insert("Trashed", "postgres", false, &deleted)

	reg := agent.NewToolRegistry()
	agent.RegisterPlatformTools(reg, db.Pool)
	def, ok := reg.Get("list_connectors")
	require.True(t, ok)

	out, err := def.Handler(json.RawMessage(`{}`), &agent.ToolContext{Context: ctx, OrgID: orgID})
	require.NoError(t, err)
	encoded, err := json.Marshal(out)
	require.NoError(t, err)

	var payload struct {
		Connectors []struct {
			ID     string `json:"id"`
			IsDemo bool   `json:"is_demo"`
		} `json:"connectors"`
	}
	require.NoError(t, json.Unmarshal(encoded, &payload))
	isDemoByID := make(map[string]bool, len(payload.Connectors))
	for _, c := range payload.Connectors {
		isDemoByID[c.ID] = c.IsDemo
	}
	require.Contains(t, isDemoByID, demoID)
	require.True(t, isDemoByID[demoID], "the demo must be flagged is_demo")
	require.Contains(t, isDemoByID, liveID)
	require.False(t, isDemoByID[liveID])
	require.NotContains(t, isDemoByID, trashedID, "trashed connectors must be hidden")
}
