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
