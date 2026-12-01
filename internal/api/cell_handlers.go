package api

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/the-heaven-labs/aether/internal/agent"
	"github.com/the-heaven-labs/aether/internal/audit"
	"github.com/the-heaven-labs/aether/internal/models"
)

type createCellRequest struct {
	Type        models.CellType `json:"type"`
	Language    string          `json:"language,omitempty"`
	ConnectorID string          `json:"connector_id,omitempty"`
	Source      string          `json:"source"`
	Position    *int            `json:"position,omitempty"`
}

type updateCellRequest struct {
	Source        *string            `json:"source,omitempty"`
	Language      *string            `json:"language,omitempty"`
	ConnectorID   *string            `json:"connector_id,omitempty"`
	Type          *string            `json:"type,omitempty"`
	SourceVisible *bool              `json:"source_visible,omitempty"`
	OutputsHidden *bool              `json:"outputs_hidden,omitempty"`
	CellCollapsed *bool              `json:"cell_collapsed,omitempty"`
	SlideBreak    *bool              `json:"slide_break,omitempty"`
	Parameters    []models.Parameter `json:"parameters,omitempty"`
	Title         *string            `json:"title,omitempty"`
	Slug          *string            `json:"slug,omitempty"`
	Limit         NullableInt        `json:"limit"`
	Metadata      json.RawMessage    `json:"metadata,omitempty"`
}

// NullableInt distinguishes an explicitly-null JSON value ("limit": null,
// used by the UI to clear a cell's row limit) from a missing key. A plain
// *int unmarshals both to nil, so a "clear to null" update was silently
// dropped and unlimited cells stayed capped at their previous LIMIT.
type NullableInt struct {
	Value   *int
	Present bool
}

func (n *NullableInt) UnmarshalJSON(b []byte) error {
	n.Present = true
	if string(b) == "null" {
		n.Value = nil
		return nil
	}
	var v int
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	n.Value = &v
	return nil
}

