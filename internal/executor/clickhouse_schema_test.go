package executor

import (
	"context"
	"fmt"
	"testing"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/stretchr/testify/require"
)

// commentRows is a scripted driver.Rows for catalog queries: it hands back one
// row per entry and scans only strings, which is all Schema reads.
type commentRows struct {
	data [][]string
	i    int
}

func (r *commentRows) Next() bool { r.i++; return r.i <= len(r.data) }

func (r *commentRows) Scan(dest ...any) error {
	row := r.data[r.i-1]
	for i := range dest {
		if i >= len(row) {
			break
		}
		target, ok := dest[i].(*string)
		if !ok {
			return fmt.Errorf("commentRows: unsupported scan target %T", dest[i])
		}
		*target = row[i]
	}
	return nil
}

func (r *commentRows) ScanStruct(any) error             { return nil }
func (r *commentRows) ColumnTypes() []driver.ColumnType { return nil }
func (r *commentRows) Totals(...any) error              { return nil }
func (r *commentRows) Columns() []string                { return nil }
func (r *commentRows) Close() error                     { return nil }
func (r *commentRows) Err() error                       { return nil }
func (r *commentRows) HasData() bool                    { return false }

// schemaFakeConn scripts Query results and records every statement, so a test
// can pin how many catalog round trips Schema() makes.
type schemaFakeConn struct {
	*fakeConn
	queries []string
	rows    []driver.Rows
}

func (f *schemaFakeConn) Query(ctx context.Context, query string, _ ...any) (driver.Rows, error) {
	f.queries = append(f.queries, query)
	if len(f.rows) == 0 {
		return fakeRows{}, nil
	}
	next := f.rows[0]
	f.rows = f.rows[1:]
	return next, nil
}

// TestSchemaReadsTableCommentsInOneCatalogQuery is the regression guard for the
// N+1 that made large catalogs slow: Schema() used to issue one
// SELECT ... FROM system.tables per table, so a warehouse with thousands of
// tables made thousands of round trips. It now reads columns and comments in
// exactly two queries, regardless of table count.
func TestSchemaReadsTableCommentsInOneCatalogQuery(t *testing.T) {
	const tableCount = 50

	columns := &commentRows{}
	comments := &commentRows{}
	for i := 0; i < tableCount; i++ {
		table := fmt.Sprintf("t_%02d", i)
		columns.data = append(columns.data, []string{"analytics", table, "id", "UInt64", ""})
		comments.data = append(comments.data, []string{"analytics", table, fmt.Sprintf("comment %d", i)})
	}

	fake := &schemaFakeConn{fakeConn: &fakeConn{}, rows: []driver.Rows{columns, comments}}
	exec := NewPooledClickHouseExecutor(fake, nil)

	info, err := exec.Schema(context.Background())
	require.NoError(t, err)
	require.Len(t, info.Tables, tableCount)
	require.Equal(t, "analytics", info.Tables[7].Schema)
	require.Equal(t, "t_07", info.Tables[7].Name)
	require.Equal(t, "comment 7", info.Tables[7].Description)
	require.Len(t, fake.queries, 2,
		"catalog reads must not scale with table count (got %d queries for %d tables)", len(fake.queries), tableCount)
}

// TestSchemaSurvivesAFailingCommentQuery keeps the old non-fatal contract:
// descriptions are cosmetic, so a comment failure must not blank the catalog.
func TestSchemaSurvivesAFailingCommentQuery(t *testing.T) {
	columns := &commentRows{data: [][]string{{"analytics", "t", "id", "UInt64", ""}}}
	fake := &schemaFakeConn{fakeConn: &fakeConn{}, rows: []driver.Rows{columns}}

	info, err := NewPooledClickHouseExecutor(fake, nil).Schema(context.Background())
	require.NoError(t, err)
	require.Len(t, info.Tables, 1)
	require.Empty(t, info.Tables[0].Description, "a missing comment must stay empty, not fail the read")
}
