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
		require.Contains(t, out.Message, "exceeded the platform's transport budget")
		require.Contains(t, out.Message, "may still be executing")
		require.Equal(t, http.StatusUnprocessableEntity, out.Status)
	})

	t.Run("access denied is forbidden", func(t *testing.T) {
		out := classifyCellError(errors.New(
			"Code: 497. DB::Exception: default: Not enough privileges. (ACCESS_DENIED)",
		))
		require.Equal(t, http.StatusForbidden, out.Status)
	})

	t.Run("cancelled and access denied stays a cancellation", func(t *testing.T) {
		out := classifyCellError(errors.New(
			"cancelled: Code: 497. DB::Exception: Not enough privileges. (ACCESS_DENIED)",
		))
		require.True(t, out.Cancelled)
		require.Equal(t, "Query cancelled", out.Message)
		require.Equal(t, http.StatusUnprocessableEntity, out.Status)
	})

	t.Run("message-only cancellation", func(t *testing.T) {
		out := classifyCellError(errors.New("query cancelled by user"))
		require.True(t, out.Cancelled)
		require.Equal(t, "Query cancelled", out.Message)
	})

	t.Run("other driver errors pass through", func(t *testing.T) {
		out := classifyCellError(errors.New("Code: 60. DB::Exception: Unknown table"))
		require.Equal(t, "Code: 60. DB::Exception: Unknown table", out.Message)
		require.Equal(t, http.StatusUnprocessableEntity, out.Status)
	})
}
