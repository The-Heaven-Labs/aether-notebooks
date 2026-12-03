package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/the-heaven-labs/aether/internal/audit"
	"github.com/the-heaven-labs/aether/internal/chaccess"
)

// warehouseGrantJSON is the API representation of a warehouse_table_grants
// row. SubjectName/SubjectEmail are denormalized so the admin matrix can label
// subjects without a second lookup; the stored grant carries only the
// canonical subject UUID (or "everyone").
type warehouseGrantJSON struct {
	ID           string    `json:"id"`
	OrgID        string    `json:"org_id"`
	WarehouseID  string    `json:"warehouse_id"`
	SubjectType  string    `json:"subject_type"`
	SubjectID    string    `json:"subject_id"`
	SubjectName  string    `json:"subject_name,omitempty"`
	SubjectEmail string    `json:"subject_email,omitempty"`
	Database     string    `json:"database"`
	Table        string    `json:"table"`
	CreatedBy    *string   `json:"created_by"`
	CreatedAt    time.Time `json:"created_at"`
}

// warehouseGrantCreateJSON is the POST response: the created (or pre-existing,
// for an idempotent replay) grant plus an advisory warning when the subject
// cannot use any of the warehouse's services yet. The grant is still saved;
// warning is a state report, not an error.
type warehouseGrantCreateJSON struct {
	warehouseGrantJSON
	Warning string `json:"warning,omitempty"`
}

// warehouseEffectiveTableJSON is one table in a subject's effective union.
type warehouseEffectiveTableJSON struct {
	Database string `json:"database"`
	Table    string `json:"table"`
}

// warehouseEffectiveServiceJSON is one service the subject may execute on.
// Preferred mirrors the stored routing preference; it is false for every
// service when no preference is set.
type warehouseEffectiveServiceJSON struct {
	ConnectorID string `json:"connector_id"`
	Name        string `json:"name"`
	Preferred   bool   `json:"preferred"`
}

// warehouseEffectiveAccessJSON answers "what can this subject touch in this
// warehouse": the union of direct, group, and everyone table grants, the
// ClickHouse identity names the sync worker uses for this subject, and the
// services the subject may route to. CHUser/CHRoles are emitted only when the
// grant union is non-empty, matching chaccess.Compute's provisioning
// condition; a direct-grants-only subject has no CHRoles. PreferredConnectorID
// is null unless the stored preference still names an allowed service.
type warehouseEffectiveAccessJSON struct {
	UserID               string                          `json:"user_id"`
	WarehouseID          string                          `json:"warehouse_id"`
	CHUser               string                          `json:"ch_user,omitempty"`
	CHRoles              []string                        `json:"ch_roles,omitempty"`
	Tables               []warehouseEffectiveTableJSON   `json:"tables"`
	Services             []warehouseEffectiveServiceJSON `json:"services"`
	PreferredConnectorID *string                         `json:"preferred_connector_id"`
}

const warehouseGrantSelect = `
	SELECT wtg.id, wtg.org_id, wtg.warehouse_id, wtg.subject_type, wtg.subject_id,
	       COALESCE(u.name, g.name, '') AS subject_name,
	       COALESCE(u.email, '') AS subject_email,
	       wtg.database_name, wtg.table_name, wtg.created_by, wtg.created_at
	FROM warehouse_table_grants wtg
	LEFT JOIN users u ON wtg.subject_type = 'user' AND u.id::text = wtg.subject_id
	LEFT JOIN groups g ON wtg.subject_type = 'group' AND g.id::text = wtg.subject_id`

// maxWarehouseGrantRows bounds the grant list response. A warehouse with more
// explicit grants than this is far outside expected use, and the UI cannot
// render more anyway.
const maxWarehouseGrantRows = 1000

// warehouseGrantListSelect lists real and staged grants in one snapshot: real
// rows first (kind_rank 0), then staged pending rows (kind_rank 1), under one
// shared row cap. A single UNION ALL read avoids both the torn two-query view
// (a grant being materialized can fall between the real and pending queries)
// and a combined response larger than the cap. Staged columns are synthesized
// exactly like scanPendingWarehouseGrant: subject_type pending_user, and the
// email as subject_id, subject_name, and subject_email.
const warehouseGrantListSelect = `
	SELECT id, org_id, warehouse_id, subject_type, subject_id, subject_name, subject_email,
	       database_name, table_name, created_by, created_at, kind_rank
	FROM (
		SELECT wtg.id, wtg.org_id, wtg.warehouse_id, wtg.subject_type, wtg.subject_id,
		       COALESCE(u.name, g.name, '') AS subject_name,
		       COALESCE(u.email, '') AS subject_email,
		       wtg.database_name, wtg.table_name, wtg.created_by, wtg.created_at,
		       0 AS kind_rank
		FROM warehouse_table_grants wtg
		LEFT JOIN users u ON wtg.subject_type = 'user' AND u.id::text = wtg.subject_id
		LEFT JOIN groups g ON wtg.subject_type = 'group' AND g.id::text = wtg.subject_id
		WHERE wtg.warehouse_id = $1 AND wtg.org_id = $2
		UNION ALL
		SELECT pgt.id, pgt.org_id, pgt.warehouse_id, 'pending_user', pgt.email,
		       pgt.email, pgt.email, pgt.database_name, pgt.table_name,
		       pgt.created_by, pgt.created_at, 1 AS kind_rank
		FROM pending_warehouse_table_grants pgt
		WHERE pgt.warehouse_id = $1 AND pgt.org_id = $2
	) grants
	ORDER BY kind_rank ASC, subject_type ASC, subject_id ASC,
	         database_name ASC, table_name ASC
	LIMIT $3`

