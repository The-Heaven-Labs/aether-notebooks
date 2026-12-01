package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/the-heaven-labs/aether/internal/crypto"
)

// #308: providers signal a cut-off completion with finish_reason=length (the
// agent's output-token cap). Treating it as a finished answer made the agent
// look like it "just stopped"; the engine must continue instead.
func TestProcessMessage_ContinuesAfterOutputTruncation(t *testing.T) {
	db := setupEngineTestDB(t)
	orgID, userID := createEngineTestOrgAndUser(t, db)
	engine := newTestEngine(db)
	agentID := createTestAgentRow(t, db, orgID, userID, []string{})
	nbID := createTestNotebook(t, db, orgID, userID)
	sid := createTestSession(t, db, agentID, nbID, userID)
	masterKey := make([]byte, 32)

	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		resp := map[string]any{
			"id":    "chatcmpl-test",
			"model": "gpt-4",
			"choices": []map[string]any{{
				"message":       map[string]any{"role": "assistant", "content": "Part one"},
				"finish_reason": "length",
			}},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
		}
		if n > 1 {
			resp["choices"] = []map[string]any{{
				"message":       map[string]any{"role": "assistant", "content": " part two"},
				"finish_reason": "stop",
			}}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}))
	defer srv.Close()

	enc, _ := crypto.Encrypt([]byte("sk-test"), masterKey)
	engine.SetLLMClient(NewLLMClient(srv.URL, "gpt-4", enc, map[string]any{}, nil, nil))
	engine.pool = db.Pool
	engine.session = NewSessionStore(db.Pool, nil)

	text, _, _, _, _, err := engine.ProcessMessage(context.Background(), sid, "hello", nil, nil, masterKey, nil, nil, nil, nil, nil, nil)
	if err != nil {
		t.Fatalf("ProcessMessage: %v", err)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("expected the engine to continue after truncation (2 LLM calls), got %d", got)
	}
	if text != "Part one part two" {
		t.Fatalf("truncated response was not stitched together: %q", text)
	}

	var content string
	if err := db.Pool.QueryRow(context.Background(),
		`SELECT content FROM agent_messages WHERE session_id=$1 AND role='assistant' ORDER BY created_at DESC LIMIT 1`,
		sid).Scan(&content); err != nil {
		t.Fatalf("read persisted message: %v", err)
	}
	if !strings.Contains(content, "Part one part two") {
		t.Fatalf("persisted message should hold the whole answer, got %q", content)
	}
}
