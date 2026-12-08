# Asynchronous Cell Execution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a cell run outlive the HTTP request that started it, so a slow query can never be reported to the user as a truncated or empty error, while every existing caller keeps the synchronous contract.

**Architecture:** `POST /cells/{id}/execute` gains an opt-in `Prefer: respond-async` mode. Validation, permission checks, connector resolution and SQL rewriting stay in the handler and stay synchronous; the execution body moves into one function that both modes call. Asynchronous runs return `202` with a caller-supplied execution id, and the existing notebook WebSocket broadcast carries the result, its metrics and its routing. The browser generates the id before sending, so it can attribute a broadcast to its own request without racing the response.

**Tech Stack:** Go 1.x, `net/http`, `gorilla/websocket`, `testify`; React 18 + TypeScript, TanStack Query, Vitest.

**Repository layout:** this plan targets the Aether server repository; all paths are relative to its root. `web/` is the frontend workspace of the same repository.

**Prerequisite:** `2026-12-04-clickhouse-driver-robustness-plan.md` Part A must be applied — this plan reuses `classifyCellError` and `cellErrorOutcome` from `internal/api/cell_errors.go`.

**Conventions:** conventional commits (`feat(api): …`, `feat(web): …`), one commit per task, no direct pushes to `main`.

---

## File Structure

| File | Responsibility |
|---|---|
| `internal/api/cell_execution.go` | New: `cellExecution`, `cellRunOutcome`, `runCellExecution`, the running-marker keepalive. Owns the run lifecycle. |
| `internal/api/execute_async.go` | New: `Prefer` parsing, execution-id resolution, header constants. |
| `internal/api/execute_handlers.go` | Builds a `cellExecution` after validation; picks synchronous vs asynchronous; writes `200` or `202`. |
| `internal/api/ws.go` | Running-marker TTL and its refresh. |
| `internal/api/execute_async_test.go` | New: `202` contract, id validation, synchronous validation errors, broadcast correlation. |
| `internal/api/ws_test.go` | Running-marker refresh test. |
| `web/src/api/client.ts` | `Prefer` / `X-Aether-Execution-Id` request options. |
| `web/src/hooks/useNotebookWs.ts` | Forwards execution metadata from `cell_output` to the page. |
| `web/src/hooks/useNotebookWs.test.ts` | Metadata passthrough test. |
| `web/src/utils/pendingExecutions.ts` | New: pending-run registry (id ↔ cell), completion awaiters, id generation. |
| `web/src/utils/pendingExecutions.test.ts` | New unit tests. |
| `web/src/pages/NotebookPage.tsx` | Uses the registry, sends the headers, handles `202`. |

---

### Task 1: Extract the run lifecycle into one function

This is a pure refactor: behaviour, persisted data and broadcasts must be identical. The existing API suite is the safety net.

**Files:**
- Create: `internal/api/cell_execution.go`
- Modify: `internal/api/execute_handlers.go:120-128` (executor ownership) and `:188-328` (the execution body)

- [ ] **Step 1: Confirm the baseline is green**

Run: `task test:api`
Expected: PASS. If anything fails here, fix it before touching the code.

- [ ] **Step 2: Create the execution owner**

Create `internal/api/cell_execution.go`:

```go
package api

import (
	"context"
	"encoding/json"
	"net/http"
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
	cleaned := false
	cleanup := func() {
		if cleaned {
			return
		}
		cleaned = true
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
	s.hub.Broadcast(run.NotebookID, map[string]any{
		"type": "cell_output", "cell_id": run.CellID,
		"outputs": cellOutputs, "user_email": run.UserEmail,
	})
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
```

- [ ] **Step 3: Hand executor ownership to the run**

In `internal/api/execute_handlers.go`, find:

```go
	exec := opened.Exec
	defer exec.Close()
	connectTime := time.Since(connectStart).Milliseconds()
```

and replace it with:

```go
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
```

`runCellExecution` closes the executor on every path, including the asynchronous one where the request has already returned. The deferred guard covers every early return between opening the executor and the hand-off; set `handedOff = true` immediately before calling `runCellExecution`.

- [ ] **Step 4: Replace the inline execution body**

In `internal/api/execute_handlers.go`, delete everything from `bgCtx := context.Background()` down to the closing brace of `handleExecuteCell` (the block that builds the execution context, broadcasts `cell_executing`, executes, persists, broadcasts, writes the response and audits) and replace it with:

```go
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
		ExecutionID:   uuid.New().String(),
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

	handedOff = true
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
```

- [ ] **Step 5: Build and remove imports that became unused**

Run: `go build ./...`
Expected: the compiler names unused imports in `internal/api/execute_handlers.go` (typically `encoding/json`, `errors`, `strings`, `time`, `audit`, `executor`, `models` may move; `models` is still used by the cell validation above). Remove exactly the ones the compiler reports and re-run.
Expected: no output.

- [ ] **Step 6: Run the API suite**

Run: `task test:api`
Expected: PASS, identical to Step 1. If anything changed, the refactor is wrong — fix it before committing.

- [ ] **Step 7: Commit**

```bash
git add internal/api/cell_execution.go internal/api/execute_handlers.go
git commit -m "refactor(api): extract the cell run lifecycle into runCellExecution"
```

---

### Task 2: Accept asynchronous execution

**Files:**
- Create: `internal/api/execute_async.go`
- Create: `internal/api/execute_async_test.go`
- Create: `internal/api/execute_async_internal_test.go`
- Modify: `internal/api/execute_handlers.go` (the `run := cellExecution{…}` block from Task 1)

- [ ] **Step 1: Write the failing tests**

Create `internal/api/execute_async_test.go`:

