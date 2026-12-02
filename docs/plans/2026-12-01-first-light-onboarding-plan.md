# First Light Onboarding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the First Light onboarding system — a hands-on first-run notebook tour, five contextual first-visit tours, an Agents tour gated on configured agents, a built-in sample dataset that never clutters pickers, and server-side progress with a replayable Guides menu.

**Architecture:** A small in-house tour engine (`web/src/onboarding/`) renders a four-rect scrim, a cutout reticle, and a popover anchored by shared `data-tour` constants; progress lives in `users.onboarding` JSONB behind three endpoints; a `demo` connector type backed by an in-memory SQLite database gives every org a real query target seeded at org creation and backfilled at startup.

**Tech Stack:** Go 1.26 (`net/http` ServeMux, pgx, `modernc.org/sqlite`), React 19 + TypeScript + React Query, Vitest, Playwright, Postgres.

**Design doc:** `docs/plans/2026-12-01-first-light-onboarding-design.md`

---

## Conventions

- Every Go test command runs through the disposable test DB script and keeps the repo's `-timeout 3m`:
  `bash scripts/go-test.sh ./internal/api/ -run 'TestName' -count=1 -v`
- Frontend unit tests: `cd web && npm run test:run -- src/onboarding/<file>.test.ts`
- Type-check and build before every commit that touches `web/`: `cd web && npm run build` (it runs
  `tsc -b`; the root tsconfig is solution-style, so `npx tsc --noEmit` does not type-check the app
  projects and can miss real errors).
- Commit at the end of every task with the shown message (conventional commits; this branch is `feat/first-light-onboarding`).
- Never commit to `main`.

**Test conventions (important):**
- `internal/api` tests are `package api_test`. Use `setupTestServer(t)` and `registerAndGetToken(t, srv, email, org)`, and send requests with `srv.ServeHTTP(rec, req)` (`*api.Server` implements `http.Handler`). `srv.mux` is unexported and handler types are unexported — decode responses into local structs instead. For direct SQL, use the exported `srv.DB().Pool`.
- Any task snippet below that shows `package api` or `srv.mux` is superseded by this convention.

---

## Phase 1 — Server: progress and sample data

### Task 1: Migration V140 — onboarding progress and demo flag

**Files:**
- Create: `internal/database/migrations/V140__onboarding.sql`
- Modify: `internal/models/connector.go:8-31`
- Test: `internal/database/database_test.go` (new `TestMigration140Onboarding`)

- [ ] **Step 1: Write the migration**

```sql
-- Migration 140: First Light onboarding.
--
-- users.onboarding holds the per-user tour document (see
-- internal/api/onboarding_handlers.go). Existing accounts are marked legacy so
-- the release never opens an unprompted tour on the installed base; accounts
-- created after this migration keep the empty default and start onboarding on
-- first login.
--
-- connectors.is_demo marks the org's built-in sample connector. A second demo
-- row can never exist (partial unique index), and every management surface
-- filters the flag out.
ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE connectors ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS idx_connectors_demo_per_org
  ON connectors (org_id) WHERE is_demo;

UPDATE users
   SET onboarding = '{"version":1,"legacy":true}'::jsonb
 WHERE onboarding = '{}'::jsonb;
```

- [ ] **Step 2: Add the model field**

In `internal/models/connector.go`, add after `TableDenylist`:

```go
	// IsDemo marks the org's built-in sample connector (type "demo"). It is
	// hidden from management surfaces, pickers, search, and trash; the tour
	// layer and the starter notebook reach it deliberately.
	IsDemo bool `json:"is_demo,omitempty"`
```

Add the type constant next to the other connector types:

```go
	// ConnectorDemo is the built-in sample dataset. It is seeded per org and
	// cannot be created through the API.
	ConnectorDemo ConnectorType = "demo"
```

- [ ] **Step 3: Run migrations against the test database**

Run: `bash scripts/go-test.sh ./internal/api/ -run 'TestEveryoneGroupExists' -count=1 -v`
Expected: PASS (the test server applies all migrations at startup; a syntax error fails here).

- [ ] **Step 4: Pin the schema contract with a migration test**

Add `TestMigration140Onboarding` to `internal/database/database_test.go`, following
`TestMigration107Warehouses`: connect, `db.Migrate`, then assert (a) both columns exist with
`is_nullable = 'NO'` and the expected defaults; (b) `pg_indexes.indexdef` for
`idx_connectors_demo_per_org` contains `WHERE is_demo` and does **not** contain `deleted_at`;
(c) inside a rolled-back transaction, a second live demo row for one org fails with SQLSTATE
`23505`, still fails after the first is soft-deleted, and the resurrect upsert
`ON CONFLICT (org_id) WHERE is_demo DO UPDATE SET deleted_at = NULL RETURNING id` returns the
original id; (d) inside a rolled-back transaction, the backfill UPDATE marks a `{}` user
`{"version":1,"legacy":true}` and leaves a non-empty document byte-identical.

- [ ] **Step 5: Commit**

```bash
git add internal/database/migrations/V140__onboarding.sql internal/database/database_test.go internal/models/connector.go
git commit -m "feat: add onboarding progress and demo connector schema"
```

---

### Task 2: Onboarding GET/PATCH API

**Files:**
- Create: `internal/api/onboarding_handlers.go`
- Create: `internal/api/onboarding_handlers_test.go`
- Modify: `internal/api/router.go` (register the routes next to the other user routes, around line 700)

- [ ] **Step 1: Write the failing tests**

Create `internal/api/onboarding_handlers_test.go`:

```go
package api

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestOnboardingGetDefaults(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "onboarding-defaults@example.com", "Onboarding Org")

	req := httptest.NewRequest(http.MethodGet, "/api/v1/onboarding", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.mux.ServeHTTP(rec, req)

	require.Equal(t, http.StatusOK, rec.Code)
	var doc onboardingDoc
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &doc))
	require.Equal(t, onboardingVersion, doc.Version)
	require.False(t, doc.Legacy)
	require.NotNil(t, doc.Tours)
	require.Empty(t, doc.Tours)
}

func TestOnboardingPatchMergesAndKeepsLegacyImmutable(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "onboarding-patch@example.com", "Onboarding Org")

	patch := func(body string) (*httptest.ResponseRecorder, onboardingDoc) {
		req := httptest.NewRequest(http.MethodPatch, "/api/v1/onboarding", bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		srv.mux.ServeHTTP(rec, req)
		var doc onboardingDoc
		if rec.Code == http.StatusOK {
			require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &doc))
		}
		return rec, doc
	}

	rec, doc := patch(`{"tour":"notebook","status":"seen","step":2}`)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "seen", doc.Tours["notebook"].Status)
	require.Equal(t, 2, doc.Tours["notebook"].Step)

	rec, doc = patch(`{"tour":"notebook","status":"completed","step":7}`)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "completed", doc.Tours["notebook"].Status)
	require.NotNil(t, doc.Tours["notebook"].CompletedAt)

	// A second tour merges without losing the first.
	rec, doc = patch(`{"tour":"files","status":"skipped"}`)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "completed", doc.Tours["notebook"].Status)
	require.Equal(t, "skipped", doc.Tours["files"].Status)

	// legacy is never client-writable.
	req := httptest.NewRequest(http.MethodPatch, "/api/v1/onboarding", bytes.NewBufferString(`{"legacy":false}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	rec2 := httptest.NewRecorder()
	srv.mux.ServeHTTP(rec2, req2)
	require.Equal(t, http.StatusOK, rec2.Code)
	require.False(t, onboardingFromToken(t, srv, token).Legacy)
}

func TestOnboardingPatchValidation(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "onboarding-invalid@example.com", "Onboarding Org")

	cases := []string{
		`{"tour":"nope","status":"seen"}`,
		`{"tour":"notebook","status":"done"}`,
		`{"tour":"notebook","step":99}`,
		`{"tour":"notebook","step":-1}`,
	}
	for _, body := range cases {
		req := httptest.NewRequest(http.MethodPatch, "/api/v1/onboarding", bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		srv.mux.ServeHTTP(rec, req)
		require.Equalf(t, http.StatusBadRequest, rec.Code, "body %s", body)
	}
}

func TestOnboardingIsPerUser(t *testing.T) {
	srv := setupTestServer(t)
	tokenA := registerAndGetToken(t, srv, "onboarding-a@example.com", "Onboarding Org A")
	tokenB := registerAndGetToken(t, srv, "onboarding-b@example.com", "Onboarding Org B")

	req := httptest.NewRequest(http.MethodPatch, "/api/v1/onboarding", bytes.NewBufferString(`{"tour":"files","status":"completed"}`))
	req.Header.Set("Authorization", "Bearer "+tokenA)
	req.Header.Set("Content-Type", "application/json")
	srv.mux.ServeHTTP(httptest.NewRecorder(), req)

	require.Empty(t, onboardingFromToken(t, srv, tokenB).Tours)
}

// onboardingFromToken is a small helper shared by the onboarding tests.
func onboardingFromToken(t *testing.T, srv *Server, token string) onboardingDoc {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/onboarding", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	var doc onboardingDoc
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &doc))
	return doc
}
```

Add `"encoding/json"` to the test imports.

- [ ] **Step 2: Run the tests to confirm they fail**

Run: `bash scripts/go-test.sh ./internal/api/ -run 'TestOnboarding' -count=1 -v`
Expected: FAIL — `undefined: onboardingDoc` / 404 from the missing route.

- [ ] **Step 3: Implement the handlers**

Create `internal/api/onboarding_handlers.go`:

```go
package api

import (
	"encoding/json"
	"net/http"
	"time"
)

const (
	onboardingVersion   = 1
	onboardingMaxStep   = 20
	onboardingMaxTours  = 20
	starterNotebookName = "Your first notebook"
)

var onboardingTourIDs = map[string]struct{}{
	"notebook": {}, "files": {}, "connectors": {},
	"dashboards": {}, "sharing": {}, "agents": {},
}

type onboardingTour struct {
	Status      string     `json:"status"`
	Step        int        `json:"step,omitempty"`
	CompletedAt *time.Time `json:"completed_at,omitempty"`
}

type onboardingDoc struct {
	Version            int                        `json:"version"`
	Legacy             bool                       `json:"legacy,omitempty"`
	Tours              map[string]onboardingTour  `json:"tours"`
	StarterNotebookID  string                     `json:"starter_notebook_id,omitempty"`
	ChecklistDismissed bool                       `json:"checklist_dismissed,omitempty"`
}

// normalizeOnboarding fills the fields a stored document may omit and drops
// anything the client is not allowed to own (version always tracks the server).
func normalizeOnboarding(raw []byte) onboardingDoc {
	doc := onboardingDoc{Version: onboardingVersion, Tours: map[string]onboardingTour{}}
	if len(raw) == 0 {
		return doc
	}
	_ = json.Unmarshal(raw, &doc)
	doc.Version = onboardingVersion
	if doc.Tours == nil {
		doc.Tours = map[string]onboardingTour{}
	}
	if len(doc.Tours) > onboardingMaxTours {
		doc.Tours = map[string]onboardingTour{}
	}
	return doc
}

// @Summary Get onboarding progress
// @Description Returns the caller's tour progress. Absent keys mean "not started".
// @Tags onboarding
// @Produce json
// @Success 200 {object} object
// @Security BearerAuth
// @Router /onboarding [get]
func (s *Server) handleGetOnboarding(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var raw []byte
	if err := s.db.Pool.QueryRow(r.Context(),
		`SELECT onboarding FROM users WHERE id = $1`, claims.UserID).Scan(&raw); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load onboarding")
		return
	}
	writeJSON(w, http.StatusOK, normalizeOnboarding(raw))
}

type onboardingPatchRequest struct {
	Tour               *string `json:"tour"`
	Status             *string `json:"status"`
	Step               *int    `json:"step"`
	ChecklistDismissed *bool   `json:"checklist_dismissed"`
}

// @Summary Update onboarding progress
// @Description Merges one tour transition and/or the checklist dismissal into the caller's document.
// @Tags onboarding
// @Accept json
// @Produce json
// @Success 200 {object} object
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /onboarding [patch]
func (s *Server) handlePatchOnboarding(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var req onboardingPatchRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Tour == nil && req.ChecklistDismissed == nil {
		writeError(w, http.StatusBadRequest, "tour or checklist_dismissed is required")
		return
	}
	if req.Tour != nil {
		if _, ok := onboardingTourIDs[*req.Tour]; !ok {
			writeError(w, http.StatusBadRequest, "unknown tour")
			return
		}
		if req.Status == nil && req.Step == nil {
			writeError(w, http.StatusBadRequest, "status or step is required with tour")
			return
		}
	}
	if req.Status != nil {
		switch *req.Status {
		case "seen", "completed", "skipped":
		default:
			writeError(w, http.StatusBadRequest, "unknown status")
			return
		}
	}
	if req.Step != nil && (*req.Step < 0 || *req.Step > onboardingMaxStep) {
		writeError(w, http.StatusBadRequest, "step out of range")
		return
	}

	ctx := r.Context()
	tx, err := s.db.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update onboarding")
		return
	}
	defer tx.Rollback(ctx)

	var raw []byte
	if err := tx.QueryRow(ctx, `SELECT onboarding FROM users WHERE id = $1 FOR UPDATE`, claims.UserID).Scan(&raw); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load onboarding")
		return
	}
	doc, err := decodeOnboarding(raw)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load onboarding")
		return
	}
	if req.Tour != nil {
		tour := doc.Tours[*req.Tour]
		if req.Status != nil {
			tour.Status = *req.Status
			if *req.Status == "completed" {
				now := time.Now().UTC()
				tour.CompletedAt = &now
			}
		}
		if req.Step != nil {
			tour.Step = *req.Step
		}
		doc.Tours[*req.Tour] = tour
	}
	if req.ChecklistDismissed != nil {
		doc.ChecklistDismissed = *req.ChecklistDismissed
	}

	encoded, err := json.Marshal(doc)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to encode onboarding")
		return
	}
	if _, err := tx.Exec(ctx, `UPDATE users SET onboarding = $1 WHERE id = $2`, encoded, claims.UserID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update onboarding")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update onboarding")
		return
	}
	writeJSON(w, http.StatusOK, doc)
}
```

Note: unknown JSON keys (like `legacy`) are ignored by `decodeJSON`, which is the intent — the test asserts they cannot be written.

- [ ] **Step 4: Register the routes**

In `internal/api/router.go`, next to the other member routes (before the agent routes):

```go
	// First Light onboarding progress (per-user, caller-scoped).
	s.mux.Handle("GET /api/v1/onboarding", authMW(http.HandlerFunc(s.handleGetOnboarding)))
	s.mux.Handle("PATCH /api/v1/onboarding", authMW(http.HandlerFunc(s.handlePatchOnboarding)))
```

- [ ] **Step 5: Run the tests**

Run: `bash scripts/go-test.sh ./internal/api/ -run 'TestOnboarding' -count=1 -v`
Expected: PASS (4 tests).

- [ ] **Step 6: Commit**

```bash
git add internal/api/onboarding_handlers.go internal/api/onboarding_handlers_test.go internal/api/router.go
git commit -m "feat: add onboarding progress API"
```

---

### Task 3: Demo executor (embedded SQLite)

**Files:**
- Modify: `go.mod`, `go.sum` (`go get modernc.org/sqlite`)
- Create: `internal/executor/demo.go`
- Create: `internal/executor/demo_driver.go`
- Test: `internal/executor/demo_test.go`

- [ ] **Step 1: Add the dependency**

Run: `go get modernc.org/sqlite && go mod tidy`
Expected: `go.mod` gains `modernc.org/sqlite` (and its transitive modules); no CGO.

- [ ] **Step 2: Write the failing tests**

Create `internal/executor/demo_test.go`:

```go
package executor

import (
	"context"
	"strings"
	"testing"
)