// @Summary Create a cell
// @Description Create a new cell in a notebook
// @Tags cells
// @Accept json
// @Produce json
// @Param notebook_id path string true "Notebook ID"
// @Param request body object true "Cell details"
// @Success 201 {object} object
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /notebooks/{notebook_id}/cells [post]
func (s *Server) handleCreateCell(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	nbID := r.PathValue("notebook_id")
	ctx := r.Context()

	if allowed, err := s.checkPermission(ctx, claims.UserID, claims.OrgID, claims.Role, "notebook", nbID, "create"); err != nil || !allowed {
		writeError(w, http.StatusForbidden, "no permission to create cells in this notebook")
		return
	}

	var req createCellRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	if req.Type != models.CellTypeCode && req.Type != models.CellTypeText {
		writeError(w, http.StatusBadRequest, "type must be 'code' or 'text'")
		return
	}

	var exists bool
	s.db.Pool.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM notebooks WHERE id=$1 AND org_id=$2)", nbID, claims.OrgID).Scan(&exists)
	if !exists {
		writeError(w, http.StatusNotFound, "notebook not found")
		return
	}

	var insertPos int
	if req.Position != nil {
		insertPos = *req.Position
		// Shift to negative positions first to avoid UNIQUE(notebook_id, position) violations
		if _, err := s.db.Pool.Exec(ctx,
			`UPDATE cells SET position = -position - 1 WHERE notebook_id = $1 AND position >= $2`,
			nbID, insertPos,
		); err != nil {
			writeError(w, http.StatusInternalServerError, "db error")
			return
		}
		if _, err := s.db.Pool.Exec(ctx,
			`UPDATE cells SET position = -position WHERE notebook_id = $1 AND position < 0`,
			nbID,
		); err != nil {
			writeError(w, http.StatusInternalServerError, "db error")
			return
		}
	} else {
		var maxPos *int
		s.db.Pool.QueryRow(ctx, "SELECT MAX(position) FROM cells WHERE notebook_id=$1", nbID).Scan(&maxPos)
		insertPos = 0
		if maxPos != nil {
			insertPos = *maxPos + 1
		}
	}

	var cell models.Cell
	var lang, connID *string
	if req.Language != "" {
		lang = &req.Language
	}
	if req.ConnectorID != "" {
		connID = &req.ConnectorID
	}

	var outputs, cellParams []byte
	var limit *int
	err := s.db.Pool.QueryRow(ctx,
		`INSERT INTO cells (notebook_id, position, type, language, connector_id, source, outputs)
		 VALUES ($1, $2, $3, $4, $5, $6, '[]')
		 RETURNING id, notebook_id, position, type, language, connector_id, source, outputs,
		           source_visible, outputs_hidden, cell_collapsed, slide_break, parameters, COALESCE(title,''), COALESCE(slug,''), "limit",
		           COALESCE(metadata, '{}'), created_at, updated_at`,
		nbID, insertPos, req.Type, lang, connID, req.Source,
	).Scan(&cell.ID, &cell.NotebookID, &cell.Position, &cell.Type, &lang, &connID, &cell.Source, &outputs,
		&cell.SourceVisible, &cell.OutputsHidden, &cell.CellCollapsed, &cell.SlideBreak, &cellParams, &cell.Title, &cell.Slug,
		&limit, &cell.Metadata, &cell.CreatedAt, &cell.UpdatedAt)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create cell")
		return
	}
	if lang != nil {
		cell.Language = *lang
	}
	if connID != nil {
		cell.ConnectorID = *connID
	}
	if limit != nil {
		cell.Limit = limit
	}
	json.Unmarshal(outputs, &cell.Outputs)
	json.Unmarshal(cellParams, &cell.Parameters)
	// Touch notebook timestamp so "Last updated" reflects cell creation
	s.db.Pool.Exec(ctx, `UPDATE notebooks SET updated_at = NOW() WHERE id = $1`, nbID)

	s.audit.Log(ctx, audit.Entry{
		OrgID: claims.OrgID, UserID: claims.UserID,
		Action: "cell.create", ResourceType: "cell", ResourceID: cell.ID,
	})

	// Broadcast to connected clients so they see the new cell
	s.hub.Broadcast(nbID, map[string]any{
		"type":       "cell_created",
		"cell":       cell,
		"user_email": s.userEmail(ctx, claims.UserID),
	})

	writeJSON(w, http.StatusCreated, cell)
}

