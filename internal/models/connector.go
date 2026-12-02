package models

import (
	"encoding/json"
	"time"
)

type Connector struct {
	ID             string          `json:"id"`
	OrgID          string          `json:"org_id"`
	Name           string          `json:"name"`
	Type           ConnectorType   `json:"type"`
	Config         json.RawMessage `json:"config" swaggertype:"object"`
	MaxRows        int             `json:"max_rows"`
	TimeoutSeconds int             `json:"timeout_seconds"`
	IsDefault      bool            `json:"is_default"`
	FolderID       *string         `json:"folder_id,omitempty"`
	WarehouseID    *string         `json:"warehouse_id,omitempty"`
	TableAllowlist []string        `json:"table_allowlist,omitempty"`
	TableDenylist  []string        `json:"table_denylist,omitempty"`
	// IsDemo marks the org's built-in sample connector (type "demo"). It is
	// hidden from management surfaces, pickers, search, and trash; the tour
	// layer and the starter notebook reach it deliberately.
	IsDemo bool `json:"is_demo,omitempty"`

	CreatedAt time.Time  `json:"created_at"`
	UpdatedAt time.Time  `json:"updated_at"`
	DeletedAt *time.Time `json:"deleted_at,omitempty"`

	// Connector health timeline (D6): status is derived by comparing
	// last_failure_at with last_success_at; last_error carries the most recent
	// connection-level failure message.
	LastSuccessAt *time.Time `json:"last_success_at,omitempty"`
	LastFailureAt *time.Time `json:"last_failure_at,omitempty"`
	LastError     string     `json:"last_error,omitempty"`
}

type ConnectorType string

const (
	ConnectorPostgres   ConnectorType = "postgres"
	ConnectorClickHouse ConnectorType = "clickhouse"
	ConnectorOpenSearch ConnectorType = "opensearch"
	ConnectorDatabricks ConnectorType = "databricks"
	// ConnectorDemo is the built-in sample dataset. It is seeded per org and
	// cannot be created through the API.
	ConnectorDemo ConnectorType = "demo"
)

type ConnectorConfig struct {
	Host     string `json:"host"`
	Port     int    `json:"port"`
	User     string `json:"user"`
	Password string `json:"password"`
	Database string `json:"database"`
	SSLMode  string `json:"ssl_mode,omitempty"`
}
