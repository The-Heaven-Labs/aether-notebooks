package api

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"github.com/the-heaven-labs/aether/internal/audit"
	"github.com/the-heaven-labs/aether/internal/executor"
	"github.com/the-heaven-labs/aether/internal/models"
)

// cellExecution is one resolved cell run: everything the executor needs plus
// everything the completion path needs to persist, broadcast and audit the
// result. The HTTP handler builds it after validation; runCellExecution owns it
// and closes the executor when the run finishes, on every path.
type cellExecution struct {
	OrgID         string
	NotebookID    string
	CellID        string
	UserID        string
	UserEmail     string
	ExecutionID   string
	Source        string // executed SQL: LIMIT and slug references applied
	AuditSource   string // the cell's stored SQL, as recorded in the audit entry
	Parameters    map[string]string
	ConnectorID   string // the connector that served the run
	WarehouseID   string
	WarehouseName string
	ServiceName   string
	CHUser        string
	MaxRows       int
	MaxBytes      int64 // per-cell output byte cap, resolved by the handler
	TimeoutSecs   int
	ConnectTimeMS int64
	StartedAt     time.Time
	Exec          executor.Executor
}

// cellRunOutcome is the result of one run. The synchronous path writes it as the
// HTTP response; the asynchronous path discards it, because the same payload has
// already been persisted and broadcast.
type cellRunOutcome struct {
	Status  int
	Message string
	Outputs []models.Output
	Metrics map[string]any
	Routing map[string]any
}

