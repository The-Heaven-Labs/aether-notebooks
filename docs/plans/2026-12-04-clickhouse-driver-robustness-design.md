# ClickHouse Driver Robustness — Design

**Status:** proposed
**Scope:** `internal/executor/clickhouse.go`, `internal/api` error mapping
**Related:** `2026-12-04-async-cell-execution-design.md` (independent change, same driver surface)

---

## 1. Context

Aether executes user SQL through `clickhouse-go/v2` against connectors that carry
their own execution limits. Two properties of that path are currently untrue, and
both surface as confusing failures rather than as the thing that actually went
wrong:

1. A connector with `timeout_seconds = 0` (documented in the UI as
   "0 = unlimited") is silently capped by a transport deadline the platform never
   declared.
2. A query that selects an unnamed `Tuple` column fails at scan time, so
   `SELECT *` over several ordinary system tables is unusable.

Neither is a data or permissions problem: both are platform behaviour, and both
are fixable inside the driver layer without touching query semantics, deployment
topology, or connector configuration.

---

## 2. Problem A — "unlimited" is not unlimited

### Mechanism

`chOptions` builds every executor connection and sets only `DialTimeout` (the
warehouse provisioner opens its own short-lived DDL connection in
`internal/api/warehouse_sync.go`, which keeps the driver default and is out of
scope here):

```go
opts := &clickhouse.Options{
	Addr:        []string{fmt.Sprintf("%s:%d", cfg.Host, port)},
	Auth:        clickhouse.Auth{...},
	Protocol:    clickhouse.Native,
	DialTimeout: clickHouseConnectTimeout,
}
```

`DialTimeout` covers dialling **and** the native handshake (that is what
`clickHouseConnectTimeout` documents: idle managed services can take minutes to
wake). It does not cover query reads.

`clickhouse-go` has a second, independent budget: `Options.ReadTimeout`,
defaulting to **5 minutes**. `startReadWriteTimeout` is called once at the top of
each result-read phase — the wait for the first block, and the packet loop — and
cleared when the phase ends:

```go
func (c *connect) startReadWriteTimeout(ctx context.Context) error {
	err := c.conn.SetReadDeadline(time.Now().Add(c.readTimeout))
	...
	// context level deadlines override configured read timeout
	if deadline, ok := ctx.Deadline(); ok {
		return c.conn.SetDeadline(deadline)
	}
	return nil
}
```

Consequences:

- When the connector timeout is `> 0`, the execution context carries a deadline
  and the driver honours it. Fine.
- When the connector timeout is `0`, the execution context has no deadline, so
  the driver's 5-minute read deadline is the only limit. Any query whose result
  phase takes longer than that is abandoned **client-side**, whether or not it
  was streaming rows at the time.

The server does not learn about it immediately: it notices only the next time it
writes to the socket, then records
`Code: 236 … Client has dropped the connection, cancel the query`. So the
server-side log blames the client, the client-side log blames the network, and
the user gets:

```
rows: query processing: failed to read packet from <addr>:9440 (conn_id=N):
read: read tcp <client>:<port>-><addr>:9440: i/o timeout
```

Legitimate long queries exist and are common: a scan-and-aggregate over a large
append-only table can run for minutes before emitting a result block. Under the
current code those queries are unanswerable through the notebook — the user is
told the network broke, while the work keeps running and burning a warehouse
slot.

### Why the deadline is not a query budget

`ReadTimeout` bounds the **result-read phase**, not the query. It starts when the
driver begins reading the response and covers that phase end to end, so it cuts
a streaming query and a silent one alike; what it does not cover is the time the
server spends working before it starts returning blocks. That makes it the wrong
knob for "how long may this query run" — that is connector `timeout_seconds`, a
context deadline — and setting it per connector would both conflate two budgets
and, because the pool fingerprint does not include the timeout, leave stale
deadlines on pooled connections.

---

## 3. Problem B — unnamed tuples cannot be scanned

### Mechanism

`chAllocDest` picks a Go scan destination from the column's ClickHouse type
string. For any tuple it returns a map:

```go
case "Tuple":
	return new(map[string]any)
```

But tuple element names are optional in ClickHouse. `clickhouse-go` serialises a
**named** tuple as a JSON-like object and an **unnamed** tuple as a positional
array; it refuses to decode an unnamed tuple into a map:

```
converting Tuple(UInt64, UInt64, UUID) to map[string]interface {} is unsupported.
cannot use maps for unnamed tuples, use slice
```

