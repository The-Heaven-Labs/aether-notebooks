package api

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/the-heaven-labs/aether/internal/crypto"
	"github.com/the-heaven-labs/aether/internal/models"
)

// seedDemoConnector runs the sample-connector seeder, honoring the test seam.
// Production callers all go through here so a failed seed is observable in one
// place; a nil override runs the real ensureDemoConnector.
func (s *Server) seedDemoConnector(ctx context.Context, q querier, orgID string) (string, error) {
	if s.demoSeeder != nil {
		return s.demoSeeder(ctx, orgID)
	}
	return s.ensureDemoConnector(ctx, q, orgID)
}

// ensureDemoConnector makes sure the org has exactly one built-in sample
// connector and that every member can use it. Safe to call on every request:
// the partial unique index arbitrates and the ACL upsert is idempotent. The
// upsert resurrects a soft-deleted row in place (the index covers trashed
// rows), so a second demo can never exist and a later restore cannot collide.
func (s *Server) ensureDemoConnector(ctx context.Context, q querier, orgID string) (string, error) {
	cfg, _ := json.Marshal(map[string]string{"dataset": "aether_retail_v1"})
	encrypted, err := crypto.Encrypt(cfg, s.masterKey)
	if err != nil {
		return "", err
	}

	var id string
	var stored []byte
	err = q.QueryRow(ctx,
		`INSERT INTO connectors (org_id, name, type, config_encrypted, is_demo, max_rows, timeout_seconds)
		 VALUES ($1, 'Sample data', $2, $3, true, 1000, 30)
		 ON CONFLICT (org_id) WHERE is_demo
		 DO UPDATE SET deleted_at = NULL
		 RETURNING id, config_encrypted`,
		orgID, string(models.ConnectorDemo), encrypted,
	).Scan(&id, &stored)
	if err != nil {
		return "", err
	}
	// A master-key rotation (or a corrupted row) leaves the stored ciphertext
	// undecryptable, which makes the demo unusable and uneditable. Rewrite it
	// only when that is the case — never on every call, which would rewrite
	// every org's row on every boot.
	if _, decErr := crypto.Decrypt(stored, s.masterKey); decErr != nil {
		if _, err := q.Exec(ctx,
			`UPDATE connectors SET config_encrypted = $1 WHERE id = $2`, encrypted, id); err != nil {
			return "", err
		}
		slog.Info("demo connector config re-encrypted", "org_id", orgID, "connector_id", id)
	}

	// The ACL upsert below is an INSERT … SELECT over the Everyone group, so a
	// missing group would silently grant nothing. Ensure the group first: this
	// also heals veteran orgs and orgs created by a path that forgot it.
	if _, err := q.Exec(ctx,
		`INSERT INTO groups (org_id, name, source) VALUES ($1, 'Everyone', 'system')
		 ON CONFLICT (org_id, name) DO NOTHING`, orgID); err != nil {
		return "", err
	}

	// DO NOTHING, not DO UPDATE: this row is the initial grant, and an admin's
	// later ACL edit is authoritative — every subsequent seed must leave it
	// alone. No group_members backfill is needed on sibling rows: permission
	// resolution (callerGroupIDsQ in permissions.go) appends the org's
	// Everyone group for every caller regardless of membership.
	if _, err := q.Exec(ctx,
		`INSERT INTO acl_entries (org_id, resource_type, resource_id, subject_type, subject_id, actions)
		 SELECT $1, 'connector', $2::uuid, 'group', g.id, ARRAY['view','use']
		   FROM groups g WHERE g.org_id = $1 AND g.name = 'Everyone'
		 ON CONFLICT (resource_type, resource_id, subject_type, subject_id)
		 DO NOTHING`,
		orgID, id,
	); err != nil {
		return "", err
	}
	return id, nil
}

// connectorIsDemo reports whether id is orgID's built-in sample connector.
// A missing row is not an error (the callers keep their own 404 semantics), and
// a malformed id short-circuits before Postgres raises 22P02 so callers keep
// their prior 4xx status instead of a 500.
func (s *Server) connectorIsDemo(ctx context.Context, id, orgID string) (bool, error) {
	if !isValidUUID(id) {
		return false, nil
	}
	var isDemo bool
	err := s.db.Pool.QueryRow(ctx,
		`SELECT is_demo FROM connectors WHERE id = $1 AND org_id = $2`,
		id, orgID).Scan(&isDemo)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return isDemo, nil
}

// BackfillDemoConnectors seeds the sample connector for every organization
// that predates this release. Called once at startup; failures are logged and
// never block the server.
func (s *Server) BackfillDemoConnectors(ctx context.Context) {
	rows, err := s.db.Pool.Query(ctx, `SELECT id FROM orgs`)
	if err != nil {
		slog.Warn("demo connector backfill: list orgs", "error", err)
		return
	}
	var orgIDs []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			slog.Warn("demo connector backfill: scan org", "error", err)
			continue
		}
		orgIDs = append(orgIDs, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		slog.Warn("demo connector backfill: iterate orgs", "error", err)
	}
	for _, orgID := range orgIDs {
		if _, err := s.ensureDemoConnector(ctx, s.db.Pool, orgID); err != nil {
			slog.Warn("demo connector backfill failed", "org_id", orgID, "error", err)
		}
	}
}