// @Summary Update a cell
// @Description Update a cell's source, type, or metadata
// @Tags cells
// @Accept json
// @Produce json
// @Param notebook_id path string true "Notebook ID"
// @Param cell_id path string true "Cell ID"
// @Param request body object true "Cell updates"
// @Success 200 {object} object
// @Failure 400 {object} map[string]string
// @Failure 404 {object} map[string]string
// @Security BearerAuth
// @Router /notebooks/{notebook_id}/cells/{cell_id} [put]
func (s *Server) handleUpdateCell(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	nbID := r.PathValue("notebook_id")
	cellID := r.PathValue("cell_id")
	ctx := r.Context()

	if allowed, err := s.checkPermission(ctx, claims.UserID, claims.OrgID, claims.Role, "notebook", nbID, "edit"); err != nil || !allowed {
		writeError(w, http.StatusForbidden, "no permission to edit cells in this notebook")
		return
	}

	var req updateCellRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	var exists bool
	s.db.Pool.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM notebooks WHERE id=$1 AND org_id=$2)", nbID, claims.OrgID).Scan(&exists)
	if !exists {
		writeError(w, http.StatusNotFound, "notebook not found")
		return
	}

	query := "UPDATE cells SET updated_at = NOW()"
	args := []interface{}{}
	argN := 1

	if req.Type != nil {
		query += fmt.Sprintf(", type = $%d", argN)
		args = append(args, *req.Type)
		argN++
	}
	if req.Source != nil {
		query += fmt.Sprintf(", source = $%d", argN)
		args = append(args, *req.Source)
		argN++
	}
	if req.Language != nil {
		query += fmt.Sprintf(", language = $%d", argN)
		args = append(args, *req.Language)
		argN++
	}
	if req.ConnectorID != nil {
		query += fmt.Sprintf(", connector_id = $%d", argN)
		args = append(args, nilIfEmptyStr(*req.ConnectorID))
		argN++
	}
	if req.SourceVisible != nil {
		query += fmt.Sprintf(", source_visible = $%d", argN)
		args = append(args, *req.SourceVisible)
		argN++
	}
	if req.OutputsHidden != nil {
		query += fmt.Sprintf(", outputs_hidden = $%d", argN)
		args = append(args, *req.OutputsHidden)
		argN++
	}
	if req.CellCollapsed != nil {
		query += fmt.Sprintf(", cell_collapsed = $%d", argN)
		args = append(args, *req.CellCollapsed)
		argN++
	}
	if req.SlideBreak != nil {
		query += fmt.Sprintf(", slide_break = $%d", argN)
		args = append(args, *req.SlideBreak)
		argN++
	}
	if req.Title != nil {
		query += fmt.Sprintf(", title = $%d", argN)
		args = append(args, *req.Title)
		argN++
	}
	if req.Slug != nil {
		query += fmt.Sprintf(", slug = $%d", argN)
		args = append(args, nilIfEmptyStr(*req.Slug))
		argN++
	}
	if req.Parameters != nil {
		paramsJSON, _ := json.Marshal(req.Parameters)
		query += fmt.Sprintf(", parameters = $%d", argN)
		args = append(args, paramsJSON)
		argN++
	}
	if req.Limit.Present {
		query += fmt.Sprintf(", \"limit\" = $%d", argN)
		args = append(args, req.Limit.Value)
		argN++
	}

	if req.Metadata != nil {
		query += fmt.Sprintf(", metadata = $%d", argN)
		args = append(args, req.Metadata)
		argN++
	}

	query += fmt.Sprintf(" WHERE id = $%d AND notebook_id = $%d", argN, argN+1)
	args = append(args, cellID, nbID)
	query += " RETURNING id, notebook_id, position, type, language, connector_id, source, outputs, source_visible, outputs_hidden, cell_collapsed, slide_break, parameters, COALESCE(title,''), COALESCE(slug,''), \"limit\", COALESCE(metadata, '{}'), created_at, updated_at, agent_updated_at"

	var cell models.Cell
	var lang, connID *string
	var outputs, cellParams []byte
	var limit *int
	var agentUpdatedAt *time.Time
	err := s.db.Pool.QueryRow(ctx, query, args...).Scan(
		&cell.ID, &cell.NotebookID, &cell.Position, &cell.Type, &lang, &connID,
		&cell.Source, &outputs, &cell.SourceVisible, &cell.OutputsHidden, &cell.CellCollapsed, &cell.SlideBreak, &cellParams,
		&cell.Title, &cell.Slug, &limit, &cell.Metadata,
		&cell.CreatedAt, &cell.UpdatedAt, &agentUpdatedAt,
	)
	if err == pgx.ErrNoRows {
		writeError(w, http.StatusNotFound, "cell not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "update failed")
		return
	}
	// Touch notebook timestamp so "Last updated" reflects cell changes
	s.db.Pool.Exec(ctx, `UPDATE notebooks SET updated_at = NOW() WHERE id = $1`, nbID)
	if lang != nil {
		cell.Language = *lang
	}
	if connID != nil {
		cell.ConnectorID = *connID
	}
	if limit != nil {
		cell.Limit = limit
	}
	cell.AgentUpdatedAt = agentUpdatedAt
	cell.Outputs = outputs
	json.Unmarshal(cellParams, &cell.Parameters)

	// Broadcast updates to connected clients
	updateMsg := map[string]any{"type": "cell_updated", "cell_id": cellID, "updated_at": cell.UpdatedAt}
	if cell.AgentUpdatedAt != nil {
		updateMsg["agent_updated_at"] = *cell.AgentUpdatedAt
	}
	if req.Source != nil {
		s.upsertCellVersion(ctx, cellID, *req.Source, claims.UserID)

		// Write to Yjs (source of truth) if source changed
		if err := agent.UpdateCellInYjs(ctx, s.db.Pool, nbID, cellID, *req.Source); err != nil {
			slog.Warn("yjs update failed", "cell_id", cellID, "error", err)
		}

		updateMsg["source"] = *req.Source
	}
	if req.Type != nil {
		typeNote := fmt.Sprintf("[type changed to %s]", *req.Type)
		_ = s.upsertCellVersion(ctx, cellID, typeNote, claims.UserID)
		s.audit.Log(ctx, audit.Entry{
			OrgID: claims.OrgID, UserID: claims.UserID,
			Action: "cell.type_change", ResourceType: "cell", ResourceID: cellID,
			Metadata: map[string]any{"new_type": *req.Type},
		})
		updateMsg["cell_type"] = *req.Type
	}
	if req.Language != nil {
		updateMsg["language"] = *req.Language
	}
	if req.SourceVisible != nil {
		updateMsg["source_visible"] = *req.SourceVisible
	}
	if req.OutputsHidden != nil {
		updateMsg["outputs_hidden"] = *req.OutputsHidden
	}
	if req.CellCollapsed != nil {
		updateMsg["cell_collapsed"] = *req.CellCollapsed
	}
	if req.SlideBreak != nil {
		updateMsg["slide_break"] = *req.SlideBreak
	}
	if req.Title != nil {
		updateMsg["title"] = *req.Title
	}
	if req.Slug != nil {
		updateMsg["slug"] = *req.Slug
	}
	if req.Limit.Present {
		updateMsg["limit"] = req.Limit.Value
	}
	updateMsg["user_email"] = s.userEmail(ctx, claims.UserID)
	s.hub.Broadcast(nbID, updateMsg)
	if req.Metadata != nil {
		var metadataMap map[string]any
		if err := json.Unmarshal(req.Metadata, &metadataMap); err == nil {
			s.hub.Broadcast(nbID, map[string]any{
				"type":       "cell_metadata_changed",
				"cell_id":    cellID,
				"metadata":   metadataMap,
				"user_email": s.userEmail(ctx, claims.UserID),
			})
		}
	}
	if req.Source != nil {
		s.audit.Log(ctx, audit.Entry{
			OrgID: claims.OrgID, UserID: claims.UserID,
			Action: "cell.update", ResourceType: "cell", ResourceID: cellID,
		})
	}

	writeJSON(w, http.StatusOK, cell)
}