```go
package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/api"
)

// executeCellAsync posts an execution request with the asynchronous preference.
func executeCellAsync(t *testing.T, srv *api.Server, token, nbID, cellID, executionID string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("POST", "/api/v1/notebooks/"+nbID+"/cells/"+cellID+"/execute", bytes.NewReader([]byte(`{"parameters":{}}`)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-AETHER-Admin-Mode", "true")
	req.Header.Set("Prefer", "respond-async")
	if executionID != "" {
		req.Header.Set("X-Aether-Execution-Id", executionID)
	}
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	return rec
}

func TestExecuteCellAsyncReturnsAccepted(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, fmt.Sprintf("exec-async-%d@example.com", time.Now().UnixNano()), "Async Org")
	connID := createConnector(t, srv, token)
	nbID := createNotebook(t, srv, token, "Async NB")
	cellID := createCell(t, srv, token, nbID, "sql", "SELECT 1 AS result", connID)

	execID := uuid.NewString()
	rec := executeCellAsync(t, srv, token, nbID, cellID, execID)

	require.Equal(t, http.StatusAccepted, rec.Code)
	require.Equal(t, "respond-async", rec.Header().Get("Preference-Applied"))

	var body map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	require.Equal(t, "running", body["status"])
	require.Equal(t, execID, body["execution_id"])
	require.NotContains(t, body, "outputs")

	// The run finishes in the background and persists its result, so a reload
	// recovers it even if the WebSocket was down. outputs is jsonb, whose text
	// rendering reorders keys and adds spaces, so decode it instead of matching
	// the marshalled bytes.
	require.Eventually(t, func() bool {
		var raw []byte
		err := srv.DB().Pool.QueryRow(context.Background(),
			`SELECT outputs FROM cells WHERE id = $1`, cellID).Scan(&raw)
		if err != nil {
			return false
		}
		var outputs []struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(raw, &outputs) != nil {
			return false
		}
		return len(outputs) == 1 && outputs[0].Type == "table"
	}, 10*time.Second, 100*time.Millisecond)
}

func TestExecuteCellAsyncGeneratesExecutionID(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, fmt.Sprintf("exec-async-gen-%d@example.com", time.Now().UnixNano()), "Async Gen Org")
	connID := createConnector(t, srv, token)
	nbID := createNotebook(t, srv, token, "Async Gen NB")
	cellID := createCell(t, srv, token, nbID, "sql", "SELECT 1", connID)

	rec := executeCellAsync(t, srv, token, nbID, cellID, "not-a-uuid")

	require.Equal(t, http.StatusAccepted, rec.Code)
	var body map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	got, ok := body["execution_id"].(string)
	require.True(t, ok)
	require.NotEqual(t, "not-a-uuid", got)
	_, err := uuid.Parse(got)
	require.NoError(t, err, "a malformed supplied id must be replaced by a generated UUID")
}

// Validation must fail before the response is accepted: an asynchronous caller
// must never receive 202 and then discover the problem in the stream.
func TestExecuteCellAsyncStillFailsValidationSynchronously(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, fmt.Sprintf("exec-async-missing-%d@example.com", time.Now().UnixNano()), "Async Missing Org")
	nbID := createNotebook(t, srv, token, "Async Missing NB")

	rec := executeCellAsync(t, srv, token, nbID, uuid.NewString(), uuid.NewString())

	require.Equal(t, http.StatusNotFound, rec.Code)
}
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `go test ./internal/api/ -run 'TestExecuteCellAsync' -count=1`
Expected: FAIL — the endpoint returns `200`, so `require.Equal(http.StatusAccepted, …)` fails.

- [ ] **Step 3: Add the preference parsing**

Create `internal/api/execute_async.go`:

```go
package api

import (
	"net/http"
	"strings"

	"github.com/google/uuid"
)

// preferAsync is the RFC 7240 preference that asks the server not to hold the
// response until a query finishes.
const preferAsync = "respond-async"

// executionIDHeader lets a caller name its own run. The caller registers the id
// before sending, so a result that arrives over the WebSocket just before the
// HTTP response is still attributable to that request.
const executionIDHeader = "X-Aether-Execution-Id"

// wantsAsyncResponse reports whether the request asked for respond-async. Prefer
// is a comma-separated preference list and parameters after ";" are ignored.
func wantsAsyncResponse(r *http.Request) bool {
	for _, value := range r.Header.Values("Prefer") {
		for _, part := range strings.Split(value, ",") {
			name := strings.TrimSpace(strings.SplitN(part, ";", 2)[0])
			if strings.EqualFold(name, preferAsync) {
				return true
			}
		}
	}
	return false
}

// requestExecutionID returns the caller's execution id when it is a well-formed
// UUID, otherwise a new one. It is a correlation label, never an authorization
// token: nothing is looked up by it.
func requestExecutionID(r *http.Request) string {
	if candidate := strings.TrimSpace(r.Header.Get(executionIDHeader)); candidate != "" {
		if _, err := uuid.Parse(candidate); err == nil {
			return candidate
		}
	}
	return uuid.NewString()
}
```

- [ ] **Step 4: Branch on the preference in the handler**

In `internal/api/execute_handlers.go`, change the execution id to the request's:

```go
		ExecutionID:   requestExecutionID(r),
```

Then, immediately after the `run := cellExecution{…}` literal and before `out := s.runCellExecution(run)`, insert:

```go
	if wantsAsyncResponse(r) {
		go s.runCellExecution(run)
		w.Header().Set("Preference-Applied", preferAsync)
		writeJSON(w, http.StatusAccepted, map[string]any{
			"status":       "running",
			"execution_id": run.ExecutionID,
		})
		return
	}
```

- [ ] **Step 5: Build and remove imports that became unused**

Run: `go build ./...`
Expected: if `github.com/google/uuid` is no longer referenced by
`internal/api/execute_handlers.go`, the compiler reports it as unused. Remove
only that import and re-run.
Expected: no output.

- [ ] **Step 6: Run the tests and confirm they pass**

Run: `go test ./internal/api/ -run 'TestExecuteCellAsync' -count=1`
Expected: PASS.

- [ ] **Step 7: Pin the preference parser**

Create `internal/api/execute_async_internal_test.go` (package `api`, so the unexported
`wantsAsyncResponse` is reachable):

```go
package api

import (
	"net/http/httptest"
	"testing"
)

// TestWantsAsyncResponse pins the Prefer parsing: RFC 7240 allows a
// comma-separated preference list, parameters after ";", and a repeated header.
func TestWantsAsyncResponse(t *testing.T) {
	tests := []struct {
		name   string
		values []string
		want   bool
	}{
		{name: "no header", values: nil, want: false},
		{name: "bare preference", values: []string{"respond-async"}, want: true},
		{name: "with parameters", values: []string{"respond-async; foo=bar"}, want: true},
		{name: "surrounding whitespace", values: []string{"  respond-async ; wait=5"}, want: true},
		{name: "mixed case", values: []string{"Respond-Async"}, want: true},
		{name: "upper case", values: []string{"RESPOND-ASYNC"}, want: true},
		{name: "other preference only", values: []string{"return=minimal"}, want: false},
		{name: "preference second in a list", values: []string{"return=minimal, respond-async"}, want: true},
		{name: "second header value", values: []string{"return=minimal", "respond-async"}, want: true},
		{name: "two values without the preference", values: []string{"return=minimal", "wait=5"}, want: false},
		{name: "empty value", values: []string{""}, want: false},
		{name: "prefix of the preference", values: []string{"respond-asyncx"}, want: false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest("POST", "/", nil)
			for _, value := range tt.values {
				req.Header.Add("Prefer", value)
			}
			if got := wantsAsyncResponse(req); got != tt.want {
				t.Fatalf("wantsAsyncResponse(%q) = %v, want %v", tt.values, got, tt.want)
			}
		})
	}
}
```

Run: `go test ./internal/api/ -run 'TestWantsAsyncResponse' -count=1`
Expected: PASS.

- [ ] **Step 8: Confirm the synchronous path is untouched**

Run: `go test ./internal/api/ -run 'TestExecuteCell$|TestExecuteCellLimitWithTrailingSemicolon|TestPermissions|TestAudit' -count=1`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add internal/api/execute_async.go internal/api/execute_async_test.go internal/api/execute_async_internal_test.go internal/api/execute_handlers.go
git commit -m "feat(api): accept respond-async on cell execution"
```

---

### Task 3: Publish the result metadata the client needs

**Files:**
- Modify: `internal/api/cell_execution.go` (both `cell_output` broadcasts)
- Test: `internal/api/execute_async_test.go` (append)

- [ ] **Step 1: Write the failing test**

Append to `internal/api/execute_async_test.go` (add `strings` and `github.com/gorilla/websocket` to the imports; `net/http`, `bytes` and `time` are already there from Task 2):