func TestDemoExecutorSchemaAndDatabases(t *testing.T) {
	ex, err := NewDemoExecutor()
	if err != nil {
		t.Fatalf("new demo executor: %v", err)
	}
	dbs, err := ex.Databases(context.Background())
	if err != nil || len(dbs) != 1 || dbs[0] != "main" {
		t.Fatalf("databases = %v, %v", dbs, err)
	}
	schema, err := ex.Schema(context.Background())
	if err != nil {
		t.Fatalf("schema: %v", err)
	}
	if len(schema.Tables) != 3 {
		t.Fatalf("tables = %d, want 3", len(schema.Tables))
	}
}

func TestDemoExecutorAggregate(t *testing.T) {
	ex, err := NewDemoExecutor()
	if err != nil {
		t.Fatalf("new demo executor: %v", err)
	}
	rs, err := ex.Execute(context.Background(),
		`SELECT region, channel, ROUND(SUM(revenue), 2) AS revenue, SUM(units) AS units
		 FROM sales GROUP BY region, channel ORDER BY revenue DESC`, nil, OutputLimits{})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if len(rs.Columns) != 4 || len(rs.Rows) == 0 {
		t.Fatalf("unexpected shape: cols=%d rows=%d", len(rs.Columns), len(rs.Rows))
	}
	// Deterministic but not pinned to a specific region: see the bounds and
	// cross-run determinism assertions in internal/executor/demo_test.go.
	var total int64
	for _, row := range rs.Rows {
		total += row[3].(int64)
	}
	if total != 24403 {
		t.Fatalf("total units = %d, want 24403", total)
	}
}

func TestDemoExecutorDeterministicRowCount(t *testing.T) {
	ex, _ := NewDemoExecutor()
	rs, err := ex.Execute(context.Background(), `SELECT COUNT(*) AS n FROM sales`, nil, OutputLimits{})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if len(rs.Rows) != 1 || toInt64(rs.Rows[0][0]) != 1200 {
		t.Fatalf("row count = %v, want 1200", rs.Rows)
	}
}

func TestDemoExecutorAppliesLimitAndByteBudget(t *testing.T) {
	ex, _ := NewDemoExecutor()
	rs, err := ex.Execute(context.Background(), `SELECT * FROM sales`, nil, OutputLimits{MaxRows: 10})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if len(rs.Rows) != 10 {
		t.Fatalf("rows = %d, want 10", len(rs.Rows))
	}
	rs, err = ex.Execute(context.Background(), `SELECT * FROM sales`, nil, OutputLimits{MaxBytes: 200})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if !rs.Truncated || len(rs.Rows) >= 1200 {
		t.Fatalf("expected truncation, got truncated=%v rows=%d", rs.Truncated, len(rs.Rows))
	}
}

func TestDemoExecutorReadOnly(t *testing.T) {
	ex, _ := NewDemoExecutor()
	for _, q := range []string{
		"DELETE FROM sales",
		"INSERT INTO sales (date) VALUES ('2026-01-01')",
		"DROP TABLE sales",
		"  -- comment\nUPDATE sales SET revenue = 0",
	} {
		if _, err := ex.Execute(context.Background(), q, nil, OutputLimits{}); err == nil ||
			!strings.Contains(strings.ToLower(err.Error()), "read-only") {
			t.Fatalf("query %q: want read-only error, got %v", q, err)
		}
	}
}

func TestDemoExecutorParams(t *testing.T) {
	ex, _ := NewDemoExecutor()
	rs, err := ex.Execute(context.Background(),
		`SELECT COUNT(*) AS n FROM sales WHERE region = {{region}}`,
		map[string]string{"region": "'North'"}, OutputLimits{})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if toInt64(rs.Rows[0][0]) == 0 {
		t.Fatalf("expected rows for North")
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
```

- [ ] **Step 3: Run the tests to confirm they fail**

Run: `bash scripts/go-test.sh ./internal/executor/ -run 'TestDemo' -count=1 -v`
Expected: FAIL — `undefined: NewDemoExecutor`.

- [ ] **Step 4: Implement the executor**

Create `internal/executor/demo.go`:

```go
package executor

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"sync"

	_ "modernc.org/sqlite"
)

// The sample dataset is deterministic: one fixed PRNG seed, one schema, one
// row count, so a tour screenshot on any machine shows the same numbers.
const (
	demoDatasetName = "aether_retail_v1"
	demoSalesRows   = 1200
)

var (
	demoOnce sync.Once
	demoDB   *sql.DB
	demoErr  error
)

// DemoExecutor runs read-only SQL over an in-memory sample dataset.
type DemoExecutor struct{}

func NewDemoExecutor() (*DemoExecutor, error) {
	_, err := demoDatabase()
	return &DemoExecutor{}, err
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
		demoDB = db
	})
	return demoDB, demoErr
}

