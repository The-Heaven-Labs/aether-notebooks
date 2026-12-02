package models

import (
	"time"
)

type ModelConfig struct {
	ID              string  `json:"id"`
	OrgID           string  `json:"org_id"`
	Name            string  `json:"name"`
	Provider        string  `json:"provider"`
	BaseURL         string  `json:"base_url"`
	Model           string  `json:"model"`
	APIKeyEncrypted []byte  `json:"-"`
	APIKeyEnvVar    *string `json:"-"`
	DefaultParams   JSONMap `json:"default_params"`
	// CustomHeaders may hold sensitive values (names listed in CustomHeaderSecrets) stored as enc:v1: ciphertext; they must be redacted with headers.RedactSecrets before serialization.
	// CustomHeaderSecrets names the headers whose values are sensitive and stored as ciphertext.
	CustomHeaders          JSONMap   `json:"custom_headers,omitempty"`
	CustomHeaderSecrets    []string  `json:"custom_header_secrets,omitempty"`
	ContextWindow          int       `json:"context_window"`
	PricePerInputToken     float64   `json:"price_per_input_token"`
	PricePerOutputToken    float64   `json:"price_per_output_token"`
	PricePerCacheReadToken float64   `json:"price_per_cache_read_token"`
	FolderID               *string   `json:"folder_id,omitempty"`
	CreatedBy              string    `json:"created_by"`
	CreatedAt              time.Time `json:"created_at"`
	UpdatedAt              time.Time `json:"updated_at"`
}

