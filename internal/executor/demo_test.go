package executor

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/the-heaven-labs/aether/internal/models"
)

func demoExecutor(t *testing.T) *DemoExecutor {
	t.Helper()
	ex, err := NewDemoExecutor()
	if err != nil {
		t.Fatalf("new demo executor: %v", err)
	}
	return ex
}

func TestDemoExecutorSchemaAndDatabases(t *testing.T) {
	ex := demoExecutor(t)
	dbs, err := ex.Databases(context.Background())
	if err != nil || !reflect.DeepEqual(dbs, []string{"main"}) {
		t.Fatalf("databases = %v, %v", dbs, err)
	}
	schema, err := ex.Schema(context.Background())
	if err != nil {
		t.Fatalf("schema: %v", err)
	}
	if len(schema.Tables) != 3 {
		t.Fatalf("tables = %d, want 3", len(schema.Tables))
	}
	for _, tbl := range schema.Tables {
		if tbl.Schema != "main" {
			t.Fatalf("table %q schema = %q, want main", tbl.Name, tbl.Schema)
		}
	}
	if err := ex.TestConnection(context.Background()); err != nil {
		t.Fatalf("test connection: %v", err)
	}
}

func TestDemoDriverRegistered(t *testing.T) {
	driver, ok := GetDriver(models.ConnectorDemo)
	if !ok {
		t.Fatal("demo driver is not registered")
	}
	ex, err := driver.NewExecutor(nil)
	if err != nil || ex == nil {
		t.Fatalf("new executor: %v", err)
	}
	if err := driver.TestConfig(context.Background(), nil); err != nil {
		t.Fatalf("test config: %v", err)
	}
}

func TestDemoExecutorDeterministicRowCount(t *testing.T) {
	ex := demoExecutor(t)
	rs, err := ex.Execute(context.Background(), `SELECT COUNT(*) AS n FROM sales`, nil, OutputLimits{})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if len(rs.Rows) != 1 || toInt64(rs.Rows[0][0]) != 1200 {
		t.Fatalf("row count = %v, want 1200", rs.Rows)
	}
}

func TestDemoExecutorAggregateIsStable(t *testing.T) {
	ex := demoExecutor(t)
	const q = `SELECT region, ROUND(SUM(revenue), 2) AS revenue, SUM(units) AS units
	           FROM sales GROUP BY region ORDER BY region`
	first, err := ex.Execute(context.Background(), q, nil, OutputLimits{})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if len(first.Columns) != 3 || len(first.Rows) != 4 {
		t.Fatalf("shape: %d cols, %d rows", len(first.Columns), len(first.Rows))
	}
	var total int64
	for _, row := range first.Rows {
		if toInt64(row[2]) <= 0 {
			t.Fatalf("units not positive: %v", row)
		}
		total += toInt64(row[2])
	}
	if total < int64(demoSalesRows) || total > int64(demoSalesRows)*40 {
		t.Fatalf("total units %d outside the possible range", total)
	}
	second, err := ex.Execute(context.Background(), q, nil, OutputLimits{})
	if err != nil {
		t.Fatalf("execute again: %v", err)
	}
	if !reflect.DeepEqual(first.Rows, second.Rows) {
		t.Fatal("demo aggregate is not deterministic")
	}
}

func TestDemoExecutorAppliesLimitAndByteBudget(t *testing.T) {
	ex := demoExecutor(t)
	rs, err := ex.Execute(context.Background(), `SELECT * FROM sales`, nil, OutputLimits{MaxRows: 10})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if len(rs.Rows) != 10 {
		t.Fatalf("rows = %d, want 10", len(rs.Rows))
	}
	// A budget smaller than a single row drops even the first row.
	rs, err = ex.Execute(context.Background(), `SELECT * FROM sales`, nil, OutputLimits{MaxBytes: 5})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if !rs.Truncated || len(rs.Rows) != 0 || rs.RowsIncluded != 0 {
		t.Fatalf("expected an empty truncated result, got truncated=%v rows=%d included=%d",
			rs.Truncated, len(rs.Rows), rs.RowsIncluded)
	}
	rs, err = ex.Execute(context.Background(), `SELECT * FROM sales`, nil, OutputLimits{MaxBytes: 200})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if !rs.Truncated || len(rs.Rows) == 0 || len(rs.Rows) >= 1200 {
		t.Fatalf("expected partial truncation, got truncated=%v rows=%d", rs.Truncated, len(rs.Rows))
	}
	if rs.RowsIncluded != len(rs.Rows) || rs.RowsTotal != -1 || rs.Bytes <= 0 {
		t.Fatalf("bad truncation metadata: included=%d rows=%d total=%d bytes=%d",
			rs.RowsIncluded, len(rs.Rows), rs.RowsTotal, rs.Bytes)
	}
}