func (d *DemoExecutor) Execute(ctx context.Context, query string, params map[string]string, limits OutputLimits) (*ResultSet, error) {
	if err := demoReadOnly(query); err != nil {
		return nil, err
	}
	db, err := demoDatabase()
	if err != nil {
		return nil, err
	}
	resolved := ApplyLimit(ResolveParams(query, params), limits.MaxRows)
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
	for i, name := range cols {
		typ := "text"
		if i < len(colTypes) {
			typ = strings.ToLower(colTypes[i].DatabaseTypeName())
		}
		columns[i] = Column{Name: name, Type: typ}
	}

	rs := &ResultSet{Columns: columns, Rows: [][]interface{}{}}
	var totalBytes int64
	for rows.Next() {
		values := make([]interface{}, len(cols))
		ptrs := make([]interface{}, len(cols))
		for i := range values {
			ptrs[i] = &values[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		var rowBytes int64
		for i, v := range values {
			if b, ok := v.([]byte); ok {
				values[i] = string(b)
			}
			rowBytes += estimateValueSize(values[i])
		}
		if limits.MaxBytes > 0 && totalBytes+rowBytes > limits.MaxBytes && len(rs.Rows) > 0 {
			rs.Truncated = true
			rs.RowsIncluded = len(rs.Rows)
			rs.Bytes = totalBytes
			return rs, nil
		}
		totalBytes += rowBytes
		rs.Rows = append(rs.Rows, values)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rs.RowsIncluded = len(rs.Rows)
	rs.RowsTotal = int64(len(rs.Rows))
	rs.Bytes = totalBytes
	return rs, nil
}

// demoReadOnly rejects anything that could mutate the sample dataset. The
// database is ephemeral, but writes would vanish on restart and teach the
// wrong mental model.
func demoReadOnly(query string) error {
	trimmed := stripLeadingSQLComments(strings.TrimSpace(query))
	upper := strings.ToUpper(trimmed)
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

func (d *DemoExecutor) TestConnection(ctx context.Context) error { return nil }

func (d *DemoExecutor) Databases(ctx context.Context) ([]string, error) {
	return []string{"main"}, nil
}

func (d *DemoExecutor) Schema(ctx context.Context) (*SchemaInfo, error) {
	return &SchemaInfo{Tables: []TableInfo{
		{
			Schema: "sample", Name: "sales",
			Description: "One row per region, channel, and product per month.",
			Columns: []ColumnInfo{
				{Name: "date", Type: "text"},
				{Name: "region", Type: "text"},
				{Name: "channel", Type: "text"},
				{Name: "product", Type: "text"},
				{Name: "revenue", Type: "real"},
				{Name: "units", Type: "integer"},
				{Name: "margin", Type: "real"},
			},
		},
		{
			Schema: "sample", Name: "regions",
			Description: "Region managers.",
			Columns: []ColumnInfo{{Name: "region", Type: "text"}, {Name: "manager", Type: "text"}},
		},
		{
			Schema: "sample", Name: "products",
			Description: "Product catalog and list prices.",
			Columns: []ColumnInfo{{Name: "product", Type: "text"}, {Name: "category", Type: "text"}, {Name: "unit_price", Type: "real"}},
		},
	}}, nil
}

func (d *DemoExecutor) Close() error { return nil }
```

Create `internal/executor/demo_driver.go`:

```go
package executor

import (
	"context"
	"encoding/json"

	"github.com/the-heaven-labs/aether/internal/models"
)

type demoDriver struct{}

func (demoDriver) Type() models.ConnectorType { return models.ConnectorDemo }

func (demoDriver) ConfigSchema() ConfigSchema {
	return ConfigSchema{Fields: []ConfigField{
		{Name: "dataset", Type: "string", Default: demoDatasetName, Description: "Built-in dataset identifier"},
	}}
}

func (demoDriver) NewExecutor(raw json.RawMessage) (Executor, error) { return NewDemoExecutor() }

func (demoDriver) TestConfig(ctx context.Context, raw json.RawMessage) error { return nil }

func init() { RegisterDriver(demoDriver{}) }
```

Create `internal/executor/demo_seed.go` (schema + deterministic data):

```go
package executor

import "database/sql"

const demoSchemaSQL = `
CREATE TABLE sales (
  date TEXT NOT NULL, region TEXT NOT NULL, channel TEXT NOT NULL,
  product TEXT NOT NULL, revenue REAL NOT NULL, units INTEGER NOT NULL,
  margin REAL NOT NULL
);
CREATE TABLE regions (region TEXT PRIMARY KEY, manager TEXT NOT NULL);
CREATE TABLE products (product TEXT PRIMARY KEY, category TEXT NOT NULL, unit_price REAL NOT NULL);
CREATE INDEX idx_demo_sales_region ON sales(region);
`

// seedDemoSales writes a fixed dataset from a fixed-seed xorshift PRNG. It is
// deliberately not math/rand: the sequence must never change across Go
// releases, or screenshots and tests would drift.
func seedDemoSales(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	regions := []string{"North", "South", "East", "West"}
	managers := []string{"R. Okafor", "L. Mendes", "S. Iyer", "K. Novak"}
	channels := []string{"Direct", "Partner", "Online"}
	products := []struct {
		name     string
		category string
		price    float64
	}{
		{"Atlas Sensor", "Hardware", 240},
		{"Borealis Gateway", "Hardware", 520},
		{"Cirrus Module", "Hardware", 180},
		{"Delta Licence", "Software", 900},
		{"Ember Support", "Services", 310},
	}

	for i, r := range regions {
		if _, err := tx.Exec(`INSERT INTO regions (region, manager) VALUES (?, ?)`, r, managers[i]); err != nil {
			return err
		}
	}
	for _, p := range products {
		if _, err := tx.Exec(`INSERT INTO products (product, category, unit_price) VALUES (?, ?, ?)`, p.name, p.category, p.price); err != nil {
			return err
		}
	}

	stmt, err := tx.Prepare(`INSERT INTO sales (date, region, channel, product, revenue, units, margin) VALUES (?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	state := uint64(0x9E3779B97F4A7C15)
	next := func() uint64 { // xorshift64*
		state ^= state >> 12
		state ^= state << 25
		state ^= state >> 27
		return state * 0x2545F4914F6CDD1D
	}
	months := []string{"2025-01", "2025-02", "2025-03", "2025-04", "2025-05", "2025-06",
		"2025-07", "2025-08", "2025-09", "2025-10", "2025-11", "2025-12"}

	for i := 0; i < demoSalesRows; i++ {
		region := regions[next()%uint64(len(regions))]
		channel := channels[next()%uint64(len(channels))]
		product := products[next()%uint64(len(products))]
		month := months[next()%uint64(len(months))]
		units := int64(1 + next()%40)
		// A stable, region- and channel-weighted revenue so aggregates rank the
		// same way on every machine while still looking plausible.
		weight := 1.0 + float64(len(region))/10.0 + float64(len(channel))/20.0
		revenue := float64(units) * product.price * weight
		margin := 0.18 + float64(next()%30)/100.0
		if _, err := stmt.Exec(month+"-01", region, channel, product.name, revenue, units, margin); err != nil {
			return err
		}
	}
	return tx.Commit()
}
```

- [ ] **Step 5: Run the tests**

Run: `bash scripts/go-test.sh ./internal/executor/ -run 'TestDemo' -count=1 -v`
Expected: PASS. The aggregate test asserts a deterministic total, not a specific top region; if it reports a different total, stop and report it rather than editing the seed.

- [ ] **Step 6: Commit**

```bash
git add go.mod go.sum internal/executor/demo.go internal/executor/demo_driver.go internal/executor/demo_seed.go internal/executor/demo_test.go
git commit -m "feat: add built-in sample dataset executor"
```

---

### Task 4: Seed and govern the demo connector

**Files:**
- Create: `internal/api/demo_connector.go`
- Create: `internal/api/demo_connector_test.go`
- Modify: `internal/api/org_handlers.go:95-130` (user-created org)
- Modify: `internal/api/admin_handlers.go:296-310` (platform-admin-created org)
- Modify: `internal/api/attachment_cleanup.go:54` (`StartBackgroundJobs` backfill)
- Modify: `internal/api/connector_handlers.go` (reserved type, delete/update guards, list `is_demo`)
- Modify: `internal/api/search_handlers.go:49`

- [ ] **Step 1: Write the failing tests**

Create `internal/api/demo_connector_test.go`:

```go
package api

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestDemoConnectorSeededPerOrg(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-seed@example.com", "Demo Org")

	rows := listConnectors(t, srv, token)
	var demo int
	for _, c := range rows {
		if c["type"] == "demo" {
			demo++
			require.Equal(t, "Sample data", c["name"])
			require.Equal(t, true, c["is_demo"])
		}
	}
	require.Equal(t, 1, demo)
}

func TestDemoConnectorReservedAndUndeletable(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-guard@example.com", "Demo Org")

	req := httptest.NewRequest(http.MethodPost, "/api/v1/connectors",
		jsonBody(`{"name":"mine","type":"demo","config":{}}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusBadRequest, rec.Code)

	var demoID string
	for _, c := range listConnectors(t, srv, token) {
		if c["type"] == "demo" {
			demoID, _ = c["id"].(string)
		}
	}
	require.NotEmpty(t, demoID)

	req = httptest.NewRequest(http.MethodDelete, "/api/v1/connectors/"+demoID, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec = httptest.NewRecorder()
	srv.mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusBadRequest, rec.Code)
}

func TestDemoConnectorHiddenFromSearch(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-search@example.com", "Demo Org")

	req := httptest.NewRequest(http.MethodGet, "/api/v1/search?q=Sample&types=connector", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	require.NotContains(t, rec.Body.String(), `"title":"Sample data"`)
}

func listConnectors(t *testing.T, srv *Server, token string) []map[string]interface{} {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/connectors", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	var out []map[string]interface{}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out
}
```

Add `jsonBody` if the package does not already have a helper: search for `func jsonBody` first; if absent, append:

```go
func jsonBody(s string) *bytes.Buffer { return bytes.NewBufferString(s) }
```

- [ ] **Step 2: Run the tests to confirm they fail**

Run: `bash scripts/go-test.sh ./internal/api/ -run 'TestDemoConnector' -count=1 -v`
Expected: FAIL — no demo connector seeded (count 0), reserved type accepted.

- [ ] **Step 3: Implement seeding**

Create `internal/api/demo_connector.go`:

```go
package api

import (
	"context"
	"encoding/json"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/the-heaven-labs/aether/internal/crypto"
	"github.com/the-heaven-labs/aether/internal/executor"
	"github.com/the-heaven-labs/aether/internal/models"
)

// ensureDemoConnector makes sure the org has exactly one built-in sample
// connector and that every member can use it. Safe to call on every request:
// the partial unique index arbitrates, and the ACL insert is idempotent.
func (s *Server) ensureDemoConnector(ctx context.Context, q querier, orgID string) (string, error) {
	cfg, _ := json.Marshal(map[string]string{"dataset": "aether_retail_v1"})
	encrypted, err := crypto.Encrypt(cfg, s.masterKey)
	if err != nil {
		return "", err
	}

	var id string
	err = q.QueryRow(ctx,
		`INSERT INTO connectors (org_id, name, type, config_encrypted, is_demo, max_rows, timeout_seconds)
		 VALUES ($1, 'Sample data', $2, $3, true, 1000, 30)
		 ON CONFLICT (org_id) WHERE is_demo
		 DO UPDATE SET deleted_at = NULL
		 RETURNING id`,
		orgID, string(models.ConnectorDemo), encrypted,
	).Scan(&id)
	if err != nil {
		return "", err
	}

	if _, err := q.Exec(ctx,
		`INSERT INTO acl_entries (org_id, resource_type, resource_id, subject_type, subject_id, actions)
		 SELECT $1, 'connector', $2::uuid, 'group', g.id, ARRAY['view','use']
		   FROM groups g WHERE g.org_id = $1 AND g.name = 'Everyone'
		 ON CONFLICT (resource_type, resource_id, subject_type, subject_id)
		 DO UPDATE SET actions = EXCLUDED.actions`,
		orgID, id,
	); err != nil {
		return "", err
	}
	return id, nil
}

// BackfillDemoConnectors seeds the sample connector for every organization that
// exists before this release. Called once at startup; failures are logged and
// never block the server.
func (s *Server) BackfillDemoConnectors(ctx context.Context) {
	rows, err := s.db.Pool.Query(ctx, `SELECT id FROM orgs`)
	if err != nil {
		slog.Warn("demo connector backfill: list orgs", "error", err)
		return
	}
	var orgIDs []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err == nil {
			orgIDs = append(orgIDs, id)
		}
	}
	rows.Close()
	for _, orgID := range orgIDs {
		if _, err := s.ensureDemoConnector(ctx, s.db.Pool, orgID); err != nil {
			slog.Warn("demo connector backfill failed", "org_id", orgID, "error", err)
		}
	}
}

var _ = pgx.ErrNoRows // keep pgx imported if the ON CONFLICT query changes shape
var _ = executor.ErrUnmanagedConnector
```

Remove the two `var _ =` lines if the imports are actually unused after implementation — keep the file `go vet`-clean.

- [ ] **Step 4: Wire the seeding call sites**

In `internal/api/org_handlers.go`, inside the create-org transaction after the Everyone `group_members` insert (around line 125), before `tx.Commit`:

```go
	if _, err := s.ensureDemoConnector(ctx, tx, orgID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to seed sample data")
		return
	}
```

In `internal/api/admin_handlers.go`, after the Everyone group member insert (around line 308), before the audit log:

```go
	if _, err := s.ensureDemoConnector(r.Context(), s.db.Pool, orgID); err != nil {
		slog.Warn("demo connector seed failed", "org_id", orgID, "error", err)
	}
```

In `internal/api/attachment_cleanup.go`, at the top of `StartBackgroundJobs(ctx)`:

```go
	go s.BackfillDemoConnectors(ctx)
```

- [ ] **Step 5: Govern the type and the flag**

In `internal/api/connector_handlers.go`:

1. In `handleCreateConnector`, immediately after `decodeJSON` succeeds and before the driver lookup:

```go
	if models.ConnectorType(req.Type) == models.ConnectorDemo {
		writeError(w, http.StatusBadRequest, "connector type is reserved")
		return
	}
```

2. In `handleDeleteConnector`, before beginning the transaction:

```go
	var isDemo bool
	if err := s.db.Pool.QueryRow(ctx,
		`SELECT is_demo FROM connectors WHERE id = $1 AND org_id = $2`,
		connUUID.String(), claims.OrgID).Scan(&isDemo); err == nil && isDemo {
		writeError(w, http.StatusBadRequest, "the sample connector cannot be deleted")
		return
	}
```

3. In `handleUpdateConnector` (find the handler), reject updates to a demo row:

```go
	if _, err := s.db.Pool.Exec(ctx,
		`SELECT 1 FROM connectors WHERE id = $1 AND org_id = $2 AND is_demo`, connID, claims.OrgID); err == nil {
		writeError(w, http.StatusBadRequest, "the sample connector cannot be edited")
		return
	}
```

Use the handler's existing path-variable name and org claim; the shape above is a guide, not a literal copy.

4. Populate `IsDemo` on **every** connector read that feeds a response, not just the list: `handleListConnectors`, `handleGetConnector`, the load inside `handleUpdateConnector`, and the agent `list_connectors` query (`internal/agent/tools_platform.go`). Add `is_demo` to each `SELECT` and `&c.IsDemo` to each `Scan` in the same position. A forgotten one silently reports `false` (the Go zero value plus `omitempty`), which would surface the demo row in the Connectors page — the exact outcome the design forbids. Add a response assertion (`is_demo: true` on the demo row) to the list test so an omission cannot regress.

5. In `internal/api/search_handlers.go:49`, add the predicate to the connector title query:

```sql
SELECT id::text, name, updated_at FROM connectors
 WHERE org_id = $1 AND deleted_at IS NULL AND is_demo = false AND name ILIKE $2
```

6. In `internal/api/notebook_handlers.go`, filter the demo out of the generic trash list and refuse to restore it:

- Add `AND is_demo = false` to the connectors trash query (`handleListTrash`, around line 620).
- In `handleRestoreFromTrash`, when `req.Type == "connector"`, reject a demo row with `400 "the sample connector cannot be restored"` (the same is_demo lookup as the delete guard). With the V140 index covering trashed rows, a second demo cannot exist, so this is defense in depth rather than a collision fix.

7. In `internal/api/demo_connector_test.go`, add `TestDemoConnectorTrashAndResurrect`: soft-delete the demo row directly in SQL, call the starter-notebook endpoint (which re-runs seeding), and assert the demo row is back with the **same id** and `deleted_at IS NULL`; then assert `GET /trash` never lists it.

- [ ] **Step 6: Run the tests**

Run: `bash scripts/go-test.sh ./internal/api/ -run 'TestDemoConnector' -count=1 -v`
Expected: PASS (4 tests).

Run the broader list/search tests to catch regressions:
`bash scripts/go-test.sh ./internal/api/ -run 'TestListConnectors|TestSearch' -count=1`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add internal/api/demo_connector.go internal/api/demo_connector_test.go internal/api/org_handlers.go internal/api/admin_handlers.go internal/api/attachment_cleanup.go internal/api/connector_handlers.go internal/api/search_handlers.go
git commit -m "feat: seed and govern the built-in sample connector"
```

---

### Task 5: Starter notebook endpoint

**Files:**
- Create: `internal/api/onboarding_starter.go`
- Create: `internal/api/onboarding_starter_test.go`
- Modify: `internal/api/router.go`

- [ ] **Step 1: Write the failing tests**

Create `internal/api/onboarding_starter_test.go`:

```go
package api

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestStarterNotebookCreatesOnce(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "starter@example.com", "Starter Org")

	first := postStarter(t, srv, token)
	require.NotEmpty(t, first.NotebookID)
	require.True(t, first.Created)

	second := postStarter(t, srv, token)
	require.Equal(t, first.NotebookID, second.NotebookID)
	require.False(t, second.Created)

	// The notebook is real: it lives in the home folder, points at the sample
	// connector, and carries three cells.
	var folderIsHome bool
	require.NoError(t, srv.db.Pool.QueryRow(t.Context(),
		`SELECT f.is_home FROM notebooks n JOIN folders f ON f.id = n.folder_id WHERE n.id = $1`,
		first.NotebookID).Scan(&folderIsHome))
	require.True(t, folderIsHome)

	var connectorType string
	require.NoError(t, srv.db.Pool.QueryRow(t.Context(),
		`SELECT c.type FROM notebooks n JOIN connectors c ON c.id = n.connector_id WHERE n.id = $1`,
		first.NotebookID).Scan(&connectorType))
	require.Equal(t, "demo", connectorType)

	var cells int
	require.NoError(t, srv.db.Pool.QueryRow(t.Context(),
		`SELECT COUNT(*) FROM cells WHERE notebook_id = $1`, first.NotebookID).Scan(&cells))
	require.Equal(t, 3, cells)
}

func TestStarterNotebookRecreatesAfterTrash(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "starter-trash@example.com", "Starter Org")

	first := postStarter(t, srv, token)
	_, err := srv.db.Pool.Exec(t.Context(),
		`UPDATE notebooks SET deleted_at = NOW() WHERE id = $1`, first.NotebookID)
	require.NoError(t, err)

	second := postStarter(t, srv, token)
	require.True(t, second.Created)
	require.NotEqual(t, first.NotebookID, second.NotebookID)
}

type starterResponse struct {
	NotebookID string `json:"notebook_id"`
	Created    bool   `json:"created"`
}

func postStarter(t *testing.T, srv *Server, token string) starterResponse {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/onboarding/starter-notebook", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var out starterResponse
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out
}
```

- [ ] **Step 2: Run the tests to confirm they fail**

Run: `bash scripts/go-test.sh ./internal/api/ -run 'TestStarterNotebook' -count=1 -v`
Expected: FAIL — 404.

- [ ] **Step 3: Implement the handler**

Create `internal/api/onboarding_starter.go`:

```go
package api

import (
	"encoding/json"
	"net/http"

	"github.com/the-heaven-labs/aether/internal/folders"
)

const starterMarkdownIntro = `## Your first notebook

Cells are the unit of work. This one is text; the next one asks a question.
The data is a built-in sample dataset — nothing to connect.`

const starterSQL = `SELECT region, channel, ROUND(SUM(revenue), 2) AS revenue, SUM(units) AS units
FROM sales
GROUP BY region, channel
ORDER BY revenue DESC`

const starterMarkdownOutro = `Switch the output to a chart, then keep it. Dashboards read from cells like this one.`

// @Summary Ensure the starter notebook exists
// @Description Idempotently creates the caller's first-run notebook (sample data, three cells) and returns its id.
// @Tags onboarding
// @Produce json
// @Success 200 {object} object
// @Security BearerAuth
// @Router /onboarding/starter-notebook [post]
func (s *Server) handleCreateStarterNotebook(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	ctx := r.Context()

	// Seed outside the user-row transaction: a failed statement would abort the
	// transaction and make the later commit fail, turning the optional sample
	// dataset into a hard blocker for creating the starter notebook.
	demoID, err := s.ensureDemoConnector(ctx, s.db.Pool, claims.OrgID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to prepare sample data")
		return
	}

	tx, err := s.db.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create starter notebook")
		return
	}
	defer tx.Rollback(ctx)

	var raw []byte
	if err := tx.QueryRow(ctx,
		`SELECT onboarding FROM users WHERE id = $1 FOR UPDATE`, claims.UserID).Scan(&raw); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create starter notebook")
		return
	}
	doc, err := decodeOnboarding(raw)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load onboarding")
		return
	}

	if doc.StarterNotebookID != "" {
		var trashed bool
		err := tx.QueryRow(ctx,
			`SELECT deleted_at IS NOT NULL FROM notebooks WHERE id = $1 AND org_id = $2`,
			doc.StarterNotebookID, claims.OrgID).Scan(&trashed)
		if err == nil && !trashed {
			writeJSON(w, http.StatusOK, map[string]any{"notebook_id": doc.StarterNotebookID, "created": false})
			return
		}
	}

	homeID, err := folders.EnsureHome(ctx, tx, claims.OrgID, claims.UserID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to resolve home folder")
		return
	}

	var notebookID string
	if err := tx.QueryRow(ctx,
		`INSERT INTO notebooks (org_id, title, description, created_by, folder_id, connector_id)
		 VALUES ($1, $2, '', $3, $4, $5) RETURNING id`,
		claims.OrgID, starterNotebookName, claims.UserID, homeID, demoID,
	).Scan(&notebookID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create starter notebook")
		return
	}

	if _, err := tx.Exec(ctx,
		`INSERT INTO acl_entries (org_id, resource_type, resource_id, subject_type, subject_id, actions)
		 VALUES ($1, 'notebook', $2::uuid, 'user', $3, ARRAY['view','run','edit','share','delete','create'])`,
		claims.OrgID, notebookID, claims.UserID,
	); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to grant notebook access")
		return
	}

	cells := []struct {
		position int
		kind     string
		language any
		source   string
	}{
		{0, "text", nil, starterMarkdownIntro},
		{1, "code", "sql", starterSQL},
		{2, "text", nil, starterMarkdownOutro},
	}
	for _, c := range cells {
		if _, err := tx.Exec(ctx,
			`INSERT INTO cells (notebook_id, position, type, language, source)
			 VALUES ($1, $2, $3, $4, $5)`,
			notebookID, c.position, c.kind, c.language, c.source,
		); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to create starter cells")
			return
		}
	}

	doc.StarterNotebookID = notebookID
	encoded, _ := json.Marshal(doc)
	if _, err := tx.Exec(ctx, `UPDATE users SET onboarding = $1 WHERE id = $2`, encoded, claims.UserID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to record starter notebook")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create starter notebook")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"notebook_id": notebookID, "created": true})
}
```

- [ ] **Step 4: Register the route**

In `internal/api/router.go`, beside the onboarding routes:

```go
	s.mux.Handle("POST /api/v1/onboarding/starter-notebook", authMW(http.HandlerFunc(s.handleCreateStarterNotebook)))
```

- [ ] **Step 5: Run the tests**

Run: `bash scripts/go-test.sh ./internal/api/ -run 'TestStarterNotebook' -count=1 -v`
Expected: PASS (2 tests).

- [ ] **Step 6: Commit**

```bash
git add internal/api/onboarding_starter.go internal/api/onboarding_starter_test.go internal/api/router.go
git commit -m "feat: create the starter notebook for first-run onboarding"
```

---

## Phase 2 — Frontend foundation

### Task 6: Types, anchors, event bus, demo visibility

**Files:**
- Create: `web/src/onboarding/types.ts`
- Create: `web/src/onboarding/anchors.ts`
- Create: `web/src/onboarding/events.ts`
- Create: `web/src/onboarding/events.test.ts`
- Modify: `web/src/utils/connectors.ts`
- Modify: `web/src/utils/connectors.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `web/src/utils/connectors.test.ts`:

```ts
import { demoConnectorOptions } from './connectors'

describe('demo connector visibility', () => {
  const real = { id: 'r1', name: 'Warehouse', type: 'clickhouse' }
  const demo = { id: 'd1', name: 'Sample data', type: 'demo', is_demo: true }

  it('hides the demo connector when real connectors exist', () => {
    expect(demoConnectorOptions([real, demo]).map(c => c.id)).toEqual(['r1'])
  })

  it('falls back to the demo connector when nothing else exists', () => {
    expect(demoConnectorOptions([demo]).map(c => c.id)).toEqual(['d1'])
  })

  it('always keeps a demo connector that is the current value', () => {
    expect(demoConnectorOptions([real, demo], 'd1').map(c => c.id)).toEqual(['r1', 'd1'])
  })

  it('matches the reserved type when the flag is absent', () => {
    expect(demoConnectorOptions([real, { id: 'd2', name: 'Sample', type: 'demo' }]).map(c => c.id)).toEqual(['r1'])
  })
})
```

Create `web/src/onboarding/events.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { emitTourEvent, subscribeTourEvents } from './events'

describe('tour events', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('notifies subscribers until they unsubscribe', () => {
    const seen: string[] = []
    const off = subscribeTourEvents(e => seen.push(e))
    emitTourEvent('cell.run')
    emitTourEvent('cell.added')
    off()
    emitTourEvent('cell.view.changed')
    expect(seen).toEqual(['cell.run', 'cell.added'])
  })
})
```

- [ ] **Step 2: Run the tests to confirm they fail**

Run: `cd web && npm run test:run -- src/onboarding/events.test.ts src/utils/connectors.test.ts`
Expected: FAIL — `demoConnectorOptions` and `events` do not exist.

- [ ] **Step 3: Implement**

Create `web/src/onboarding/types.ts`:

```ts
export type TourId = 'notebook' | 'files' | 'connectors' | 'dashboards' | 'sharing' | 'agents'

export type TourStatus = 'seen' | 'completed' | 'skipped'

export type TourEventName =
  | 'cell.run'
  | 'cell.added'
  | 'cell.view.changed'
  | 'session.created'
  | 'slash.opened'

export interface TourStep {
  id: string
  /** TOUR_ANCHOR value. Omit for a centered card. */
  anchor?: string
  title: string
  body: string
  placement?: 'auto' | 'top' | 'bottom' | 'left' | 'right'
  advanceOn?: TourEventName
  primaryLabel?: string
  padding?: number
}

export interface TourDefinition {
  id: TourId
  label: string
  /** Auto-start needs this predicate in addition to "unseen". */
  requiresAgents?: boolean
  steps: TourStep[]
}

export interface TourProgress {
  status: TourStatus
  step?: number
  completed_at?: string
}

export interface OnboardingDoc {
  version: number
  legacy?: boolean
  tours: Partial<Record<TourId, TourProgress>>
  starter_notebook_id?: string
  checklist_dismissed?: boolean
}
```

Create `web/src/onboarding/anchors.ts`:

```ts
/**
 * The single source for data-tour values. Components import these constants
 * and tour definitions reference the same ones, so renaming an anchor breaks
 * compilation instead of silently disabling a step.
 */
export const TOUR_ANCHOR = {
  notebook: {
    firstCell: 'notebook.cell',
    run: 'cell.run',
    output: 'cell.output',
    addCell: 'notebook.addCell',
    connector: 'notebook.connector',
    viewToggle: 'cell.viewToggle',
    share: 'notebook.share',
  },
  files: {
    sidebar: 'sidebar.files',
    toolbar: 'files.toolbar',
    search: 'topbar.search',
    row: 'files.row',
  },
  connectors: {
    list: 'connectors.list',
    create: 'connectors.new',
    actions: 'connectors.rowActions',
    sample: 'connectors.sample',
  },
  dashboards: {
    list: 'dashboards.list',
    create: 'dashboards.new',
    widgets: 'dashboard.widgets',
    variables: 'dashboard.variables',
    publish: 'dashboard.publish',
  },
  sharing: {
    panel: 'share.open',
    subjects: 'share.subjects',
    actions: 'share.actions',
    pending: 'share.pending',
  },
  agents: {
    selector: 'agent.selector',
    composer: 'agent.composer',
    controls: 'agent.controls',
    sessionActions: 'agent.sessionActions',
  },
} as const
```

Create `web/src/onboarding/events.ts`:

```ts
import { useEffect, useRef } from 'react'
import type { TourEventName } from './types'

type Listener = (event: TourEventName) => void

const listeners = new Set<Listener>()

/**
 * Emits one of the small set of app events a tour can advance on. Producers
 * call this unconditionally; with no tour active it is a no-op.
 */
export function emitTourEvent(event: TourEventName) {
  for (const listener of listeners) listener(event)
}

export function subscribeTourEvents(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Subscribes a component callback without re-subscribing on every render. */
export function useTourEvent(handler: (event: TourEventName) => void) {
  const ref = useRef(handler)
  ref.current = handler
  useEffect(() => subscribeTourEvents(e => ref.current(e)), [])
}
```

Append to `web/src/utils/connectors.ts`:

```ts
/** Connector fields the demo-visibility rule reads. */
export interface DemoAwareConnector {
  id: string
  type: string
  is_demo?: boolean
}

/**
 * Hides the built-in sample connector from execution pickers unless it is the
 * resource's current value or the org has no real connector to offer. The
 * tour layer bypasses pickers entirely (the starter notebook stores the id),
 * so this rule never makes the sample dataset unreachable.
 */
export function demoConnectorOptions<T extends DemoAwareConnector>(
  connectors: T[],
  currentValue?: string | null,
): T[] {
  const isDemo = (c: DemoAwareConnector) => c.is_demo === true || c.type === 'demo'
  const real = connectors.filter(c => !isDemo(c))
  if (real.length > 0) {
    const current = connectors.find(c => c.id === currentValue && isDemo(c))
    return current ? [...real, current] : real
  }
  return connectors
}
```

- [ ] **Step 4: Run the tests**

Run: `cd web && npm run test:run -- src/onboarding/events.test.ts src/utils/connectors.test.ts`
Expected: PASS.

- [ ] **Step 5: Type check and commit**

```bash
cd web && npx tsc --noEmit
cd .. && git add web/src/onboarding/types.ts web/src/onboarding/anchors.ts web/src/onboarding/events.ts web/src/onboarding/events.test.ts web/src/utils/connectors.ts web/src/utils/connectors.test.ts
git commit -m "feat: add tour types, anchors, events, and demo visibility rule"
```

---

### Task 7: Placement algorithm

**Files:**
- Create: `web/src/onboarding/computePlacement.ts`
- Create: `web/src/onboarding/computePlacement.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from 'vitest'
import { computePlacement } from './computePlacement'

const viewport = { width: 1200, height: 800 }
const popover = { width: 340, height: 180 }
const anchor = { top: 300, left: 400, width: 300, height: 120 }

describe('computePlacement', () => {
  it('prefers the requested side when it fits', () => {
    expect(computePlacement({ anchor, popover, viewport, preferred: 'right' })).toEqual({
      side: 'right',
      top: 300 + 60 - 90,
      left: 400 + 300 + 12,
    })
  })

  it('flips to the opposite side when the preferred one overflows', () => {
    const low = { top: 700, left: 400, width: 300, height: 80 }
    expect(computePlacement({ anchor: low, popover, viewport, preferred: 'bottom' }).side).toBe('bottom')
    const tall = { top: 200, left: 400, width: 300, height: 520 }
    expect(computePlacement({ anchor: tall, popover, viewport, preferred: 'bottom' }).side).toBe('top')
  })

  it('clamps to the viewport margin', () => {
    const p = computePlacement({ anchor: { top: 10, left: 0, width: 20, height: 20 }, popover, viewport })
    expect(p.left).toBe(12)
    expect(p.top).toBeGreaterThanOrEqual(12)
  })

  it('never returns negative coordinates when the viewport is tiny', () => {
    const p = computePlacement({
      anchor: { top: 0, left: 0, width: 10, height: 10 },
      popover,
      viewport: { width: 200, height: 200 },
    })
    expect(p.left).toBe(12)
    expect(p.top).toBe(12)
  })
})
```

- [ ] **Step 2: Run to confirm failure**

Run: `cd web && npm run test:run -- src/onboarding/computePlacement.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

```ts
export type Side = 'top' | 'bottom' | 'left' | 'right'

export interface Rect { top: number; left: number; width: number; height: number }
export interface Size { width: number; height: number }
export interface PlacementInput {
  anchor: Rect
  popover: Size
  viewport: Size
  preferred?: 'auto' | Side
  gap?: number
  margin?: number
}
export interface Placement { side: Side; top: number; left: number }

const ORDER: Side[] = ['bottom', 'right', 'top', 'left']
const opposite = (s: Side): Side =>
  s === 'top' ? 'bottom' : s === 'bottom' ? 'top' : s === 'left' ? 'right' : 'left'

function fits(side: Side, a: Rect, p: Size, v: Size, gap: number, margin: number): boolean {
  switch (side) {
    case 'bottom': return a.top + a.height + gap + p.height <= v.height - margin
    case 'top': return a.top - gap - p.height >= margin
    case 'right': return a.left + a.width + gap + p.width <= v.width - margin
    case 'left': return a.left - gap - p.width >= margin
  }
}

/**
 * Chooses a side and a clamped position for the tour popover. Pure: no DOM,
 * no timers, so every branch is unit-testable.
 */
export function computePlacement(input: PlacementInput): Placement {
  const gap = input.gap ?? 12
  const margin = input.margin ?? 12
  const { anchor: a, popover: p, viewport: v } = input
  const preferred = input.preferred && input.preferred !== 'auto' ? input.preferred : undefined

  let side: Side | undefined
  if (preferred && fits(preferred, a, p, v, gap, margin)) side = preferred
  else if (preferred && fits(opposite(preferred), a, p, v, gap, margin)) side = opposite(preferred)
  else side = ORDER.find(s => fits(s, a, p, v, gap, margin))
  side ??= 'bottom'

  let left: number
  let top: number
  switch (side) {
    case 'bottom':
      top = a.top + a.height + gap
      left = a.left + a.width / 2 - p.width / 2
      break
    case 'top':
      top = a.top - gap - p.height
      left = a.left + a.width / 2 - p.width / 2
      break
    case 'right':
      left = a.left + a.width + gap
      top = a.top + a.height / 2 - p.height / 2
      break
    case 'left':
      left = a.left - gap - p.width
      top = a.top + a.height / 2 - p.height / 2
      break
  }

  const maxLeft = Math.max(margin, v.width - p.width - margin)
  const maxTop = Math.max(margin, v.height - p.height - margin)
  return {
    side,
    left: Math.min(Math.max(left, margin), maxLeft),
    top: Math.min(Math.max(top, margin), maxTop),
  }
}
```

- [ ] **Step 4: Run the tests**

Run: `cd web && npm run test:run -- src/onboarding/computePlacement.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add web/src/onboarding/computePlacement.ts web/src/onboarding/computePlacement.test.ts
git commit -m "feat: add tour popover placement"
```

---

### Task 8: Progress API and tour provider

**Files:**
- Create: `web/src/onboarding/progressApi.ts`
- Create: `web/src/onboarding/TourProvider.tsx`
- Create: `web/src/onboarding/TourProvider.test.tsx`
- Create: `web/src/onboarding/tours/index.ts`

- [ ] **Step 1: Write the failing test**

```tsx
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { TourProvider, useTours } from './TourProvider'

vi.mock('./progressApi', () => ({
  getOnboarding: vi.fn(async () => ({ version: 1, tours: {} })),
  patchOnboarding: vi.fn(async (patch: Record<string, unknown>) => ({ version: 1, tours: {}, ...patch })),
}))

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={qc}><TourProvider>{children}</TourProvider></QueryClientProvider>
}

describe('TourProvider', () => {
  beforeEach(() => localStorage.clear())

  it('starts unseen tours and advances through steps', async () => {
    const { result } = renderHook(() => useTours(), { wrapper })
    await waitFor(() => expect(result.current.ready).toBe(true))

    act(() => result.current.start('files'))
    expect(result.current.active?.id).toBe('files')
    expect(result.current.active?.index).toBe(0)

    act(() => result.current.next())
    expect(result.current.active?.index).toBe(1)
  })

  it('skips durably and does not auto-start a skipped tour', async () => {
    const { result } = renderHook(() => useTours(), { wrapper })
    await waitFor(() => expect(result.current.ready).toBe(true))
    act(() => result.current.start('files'))
    act(() => result.current.skip())
    expect(result.current.active).toBeNull()
    expect(result.current.status('files')).toBe('skipped')
  })

  it('suppresses auto-start when the kill switch is set', async () => {
    localStorage.setItem('aether:onboarding:disabled', '1')
    const { result } = renderHook(() => useTours(), { wrapper })
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.canAutoStart('files')).toBe(false)
  })
})
```

- [ ] **Step 2: Run to confirm failure**

Run: `cd web && npm run test:run -- src/onboarding/TourProvider.test.tsx`
Expected: FAIL — modules missing.

- [ ] **Step 3: Implement the API wrapper**

Create `web/src/onboarding/progressApi.ts`:

```ts
import { api } from '../api/client'
import type { OnboardingDoc, TourId, TourStatus } from './types'

export function getOnboarding(): Promise<OnboardingDoc> {
  return api.get<OnboardingDoc>('/api/v1/onboarding')
}

export interface OnboardingPatch {
  tour?: TourId
  status?: TourStatus
  step?: number
  checklist_dismissed?: boolean
}

export function patchOnboarding(patch: OnboardingPatch): Promise<OnboardingDoc> {
  return api.patch<OnboardingDoc>('/api/v1/onboarding', patch)
}

export function createStarterNotebook(): Promise<{ notebook_id: string; created: boolean }> {
  return api.post<{ notebook_id: string; created: boolean }>('/api/v1/onboarding/starter-notebook', {})
}
```

If `api.patch` does not exist on the client, use `api.request<OnboardingDoc>('PATCH', ...)` following the existing client shape in `web/src/api/client.ts`; do not add a second HTTP client.

- [ ] **Step 4: Implement the provider**

Create `web/src/onboarding/TourProvider.tsx`:

```tsx
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getOnboarding, patchOnboarding, type OnboardingPatch } from './progressApi'
import { TOURS } from './tours'
import type { OnboardingDoc, TourId } from './types'

const KILL_SWITCH = 'aether:onboarding:disabled'

export interface ActiveTour { id: TourId; index: number }

interface ToursContextValue {
  ready: boolean
  unavailable: boolean
  doc: OnboardingDoc | undefined
  active: ActiveTour | null
  status: (id: TourId) => 'unseen' | 'seen' | 'completed' | 'skipped'
  canAutoStart: (id: TourId) => boolean
  start: (id: TourId, opts?: { force?: boolean; at?: number }) => void
  next: () => void
  back: () => void
  skip: () => void
  complete: () => void
  dismissChecklist: () => void
}

const ToursContext = createContext<ToursContextValue | null>(null)

export function useTours(): ToursContextValue {
  const ctx = useContext(ToursContext)
  if (!ctx) throw new Error('useTours must be used inside TourProvider')
  return ctx
}

export function TourProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient()
  const [active, setActive] = useState<ActiveTour | null>(null)
  const attempted = useRef<Set<TourId>>(new Set())
  const query = useQuery({ queryKey: ['onboarding'], queryFn: getOnboarding, staleTime: Infinity, retry: 1 })
  const mutation = useMutation({
    mutationFn: (patch: OnboardingPatch) => patchOnboarding(patch),
    onSuccess: (doc) => qc.setQueryData(['onboarding'], doc),
  })

  const doc = query.data
  const ready = query.isSuccess
  const unavailable = query.isError
  const legacy = doc?.legacy === true
  const disabled = typeof localStorage !== 'undefined' && localStorage.getItem(KILL_SWITCH) === '1'

  const status = useCallback((id: TourId) => doc?.tours?.[id]?.status ?? ('unseen' as const), [doc])
  const canAutoStart = useCallback((id: TourId) => {
    if (!ready || unavailable || legacy || disabled) return false
    if (active) return false
    if (status(id) !== 'unseen') return false
    const tour = TOURS.find(t => t.id === id)
    if (!tour) return false
    if (attempted.current.has(id)) return false
    return true
  }, [ready, unavailable, legacy, disabled, active, status])

  const record = useCallback((patch: OnboardingPatch) => {
    qc.setQueryData<OnboardingDoc>(['onboarding'], (prev) => {
      if (!prev) return prev
      const next: OnboardingDoc = { ...prev, tours: { ...prev.tours } }
      if (patch.tour) {
        const current = next.tours[patch.tour] ?? { status: 'seen' as const }
        next.tours[patch.tour] = {
          ...current,
          ...(patch.status ? { status: patch.status } : {}),
          ...(patch.step !== undefined ? { step: patch.step } : {}),
          ...(patch.status === 'completed' ? { completed_at: new Date().toISOString() } : {}),
        }
      }
      if (patch.checklist_dismissed !== undefined) next.checklist_dismissed = patch.checklist_dismissed
      return next
    })
    mutation.mutate(patch)
  }, [mutation, qc])

  const start = useCallback((id: TourId, opts?: { force?: boolean; at?: number }) => {
    const tour = TOURS.find(t => t.id === id)
    if (!tour) return
    attempted.current.add(id)
    const stored = doc?.tours?.[id]?.step ?? 0
    const index = opts?.at ?? (stored > 0 && stored < tour.steps.length ? stored : 0)
    setActive({ id, index })
    if (status(id) === 'unseen') record({ tour: id, status: 'seen', step: index })
  }, [doc, record, status])

  const persistStep = useCallback((next: ActiveTour | null) => {
    if (!next) return
    record({ tour: next.id, step: next.index })
  }, [record])

  const next = useCallback(() => {
    setActive(prev => {
      if (!prev) return prev
      const tour = TOURS.find(t => t.id === prev.id)
      if (!tour) return null
      if (prev.index >= tour.steps.length - 1) {
        record({ tour: prev.id, status: 'completed', step: tour.steps.length })
        return null
      }
      const updated = { ...prev, index: prev.index + 1 }
      persistStep(updated)
      return updated
    })
  }, [persistStep, record])

  const back = useCallback(() => {
    setActive(prev => {
      if (!prev || prev.index === 0) return prev
      const updated = { ...prev, index: prev.index - 1 }
      persistStep(updated)
      return updated
    })
  }, [persistStep])

  const skip = useCallback(() => {
    setActive(prev => {
      if (prev) record({ tour: prev.id, status: 'skipped', step: prev.index })
      return null
    })
  }, [record])

  const complete = useCallback(() => {
    setActive(prev => {
      if (prev) record({ tour: prev.id, status: 'completed', step: prev.index + 1 })
      return null
    })
  }, [record])

  const dismissChecklist = useCallback(() => record({ checklist_dismissed: true }), [record])

  const value = useMemo<ToursContextValue>(() => ({
    ready, unavailable, doc, active, status, canAutoStart,
    start, next, back, skip, complete, dismissChecklist,
  }), [ready, unavailable, doc, active, status, canAutoStart, start, next, back, skip, complete, dismissChecklist])

  return <ToursContext.Provider value={value}>{children}</ToursContext.Provider>
}
```

Create `web/src/onboarding/tours/index.ts` with a temporary registry so the provider compiles (filled in later tasks):

```ts
import type { TourDefinition } from '../types'

export const TOURS: TourDefinition[] = []
```

The provider test passes with an empty registry only for the kill-switch case; the other two tests need at least a `files` tour. Add a minimal definition now and replace it in Task 14:

```ts
import type { TourDefinition } from '../types'

export const TOURS: TourDefinition[] = [
  {
    id: 'files',
    label: 'Files & folders',
    steps: [
      { id: 'files-1', title: 'Everything starts here', body: 'Files holds notebooks, dashboards, and folders.' },
      { id: 'files-2', title: 'Create from here', body: 'New notebook, new dashboard, new folder.' },
    ],
  },
]
```

- [ ] **Step 5: Run the tests**

Run: `cd web && npm run test:run -- src/onboarding/TourProvider.test.tsx`
Expected: PASS (3 tests).

- [ ] **Step 6: Commit**

```bash
git add web/src/onboarding/progressApi.ts web/src/onboarding/TourProvider.tsx web/src/onboarding/TourProvider.test.tsx web/src/onboarding/tours/index.ts
git commit -m "feat: add onboarding progress client and tour state machine"
```

---

### Task 9: Tour overlay

**Files:**
- Create: `web/src/onboarding/TourOverlay.tsx`
- Create: `web/src/onboarding/TourOverlay.test.tsx`
- Create: `web/src/onboarding/useTourAutoStart.ts`

- [ ] **Step 1: Write the failing test**

```tsx
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TourOverlay } from './TourOverlay'
import type { TourDefinition } from './types'

const tour: TourDefinition = {
  id: 'files',
  label: 'Files',
  steps: [
    { id: 'a', title: 'Everything starts here', body: 'Files holds notebooks.', anchor: 'sidebar.files' },
    { id: 'b', title: 'Create from here', body: 'New notebook, new dashboard.' },
  ],
}

const baseProps = {
  tour,
  index: 0,
  onNext: vi.fn(),
  onBack: vi.fn(),
  onSkip: vi.fn(),
}

describe('TourOverlay', () => {
  it('renders the step title, body, and progress label', () => {
    render(<TourOverlay {...baseProps} />)
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText('Everything starts here')).toBeTruthy()
    expect(screen.getByText('01 / 02 · FILES')).toBeTruthy()
  })

  it('offers skip on every step and calls it', async () => {
    const onSkip = vi.fn()
    render(<TourOverlay {...baseProps} onSkip={onSkip} />)
    await userEvent.click(screen.getByRole('button', { name: /skip tour/i }))
    expect(onSkip).toHaveBeenCalledOnce()
  })

  it('hides Back on the first step', () => {
    render(<TourOverlay {...baseProps} />)
    expect(screen.queryByRole('button', { name: /^back$/i })).toBeNull()
  })

  it('falls back to a centered card when the anchor is missing', () => {
    const { container } = render(<TourOverlay {...baseProps} />)
    expect(container.querySelector('[data-tour-cutout]')).toBeNull()
  })
})
```

- [ ] **Step 2: Run to confirm failure**

Run: `cd web && npm run test:run -- src/onboarding/TourOverlay.test.tsx`
Expected: FAIL — module missing.

- [ ] **Step 3: Implement the overlay**

Create `web/src/onboarding/TourOverlay.tsx`:

```tsx
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { computePlacement, type Rect } from './computePlacement'
import type { TourDefinition } from './types'

interface Props {
  tour: TourDefinition
  index: number
  onNext: () => void
  onBack: () => void
  onSkip: () => void
}

const POPOVER_WIDTH = 340
const ESTIMATED_HEIGHT = 190

export function TourOverlay({ tour, index, onNext, onBack, onSkip }: Props) {
  const step = tour.steps[index]
  const [rect, setRect] = useState<Rect | null>(null)
  const [size, setSize] = useState({ width: POPOVER_WIDTH, height: ESTIMATED_HEIGHT })
  const popoverRef = useRef<HTMLDivElement>(null)
  const restoreRef = useRef<Element | null>(null)

  // Scroll the anchor into view once per step, then measure after paint.
  useLayoutEffect(() => {
    if (!step?.anchor) { setRect(null); return }
    const el = document.querySelector<HTMLElement>(`[data-tour="${step.anchor}"]`)
    if (!el) { setRect(null); return }
    el.scrollIntoView({ block: 'center', inline: 'nearest' })
    let raf = requestAnimationFrame(() => {
      const r = el.getBoundingClientRect()
      setRect(r.width > 0 && r.height > 0 ? { top: r.top, left: r.left, width: r.width, height: r.height } : null)
    })
    return () => cancelAnimationFrame(raf)
  }, [step?.anchor])

  // Re-measure without scrolling on viewport changes, at most once per frame.
  useEffect(() => {
    if (!step?.anchor) return
    const measure = () => {
      const el = document.querySelector<HTMLElement>(`[data-tour="${step.anchor}"]`)
      if (!el) { setRect(null); return }
      const r = el.getBoundingClientRect()
      setRect(r.width > 0 && r.height > 0 ? { top: r.top, left: r.left, width: r.width, height: r.height } : null)
    }
    let frame = 0
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(() => { frame = 0; measure() })
    }
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, true)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, true)
    }
  }, [step?.anchor])

  // Measure the popover so placement uses its real height.
  useLayoutEffect(() => {
    const el = popoverRef.current
    if (!el) return
    setSize({ width: POPOVER_WIDTH, height: el.offsetHeight })
  }, [index, step?.title])

  // Focus management: move into the popover, restore on close.
  useEffect(() => {
    restoreRef.current = document.activeElement
    popoverRef.current?.focus()
    return () => {
      if (restoreRef.current instanceof HTMLElement) restoreRef.current.focus()
    }
  }, [tour.id])

  const primary = useCallback(() => onNext(), [onNext])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onSkip() }
      else if (e.key === 'ArrowRight') { e.preventDefault(); onNext() }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); onBack() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onNext, onBack, onSkip])

  if (!step) return null

  const padding = step.padding ?? 6
  const cut = rect
    ? {
        top: rect.top - padding,
        left: rect.left - padding,
        width: rect.width + padding * 2,
        height: rect.height + padding * 2,
      }
    : null
  // Centered card: no anchor, so do not run placement (a synthetic anchor at
  // the viewport center would land the card below center).
  const placement = cut
    ? computePlacement({
        anchor: cut,
        popover: size,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        preferred: step.placement ?? 'auto',
      })
    : {
        side: 'bottom' as const,
        top: Math.max(12, (window.innerHeight - size.height) / 2),
        left: Math.max(12, (window.innerWidth - size.width) / 2),
      }
  const isLast = index === tour.steps.length - 1

  return createPortal(
    <div className="tour-root" style={{ position: 'fixed', inset: 0, zIndex: 3000 }}>
      {cut ? (
        <>
          <div className="tour-scrim" style={{ position: 'fixed', top: 0, left: 0, right: 0, height: Math.max(0, cut.top) }} />
          <div className="tour-scrim" style={{ position: 'fixed', top: cut.top + cut.height, left: 0, right: 0, bottom: 0 }} />
          <div className="tour-scrim" style={{ position: 'fixed', top: cut.top, left: 0, width: Math.max(0, cut.left), height: cut.height }} />
          <div className="tour-scrim" style={{ position: 'fixed', top: cut.top, left: cut.left + cut.width, right: 0, height: cut.height }} />
          <div
            data-tour-cutout
            aria-hidden="true"
            style={{
              position: 'fixed', top: cut.top, left: cut.left, width: cut.width, height: cut.height,
              border: '1px solid var(--accent)', borderRadius: 4, pointerEvents: 'none',
              transition: 'all 0.15s ease',
            }}
          />
          <Reticle top={cut.top} left={cut.left} width={cut.width} height={cut.height} />
        </>
      ) : (
        <div className="tour-scrim" style={{ position: 'fixed', inset: 0 }} />
      )}

      <div
        ref={popoverRef}
        role="dialog"
        aria-labelledby={`tour-title-${step.id}`}
        aria-describedby={`tour-body-${step.id}`}
        tabIndex={-1}
        style={{
          position: 'fixed', top: placement.top, left: placement.left, width: POPOVER_WIDTH,
          background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 4,
          boxShadow: 'var(--shadow-lg)', padding: 16, outline: 'none',
          transition: 'opacity 0.15s ease, transform 0.15s ease',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span style={{
            fontFamily: 'var(--font-mono)', fontSize: 10, fontWeight: 700, letterSpacing: '0.08em',
            textTransform: 'uppercase', color: 'var(--text-muted)',
          }}>
            {String(index + 1).padStart(2, '0')} / {String(tour.steps.length).padStart(2, '0')} · {tour.label}
          </span>
          <button
            type="button"
            onClick={onSkip}
            aria-label="Close tour"
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: 16, lineHeight: 1, padding: 2 }}
          >×</button>
        </div>

        <h2 id={`tour-title-${step.id}`} style={{ fontSize: 17, fontWeight: 600, letterSpacing: '-0.2px', margin: '10px 0 6px', color: 'var(--text-primary)' }}>
          {step.title}
        </h2>
        <p id={`tour-body-${step.id}`} style={{ fontSize: 13, lineHeight: 1.55, margin: 0, color: 'var(--text-secondary)' }}>
          {step.body}
        </p>

        <div style={{ height: 2, background: 'var(--border-light)', margin: '14px 0 12px', borderRadius: 1 }}>
          <div style={{
            height: 2, width: `${((index + 1) / tour.steps.length) * 100}%`,
            background: 'var(--accent)', borderRadius: 1, transition: 'width 0.2s ease',
          }} />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button type="button" onClick={onSkip} style={textBtn}>Skip tour</button>
          <span style={{ flex: 1 }} />
          {index > 0 && <button type="button" onClick={onBack} style={secondaryBtn}>Back</button>}
          <button type="button" onClick={primary} style={primaryBtn}>
            {step.primaryLabel ?? (isLast ? 'Done' : 'Next')}
          </button>
        </div>
      </div>

      <div aria-live="polite" className="sr-only">
        Step {index + 1} of {tour.steps.length}: {step.title}
      </div>
    </div>,
    document.body,
  )
}

/** Four L-shaped corner brackets — the instrument reticle. */
function Reticle({ top, left, width, height }: { top: number; left: number; width: number; height: number }) {
  const size = 10
  const offset = 2
  const corners = [
    { top: top - offset, left: left - offset, borderTop: '1.5px solid var(--accent)', borderLeft: '1.5px solid var(--accent)' },
    { top: top - offset, left: left + width - size + offset, borderTop: '1.5px solid var(--accent)', borderRight: '1.5px solid var(--accent)' },
    { top: top + height - size + offset, left: left - offset, borderBottom: '1.5px solid var(--accent)', borderLeft: '1.5px solid var(--accent)' },
    { top: top + height - size + offset, left: left + width - size + offset, borderBottom: '1.5px solid var(--accent)', borderRight: '1.5px solid var(--accent)' },
  ]
  return (
    <>
      {corners.map((c, i) => (
        <div key={i} aria-hidden="true" style={{ position: 'fixed', width: size, height: size, pointerEvents: 'none', ...c }} />
      ))}
    </>
  )
}

const textBtn: CSSProperties = { background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-secondary)', fontSize: 12, padding: '4px 2px' }
const secondaryBtn: CSSProperties = { padding: '7px 14px', background: 'transparent', border: '1px solid var(--border)', borderRadius: 6, fontSize: 13, fontWeight: 600, color: 'var(--text-secondary)', cursor: 'pointer' }
const primaryBtn: CSSProperties = { padding: '7px 16px', background: 'var(--button-primary-bg)', border: 'none', borderRadius: 6, fontSize: 13, fontWeight: 600, color: 'var(--button-primary-text)', cursor: 'pointer' }
```

Remove `const scrimStyle = {}` (unused) and add the scrim class to `web/src/styles/theme.css`:

```css
.tour-scrim { background: var(--bg-overlay); }
@media (prefers-reduced-motion: reduce) {
  .tour-root * { transition: none !important; }
}
```

Create `web/src/onboarding/useTourAutoStart.ts`:

```ts
import { useEffect, useRef } from 'react'
import { useTours } from './TourProvider'
import type { TourId } from './types'

/**
 * Starts a tour the first time its context is entered, once. The provider's
 * tryAutoStart owns the durable decision (a real refetch, unseen, not legacy,
 * no active tour, no pending write); this hook only guarantees a single
 * attempt per mount. Mark `fired` only after a successful start so a transient
 * refetch failure is retried on the next entry.
 */
export function useTourAutoStart(id: TourId, ready: boolean) {
  const { tryAutoStart } = useTours()
  const fired = useRef(false)
  useEffect(() => {
    if (fired.current || !ready) return
    let cancelled = false
    void tryAutoStart(id).then((started) => {
      if (!cancelled && started) fired.current = true
    })
    return () => { cancelled = true }
  }, [id, ready, tryAutoStart])
}
```

- [ ] **Step 4: Run the tests**

Run: `cd web && npm run test:run -- src/onboarding/TourOverlay.test.tsx`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
cd web && npx tsc --noEmit
cd .. && git add web/src/onboarding/TourOverlay.tsx web/src/onboarding/TourOverlay.test.tsx web/src/onboarding/useTourAutoStart.ts web/src/styles/theme.css
git commit -m "feat: add the tour overlay and reticle"
```

---

### Task 10: Guides menu

**Files:**
- Create: `web/src/onboarding/GuidesMenu.tsx`
- Create: `web/src/onboarding/GuidesMenu.test.tsx`
- Create: `web/src/onboarding/useStarterNotebook.ts`
- Modify: `web/src/components/TopBar.tsx`

- [ ] **Step 1: Write the failing test**

```tsx
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { GuidesMenu } from './GuidesMenu'

const start = vi.fn()
vi.mock('./TourProvider', () => ({
  useTours: () => ({
    doc: { version: 1, tours: { notebook: { status: 'completed' }, files: { status: 'skipped' } } },
    start,
    status: (id: string) => (id === 'notebook' ? 'completed' : id === 'files' ? 'skipped' : 'unseen'),
    unavailable: false,
  }),
}))
vi.mock('./useStarterNotebook', () => ({
  useStarterNotebook: () => ({ open: vi.fn(), pending: false }),
}))

describe('GuidesMenu', () => {
  it('lists tours with their status and starts one on click', async () => {
    render(<MemoryRouter><GuidesMenu /></MemoryRouter>)
    await userEvent.click(screen.getByRole('button', { name: /guides/i }))
    expect(screen.getByText('Done')).toBeTruthy()
    expect(screen.getByText('Skipped')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: /dashboards/i }))
    expect(start).toHaveBeenCalledWith('dashboards', { force: true })
  })
})
```

- [ ] **Step 2: Run to confirm failure**

Run: `cd web && npm run test:run -- src/onboarding/GuidesMenu.test.tsx`
Expected: FAIL — modules missing.

- [ ] **Step 3: Implement**

Create `web/src/onboarding/useStarterNotebook.ts`:

```ts
import { useCallback, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { createStarterNotebook } from './progressApi'

export function useStarterNotebook() {
  const navigate = useNavigate()
  const [pending, setPending] = useState(false)

  const open = useCallback(async () => {
    if (pending) return
    setPending(true)
    try {
      const { notebook_id } = await createStarterNotebook()
      navigate(`/notebooks/${notebook_id}`)
    } finally {
      setPending(false)
    }
  }, [navigate, pending])

  return { open, pending }
}
```

Create `web/src/onboarding/GuidesMenu.tsx`:

```tsx
import { useEffect, useRef, useState } from 'react'
import { Compass } from 'lucide-react'
import { useTours } from './TourProvider'
import { useStarterNotebook } from './useStarterNotebook'
import { TOURS } from './tours'

const STATUS_LABEL: Record<string, string> = {
  completed: 'Done',
  skipped: 'Skipped',
  seen: 'In progress',
  unseen: 'Not started',
}

export function GuidesMenu() {
  const { start, status, unavailable } = useTours()
  const { open: openSample, pending } = useStarterNotebook()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-label="Guides"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Guides"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, background: 'none', border: 'none', borderRadius: 4, color: 'var(--nav-text-muted)', cursor: 'pointer' }}
      >
        <Compass size={15} />
      </button>
      {open && (
        <div role="menu" aria-label="Guides" style={{
          position: 'absolute', top: 'calc(100% + 6px)', right: 0, width: 260, zIndex: 2500,
          background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 4,
          boxShadow: 'var(--shadow-lg)', padding: 6,
        }}>
          {unavailable && (
            <div style={{ padding: '6px 10px', fontSize: 12, color: 'var(--text-muted)' }}>
              Guides are unavailable right now.
            </div>
          )}
          {TOURS.map(tour => {
            const state = status(tour.id)
            return (
              <button
                key={tour.id}
                type="button"
                role="menuitem"
                onClick={() => { setOpen(false); start(tour.id, { force: true }) }}
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, width: '100%', padding: '7px 10px', background: 'none', border: 'none', borderRadius: 4, cursor: 'pointer', textAlign: 'left', color: 'var(--text-primary)', fontSize: 13 }}
              >
                <span>{tour.label}</span>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.06em', color: state === 'unseen' ? 'var(--text-muted)' : 'var(--accent)' }}>
                  {STATUS_LABEL[state]}
                </span>
              </button>
            )
          })}
          <div style={{ height: 1, background: 'var(--border-light)', margin: '6px 4px' }} />
          <button
            type="button"
            role="menuitem"
            disabled={pending}
            onClick={() => { setOpen(false); void openSample() }}
            style={{ width: '100%', padding: '7px 10px', background: 'none', border: 'none', borderRadius: 4, cursor: 'pointer', textAlign: 'left', color: 'var(--text-secondary)', fontSize: 13 }}
          >
            Open the sample notebook
          </button>
        </div>
      )}
    </div>
  )
}
```

In `web/src/components/TopBar.tsx`, import `GuidesMenu` and render it next to the shortcuts button:

```tsx
      <GuidesMenu />
