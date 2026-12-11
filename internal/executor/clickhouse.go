package executor

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"reflect"
	"strings"
	"sync"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/shopspring/decimal"
	"github.com/the-heaven-labs/aether/internal/models"
)

// clickHouseAccessDeniedCode is ClickHouse's ACCESS_DENIED error code (497),
// returned when an identity lacks the grant a query needs.
const clickHouseAccessDeniedCode int32 = 497

// clickHouseConnectTimeout bounds dialing a ClickHouse connection, including
// the native-protocol handshake. ClickHouse Cloud pauses idle services and
// wakes them on the first connection; the wake can take longer than the
// driver's 30s default DialTimeout, which clickhouse-go also applies to the
// handshake read. That produces "handshake: failed to read packet ... i/o
// timeout" on the first query after idling, even when the connector has no
// query timeout. The upstream guidance for services that may be idle is a
// 1-2 minute DialTimeout.
//
// It is a var rather than a const only so tests can shrink the budget.
var clickHouseConnectTimeout = 2 * time.Minute

// clickHouseQueryReadTimeout is the budget the client gives the driver to read a
// query's result set. clickhouse-go arms Options.ReadTimeout once at the top of
// each result-read phase ("first block" and the packet loop), so it is an
// absolute wall-clock deadline for reading results — not a per-read silence
// detector. Its five-minute default therefore silently caps connectors whose
// timeout_seconds is 0 ("unlimited"): any query whose result phase takes longer
// is abandoned client-side with "...: i/o timeout", streaming or not, while the
// server keeps producing it.
//
// It is a ceiling, not a query budget. A connector timeout becomes a context
// deadline, and the driver lets a context deadline override this value, so
// configured timeouts are unaffected and stay shorter. The value matches the
// HTTP long-running response deadline (internal/api/long_running_response.go)
// so the transport and the socket agree on the longest a single run may take.
//
// It is a var rather than a const only so tests can shrink the budget.
var clickHouseQueryReadTimeout = 30 * time.Minute

// IsClickHouseAccessDenied reports whether err is a ClickHouse access-denied
// failure, e.g. a per-user identity selecting from a table it was not granted.
// It is ClickHouse-specific: other drivers' permission errors are not matched.
// The structural check handles the driver's *clickhouse.Exception; the message
// fallback covers exceptions wrapped in a way that loses the type.
func IsClickHouseAccessDenied(err error) bool {
	if err == nil {
		return false
	}
	var chErr *clickhouse.Exception
	if errors.As(err, &chErr) {
		return chErr.Code == clickHouseAccessDeniedCode
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "access_denied") || strings.Contains(msg, "not enough privileges")
}

// IsClickHouseReadTimeout reports whether err is the driver's result-read
// deadline firing: the client spent its budget for reading a result set and
// abandoned one the server may still be producing. The deadline is armed once
// per read phase, so it can fire while rows are still streaming — it does not
// mean the wire went quiet. It is not a query timeout: a connector timeout (or
// any caller context deadline) surfaces as context.DeadlineExceeded instead.
//
// It is only meaningful for errors returned by Execute, and only once
// connect-phase failures are excluded: a pooled connection dials and handshakes
// inside its first Execute, and those failures carry the same "i/o timeout"
// text even though no query was ever sent.
func IsClickHouseReadTimeout(err error) bool {
	if err == nil {
		return false
	}
	// context.DeadlineExceeded implements net.Error with Timeout() == true, so
	// the structural checks below would classify a query deadline as a socket
	// deadline. The two need different user-facing text, so exclude it first.
	if errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	// A pooled connection dials and handshakes inside the first Execute, so a
	// connect failure reaches this predicate with the same timeout text. It is
	// not an abandoned result set.
	if isClickHouseConnectError(err) {
		return false
	}
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return true
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "i/o timeout")
}

// isClickHouseConnectError reports whether err came from establishing a
// connection rather than reading a result: dial failures, refused connections,
// and the native handshake, which the driver prefixes with "handshake: ".
func isClickHouseConnectError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "handshake:") ||
		strings.Contains(msg, "dial tcp") ||
		strings.Contains(msg, "connection refused")
}