// grantValidationError marks a request that must be rejected with 400. Any
// other error from the same helpers is a database failure and maps to 500.
type grantValidationError struct{ msg string }

func (e *grantValidationError) Error() string { return e.msg }

func invalidGrant(format string, args ...any) error {
	return &grantValidationError{msg: fmt.Sprintf(format, args...)}
}

// writeGrantValidationError maps a subject/name validation failure to a 400
// and anything else to a 500.
func writeGrantValidationError(w http.ResponseWriter, err error) {
	var invalid *grantValidationError
	if errors.As(err, &invalid) {
		writeError(w, http.StatusBadRequest, invalid.msg)
		return
	}
	writeError(w, http.StatusInternalServerError, "failed to validate grant")
}

// validateGrantSubject canonicalizes a grant subject and verifies it belongs
// to the warehouse's org: "user" must be an org member, "group" must be an org
// group, "everyone" carries the fixed canonical ID, and "pending_user" is an
// email staged for a not-yet-registered person (validated and lowercased, no
// membership check — the row is keyed by email until the person joins).
// subject_id is stored as text with no foreign key, so this validation is the
// only thing keeping a grant from naming a subject in another org.
//
// The org's "Everyone" group is rejected as a group subject: permissions.go
// treats it as an implicit membership for every member while chaccess.Compute
// only grants it to materialized group_members rows, so a grant spelled that
// way would provision only part of the audience it names. The canonical
// spelling of that audience is subject_type "everyone".
func (s *Server) validateGrantSubject(ctx context.Context, orgID, subjectType, subjectID string) (string, error) {
	switch subjectType {
	case "everyone":
		if subjectID != "" && subjectID != "everyone" {
			return "", invalidGrant(`subject_id must be "everyone" for subject_type everyone`)
		}
		return "everyone", nil
	case "user":
		parsed, err := uuid.Parse(subjectID)
		if err != nil {
			return "", invalidGrant("subject_id must be a UUID for subject_type user")
		}
		var member bool
		if err := s.db.Pool.QueryRow(ctx,
			`SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2)`,
			orgID, parsed.String()).Scan(&member); err != nil {
			return "", fmt.Errorf("check org membership: %w", err)
		}
		if !member {
			return "", invalidGrant("subject user is not a member of this organization")
		}
		return parsed.String(), nil
	case "group":
		parsed, err := uuid.Parse(subjectID)
		if err != nil {
			return "", invalidGrant("subject_id must be a UUID for subject_type group")
		}
		isEveryone, err := s.isEveryoneGroup(ctx, parsed.String(), orgID)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", invalidGrant("subject group does not belong to this organization")
		}
		if err != nil {
			return "", fmt.Errorf("check group: %w", err)
		}
		if isEveryone {
			return "", invalidGrant(`subject_type "group" cannot target the "Everyone" group — use subject_type "everyone" for all members`)
		}
		return parsed.String(), nil
	case "pending_user":
		email, ok := normalizePendingEmail(subjectID)
		if !ok {
			return "", invalidGrant("subject_id must be an email for subject_type pending_user")
		}
		return email, nil
	default:
		return "", invalidGrant("subject_type must be one of user, group, everyone, pending_user")
	}
}

// validateGrantObjectNames rejects database/table names outside the ClickHouse
// catalog charset, which also rejects every wildcard spelling (`*`, `db.*`,
// `events*`). Validation goes through chaccess.QuoteObjectIdent so the
// handler and the sync worker agree on exactly which names are representable.
func validateGrantObjectNames(database, table string) error {
	if database == "" {
		return invalidGrant("database is required")
	}
	if table == "" {
		return invalidGrant("table is required")
	}
	if _, err := chaccess.QuoteObjectIdent(database); err != nil {
		return invalidGrant("invalid database name %q: wildcards and unsupported characters are not allowed", database)
	}
	if _, err := chaccess.QuoteObjectIdent(table); err != nil {
		return invalidGrant("invalid table name %q: wildcards and unsupported characters are not allowed", table)
	}
	return nil
}

// isForeignKeyViolation reports a SQLSTATE 23503 error. A grant write whose
// warehouse vanished between the handler's existence check and the INSERT
// fails its composite FK instead of inserting; callers map it to 404.
func isForeignKeyViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23503"
}

// labelWarehouseGrantSubject fills a real grant's denormalized subject label:
// the fixed audience name for everyone, and the canonical ID when the subject
// row was deleted.
func labelWarehouseGrantSubject(g *warehouseGrantJSON) {
	if g.SubjectType == "everyone" {
		g.SubjectName = "Everyone"
	} else if g.SubjectName == "" {
		// The subject row may have been deleted; the canonical UUID is still
		// the only accurate label.
		g.SubjectName = g.SubjectID
	}
}