type Skill struct {
	ID           string    `json:"id"`
	OrgID        string    `json:"org_id"`
	Name         string    `json:"name"`
	Description  string    `json:"description,omitempty"`
	SystemPrompt string    `json:"system_prompt,omitempty"`
	FolderID     *string   `json:"folder_id,omitempty"`
	CreatedBy    string    `json:"created_by"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

type MCPServerOrg struct {
	ID      string   `json:"id"`
	OrgID   string   `json:"org_id"`
	Name    string   `json:"name"`
	Type    string   `json:"type"`
	Command string   `json:"command"`
	Args    []string `json:"args,omitempty"`
	// Headers may hold sensitive values (names listed in HeaderSecrets) stored as enc:v1: ciphertext; they must be redacted with headers.RedactSecrets before serialization.
	// HeaderSecrets names the headers whose values are sensitive and stored as ciphertext.
	Headers       JSONMap   `json:"headers,omitempty"`
	HeaderSecrets []string  `json:"header_secrets,omitempty"`
	CreatedBy     string    `json:"created_by"`
	CreatedAt     time.Time `json:"created_at"`
	UpdatedAt     time.Time `json:"updated_at"`
}

type ToolType string

const (
	ToolTypeBuiltin  ToolType = "builtin"
	ToolTypeWebhook  ToolType = "webhook"
	ToolTypeSQLQuery ToolType = "sql_query"
)

type Tool struct {
	ID                  string    `json:"id"`
	OrgID               string    `json:"org_id"`
	Name                string    `json:"name"`
	Description         string    `json:"description"`
	Type                ToolType  `json:"type"`
	Schema              JSONMap   `json:"schema"`
	Config              JSONMap   `json:"config"`
	RequireConfirmation bool      `json:"require_confirmation"`
	FolderID            *string   `json:"folder_id,omitempty"`
	CreatedBy           string    `json:"created_by"`
	CreatedAt           time.Time `json:"created_at"`
	UpdatedAt           time.Time `json:"updated_at"`
}

type Agent struct {
	ID                    string         `json:"id"`
	OrgID                 string         `json:"org_id"`
	Name                  string         `json:"name"`
	Description           string         `json:"description,omitempty"`
	ModelConfigID         *string        `json:"model_config_id,omitempty"`
	SubagentModelConfigID *string        `json:"subagent_model_config_id,omitempty"`
	FallbackModelConfigID *string        `json:"fallback_model_config_id,omitempty"`
	SystemPrompt          string         `json:"system_prompt,omitempty"`
	SkillIDs              []string       `json:"skill_ids"`
	Skills                []Skill        `json:"skills,omitempty"`
	MCPServerIDs          []string       `json:"mcp_server_ids"`
	MCPServers            []MCPServerOrg `json:"mcp_servers"`
	ToolIDs               []string       `json:"tool_ids,omitempty"`
	// Deprecated: UI-only legacy field, no longer read by the engine.
	AllBuiltinTools   bool      `json:"all_builtin_tools,omitempty"`
	Tools             []Tool    `json:"tools,omitempty"`
	ModelConfigParams JSONMap   `json:"model_config_params,omitempty"`
	FolderID          *string   `json:"folder_id,omitempty"`
	MaxTurns          *int      `json:"max_turns,omitempty"`
	ReasoningEffort   string    `json:"reasoning_effort,omitempty"`
	MaxSubAgents      int       `json:"max_subagents,omitempty"`
	MaxSubagentTurns  int       `json:"max_subagent_turns,omitempty"`
	CreatedBy         string    `json:"created_by"`
	CreatedAt         time.Time `json:"created_at"`
	UpdatedAt         time.Time `json:"updated_at"`
}

type AgentSession struct {
	ID                  string     `json:"id"`
	AgentID             string     `json:"agent_id"`
	NotebookID          string     `json:"notebook_id"`
	UserID              string     `json:"user_id"`
	MaxTurns            int        `json:"max_turns"`
	Title               *string    `json:"title,omitempty"`
	EndedAt             *time.Time `json:"ended_at,omitempty"`
	CreatedAt           time.Time  `json:"created_at"`
	ContextTokens       int64      `json:"context_tokens"`
	ContextWindow       int        `json:"context_window"`
	TotalInput          int64      `json:"total_input"`
	TotalOutput         int64      `json:"total_output"`
	TotalReasoning      int64      `json:"total_reasoning"`
	TotalCacheRead      int64      `json:"total_cache_read"`
	TotalModelCalls     int        `json:"total_model_calls"`
	TotalSubagentInput  int64      `json:"total_subagent_input"`
	TotalSubagentOutput int64      `json:"total_subagent_output"`
	// OwnerEmail is the session owner's email, populated by the session GET
	// endpoint so shared viewers can render who owns the session.
	OwnerEmail string `json:"owner_email,omitempty"`
	// Shared reports whether the calling user is not the session owner. It is
	// request-relative and only set by the session GET endpoint.
	Shared bool `json:"shared"`
	// CanEdit reports whether the calling user may modify the session (owner
	// or admin mode). It is request-relative and only set by the session GET
	// endpoint.
	CanEdit bool `json:"can_edit"`
	// ShareWithNotebookViewers mirrors the session's inherit flag so the GET
	// body is self-sufficient for viewers.
	ShareWithNotebookViewers bool `json:"share_with_notebook_viewers"`
	// AdminMode is a per-session transient flag derived from the X-AETHER-Admin-Mode
	// header at session creation / WebSocket connection time. It is not persisted.
	AdminMode bool `json:"admin_mode,omitempty"`
	// AutoApproveTools makes the engine resolve tool_confirm_required itself
	// instead of waiting on a client, so headless/API sessions don't hang.
	AutoApproveTools bool `json:"auto_approve_tools,omitempty"`
	// AutoAnswerQuestions makes the engine resolve ask_question itself instead
	// of waiting on a client. It reports that no interactive user is reachable
	// rather than choosing an option on the user's behalf.
	AutoAnswerQuestions bool `json:"auto_answer_questions,omitempty"`
}

// SessionUsage is a compaction-aware snapshot of a session's token accounting.
type SessionUsage struct {
	Input          int64 `json:"input"`
	Output         int64 `json:"output"`
	Reasoning      int64 `json:"reasoning"`
	CacheRead      int64 `json:"cache_read"`
	ModelCalls     int   `json:"model_calls"`
	SubagentInput  int64 `json:"subagent_input"`
	SubagentOutput int64 `json:"subagent_output"`
	ContextTokens  int64 `json:"context_tokens"`
	ContextWindow  int   `json:"context_window"`
}

type ToolCall struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	Arguments  any     `json:"arguments"`
	Result     any     `json:"result,omitempty"`
	Error      *string `json:"error,omitempty"`
	DurationMs int     `json:"duration_ms,omitempty"`
}

type AgentMessage struct {
	ID               string     `json:"id"`
	SessionID        string     `json:"session_id"`
	Role             string     `json:"role"`
	Content          string     `json:"content,omitempty"`
	ToolCallID       *string    `json:"tool_call_id,omitempty"`
	ToolCalls        []ToolCall `json:"tool_calls,omitempty"`
	ReasoningContent string     `json:"reasoning_content,omitempty"`
	TokensInput      int        `json:"tokens_input,omitempty"`
	TokensOutput     int        `json:"tokens_output,omitempty"`
	TokensReasoning  int        `json:"tokens_reasoning,omitempty"`
	TokensDirect     int        `json:"tokens_direct,omitempty"`
	TokensAfter      *int       `json:"tokens_after,omitempty"`
	KeptCount        *int       `json:"kept_count,omitempty"`
	ModelCalls       int        `json:"model_calls,omitempty"`
	DurationMs       int        `json:"duration_ms,omitempty"`
	ImageIDs         []string   `json:"image_ids,omitempty"`
	CreatedAt        time.Time  `json:"created_at"`
}

type SubagentTask struct {
	ID              string     `json:"id"`
	ParentSessionID string     `json:"parent_session_id"`
	ParentMessageID *string    `json:"parent_message_id,omitempty"`
	AgentID         *string    `json:"agent_id,omitempty"`
	Goal            string     `json:"goal"`
	Context         JSONMap    `json:"context,omitempty"`
	Status          string     `json:"status"`
	Result          JSONMap    `json:"result,omitempty"`
	TokensInput     int        `json:"tokens_input,omitempty"`
	TokensOutput    int        `json:"tokens_output,omitempty"`
	CreatedAt       time.Time  `json:"created_at"`
	CompletedAt     *time.Time `json:"completed_at,omitempty"`
}

type AgentStatsDaily struct {
	Date          string `json:"date"`
	AgentID       string `json:"agent_id"`
	UserID        string `json:"user_id"`
	SessionsCount int    `json:"sessions_count"`
	MessagesCount int    `json:"messages_count"`
	TokensInput   int64  `json:"tokens_input"`
	TokensOutput  int64  `json:"tokens_output"`
}

type AgentVersion struct {
	ID            string    `json:"id"`
	AgentID       string    `json:"agent_id"`
	Version       int       `json:"version"`
	Name          *string   `json:"name,omitempty"`
	Description   *string   `json:"description,omitempty"`
	SystemPrompt  *string   `json:"system_prompt,omitempty"`
	SkillIDs      []string  `json:"skill_ids,omitempty"`
	ModelConfigID *string   `json:"model_config_id,omitempty"`
	ChangedBy     string    `json:"changed_by"`
	ChangeReason  string    `json:"change_reason,omitempty"`
	CreatedAt     time.Time `json:"created_at"`
}

type JSONMap map[string]any
