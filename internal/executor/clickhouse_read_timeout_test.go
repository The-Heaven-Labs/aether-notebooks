package executor

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/models"
)

// TestClickHouseReadBudgetOutlivesLongQueries guards the socket read budget.
// clickhouse-go arms Options.ReadTimeout once per result-read phase, so it is an
// absolute wall-clock budget for reading a result set; its five-minute default
// silently caps connectors whose timeout_seconds is 0 ("unlimited").
func TestClickHouseReadBudgetOutlivesLongQueries(t *testing.T) {
	require.GreaterOrEqual(t, clickHouseQueryReadTimeout, 30*time.Minute,
		"a connector with timeout_seconds=0 must not inherit the driver's 5-minute read deadline")
}

// TestChOptionsCarriesReadBudget proves the budget reaches the driver options.
// chOptions is the single place the executor builds connection options, so a
// budget set anywhere else would not apply to pooled or unpooled executor
// connections. The warehouse provisioner opens its own short-lived DDL
// connection (internal/api/warehouse_sync.go) and keeps the driver default,
// which is acceptable for a connect-and-grant path. The assertion is structural
// by choice: proving the deadline behaviourally would need a fake
// native-protocol server, which is not worth the upkeep.
func TestChOptionsCarriesReadBudget(t *testing.T) {
	opts := chOptions(models.ConnectorConfig{Host: "127.0.0.1", Port: 9440, User: "u"})

	require.Equal(t, clickHouseQueryReadTimeout, opts.ReadTimeout)
	require.Equal(t, clickHouseConnectTimeout, opts.DialTimeout)
}

func TestIsClickHouseReadTimeout(t *testing.T) {
	deadlineErr := fmt.Errorf(
		"rows: query processing: failed to read packet from 203.0.113.10:9440 (conn_id=4): %w",
		&net.OpError{Op: "read", Net: "tcp", Err: os.ErrDeadlineExceeded},
	)

	require.True(t, IsClickHouseReadTimeout(deadlineErr), "wrapped socket deadline")
	require.True(t, IsClickHouseReadTimeout(errors.New(
		"read: read tcp 10.0.0.1:5000->203.0.113.10:9440: i/o timeout",
	)), "driver message fallback")

	require.False(t, IsClickHouseReadTimeout(nil))
	require.False(t, IsClickHouseReadTimeout(context.Canceled), "cancellation is not a read timeout")
	require.False(t, IsClickHouseReadTimeout(context.DeadlineExceeded), "a query deadline is not a socket read timeout")
	require.False(t, IsClickHouseReadTimeout(fmt.Errorf("query: %w", context.DeadlineExceeded)), "wrapped query deadline")
	require.False(t, IsClickHouseReadTimeout(errors.New(
		"handshake: failed to read packet from 203.0.113.10:9440 (conn_id=1, auth_db=db): read: read tcp 10.0.0.1:5000->203.0.113.10:9440: i/o timeout",
	)), "handshake timeout is a connect failure, not an abandoned result set")
	require.False(t, IsClickHouseReadTimeout(errors.New(
		"dial tcp 10.255.255.1:9000: i/o timeout",
	)), "dial timeout is a connect failure")
	// Only the structural branch can satisfy this case: the message avoids the
	// "i/o timeout" fallback text entirely.
	require.True(t, IsClickHouseReadTimeout(deadlineOnlyErr{}), "structural deadline without fallback text")
	require.True(t, IsClickHouseReadTimeout(timeoutErr{}), "net.Error timeout without fallback text")
	require.False(t, IsClickHouseReadTimeout(errors.New(
		"Code: 60. DB::Exception: Table default.missing does not exist",
	)), "server exceptions are not read timeouts")
}

// deadlineOnlyErr satisfies the os.ErrDeadlineExceeded structural check while
// deliberately avoiding the "i/o timeout" message fallback, so the assertion
// above fails if that branch is removed.
type deadlineOnlyErr struct{}

func (deadlineOnlyErr) Error() string        { return "connection dropped" }
func (deadlineOnlyErr) Is(target error) bool { return target == os.ErrDeadlineExceeded }

// timeoutErr satisfies the net.Error structural branch (net.Error requires both
// Timeout and Temporary) while avoiding the "i/o timeout" fallback text, so the
// assertion above fails if that branch is removed.
type timeoutErr struct{}

func (timeoutErr) Error() string   { return "connection dropped" }
func (timeoutErr) Timeout() bool   { return true }
func (timeoutErr) Temporary() bool { return true }
