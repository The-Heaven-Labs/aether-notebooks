package api

import (
	"context"
	"net/http"

	"github.com/google/uuid"
	"github.com/the-heaven-labs/aether/internal/agent"
	"github.com/the-heaven-labs/aether/internal/auth"
)

// WarehouseSyncerForTest mirrors the warehouse sync trigger surface so
// external tests can record enqueues without a real sync worker.
type WarehouseSyncerForTest interface {
	Enqueue(uuid.UUID)
}

// SetWarehouseSyncerForTest replaces the server's warehouse sync service. The
// replaced service is closed when it owns a Close method (the production
// *chaccess.SyncService does), so worker state cannot leak past the swap;
// recorders do not implement Close and are left alone.
func (s *Server) SetWarehouseSyncerForTest(syncer WarehouseSyncerForTest) {
	if s.warehouseSync != syncer {
		if closer, ok := s.warehouseSync.(interface{ Close() }); ok {
			closer.Close()
		}
	}
	s.warehouseSync = syncer
}

// RegisterToolForTest exposes the agent tool registry so external tests can
// exercise dispatch paths (e.g. MCP) with custom probe tools.
func (s *Server) RegisterToolForTest(def *agent.ToolDef) {
	s.agentEngine.GetRegistry().Register(def)
}

// MCPToolAllowlistForTest exposes the curated MCP catalog so external tests can
// assert tools/list matches it exactly.
func (s *Server) MCPToolAllowlistForTest() []string {
	mcpAllowlistMu.RLock()
	defer mcpAllowlistMu.RUnlock()
	names := make([]string, 0, len(mcpToolAllowlist))
	for name := range mcpToolAllowlist {
		names = append(names, name)
	}
	return names
}

// SetMCPToolAllowedForTest temporarily adds or removes a tool from the MCP
// allowlist so dispatch-path tests can use probe tools.
func (s *Server) SetMCPToolAllowedForTest(name string, allowed bool) {
	mcpAllowlistMu.Lock()
	defer mcpAllowlistMu.Unlock()
	if allowed {
		mcpToolAllowlist[name] = struct{}{}
	} else {
		delete(mcpToolAllowlist, name)
	}
}

// MCPToolContextForTest exposes mcpToolContext to the api_test package.
// Claims are passed explicitly because a bare httptest request never runs the
// auth middleware that populates the request context.
func (s *Server) MCPToolContextForTest(r *http.Request, claims *auth.Claims) *agent.ToolContext {
	return s.mcpToolContext(claims, r)
}

// MCPToolsForTokenForTest exposes mcpToolsForToken so external tests can pin
// its fail-closed behavior for scoped OAuth tokens.
func MCPToolsForTokenForTest(claims *auth.Claims) map[string]struct{} {
	return mcpToolsForToken(claims)
}

// SetDemoSeederForTest replaces the sample-connector seeder used by org
// creation. Pass nil to restore the real ensureDemoConnector.
func (s *Server) SetDemoSeederForTest(seeder func(context.Context, string) (string, error)) {
	s.demoSeeder = seeder
}

// SetAgentEngineForTest swaps the agent engine so tests can exercise a degraded
// registry (for example a Redis client pointed at a dead address) without
// disturbing the shared one.
func (s *Server) SetAgentEngineForTest(engine *agent.Engine) {
	s.agentEngine = engine
}
