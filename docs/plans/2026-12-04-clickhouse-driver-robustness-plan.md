# ClickHouse Driver Robustness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a connector with `timeout_seconds = 0` genuinely unlimited up to a declared platform ceiling, report a client-side read timeout as what it is, and scan unnamed `Tuple` columns instead of failing.

**Architecture:** Two independent fixes inside the ClickHouse driver layer. Part A adds an explicit `ReadTimeout` ceiling to the driver options plus one shared error-classification function that the HTTP layer uses to produce honest messages. Part B mirrors the existing named-vs-unnamed tuple logic from the array path into the scalar path. Nothing changes at the API boundary except two user-facing error strings.

**Tech Stack:** Go 1.x, `clickhouse-go/v2`, `testify`, `net/http`, Vitest not involved.

**Repository layout:** this plan targets the Aether server repository; all paths are relative to its root. `web/` is the frontend workspace of the same repository.

**Sequencing:** Part A and Part B are independent and should land as two pull requests. Part A must land before `2026-12-04-async-cell-execution-plan.md`, which reuses `classifyCellError`.

**Conventions:** conventional commits (`fix(clickhouse): …`), one commit per task, no direct pushes to `main`.

---

## File Structure

| File | Responsibility |
|---|---|
| `internal/executor/clickhouse.go` | Driver options, scan destination selection, driver-error classification. Modified by Tasks 1, 2, 4. |
| `internal/executor/clickhouse_read_timeout_test.go` | New unit tests for the read budget and the timeout classifier. |
| `internal/executor/clickhouse_array_test.go` | Existing destination tests; extend in Task 4. |
| `internal/executor/clickhouse_array_scan_test.go` | Existing live-executor scan tests; extend in Task 5. |
| `internal/api/cell_errors.go` | New: `cellErrorOutcome` + `classifyCellError`, the single place a driver error becomes user-facing text. |
| `internal/api/cell_errors_test.go` | New unit tests for the classifier. |
| `internal/api/execute_handlers.go` | Replace the inline error `switch` with `classifyCellError`. |

---

## Part A — the read budget and honest errors

### Task 1: Declare the query read ceiling

**Files:**
- Modify: `internal/executor/clickhouse.go` (constant block near `clickHouseConnectTimeout`, and `chOptions`)
- Test: `internal/executor/clickhouse_read_timeout_test.go` (create)

- [ ] **Step 1: Write the failing test**

Create `internal/executor/clickhouse_read_timeout_test.go`:

```go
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
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `go test ./internal/executor/ -run 'TestClickHouseReadBudget|TestChOptionsCarriesReadBudget' -count=1`
Expected: FAIL — `undefined: clickHouseQueryReadTimeout`.

- [ ] **Step 3: Add the budget and pass it to the driver**

In `internal/executor/clickhouse.go`, immediately after the `clickHouseConnectTimeout` declaration, add:

```go
// clickHouseQueryReadTimeout is the maximum time the client waits for bytes from
// the server while a query is running. clickhouse-go applies
// Options.ReadTimeout as a socket read deadline before every read and defaults
// it to five minutes, which silently caps connectors whose timeout_seconds is 0
// ("unlimited"): a query that aggregates for longer than the window before
// emitting a block is abandoned client-side with "...: i/o timeout", while the
// server keeps executing it until it next writes to the socket.
//
// It is a ceiling, not a query budget. A connector timeout becomes a context
// deadline, and the driver lets a context deadline override this value, so
// configured timeouts are unaffected and stay shorter. The value matches the
// HTTP long-running response deadline so the transport and the socket agree on
// the longest a single run may take.
//
// It is a var rather than a const only so tests can shrink the budget.
var clickHouseQueryReadTimeout = 30 * time.Minute
```

In the same file, inside `chOptions`, add the field to the existing options literal:

```go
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
```

Do **not** derive this from `cfg` or from the connector's `timeout_seconds`: `chOptions` output feeds `ConnPool`, which fingerprints connection-affecting config, so a per-connector value would invalidate pooled connections whenever a timeout is edited.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `go test ./internal/executor/ -run 'TestClickHouseReadBudget|TestChOptionsCarriesReadBudget' -count=1`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add internal/executor/clickhouse.go internal/executor/clickhouse_read_timeout_test.go
git commit -m "fix(clickhouse): declare a query read budget instead of inheriting the driver default"
```

---

### Task 2: Classify a mid-query read timeout

**Files:**
- Modify: `internal/executor/clickhouse.go` (next to `IsClickHouseAccessDenied`)
- Test: `internal/executor/clickhouse_read_timeout_test.go` (append)

- [ ] **Step 1: Write the failing test**

Append to `internal/executor/clickhouse_read_timeout_test.go` (extend the import block with `context`, `errors`, `fmt`, `net`, `os`):

