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

// #326: an agent's reasoning effort must be one the selected model declares.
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

	newModel := func(name string, options []string) string {
		rec := do("POST", "/api/v1/model-configs", map[string]any{
			"name":           name,
			"provider":       "openai",
			"base_url":       "https://api.example.test/v1",
			"model":          "gpt-4",
			"api_key":        "sk-test",
			"default_params": map[string]any{"reasoning_effort_options": options},
		})
		if rec.Code != http.StatusCreated {
			t.Fatalf("create model config: expected 201, got %d: %s", rec.Code, rec.Body.String())
		}
		var created struct {
			ID string `json:"id"`
		}
		json.NewDecoder(rec.Body).Decode(&created)
		return created.ID
	}

	modelID := newModel("Reasoning Model", []string{"low", "medium", "high"})
	plainModelID := newModel("Plain Model", nil)

	createAgent := func(body map[string]any) *httptest.ResponseRecorder {
		body["name"] = "Analyst"
		body["system_prompt"] = "be helpful"
		return do("POST", "/api/v1/agents", body)
	}

	rec := createAgent(map[string]any{"model_config_id": modelID, "reasoning_effort": "high"})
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

	// A value the model does not declare is rejected.
	if rec := do("PUT", "/api/v1/agents/"+created.ID, map[string]any{"reasoning_effort": "minimal"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("undeclared effort: expected 400, got %d: %s", rec.Code, rec.Body.String())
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

	// A model that declares no options supports no explicit effort.
	if rec := createAgent(map[string]any{"model_config_id": plainModelID, "reasoning_effort": "high"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("model without options: expected 400, got %d: %s", rec.Code, rec.Body.String())
	}
	// An agent without a model cannot pin one either.
	if rec := createAgent(map[string]any{"reasoning_effort": "high"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("agent without model: expected 400, got %d: %s", rec.Code, rec.Body.String())
	}
}