```

Place it before `{onShowShortcuts && (…)}`. Update the test mock only if `TopBar.test.tsx` asserts the exact child set; otherwise existing tests keep passing.

- [ ] **Step 4: Run the tests**

Run: `cd web && npm run test:run -- src/onboarding/GuidesMenu.test.tsx src/components/AppHeader.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
cd web && npx tsc --noEmit
cd .. && git add web/src/onboarding/GuidesMenu.tsx web/src/onboarding/GuidesMenu.test.tsx web/src/onboarding/useStarterNotebook.ts web/src/components/TopBar.tsx
git commit -m "feat: add the Guides menu"
```

---

## Phase 3 — First run

### Task 11: Mount the provider and the first-run redirect

**Files:**
- Create: `web/src/onboarding/FirstRunRedirect.tsx`
- Create: `web/src/onboarding/FirstRunRedirect.test.tsx`
- Create: `web/src/onboarding/TourHost.tsx`
- Modify: `web/src/components/AppShell.tsx`
- Modify: `web/src/App.tsx` (nothing to change if AppShell mounts it)

- [ ] **Step 1: Write the failing test**

```tsx
import { describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { FirstRunRedirect } from './FirstRunRedirect'

const navigate = vi.fn()
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<any>()), useNavigate: () => navigate }))
vi.mock('./progressApi', () => ({
  createStarterNotebook: vi.fn(async () => ({ notebook_id: 'nb-1', created: true })),
}))