func TestDemoExecutorEnforcesMaxRowsInTheLoop(t *testing.T) {
	ex := demoExecutor(t)
	for _, q := range []string{
		// ApplyLimit appends inside the trailing comment, so only the loop cap
		// can bound this query.
		`SELECT * FROM sales -- 100`,
		// ApplyLimit sees "LIMIT" inside the string literal and skips.
		`SELECT 'LIMIT' AS w, * FROM sales`,
	} {
		rs, err := ex.Execute(context.Background(), q, nil, OutputLimits{MaxRows: 3})
		if err != nil {
			t.Fatalf("%s: %v", q, err)
		}
		if len(rs.Rows) != 3 {
			t.Fatalf("%s: rows = %d, want 3", q, len(rs.Rows))
		}
	}
}

func TestDemoExecutorEmptyAndInvalidQueries(t *testing.T) {
	ex := demoExecutor(t)
	ctx := context.Background()
	for _, q := range []string{"", "   ", "-- only", "/* only */"} {
		rs, err := ex.Execute(ctx, q, nil, OutputLimits{})
		if err != nil {
			t.Fatalf("query %q: unexpected error %v", q, err)
		}
		if rs == nil || len(rs.Columns) != 0 || len(rs.Rows) != 0 {
			t.Fatalf("query %q: result = %+v, want an empty result", q, rs)
		}
	}

	_, err := ex.Execute(ctx, `SELECT 'unterminated`, nil, OutputLimits{})
	if err == nil {
		t.Fatal("expected an error for an unterminated literal")
	}
	msg := strings.ToLower(err.Error())
	if !strings.Contains(msg, "invalid query") || strings.Contains(msg, "read-only") {
		t.Fatalf("unterminated literal error = %v, want invalid query without read-only", err)
	}
}

func TestDemoExecutorInfersTypesAcrossNulls(t *testing.T) {
	ex := demoExecutor(t)
	ctx := context.Background()

	rs, err := ex.Execute(ctx, `SELECT CASE WHEN region = 'North' THEN 1.5 END AS r FROM sales`, nil, OutputLimits{})
	if err != nil {
		t.Fatalf("nullable expression: %v", err)
	}
	if len(rs.Columns) != 1 || rs.Columns[0].Type != "real" {
		t.Fatalf("nullable expression columns = %+v, want real", rs.Columns)
	}

	rs, err = ex.Execute(ctx, `SELECT 1 AS x FROM sales WHERE 1 = 0`, nil, OutputLimits{})
	if err != nil {
		t.Fatalf("empty result: %v", err)
	}
	if len(rs.Columns) != 1 || rs.Columns[0].Type != "" {
		t.Fatalf("empty result columns = %+v, want an empty type", rs.Columns)
	}

	rs, err = ex.Execute(ctx, `SELECT NULL AS n FROM sales LIMIT 1`, nil, OutputLimits{})
	if err != nil {
		t.Fatalf("null column: %v", err)
	}
	if len(rs.Columns) != 1 || rs.Columns[0].Type != "text" {
		t.Fatalf("null column columns = %+v, want text", rs.Columns)
	}
}

func TestDemoExecutorReadOnly(t *testing.T) {
	ex := demoExecutor(t)
	for _, q := range []string{
		"DELETE FROM sales",
		"INSERT INTO sales (date) VALUES ('2026-01-01')",
		"DROP TABLE sales",
		"  -- comment\nUPDATE sales SET revenue = 0",
		"PRAGMA writable_schema = ON",
	} {
		_, err := ex.Execute(context.Background(), q, nil, OutputLimits{})
		if err == nil || !strings.Contains(strings.ToLower(err.Error()), "read-only") {
			t.Fatalf("query %q: want read-only error, got %v", q, err)
		}
	}
}

func TestSplitDemoStatements(t *testing.T) {
	valid := []struct {
		name  string
		query string
		want  int
	}{
		{"trailing semicolon", `SELECT 1;`, 1},
		{"double semicolon", `SELECT 1;;`, 1},
		{"quoted semicolon", `SELECT ';' AS semi`, 1},
		{"escaped quote", `SELECT 'it''s; fine'`, 1},
		{"double-quoted identifier", `SELECT ";" FROM sales`, 1},
		{"backtick identifier", "SELECT `;` FROM sales", 1},
		{"bracket identifier", `SELECT [;] FROM sales`, 1},
		{"line comment", "SELECT 1 -- ;\n", 1},
		{"block comment", `SELECT 1 /* ; */;`, 1},
		{"comment only", `-- nothing`, 0},
		{"two statements", `SELECT 1; SELECT 2`, 2},
	}
	for _, tc := range valid {
		stmts, err := splitDemoStatements(tc.query)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if len(stmts) != tc.want {
			t.Fatalf("%s: got %d statements, want %d (%q)", tc.name, len(stmts), tc.want, stmts)
		}
	}

	for _, q := range []string{
		`SELECT 'oops`,
		`SELECT "oops`,
		"SELECT `oops",
		`SELECT [oops`,
		`SELECT 1 /* oops`,
	} {
		if _, err := splitDemoStatements(q); err == nil {
			t.Fatalf("query %q: expected an unterminated literal/comment error", q)
		}
	}
}