func scanWarehouseGrant(row pgx.Row) (warehouseGrantJSON, error) {
	var g warehouseGrantJSON
	err := row.Scan(&g.ID, &g.OrgID, &g.WarehouseID, &g.SubjectType, &g.SubjectID,
		&g.SubjectName, &g.SubjectEmail, &g.Database, &g.Table, &g.CreatedBy, &g.CreatedAt)
	if err != nil {
		return g, err
	}
	labelWarehouseGrantSubject(&g)
	return g, nil
}

// scanWarehouseGrantListRow scans one warehouseGrantListSelect row. Staged rows
// are already synthesized by the query; real rows get the same subject
// labeling scanWarehouseGrant applies.
func scanWarehouseGrantListRow(row pgx.Row) (warehouseGrantJSON, error) {
	var (
		g        warehouseGrantJSON
		kindRank int
	)
	err := row.Scan(&g.ID, &g.OrgID, &g.WarehouseID, &g.SubjectType, &g.SubjectID,
		&g.SubjectName, &g.SubjectEmail, &g.Database, &g.Table, &g.CreatedBy, &g.CreatedAt, &kindRank)
	if err != nil {
		return g, err
	}
	if kindRank == 0 {
		labelWarehouseGrantSubject(&g)
	}
	return g, nil
}

// loadWarehouseGrant returns one grant scoped to its org. pgx.ErrNoRows is
// returned unwrapped so callers can map it to 404.
func (s *Server) loadWarehouseGrant(ctx context.Context, orgID, grantID string) (warehouseGrantJSON, error) {
	return scanWarehouseGrant(s.db.Pool.QueryRow(ctx,
		warehouseGrantSelect+` WHERE wtg.id = $1 AND wtg.org_id = $2`, grantID, orgID))
}

// pendingWarehouseGrantSelect loads staged grants; the email is synthesized as
// the subject_id and subject_email and labeled as the subject name.
const pendingWarehouseGrantSelect = `
	SELECT id, org_id, warehouse_id, email, database_name, table_name, created_by, created_at
	FROM pending_warehouse_table_grants`

// scanPendingWarehouseGrant maps a staged row onto the API representation with
// subject_type "pending_user".
func scanPendingWarehouseGrant(row pgx.Row) (warehouseGrantJSON, error) {
	var (
		g         warehouseGrantJSON
		email     string
		createdBy *string
	)
	err := row.Scan(&g.ID, &g.OrgID, &g.WarehouseID, &email, &g.Database, &g.Table, &createdBy, &g.CreatedAt)
	if err != nil {
		return g, err
	}
	g.SubjectType = "pending_user"
	g.SubjectID = email
	g.SubjectName = email
	g.SubjectEmail = email
	g.CreatedBy = createdBy
	return g, nil
}

// loadPendingWarehouseGrant returns one staged grant scoped to its org.
func (s *Server) loadPendingWarehouseGrant(ctx context.Context, orgID, grantID string) (warehouseGrantJSON, error) {
	return scanPendingWarehouseGrant(s.db.Pool.QueryRow(ctx,
		pendingWarehouseGrantSelect+` WHERE id = $1 AND org_id = $2`, grantID, orgID))
}

// errPendingGrantVanished reports a staged-insert conflict whose row vanished
// before the fallback lookup — a concurrent join materialized it or an admin
// deleted it. Callers retry the pending resolution once instead of 404ing.
var errPendingGrantVanished = errors.New("pending grant conflict vanished")

// stagePendingWarehouseGrant inserts one staged grant for email and returns the
// staged row plus whether this call created it (an idempotent replay returns
// the existing row with false). A conflict whose row vanished before the
// fallback lookup reports errPendingGrantVanished so the caller can retry;
// FK violations and other database errors are returned unwrapped for the
// caller to map.
func (s *Server) stagePendingWarehouseGrant(ctx context.Context, orgID, warehouseID, email, database, table, createdBy string) (warehouseGrantJSON, bool, error) {
	var grantID string
	err := s.db.Pool.QueryRow(ctx, `
		INSERT INTO pending_warehouse_table_grants
			(org_id, warehouse_id, email, database_name, table_name, created_by)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (warehouse_id, lower(email), database_name, table_name) DO NOTHING
		RETURNING id`,
		orgID, warehouseID, email, database, table, createdBy).Scan(&grantID)
	inserted := false
	switch {
	case err == nil:
		inserted = true
	case errors.Is(err, pgx.ErrNoRows):
		// Idempotent replay: return the staged grant that already exists.
		err = s.db.Pool.QueryRow(ctx, `
			SELECT id FROM pending_warehouse_table_grants
			WHERE warehouse_id = $1 AND org_id = $2 AND lower(email) = $3
			  AND database_name = $4 AND table_name = $5`,
			warehouseID, orgID, email, database, table).Scan(&grantID)
		if errors.Is(err, pgx.ErrNoRows) {
			return warehouseGrantJSON{}, false, errPendingGrantVanished
		}
	}
	if err != nil {
		return warehouseGrantJSON{}, false, err
	}
	grant, err := s.loadPendingWarehouseGrant(ctx, orgID, grantID)
	return grant, inserted, err
}

