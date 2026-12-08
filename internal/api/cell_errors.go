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
// place cell-execution errors are interpreted, so the synchronous response, the
// persisted cell output and the WebSocket broadcast cannot diverge. Dashboard
// queries and agent tools still classify separately; adopting this outcome there
// is a follow-up. err must be non-nil.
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
		// The driver's result-read deadline fired. The raw text ("failed to
		// read packet ... i/o timeout") reads like a network outage, so say
		// what happened and that the work may continue.
		out.Message = "Query aborted: the run exceeded the platform's transport budget for reading a result set and the client disconnected. The database may still be executing it; narrow the query or split it into smaller runs."
	}

	if !out.Cancelled && executor.IsClickHouseAccessDenied(err) {
		// A per-user warehouse identity hitting an ungranted table is an
		// authorization failure, not an unprocessable query.
		out.Status = http.StatusForbidden
	}
	return out
}
