package api

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/executor"
)

func schemaCacheFixture() *executor.SchemaInfo {
	return &executor.SchemaInfo{Tables: []executor.TableInfo{
		{Schema: "analytics", Name: "orders", Columns: []executor.ColumnInfo{{Name: "id"}}},
		{Schema: "analytics", Name: "customers"},
	}}
}

// TestConnectorSchemaCacheReturnsCopies pins the invariant that keeps one
// viewer's filtering out of the next viewer's response: a cache hit must hand
// out a private Tables slice.
func TestConnectorSchemaCacheReturnsCopies(t *testing.T) {
	var c connectorSchemaCache
	key := connectorSchemaCacheKey("org-1", "conn-1")
	c.put(key, schemaCacheFixture())

	first, ok := c.get(key)
	require.True(t, ok)
	first.Tables = first.Tables[:1]
	first.Tables[0].Name = "mutated"

	second, ok := c.get(key)
	require.True(t, ok)
	require.Len(t, second.Tables, 2, "the cached entry must not see a caller's re-slicing")
	require.Equal(t, "orders", second.Tables[0].Name)
}

func TestConnectorSchemaCacheExpiresAndInvalidates(t *testing.T) {
	var c connectorSchemaCache
	key := connectorSchemaCacheKey("org-1", "conn-1")

	c.put(key, schemaCacheFixture())
	_, ok := c.get(key)
	require.True(t, ok)

	c.invalidate(key)
	_, ok = c.get(key)
	require.False(t, ok, "an invalidated connector must be read from the data plane again")

	c.put(key, schemaCacheFixture())
	c.mu.Lock()
	entry := c.entries[key]
	entry.expires = time.Now().Add(-time.Second)
	c.entries[key] = entry
	c.mu.Unlock()
	_, ok = c.get(key)
	require.False(t, ok, "an expired entry must not be served")
}

func TestSchemaTableNamesDropsColumns(t *testing.T) {
	tables := []executor.TableInfo{
		{Schema: "analytics", Name: "orders", Description: "x", Columns: []executor.ColumnInfo{{Name: "id"}}},
		{Schema: "raw", Name: "events"},
	}
	names := schemaTableNames(tables)
	require.Equal(t, []schemaTableName{
		{Schema: "analytics", Name: "orders"},
		{Schema: "raw", Name: "events"},
	}, names)
}