```go
// A client that ran a cell asynchronously learns the outcome only from the
// notebook socket, so the broadcast must carry the execution id and the metrics
// the synchronous response used to carry.
func TestExecuteCellAsyncBroadcastsExecutionMetadata(t *testing.T) {
	srv := setupTestServer(t)
	ts := httptest.NewServer(srv)
	defer ts.Close()

	token := registerAndGetToken(t, srv, fmt.Sprintf("exec-async-ws-%d@example.com", time.Now().UnixNano()), "Async WS Org")
	connID := createConnector(t, srv, token)
	nbID := createNotebook(t, srv, token, "Async WS NB")
	cellID := createCell(t, srv, token, nbID, "sql", "SELECT 1 AS result", connID)

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws/notebooks/" + nbID
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, map[string][]string{"Authorization": {"Bearer " + token}})
	require.NoError(t, err)
	defer conn.Close()

	// Give the server's read loop time to register the connection in the room.
	time.Sleep(100 * time.Millisecond)

	execID := uuid.NewString()
	req, err := http.NewRequest("POST", ts.URL+"/api/v1/notebooks/"+nbID+"/cells/"+cellID+"/execute", bytes.NewReader([]byte(`{"parameters":{}}`)))
	require.NoError(t, err)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-AETHER-Admin-Mode", "true")
	req.Header.Set("Prefer", "respond-async")
	req.Header.Set("X-Aether-Execution-Id", execID)

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	require.Equal(t, http.StatusAccepted, resp.StatusCode)

	deadline := time.Now().Add(15 * time.Second)
	for {
		require.NoError(t, conn.SetReadDeadline(deadline))
		_, data, err := conn.ReadMessage()
		require.NoError(t, err)

		var msg map[string]any
		require.NoError(t, json.Unmarshal(data, &msg))
		if msg["type"] != "cell_output" || msg["cell_id"] != cellID {
			continue
		}

		require.Equal(t, execID, msg["execution_id"])
		metrics, ok := msg["metrics"].(map[string]any)
		require.True(t, ok, "cell_output must carry metrics")
		require.Contains(t, metrics, "total_time_ms")
		require.Contains(t, metrics, "query_time_ms")
		break
	}
}

// A failed asynchronous run must be as legible as a failed synchronous one: the
// broadcast carries the execution id and duration plus the error output, so the
// caller's pending run resolves instead of hanging.
func TestExecuteCellAsyncBroadcastsErrorEnvelope(t *testing.T) {
	srv := setupTestServer(t)
	ts := httptest.NewServer(srv)
	defer ts.Close()

	token := registerAndGetToken(t, srv, fmt.Sprintf("exec-async-err-%d@example.com", time.Now().UnixNano()), "Async Err Org")
	connID := createConnector(t, srv, token)
	nbID := createNotebook(t, srv, token, "Async Err NB")
	cellID := createCell(t, srv, token, nbID, "sql", "SELECT * FROM definitely_missing_table_xyz", connID)

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws/notebooks/" + nbID
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, map[string][]string{"Authorization": {"Bearer " + token}})
	require.NoError(t, err)
	defer conn.Close()

	// Give the server's read loop time to register the connection in the room.
	time.Sleep(100 * time.Millisecond)

	execID := uuid.NewString()
	req, err := http.NewRequest("POST", ts.URL+"/api/v1/notebooks/"+nbID+"/cells/"+cellID+"/execute", bytes.NewReader([]byte(`{"parameters":{}}`)))
	require.NoError(t, err)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-AETHER-Admin-Mode", "true")
	req.Header.Set("Prefer", "respond-async")
	req.Header.Set("X-Aether-Execution-Id", execID)

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	require.Equal(t, http.StatusAccepted, resp.StatusCode)

	deadline := time.Now().Add(15 * time.Second)
	for {
		require.NoError(t, conn.SetReadDeadline(deadline))
		_, data, err := conn.ReadMessage()
		require.NoError(t, err)

		var msg map[string]any
		require.NoError(t, json.Unmarshal(data, &msg))
		if msg["type"] != "cell_output" || msg["cell_id"] != cellID {
			continue
		}

		require.Equal(t, execID, msg["execution_id"])
		require.Contains(t, msg, "total_time_ms")
		require.NotContains(t, msg, "metrics")
		require.NotContains(t, msg, "routing")

		outputs, ok := msg["outputs"].([]any)
		require.True(t, ok, "cell_output must carry outputs")
		require.Len(t, outputs, 1)
		first, ok := outputs[0].(map[string]any)
		require.True(t, ok)
		require.Equal(t, "error", first["type"])
		break
	}

	// Drain the background run so it cannot outlive the test server.
	require.Eventually(t, func() bool {
		var outputs string
		err := srv.DB().Pool.QueryRow(context.Background(),
			`SELECT outputs::text FROM cells WHERE id = $1`, cellID).Scan(&outputs)
		return err == nil && strings.Contains(outputs, `"error"`)
	}, 10*time.Second, 100*time.Millisecond)
}
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `go test ./internal/api/ -run 'TestExecuteCellAsyncBroadcastsExecutionMetadata' -count=1`
Expected: FAIL — `cell_output must carry metrics`.

- [ ] **Step 3: Add the metadata to both broadcasts**

In `internal/api/cell_execution.go`, the error-path broadcast becomes:

```go
		s.hub.Broadcast(run.NotebookID, map[string]any{
			"type": "cell_output", "cell_id": run.CellID,
			"outputs": []models.Output{errOutput}, "user_email": run.UserEmail,
			"execution_id": run.ExecutionID, "total_time_ms": totalMS,
		})
```

The success-path broadcast becomes:

```go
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
```

`metrics` and `routing` are the same values the synchronous response returns, so both transports describe a run identically.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `go test ./internal/api/ -run 'TestExecuteCellAsync' -count=1`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add internal/api/cell_execution.go internal/api/execute_async_test.go
git commit -m "feat(api): broadcast execution metadata with cell results"
```

---

### Task 4: Keep the running marker alive for the length of the run

**Files:**
- Modify: `internal/api/ws.go`
- Modify: `internal/api/cell_execution.go`
- Test: `internal/api/ws_test.go` (append)
- Test: `internal/api/keepalive_internal_test.go` (new)

- [ ] **Step 1: Write the failing test**

Append to `internal/api/ws_test.go` (add `context`, `os`, `strconv`,
`github.com/redis/go-redis/v9`, `github.com/stretchr/testify/require` to the
imports):

```go
// The running marker has a short TTL so a crashed process cannot leave a cell
// marked as running forever. A run that outlives that TTL must refresh it, or a
// reload after a few minutes would show an idle cell while the query continues.
func TestHubKeepRunningRefreshesMarker(t *testing.T) {
	srv := setupTestServer(t)

	redisURL := os.Getenv("AETHER_REDIS_URL")
	if redisURL == "" {
		redisURL = "redis://localhost:6379"
	}
	opts, err := redis.ParseURL(redisURL)
	require.NoError(t, err)
	rdb := redis.NewClient(opts)
	t.Cleanup(func() { rdb.Close() })

	ctx := context.Background()
	cellID := "keepalive-" + strconv.FormatInt(time.Now().UnixNano(), 10)
	t.Cleanup(func() { rdb.Del(ctx, "cell:running:"+cellID) })

	srv.Hub().SetRunning(cellID, "nb-keepalive", time.Now())
	require.NoError(t, rdb.Expire(ctx, "cell:running:"+cellID, time.Second).Err())

	srv.Hub().KeepRunning(cellID)

	ttl, err := rdb.TTL(ctx, "cell:running:"+cellID).Result()
	require.NoError(t, err)
	require.Greater(t, ttl, 4*time.Minute, "keepalive must restore the full running TTL")

	// KeepRunning must never re-create a marker that has been released: the run
	// stops its ticker before deleting, so this is the property that ordering
	// protects.
	srv.Hub().UnsetRunning(cellID)
	srv.Hub().KeepRunning(cellID)

	exists, err := rdb.Exists(ctx, "cell:running:"+cellID).Result()
	require.NoError(t, err)
	require.Zero(t, exists, "KeepRunning must not recreate a deleted marker")
}
```