```go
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
		"Code: 60. DB::Exception: Table default.missing does not exist",
	)), "server exceptions are not read timeouts")
}
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `go test ./internal/executor/ -run 'TestIsClickHouseReadTimeout' -count=1`
Expected: FAIL — `undefined: IsClickHouseReadTimeout`.

- [ ] **Step 3: Implement the classifier**

In `internal/executor/clickhouse.go`, immediately after `IsClickHouseAccessDenied`, add:

```go
// IsClickHouseReadTimeout reports whether err is the driver's socket read
// deadline firing while a query was running: the client stopped waiting for
// bytes and abandoned a query the server may still be executing. It is not a
// query timeout — a connector timeout (or any caller context deadline) surfaces
// as context.DeadlineExceeded instead.
//
// It is only meaningful for errors returned by Execute. Connect and handshake
// failures share the "i/o timeout" text and must keep their own handling.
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
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return true
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "i/o timeout")
}
```

Add `"net"` and `"os"` to the file's import block (it already imports `errors` and `strings`).

- [ ] **Step 4: Run the test and confirm it passes**

Run: `go test ./internal/executor/ -run 'TestIsClickHouseReadTimeout' -count=1`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add internal/executor/clickhouse.go internal/executor/clickhouse_read_timeout_test.go
git commit -m "fix(clickhouse): classify mid-query socket read timeouts"
```

---

### Task 3: Tell the user what actually happened

**Files:**
- Create: `internal/api/cell_errors.go`
- Create: `internal/api/cell_errors_test.go`
- Modify: `internal/api/execute_handlers.go`

- [ ] **Step 1: Write the failing test**

Create `internal/api/cell_errors_test.go`:

```go
package api

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestClassifyCellError(t *testing.T) {
	t.Run("cancelled", func(t *testing.T) {
		out := classifyCellError(context.Canceled)
		require.True(t, out.Cancelled)
		require.Equal(t, "Query cancelled", out.Message)
		require.Equal(t, http.StatusUnprocessableEntity, out.Status)
	})

	t.Run("connector deadline", func(t *testing.T) {
		out := classifyCellError(fmt.Errorf("query: %w", context.DeadlineExceeded))
		require.False(t, out.Cancelled)
		require.Equal(t, "Query timed out", out.Message)
	})

	t.Run("read timeout", func(t *testing.T) {
		err := fmt.Errorf(
			"rows: query processing: failed to read packet from 203.0.113.10:9440: %w",
			&net.OpError{Op: "read", Net: "tcp", Err: os.ErrDeadlineExceeded},
		)
		out := classifyCellError(err)
		require.False(t, out.Cancelled)
		require.Contains(t, out.Message, "abandoned client-side")
		require.Contains(t, out.Message, "may still be running")
		require.Equal(t, http.StatusUnprocessableEntity, out.Status)
	})

	t.Run("access denied is forbidden", func(t *testing.T) {
		out := classifyCellError(errors.New(
			"Code: 497. DB::Exception: default: Not enough privileges. (ACCESS_DENIED)",
		))
		require.Equal(t, http.StatusForbidden, out.Status)
	})

	t.Run("other driver errors pass through", func(t *testing.T) {
		out := classifyCellError(errors.New("Code: 60. DB::Exception: Unknown table"))
		require.Equal(t, "Code: 60. DB::Exception: Unknown table", out.Message)
		require.Equal(t, http.StatusUnprocessableEntity, out.Status)
	})
}
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `go test ./internal/api/ -run 'TestClassifyCellError' -count=1`
Expected: FAIL — `undefined: classifyCellError`.

- [ ] **Step 3: Implement the classifier**

Create `internal/api/cell_errors.go`:

```go
package api

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/the-heaven-labs/aether/internal/executor"
)

// cellErrorOutcome is what an execution failure becomes for the caller: the
// message persisted with the cell output and shown in the UI, whether the run
// was cancelled, and the HTTP status of a synchronous response.
type cellErrorOutcome struct {
	Message   string
	Cancelled bool
	Status    int
}

