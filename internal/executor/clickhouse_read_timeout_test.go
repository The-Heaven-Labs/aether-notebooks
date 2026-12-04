package executor

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/models"
)

// TestClickHouseReadBudgetOutlivesLongQueries guards the socket read budget.
// clickhouse-go arms its read deadline from Options.ReadTimeout before every
// read and defaults it to five minutes, which silently caps connectors whose
// timeout_seconds is 0 ("unlimited"): a query that emits nothing for the window
// is abandoned client-side while the server keeps executing it.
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