The array path already knows this. `chArrayObjectDest` consults
`chTupleIsNamed` and returns `new([]map[string]any)` for named element types and
`new([][]any)` for unnamed ones:

```go
case strings.HasPrefix(inner, "Tuple(") || strings.HasPrefix(inner, "Nested("):
	if chTupleIsNamed(inner) {
		return new([]map[string]any)
	}
	return new([][]any)
```

The scalar tuple case never received the same treatment.

### Blast radius

Any `SELECT *` (or explicit selection) over a table that carries an unnamed tuple
column fails at scan time, which includes several `system` tables users
reasonably reach for while exploring a warehouse:

| table | column(s) |
|---|---|
| `system.parts` | `creation_tid`, `removal_tid` — `Tuple(UInt64, UInt64, UUID)` |
| `system.dropped_tables_parts` | `creation_tid`, `removal_tid` |
| `system.query_log` | `transaction_id` |
| `system.filesystem_cache_log` | `file_segment_range`, `total_requested_range` |

The failure also poisons `SELECT * EXCEPT <first_tuple>`: the second tuple column
fails next, which makes the obvious workaround look broken too.

---

## 4. Design — Problem A

### 4.1 Declare the read budget as a ceiling

Add a package-level budget and pass it to the driver:

```go
// clickHouseQueryReadTimeout is the maximum time the client waits for bytes
// from the server during a query.
var clickHouseQueryReadTimeout = 30 * time.Minute
```

```go
opts := &clickhouse.Options{
	...
	DialTimeout: clickHouseConnectTimeout,
	ReadTimeout: clickHouseQueryReadTimeout,
}
```

Why a ceiling rather than a per-connector value:

- **It preserves the existing contract.** `timeout_seconds > 0` already becomes a
  context deadline, and the driver lets a context deadline override
  `ReadTimeout`. Connector timeouts keep working exactly as before and stay
  shorter than the ceiling.
- **It keeps the connection pool honest.** `ConnPool` keys entries by
  `(endpoint, user)` and fingerprints only credential-affecting fields (host,
  port, user, password, database, SSL mode). Deriving `ReadTimeout` from
  `timeout_seconds` would therefore go undetected when a timeout is edited: the
  pooled connection would keep the old deadline until eviction. A constant has
  no such staleness.
- **It matches the transport.** The HTTP layer already grants long-running cell
  responses a 30-minute write deadline. Two different ceilings for the same run
  is what produced the confusion; one ceiling is defensible.
- **It is honest.** "No query timeout" now means "no query timeout", bounded only
  by the platform's own long-running ceiling — which is a documented, observable
  number instead of a library default nobody declared.

The value is a `var` rather than a `const` only so tests can shrink it, matching
`clickHouseConnectTimeout`.

### 4.2 Classify the failure so users are told the truth

Add:

```go
// IsClickHouseReadTimeout reports whether err is the driver's result-read
// deadline firing: the client spent its budget for reading a result set and
// abandoned one the server may still be producing. The deadline is armed once
// per read phase, so it can fire while rows are still streaming — it does not
// mean the wire went quiet. It is not a query timeout — a connector timeout or
// context deadline surfaces as context.DeadlineExceeded instead. Connect-phase
// failures are excluded before the structural checks.
func IsClickHouseReadTimeout(err error) bool
```

Detection is structural first (`errors.Is(err, os.ErrDeadlineExceeded)`, then
`net.Error.Timeout()`), with the driver's message as a fallback — the same shape
as the existing `IsClickHouseAccessDenied`. `context.DeadlineExceeded` is
excluded before those checks: it satisfies `net.Error` with `Timeout() == true`,
so without the exclusion a query or connector deadline would be misreported as a
socket read timeout. The same rule excludes connect-phase failures, which share
the timeout text but describe a query that was never sent. It is only meaningful
on **query** errors. Connect and handshake failures on the unmanaged path go
through `writeOpenQueryError` and are never reclassified; on managed pooled
connections, dialling and the handshake happen inside the first `Execute`, so
those failures do reach the query path and are excluded explicitly (`handshake:`,
`dial tcp`, `connection refused`) before the structural checks.

The API error mapping moves into one testable function so the synchronous
handler, the asynchronous completion path, and future callers cannot drift:

```go
type cellErrorOutcome struct {
	Message   string
	Cancelled bool
	Status    int
}

func classifyCellError(err error) cellErrorOutcome
```

Rules, in order:

1. cancelled (`context.Canceled`, `"context canceled"`, `"cancelled"`) →
   `"Query cancelled"`, `Cancelled: true`, status 422.
