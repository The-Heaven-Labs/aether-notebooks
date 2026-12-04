package api

import (
	"net/http/httptest"
	"testing"
)

// TestWantsAsyncResponse pins the Prefer parsing: RFC 7240 allows a
// comma-separated preference list, parameters after ";", and a repeated header.
func TestWantsAsyncResponse(t *testing.T) {
	tests := []struct {
		name   string
		values []string
		want   bool
	}{
		{name: "no header", values: nil, want: false},
		{name: "bare preference", values: []string{"respond-async"}, want: true},
		{name: "with parameters", values: []string{"respond-async; foo=bar"}, want: true},
		{name: "surrounding whitespace", values: []string{"  respond-async ; wait=5"}, want: true},
		{name: "mixed case", values: []string{"Respond-Async"}, want: true},
		{name: "upper case", values: []string{"RESPOND-ASYNC"}, want: true},
		{name: "other preference only", values: []string{"return=minimal"}, want: false},
		{name: "preference second in a list", values: []string{"return=minimal, respond-async"}, want: true},
		{name: "second header value", values: []string{"return=minimal", "respond-async"}, want: true},
		{name: "two values without the preference", values: []string{"return=minimal", "wait=5"}, want: false},
		{name: "empty value", values: []string{""}, want: false},
		{name: "prefix of the preference", values: []string{"respond-asyncx"}, want: false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest("POST", "/", nil)
			for _, value := range tt.values {
				req.Header.Add("Prefer", value)
			}
			if got := wantsAsyncResponse(req); got != tt.want {
				t.Fatalf("wantsAsyncResponse(%q) = %v, want %v", tt.values, got, tt.want)
			}
		})
	}
}