describe('FirstRunRedirect', () => {
  it('redirects once to the starter notebook when the tour is unseen', async () => {
    sessionStorage.clear()
    render(
      <MemoryRouter initialEntries={['/']}>
        <FirstRunRedirect doc={{ version: 1, tours: {} }} pathname="/" />
      </MemoryRouter>,
    )
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/notebooks/nb-1?tour=first-notebook', { replace: true }))
    expect(sessionStorage.getItem('aether:firstLightRedirected')).toBe('1')
  })

  it('does nothing for legacy accounts', async () => {
    sessionStorage.clear()
    navigate.mockClear()
    render(
      <MemoryRouter initialEntries={['/']}>
        <FirstRunRedirect doc={{ version: 1, legacy: true, tours: {} }} pathname="/" />
      </MemoryRouter>,
    )
    await Promise.resolve()
    expect(navigate).not.toHaveBeenCalled()
  })
})
```

- [ ] **Step 2: Run to confirm failure**

Run: `cd web && npm run test:run -- src/onboarding/FirstRunRedirect.test.tsx`
Expected: FAIL — module missing.

- [ ] **Step 3: Implement**

Create `web/src/onboarding/FirstRunRedirect.tsx`:

```tsx
import { useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { createStarterNotebook } from './progressApi'
import type { OnboardingDoc } from './types'

interface Props {
  doc: OnboardingDoc | undefined
  pathname: string
}

/**
 * Sends a first-run user from the landing page to their starter notebook,
 * once per browser session. Deep links are never hijacked: the tour waits
 * until the user is on Files.
 */
export function FirstRunRedirect({ doc, pathname }: Props) {
  const navigate = useNavigate()
  const started = useRef(false)

  useEffect(() => {
    if (!doc || started.current) return
    if (doc.legacy) return
    if (doc.tours?.notebook) return
    if (pathname !== '/') return
    if (sessionStorage.getItem('aether:firstLightRedirected') === '1') return
    started.current = true
    sessionStorage.setItem('aether:firstLightRedirected', '1')
    void createStarterNotebook()
      .then(({ notebook_id }) => navigate(`/notebooks/${notebook_id}?tour=first-notebook`, { replace: true }))
      .catch(() => { /* the Files empty state carries the fallback */ })
  }, [doc, pathname, navigate])

  return null
}
```

Create `web/src/onboarding/TourHost.tsx`:

```tsx
import { useLocation } from 'react-router-dom'
import { useTours } from './TourProvider'
import { TourOverlay } from './TourOverlay'
import { FirstRunRedirect } from './FirstRunRedirect'
import { TOURS } from './tours'

/** Renders the active tour and owns the first-run redirect. Mounted once. */
export function TourHost() {
  const { doc, active, next, back, skip } = useTours()
  const { pathname } = useLocation()
  const tour = active ? TOURS.find(t => t.id === active.id) : undefined

  return (
    <>
      <FirstRunRedirect doc={doc} pathname={pathname} />
      {tour && active && (
        <TourOverlay tour={tour} index={active.index} onNext={next} onBack={back} onSkip={skip} />
      )}
    </>
  )
}
```

In `web/src/components/AppShell.tsx`, wrap the non-bare return with the provider and mount the host once. Add imports:

```tsx
import { TourProvider } from '../onboarding/TourProvider'
import { TourHost } from '../onboarding/TourHost'
```

Change the final return to:

```tsx
  return (
    <TourProvider>
      <AgentPanelLayoutContext.Provider value={layoutVersion}>
        <div className="app-shell" style={styles.root}>
          <TourHost />
          {/* …existing shell markup unchanged… */}
        </div>
      </AgentPanelLayoutContext.Provider>
    </TourProvider>
  )
```

Do **not** mount the provider on the `bare` return: the App surface (and public pages) must never run tours.

- [ ] **Step 4: Run the tests**

Run: `cd web && npm run test:run -- src/onboarding/FirstRunRedirect.test.tsx`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
cd web && npx tsc --noEmit
cd .. && git add web/src/onboarding/FirstRunRedirect.tsx web/src/onboarding/FirstRunRedirect.test.tsx web/src/onboarding/TourHost.tsx web/src/components/AppShell.tsx
git commit -m "feat: mount onboarding and the first-run redirect"
```

---

### Task 12: Notebook tour

**Files:**
- Create: `web/src/onboarding/tours/notebook.ts`
- Create: `web/src/onboarding/tours/index.ts` (replace the placeholder)
- Create: `web/src/onboarding/tours/notebook.test.ts`
- Modify: `web/src/pages/NotebookPage.tsx`
- Modify: `web/src/components/Cell.tsx`
- Modify: `web/src/onboarding/TourHost.tsx`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from 'vitest'
import { notebookTour } from './notebook'
import { TOUR_ANCHOR } from '../anchors'

describe('notebook tour', () => {
  it('has the seven designed steps in order', () => {
    expect(notebookTour.steps.map(s => s.title)).toEqual([
      'A notebook is a document you run',
      'Run this cell',
      'The answer is a table',
      'Add your own cell',
      'Where the data comes from',
      'Turn the answer into a chart',
      'Notebooks are for teams',
    ])
  })

  it('advances the three hands-on steps on real events', () => {
    expect(notebookTour.steps[1].advanceOn).toBe('cell.run')
    expect(notebookTour.steps[3].advanceOn).toBe('cell.added')
    expect(notebookTour.steps[5].advanceOn).toBe('cell.view.changed')
  })

  it('anchors every non-event step to a declared anchor', () => {
    const anchors = new Set<string>([
      TOUR_ANCHOR.notebook.firstCell, TOUR_ANCHOR.notebook.run, TOUR_ANCHOR.notebook.output,
      TOUR_ANCHOR.notebook.addCell, TOUR_ANCHOR.notebook.connector,
      TOUR_ANCHOR.notebook.viewToggle, TOUR_ANCHOR.notebook.share,
    ])
    for (const step of notebookTour.steps) {
      if (step.anchor) expect(anchors.has(step.anchor)).toBe(true)
    }
  })
})
```

- [ ] **Step 2: Run to confirm failure**

Run: `cd web && npm run test:run -- src/onboarding/tours/notebook.test.ts`
Expected: FAIL.

- [ ] **Step 3: Author the tour**

Create `web/src/onboarding/tours/notebook.ts`:

```ts
import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

export const notebookTour: TourDefinition = {
  id: 'notebook',
  label: 'Notebook',
  steps: [
    {
      id: 'notebook-frame',
      anchor: TOUR_ANCHOR.notebook.firstCell,
      title: 'A notebook is a document you run',
      body: 'Each block is a cell. Text explains; SQL asks. Run them in order and the answers stay in the page.',
    },
    {
      id: 'notebook-run',
      anchor: TOUR_ANCHOR.notebook.run,
      title: 'Run this cell',
      body: 'This cell asks the sample dataset a question. Press Run — or let me press it for you.',
      advanceOn: 'cell.run',
      clickToAdvance: true,
    },
    {
      id: 'notebook-output',
      anchor: TOUR_ANCHOR.notebook.output,
      title: 'The answer is a table',
      body: 'Rows, columns, timing. Sort by any header; nothing here is a screenshot.',
    },
    {
      id: 'notebook-add',
      anchor: TOUR_ANCHOR.notebook.addCell,
      title: 'Add your own cell',
      body: 'Add a code cell and ask a different question. Not sure how? The agent can write it for you.',
      advanceOn: 'cell.added',
      clickToAdvance: true,
    },
    {
      id: 'notebook-connector',
      anchor: TOUR_ANCHOR.notebook.connector,
      title: 'Where the data comes from',
      body: "A connector is a database link. This notebook reads the built-in sample data; your team's connectors appear here once an admin adds one.",
    },
    {
      id: 'notebook-chart',
      anchor: TOUR_ANCHOR.notebook.viewToggle,
      title: 'Turn the answer into a chart',
      body: 'Switch the output to Chart. Charts can be pinned to dashboards.',
      advanceOn: 'cell.view.changed',
      clickToAdvance: true,
    },
    {
      id: 'notebook-share',
      anchor: TOUR_ANCHOR.notebook.share,
      title: 'Notebooks are for teams',
      body: 'Share with people, groups, or everyone in the org. ⌘K finds anything later.',
      primaryLabel: 'Done',
    },
  ],
}
```

Replace `web/src/onboarding/tours/index.ts`:

```ts
import type { TourDefinition } from '../types'
import { notebookTour } from './notebook'

export const TOURS: TourDefinition[] = [notebookTour]
```

- [ ] **Step 4: Add anchors and events**

In `web/src/pages/NotebookPage.tsx`:

- Find the cell render map and wrap the first cell with `data-tour`:

```tsx
{filteredCells.map((cell, idx) => (
  <div key={cell.id} data-tour={idx === 0 ? TOUR_ANCHOR.notebook.firstCell : undefined}>
    <Cell … />
  </div>
))}
```

- Wrap the `ConnectorSelector` in the toolbar with a span carrying the anchor:

```tsx
<span data-tour={TOUR_ANCHOR.notebook.connector} style={{ display: 'inline-flex' }}>
  <ConnectorSelector … />
</span>
```

- Add `data-tour={TOUR_ANCHOR.notebook.addCell}` to the wrapper of `AddCellBar`.
- Add `data-tour={TOUR_ANCHOR.notebook.share}` to the Share dropdown container.
- Import `TOUR_ANCHOR` and `emitTourEvent`. In the run success path (after a cell run completes) call `emitTourEvent('cell.run')`; in the add-code-cell handler call `emitTourEvent('cell.added')`.

In `web/src/components/Cell.tsx`:

- Add `data-tour={TOUR_ANCHOR.notebook.run}` to the run button.
- Add `data-tour={TOUR_ANCHOR.notebook.output}` to the output container (only render it when the cell has outputs).
- Add `data-tour={TOUR_ANCHOR.notebook.viewToggle}` to the table/chart segmented toggle.
- In the toggle's onClick, call `emitTourEvent('cell.view.changed')`.

- [ ] **Step 5: Start the tour from the query parameter**

In `web/src/onboarding/TourHost.tsx`, add the deep-link start:

```tsx
import { useEffect } from 'react'
import { useSearchParams } from 'react-router-dom'
// …
const [params, setParams] = useSearchParams()
const { start, ready, active } = useTours()
useEffect(() => {
  if (!ready || active) return
  if (params.get('tour') !== 'first-notebook') return
  start('notebook', { force: true })
  const next = new URLSearchParams(params)
  next.delete('tour')
  setParams(next, { replace: true })
}, [ready, active, params, setParams, start])
```

- [ ] **Step 6: Run the tests and type check**

Run: `cd web && npm run test:run -- src/onboarding/tours/notebook.test.ts && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add web/src/onboarding/tours/notebook.ts web/src/onboarding/tours/index.ts web/src/onboarding/tours/notebook.test.ts web/src/onboarding/TourHost.tsx web/src/pages/NotebookPage.tsx web/src/components/Cell.tsx
git commit -m "feat: add the first-run notebook tour"
```

---

### Task 13: Start-here card and Files empty state

**Files:**
- Create: `web/src/onboarding/StartHereCard.tsx`
- Create: `web/src/onboarding/StartHereCard.test.tsx`
- Modify: `web/src/pages/HomePage.tsx:1321-1327`

- [ ] **Step 1: Write the failing test**

```tsx
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { StartHereCard } from './StartHereCard'

const open = vi.fn()
const dismiss = vi.fn()
vi.mock('./TourProvider', () => ({ useTours: () => ({ dismissChecklist: dismiss, status: () => 'unseen' }) }))
vi.mock('./useStarterNotebook', () => ({ useStarterNotebook: () => ({ open, pending: false }) }))

describe('StartHereCard', () => {
  it('states the three steps and opens the sample notebook', async () => {
    render(<MemoryRouter><StartHereCard isAdmin /></MemoryRouter>)
    expect(screen.getByText('Connect your data')).toBeTruthy()
    expect(screen.getByText('Run a query')).toBeTruthy()
    expect(screen.getByText('Share it')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: /open the sample notebook/i }))
    expect(open).toHaveBeenCalled()
  })

  it('dismisses', async () => {
    render(<MemoryRouter><StartHereCard isAdmin /></MemoryRouter>)
    await userEvent.click(screen.getByRole('button', { name: /dismiss/i }))
    expect(dismiss).toHaveBeenCalled()
  })
})
```

- [ ] **Step 2: Run to confirm failure**

Run: `cd web && npm run test:run -- src/onboarding/StartHereCard.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement**

