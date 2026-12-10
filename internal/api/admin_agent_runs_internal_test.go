package api

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// TestAdminStopOutcome pins the stop response/audit decision. The finding it
// guards: a stop this pod applied locally (cancelled > 0) used to answer 503
// with no audit row when the durable write failed, hiding a real stop from the
// audit log — and an applied local stop must also report "cancelling" instead
// of "not_running".
func TestAdminStopOutcome(t *testing.T) {
	cases := []struct {
		name      string
		cancelled int
		delivered bool
		active    int
		wantState string
		wantAudit bool
	}{
		{"active run and delivered stop", 0, true, 1, "cancelling", true},
		{"local cancel despite failed delivery", 1, false, 0, "cancelling", true},
		{"local cancel while another replica holds the run", 1, true, 1, "cancelling", true},
		{"nothing to stop", 0, true, 0, "not_running", false},
		{"failed delivery with no local cancel", 0, false, 3, "not_running", false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			state, audit := adminStopOutcome(tc.cancelled, tc.delivered, tc.active)
			require.Equal(t, tc.wantState, state)
			require.Equal(t, tc.wantAudit, audit)
		})
	}
}