type ClickHouseExecutor struct {
	conn clickhouse.Conn

	pooled    bool
	release   func()
	closeOnce sync.Once
	closeErr  error
}

// chOptions builds driver options from a connector config. It is shared by
// NewClickHouseExecutor and the connection pool's default opener so port,
// database, and TLS handling cannot diverge.
// DefaultClickHousePort is the native-protocol port used when a connector
// config leaves Port unset. Keep endpoint construction in sync with this
// default so the pool never keys a dial to ":0".
const DefaultClickHousePort = 9000

func chOptions(cfg models.ConnectorConfig) *clickhouse.Options {
	port := cfg.Port
	if port == 0 {
		port = DefaultClickHousePort
	}

	opts := &clickhouse.Options{
		Addr: []string{fmt.Sprintf("%s:%d", cfg.Host, port)},
		Auth: clickhouse.Auth{
			Username: cfg.User,
			Password: cfg.Password,
		},
		Protocol:    clickhouse.Native,
		DialTimeout: clickHouseConnectTimeout,
		ReadTimeout: clickHouseQueryReadTimeout,
	}
	if cfg.Database != "" {
		opts.Auth.Database = cfg.Database
	}
	if cfg.SSLMode == "require" || cfg.SSLMode == "verify-full" {
		opts.TLS = &tls.Config{
			InsecureSkipVerify: cfg.SSLMode == "require",
		}
	}
	return opts
}

func NewClickHouseExecutor(cfg models.ConnectorConfig) (*ClickHouseExecutor, error) {
	cfg = expandConnectorConfig(cfg)
	conn, err := clickhouse.Open(chOptions(cfg))
	if err != nil {
		return nil, fmt.Errorf("open: %w", err)
	}
	pingCtx, cancel := context.WithTimeout(context.Background(), clickHouseConnectTimeout)
	defer cancel()
	if err := conn.Ping(pingCtx); err != nil {
		conn.Close()
		return nil, fmt.Errorf("ping: %w", err)
	}
	return &ClickHouseExecutor{conn: conn}, nil
}

// NewPooledClickHouseExecutor wraps a connection leased from a ConnPool.
// Close calls release exactly once, returning the connection to the pool
// without closing it; a nil release is treated as a no-op. The executor does
// not own the connection.
func NewPooledClickHouseExecutor(conn clickhouse.Conn, release func()) *ClickHouseExecutor {
	return &ClickHouseExecutor{conn: conn, pooled: true, release: release}
}

// chBaseType strips Nullable(...) and LowCardinality(...) wrappers and
// returns the bare type name without parameters (e.g. "DateTime64(3)" → "DateTime64").
// For compound types (Array, Map, Tuple, etc.) it also returns the inner type string
// (the content inside the outermost parentheses).
func chBaseType(t string) (base string, inner string, nullable bool) {
	if strings.HasPrefix(t, "Nullable(") && strings.HasSuffix(t, ")") {
		t = t[9 : len(t)-1]
		nullable = true
	}
	if strings.HasPrefix(t, "LowCardinality(") && strings.HasSuffix(t, ")") {
		t = t[15 : len(t)-1]
	}
	if idx := strings.IndexByte(t, '('); idx >= 0 {
		inner = t[idx+1 : len(t)-1]
		t = t[:idx]
	}
	return t, inner, nullable
}

// chTupleIsNamed reports whether a Tuple(...)/Nested(...) type string has named
// elements. ClickHouse requires names on either all tuple elements or none;
// within an element only a named type contains a space after some non-space
// text (e.g. "a Int64"), while unnamed element types keep their spaces inside
// parentheses (e.g. "Decimal(10, 2)") and separator spaces follow commas.
func chTupleIsNamed(t string) bool {
	inner := t
	if i := strings.IndexByte(inner, '('); i >= 0 {
		inner = inner[i+1:]
	}
	inner = strings.TrimSuffix(inner, ")")
	depth := 0
	elementSpaced := false
	elementHasText := false
	named := false
	for i := 0; i < len(inner); i++ {
		switch c := inner[i]; {
		case c == '(':
			depth++
		case c == ')':
			depth--
		case c == ',' && depth == 0:
			if elementSpaced && elementHasText {
				named = true
			}
			elementSpaced, elementHasText = false, false
		case c == ' ' && depth == 0:
			if elementHasText {
				elementSpaced = true
			}
		default:
			if depth == 0 {
				elementHasText = true
			}
		}
	}
	return named || (elementSpaced && elementHasText)
}

