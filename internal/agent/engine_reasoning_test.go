package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/the-heaven-labs/aether/internal/crypto"
)

// #326: an agent may pin a reasoning effort; a per-chat override must still win.
func TestProcessMessage_UsesAgentReasoningEffortDefault(t *testing.T) {
	db := setupEngineTestDB(t)
	orgID, userID := createEngineTestOrgAndUser(t, db)
	engine := newTestEngine(db)
	masterKey := make([]byte, 32)

	var mu sync.Mutex
	var seen []any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		seen = append(seen, body["reasoning_effort"])
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{
				"message":       map[string]any{"role": "assistant", "content": "ok"},
				"finish_reason": "stop",
			}},
			"usage": map[string]any{"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
		})
	}))
	defer srv.Close()

	enc, _ := crypto.Encrypt([]byte("sk-test"), masterKey)
	mcID := uuid.New().String()
	if _, err := db.Pool.Exec(context.Background(), `
		INSERT INTO model_configs (id, org_id, name, provider, base_url, model, api_key_encrypted, default_params, context_window, created_by, created_at, updated_at)
		VALUES ($1,$2,'ReasoningModel','openai',$3,'gpt-4',$4,'{}'::jsonb,128000,$5,NOW(),NOW())
	`, mcID, orgID, srv.URL, enc, userID); err != nil {
		t.Fatalf("create model config: %v", err)
	}

	agentID := uuid.New().String()
	if _, err := db.Pool.Exec(context.Background(), `
		INSERT INTO agents (id, org_id, name, description, system_prompt, skill_ids, tool_ids, folder_id, max_turns, model_config_id, reasoning_effort, created_by, created_at, updated_at)
		VALUES ($1,$2,'ReasoningAgent','','you are helpful','{}','{}',NULL,10,$3,'high',$4,NOW(),NOW())
	`, agentID, orgID, mcID, userID); err != nil {
		t.Fatalf("create agent: %v", err)
	}
	if _, err := db.Pool.Exec(context.Background(), `
		INSERT INTO acl_entries (org_id, resource_type, resource_id, subject_type, subject_id, actions)
		VALUES ($1,'agent',$2,'user',$3, ARRAY['view','edit','delete']) ON CONFLICT DO NOTHING
	`, orgID, agentID, userID); err != nil {
		t.Fatalf("acl: %v", err)
	}
	nbID := createTestNotebook(t, db, orgID, userID)
	sid := createTestSession(t, db, agentID, nbID, userID)
	engine.pool = db.Pool
	engine.session = NewSessionStore(db.Pool, nil)
	engine.SetLLMClient(NewLLMClient(srv.URL, "gpt-4", enc, map[string]any{}, nil, nil))

	if _, _, _, _, _, err := engine.ProcessMessage(context.Background(), sid, "hello", nil, nil, masterKey, nil, nil, nil, nil, nil, nil); err != nil {
		t.Fatalf("ProcessMessage: %v", err)
	}

	hasEffort := func(want string) bool {
		mu.Lock()
		defer mu.Unlock()
		for _, value := range seen {
			if value == want {
				return true
			}
		}
		return false
	}
	if !hasEffort("high") {
		t.Fatalf("expected the agent's reasoning_effort=high to be sent, got %v", seen)
	}

	// A per-chat selection overrides the agent default. Title generation may
	// run asynchronously, so look for the effort rather than a call index.
	engine.SetReasoningEffort(sid, "low")
	if _, _, _, _, _, err := engine.ProcessMessage(context.Background(), sid, "again", nil, nil, masterKey, nil, nil, nil, nil, nil, nil); err != nil {
		t.Fatalf("ProcessMessage: %v", err)
	}
	if !hasEffort("low") {
		t.Fatalf("expected the per-chat override to win, got %v", seen)
	}
}
