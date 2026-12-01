package api_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// #326: reasoning effort is configurable per agent and validated.
func TestAgentReasoningEffort(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, fmt.Sprintf("reasoning-%d@example.com", time.Now().UnixNano()), "Reasoning Org")

	do := func(method, path string, body any) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(method, path, bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec
	}

	rec := do("POST", "/api/v1/agents", map[string]any{
		"name":             "Analyst",
		"system_prompt":    "be helpful",
		"reasoning_effort": "high",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create agent: expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	var created struct {
		ID string `json:"id"`
	}
	json.NewDecoder(rec.Body).Decode(&created)

	getEffort := func() string {
		rec := do("GET", "/api/v1/agents/"+created.ID, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("get agent: expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		var agent struct {
			ReasoningEffort string `json:"reasoning_effort"`
		}
		json.NewDecoder(rec.Body).Decode(&agent)
		return agent.ReasoningEffort
	}

	if got := getEffort(); got != "high" {
		t.Fatalf("expected reasoning_effort=high after create, got %q", got)
	}

	if rec := do("PUT", "/api/v1/agents/"+created.ID, map[string]any{"reasoning_effort": "low"}); rec.Code != http.StatusOK {
		t.Fatalf("update effort: expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if got := getEffort(); got != "low" {
		t.Fatalf("expected reasoning_effort=low after update, got %q", got)
	}

	// Omitting the field preserves it.
	if rec := do("PUT", "/api/v1/agents/"+created.ID, map[string]any{"description": "updated"}); rec.Code != http.StatusOK {
		t.Fatalf("update without effort: expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if got := getEffort(); got != "low" {
		t.Fatalf("omitting reasoning_effort must preserve it, got %q", got)
	}

	// An explicit empty value clears it back to the model default.
	if rec := do("PUT", "/api/v1/agents/"+created.ID, map[string]any{"reasoning_effort": ""}); rec.Code != http.StatusOK {
		t.Fatalf("clear effort: expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if got := getEffort(); got != "" {
		t.Fatalf("expected an empty effort after clearing, got %q", got)
	}

	if rec := do("PUT", "/api/v1/agents/"+created.ID, map[string]any{"reasoning_effort": "extreme"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid effort: expected 400, got %d: %s", rec.Code, rec.Body.String())
	}
}
