package api

import (
	"errors"
	"log/slog"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/the-heaven-labs/aether/internal/audit"
	"github.com/the-heaven-labs/aether/internal/folders"
)

const (
	starterNotebookName = "Your first notebook"

	starterMarkdownIntro = `## Your first notebook

Cells are the unit of work. This one is text; the next one asks a question.
The data is a built-in sample dataset — nothing to connect.`

	starterSQL = `SELECT region, channel, ROUND(SUM(revenue), 2) AS revenue, SUM(units) AS units
FROM sales
GROUP BY region, channel
ORDER BY revenue DESC`

	starterMarkdownOutro = `Switch the output to a chart, then keep it. Dashboards read from cells like this one.`
)

// @Summary Ensure the starter notebook exists
// @Description Idempotently creates the caller's first-run notebook (sample data, three cells) and returns its id.
// @Tags onboarding
// @Produce json
// @Success 200 {object} object
// @Failure 500 {object} map[string]string
// @Security BearerAuth
// @Router /onboarding/starter-notebook [post]
func (s *Server) handleCreateStarterNotebook(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	ctx := r.Context()

	// Seed outside the user-row transaction: a failed statement would abort it
	// and make the later commit fail, turning the optional sample dataset into
	// a hard blocker for creating the starter notebook. A failed seed degrades
	// to a notebook with no connector instead (the tour then shows the
	// connector hint rather than running the cell).
	demoID, seedErr := s.ensureDemoConnector(ctx, s.db.Pool, claims.OrgID)
	if seedErr != nil {
		slog.Warn("seed demo connector for starter notebook", "org_id", claims.OrgID, "error", seedErr)
		demoID = ""
	}

	tx, err := s.db.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create starter notebook")
		return
	}
	defer tx.Rollback(ctx)

	var raw []byte
	if err := tx.QueryRow(ctx,
		`SELECT onboarding FROM users WHERE id = $1 FOR UPDATE`, claims.UserID).Scan(&raw); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create starter notebook")
		return
	}
	doc, err := decodeOnboardingForWrite(raw)
	if errors.Is(err, errOnboardingNewer) {
		writeError(w, http.StatusConflict, "onboarding document is newer")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load onboarding")
		return
	}

	// A stored id that is valid JSON but is not a form Postgres accepts (or is
	// not a UUID at all) would make Postgres raise 22P02, aborting the
	// transaction and failing every later call. Resolve it to the canonical
	// form before probing; anything unparseable falls through to recreation,
	// which heals the document.
	if raw := doc.StarterNotebookID; raw != "" {
		if parsed, perr := uuid.Parse(raw); perr == nil {
			canonical := parsed.String()
			// org_id and created_by scoping keep a cross-org or same-org id
			// owned by someone else from redirecting the caller to a resource
			// they cannot open; it heals to a fresh notebook.
			var trashed bool
			err := tx.QueryRow(ctx,
				`SELECT deleted_at IS NOT NULL FROM notebooks
				 WHERE id = $1 AND org_id = $2 AND created_by = $3`,
				canonical, claims.OrgID, claims.UserID).Scan(&trashed)
			switch {
			case err == nil && !trashed:
				writeJSON(w, http.StatusOK, map[string]any{
					"notebook_id": canonical, "created": false,
				})
				return
			case err == nil || errors.Is(err, pgx.ErrNoRows):
				// trashed or missing: fall through to create
			default:
				// Any other error leaves the transaction aborted, so it must
				// fail the request instead of running the rest of the work on it.
				writeError(w, http.StatusInternalServerError, "failed to create starter notebook")
				return
			}
		}
	}

	homeID, err := folders.EnsureHome(ctx, tx, claims.OrgID, claims.UserID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to resolve home folder")
		return
	}

	// notebooks.connector_id is nullable and "" is not a UUID, so a failed seed
	// stores NULL and the notebook opens with no connector selected.
	var connectorID *string
	if demoID != "" {
		connectorID = &demoID
	}
	var notebookID string
	if err := tx.QueryRow(ctx,
		`INSERT INTO notebooks (org_id, title, description, created_by, folder_id, connector_id)
		 VALUES ($1, $2, '', $3, $4, $5) RETURNING id`,
		claims.OrgID, starterNotebookName, claims.UserID, homeID, connectorID,
	).Scan(&notebookID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create starter notebook")
		return
	}

	if _, err := tx.Exec(ctx,
		`INSERT INTO acl_entries (org_id, resource_type, resource_id, subject_type, subject_id, actions)
		 VALUES ($1, 'notebook', $2::uuid, 'user', $3, ARRAY['view','run','edit','share','delete','create'])`,
		claims.OrgID, notebookID, claims.UserID,
	); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to grant notebook access")
		return
	}

	cells := []struct {
		position int
		kind     string
		language any
		source   string
	}{
		{0, "text", nil, starterMarkdownIntro},
		{1, "code", "sql", starterSQL},
		{2, "text", nil, starterMarkdownOutro},
	}
	for _, c := range cells {
		if _, err := tx.Exec(ctx,
			`INSERT INTO cells (notebook_id, position, type, language, source)
			 VALUES ($1, $2, $3, $4, $5)`,
			notebookID, c.position, c.kind, c.language, c.source,
		); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to create starter cells")
			return
		}
	}

	doc.StarterNotebookID = notebookID
	encoded, err := encodeOnboardingMerged(raw, doc)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to record starter notebook")
		return
	}
	if _, err := tx.Exec(ctx, `UPDATE users SET onboarding = $1 WHERE id = $2`, encoded, claims.UserID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to record starter notebook")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create starter notebook")
		return
	}
	s.audit.Log(ctx, audit.Entry{
		OrgID: claims.OrgID, UserID: claims.UserID,
		Action: "notebook.create", ResourceType: "notebook", ResourceID: notebookID,
		Metadata: map[string]any{"starter": true},
	})
	writeJSON(w, http.StatusOK, map[string]any{"notebook_id": notebookID, "created": true})
}