The last assertion is the invariant the run relies on: a released marker stays
released. It holds for `KeepRunning` itself; the ordering that makes it hold for
a live run — stop the ticker before releasing — is pinned by the next test.

```go
package api

import (
	"context"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"
)

// TestStartRunningKeepaliveRefreshesThenJoins proves a live run renews its marker
// and that stop returns only after the goroutine exited, so no tick can run
// after the marker is released.
func TestStartRunningKeepaliveRefreshesThenJoins(t *testing.T) {
	previous := runningCellKeepalive
	runningCellKeepalive = 10 * time.Millisecond
	t.Cleanup(func() { runningCellKeepalive = previous })

	redisURL := os.Getenv("AETHER_REDIS_URL")
	if redisURL == "" {
		redisURL = "redis://localhost:6379"
	}
	opts, err := redis.ParseURL(redisURL)
	require.NoError(t, err)
	rdb := redis.NewClient(opts)
	t.Cleanup(func() { rdb.Close() })

	ctx := context.Background()
	cellID := "keepalive-tick-" + strconv.FormatInt(time.Now().UnixNano(), 10)
	t.Cleanup(func() { rdb.Del(ctx, "cell:running:"+cellID) })

	// A bare hub is enough: the keepalive touches only the in-memory entry and
	// the Redis marker.
	hub := &Hub{rdb: rdb}
	srv := &Server{hub: hub}

	hub.SetRunning(cellID, "nb", time.Now())
	require.NoError(t, rdb.Expire(ctx, "cell:running:"+cellID, time.Second).Err())

	stop := srv.startRunningKeepalive(cellID)
	require.Eventually(t, func() bool {
		ttl, err := rdb.TTL(ctx, "cell:running:"+cellID).Result()
		return err == nil && ttl > 30*time.Second
	}, 2*time.Second, 10*time.Millisecond, "a live run keeps refreshing its marker")

	stop()

	// stop joined the goroutine, so no tick can arrive afterwards.
	require.NoError(t, rdb.Del(ctx, "cell:running:"+cellID).Err())
	time.Sleep(50 * time.Millisecond)
	exists, err := rdb.Exists(ctx, "cell:running:"+cellID).Result()
	require.NoError(t, err)
	require.Zero(t, exists, "no tick may run after stop returns")

	stop() // idempotent
}
```

It lives in `package api` because it shrinks `runningCellKeepalive` and builds a
bare `Hub` (`NewHub` would start a listener goroutine).

- [ ] **Step 2: Run the test and confirm it fails**

Run: `go test ./internal/api/ -run 'TestHubKeepRunningRefreshesMarker' -count=1`
Expected: FAIL — `srv.Hub().KeepRunning undefined`.

- [ ] **Step 3: Name the TTL and add the refresh**

In `internal/api/ws.go`, above `type Hub struct`, add:

```go
// runningCellTTL bounds how long a running marker outlives its writer. It is
// refreshed while a run is alive (see Hub.KeepRunning), so a short TTL still
// self-heals after a crash without hiding a long run from other clients.
const runningCellTTL = 5 * time.Minute

// runningCellKeepalive is how often a live run refreshes its marker. It is a var
// rather than a const only so tests can shrink the interval.
var runningCellKeepalive = time.Minute
```

In `Hub.SetRunning`, replace the literal TTL:

```go
		h.rdb.Set(context.Background(), "cell:running:"+cellID, data, runningCellTTL)
```

Add, after `UnsetRunning`:

```go
// KeepRunning refreshes the running marker of a cell that is still executing.
// Without it, a run longer than runningCellTTL would disappear from the marker
// set used by the connect-time sync and by other replicas.
func (h *Hub) KeepRunning(cellID string) {
	value, ok := h.runningCells.Load(cellID)
	if !ok || h.rdb == nil {
		return
	}
	info, ok := value.(runningCellInfo)
	if !ok {
		return
	}
	data, err := json.Marshal(info)
	if err != nil {
		return
	}
	h.rdb.Set(context.Background(), "cell:running:"+cellID, data, runningCellTTL)
}
```

- [ ] **Step 4: Run the test and confirm it passes**

Run: `go test ./internal/api/ -run 'TestHubKeepRunningRefreshesMarker' -count=1`
Expected: PASS.

- [ ] **Step 5: Wire the keepalive into the run**

The stop must **join** the ticker goroutine, and `cleanup` must call it before
releasing the marker. Signalling alone is not enough: a tick that passed its
`Load` just before `close(done)` would still land its `SET` after
`UnsetRunning`, re-creating `cell:running:<id>` with a fresh TTL. Nothing expires
a marker loaded by `loadRunningCellsFromRedis`, so a replica starting in that
window would adopt a phantom for the life of the process.

In `internal/api/cell_execution.go` (add `sync` to the imports), forward-declare
the stop before `cleanup`, call it first inside `cleanup`, and assign it after
`SetRunning`:

```go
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
```

```go
	s.hub.SetRunning(run.CellID, run.NotebookID, execStart)
	stopKeepalive = s.startRunningKeepalive(run.CellID)
```

The deferred `cleanup()` still covers panics before and after the assignment (the
no-op stop is harmless), and `sync.Once` makes a second call safe.

Append to the same file:

```go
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
```

- [ ] **Step 6: Run the API suite with the race detector**

Run: `go test -race ./internal/api/ -run 'TestExecuteCell|TestHubKeepRunning|TestStartRunningKeepalive' -count=1`
Expected: PASS, no data race (the stop is idempotent, so a second call cannot
double-close or double-join).

- [ ] **Step 7: Commit**

```bash
git add internal/api/ws.go internal/api/cell_execution.go internal/api/ws_test.go internal/api/keepalive_internal_test.go
git commit -m "feat(api): keep the running marker alive while a cell executes"
```

---

### Task 5: Let the browser ask for asynchronous execution

**Files:**
- Modify: `web/src/api/client.ts`

- [ ] **Step 1: Extend the request options**

In `web/src/api/client.ts`, add above `async function request`:

```ts
export interface RequestOptions {
  binary?: boolean
  signal?: AbortSignal
  /** Ask the server to return 202 immediately and deliver the result over the WebSocket. */
  async?: boolean
  /** Client-generated execution id, echoed in the 202 and in `cell_output` events. */
  executionId?: string
}
```

Change the `request` signature's options parameter from the inline object to `RequestOptions`:

```ts
async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: RequestOptions,
): Promise<T> {
```

