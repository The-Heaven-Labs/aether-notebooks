package api

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/the-heaven-labs/aether/internal/executor"
	"github.com/the-heaven-labs/aether/internal/models"
)

// connectorSchemaCacheTTL bounds how stale a cached catalog may be. The grant
// picker reads the catalog to offer object names, so a minute of staleness is
// harmless, while a catalog read on a warehouse with thousands of tables costs
// seconds of ClickHouse time and returns tens of megabytes.
const connectorSchemaCacheTTL = 60 * time.Second

// connectorSchemaCacheMaxEntries caps the in-process cache. Entries can be
// large, so the bound stays small: the TTL does the real work and this guard
// only stops a pathological connector count from retaining memory.
const connectorSchemaCacheMaxEntries = 32

// connectorSchemaCache holds raw connector catalogs (before any allowlist,
// warehouse, or per-user filtering) keyed by org and connector. Entries are
// handed out as defensive copies: handlers reassign their Tables slice, and a
// pointer shared across requests would let one viewer's filter leak into
// another's response.
type connectorSchemaCache struct {
	mu      sync.Mutex
	entries map[string]connectorSchemaEntry
}

type connectorSchemaEntry struct {
	info    *executor.SchemaInfo
	expires time.Time
}

func connectorSchemaCacheKey(orgID, connectorID string) string {
	return orgID + "|" + connectorID
}

// cloneSchemaInfo copies the struct and its Tables slice. Columns slices are
// shared: every filter only reassigns Tables, never edits a table's columns.
func cloneSchemaInfo(info *executor.SchemaInfo) *executor.SchemaInfo {
	if info == nil {
		return nil
	}
	clone := *info
	clone.Tables = append([]executor.TableInfo(nil), info.Tables...)
	return &clone
}

// get returns a copy of the cached catalog when a live entry exists.
func (c *connectorSchemaCache) get(key string) (*executor.SchemaInfo, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[key]
	if !ok {
		return nil, false
	}
	if time.Now().After(entry.expires) {
		delete(c.entries, key)
		return nil, false
	}
	return cloneSchemaInfo(entry.info), true
}

// put stores a copy of the catalog; the caller keeps ownership of info.
func (c *connectorSchemaCache) put(key string, info *executor.SchemaInfo) {
	if info == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]connectorSchemaEntry)
	}
	if len(c.entries) >= connectorSchemaCacheMaxEntries {
		now := time.Now()
		for k, entry := range c.entries {
			if now.After(entry.expires) {
				delete(c.entries, k)
			}
		}
	}
	c.entries[key] = connectorSchemaEntry{
		info:    cloneSchemaInfo(info),
		expires: time.Now().Add(connectorSchemaCacheTTL),
	}
}

// invalidate drops one connector's entry. Config edits change the host or
// credentials, so the next read must reach the data plane again.
func (c *connectorSchemaCache) invalidate(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.entries, key)
}

// errConnectorConnect marks a failure to open the connector itself, so the
// handler can keep telling "failed to connect" apart from "schema fetch
// failed" while both go through the cache-aware loader.
var errConnectorConnect = errors.New("connector connect failed")

// loadConnectorSchemaCached returns the connector's raw catalog, reusing a
// short-lived in-process entry. The returned catalog is the caller's to filter:
// get() hands out a private copy and put() keeps its own, so the per-request
// allowlist and grant filters never mutate what the next caller sees.
func (s *Server) loadConnectorSchemaCached(ctx context.Context, orgID, connID string, connType models.ConnectorType, configEnc []byte) (*executor.SchemaInfo, error) {
	key := connectorSchemaCacheKey(orgID, connID)
	if info, ok := s.schemaCache.get(key); ok {
		return info, nil
	}

	exec, err := s.buildExecutor(connType, configEnc)
	if err != nil {
		s.recordConnectorFailure(ctx, orgID, connID, err)
		return nil, fmt.Errorf("%w: %v", errConnectorConnect, err)
	}
	schema, err := exec.Schema(ctx)
	exec.Close()
	if err != nil {
		return nil, err
	}
	// A successful catalog read is a success signal (D7). Query errors above
	// stay unrecorded.
	s.recordConnectorSuccess(ctx, orgID, connID)
	s.schemaCache.put(key, schema)
	return schema, nil
}