func TestDemoExecutorRejectsMultipleStatements(t *testing.T) {
	ex := demoExecutor(t)
	ctx := context.Background()

	rejected := []struct {
		query  string
		params map[string]string
	}{
		{`SELECT 1; PRAGMA query_only = OFF`, nil},
		{`SELECT 1; INSERT INTO regions (region, manager) VALUES ('Bypass','B')`, nil},
		{`{{p}}`, map[string]string{"p": "PRAGMA query_only = OFF"}},
		{`{{p}}`, map[string]string{"p": "DELETE FROM sales"}},
		{`SELECT {{p}}`, map[string]string{"p": "0; DELETE FROM sales"}},
	}
	for _, tc := range rejected {
		_, err := ex.Execute(ctx, tc.query, tc.params, OutputLimits{})
		if err == nil || !strings.Contains(strings.ToLower(err.Error()), "read-only") {
			t.Fatalf("query %q params %v: want read-only error, got %v", tc.query, tc.params, err)
		}
	}

	// Neither the data nor the connection guard may have been disarmed.
	rs, err := ex.Execute(ctx, `SELECT COUNT(*) AS n FROM sales`, nil, OutputLimits{})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if toInt64(rs.Rows[0][0]) != 1200 {
		t.Fatalf("row count = %v, want 1200", rs.Rows[0][0])
	}
	if _, err := ex.Execute(ctx, `WITH x AS (SELECT 1) DELETE FROM sales`, nil, OutputLimits{}); err == nil {
		t.Fatal("connection guard was disarmed")
	}

	// Semicolons inside literals, comments, and a single trailing separator
	// are not extra statements.
	for _, q := range []string{
		`SELECT 1;`,
		`SELECT ';' AS semi`,
		"SELECT 1 -- ;\n",
		`SELECT 1 /* ; */;`,
	} {
		if _, err := ex.Execute(ctx, q, nil, OutputLimits{}); err != nil {
			t.Fatalf("query %q: unexpected error %v", q, err)
		}
	}
}

func TestDemoExecutorInfersExpressionTypes(t *testing.T) {
	ex := demoExecutor(t)
	for _, tc := range []struct {
		query string
		want  string
	}{
		{`SELECT COUNT(*) AS n FROM sales`, "integer"},
		{`SELECT ROUND(SUM(revenue), 2) AS r FROM sales`, "real"},
	} {
		rs, err := ex.Execute(context.Background(), tc.query, nil, OutputLimits{})
		if err != nil {
			t.Fatalf("%s: %v", tc.query, err)
		}
		if len(rs.Columns) != 1 || rs.Columns[0].Type != tc.want {
			t.Fatalf("%s: columns = %+v, want type %q", tc.query, rs.Columns, tc.want)
		}
	}

	// The declared DATE type must survive so time-series detection can see it.
	rs, err := ex.Execute(context.Background(), `SELECT date FROM sales LIMIT 1`, nil, OutputLimits{})
	if err != nil {
		t.Fatalf("date query: %v", err)
	}
	if len(rs.Columns) != 1 || rs.Columns[0].Type != "date" {
		t.Fatalf("date column = %+v, want type %q", rs.Columns, "date")
	}
}

func TestDemoExecutorReadOnlyAtTheConnection(t *testing.T) {
	ex := demoExecutor(t)
	ctx := context.Background()

	for _, q := range []string{
		`WITH doomed AS (SELECT 1) DELETE FROM sales`,
		`WITH x AS (SELECT 1) INSERT INTO sales (date, region, channel, product, revenue, units, margin)
		 SELECT '2026-01-01', 'North', 'Direct', 'Atlas Sensor', 1, 1, 0.2`,
	} {
		if _, err := ex.Execute(ctx, q, nil, OutputLimits{}); err == nil {
			t.Fatalf("query %q: expected a write to be rejected", q)
		}
	}

	if _, err := ex.Execute(ctx, `SELECT {{p}} AS x`,
		map[string]string{"p": "0; DROP TABLE sales"}, OutputLimits{}); err == nil {
		t.Fatal("parameter-injected write was not rejected")
	}

	// The dataset must still be intact after every rejected attempt.
	rs, err := ex.Execute(ctx, `SELECT COUNT(*) AS n FROM sales`, nil, OutputLimits{})
	if err != nil {
		t.Fatalf("sample dataset is no longer queryable: %v", err)
	}
	if toInt64(rs.Rows[0][0]) != 1200 {
		t.Fatalf("row count = %v, want 1200", rs.Rows[0][0])
	}
}

func TestDemoExecutorParams(t *testing.T) {
	ex := demoExecutor(t)
	rs, err := ex.Execute(context.Background(),
		`SELECT COUNT(*) AS n FROM sales WHERE region = {{region}}`,
		map[string]string{"region": "'North'"}, OutputLimits{})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if toInt64(rs.Rows[0][0]) <= 0 {
		t.Fatal("expected rows for North")
	}
}

func TestDemoExecutorUnknownTableErrors(t *testing.T) {
	ex := demoExecutor(t)
	if _, err := ex.Execute(context.Background(), `SELECT * FROM nope`, nil, OutputLimits{}); err == nil {
		t.Fatal("expected an error for an unknown table")
	}
}

func toInt64(v interface{}) int64 {
	switch n := v.(type) {
	case int64:
		return n
	case int:
		return int64(n)
	case float64:
		return int64(n)
	}
	return -1
}
