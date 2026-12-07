package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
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

	// Confirm the error output was persisted; the broadcast does not prove the best-effort UPDATE succeeded.
	require.Eventually(t, func() bool {
		var outputs string
		err := srv.DB().Pool.QueryRow(context.Background(),
			`SELECT outputs::text FROM cells WHERE id = $1`, cellID).Scan(&outputs)
		return err == nil && strings.Contains(outputs, `"error"`)
	}, 10*time.Second, 100*time.Millisecond)
}