// loadWarehouseFromPath parses the warehouse path value, loads it scoped
// to the caller's org, and writes the matching error response. It reports
// false when the handler must stop.
func (s *Server) loadWarehouseFromPath(w http.ResponseWriter, r *http.Request, orgID string) (uuid.UUID, bool) {
	warehouseUUID, ok := parsePathUUID(r.PathValue("id"))
	if !ok {
		writeError(w, http.StatusNotFound, "warehouse not found")
		return uuid.UUID{}, false
	}
	_, err := s.loadWarehouseForOrg(r.Context(), orgID, warehouseUUID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "warehouse not found")
		return uuid.UUID{}, false
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return uuid.UUID{}, false
	}
	return warehouseUUID, true
}

// @Summary List warehouse table grants
// @Description List the table grants configured for a warehouse
// @Tags warehouses
// @Produce json
// @Param id path string true "Warehouse ID"
// @Success 200 {array} object
// @Failure 404 {object} map[string]string
// @Security BearerAuth
// @Router /warehouses/{id}/grants [get]
func (s *Server) handleListWarehouseGrants(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	ctx := r.Context()

	warehouseUUID, ok := s.loadWarehouseFromPath(w, r, claims.OrgID)
	if !ok {
		return
	}

	rows, err := s.db.Pool.Query(ctx, warehouseGrantListSelect,
		warehouseUUID.String(), claims.OrgID, maxWarehouseGrantRows)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer rows.Close()

	grants := []warehouseGrantJSON{}
	for rows.Next() {
		g, err := scanWarehouseGrantListRow(rows)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "scan failed")
			return
		}
		grants = append(grants, g)
	}
	if err := rows.Err(); err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}

	writeJSON(w, http.StatusOK, grants)
}

// createWarehouseGrantRequest: database/table are ClickHouse catalog object
// names; subject_id is required for user/group and ignored for everyone.
type createWarehouseGrantRequest struct {
	SubjectType string `json:"subject_type"`
	SubjectID   string `json:"subject_id"`
	Database    string `json:"database"`
	Table       string `json:"table"`
}

// grantInsertQuerier is the subset of *pgxpool.Pool and pgx.Tx that the real
// grant insert needs, so the direct path and the conversion transaction share
// one insert.
type grantInsertQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// insertWarehouseGrant inserts a real grant idempotently. inserted reports
// whether this call created the row; a replay conflict returns the existing
// row's id with false. pgx.ErrNoRows is returned when a replay conflict's row
// vanished (a concurrent delete), and FK violations are returned unwrapped,
// so callers can map both to 404.
func insertWarehouseGrant(ctx context.Context, q grantInsertQuerier, orgID, warehouseID, subjectType, subjectID, database, table, createdBy string) (string, bool, error) {
	var grantID string
	err := q.QueryRow(ctx, `
		INSERT INTO warehouse_table_grants
			(org_id, warehouse_id, subject_type, subject_id, database_name, table_name, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT (warehouse_id, subject_type, subject_id, database_name, table_name) DO NOTHING
		RETURNING id`,
		orgID, warehouseID, subjectType, subjectID, database, table, createdBy).Scan(&grantID)
	switch {
	case err == nil:
		return grantID, true, nil
	case errors.Is(err, pgx.ErrNoRows):
		// Idempotent replay: return the grant that already exists. A missing
		// row here means a concurrent delete won the race.
		err = q.QueryRow(ctx, `
			SELECT id FROM warehouse_table_grants
			WHERE warehouse_id = $1 AND org_id = $2 AND subject_type = $3
			  AND subject_id = $4 AND database_name = $5 AND table_name = $6`,
			warehouseID, orgID, subjectType, subjectID, database, table).Scan(&grantID)
		return grantID, false, err
	}
	return "", false, err
}