// chTupleInnerIsNamed reports whether a tuple's element list — the text inside
// the tuple's parentheses — declares element names. chTupleIsNamed takes a full
// Tuple(...)/Nested(...) type, so the element list must be wrapped back into one:
// passing it directly would be misread at the first parameterised element type
// (for example Decimal(10, 2)). Do not use it where the argument is already a
// full Tuple(...)/Nested(...) type (the array path calls chTupleIsNamed
// directly), or it would be wrapped twice.
func chTupleInnerIsNamed(inner string) bool {
	return chTupleIsNamed("Tuple(" + inner + ")")
}

// chArrayObjectDest returns a scan destination for an Array whose element is an
// object (Tuple/Nested), or nil for every other element type.
//
// ClickHouse serializes named tuples as JSON objects and unnamed tuples as
// positional arrays, and clickhouse-go mirrors that: a []map[string]any
// destination yields objects, a [][]any destination yields positional arrays.
// Scanning an object array into []any instead makes the driver build
// []map[string]any and panic on reflect.Set (clickhouse-go v2.47.0
// lib/column/array.go:269) — the production crash this function avoids.
// Each extra Array dimension adds a slice level
// (Array(Array(Tuple(...))) -> [][]map[string]any), preserving nesting
// instead of flattening it.
//
// Driver limitation (not fixable by destination choice): an unnamed tuple
// nested inside a named tuple is still scanned through the named tuple's map
// path, which drops its fields ([]map[string]any gives [{"": ...}]). The
// workaround is toJSONString() on the column.
func chArrayObjectDest(inner string) interface{} {
	switch {
	case strings.HasPrefix(inner, "Tuple(") || strings.HasPrefix(inner, "Nested("):
		if chTupleIsNamed(inner) {
			return new([]map[string]any)
		}
		return new([][]any)
	case strings.HasPrefix(inner, "Array(") && strings.HasSuffix(inner, ")"):
		sub := chArrayObjectDest(inner[len("Array(") : len(inner)-1])
		if sub == nil {
			return nil
		}
		return reflect.New(reflect.SliceOf(reflect.TypeOf(sub).Elem())).Interface()
	default:
		return nil
	}
}