```tsx
import { Database, PlayCircle, Share2, X } from 'lucide-react'
import { useTours } from './TourProvider'
import { useStarterNotebook } from './useStarterNotebook'

const ROWS = [
  { icon: Database, title: 'Connect your data', text: 'An admin adds a connector; every notebook can then use it.' },
  { icon: PlayCircle, title: 'Run a query', text: 'Open the sample notebook and run the first cell. Nothing to set up.' },
  { icon: Share2, title: 'Share it', text: 'Invite a teammate to a notebook, or publish a dashboard.' },
]

export function StartHereCard({ isAdmin }: { isAdmin: boolean }) {
  const { dismissChecklist } = useTours()
  const { open, pending } = useStarterNotebook()

  return (
    <section aria-label="Start here" style={{ border: '1px solid var(--border)', borderRadius: 4, background: 'var(--bg-card)', padding: 20, marginBottom: 24 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-muted)', fontWeight: 700 }}>Start here</div>
          <h2 style={{ fontSize: 18, fontWeight: 700, letterSpacing: '-0.2px', margin: '6px 0 0', color: 'var(--text-primary)' }}>Three steps to your first reading</h2>
        </div>
        <button type="button" aria-label="Dismiss" onClick={dismissChecklist} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}><X size={16} /></button>
      </div>
      <div style={{ display: 'grid', gap: 12, marginTop: 16 }}>
        {ROWS.map(({ icon: Icon, title, text }, i) => (
          <div key={title} style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--accent)', paddingTop: 2 }}>{String(i + 1).padStart(2, '0')}</span>
            <Icon size={16} style={{ color: 'var(--text-muted)', marginTop: 1, flexShrink: 0 }} aria-hidden="true" />
            <div>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>
                {title}
                {!isAdmin && title === 'Connect your data' && (
                  <span style={{ fontWeight: 400, color: 'var(--text-muted)' }}> — ask an admin</span>
                )}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>{text}</div>
            </div>
          </div>
        ))}
      </div>
      <button
        type="button"
        disabled={pending}
        onClick={() => void open()}
        style={{ marginTop: 18, padding: '8px 16px', background: 'var(--button-primary-bg)', color: 'var(--button-primary-text)', border: 'none', borderRadius: 6, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
      >
        Open the sample notebook
      </button>
    </section>
  )
}
```