// @Summary Grant tables to a warehouse subject
// @Description Create a table grant for a user, group, everyone, or pending_user in a warehouse. A pending_user subject is an email staged for a not-yet-registered person; an email that already belongs to an org member becomes a user grant. Replayed duplicates are idempotent and return the existing grant.
// @Tags warehouses
// @Accept json
// @Produce json
// @Param id path string true "Warehouse ID"
// @Param request body object true "Grant subject and table"
// @Success 201 {object} object
// @Success 200 {object} object "Grant already existed"
// @Failure 400 {object} map[string]string
// @Failure 404 {object} map[string]string
// @Security BearerAuth
// @Router /warehouses/{id}/grants [post]
func (s *Server) handleCreateWarehouseGrant(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	ctx := r.Context()

	warehouseUUID, ok := s.loadWarehouseFromPath(w, r, claims.OrgID)
	if !ok {
		return
	}

	var req createWarehouseGrantRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if err := validateGrantObjectNames(req.Database, req.Table); err != nil {
		writeGrantValidationError(w, err)
		return
	}
	if !chaccess.IsGrantableObject(req.Database, req.Table) {
		writeError(w, http.StatusBadRequest, "table cannot be granted by the warehouse provisioner")
		return
	}
	subjectID, err := s.validateGrantSubject(ctx, claims.OrgID, req.SubjectType, req.SubjectID)
	if err != nil {
		writeGrantValidationError(w, err)
		return
	}

	// converted reports that a pending_user request resolved to an existing org
	// member and must be created as a real user grant below.
	converted := false
	pendingEmail := ""
	if req.SubjectType == "pending_user" {
		pendingEmail = subjectID

		// Pending subjects are staged in their own table: they cannot connect
		// yet by construction, so the service-access warning is suppressed,
		// and the staging write changes no ClickHouse desired state, so no
		// sync is enqueued. The insert is idempotent like the real-grant path.
		//
		// An email that already belongs to an org member becomes a real user
		// grant instead of a staged row that could never materialize (they
		// have already appeared in the org), mirroring
		// handleAddPendingGroupMembers and the ACL pending path; the
		// conversion re-runs validateGrantSubject's user semantics on the
		// resolved member. The membership lookup and the staged insert race a
		// concurrent join, so a staged conflict whose row vanished before the
		// fallback lookup retries the resolution once — it then converts or
		// stages anew instead of 404ing.
		//
		// Residual race class (deliberate trade-off): a staging write can
		// still commit after a join's materializer snapshot; it stays visible
		// as pending_user and self-heals the next time an admin converts a
		// grant for that email (the conversion transaction re-runs the
		// materializer).
		for attempt := 0; attempt < 2; attempt++ {
			var memberID string
			memberErr := s.db.Pool.QueryRow(ctx, `
				SELECT u.id FROM users u
				JOIN org_members om ON om.user_id = u.id AND om.org_id = $1
				WHERE lower(u.email) = $2
				LIMIT 1`, claims.OrgID, pendingEmail).Scan(&memberID)
			if memberErr != nil && !errors.Is(memberErr, pgx.ErrNoRows) {
				writeError(w, http.StatusInternalServerError, "failed to resolve pending email")
				return
			}
			if memberErr == nil {
				req.SubjectType = "user"
				subjectID, err = s.validateGrantSubject(ctx, claims.OrgID, "user", memberID)
				if err != nil {
					writeGrantValidationError(w, err)
					return
				}
				converted = true
				break
			}

			grant, inserted, stageErr := s.stagePendingWarehouseGrant(ctx, claims.OrgID,
				warehouseUUID.String(), pendingEmail, req.Database, req.Table, claims.UserID)
			if errors.Is(stageErr, errPendingGrantVanished) && attempt == 0 {
				continue
			}
			if stageErr != nil {
				if isForeignKeyViolation(stageErr) {
					writeError(w, http.StatusNotFound, "warehouse not found")
					return
				}
				writeError(w, http.StatusInternalServerError, "failed to create grant")
				return
			}

			status := http.StatusOK
			if inserted {
				status = http.StatusCreated
				s.audit.Log(ctx, audit.Entry{
					OrgID: claims.OrgID, UserID: claims.UserID,
					Action: "warehouse.grant.create", ResourceType: "warehouse", ResourceID: warehouseUUID.String(),
					Metadata: map[string]any{
						"grant_id":     grant.ID,
						"subject_type": "pending_user",
						"subject_id":   pendingEmail,
						"database":     req.Database,
						"table":        req.Table,
						"pending":      true,
					},
				})
			}
			writeJSON(w, status, warehouseGrantCreateJSON{warehouseGrantJSON: grant})
			return
		}
	}

	inserted := false
	var grantID string
	if converted {
		// The conversion transaction re-runs the join-time materializer so any
		// staged rows for the email — a staging write that raced the membership
		// lookup above, or rows a concurrent join left behind — are consumed
		// into real grants instead of staying stranded as pending_user. The
		// real grant is written in the same transaction; the sync enqueue and
		// audit below run only after it commits.
		tx, txErr := s.db.Pool.Begin(ctx)
		if txErr != nil {
			writeError(w, http.StatusInternalServerError, "failed to create grant")
			return
		}
		defer tx.Rollback(ctx)
		s.applyPendingAccess(ctx, tx, claims.OrgID, subjectID, pendingEmail)
		grantID, inserted, err = insertWarehouseGrant(ctx, tx, claims.OrgID, warehouseUUID.String(),
			req.SubjectType, subjectID, req.Database, req.Table, claims.UserID)
		if err == nil {
			err = tx.Commit(ctx)
		}
	} else {
		grantID, inserted, err = insertWarehouseGrant(ctx, s.db.Pool, claims.OrgID, warehouseUUID.String(),
			req.SubjectType, subjectID, req.Database, req.Table, claims.UserID)
	}
	if isForeignKeyViolation(err) || errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "warehouse not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create grant")
		return
	}

	grant, err := s.loadWarehouseGrant(ctx, claims.OrgID, grantID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load grant")
		return
	}

	// The warning describes current state, so it is computed on replays too:
	// a subject whose service access was granted after the table grant no
	// longer needs the warning. It is advisory only; a failed lookup never
	// fails a committed grant.
	var warning string
	if hasAccess, accessErr := s.subjectHasServiceAccess(ctx, claims.OrgID, warehouseUUID, req.SubjectType, subjectID); accessErr != nil {
		slog.Warn("warehouse grant service-access warning check failed",
			"warehouse_id", warehouseUUID.String(), "error", accessErr)
	} else if !hasAccess {
		warning = "no_service_access"
	}

	status := http.StatusOK
	if inserted {
		status = http.StatusCreated
		s.enqueueWarehouseSync(warehouseUUID)
		s.audit.Log(ctx, audit.Entry{
			OrgID: claims.OrgID, UserID: claims.UserID,
			Action: "warehouse.grant.create", ResourceType: "warehouse", ResourceID: warehouseUUID.String(),
			Metadata: map[string]any{
				"grant_id":     grantID,
				"subject_type": req.SubjectType,
				"subject_id":   subjectID,
				"database":     req.Database,
				"table":        req.Table,
			},
		})
	}

	writeJSON(w, status, warehouseGrantCreateJSON{warehouseGrantJSON: grant, Warning: warning})
}