// chAllocDest returns a pointer suitable for scanning a ClickHouse column.
// The driver requires exact-width types for each integer size; wider types
// (Int128/Int256/UInt128/UInt256) use *big.Int.
// Nullable columns require a pointer-to-pointer so the driver can set nil.
func chAllocDest(typeName string) interface{} {
	base, inner, nullable := chBaseType(typeName)
	if nullable {
		switch base {
		case "String", "FixedString", "UUID", "Enum8", "Enum16":
			var v *string
			return &v
		case "Bool":
			var v *bool
			return &v
		case "Float32":
			var v *float32
			return &v
		case "Float64":
			var v *float64
			return &v
		case "Int8":
			var v *int8
			return &v
		case "Int16":
			var v *int16
			return &v
		case "Int32":
			var v *int32
			return &v
		case "Int64":
			var v *int64
			return &v
		case "Int128", "Int256":
			var v *big.Int
			return &v
		case "UInt8":
			var v *uint8
			return &v
		case "UInt16":
			var v *uint16
			return &v
		case "UInt32":
			var v *uint32
			return &v
		case "UInt64":
			var v *uint64
			return &v
		case "UInt128", "UInt256":
			var v *big.Int
			return &v
		case "DateTime", "DateTime64", "Date", "Date32":
			var v *time.Time
			return &v
		case "Decimal":
			var v *decimal.Decimal
			return &v
		case "Array":
			if dest := chArrayObjectDest(inner); dest != nil {
				// Nullable(Array(...)) is not valid ClickHouse DDL; the
				// pointer-to-pointer shape matches the other nullable cases.
				return reflect.New(reflect.PtrTo(reflect.TypeOf(dest).Elem())).Interface()
			}
			var v *[]any
			return &v
		case "Map":
			var v *map[string]any
			return &v
		case "Tuple":
			// Element names are optional in ClickHouse: a named tuple is
			// serialised as an object and an unnamed one positionally, and
			// clickhouse-go refuses a map destination for the latter.
			// ClickHouse forbids Nullable(Tuple(...)) in DDL, so this branch
			// exists for parity with the other compound cases.
			if chTupleInnerIsNamed(inner) {
				var v *map[string]any
				return &v
			}
			var v *[]any
			return &v
		case "JSON", "Object", "Variant":
			var v *any
			return &v
		case "Nested":
			var v *[]map[string]any
			return &v
		default:
			var v *string
			return &v
		}
	}
	switch base {
	case "String", "FixedString", "UUID", "Enum8", "Enum16":
		return new(string)
	case "Bool":
		return new(bool)
	case "Float32":
		return new(float32)
	case "Float64":
		return new(float64)
	case "Int8":
		return new(int8)
	case "Int16":
		return new(int16)
	case "Int32":
		return new(int32)
	case "Int64":
		return new(int64)
	case "Int128", "Int256":
		return new(big.Int)
	case "UInt8":
		return new(uint8)
	case "UInt16":
		return new(uint16)
	case "UInt32":
		return new(uint32)
	case "UInt64":
		return new(uint64)
	case "UInt128", "UInt256":
		return new(big.Int)
	case "DateTime", "DateTime64", "Date", "Date32":
		return new(time.Time)
	case "Decimal":
		return new(decimal.Decimal)
	case "Array":
		if dest := chArrayObjectDest(inner); dest != nil {
			return dest
		}
		return new([]any)
	case "Map":
		return new(map[string]any)
	case "Tuple":
		if chTupleInnerIsNamed(inner) {
			return new(map[string]any)
		}
		return new([]any)
	case "JSON", "Object", "Variant":
		return new(any)
	case "Nested":
		return new([]map[string]any)
	default:
		return new(string)
	}
}

// chExtractValue dereferences the scan destination into a JSON-friendly value.
// Narrow integers are widened to int64/uint64; big.Int is returned as a string.
func chExtractValue(dest interface{}) interface{} {
	switch v := dest.(type) {
	case *string:
		return *v
	case **string:
		if *v == nil {
			return nil
		}
		return **v
	case *bool:
		return *v
	case **bool:
		if *v == nil {
			return nil
		}
		return **v
	case *float32:
		return float64(*v)
	case **float32:
		if *v == nil {
			return nil
		}
		return float64(**v)
	case *float64:
		return *v
	case **float64:
		if *v == nil {
			return nil
		}
		return **v
	case *int8:
		return int64(*v)
	case **int8:
		if *v == nil {
			return nil
		}
		return int64(**v)
	case *int16:
		return int64(*v)
	case **int16:
		if *v == nil {
			return nil
		}
		return int64(**v)
	case *int32:
		return int64(*v)
	case **int32:
		if *v == nil {
			return nil
		}
		return int64(**v)
	case *int64:
		return *v
	case **int64:
		if *v == nil {
			return nil
		}
		return **v
	case *big.Int:
		return v.String()
	case **big.Int:
		if *v == nil {
			return nil
		}
		return (*v).String()
	case *uint8:
		return uint64(*v)
	case **uint8:
		if *v == nil {
			return nil
		}
		return uint64(**v)
	case *uint16:
		return uint64(*v)
	case **uint16:
		if *v == nil {
			return nil
		}
		return uint64(**v)
	case *uint32:
		return uint64(*v)
	case **uint32:
		if *v == nil {
			return nil
		}
		return uint64(**v)
	case *uint64:
		return *v
	case **uint64:
		if *v == nil {
			return nil
		}
		return **v
	case *decimal.Decimal:
		f, _ := v.Float64()
		return f
	case **decimal.Decimal:
		if *v == nil {
			return nil
		}
		f, _ := (*v).Float64()
		return f
	case *time.Time:
		if v.IsZero() {
			return nil
		}
		return v.Format(time.RFC3339)
	case **time.Time:
		if *v == nil || (*v).IsZero() {
			return nil
		}
		return (*v).Format(time.RFC3339)
	case *[]any:
		return *v
	case **[]any:
		if *v == nil {
			return nil
		}
		return **v
	case *map[string]any:
		return *v
	case **map[string]any:
		if *v == nil {
			return nil
		}
		return **v
	case *any:
		return *v
	case **any:
		if *v == nil {
			return nil
		}
		return **v
	case *[]map[string]any:
		return *v
	case **[]map[string]any:
		if *v == nil {
			return nil
		}
		return **v
	default:
		// Nested object arrays scan into reflect-built slice types
		// ([]map[string]any, [][]any, ...) with no static case above;
		// dereference any pointer levels and return the value as-is.
		rv := reflect.ValueOf(dest)
		for rv.Kind() == reflect.Ptr {
			if rv.IsNil() {
				return nil
			}
			rv = rv.Elem()
		}
		if rv.IsValid() {
			return rv.Interface()
		}
		return dest
	}
}