// classifyCellError maps a driver error onto user-facing text. It is the single
// place execution errors are interpreted, so the synchronous response, the
// persisted cell output and the WebSocket broadcast cannot diverge.
func classifyCellError(err error) cellErrorOutcome {
	msg := err.Error()
	out := cellErrorOutcome{Message: msg, Status: http.StatusUnprocessableEntity}

	switch {
	case errors.Is(err, context.Canceled) || strings.Contains(msg, "context canceled") || strings.Contains(msg, "cancelled"):
		out.Cancelled = true
		out.Message = "Query cancelled"
	case errors.Is(err, context.DeadlineExceeded) || strings.Contains(msg, "context deadline exceeded"):
		out.Message = "Query timed out"
	case executor.IsClickHouseReadTimeout(err):
		// The driver's socket read deadline fired mid-query. The raw text
		// ("failed to read packet ... i/o timeout") reads like a network
		// outage, so say what happened and that the work may continue.
		out.Message = "Query aborted: the database sent no data for too long and the connection was abandoned client-side. The query may still be running on the server — narrow it or set a connector timeout."
	}

	if !out.Cancelled && executor.IsClickHouseAccessDenied(err) {
		// A per-user warehouse identity hitting an ungranted table is an
		// authorization failure, not an unprocessable query.
		out.Status = http.StatusForbidden
	}
	return out
}
```

- [ ] **Step 4: Run the test and confirm it passes**

Run: `go test ./internal/api/ -run 'TestClassifyCellError' -count=1`
Expected: PASS.

- [ ] **Step 5: Use it in the handler**

In `internal/api/execute_handlers.go`, replace the error block's classification with the helper. Find:

```go
	if err != nil {
		// Check if the query was cancelled by the user
		errMsg := err.Error()
		isCancelled := errors.Is(err, context.Canceled) || strings.Contains(errMsg, "context canceled") || strings.Contains(errMsg, "cancelled")
		switch {
		case isCancelled:
			errMsg = "Query cancelled"
		case errors.Is(err, context.DeadlineExceeded) || strings.Contains(errMsg, "context deadline exceeded"):
			errMsg = "Query timed out"
		}
```

and replace it with:

```go
	if err != nil {
		outcome := classifyCellError(err)
		errMsg := outcome.Message
```

Then find the status block at the end of the same `if err != nil` branch:

```go
		status := http.StatusUnprocessableEntity
		if !isCancelled && executor.IsClickHouseAccessDenied(err) {
			// A per-user warehouse identity hitting an ungranted table is an
			// authorization failure, not an unprocessable query.
			status = http.StatusForbidden
		}
		writeError(w, status, errMsg)
```

and replace it with:

```go
		writeError(w, outcome.Status, errMsg)
```

- [ ] **Step 6: Build and remove imports that became unused**

Run: `go build ./...`
Expected: the compiler names any now-unused import in `internal/api/execute_handlers.go` (typically `errors` and `strings`). Remove exactly those, then run `go build ./...` again.
Expected: no output.

- [ ] **Step 7: Run the existing execution tests**

Run: `task test:api`
Expected: PASS — in particular `TestExecuteCell`, `TestExecuteCellLimitWithTrailingSemicolon`, and the permission/audit execution tests.

- [ ] **Step 8: Commit**

```bash
git add internal/api/cell_errors.go internal/api/cell_errors_test.go internal/api/execute_handlers.go
git commit -m "fix(api): report client-side read timeouts as abandoned queries"
```

---

## Part B — unnamed tuples

### Task 4: Scan unnamed tuples as positional arrays

**Files:**
- Modify: `internal/executor/clickhouse.go` (`chAllocDest`)
- Test: `internal/executor/clickhouse_array_test.go` (extend `TestChAllocDest`, add one test)

- [ ] **Step 1: Write the failing test**

In `internal/executor/clickhouse_array_test.go`, inside the `TestChAllocDest` case table, add these entries next to the existing `{"tuple", "Tuple(a Int64)", new(map[string]any)}` case:

```go
		{"named tuple stays a map", "Tuple(a UInt64, b String)", new(map[string]any)},
		{"unnamed tuple is positional", "Tuple(UInt64, UInt64, UUID)", new([]any)},
		{"nullable unnamed tuple is positional", "Nullable(Tuple(UInt64, UInt64, UUID))", ptrTo(new([]any))},
```

Then append a new test to the same file:

```go
// TestChExtractUnnamedTuple proves a positional tuple survives extraction: the
// driver serialises an unnamed tuple as an array, so the destination must hold
// one and the JSON value must be that array.
func TestChExtractUnnamedTuple(t *testing.T) {
	dest := chAllocDest("Tuple(UInt64, UInt64)")
	positional, ok := dest.(*[]any)
	require.True(t, ok, "unnamed tuple must scan into *[]any, got %T", dest)
	*positional = []any{uint64(1), uint64(2)}

	require.Equal(t, []any{uint64(1), uint64(2)}, chExtractValue(dest))
}
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `go test ./internal/executor/ -run 'TestChAllocDest|TestChExtractUnnamedTuple' -count=1`
Expected: FAIL — `unnamed tuple is positional` reports `*map[string]interface {}`.

- [ ] **Step 3: Branch on tuple element names**

In `internal/executor/clickhouse.go`, in the nullable branch of `chAllocDest`, replace:

```go
		case "Tuple":
			var v *map[string]any
			return &v
```

with:

```go
		case "Tuple":
			// Element names are optional in ClickHouse: a named tuple is
			// serialised as an object and an unnamed one positionally.
			// clickhouse-go refuses a map destination for the latter.
			if chTupleIsNamed(inner) {
				var v *map[string]any
				return &v
			}
			var v *[]any
			return &v
```

Then, in the non-nullable branch, replace:

```go
	case "Tuple":
		return new(map[string]any)
```

with:

```go
	case "Tuple":
		if chTupleIsNamed(inner) {
			return new(map[string]any)
		}
		return new([]any)
```

Leave the `Nested` cases alone: ClickHouse requires field names in a `Nested`
declaration, so there is no unnamed shape to handle.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `go test ./internal/executor/ -run 'TestChAllocDest|TestChExtractUnnamedTuple|TestChTupleIsNamed' -count=1`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add internal/executor/clickhouse.go internal/executor/clickhouse_array_test.go
git commit -m "fix(clickhouse): scan unnamed tuples as positional arrays"
```

---

### Task 5: Prove it against a real server

**Files:**
- Modify: `internal/executor/clickhouse_array_scan_test.go` (append)

- [ ] **Step 1: Write the failing test**

Append to `internal/executor/clickhouse_array_scan_test.go`:

```go
// Scalar tuples follow the same rule as tuple arrays: named elements become
// objects, unnamed elements become positional arrays. Before this, an unnamed
// tuple column failed at scan time with "cannot use maps for unnamed tuples,
// use slice", which made SELECT * unusable on tables that carry one.
func TestClickHouseScalarTupleExecute(t *testing.T) {
	e := testObjectArrayExecutor(t)

	cases := []struct {
		name  string
		query string
		want  string
	}{
		{
			"unnamed tuple scans as a positional array",
			"SELECT tuple(1, 2)",
			`[1,2]`,
		},
		{
			"named tuple scans as an object",
			"SELECT CAST(tuple(1, 'x') AS Tuple(a Int64, b String))",
			`{"a":1,"b":"x"}`,
		},
		{
			"unnamed tuple inside a table expression",
			"SELECT * FROM (SELECT tuple(1, 2) AS t) LIMIT 1",
			`[1,2]`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.want, executeFirstCellJSON(t, e, tc.query))
		})
	}
}
```

`testObjectArrayExecutor` skips when the local ClickHouse is unreachable, matching the other driver tests.

- [ ] **Step 2: Run it and confirm it fails without the fix**

Temporarily revert the two `chAllocDest` edits from Task 4 and run:

`go test ./internal/executor/ -run 'TestClickHouseScalarTupleExecute' -count=1`
Expected: FAIL (or SKIP when no local ClickHouse is reachable) with
`cannot use maps for unnamed tuples, use slice`.

Re-apply the Task 4 edits before continuing.

- [ ] **Step 3: Run it with the fix in place**

Run: `go test ./internal/executor/ -run 'TestClickHouseScalarTupleExecute' -count=1`
Expected: PASS when a local ClickHouse is reachable; SKIP otherwise.

- [ ] **Step 4: Verify the original symptom against a system table**

Run, with a local ClickHouse holding at least one part:

```bash
go test ./internal/executor/ -run 'TestClickHouseScalarTupleExecute' -count=1 -v
```

Then, manually, through the same executor path or the API:

```sql
SELECT * EXCEPT creation_tid, removal_tid FROM system.parts LIMIT 1;
```

Expected: rows returned. Before the fix, `SELECT *` failed on `creation_tid`, and
`SELECT * EXCEPT creation_tid` failed on `removal_tid`.

- [ ] **Step 5: Commit**

```bash
git add internal/executor/clickhouse_array_scan_test.go
git commit -m "test(clickhouse): cover scalar tuple scanning"
```

---

## Final verification

- [ ] **Run the whole suite**

```bash
task vet
task lint
task test
task test:web
```

Expected: all pass. `task test` brings up its disposable database and Redis.

- [ ] **Check the diff is exactly the two fixes**

```bash
git diff --stat origin/main...HEAD
```

Expected: `internal/executor/clickhouse.go`,
`internal/executor/clickhouse_read_timeout_test.go`,
`internal/executor/clickhouse_array_test.go`,
`internal/executor/clickhouse_array_scan_test.go`,
`internal/api/cell_errors.go`, `internal/api/cell_errors_test.go`,
`internal/api/execute_handlers.go`.

- [ ] **Open two pull requests**

Part A: Tasks 1–3, title
`fix(clickhouse): declare a query read budget and report abandoned queries honestly`.

Part B: Tasks 4–5, title
`fix(clickhouse): scan unnamed tuples as positional arrays`.

Each body states the symptom, the mechanism, the fix, and the tests that now
cover it — no environment names, hostnames or table sizes.