// @Summary Delete a cell
// @Description Delete a cell from a notebook
// @Tags cells
// @Param notebook_id path string true "Notebook ID"
// @Param cell_id path string true "Cell ID"
// @Success 204
// @Failure 404 {object} map[string]string
// @Security BearerAuth
// @Router /notebooks/{notebook_id}/cells/{cell_id} [delete]
func (s *Server) handleDeleteCell(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	nbID := r.PathValue("notebook_id")
	cellID := r.PathValue("cell_id")
	ctx := r.Context()

	if allowed, err := s.checkPermission(ctx, claims.UserID, claims.OrgID, claims.Role, "notebook", nbID, "edit"); err != nil || !allowed {
		writeError(w, http.StatusForbidden, "no permission to delete cells from this notebook")
		return
	}

	// Auto-snapshot before destructive action
	agent.SpawnAutoSnapshot(s.db.Pool, nbID, claims.UserID, claims.OrgID)

	result, err := s.db.Pool.Exec(ctx,
		`DELETE FROM cells WHERE id = $1 AND notebook_id = $2
		 AND notebook_id IN (SELECT id FROM notebooks WHERE org_id = $3)`,
		cellID, nbID, claims.OrgID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "delete failed")
		return
	}
	if result.RowsAffected() == 0 {
		writeError(w, http.StatusNotFound, "cell not found")
		return
	}
	// Touch notebook timestamp so "Last updated" reflects cell deletion
	s.db.Pool.Exec(ctx, `UPDATE notebooks SET updated_at = NOW() WHERE id = $1`, nbID)

	s.audit.Log(ctx, audit.Entry{
		OrgID: claims.OrgID, UserID: claims.UserID,
		Action: "cell.delete", ResourceType: "cell", ResourceID: cellID,
	})

	// Broadcast deletion so connected clients remove the cell
	s.hub.Broadcast(nbID, map[string]any{
		"type":       "cell_deleted",
		"cell_id":    cellID,
		"user_email": s.userEmail(ctx, claims.UserID),
	})

	w.WriteHeader(http.StatusNoContent)
}