In `web/src/pages/HomePage.tsx`, replace the empty-state block at lines 1321–1327 with:

```tsx
{!isLoading && isEmpty && !creating && (
  <>
    {!dismissedChecklist && <StartHereCard isAdmin={user?.role === 'admin'} />}
    <EmptyState
      icon={<FolderIcon size={32} />}
      title="This folder is empty"
      text="Use the buttons above to create a folder, notebook, or dashboard."
    />
  </>
)}
```

Import `StartHereCard` and read `dismissedChecklist` from `useTours().doc?.checklist_dismissed`; if the provider is unavailable (public/bare), treat it as dismissed.

- [ ] **Step 4: Run the tests**

Run: `cd web && npm run test:run -- src/onboarding/StartHereCard.test.tsx`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
cd web && npx tsc --noEmit
cd .. && git add web/src/onboarding/StartHereCard.tsx web/src/onboarding/StartHereCard.test.tsx web/src/pages/HomePage.tsx
git commit -m "feat: add the Files start-here card"
```

---

## Phase 4 — Contextual tours

### Task 14: Files tour

**Files:**
- Create: `web/src/onboarding/tours/files.ts`
- Modify: `web/src/onboarding/tours/index.ts`
- Modify: `web/src/components/Sidebar.tsx`
- Modify: `web/src/components/TopBar.tsx`
- Modify: `web/src/pages/HomePage.tsx`

- [ ] **Step 1: Author the tour**

```ts
import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

export const filesTour: TourDefinition = {
  id: 'files',
  label: 'Files',
  steps: [
    { id: 'files-1', anchor: TOUR_ANCHOR.files.sidebar, title: 'Everything starts here', body: 'Files holds notebooks, dashboards, and folders. Your home folder is yours; team folders are shared.' },
    { id: 'files-2', anchor: TOUR_ANCHOR.files.toolbar, title: 'Create from here', body: 'New notebook, new dashboard, new folder. A notebook opens in the editor; a dashboard opens in the builder.' },
    { id: 'files-3', anchor: TOUR_ANCHOR.files.search, title: 'Find anything', body: '⌘K searches titles and SQL across the org and jumps straight to the result.' },
    { id: 'files-4', anchor: TOUR_ANCHOR.files.row, title: 'The same actions everywhere', body: 'Open, favorite, share, move, or delete. Every resource behaves the same way.' },
  ],
}
```

Add it to `TOURS` in `tours/index.ts`.

- [ ] **Step 2: Add anchors**

- `Sidebar.tsx`: on the Files `NavLink`, add `data-tour={to === '/' ? TOUR_ANCHOR.files.sidebar : undefined}`.
- `TopBar.tsx`: add `data-tour={TOUR_ANCHOR.files.search}` to both the narrow icon button and the wide field button.
- `HomePage.tsx`: add `data-tour={TOUR_ANCHOR.files.toolbar}` to the toolbar div at line ~1242 and `data-tour={TOUR_ANCHOR.files.row}` to each file row container (first match wins).

- [ ] **Step 3: Start it on first Files entry**

In `HomePage.tsx`, call `useTourAutoStart('files', !isLoading && !!data)`. Do not start it when the first-run redirect is pending: gate on `sessionStorage.getItem('aether:firstLightRedirected') === '1' || doc?.tours?.notebook` — simplest is to start only when the notebook tour is not `unseen`:

```tsx
const notebookUnseen = status('notebook') === 'unseen'
useTourAutoStart('files', !isLoading && !!data && !notebookUnseen)
```

This keeps the notebook flow first when both are unseen.

- [ ] **Step 4: Verify and commit**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

```bash
git add web/src/onboarding/tours/files.ts web/src/onboarding/tours/index.ts web/src/components/Sidebar.tsx web/src/components/TopBar.tsx web/src/pages/HomePage.tsx
git commit -m "feat: add the Files tour"
```

---

### Task 15: Connectors tour and the sample card

**Files:**
- Create: `web/src/onboarding/tours/connectors.ts`
- Create: `web/src/components/DemoConnectorCard.tsx`
- Modify: `web/src/onboarding/tours/index.ts`
- Modify: `web/src/pages/ConnectorsPage.tsx`
- Modify: `web/src/components/ConnectorSelector.tsx`

- [ ] **Step 1: Author the tour**

```ts
import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

export const connectorsTour: TourDefinition = {
  id: 'connectors',
  label: 'Connectors',
  steps: [
    { id: 'connectors-1', anchor: TOUR_ANCHOR.connectors.list, title: 'Connectors are your data', body: 'Each row is a database link — Postgres, ClickHouse, OpenSearch, or Databricks. The status tells you whether it answered last time.' },
    { id: 'connectors-2', anchor: TOUR_ANCHOR.connectors.create, title: 'Add one', body: 'Host, credentials, and a test before saving. Credentials are encrypted at rest. Members see a read-only list; admins create the link.' },
    { id: 'connectors-3', anchor: TOUR_ANCHOR.connectors.actions, title: 'Test, edit, permissions', body: 'Test writes the health timeline. Permissions decide who may run through it — view alone never executes.' },
    { id: 'connectors-4', anchor: TOUR_ANCHOR.connectors.sample, title: 'No data yet?', body: 'The sample dataset runs anywhere. Open the sample notebook to try SQL before your own data is connected.' },
  ],
}
```

Add to `TOURS`.

- [ ] **Step 2: Filter demo rows and add the footer card**

In `ConnectorsPage.tsx`:
- Derive `const realConnectors = connectors.filter(c => !c.is_demo)`.
- Use `realConnectors` for the count, the empty state, and the table rows.
- Render `<DemoConnectorCard />` below the table (and in the empty state) with `data-tour={TOUR_ANCHOR.connectors.sample}`.
- Add `data-tour` to the SectionHeader wrapper (`connectors.list`), the New Connector button (`connectors.new`), and each row's actions cell (`connectors.rowActions`).

Create `web/src/components/DemoConnectorCard.tsx`:

```tsx
import { Database } from 'lucide-react'
import { useStarterNotebook } from '../onboarding/useStarterNotebook'

export function DemoConnectorCard() {
  const { open, pending } = useStarterNotebook()
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 14px', marginTop: 16, border: '1px solid var(--border)', borderRadius: 4, background: 'var(--bg-card)' }}>
      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-muted)', border: '1px solid var(--border)', borderRadius: 3, padding: '2px 5px' }}>Sample</span>
      <Database size={14} style={{ color: 'var(--text-muted)' }} aria-hidden="true" />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>Built-in sample dataset</div>
        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>A small retail dataset for learning. Not a real connection, and never shown in connector pickers.</div>
      </div>
      <button type="button" disabled={pending} onClick={() => void open()} style={{ padding: '6px 12px', background: 'transparent', border: '1px solid var(--border)', borderRadius: 6, fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', cursor: 'pointer' }}>
        Open the sample notebook
      </button>
    </div>
  )
}
```

- [ ] **Step 3: Apply the picker rule**

In `ConnectorSelector.tsx`, compose the two rules:

```tsx
import { demoConnectorOptions, executableConnectorOptions, ... } from '../utils/connectors'
// …
const options = executableConnectorOptions(demoConnectorOptions(visible, value))
```

This keeps the current demo value visible and hides the demo otherwise unless it is the only connector.

- [ ] **Step 4: Start the tour**

In `ConnectorsPage.tsx`, call `useTourAutoStart('connectors', !isLoading)`.

- [ ] **Step 5: Verify and commit**

Run: `cd web && npx tsc --noEmit && npm run test:run -- src/utils/connectors.test.ts`
Expected: PASS.

```bash
git add web/src/onboarding/tours/connectors.ts web/src/onboarding/tours/index.ts web/src/components/DemoConnectorCard.tsx web/src/pages/ConnectorsPage.tsx web/src/components/ConnectorSelector.tsx
git commit -m "feat: add the Connectors tour and sample card"
```

---

### Task 16: Dashboards tour

**Files:**
- Create: `web/src/onboarding/tours/dashboards.ts`
- Modify: `web/src/onboarding/tours/index.ts`
- Modify: `web/src/pages/DashboardsPage.tsx`
- Modify: `web/src/pages/DashboardEditorPage.tsx`

- [ ] **Step 1: Author the tour**

```ts
import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

export const dashboardsTour: TourDefinition = {
  id: 'dashboards',
  label: 'Dashboards',
  steps: [
    { id: 'dashboards-1', anchor: TOUR_ANCHOR.dashboards.list, title: 'Dashboards publish what notebooks find', body: 'A dashboard is a page of widgets: charts, tables, metrics, text, or a custom panel.' },
    { id: 'dashboards-2', anchor: TOUR_ANCHOR.dashboards.create, title: 'Start a draft', body: 'Create one, then add widgets from a notebook cell or a query of its own.' },
    { id: 'dashboards-3', anchor: TOUR_ANCHOR.dashboards.widgets, title: 'The widget vocabulary', body: 'Chart, table, metric, text, HTML panel, custom component. Each one reads a query — none of them stores a screenshot.' },
    { id: 'dashboards-4', anchor: TOUR_ANCHOR.dashboards.variables, title: 'One filter, every widget', body: 'Variables interpolate server-side, so a filter means the same number everywhere.' },
    { id: 'dashboards-5', anchor: TOUR_ANCHOR.dashboards.publish, title: 'Draft, then publish', body: 'Publish freezes a version. Viewers see the latest published one; you keep editing the draft. Restore any version.' },
  ],
}
```

Add to `TOURS`.

- [ ] **Step 2: Add anchors**

- `DashboardsPage.tsx`: list header (`dashboards.list`), New Dashboard button (`dashboards.create`).
- `DashboardEditorPage.tsx`: the widget grid area (`dashboard.widgets`), the Variables button at line ~628 (`dashboard.variables`), the Publish button at line ~679 (`dashboard.publish`).
- Start the tour on the dashboards list only: `useTourAutoStart('dashboards', !isLoading)`. Do not start it in the editor (steps 3–5 anchor there but the list is the entry context; the tour continues while the user navigates only if the editor route keeps the provider mounted — it does, and anchors resolve there).

- [ ] **Step 3: Verify and commit**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

```bash
git add web/src/onboarding/tours/dashboards.ts web/src/onboarding/tours/index.ts web/src/pages/DashboardsPage.tsx web/src/pages/DashboardEditorPage.tsx
git commit -m "feat: add the Dashboards tour"
```

---

### Task 17: Sharing tour

**Files:**
- Create: `web/src/onboarding/tours/sharing.ts`
- Modify: `web/src/onboarding/tours/index.ts`
- Modify: `web/src/components/PermissionsPanel.tsx`

- [ ] **Step 1: Author the tour**

```ts
import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