// @Summary Delete a warehouse table grant
// @Description Delete one table grant from a warehouse
// @Tags warehouses
// @Produce json
// @Param id path string true "Warehouse ID"
// @Param grant_id path string true "Grant ID"
// @Success 204
// @Failure 404 {object} map[string]string
// @Security BearerAuth
// @Router /warehouses/{id}/grants/{grant_id} [delete]
func (s *Server) handleDeleteWarehouseGrant(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	ctx := r.Context()

	warehouseUUID, ok := s.loadWarehouseFromPath(w, r, claims.OrgID)
	if !ok {
		return
	}
	grantUUID, ok := parsePathUUID(r.PathValue("grant_id"))
	if !ok {
		writeError(w, http.StatusNotFound, "grant not found")
		return
	}

	var subjectType, subjectID, database, table string
	pending := false
	err := s.db.Pool.QueryRow(ctx, `
		DELETE FROM warehouse_table_grants
		WHERE id = $1 AND warehouse_id = $2 AND org_id = $3
		RETURNING subject_type, subject_id, database_name, table_name`,
		grantUUID.String(), warehouseUUID.String(), claims.OrgID).
		Scan(&subjectType, &subjectID, &database, &table)
	if errors.Is(err, pgx.ErrNoRows) {
		// The ID may name a staged pending grant instead.
		err = s.db.Pool.QueryRow(ctx, `
			DELETE FROM pending_warehouse_table_grants
			WHERE id = $1 AND warehouse_id = $2 AND org_id = $3
			RETURNING email, database_name, table_name`,
			grantUUID.String(), warehouseUUID.String(), claims.OrgID).
			Scan(&subjectID, &database, &table)
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "grant not found")
			return
		}
		subjectType = "pending_user"
		pending = true
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to delete grant")
		return
	}

	// A staged grant never shaped ClickHouse desired state, so deleting it
	// does not schedule a reconcile.
	if !pending {
		s.enqueueWarehouseSync(warehouseUUID)
	}
	metadata := map[string]any{
		"grant_id":     grantUUID.String(),
		"subject_type": subjectType,
		"subject_id":   subjectID,
		"database":     database,
		"table":        table,
	}
	if pending {
		metadata["pending"] = true
	}
	s.audit.Log(ctx, audit.Entry{
		OrgID: claims.OrgID, UserID: claims.UserID,
		Action: "warehouse.grant.delete", ResourceType: "warehouse", ResourceID: warehouseUUID.String(),
		Metadata: metadata,
	})

	w.WriteHeader(http.StatusNoContent)
}

