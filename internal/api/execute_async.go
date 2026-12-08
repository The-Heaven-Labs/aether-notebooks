package api

import (
	"net/http"
	"strings"

	"github.com/google/uuid"
)

// preferAsync is the RFC 7240 preference that asks the server not to hold the
// response until a query finishes.
const preferAsync = "respond-async"

// executionIDHeader lets a caller name its own run. The caller registers the id
// before sending, so a result that arrives over the WebSocket just before the
// HTTP response is still attributable to that request.
const executionIDHeader = "X-Aether-Execution-Id"

// wantsAsyncResponse reports whether the request asked for respond-async. Prefer
// is a comma-separated preference list and parameters after ";" are ignored.
func wantsAsyncResponse(r *http.Request) bool {
	for _, value := range r.Header.Values("Prefer") {
		for _, part := range strings.Split(value, ",") {
			name := strings.TrimSpace(strings.SplitN(part, ";", 2)[0])
			if strings.EqualFold(name, preferAsync) {
				return true
			}
		}
	}
	return false
}

// requestExecutionID returns the caller's execution id when it is a well-formed
// UUID, otherwise a new one. It is a correlation label, never an authorization
// token: nothing is looked up by it.
func requestExecutionID(r *http.Request) string {
	if candidate := strings.TrimSpace(r.Header.Get(executionIDHeader)); candidate != "" {
		if _, err := uuid.Parse(candidate); err == nil {
			return candidate
		}
	}
	return uuid.NewString()
}