export const sharingTour: TourDefinition = {
  id: 'sharing',
  label: 'Sharing',
  steps: [
    { id: 'sharing-1', anchor: TOUR_ANCHOR.sharing.panel, title: 'Access is explicit', body: "Roles don't grant access. Every resource has an owner and an ACL — nothing else." },
    { id: 'sharing-2', anchor: TOUR_ANCHOR.sharing.subjects, title: 'People, groups, everyone', body: 'Grant to a person, a group, or the whole org. Folder grants carry down to everything inside.' },
    { id: 'sharing-3', anchor: TOUR_ANCHOR.sharing.actions, title: 'The smallest grant that works', body: 'View reads. Edit changes. Run executes. Share re-grants. Give only what the task needs.' },
    { id: 'sharing-4', anchor: TOUR_ANCHOR.sharing.pending, title: 'Invite before they arrive', body: 'Add an email that has no account yet. The access lands the first time they sign in.' },
  ],
}
```

Add to `TOURS`.

- [ ] **Step 2: Add anchors and trigger**

In `PermissionsPanel.tsx`:
- Add `data-tour={TOUR_ANCHOR.sharing.panel}` to the dialog card.
- Add `data-tour={TOUR_ANCHOR.sharing.subjects}` to the add-access composer block (line ~873).
- Add `data-tour={TOUR_ANCHOR.sharing.actions}` to the actions column header/container of the ACL rows.
- Add `data-tour={TOUR_ANCHOR.sharing.pending}` to the pending-email hint in `SubjectPicker` (the option that appears when the query looks like an email).

Trigger inside the panel:

```tsx
useTourAutoStart('sharing', true)
```

This fires the first time any PermissionsPanel opens anywhere in the app, which is exactly the context. The provider guarantees a single run.

- [ ] **Step 3: Verify and commit**

Run: `cd web && npx tsc --noEmit && npm run test:run -- src/components/PermissionsPanel.test.tsx`
Expected: PASS.

```bash
git add web/src/onboarding/tours/sharing.ts web/src/onboarding/tours/index.ts web/src/components/PermissionsPanel.tsx
git commit -m "feat: add the Sharing tour"
```

---

### Task 18: Agents tour

**Files:**
- Create: `web/src/onboarding/tours/agents.ts`
- Create: `web/src/onboarding/agentCapabilities.ts`
- Create: `web/src/onboarding/agentCapabilities.test.ts`
- Modify: `web/src/onboarding/tours/index.ts`
- Modify: `web/src/components/AgentPanel.tsx`
- Modify: `web/src/components/SlashCommandPicker.tsx`

- [ ] **Step 1: Write the failing capability test**

```ts
import { describe, expect, it } from 'vitest'
import { summarizeAgentCapabilities } from './agentCapabilities'

describe('summarizeAgentCapabilities', () => {
  it('groups tool ids into the tour vocabulary', () => {
    const out = summarizeAgentCapabilities({
      tool_ids: [
        'notebook_create_cell', 'notebook_run_cell', 'execute_sql', 'create_chart',
        'create_dashboard', 'create_dashboard_widget', 'publish_dashboard',
        'share_dashboard', 'read_permissions', 'create_schedule', 'search_resources',
      ],
      totalBuiltins: 55,
    })
    expect(out.groups.map(g => g.label)).toEqual(['Cells', 'Queries', 'Charts', 'Dashboards', 'Team', 'Search'])
    expect(out.count).toBe(11)
    expect(out.muted).toBe('This agent has 11 of the platform’s 55 tools.')
  })

  it('says so when the agent has no tools', () => {
    const out = summarizeAgentCapabilities({ tool_ids: [], totalBuiltins: 55 })
    expect(out.groups).toEqual([])
    expect(out.muted).toBe('This agent has no tools enabled yet.')
  })
})
```

- [ ] **Step 2: Run to confirm failure**

Run: `cd web && npm run test:run -- src/onboarding/agentCapabilities.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

```ts
export interface CapabilityInput {
  tool_ids?: string[]
  totalBuiltins: number
}

export interface CapabilitySummary {
  groups: Array<{ label: string; tools: string[] }>
  count: number
  muted: string
}

const GROUPS: Array<{ label: string; match: (name: string) => boolean }> = [
  { label: 'Cells', match: n => n.startsWith('notebook_') },
  { label: 'Queries', match: n => n === 'execute_sql' },
  { label: 'Charts', match: n => n.startsWith('create_chart') || n.startsWith('update_chart') },
  { label: 'Dashboards', match: n => n.includes('dashboard') },
  { label: 'Team', match: n => n.includes('permission') || n.includes('schedule') || n === 'share_dashboard' },
  { label: 'Search', match: n => n === 'search_resources' },
  { label: 'Files', match: n => n.startsWith('import_') || n.startsWith('export_') || n.startsWith('folder') },
]

export function summarizeAgentCapabilities({ tool_ids = [], totalBuiltins }: CapabilityInput): CapabilitySummary {
  const tools = tool_ids ?? []
  const groups = GROUPS
    .map(g => ({ label: g.label, tools: tools.filter(g.match) }))
    .filter(g => g.tools.length > 0)
  const muted = tools.length === 0
    ? 'This agent has no tools enabled yet.'
    : `This agent has ${tools.length} of the platform’s ${totalBuiltins} tools.`
  return { groups, count: tools.length, muted }
}
```

- [ ] **Step 4: Author the tour**

```ts
import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

export const agentsTour: TourDefinition = {
  id: 'agents',
  label: 'Agents',
  requiresAgents: true,
  steps: [
    { id: 'agents-1', anchor: TOUR_ANCHOR.agents.selector, title: "Your org's agent", body: 'Each agent carries its own model, instructions, skills, and tools. Pick one to open a session.', advanceOn: 'session.created' },
    { id: 'agents-2', anchor: TOUR_ANCHOR.agents.composer, title: 'It works in your notebook', body: 'Ask in plain language. The agent sees the notebook you have open — reading cells, writing SQL, adding charts.' },
    { id: 'agents-3', title: 'What this agent carries', body: 'Reads its configured tools. The list below comes from this agent, not a generic feature sheet.' },
    { id: 'agents-4', anchor: TOUR_ANCHOR.agents.composer, title: 'Skills are the playbook', body: 'Skills carry your team’s method — a prompt and rules attached to an agent. Type /skills to list them, /skill:<name> to run one.', advanceOn: 'slash.opened' },
    { id: 'agents-5', anchor: TOUR_ANCHOR.agents.controls, title: 'You stay in control', body: 'Changes to your notebook ask first — you see a diff before an edit lands. Auto-Approve skips it. The meter shows what the session costs.' },
    { id: 'agents-6', anchor: TOUR_ANCHOR.agents.sessionActions, title: 'Sessions are shareable', body: 'Resume any conversation, or share it read-only with teammates or anyone who can view the notebook.', primaryLabel: 'Done' },
  ],
}
```

Add to `TOURS`.

- [ ] **Step 5: Add anchors, events, and the dynamic step 3**

In `AgentPanel.tsx`:
- Agent selector `<select className="agent-select">`: add `data-tour={TOUR_ANCHOR.agents.selector}`.
- Composer textarea (line ~1789): add `data-tour={TOUR_ANCHOR.agents.composer}`.
- Info bar container (`styles.agentInfo`): add `data-tour={TOUR_ANCHOR.agents.controls}` — put it on the wrapper that contains Auto-Approve and `TokenUsageMeter`.
- The share/history/copy button group: add `data-tour={TOUR_ANCHOR.agents.sessionActions}`.
- After a session is created successfully, call `emitTourEvent('session.created')`.
- Render the tour and the derived step 3 summary. The simplest correct wiring: `TourHost` renders the overlay, but step 3 needs agent-specific content. Pass context through a small store: add to `TourProvider` a `tourContext` map or lift `selectedAgent` into a context. Concretely, add an `AgentTourContext` in `AgentPanel.tsx` that `TourOverlay` reads via `useTours().stepExtra('agents-3')`. To keep this task bounded, implement step 3 as a plain body plus an appended summary line rendered by the overlay from a `tourStepExtras` context:

```tsx
// TourProvider: expose setStepExtra(stepId, node)
const [extras, setExtras] = useState<Record<string, ReactNode>>({})
const setStepExtra = useCallback((id: string, node: ReactNode) => setExtras(prev => ({ ...prev, [id]: node })), [])
const stepExtra = useCallback((id: string) => extras[id], [extras])
```

Render `{stepExtra(step.id)}` under the body in `TourOverlay`. In `AgentPanel`, when the selected agent changes and the agents tour is active, set the extra for `agents-3` to the derived groups and muted line.

- [ ] **Step 6: Slash picker event**

In `SlashCommandPicker.tsx` or where `showSlashPicker` becomes true in `AgentPanel.tsx`, call `emitTourEvent('slash.opened')`.

- [ ] **Step 7: Gate the trigger on configured agents**

In `AgentPanel.tsx`, after `agents` settle:

```tsx
const hasAgents = agents.length > 0
useTourAutoStart('agents', hasAgents && (!!selectedAgent || !isLoadingAgents))
```

The Guides menu should show `Needs an agent` for this row when the org has none. Add that state in `GuidesMenu` by fetching `['agents']` (React Query dedupes the existing query):

```tsx
const { data: agents } = useQuery({ queryKey: ['agents'], queryFn: () => api.get<Agent[]>('/api/v1/agents') })
// in the row: tour.requiresAgents && agents?.length === 0 → disabled + 'Needs an agent'
```

- [ ] **Step 8: Run the tests and commit**

Run: `cd web && npm run test:run -- src/onboarding/agentCapabilities.test.ts && npx tsc --noEmit`
Expected: PASS.

```bash
git add web/src/onboarding/tours/agents.ts web/src/onboarding/agentCapabilities.ts web/src/onboarding/agentCapabilities.test.ts web/src/onboarding/tours/index.ts web/src/onboarding/TourProvider.tsx web/src/onboarding/TourOverlay.tsx web/src/onboarding/GuidesMenu.tsx web/src/components/AgentPanel.tsx web/src/components/SlashCommandPicker.tsx
git commit -m "feat: add the Agents tour"
```

---

## Phase 5 — Verification and documentation

### Task 19: E2E isolation and the onboarding spec

**Files:**
- Modify: `e2e/helpers.ts`
- Create: `e2e/onboarding.spec.ts`
- Modify: any spec that asserts an exact URL after `registerAndOnboard` (run the suite to find them)

- [ ] **Step 1: Disable onboarding for existing suites**

At the top of `e2e/helpers.ts`, export an init script and call it from `login` and `registerAndOnboard` before `page.goto`:

```ts
export async function disableOnboarding(page: Page) {
  await page.addInitScript(() => {
    try { localStorage.setItem('aether:onboarding:disabled', '1') } catch {}
  })
}
```

Call `await disableOnboarding(page)` as the first line of `login` and `registerAndOnboard`. The kill switch suppresses auto-start but leaves Guides functional, so no existing assertion changes.

- [ ] **Step 2: Write the onboarding spec**

```ts
import { expect, test } from '@playwright/test'
import { registerAndOnboard } from './helpers'

test.describe('First Light onboarding', () => {
  test('first run lands on the starter notebook and the tour advances', async ({ page }) => {
    await page.addInitScript(() => {
      try { localStorage.removeItem('aether:onboarding:disabled') } catch {}
    })
    const { email } = await registerAndOnboard(page, `onboarding-${Date.now()}`)
    await expect(page).toHaveURL(/\/notebooks\/[0-9a-f-]+\?tour=first-notebook/)
    await expect(page.getByRole('dialog')).toBeVisible()
    await expect(page.getByText('A notebook is a document you run')).toBeVisible()

    // Step 2: run the real cell.
    await page.getByRole('button', { name: 'Next' }).click()
    await expect(page.getByText('Run this cell')).toBeVisible()
    await page.getByRole('button', { name: 'Run cell' }).first().click()
    await expect(page.getByText('The answer is a table')).toBeVisible({ timeout: 15_000 })

    // Skip is durable.
    await page.getByRole('button', { name: /skip tour/i }).click()
    await expect(page.getByRole('dialog')).toBeHidden()
    await page.reload()
    await expect(page.getByRole('dialog')).toBeHidden()

    // Progress is server-side.
    const token = await page.evaluate(() => localStorage.getItem('aether_token'))
    const res = await page.request.get('/api/v1/onboarding', { headers: { Authorization: `Bearer ${token}` } })
    expect((await res.json()).tours.notebook.status).toBe('skipped')
    expect(email).toBeTruthy()
  })

  test('the Connectors tour opens on first visit', async ({ page }) => {
    await page.addInitScript(() => {
      try { localStorage.removeItem('aether:onboarding:disabled') } catch {}
    })
    await registerAndOnboard(page, `onboarding-connectors-${Date.now()}`)
    await page.goto('/connectors')
    await expect(page.getByText('Connectors are your data')).toBeVisible()
  })

  test('Guides replays a tour', async ({ page }) => {
    await page.addInitScript(() => {
      try { localStorage.removeItem('aether:onboarding:disabled') } catch {}
    })
    await registerAndOnboard(page, `onboarding-guides-${Date.now()}`)
    await page.getByRole('button', { name: 'Guides' }).click()
    await page.getByRole('menuitem', { name: /Files/ }).click()
    await expect(page.getByText('Everything starts here')).toBeVisible()
  })
})
```

The run button's accessible name is whatever `Cell` already exposes; inspect the rendered button and use its real `aria-label`/text rather than inventing one.

- [ ] **Step 3: Run the spec**

```bash
docker compose -f docker-compose.dev.yml up -d
cd e2e && npx playwright test onboarding.spec.ts
```
Expected: 3 passing.

- [ ] **Step 4: Run the neighbouring suites to prove isolation**

```bash
cd e2e && npx playwright test navigation.spec.ts auth.spec.ts connectors.spec.ts
```
Expected: PASS — the kill switch keeps them unchanged.

- [ ] **Step 5: Commit**

```bash
git add e2e/helpers.ts e2e/onboarding.spec.ts
git commit -m "test: cover First Light onboarding end to end"
```

---

### Task 20: Documentation, real-browser pass, and full checks

**Files:**
- Modify: `FRONTEND.md` (add an "Onboarding & Guides" section)
- Modify: `AGENTS.md` (add the onboarding entry under Key Patterns)
- Modify: `DESIGN.md` (add the onboarding component under Components)
- Modify: `docs/plans/2026-12-01-first-light-onboarding-design.md` (status → Accepted)

- [ ] **Step 1: Document the anchor contract**

Add to `FRONTEND.md`:

```md
## Onboarding & Guides

Tour anchors are `data-tour` attributes drawn from `web/src/onboarding/anchors.ts`
(`TOUR_ANCHOR`). Components import the constant; tour definitions reference the same
one, so a rename breaks compilation instead of silently disabling a step. A step
whose anchor is missing renders as a centered card.

Tour progress lives in `users.onboarding` (server-side). Auto-start requires: unseen,
not `legacy`, no active tour, and `localStorage['aether:onboarding:disabled']` unset
(the kill switch used by E2E fixtures and support). Every tour is replayable from the
Guides menu in the top bar.
```

Add the matching short paragraph to `AGENTS.md` under Key Patterns and the component spec to `DESIGN.md` (scrim, cutout, reticle, popover metrics from the design doc §3).

- [ ] **Step 2: Run the mandatory real-browser pass**

```bash
docker compose -f docker-compose.dev.yml up -d
```

Then, with `agent-browser`: log in as `nova@heaven-labs.com` / `nova123`, and walk:
1. First-run redirect → starter notebook → all 7 steps (run, add cell, toggle chart).
2. Files, Connectors, Dashboards, Sharing, Agents tours (create an agent if the org has none).
3. Every step at 1440px and 390px, light and dark.
4. `agent-browser screenshot` each step; check the reticle tracks scroll and resize.
5. Keyboard: arrow keys step, Esc skips, focus returns to the trigger.

Expected: every anchor lands; no console errors; no layout overflow.

- [ ] **Step 3: Run the design detector**

```bash
/home/jesus/.config/opencode/skills/impeccable/scripts/impeccable detect --json --changed
```

Fix every blocking finding; note any accepted ones in the PR description.

- [ ] **Step 4: Run the full checks**

```bash
task check
cd web && npx tsc --noEmit && npm run build
cd ../relay && npm run build
```
Expected: all green. (`task check` runs fmt, vet, tidy, and the full Go suite with the 3-minute budget.)

- [ ] **Step 5: Update the design doc status and commit**

```bash
git add FRONTEND.md AGENTS.md DESIGN.md docs/plans/2026-12-01-first-light-onboarding-design.md
git commit -m "docs: document First Light onboarding"
```

---

## Done criteria

- A brand-new account lands on "Your first notebook", the cell runs against real sample data, and the tour completes or skips durably.
- Existing accounts never see an unprompted tour.
- Files, Connectors, Dashboards, Sharing, and Agents each open their tour once on first entry; Agents only when the org has an agent.
- The sample connector appears in zero management rows and zero pickers except the documented fallbacks.
- Guides replays any tour and opens the sample notebook.
- `task check`, the web build, the relay build, the onboarding E2E spec, and the real-browser pass are all green.