// chColumnList renders a query's columns for scan-error messages.
func chColumnList(columns []Column) string {
	parts := make([]string, len(columns))
	for i, c := range columns {
		parts[i] = c.Name + " " + c.Type
	}
	return strings.Join(parts, ", ")
}

// chScanRow scans the current row into dests, converting a driver panic into
// an error. clickhouse-go can panic, rather than return an error, when a
// destination's Go type cannot be reconciled with the column's ClickHouse type
// (e.g. reflect.Set of []map[string]any into []any for an Array(Tuple)
// column). The driver scans a whole row in one call, so the failing column
// index is not observable here; the error lists the columns and their types.
// Without this guard a driver type mismatch escapes as an HTTP 500 panic log
// instead of a normal cell error.
func chScanRow(rows driver.Rows, dests []interface{}, columns []Column) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("driver panic (query columns: %s): %v", chColumnList(columns), r)
		}
	}()
	return rows.Scan(dests...)
}

func (c *ClickHouseExecutor) Execute(ctx context.Context, query string, params map[string]string, limits OutputLimits) (*ResultSet, error) {
	resolved := ResolveParams(query, params)

	// Classify the user's SQL before any leading comment is prepended below.
	// hasPrefixAny only inspects the start of the string, so tagging first
	// would make every statement look like a read and send DDL/DML through
	// Query, which fails for statements that return no result set.
	isCommand := hasPrefixAny(strings.TrimSpace(strings.ToUpper(resolved)),
		[]string{"USE ", "SET ", "CREATE ", "DROP ", "ALTER ",
			"ATTACH ", "DETACH ", "RENAME ", "TRUNCATE ", "OPTIMIZE ",
			"INSERT ", "DELETE ", "KILL ", "CHECK ", "EXISTS "})

	// Tag queries with the Aether user email for tracing in the database query_log
	if userEmail, ok := ctx.Value(CtxUserEmail{}).(string); ok && userEmail != "" {
		resolved = fmt.Sprintf("/* aether_user:%s */ %s", userEmail, resolved)
	}

	// Tag queries with the execution ID so system.query_log rows can be joined
	// back to the Aether audit entry. clickhouse-go carries per-query settings
	// on the context, which both the Query and Exec paths read.
	//
	// WithSettings REPLACES the driver's per-query settings map. Any future
	// per-query setting must therefore be merged here, inside Execute (via an
	// explicit argument or a settings builder), never installed on the
	// incoming context — this call would silently discard it.
	//
	// NOTE: when per-user settings profiles land (deferred), log_comment must
	// stay changeable_in_readonly; otherwise a readonly=1 identity cannot set
	// it and every tagged execution would fail.
	if executionID := ExecutionIDFromContext(ctx); executionID != "" {
		ctx = clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{
			"log_comment": "aether:" + executionID,
		}))
	}

	// Use Exec for commands that don't return rows
	if isCommand {
		err := c.conn.Exec(ctx, resolved)
		if err != nil {
			return nil, fmt.Errorf("exec: %w", err)
		}
		return &ResultSet{Columns: []Column{}, Rows: [][]interface{}{}}, nil
	}

	rows, err := c.conn.Query(ctx, resolved)
	if err != nil {
		return nil, fmt.Errorf("query: %w", err)
	}
	defer rows.Close()

	columnTypes := rows.ColumnTypes()
	columns := make([]Column, len(columnTypes))
	for i, ct := range columnTypes {
		columns[i] = Column{Name: ct.Name(), Type: ct.DatabaseTypeName()}
	}

	acc := newRowAccumulator(limits)
	for rows.Next() && !acc.full() {
		dests := make([]interface{}, len(columns))
		for i, ct := range columnTypes {
			dests[i] = chAllocDest(ct.DatabaseTypeName())
		}
		if err := chScanRow(rows, dests, columns); err != nil {
			return nil, fmt.Errorf("scan: %w", err)
		}
		row := make([]interface{}, len(columns))
		for i, d := range dests {
			row[i] = chExtractValue(d)
		}
		if !acc.add(row) {
			break
		}
	}

	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("rows: %w", err)
	}

	if acc.rows == nil {
		acc.rows = [][]interface{}{}
	}

	return acc.result(columns), nil
}