// runCellExecution executes one cell run and records its result. It is safe to
// call from a request handler or from a goroutine: it uses a detached context,
// never touches the request, and always releases the executor, the cancel
// handle and the running marker.
// Runs of the same cell must not overlap: the hub keys the running marker and
// the cancel handle by cell id, so a concurrent second run would fight the
// first for both.
func (s *Server) runCellExecution(run cellExecution) cellRunOutcome {
	defer run.Exec.Close()

	bgCtx := context.Background()

	execCtx, execCancel := context.WithCancel(bgCtx)
	s.hub.SetCancelFunc(run.CellID, execCancel)
	// Release the run's context and hub state as soon as execution ends, and
	// keep the deferred call as a safety net for panics. It is idempotent so the
	// deferred call cannot delete the marker of a re-run of the same cell that
	// started during the completion tail.
	stopKeepalive := func() {}
	cleaned := false
	cleanup := func() {
		if cleaned {
			return
		}
		cleaned = true
		// Stop the ticker before releasing the marker, or a late tick could
		// re-create it after the delete.
		stopKeepalive()
		execCancel()
		s.hub.DeleteCancelFunc(run.CellID)
		s.hub.UnsetRunning(run.CellID)
	}
	defer cleanup()

	// Query tracing: the user email and execution id tag the warehouse query so
	// it can be correlated with the audit entry.
	execCtx = context.WithValue(execCtx, executor.CtxUserEmail{}, run.UserEmail)
	execCtx = executor.WithExecutionID(execCtx, run.ExecutionID)

	// Connector timeout (0 = no query budget).
	var timeoutCancel context.CancelFunc
	if run.TimeoutSecs > 0 {
		execCtx, timeoutCancel = context.WithTimeout(execCtx, time.Duration(run.TimeoutSecs)*time.Second)
		defer timeoutCancel()
	}

	execStart := time.Now()
	s.hub.Broadcast(run.NotebookID, map[string]any{
		"type": "cell_executing", "cell_id": run.CellID,
		"started_at": execStart, "user_email": run.UserEmail,
	})
	s.hub.SetRunning(run.CellID, run.NotebookID, execStart)
	stopKeepalive = s.startRunningKeepalive(run.CellID)

	queryStart := time.Now()
	result, execErr := run.Exec.Execute(execCtx, run.Source, run.Parameters, executor.OutputLimits{MaxBytes: run.MaxBytes, MaxRows: run.MaxRows})
	wasCancelled := execCtx.Err() != nil
	cleanup()

	// Some drivers return an empty result instead of context.Canceled when the
	// query was cancelled mid-flight. Trust our own context when it was.
	if execErr == nil && wasCancelled && (result == nil || len(result.Rows) == 0) {
		execErr = context.Canceled
	}

	if execErr != nil {
		outcome := classifyCellError(execErr)
		totalMS := time.Since(run.StartedAt).Milliseconds()
		errOutput := models.Output{Type: "error", Data: map[string]string{"message": outcome.Message}}
		outJSON, _ := json.Marshal([]models.Output{errOutput})
		_, _ = s.db.Pool.Exec(bgCtx, "UPDATE cells SET outputs = $1, duration_ms = $2, last_run_at = NOW(), updated_at = NOW() WHERE id = $3", outJSON, totalMS, run.CellID)
		s.hub.Broadcast(run.NotebookID, map[string]any{
			"type": "cell_output", "cell_id": run.CellID,
			"outputs": []models.Output{errOutput}, "user_email": run.UserEmail,
			"execution_id": run.ExecutionID, "total_time_ms": totalMS,
		})
		s.hub.Broadcast(run.NotebookID, map[string]any{"type": "cell_cancelled", "cell_id": run.CellID})
		return cellRunOutcome{Status: outcome.Status, Message: outcome.Message}
	}

	// Persisted connector health: a completed run is the success signal. SQL and
	// semantic errors handled above never flip status.
	s.recordConnectorSuccess(bgCtx, run.OrgID, run.ConnectorID)
	queryMS := time.Since(queryStart).Milliseconds()

	renderStart := time.Now()
	cellOutputs := []models.Output{{Type: "table", Data: result}}
	outJSON, _ := json.Marshal(cellOutputs)
	totalMS := time.Since(run.StartedAt).Milliseconds()
	_, _ = s.db.Pool.Exec(bgCtx, "UPDATE cells SET outputs = $1, duration_ms = $2, last_run_at = NOW(), updated_at = NOW() WHERE id = $3", outJSON, totalMS, run.CellID)
	renderMS := time.Since(renderStart).Milliseconds()

	rowCount := 0
	if result != nil {
		rowCount = len(result.Rows)
	}

	metrics := map[string]any{
		"connect_time_ms": run.ConnectTimeMS,
		"query_time_ms":   queryMS,
		"render_time_ms":  renderMS,
		"total_time_ms":   totalMS,
	}

	var routing map[string]any
	if run.WarehouseID != "" {
		routing = map[string]any{
			"warehouse_id":   run.WarehouseID,
			"warehouse_name": run.WarehouseName,
			"connector_id":   run.ConnectorID,
			"connector_name": run.ServiceName,
			"ch_user":        run.CHUser,
		}
	}

	broadcast := map[string]any{
		"type": "cell_output", "cell_id": run.CellID,
		"outputs": cellOutputs, "user_email": run.UserEmail,
		"execution_id": run.ExecutionID, "total_time_ms": totalMS,
		"metrics": metrics,
	}
	if routing != nil {
		broadcast["routing"] = routing
	}
	s.hub.Broadcast(run.NotebookID, broadcast)

	// Execution log, best effort and off the completion path.
	go func() {
		logCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = s.db.Pool.Exec(logCtx,
			`INSERT INTO cell_execution_logs (cell_id, notebook_id, connector_id, connect_time_ms, query_time_ms, render_time_ms, total_time_ms, row_count)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
			run.CellID, run.NotebookID, run.ConnectorID, run.ConnectTimeMS, queryMS, renderMS, totalMS, rowCount)
	}()

	// Written before returning so callers (and the audit assertions in the test
	// suite) never race the entry.
	s.audit.Log(bgCtx, audit.Entry{
		OrgID: run.OrgID, UserID: run.UserID,
		Action: "cell.execute", ResourceType: "cell", ResourceID: run.CellID,
		Metadata: auditMetadata(run.NotebookID, run.CellID, run.ConnectorID, run.AuditSource, rowCount, totalMS, run.WarehouseID, run.CHUser, run.ExecutionID),
	})

	return cellRunOutcome{Status: http.StatusOK, Outputs: cellOutputs, Metrics: metrics, Routing: routing}
}

// startRunningKeepalive refreshes a run's marker until the returned stop function
// is called. It returns only after the ticker goroutine has exited, so a late
// tick cannot re-create a marker that has just been released. The marker's TTL
// stays short (crash recovery), so a long run must renew it.
func (s *Server) startRunningKeepalive(cellID string) func() {
	done := make(chan struct{})
	exited := make(chan struct{})
	go func() {
		defer close(exited)
		ticker := time.NewTicker(runningCellKeepalive)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				s.hub.KeepRunning(cellID)
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			close(done)
			<-exited
		})
	}
}