// @Summary Duplicate a cell
// @Description Create a copy of a cell
// @Tags cells
// @Accept json
// @Produce json
// @Param notebook_id path string true "Notebook ID"
// @Param cell_id path string true "Cell ID"
// @Success 201 {object} object
// @Failure 404 {object} map[string]string
// @Security BearerAuth
// @Router /notebooks/{notebook_id}/cells/{cell_id}/duplicate [post]
func (s *Server) handleDuplicateCell(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	nbID := r.PathValue("notebook_id")
	cellID := r.PathValue("cell_id")
	ctx := r.Context()

	if allowed, err := s.checkPermission(ctx, claims.UserID, claims.OrgID, claims.Role, "notebook", nbID, "create"); err != nil || !allowed {
		writeError(w, http.StatusForbidden, "no permission to duplicate cells in this notebook")
		return
	}

	var src models.Cell
	var outputs, params []byte
	var lang, connID, title, slug *string
	var limit *int
	err := s.db.Pool.QueryRow(ctx,
		`SELECT id, notebook_id, position, type, language, connector_id, source, outputs,
		        source_visible, outputs_hidden, cell_collapsed, slide_break, parameters,
		        COALESCE(title,''), COALESCE(slug,''), "limit",
		        COALESCE(metadata, '{}')
		 FROM cells WHERE id=$1 AND notebook_id=$2`,
		cellID, nbID,
	).Scan(&src.ID, &src.NotebookID, &src.Position, &src.Type,
		&lang, &connID, &src.Source, &outputs,
		&src.SourceVisible, &src.OutputsHidden, &src.CellCollapsed, &src.SlideBreak, &params,
		&title, &slug, &limit, &src.Metadata)
	if err != nil {
		writeError(w, http.StatusNotFound, "cell not found")
		return
	}

	var orgID string
	s.db.Pool.QueryRow(ctx, `SELECT org_id FROM notebooks WHERE id=$1`, nbID).Scan(&orgID)
	if orgID != claims.OrgID {
		writeError(w, http.StatusNotFound, "notebook not found")
		return
	}

	insertPos := src.Position + 1
	// Shift to negative positions first to avoid UNIQUE(notebook_id, position) violations
	if _, err := s.db.Pool.Exec(ctx,
		`UPDATE cells SET position = -position - 1 WHERE notebook_id = $1 AND position >= $2`,
		nbID, insertPos,
	); err != nil {
		writeError(w, http.StatusInternalServerError, "db error")
		return
	}
	if _, err := s.db.Pool.Exec(ctx,
		`UPDATE cells SET position = -position WHERE notebook_id = $1 AND position < 0`,
		nbID,
	); err != nil {
		writeError(w, http.StatusInternalServerError, "db error")
		return
	}

	var newCell models.Cell
	var newOutputs, newParams []byte
	var newLimit *int
	err = s.db.Pool.QueryRow(ctx,
		`INSERT INTO cells (notebook_id, position, type, language, connector_id, source, outputs,
		                    source_visible, outputs_hidden, cell_collapsed, slide_break, parameters, title, slug, "limit", metadata)
		 VALUES ($1,$2,$3,$4,$5,$6,'[]',$7,$8,$9,$10,$11,$12,$13,$14,$15)
		 RETURNING id, notebook_id, position, type, language, connector_id, source, outputs,
		           source_visible, outputs_hidden, cell_collapsed, slide_break, parameters,
		           COALESCE(title,''), COALESCE(slug,''), "limit",
		           COALESCE(metadata, '{}'), created_at, updated_at`,
		nbID, insertPos, src.Type, lang, connID, src.Source,
		src.SourceVisible, src.OutputsHidden, src.CellCollapsed, src.SlideBreak, params, title, slug, limit, src.Metadata,
	).Scan(&newCell.ID, &newCell.NotebookID, &newCell.Position, &newCell.Type,
		&lang, &connID, &newCell.Source, &newOutputs,
		&newCell.SourceVisible, &newCell.OutputsHidden, &newCell.CellCollapsed, &newCell.SlideBreak, &newParams,
		&newCell.Title, &newCell.Slug, &newLimit,
		&newCell.Metadata, &newCell.CreatedAt, &newCell.UpdatedAt)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to duplicate cell")
		return
	}
	if lang != nil {
		newCell.Language = *lang
	}
	if connID != nil {
		newCell.ConnectorID = *connID
	}
	if newLimit != nil {
		newCell.Limit = newLimit
	}
	newCell.Outputs = newOutputs
	json.Unmarshal(newParams, &newCell.Parameters)
	if len(newCell.Outputs) == 0 {
		newCell.Outputs = json.RawMessage("[]")
	}
	// Touch notebook timestamp so "Last updated" reflects cell duplication
	s.db.Pool.Exec(ctx, `UPDATE notebooks SET updated_at = NOW() WHERE id = $1`, nbID)

	writeJSON(w, http.StatusCreated, newCell)
}

