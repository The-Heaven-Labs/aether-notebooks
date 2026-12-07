package api

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/the-heaven-labs/aether/internal/executor"
	"github.com/the-heaven-labs/aether/internal/models"
)

type executeRequest struct {
	Parameters map[string]string `json:"parameters,omitempty"`
	// Pinned is deprecated: it is accepted for compatibility with older clients
	// and ignored. The selected connector always serves the run.
	Pinned bool `json:"pinned,omitempty"`
}

// @Summary Execute a cell
// @Description Execute a cell's SQL query and return results. Warehouse-routed runs also return a routing object naming the warehouse, service, and ClickHouse identity that served the query. Selecting a service the caller cannot use fails with 403 service_access_denied listing the warehouse and the services they may use.
// @Tags cells
// @Accept json
// @Produce json
// @Param notebook_id path string true "Notebook ID"
// @Param cell_id path string true "Cell ID"
// @Param request body object false "Execution parameters; pinned is deprecated and ignored"
// @Description Set `Prefer: respond-async` to return 202 immediately and receive the result over the notebook WebSocket. The optional `X-Aether-Execution-Id` header (a UUID) names the run so the caller can attribute the broadcast; it is generated when absent or malformed.
// @Param Prefer header string false "respond-async"
// @Param X-Aether-Execution-Id header string false "Client-generated execution id (UUID)"
// @Success 200 {object} map[string]interface{} "outputs, metrics, and routing (warehouse-routed runs only)"
// @Success 202 {object} map[string]interface{} "status=running and execution_id (respond-async)"
// @Failure 400 {object} map[string]string
// @Failure 403 {object} map[string]interface{} "service_access_denied with warehouse_id and services"
// @Failure 404 {object} map[string]string
// @Security BearerAuth
// @Router /notebooks/{notebook_id}/cells/{cell_id}/execute [post]
func (s *Server) handleExecuteCell(w http.ResponseWriter, r *http.Request) {
	startTime := time.Now()
	// A first query against an idle ClickHouse Cloud service waits for the
	// service to wake; the server's default 60s WriteTimeout would cut the
	// response off before the handshake and query complete.
	allowLongRunningResponse(w)
	claims := ClaimsFromContext(r.Context())
	nbID := r.PathValue("notebook_id")
	cellID := r.PathValue("cell_id")

	var req executeRequest
	// Ignore body decode errors — params are optional
	decodeJSON(r, &req)
	if req.Parameters == nil {
		req.Parameters = map[string]string{}
	}

	ctx := r.Context()

	// Load cell
	var cell models.Cell
	var lang, connID *string
	var outputs, cellParamsJSON []byte
	var cellLimit *int
	err := s.db.Pool.QueryRow(ctx,
		`SELECT c.id, c.notebook_id, c.position, c.type, c.language, c.connector_id, c.source, c.outputs, c.parameters, c."limit", c.created_at, c.updated_at
		 FROM cells c
		 JOIN notebooks n ON n.id = c.notebook_id
		 WHERE c.id = $1 AND c.notebook_id = $2 AND n.org_id = $3`,
		cellID, nbID, claims.OrgID,
	).Scan(&cell.ID, &cell.NotebookID, &cell.Position, &cell.Type, &lang, &connID,
		&cell.Source, &outputs, &cellParamsJSON, &cellLimit, &cell.CreatedAt, &cell.UpdatedAt)
	if err == pgx.ErrNoRows {
		writeError(w, http.StatusNotFound, "cell not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	if lang != nil {
		cell.Language = *lang
	}
	if connID != nil {
		cell.ConnectorID = *connID
	}
	if cellLimit != nil {
		cell.Limit = cellLimit
	}

	if cell.Type != models.CellTypeCode || cell.Language != "sql" {
		writeError(w, http.StatusBadRequest, "only SQL code cells can be executed")
		return
	}

	// Check "run" permission on the notebook
	if allowed, err := s.checkPermission(ctx, claims.UserID, claims.OrgID, claims.Role, "notebook", nbID, "run"); err != nil || !allowed {
		writeError(w, http.StatusForbidden, "insufficient permissions to execute cells in this notebook")
		return
	}

	// Notebook connector fallback: if cell has no connector, try the notebook's connector
	if cell.ConnectorID == "" {
		var nbConnID *string
		if err := s.db.Pool.QueryRow(ctx, "SELECT connector_id FROM notebooks WHERE id = $1", nbID).Scan(&nbConnID); err != nil && err != pgx.ErrNoRows {
			writeError(w, http.StatusInternalServerError, "failed to load notebook connector")
			return
		}
		if nbConnID != nil {
			cell.ConnectorID = *nbConnID
		}
	}
	if cell.ConnectorID == "" {
		writeError(w, http.StatusBadRequest, "cell has no connector assigned")
		return
	}

	connectStart := time.Now()
	opened, err := s.openQuery(ctx, claims.OrgID, claims.UserID, claims.Role, cell.ConnectorID, req.Pinned)
	if err != nil {
		writeOpenQueryError(w, err)
		return
	}
	exec := opened.Exec
	// runCellExecution owns the executor and closes it on every path. Until the
	// hand-off below this handler still does, so any early return in between must
	// not leak the pooled lease.
	handedOff := false
	defer func() {
		if !handedOff {
			_ = exec.Close()
		}
	}()
	connectTime := time.Since(connectStart).Milliseconds()

	auditConnID := opened.DialedConnectorID
	warehouseID := opened.WarehouseID
	warehouseName := opened.WarehouseName
	serviceName := opened.ServiceName
	chUser := opened.CHUser
	maxRows := opened.MaxRows
	timeout := opened.TimeoutSecs

	// Build slug map from all sibling cells in the notebook that have a slug
	slugMap := map[string]string{}
	slugRows, slugErr := s.db.Pool.Query(ctx,
		`SELECT slug, source FROM cells WHERE notebook_id = $1 AND slug IS NOT NULL AND slug != ''`,
		nbID,
	)
	if slugErr == nil {
		defer slugRows.Close()
		for slugRows.Next() {
			var slug, source string
			if scanErr := slugRows.Scan(&slug, &source); scanErr == nil {
				slugMap[slug] = source
			}
		}
	}

	// Load notebook parameters as defaults (before slug resolution so params are known)
	var paramsJSON2 []byte
	s.db.Pool.QueryRow(ctx, "SELECT parameters FROM notebooks WHERE id = $1", nbID).Scan(&paramsJSON2)
	var notebookParams []models.Parameter
	json.Unmarshal(paramsJSON2, &notebookParams)
	for _, p := range notebookParams {
		if _, ok := req.Parameters[p.Name]; !ok {
			req.Parameters[p.Name] = p.Default
		}
	}

	// Build set of known parameter names so slug resolver leaves them untouched
	knownParams := make(map[string]bool, len(req.Parameters))
	for k := range req.Parameters {
		knownParams[k] = true
	}

	// Resolve slug references in cell source (parameter refs pass through unchanged)
	resolvedSource, err := resolveSlugRefs(cell.Source, slugMap, knownParams)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	// Apply cell-level LIMIT
	if cell.Limit != nil {
		resolvedSource = executor.ApplyLimit(resolvedSource, *cell.Limit)
	}

	// Apply cell parameter defaults for any keys not already set at runtime
	var cellParams []models.Parameter
	json.Unmarshal(cellParamsJSON, &cellParams)
	for _, p := range cellParams {
		if _, ok := req.Parameters[p.Name]; !ok {
			req.Parameters[p.Name] = p.Default
		}
	}

	// Resolve the per-cell output cap before the mode is decided: a failure here
	// is an HTTP error on both paths, and an asynchronous caller must never be
	// told 202 for a run that cannot start.
	cellMaxBytes, capErr := s.orgCellOutputMaxBytes(context.WithoutCancel(r.Context()), claims.OrgID)
	if capErr != nil {
		writeError(w, http.StatusInternalServerError, "failed to load output limits")
		return
	}

	run := cellExecution{
		OrgID:         claims.OrgID,
		NotebookID:    nbID,
		CellID:        cellID,
		UserID:        claims.UserID,
		UserEmail:     s.userEmail(context.WithoutCancel(r.Context()), claims.UserID),
		ExecutionID:   requestExecutionID(r),
		Source:        resolvedSource,
		AuditSource:   cell.Source,
		Parameters:    req.Parameters,
		ConnectorID:   auditConnID,
		WarehouseID:   warehouseID,
		WarehouseName: warehouseName,
		ServiceName:   serviceName,
		CHUser:        chUser,
		MaxRows:       maxRows,
		MaxBytes:      cellMaxBytes,
		TimeoutSecs:   timeout,
		ConnectTimeMS: connectTime,
		StartedAt:     startTime,
		Exec:          exec,
	}

	// Ownership of the executor passes to runCellExecution here, on both paths.
	handedOff = true

	if wantsAsyncResponse(r) {
		// A panic in the run must not take the process down: the synchronous path
		// is protected by net/http's handler recovery, a bare goroutine is not.
		go func() {
			defer func() {
				if p := recover(); p != nil {
					// runCellExecution's deferred cleanup already released the
					// cancel handle, the ticker and the running marker while the
					// panic unwound; unsetting again here would race a re-run of
					// the same cell and could delete its marker.
					slog.Error("cell execution panicked",
						"cell_id", run.CellID, "execution_id", run.ExecutionID, "panic", p)
				}
			}()
			s.runCellExecution(run)
		}()
		w.Header().Set("Preference-Applied", preferAsync)
		writeJSON(w, http.StatusAccepted, map[string]any{
			"status":       "running",
			"execution_id": run.ExecutionID,
		})
		return
	}

	out := s.runCellExecution(run)
	if out.Status != http.StatusOK {
		writeError(w, out.Status, out.Message)
		return
	}

	response := map[string]interface{}{
		"outputs": out.Outputs,
		"metrics": out.Metrics,
	}
	if out.Routing != nil {
		response["routing"] = out.Routing
	}
	writeJSON(w, http.StatusOK, response)
}

// auditMetadata builds the cell.execute audit payload. warehouse_id and ch_user
// are present only when the run executed as a warehouse per-user identity;
// connector_id is the selected service that served the run (selection wins).
// execution_id correlates the row with the query's ClickHouse log_comment.
func auditMetadata(notebookID, cellID, connectorID, query string, rowCount int, durationMS int64, warehouseID, chUser, executionID string) map[string]any {
	metadata := map[string]any{
		"notebook_id":  notebookID,
		"cell_id":      cellID,
		"connector_id": connectorID,
		"query":        query,
		"row_count":    rowCount,
		"duration_ms":  durationMS,
		"execution_id": executionID,
	}
	if warehouseID != "" {
		metadata["warehouse_id"] = warehouseID
		metadata["ch_user"] = chUser
	}
	return metadata
}

// writeServiceAccessDenied renders the 403 payload returned when the selected
// service cannot serve the caller. The caller has already matched the concrete
// error, so the allowed list is always populated (possibly empty). warehouse_id
// lets the client offer the services the user may use in that warehouse instead.
func writeServiceAccessDenied(w http.ResponseWriter, e *executor.ServiceAccessDeniedError) {
	services := make([]map[string]string, 0, len(e.Allowed))
	for _, svc := range e.Allowed {
		services = append(services, map[string]string{
			"connector_id": svc.ConnectorID.String(),
			"name":         svc.Name,
		})
	}
	writeJSON(w, http.StatusForbidden, map[string]any{
		"error":        "service_access_denied",
		"warehouse_id": e.WarehouseID.String(),
		"services":     services,
	})
}

// @Summary Cancel a running cell execution
// @Description Cancel the currently running query for a cell
// @Tags cells
// @Accept json
// @Produce json
// @Param notebook_id path string true "Notebook ID"
// @Param cell_id path string true "Cell ID"
// @Success 200 {object} map[string]string
// @Failure 404 {object} map[string]string
// @Failure 409 {object} map[string]string
// @Security BearerAuth
// @Router /notebooks/{notebook_id}/cells/{cell_id}/cancel [post]
func (s *Server) handleCancelCell(w http.ResponseWriter, r *http.Request) {
	cellID := r.PathValue("cell_id")

	cancel, ok := s.hub.GetCancelFunc(cellID)
	if !ok {
		writeError(w, http.StatusNotFound, "no running query found for this cell")
		return
	}

	cancel()
	writeJSON(w, http.StatusOK, map[string]string{"status": "cancelled"})
}