// subjectHasServiceAccess reports whether a grant subject can use at least one
// live ClickHouse service of the warehouse today. It is the targeted
// single-subject lookup used by grant creation; the validation endpoint
// evaluates every subject through loadWarehouseServiceAccessIndex instead.
// The counting rules must stay in sync between the two, and both must exclude
// the warehouse's provisioner while allow_provisioner_execution is off or
// warehouse management is disabled, exactly like listWarehouseServices
// (execution_target.go).
//
// For a user, direct, group, and org_role everyone entries count; for a group,
// its own and org_role everyone entries; for everyone, the org's Everyone
// group and the org_role everyone entry. The org's Everyone group is always
// included, because permissions.go treats every member as implicitly
// belonging to it even when no group_members row materializes that membership.
//
// It inspects `use` ACLs directly (including connector-folder ancestors,
// matching checkPermission's walk) instead of calling checkPermission so the
// answer does not depend on the caller's admin mode, and so group subjects can
// be inspected without a user identity. A folder ancestor qualifies through an
// explicit `use` or through `edit` — the resolver's folder edit grant expands
// to use on the connector (permissions.go folderActionImplications) — and the
// same pair gates loadWarehouseServiceAccessIndex in warehouse_validation.go.
func (s *Server) subjectHasServiceAccess(ctx context.Context, orgID string, warehouseID uuid.UUID, subjectType, subjectID string) (bool, error) {
	var (
		userSubject   string
		groupSubjects []string
	)
	switch subjectType {
	case "user":
		userSubject = subjectID
	case "group":
		groupSubjects = []string{subjectID}
	case "everyone":
		// No concrete subject; the Everyone group and org_role everyone
		// branches below still apply, while an arbitrary group's ACL must not.
	default:
		return false, nil
	}

	// Mirror permissions.go:52-65, which appends the org's Everyone group to
	// every user's group set regardless of materialized membership rows.
	var everyoneGroupID string
	err := s.db.Pool.QueryRow(ctx,
		`SELECT id::text FROM groups WHERE org_id = $1 AND name = 'Everyone'`, orgID).Scan(&everyoneGroupID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return false, fmt.Errorf("load everyone group: %w", err)
	}
	if everyoneGroupID != "" {
		groupSubjects = append(groupSubjects, everyoneGroupID)
	}

	if subjectType == "user" {
		rows, err := s.db.Pool.Query(ctx,
			`SELECT group_id::text FROM group_members WHERE user_id = $1`, subjectID)
		if err != nil {
			return false, fmt.Errorf("load group memberships: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var groupID string
			if err := rows.Scan(&groupID); err != nil {
				return false, fmt.Errorf("scan group membership: %w", err)
			}
			groupSubjects = append(groupSubjects, groupID)
		}
		if err := rows.Err(); err != nil {
			return false, fmt.Errorf("iterate group memberships: %w", err)
		}
	}

	var allowed bool
	err = s.db.Pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM connectors c
			JOIN warehouses w ON w.id = c.warehouse_id
			WHERE c.org_id = $1
			  AND c.warehouse_id = $2
			  AND c.type = 'clickhouse'
			  AND c.deleted_at IS NULL
			  AND (w.provisioner_connector_id IS NULL
			       OR w.provisioner_connector_id <> c.id
			       OR (w.allow_provisioner_execution AND $5))
			  AND EXISTS (
			    SELECT 1
			    FROM acl_entries ae
			    WHERE ae.org_id = $1
			      AND (
			        (ae.resource_type = 'connector' AND ae.resource_id = c.id
			         AND 'use' = ANY(ae.actions))
			        OR (ae.resource_type = 'folder' AND ae.resource_id IN (
			             WITH RECURSIVE ancestors AS (
			               SELECT id, parent_id FROM folders WHERE id = c.folder_id
			               UNION ALL
			               SELECT f.id, f.parent_id
			               FROM folders f JOIN ancestors a ON f.id = a.parent_id
			             )
			             SELECT id FROM ancestors
			           )
			           AND ('use' = ANY(ae.actions) OR 'edit' = ANY(ae.actions)))
			      )
			      AND (
			        (ae.subject_type = 'user' AND ae.subject_id = $3)
			        OR (ae.subject_type = 'group' AND ae.subject_id = ANY($4::text[]))
			        OR (ae.subject_type = 'org_role' AND ae.subject_id = 'everyone')
			      )
			  )
		)`,
		orgID, warehouseID.String(), userSubject, groupSubjects, s.warehouseManagementEnabled()).Scan(&allowed)
	if err != nil {
		return false, fmt.Errorf("check service access: %w", err)
	}
	return allowed, nil
}

// @Summary Get a subject's effective warehouse access
// @Description Return the union of table grants for a user in a warehouse, the ClickHouse identity names, and the services the user may route to. Identity fields appear only when the user has at least one effective grant, and the preference only while it names an allowed service. Org admins may inspect any member; other members may only inspect themselves.
// @Tags warehouses
// @Produce json
// @Param id path string true "Warehouse ID"
// @Param user_id query string false "User ID (org admins only; defaults to the caller)"
// @Success 200 {object} object
// @Failure 400 {object} map[string]string
// @Failure 403 {object} map[string]string
// @Failure 404 {object} map[string]string
// @Security BearerAuth
// @Router /warehouses/{id}/effective-access [get]
func (s *Server) handleWarehouseEffectiveAccess(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	ctx := r.Context()

	warehouseUUID, ok := s.loadWarehouseFromPath(w, r, claims.OrgID)
	if !ok {
		return
	}

	targetUserID := claims.UserID
	if raw := r.URL.Query().Get("user_id"); raw != "" {
		parsed, err := uuid.Parse(raw)
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid user_id")
			return
		}
		targetUserID = parsed.String()
		if claims.Role != "admin" && targetUserID != claims.UserID {
			writeError(w, http.StatusForbidden, "insufficient permissions")
			return
		}
	}

	// The target's role is needed for the same ACL resolution execution uses;
	// a non-member has no effective access to report.
	var targetRole string
	err := s.db.Pool.QueryRow(ctx,
		`SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`,
		claims.OrgID, targetUserID).Scan(&targetRole)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "user not found in this organization")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	targetUUID, err := uuid.Parse(targetUserID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "invalid user id")
		return
	}
	orgUUID, err := uuid.Parse(claims.OrgID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "invalid org id")
		return
	}

	keyList, roles, err := s.loadEffectiveWarehouseGrants(ctx, warehouseUUID, claims.OrgID, targetUserID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	tables := make([]warehouseEffectiveTableJSON, 0, len(keyList))
	for _, key := range keyList {
		tables = append(tables, warehouseEffectiveTableJSON(key))
	}

	allowedServices, preferredID, err := s.allowedWarehouseServices(ctx, targetUUID, orgUUID, targetRole, warehouseUUID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	services := make([]warehouseEffectiveServiceJSON, 0, len(allowedServices))
	for _, svc := range allowedServices {
		services = append(services, warehouseEffectiveServiceJSON{
			ConnectorID: svc.id.String(),
			Name:        svc.name,
			Preferred:   preferredID != nil && *preferredID == svc.id,
		})
	}
	var preferredValue *string
	if preferredID != nil {
		preferred := preferredID.String()
		preferredValue = &preferred
	}

	resp := warehouseEffectiveAccessJSON{
		UserID:               targetUserID,
		WarehouseID:          warehouseUUID.String(),
		Tables:               tables,
		Services:             services,
		PreferredConnectorID: preferredValue,
	}
	// chaccess.Compute provisions a ClickHouse user only with at least one
	// effective grant; a subject with none must not look provisioned.
	if len(tables) > 0 {
		resp.CHUser = chaccess.UserIdent(warehouseUUID, orgUUID, targetUUID)
		resp.CHRoles = roles
	}

	writeJSON(w, http.StatusOK, resp)
}

// setWarehousePreferenceRequest: connector_id is required; an explicit null
// clears the stored preference. The preference seeds defaults (new notebooks
// and dashboard selections) and never routes execution, so clearing it just
// removes that default.
type setWarehousePreferenceRequest struct {
	ConnectorID json.RawMessage `json:"connector_id"`
}

// @Summary Set a user's warehouse service preference
// @Description Set the caller's preferred warehouse service. The preference seeds defaults for new notebooks and dashboard selections; it no longer routes execution, which always uses the selected connector. The connector must belong to the warehouse and the caller must have `use` on it; an explicit null clears the preference. The warehouse provisioner is rejected unless allow_provisioner_execution is on and ClickHouse table permissions are enabled.
// @Tags warehouses
// @Accept json
// @Produce json
// @Param id path string true "Warehouse ID"
// @Param request body object true "Preferred connector (null clears)"
// @Success 200 {object} object
// @Failure 400 {object} map[string]string
// @Failure 403 {object} map[string]string
// @Failure 404 {object} map[string]string
// @Security BearerAuth
// @Router /warehouses/{id}/preference [put]
func (s *Server) handleSetWarehousePreference(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	ctx := r.Context()

	warehouseUUID, ok := s.loadWarehouseFromPath(w, r, claims.OrgID)
	if !ok {
		return
	}

	var req setWarehousePreferenceRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.ConnectorID == nil {
		writeError(w, http.StatusBadRequest, "connector_id is required (use null to clear)")
		return
	}
	connectorID, err := parseOptionalUUID(req.ConnectorID)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid connector_id")
		return
	}

	userUUID, err := uuid.Parse(claims.UserID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "invalid user id")
		return
	}
	orgUUID, err := uuid.Parse(claims.OrgID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "invalid org id")
		return
	}

	if connectorID != nil {
		// The preference table has no composite FK to warehouse membership on
		// purpose (connectors.warehouse_id is ON DELETE SET NULL); membership
		// and liveness are validated here so a preference can never point at
		// a cross-warehouse, soft-deleted, or non-ClickHouse service.
		var valid bool
		if err := s.db.Pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM connectors
				WHERE id = $1 AND warehouse_id = $2 AND org_id = $3
				  AND type = 'clickhouse' AND deleted_at IS NULL)`,
			connectorID.String(), warehouseUUID.String(), claims.OrgID).Scan(&valid); err != nil {
			writeError(w, http.StatusInternalServerError, "query failed")
			return
		}
		if !valid {
			writeError(w, http.StatusBadRequest, "connector does not belong to this warehouse")
			return
		}
		// A provisioner is selectable only while the admin override is on and
		// warehouse management is enabled: with the kill switch off the
		// override is inert, exactly as in listWarehouseServices and
		// resolveExecutionTarget. A missing warehouse row is not a provisioner.
		var isProvisioner, allowProvisioner bool
		err = s.db.Pool.QueryRow(ctx, `
			SELECT COALESCE(provisioner_connector_id = $2, false) AS is_provisioner,
			       COALESCE(allow_provisioner_execution, false) AS allow
			FROM warehouses WHERE id = $1`,
			warehouseUUID.String(), connectorID.String()).Scan(&isProvisioner, &allowProvisioner)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusInternalServerError, "query failed")
			return
		}
		if isProvisioner && (!allowProvisioner || !s.warehouseManagementEnabled()) {
			writeError(w, http.StatusBadRequest,
				"the provisioner connector cannot be selected as a service; enable queries through the provisioner in warehouse settings first")
			return
		}
		allowed, err := s.connectorUseAllowed(ctx, userUUID, orgUUID, claims.Role, *connectorID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "permission check failed")
			return
		}
		if !allowed {
			writeError(w, http.StatusForbidden, "no access to the selected service")
			return
		}
	}

	action := "warehouse.preference.clear"
	value := any(nil)
	if connectorID != nil {
		action = "warehouse.preference.set"
		value = connectorID.String()
		_, err = s.db.Pool.Exec(ctx, `
			INSERT INTO warehouse_service_preferences (user_id, warehouse_id, connector_id)
			VALUES ($1, $2, $3)
			ON CONFLICT (user_id, warehouse_id) DO UPDATE
			SET connector_id = EXCLUDED.connector_id, updated_at = now()`,
			claims.UserID, warehouseUUID.String(), connectorID.String())
	} else {
		_, err = s.db.Pool.Exec(ctx, `
			DELETE FROM warehouse_service_preferences
			WHERE user_id = $1 AND warehouse_id = $2`,
			claims.UserID, warehouseUUID.String())
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to save preference")
		return
	}

	// Preferences do not shape desired ClickHouse state, but every warehouse
	// mutation schedules a reconcile per the API contract; enqueues coalesce
	// and a reconcile with no changes emits no DDL.
	s.enqueueWarehouseSync(warehouseUUID)
	s.audit.Log(ctx, audit.Entry{
		OrgID: claims.OrgID, UserID: claims.UserID,
		Action: action, ResourceType: "warehouse", ResourceID: warehouseUUID.String(),
		Metadata: map[string]any{"connector_id": value},
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"user_id":      claims.UserID,
		"warehouse_id": warehouseUUID.String(),
		"connector_id": value,
	})
}