2. deadline (`context.DeadlineExceeded`, `"context deadline exceeded"`) →
   `"Query timed out"`, status 422.
3. read timeout (`IsClickHouseReadTimeout`) → a message that says the run
   exceeded the platform's transport budget for reading a result set and may
   still be executing server-side, and suggests narrowing the query or
   splitting it, status 422.
4. otherwise the driver message passes through; access-denied upgrades the
   status to 403 unless the run was cancelled.

Ordering matters: a driver read timeout must not be swallowed by the
`"cancelled"` substring check, and the raw `i/o timeout` text must never reach
the user unchanged.

### 4.3 Alternatives considered

| Alternative | Why not |
|---|---|
| Wrap every execution in a 30-minute context and keep the driver default | Does not help: a 5-minute silent window still trips first. It also converts every long query into a hard failure instead of a transport guard. |
| Expose `ReadTimeout` per connector | Conflates two budgets, churns pooled connections on every connector edit, and still needs a ceiling. |
| Detect the timeout only in the UI | The persisted cell output and the API response would still carry a misleading network error. |
| Retry automatically after a read timeout | The server is still executing the original query; a retry doubles warehouse load. |

---

## 5. Design — Problem B

Mirror the array path in the scalar `Tuple` case, for both the nullable and the
non-nullable branch:

```go
case "Tuple":
	if chTupleInnerIsNamed(inner) {
		return new(map[string]any)   // objects
	}
	return new([]any)                // positional arrays
}
```

The helper exists because `chTupleIsNamed` expects the full `Tuple(...)` type,
while `chAllocDest` holds only the element list; wrapping the inner text back
into a type keeps the check unambiguous at parameterised element types.

No change is needed in `chExtractValue`: `*[]any` and `**[]any` are already
handled, and the reflect fallback covers deeper slice shapes once the array path
produces them.

`Nested` is left as `new([]map[string]any)`: ClickHouse requires field names in a
`Nested` declaration, so the unnamed case does not exist there.

### Alternatives considered

| Alternative | Why not |
|---|---|
| Scan every tuple into `any` and let the driver decide | The driver's behaviour for an `any` destination is not part of its documented contract across versions; it would replace a deterministic type mapping with an assumption. |
| Require users to call `toJSONString()` | Pushes a driver limitation onto every user and breaks `SELECT *`. |
| Hide tuple columns from `SELECT *` | Corrupts the result set silently; worse than failing. |
| Reject unnamed tuples with a clear error | Still leaves `SELECT *` unusable on system tables; the driver can represent them, so the platform should too. |

---

## 6. Compatibility and risk

- **Read budget.** No API change. Connectors with `timeout_seconds > 0` behave
  identically (their context deadline is shorter and still wins). Connectors with
  `0` gain the ability to run past five minutes of result-read time, bounded at
  30.
  Server-side resource use is unchanged — the query was already running there.
- **Error text.** Two new user-facing strings replace a raw driver error. No
  client parses the message; the HTTP status is unchanged (422).
- **Tuple scanning.** Strictly widens what scans successfully. Named tuples keep
  their map shape, so existing JSON output is byte-identical. Unnamed tuples now
  return positional arrays, matching what a JSON export of the same query
  produces.
- **Pooling.** The new driver option is constant, so `credentialFingerprint` and
  pool keys are untouched.

---

## 7. Testing strategy

- Unit (no database): the read budget is set on the driver options and is at
  least 30 minutes; `IsClickHouseReadTimeout` accepts wrapped `net.OpError`
  deadlines and the driver message, and rejects cancellation and server
  exceptions; `classifyCellError` produces the four outcomes above;
  `chAllocDest` returns `[]any` for unnamed tuples (nullable and not) and keeps
  `map[string]any` for named ones; `chExtractValue` round-trips a positional
  tuple.
- Integration (skipped when no local ClickHouse): `SELECT tuple(1, 2)` scans as
  `[1,2]` (unnamed) and `CAST(tuple(1,'x') AS Tuple(a Int64, b String))` scans as
  `{"a":1,"b":"x"}` (named), through the real executor, proving the destination
  is what the driver accepts.
- Regression: the full API suite must stay green — the synchronous execute path
  is refactored by the companion change and by `classifyCellError`, so its
  behaviour is the guardrail.

---

## 8. Out of scope

- Changing any connector's configured timeout.
- A query-level cost guard (row/byte ceilings, admission control) — a separate
  design that belongs to the warehouse layer, not the driver.
- Retrying or resuming abandoned queries.
- Rendering tuples as JSON objects when unnamed (positional arrays are correct
  and match the server's own JSON export).
