package executor

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"sync"

	_ "modernc.org/sqlite"
)

const (
	demoDatasetName = "aether_retail_v1"
	demoSalesRows   = 1200
)

var (
	demoOnce sync.Once
	demoDB   *sql.DB
	demoErr  error
)

// DemoExecutor runs read-only SQL over an in-memory sample dataset shared by
// every org. The data is deterministic (fixed schema, fixed seed, fixed row
// count) so screenshots and tour copy never drift between machines.
type DemoExecutor struct{}

// NewDemoExecutor returns an executor over the built-in sample dataset,
// initializing the in-memory database on first use.
func NewDemoExecutor() (*DemoExecutor, error) {
	if _, err := demoDatabase(); err != nil {
		return nil, err
	}
	return &DemoExecutor{}, nil
}

func demoDatabase() (*sql.DB, error) {
	demoOnce.Do(func() {
		db, err := sql.Open("sqlite", "file:aether_demo?mode=memory&cache=shared")
		if err != nil {
			demoErr = fmt.Errorf("open sample database: %w", err)
			return
		}
		// One connection serializes access to the shared in-memory database;
		// sample queries are tiny, so this costs nothing measurable.
		db.SetMaxOpenConns(1)
		if _, err := db.Exec(demoSchemaSQL); err != nil {
			demoErr = fmt.Errorf("create sample schema: %w", err)
			return
		}
		if err := seedDemoSales(db); err != nil {
			demoErr = fmt.Errorf("seed sample data: %w", err)
			return
		}
		// Defense in depth after the prefix guard: SQLite itself rejects every
		// write from here on, including CTEs and parameter-injected statements
		// that the guard's prefix check cannot see. Set it after seeding (it
		// would block the seed) and fail closed if it does not take.
		if _, err := db.Exec(`PRAGMA query_only = ON`); err != nil {
			demoErr = fmt.Errorf("make sample database read-only: %w", err)
			return
		}
		demoDB = db
	})
	return demoDB, demoErr
}

