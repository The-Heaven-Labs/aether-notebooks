package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"
)

func TestWebSocketBroadcast(t *testing.T) {
	srv := setupTestServer(t)
	ts := httptest.NewServer(srv)
	defer ts.Close()

	ts2 := time.Now().UnixNano()
	token := registerAndGetToken(t, srv, fmt.Sprintf("ws-broadcast-%d@example.com", ts2), "WS Org")
	nbID := createNotebook(t, srv, token, "WS Notebook")

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws/notebooks/" + nbID
	header := map[string][]string{"Authorization": {"Bearer " + token}}

	conn1, _, err := websocket.DefaultDialer.Dial(wsURL, header)
	if err != nil {
		t.Fatalf("dial ws conn1: %v", err)
	}
	defer conn1.Close()

	conn2, _, err := websocket.DefaultDialer.Dial(wsURL, header)
	if err != nil {
		t.Fatalf("dial ws conn2: %v", err)
	}
	defer conn2.Close()

	// Give the server time to start the read loop for both connections
	time.Sleep(100 * time.Millisecond)

	testMsg := map[string]interface{}{
		"type":    "cell_output",
		"cell_id": "test-cell",
		"data":    "hello",
	}
	srv.Hub().Broadcast(nbID, testMsg)

	for i, conn := range []*websocket.Conn{conn1, conn2} {
		conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, data, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("client %d read: %v", i+1, err)
		}
		var received map[string]interface{}
		if err := json.Unmarshal(data, &received); err != nil {
			t.Fatalf("client %d unmarshal: %v", i+1, err)
		}
		if received["type"] != "cell_output" {
			t.Fatalf("client %d: expected type cell_output, got %v", i+1, received["type"])
		}
	}
}

func TestWebSocketLeaveRoom(t *testing.T) {
	srv := setupTestServer(t)
	ts := httptest.NewServer(srv)
	defer ts.Close()

	token := registerAndGetToken(t, srv, fmt.Sprintf("ws-leave-%d@example.com", time.Now().UnixNano()), "WS Leave Org")
	nbID := createNotebook(t, srv, token, "Leave NB")

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws/notebooks/" + nbID
	header := map[string][]string{"Authorization": {"Bearer " + token}}
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, header)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}

	conn.Close()
	time.Sleep(50 * time.Millisecond)

	// Broadcast after client left — should not panic
	srv.Hub().Broadcast(nbID, map[string]string{"type": "ping"})
}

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