func nilIfEmptyStr(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}

// @Summary Download cell outputs
// @Description Stream a cell's raw stored outputs as JSON (no decode). The full
// @Description payload remains available here even when the notebook GET inline
// @Description budget stubbed it.
// @Tags cells
// @Produce application/json
// @Param id path string true "Cell ID"
// @Success 200 {file} binary
// @Failure 404 {object} map[string]string
// @Security BearerAuth
// @Router /cells/{id}/outputs/download [get]
func (s *Server) handleCellOutputsDownload(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	cellID := r.PathValue("id")
	ctx := r.Context()

	var notebookID string
	var outputs []byte
	err := s.db.Pool.QueryRow(ctx,
		`SELECT notebook_id, outputs FROM cells WHERE id = $1`,
		cellID,
	).Scan(&notebookID, &outputs)
	if err == pgx.ErrNoRows {
		writeError(w, http.StatusNotFound, "cell not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}

	// Org scope check via the owning notebook, then the same view check the
	// cell's notebook requires.
	var orgID string
	if err := s.db.Pool.QueryRow(ctx, `SELECT org_id FROM notebooks WHERE id = $1`, notebookID).Scan(&orgID); err != nil || orgID != claims.OrgID {
		writeError(w, http.StatusNotFound, "cell not found")
		return
	}
	if allowed, err := s.checkPermission(ctx, claims.UserID, claims.OrgID, claims.Role, "notebook", notebookID, "view"); err != nil || !allowed {
		writeError(w, http.StatusForbidden, "insufficient permissions")
		return
	}

	if len(outputs) == 0 {
		outputs = []byte("[]")
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="cell-%s-%s.json"`, cellID, time.Now().UTC().Format("20060102-150405")))
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(outputs)))
	w.Write(outputs)
}