func (c *ClickHouseExecutor) TestConnection(ctx context.Context) error {
	return c.conn.Ping(ctx)
}

func (c *ClickHouseExecutor) Schema(ctx context.Context) (*SchemaInfo, error) {
	// ClickHouse stores column comments in system.columns.comment
	// and table comments in system.tables.metadata_comment
	rows, err := c.conn.Query(ctx,
		`SELECT database, table, name, type, comment
		 FROM system.columns
		 WHERE database NOT IN ('information_schema', 'INFORMATION_SCHEMA')
		 ORDER BY database, table, position`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	tableMap := map[string]*TableInfo{}
	var tableOrder []string

	for rows.Next() {
		var db, table, col, dtype, comment string
		if err := rows.Scan(&db, &table, &col, &dtype, &comment); err != nil {
			return nil, err
		}
		key := db + "." + table
		if _, ok := tableMap[key]; !ok {
			tableMap[key] = &TableInfo{Schema: db, Name: table}
			tableOrder = append(tableOrder, key)
		}
		tableMap[key].Columns = append(tableMap[key].Columns, ColumnInfo{Name: col, Type: dtype, Description: comment})
	}

	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("schema rows: %w", err)
	}

	// Table comments come from one catalog read, not one query per table. The
	// per-table loop this replaces issued a round trip for every table in the
	// warehouse, which dominated this method's latency on large catalogs.
	// Comment failures stay non-fatal (they were before): a description is
	// cosmetic and must not blank an otherwise valid catalog.
	if comments, err := c.tableComments(ctx); err == nil {
		for _, key := range tableOrder {
			if desc, ok := comments[key]; ok {
				tableMap[key].Description = desc
			}
		}
	}

	tables := make([]TableInfo, 0, len(tableOrder))
	for _, key := range tableOrder {
		tables = append(tables, *tableMap[key])
	}

	return &SchemaInfo{Tables: tables}, nil
}

// tableComments reads every table comment in one catalog query, keyed the
// same way Schema() keys its table map ("database.table"). Tables without a
// comment are omitted rather than stored as empty strings.
func (c *ClickHouseExecutor) tableComments(ctx context.Context) (map[string]string, error) {
	rows, err := c.conn.Query(ctx,
		`SELECT database, name, comment
		 FROM system.tables
		 WHERE database NOT IN ('information_schema', 'INFORMATION_SCHEMA')`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	comments := make(map[string]string)
	for rows.Next() {
		var db, table, comment string
		if err := rows.Scan(&db, &table, &comment); err != nil {
			return nil, err
		}
		if comment != "" {
			comments[db+"."+table] = comment
		}
	}
	return comments, rows.Err()
}

func (c *ClickHouseExecutor) Databases(ctx context.Context) ([]string, error) {
	rows, err := c.conn.Query(ctx, "SHOW DATABASES")
	if err != nil {
		return nil, fmt.Errorf("list databases: %w", err)
	}
	defer rows.Close()
	var dbs []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		dbs = append(dbs, name)
	}
	return dbs, rows.Err()
}

// Close releases the executor's connection. Pooled executors return their
// lease to the pool; non-pooled executors close the connection they own. Close
// is idempotent and safe to call more than once.
func (c *ClickHouseExecutor) Close() error {
	c.closeOnce.Do(func() {
		if c.pooled {
			if c.release != nil {
				c.release()
			}
			return
		}
		c.closeErr = c.conn.Close()
	})
	return c.closeErr
}
