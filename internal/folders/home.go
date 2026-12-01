// Package folders holds folder helpers shared by the HTTP API and the agent
// tool layer (the agent package cannot import internal/api without a cycle).
package folders

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Querier is the subset of pgx used by the helpers here; both *pgxpool.Pool and
// *pgxpool.Conn satisfy it.
type Querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// EnsureHome returns the user's home folder in orgID, creating it (and its
// full-access ACL entry) when the user has none. The folder is named after the
// user's email, matching registration and onboarding.
func EnsureHome(ctx context.Context, q Querier, orgID, userID string) (string, error) {
	var id string
	err := q.QueryRow(ctx,
		`SELECT id FROM folders
		 WHERE org_id = $1 AND owner_id = $2 AND is_home = true AND deleted_at IS NULL
		 ORDER BY created_at LIMIT 1`,
		orgID, userID,
	).Scan(&id)
	if err == nil {
		return id, nil
	}
	if err != pgx.ErrNoRows {
		return "", fmt.Errorf("check home folder: %w", err)
	}

	var email string
	if err := q.QueryRow(ctx, `SELECT email FROM users WHERE id = $1`, userID).Scan(&email); err != nil {
		return "", fmt.Errorf("get user email: %w", err)
	}

	if err := q.QueryRow(ctx,
		`INSERT INTO folders (org_id, name, is_home, owner_id, created_by)
		 VALUES ($1, $2, true, $3, $3)
		 RETURNING id`,
		orgID, email, userID,
	).Scan(&id); err != nil {
		return "", fmt.Errorf("create home folder: %w", err)
	}

	if _, err := q.Exec(ctx,
		`INSERT INTO acl_entries (org_id, resource_type, resource_id, subject_type, subject_id, actions)
		 VALUES ($1, 'folder', $2::uuid, 'user', $3, ARRAY['view','create','edit','manage','delete'])
		 ON CONFLICT (resource_type, resource_id, subject_type, subject_id) DO NOTHING`,
		orgID, id, userID,
	); err != nil {
		return "", fmt.Errorf("seed home folder ACL: %w", err)
	}
	return id, nil
}