After the admin-mode header block, before `fetch`, add:

```ts
  if (options?.async) {
    headers['Prefer'] = 'respond-async'
  }
  if (options?.executionId) {
    headers['X-Aether-Execution-Id'] = options.executionId
  }
```

Change `api.post` to accept the new options:

```ts
  post: <T>(path: string, body?: unknown, options?: RequestOptions) => request<T>('POST', path, body, options),
```

- [ ] **Step 2: Verify the build**

Run: `cd web && npm run build`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add web/src/api/client.ts
git commit -m "feat(web): allow requests to opt into asynchronous execution"
```

---

### Task 6: Track pending runs and correlate broadcasts

**Files:**
- Create: `web/src/utils/pendingExecutions.ts`
- Create: `web/src/utils/pendingExecutions.test.ts`

- [ ] **Step 1: Write the failing test**

Create `web/src/utils/pendingExecutions.test.ts` (eleven tests):

```ts
import { describe, it, expect, vi } from 'vitest'
import { PendingExecutions, newExecutionId } from './pendingExecutions'

describe('PendingExecutions', () => {
  it('recognises its own execution id and ignores foreign ones', () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')

    expect(pending.isOwn('exec-1', 'cell-1')).toBe(true)
    expect(pending.isOwn('exec-2', 'cell-1')).toBe(false)
    expect(pending.isOwn(undefined, 'cell-1')).toBe(true) // marker without an id
    expect(pending.has('cell-1')).toBe(true)
  })

  it('stops recognising a run once it finishes', () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    pending.finish('exec-1', 'cell-1')

    expect(pending.isOwn('exec-1', 'cell-1')).toBe(false)
    expect(pending.has('cell-1')).toBe(false)
  })

  it('does not treat another cell as the same run', () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    expect(pending.isOwn('exec-1', 'cell-2')).toBe(false)
  })

  it('resolves awaiters when the run finishes', async () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    const done = pending.wait('exec-1')
    pending.finish('exec-1', 'cell-1')
    await expect(done).resolves.toBeUndefined()
  })

  it('clears state and releases every waiter', async () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    const done = pending.wait('exec-1')
    pending.clear()

    await expect(done).resolves.toBeUndefined()
    expect(pending.has('cell-1')).toBe(false)
  })

  it('generates a UUID v4-shaped id', () => {
    expect(newExecutionId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  })

  it('finish without an id clears every run recorded for the cell', () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    pending.finish(undefined, 'cell-1')

    expect(pending.has('cell-1')).toBe(false)
    expect(pending.isOwn('exec-1', 'cell-1')).toBe(false)
  })

  it('finishing one run keeps a sibling run on the same cell', () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    pending.start('exec-2', 'cell-1')
    pending.finish('exec-1', 'cell-1')

    expect(pending.has('cell-1')).toBe(true)
    expect(pending.isOwn('exec-2', 'cell-1')).toBe(true)
    expect(pending.isOwn('exec-1', 'cell-1')).toBe(false)
  })

  it('resolves immediately when waiting on a run that already finished', async () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    pending.finish('exec-1', 'cell-1')

    await expect(pending.wait('exec-1')).resolves.toBeUndefined()
  })

  it('releases every waiter when finishing without an id', async () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    pending.start('exec-2', 'cell-1')
    const first = pending.wait('exec-1')
    const second = pending.wait('exec-2')

    pending.finish(undefined, 'cell-1')

    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
  })

  it('generates a v4-shaped id without crypto.randomUUID', () => {
    vi.stubGlobal('crypto', {})
    try {
      expect(newExecutionId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `cd web && npx vitest run src/utils/pendingExecutions.test.ts`
Expected: FAIL — cannot resolve `./pendingExecutions`.

- [ ] **Step 3: Implement the registry**

Create `web/src/utils/pendingExecutions.ts`:

```ts
/**
 * Tracks the cell runs this client is waiting on. The caller registers an
 * execution id before sending the request, so a WebSocket result that arrives
 * before the HTTP response is still recognised as its own (and one that belongs
 * to a collaborator is not).
 *
 * A cell may have more than one run recorded — a double-click, or "run all"
 * firing again — and each is keyed by its execution id. The cell entry
 * disappears only when its last run finishes.
 */
export class PendingExecutions {
  private readonly byCell = new Map<string, Set<string>>() // cellId -> execution ids
  private readonly waiters = new Map<string, Array<() => void>>()

  start(executionId: string, cellId: string): void {
    const ids = this.byCell.get(cellId) ?? new Set<string>()
    ids.add(executionId)
    this.byCell.set(cellId, ids)
  }

  /**
   * True when this execution id belongs to a run this client started, or — when
   * the server sends no id — when this cell has a run in flight. The fallback is
   * a compatibility trade-off: against such a server, a collaborator's id-less
   * result for the same cell is indistinguishable from ours.
   */
  isOwn(executionId: string | undefined, cellId: string): boolean {
    const ids = this.byCell.get(cellId)
    if (!ids) return false
    if (executionId) return ids.has(executionId)
    return true
  }

  has(cellId: string): boolean {
    const ids = this.byCell.get(cellId)
    return ids !== undefined && ids.size > 0
  }

  /**
   * Resolves when the matching run reports a result. It resolves immediately for
   * an id this client is not tracking — already finished, or never started — so a
   * caller waiting on a lost broadcast cannot hang.
   */
  wait(executionId: string): Promise<void> {
    if (!this.isTracked(executionId)) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      const list = this.waiters.get(executionId) ?? []
      list.push(resolve)
      this.waiters.set(executionId, list)
    })
  }

  /**
   * Records that a run reported a result. With no execution id the message
   * cannot be attributed, so every run recorded for the cell is cleared — the
   * deliberate trade-off of supporting a server that sends no id.
   */
  finish(executionId: string | undefined, cellId: string): void {
    const ids = this.byCell.get(cellId)
    const finishing = executionId ? [executionId] : ids ? Array.from(ids) : []
    if (ids) {
      for (const id of finishing) ids.delete(id)
      if (ids.size === 0) this.byCell.delete(cellId)
    }
    for (const id of finishing) this.resolveWaiters(id)
  }

  clear(): void {
    this.byCell.clear()
    this.waiters.forEach((list) => list.forEach((resolve) => resolve()))
    this.waiters.clear()
  }

  private isTracked(executionId: string): boolean {
    for (const ids of this.byCell.values()) {
      if (ids.has(executionId)) return true
    }
    return false
  }

  private resolveWaiters(executionId: string): void {
    const list = this.waiters.get(executionId)
    this.waiters.delete(executionId)
    list?.forEach((resolve) => resolve())
  }
}

/**
 * A UUID v4 for `X-Aether-Execution-Id`. `crypto.randomUUID` needs a secure
 * context; fall back to a spec-shaped random value elsewhere (tests, plain-HTTP
 * development).
 */
export function newExecutionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0
    const value = char === 'x' ? random : (random & 0x3) | 0x8
    return value.toString(16)
  })
}
```

- [ ] **Step 4: Run the test and confirm it passes**

Run: `cd web && npx vitest run src/utils/pendingExecutions.test.ts`
Expected: PASS (eleven tests).

- [ ] **Step 5: Commit**

```bash
git add web/src/utils/pendingExecutions.ts web/src/utils/pendingExecutions.test.ts docs/plans/2026-12-04-async-cell-execution-plan.md
git commit -m "feat(web): add a pending-execution registry"
```

---

### Task 7: Forward execution metadata from the socket

**Files:**
- Modify: `web/src/hooks/useNotebookWs.ts`
- Test: `web/src/hooks/useNotebookWs.test.ts` (append)
- Also (minimal caller adaptation): `web/src/pages/NotebookPage.tsx` — it is the hook's only caller, so the signature change must be absorbed here to keep the tree compiling. Task 8 does the real wiring.

- [ ] **Step 1: Write the failing test**

First extend the hook import so the helper below can name the callback type:

```ts
import { useNotebookWs, shouldFlashExecutingCell, type CellOutputMeta } from './useNotebookWs'
```

Then append to `web/src/hooks/useNotebookWs.test.ts`:

```ts
describe('useNotebookWs cell_output', () => {
  // Typed rather than `ReturnType<typeof vi.fn>`: a bare mock is not assignable
  // to the hook's callback signature, so `tsc -b` would reject it.
  async function renderOutputHook(spy: (cellId: string, outputs: Array<{ type: string; data: unknown }>, meta: CellOutputMeta) => void) {
    const hook = renderHook(() => useNotebookWs('nb-1', spy))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    return hook
  }

  it('forwards the execution metadata carried by a result', async () => {
    const spy = vi.fn()
    const { unmount } = await renderOutputHook(spy)

    emit(lastSocket(), {
      type: 'cell_output',
      cell_id: 'c1',
      outputs: [{ type: 'table', data: { columns: [], rows: [] } }],
      user_email: 'human@example.com',
      execution_id: 'exec-1',
      total_time_ms: 1200,
      metrics: { connect_time_ms: 4, query_time_ms: 1200, render_time_ms: 2, total_time_ms: 1206 },
      routing: { connector_id: 'conn-1' },
    })

    expect(spy).toHaveBeenCalledWith(
      'c1',
      [{ type: 'table', data: { columns: [], rows: [] } }],
      {
        userEmail: 'human@example.com',
        totalTimeMs: 1200,
        executionId: 'exec-1',
        metrics: { connect_time_ms: 4, query_time_ms: 1200, render_time_ms: 2, total_time_ms: 1206 },
        routing: { connector_id: 'conn-1' },
      },
    )
    unmount()
  })

  it('still delivers results that carry no metadata', async () => {
    const spy = vi.fn()
    const { unmount } = await renderOutputHook(spy)

    emit(lastSocket(), { type: 'cell_output', cell_id: 'c2', outputs: [] })

    expect(spy).toHaveBeenCalledWith('c2', [], {
      userEmail: undefined,
      totalTimeMs: undefined,
      executionId: undefined,
      metrics: undefined,
      routing: undefined,
    })
    unmount()
  })
})
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `cd web && npx vitest run src/hooks/useNotebookWs.test.ts`
Expected: FAIL — the callback receives four positional arguments, not `(cellId, outputs, meta)`. Both new tests report the received call as `[ 'c1', [...], 'human@example.com', 1200 ]` / `[ 'c2', [], undefined, undefined ]`.

- [ ] **Step 3: Change the callback shape**

In `web/src/hooks/useNotebookWs.ts`, add above the hook:

```ts
export interface CellOutputMetrics {
  connect_time_ms: number
  query_time_ms: number
  render_time_ms: number
  total_time_ms: number
}

export interface CellOutputMeta {
  userEmail?: string
  totalTimeMs?: number
  executionId?: string
  metrics?: CellOutputMetrics
  routing?: unknown
}
```

Change the parameter type:

```ts
  onCellOutput?: (cellId: string, outputs: Array<{ type: string; data: unknown }>, meta: CellOutputMeta) => void,
```

Change the dispatch branch:

```ts
        if (msg.type === 'cell_output' && onCellOutputRef.current) {
          onCellOutputRef.current(msg.cell_id, msg.outputs, {
            userEmail: msg.user_email,
            totalTimeMs: msg.total_time_ms,
            executionId: msg.execution_id,
            metrics: msg.metrics,
            routing: msg.routing,
          })
        } else if (msg.type === 'cell_metadata_changed' && onCellMetadataChangedRef.current) {
```

- [ ] **Step 4: Run the test and confirm it passes**

Run: `cd web && npx vitest run src/hooks/useNotebookWs.test.ts`
Expected: PASS (fourteen tests).

- [ ] **Step 5: Keep the tree compiling (minimal caller adaptation)**

In `web/src/pages/NotebookPage.tsx`, the `useNotebookWs` callback currently starts:

```ts
  useNotebookWs(id, useCallback((cellId: string, outputs: Array<{ type: string; data: unknown }>, userEmail?: string, totalTimeMs?: number) => {
```

Change the third/fourth parameters to a single `meta: CellOutputMeta` and destructure at the top of the body:

```ts
  useNotebookWs(id, useCallback((cellId: string, outputs: Array<{ type: string; data: unknown }>, meta: CellOutputMeta) => {
    const { userEmail, totalTimeMs } = meta
```

Import the type (keeping the existing value imports):

```ts
import { useNotebookWs, shouldFlashExecutingCell, type CellOutputMeta } from '../hooks/useNotebookWs'
```

Change nothing else in that callback — Task 8 rewires the rest.

- [ ] **Step 6: Run the tests and the build**

Run: `cd web && npx vitest run src/hooks/useNotebookWs.test.ts` → PASS.
Run: `cd web && npm run build` → PASS (this proves the caller adaptation type-checks).

- [ ] **Step 7: Commit**

```bash
git add web/src/hooks/useNotebookWs.ts web/src/hooks/useNotebookWs.test.ts web/src/pages/NotebookPage.tsx docs/plans/2026-12-04-async-cell-execution-plan.md
git commit -m "feat(web): forward execution metadata from cell results"
```

---

### Task 8: Run cells asynchronously from the notebook

**Files:**
- Modify: `web/src/pages/NotebookPage.tsx`
- Modify: `web/src/hooks/useNotebookWs.ts` (parameter type of the scroll policy only)

- [ ] **Step 1: Replace the pending flag with the registry**

In `web/src/pages/NotebookPage.tsx`, add the imports:

```ts
import { PendingExecutions, newExecutionId } from '../utils/pendingExecutions'
import { useNotebookWs, shouldFlashExecutingCell, type CellOutputMeta, type CellOutputMetrics } from '../hooks/useNotebookWs'
```

Replace `const pendingExecRef = useRef(new Set<string>())` with:

```ts
  // The runs this client is waiting on, keyed by execution id: a broadcast that
  // arrives before — or instead of — the execute response is still recognised
  // as ours, and a collaborator's result is not.
  const pendingExecRef = useRef(new PendingExecutions())
  // The page does not remount on a route change, so switching notebooks (or
  // leaving the page) must release every pending run: a waiter nobody will ever
  // wake would otherwise keep "run all" blocked forever.
  useEffect(() => () => pendingExecRef.current.clear(), [id])
```

The registry exposes `has(cellId)`, so the existing read-only guards keep
working unchanged — with one exception. `shouldFlashExecutingCell` was typed
`Set<string>`, which the registry does not satisfy: `tsc -b` rejects the call,
and a cast would claim a `Set` the object is not. Widen the parameter in
`web/src/hooks/useNotebookWs.ts` to the single method the policy reads. A `Set`
still satisfies it, so the existing hook tests stand:

```ts
/** The only part of the pending-run registry the scroll policy reads. */
export interface PendingCellLookup {
  has(cellId: string): boolean
}

export function shouldFlashExecutingCell(userEmail: string | undefined, pendingExec: PendingCellLookup, cellId: string): boolean {
```

Only the two mutation sites change: `.add(cellId)` becomes
`.start(executionId, cellId)` and `.delete(cellId)` becomes
`.finish(executionId, cellId)` — both edited in Steps 2 and 3.

- [ ] **Step 2: Apply the broadcast metadata**

Replace the body of the `useNotebookWs` output callback with:

```ts
  useNotebookWs(id, useCallback((cellId: string, outputs: Array<{ type: string; data: unknown }>, meta: CellOutputMeta) => {
    const ownRun = pendingExecRef.current.isOwn(meta.executionId, cellId)
    noteAgentActivity(meta.userEmail)
    const metrics = meta.metrics ?? (meta.totalTimeMs
      ? { connect_time_ms: 0, query_time_ms: 0, render_time_ms: 0, total_time_ms: meta.totalTimeMs }
      : undefined)
    setLocalCells((prev) =>
      prev.map((c) => (c.id === cellId ? { ...c, outputs: outputs as Output[], metrics: metrics || c.metrics } : c)),
    )
    // A WS output is a newer run (possibly from another user): the HTTP
    // routing metadata we hold for this cell is stale and must not keep
    // attributing the new outputs to an older endpoint. The runner's own
    // broadcast is exempt: it is a second transport for the same result and
    // must not erase the routing the response (or this message) supplied.
    if (!ownRun) {
      setCellRouting((prev) => {
        if (!(cellId in prev)) return prev
        const next = { ...prev }
        delete next[cellId]
        return next
      })
    }
    setRunningCells((prev) => {
      const next = { ...prev }
      delete next[cellId]
      return next
    })
    setCellRunAt((prev) => ({ ...prev, [cellId]: new Date() }))
    if (ownRun) {
      // The runner's own result: apply the routing it carries, or drop a chip
      // left by an earlier run when this one failed — an error completion
      // reports no routing, and the synchronous and transport-error paths both
      // clear it for the same reason.
      setCellRouting((prev) => {
        const next = { ...prev }
        if (meta.routing) next[cellId] = meta.routing as ExecuteRouting
        else delete next[cellId]
        return next
      })
    } else {
      const action = resolveAgentAwareFlash({ userEmail: meta.userEmail, followsUser: !!shouldScroll(meta.userEmail) })
      if (action === 'queue') {
        agentFlashRef.current?.push(cellId)
      } else if (action === 'flash') {
        flashCell(cellId)
      }
    }
    pendingExecRef.current.finish(meta.executionId, cellId)
  }, [shouldScroll, noteAgentActivity]), /* …the other callbacks… */ useCallback(() => {
    // A dropped notebook socket may have missed cell updates while offline —
    // including the result of a run still in flight. Release every pending run
    // (a waiter nobody will wake would block "run all" forever) and refetch to
    // resync what the broadcast could no longer deliver.
    pendingExecRef.current.clear()
    qc.invalidateQueries({ queryKey: ['notebook', id] })
  }, [id, qc]))
```

The last callback is `onReconnect`: a lost `cell_output` would otherwise leave
a waiter that no broadcast can ever resolve.

- [ ] **Step 3: Send the preference and handle 202**

In `saveAndRun`, add a parameter so "run all" can wait for completion:

```ts
  const saveAndRun = useCallback(
    // "Run all" passes `waitForCompletion` so cells execute one at a time;
    // a single run returns as soon as the server has accepted it.
    async (cellId: string, options?: { waitForCompletion?: boolean }): Promise<boolean> => {
```

Replace the running/pending/posting block (everything after the source `PUT`)
with:

```ts
      const executionId = newExecutionId()
      pendingExecRef.current.start(executionId, cellId)
      // Register the completion awaiter before sending: a fast run can report
      // its result before the HTTP response resolves, and a waiter registered
      // afterwards would never be woken. Only "run all" waits, so only it
      // registers a waiter.
      const completed = options?.waitForCompletion
        ? pendingExecRef.current.wait(executionId)
        : Promise.resolve()
      setRunningCells((s) => ({ ...s, [cellId]: Date.now() }))
      try {
        const result = await api.post<ExecuteResponse>(
          `/api/v1/notebooks/${id}/cells/${cellId}/execute`,
          { parameters: params },
          { async: true, executionId },
        )

        if ('status' in result) {
          // Asynchronous run: the result arrives over the WebSocket, which also
          // stops the cell. Anything else is an inline result.
          if (options?.waitForCompletion) {
            // Run all waits until the socket reports the result, so cells keep
            // executing one at a time. Liveness bound: a broadcast lost while
            // the socket stays up is only released by a reconnect or a notebook
            // switch — both of which clear() the registry, resolving this wait.
            // The same lost message also leaves the cell showing Running…:
            // nothing prunes runningCells on reconnect, so only cancelling or
            // re-running the cell clears it.
            await completed
          }
        } else {
          // The server ignored the preference (an older build): finish inline.
          setLocalCells((prev) =>
            prev.map((c) => (c.id === cellId ? { ...c, outputs: result.outputs, metrics: result.metrics } : c)),
          )
          setCellRouting((prev) => {
            const next = { ...prev }
            if (result.routing) next[cellId] = result.routing
            else delete next[cellId]
            return next
          })
          setCellRunAt((prev) => ({ ...prev, [cellId]: new Date() }))
          pendingExecRef.current.finish(executionId, cellId)
          setRunningCells((s) => {
            const next = { ...s }
            delete next[cellId]
            return next
          })
        }

        emitTourEvent('cell.run')
        return true
      } catch (err: unknown) {
        // A transport failure can arrive with an empty message (for example a
        // proxy's non-JSON error page over HTTP/2, which has no status text);
        // never render an error box with nothing in it.
        const msg = err instanceof Error && err.message ? err.message : 'Execution failed'
        setLocalCells((prev) =>
          prev.map((c) =>
            c.id === cellId ? { ...c, outputs: [{ type: 'error', data: msg }] } : c,
          ),
        )
        // The failed run produced no endpoint: drop any chip from an earlier
        // successful run so it cannot be read as this run's routing.
        setCellRouting((prev) => {
          if (!(cellId in prev)) return prev
          const next = { ...prev }
          delete next[cellId]
          return next
        })
        pendingExecRef.current.finish(executionId, cellId)
        setRunningCells((s) => {
          const next = { ...s }
          delete next[cellId]
          return next
        })
        return false
      }
    },
    [id],
  )
```

Delete the old `finally` block entirely: it held the `pendingExecRef`
mutation and the three-second cleanup timer, and with asynchronous execution the
cell stops running when the socket reports the result, not when the request
returns.

- [ ] **Step 4: Declare the response type**

Add near the other local types at the top of `NotebookPage.tsx`. Do **not**
declare a local metrics type: `CellOutputMetrics` is what the socket now
delivers, and `tsconfig.app.json` sets `noUnusedLocals`, so a duplicate
declaration fails `tsc -b`.

```ts
/**
 * The two execute outcomes the page handles: the full result (an older server
 * that ignored the async preference) and the acceptance of an asynchronous run.
 */
type ExecuteResponse =
  | { outputs: Output[]; metrics?: CellOutputMetrics; routing?: ExecuteRouting }
  | { status: 'running'; execution_id: string }
```

- [ ] **Step 5: Make "run all" wait**

In `runAll`, change the call:

```ts
      if (cell.type === 'code') await saveAndRun(cell.id, { waitForCompletion: true })
```

- [ ] **Step 6: No stale mutations**

```bash
rg -n "pendingExecRef\.current" web/src/pages/NotebookPage.tsx
```

Expected: no `.add(` and no `.delete(`; only `has`, `isOwn`, `start`,
`finish`, `wait` and `clear`.

- [ ] **Step 7: Verify the frontend**

```bash
cd web && npm run build
cd web && npx vitest run src/hooks/useNotebookWs.test.ts src/utils/pendingExecutions.test.ts
```

Expected: PASS. `npm run build` runs `tsc -b`, which is stricter than the test
runner and will catch a missed call site.

**The routing tests follow the new contract.**
`src/pages/NotebookPage.test.tsx` no longer relies on the removed grace:
`executeHandlerAsyncWithRouting` answers 202 and records the request's
`X-Aether-Execution-Id`, and `dispatchCellOutput` takes an optional execution
id and routing payload. "A runner's own WS cell_output broadcast does not clear
the routing chip" sends the broadcast with the id the browser generated — its
routing becomes the chip — and "a collaborator WS cell_output clears the routing
chip" follows it with a broadcast carrying someone else's id, which clears it.
Neither needs fake timers any more.

**Old-server caveat.** An id-less broadcast that arrives after a synchronous
`200` is treated as foreign: the run has already finished, and without an id
there is nothing to match the message against. A rolling deploy with the new
frontend and an older server can therefore clear the routing chip for a run the
user just made, until the server that mints and echoes the execution ids is
live. The server is the source of those ids; a client cannot tell its own
duplicate broadcast from a collaborator's otherwise, and the previous behaviour
only appeared to distinguish them because of a three-second timer.

**The page tests pin the wiring this task exists for.** In
`src/pages/NotebookPage.test.tsx`, `executeHandlerAsyncWithRouting(runs)`
records each accepted run's cell and `X-Aether-Execution-Id`, and asserts the
request carried `Prefer: respond-async`; the mocked `Cell` probe now surfaces the
`running` prop the page already passes (a `data-running` attribute plus the real
cell's "Running…" badge and "Cancel query" control). A new
`describe('NotebookPage asynchronous execution')` block covers:

- **"run all" waits for the socket instead of the response** — with two code
  cells, the second `/execute` is still unsent while the first run is
  unacknowledged, and only starts once the first run's `cell_output` arrives.
  Deleting `{ waitForCompletion: true }` from `runAll` fails it.
- **a 202 keeps the cell running until its broadcast arrives** — the response
  only accepts the run, so the cell stays in the running state (and cancellable)
  until the broadcast for its execution id clears it.
- **the execution id decides attribution, not the pending cell** — a broadcast
  with a foreign id clears the chip while a second run of the same cell is still
  tracked (and its own completion then applies its routing). Replacing
  `isOwn(meta.executionId, cellId)` with `has(cellId)` fails it.
- **an own-run broadcast without routing clears the previous run's chip** — a
  failed completion reports no routing, so it must not leave the chip from an
  earlier successful run (the reason the own-run branch deletes as well as sets).

- [ ] **Step 8: Commit**

The change landed as three commits, each with the plan in the same change:

```bash
git add web/src/pages/NotebookPage.tsx web/src/hooks/useNotebookWs.ts docs/plans/2026-12-04-async-cell-execution-plan.md
git commit -m "feat(web): run cells asynchronously and follow the socket result"

git add web/src/pages/NotebookPage.test.tsx docs/plans/2026-12-04-async-cell-execution-plan.md
git commit -m "test(web): exercise the asynchronous execution contract in the notebook"

git add web/src/pages/NotebookPage.tsx web/src/pages/NotebookPage.test.tsx docs/plans/2026-12-04-async-cell-execution-plan.md
git commit -m "fix(web): clear stale routing on failed own runs and pin the async wiring"
```

---

### Task 9: Document the contract

**Files:**
- Modify: `internal/api/execute_handlers.go` (Swagger annotation)
- Regenerate: `internal/api/docs/swagger.json`, `internal/api/docs/swagger.yaml`

- [ ] **Step 1: Extend the handler annotation**

In `internal/api/execute_handlers.go`, in the `handleExecuteCell` doc comment, add after the existing `@Param request` line:

```go
// @Description Set `Prefer: respond-async` to return 202 immediately and receive the result over the notebook WebSocket. The optional `X-Aether-Execution-Id` header (a UUID) names the run so the caller can attribute the broadcast; it is generated when absent or malformed.
// @Param Prefer header string false "respond-async"
// @Param X-Aether-Execution-Id header string false "Client-generated execution id (UUID)"
```

and add:

```go
// @Success 202 {object} map[string]interface{} "status=running and execution_id (respond-async)"
```

- [ ] **Step 2: Regenerate the spec**

Run: `task docs:swagger`. The generator is pinned through the build-tagged
`tools.go` (which imports `github.com/swaggo/swag/cmd/swag`), so `go run`
resolves it from the module graph and no global `swag` install is needed.

Expected: `swagger.json` and `swagger.yaml` updated. Confirm the execute path now
lists the two headers and both responses:

```bash
rg -n "respond-async|X-Aether-Execution-Id" internal/api/docs/swagger.json
```

- [ ] **Step 3: Commit**

```bash
git add internal/api/execute_handlers.go internal/api/docs
git commit -m "docs(api): document asynchronous cell execution"
```

---

## Final verification

- [ ] **Backend**

```bash
task vet
task lint
task test
```

Expected: PASS.

- [ ] **Frontend**

```bash
task test:web
cd web && npm run build
```

Expected: PASS.

- [ ] **Contract review against the design**

Confirm, by reading the diff:

1. A request without `Prefer` returns `200` with `outputs`, `metrics` and, when routed, `routing`.
2. A request with `Prefer: respond-async` returns `202` with `status` and `execution_id`, and no `outputs`.
3. A malformed or absent `X-Aether-Execution-Id` is replaced by a generated UUID that appears in both the `202` and the broadcast.
4. Validation, permission and connector errors are HTTP statuses on both paths.
5. `cell_output` carries `execution_id`, `total_time_ms` and `metrics` (plus `routing` when routed) on success, and `execution_id` on failure.
6. The running marker is refreshed while the run is alive and removed on every exit path.
7. The cell stops showing as running only when the socket reports the result (asynchronous) or the response arrives (synchronous).

- [ ] **Open the pull request**

Title: `feat(api): asynchronous cell execution with socket-delivered results`

The body states the failure it removes (a long query severed by an intermediate
hop, reported to the user as an empty or misleading error), the opt-in contract,
the correlation rule, and the tests that cover it — with no environment names,
hostnames or deployment details.