func (d *DemoExecutor) Execute(ctx context.Context, query string, params map[string]string, limits OutputLimits) (*ResultSet, error) {
	resolved := ResolveParams(query, params)
	stmts, err := splitDemoStatements(resolved)
	if err != nil {
		return nil, fmt.Errorf("invalid query: %w", err)
	}
	if len(stmts) == 0 {
		// An empty cell is a no-op, not a write attempt.
		return &ResultSet{Columns: []Column{}, Rows: [][]interface{}{}}, nil
	}
	if len(stmts) > 1 {
		return nil, fmt.Errorf("sample data is read-only: one statement at a time")
	}
	if err := demoReadOnly(stmts[0]); err != nil {
		return nil, err
	}
	db, err := demoDatabase()
	if err != nil {
		return nil, err
	}
	resolved = ApplyLimit(resolved, limits.MaxRows)
	rows, err := db.QueryContext(ctx, resolved)
	if err != nil {
		return nil, fmt.Errorf("query: %w", err)
	}
	defer rows.Close()

	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	colTypes, _ := rows.ColumnTypes()
	columns := make([]Column, len(cols))
	var inferred []int
	for i, name := range cols {
		typ := ""
		if i < len(colTypes) {
			typ = strings.ToLower(colTypes[i].DatabaseTypeName())
		}
		columns[i] = Column{Name: name, Type: typ}
		if typ == "" {
			// SQLite reports no declared type for expressions (COUNT(*),
			// ROUND(SUM(...)), literals); fill those in from the first row.
			inferred = append(inferred, i)
		}
	}

	acc := newRowAccumulator(limits)
	sawRow := false
	for rows.Next() && !acc.full() {
		values := make([]interface{}, len(cols))
		ptrs := make([]interface{}, len(cols))
		for i := range values {
			ptrs[i] = &values[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		for i, v := range values {
			if b, ok := v.([]byte); ok {
				values[i] = string(b)
			}
		}
		sawRow = true
		// Fill still-unknown expression columns from the first non-NULL value
		// seen. This runs before acc.add so a row dropped by the byte budget
		// still informs the column types.
		if len(inferred) > 0 {
			pending := inferred[:0]
			for _, i := range inferred {
				if values[i] == nil {
					pending = append(pending, i)
					continue
				}
				columns[i].Type = demoInferColumnType(values[i])
			}
			inferred = pending
		}
		if !acc.add(values) {
			break
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// A column that was NULL in every returned row reads as text (the old
	// behavior). A query with no rows leaves the type empty rather than
	// inventing one.
	if sawRow {
		for _, i := range inferred {
			columns[i].Type = "text"
		}
	}
	return acc.result(columns), nil
}

// demoInferColumnType maps a scanned value to a display type for expression
// columns that SQLite does not type. Callers pass a non-nil value; NULLs defer
// inference to a later row.
func demoInferColumnType(v interface{}) string {
	switch v.(type) {
	case int64, int:
		return "integer"
	case float64:
		return "real"
	case bool:
		return "boolean"
	default:
		return "text"
	}
}

// demoReadOnly rejects a single statement that could mutate the dataset. The
// statement passed here is already known to be the only one; the guard runs on
// the fully resolved SQL so parameter substitution cannot smuggle in a write.
// The database is ephemeral, but writes would vanish on restart and teach the
// wrong model.
func demoReadOnly(stmt string) error {
	upper := strings.ToUpper(stripLeadingSQLComments(strings.TrimSpace(stmt)))
	for _, prefix := range []string{
		"INSERT", "UPDATE", "DELETE", "REPLACE", "CREATE", "DROP", "ALTER",
		"ATTACH", "DETACH", "PRAGMA", "VACUUM", "TRUNCATE",
	} {
		if strings.HasPrefix(upper, prefix) {
			return fmt.Errorf("sample data is read-only")
		}
	}
	return nil
}

// splitDemoStatements splits SQL at semicolons that fall outside string
// literals ('...', "...", `...`, [...]) and comments (-- and /* ... */).
// Empty statements are dropped, so trailing semicolons are harmless. Comments
// are replaced by a single space to keep surrounding tokens apart. An
// unterminated literal or comment is an error: such input cannot be classified
// safely, so it is rejected rather than guessed at.
func splitDemoStatements(query string) ([]string, error) {
	var (
		stmts []string
		cur   strings.Builder
	)
	flush := func() {
		if strings.TrimSpace(cur.String()) != "" {
			stmts = append(stmts, cur.String())
		}
		cur.Reset()
	}
	for i := 0; i < len(query); {
		c := query[i]
		switch {
		case c == '\'' || c == '"' || c == '`':
			quote := c
			cur.WriteByte(c)
			i++
			closed := false
			for i < len(query) {
				cur.WriteByte(query[i])
				if query[i] == quote {
					if i+1 < len(query) && query[i+1] == quote {
						cur.WriteByte(query[i+1])
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return nil, fmt.Errorf("unterminated string or identifier")
			}
		case c == '[':
			cur.WriteByte(c)
			i++
			closed := false
			for i < len(query) {
				cur.WriteByte(query[i])
				if query[i] == ']' {
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return nil, fmt.Errorf("unterminated string or identifier")
			}
		case c == '-' && i+1 < len(query) && query[i+1] == '-':
			for i < len(query) && query[i] != '\n' {
				i++
			}
			cur.WriteByte(' ')
		case c == '/' && i+1 < len(query) && query[i+1] == '*':
			i += 2
			closed := false
			for i+1 < len(query) {
				if query[i] == '*' && query[i+1] == '/' {
					i += 2
					closed = true
					break
				}
				i++
			}
			if !closed {
				return nil, fmt.Errorf("unterminated comment")
			}
			cur.WriteByte(' ')
		case c == ';':
			flush()
			i++
		default:
			cur.WriteByte(c)
			i++
		}
	}
	flush()
	return stmts, nil
}

// stripLeadingSQLComments removes whitespace, line comments and block comments
// from the front of a statement so keyword checks cannot be evaded with a
// comment prefix.
func stripLeadingSQLComments(s string) string {
	for {
		s = strings.TrimSpace(s)
		switch {
		case strings.HasPrefix(s, "--"):
			if i := strings.IndexByte(s, '\n'); i >= 0 {
				s = s[i+1:]
				continue
			}
			return ""
		case strings.HasPrefix(s, "/*"):
			if i := strings.Index(s, "*/"); i >= 0 {
				s = s[i+2:]
				continue
			}
			return ""
		default:
			return s
		}
	}
}

// TestConnection reports the sample dataset as available, failing if the
// database could not be opened, seeded, or made read-only.
func (d *DemoExecutor) TestConnection(ctx context.Context) error {
	if _, err := demoDatabase(); err != nil {
		return err
	}
	return nil
}

// Databases lists the single logical sample database.
func (d *DemoExecutor) Databases(ctx context.Context) ([]string, error) {
	if _, err := demoDatabase(); err != nil {
		return nil, err
	}
	return []string{"main"}, nil
}

// Schema describes the built-in sample tables.
func (d *DemoExecutor) Schema(ctx context.Context) (*SchemaInfo, error) {
	if _, err := demoDatabase(); err != nil {
		return nil, err
	}
	return &SchemaInfo{Tables: []TableInfo{
		{
			Schema: "main", Name: "sales",
			Description: "One row per region, channel, and product per month.",
			Columns: []ColumnInfo{
				{Name: "date", Type: "date"}, {Name: "region", Type: "text"},
				{Name: "channel", Type: "text"}, {Name: "product", Type: "text"},
				{Name: "revenue", Type: "real"}, {Name: "units", Type: "integer"},
				{Name: "margin", Type: "real"},
			},
		},
		{
			Schema: "main", Name: "regions",
			Description: "Region managers.",
			Columns:     []ColumnInfo{{Name: "region", Type: "text"}, {Name: "manager", Type: "text"}},
		},
		{
			Schema: "main", Name: "products",
			Description: "Product catalog and list prices.",
			Columns:     []ColumnInfo{{Name: "product", Type: "text"}, {Name: "category", Type: "text"}, {Name: "unit_price", Type: "real"}},
		},
	}}, nil
}

// Close is a no-op: the shared sample database lives for the process lifetime.
func (d *DemoExecutor) Close() error { return nil }
