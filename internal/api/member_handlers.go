package api

import (
	"net/http"
	"time"

	"github.com/the-heaven-labs/aether/internal/audit"
)

type memberGroup struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type memberResponse struct {
	UserID   string        `json:"user_id"`
	Email    string        `json:"email"`
	Name     string        `json:"name"`
	Role     string        `json:"role"`
	JoinedAt time.Time     `json:"joined_at"`
	Groups   []memberGroup `json:"groups"`
}

// @Summary List members
// @Description List all members of the current organization
// @Tags members
// @Produce json
// @Success 200 {array} object
// @Failure 401 {object} map[string]string
// @Security BearerAuth
// @Router /members [get]
func (s *Server) handleListMembers(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	ctx := r.Context()

	rows, err := s.db.Pool.Query(ctx,
		`SELECT u.id, u.email, u.name, om.role, om.created_at
		 FROM org_members om
		 JOIN users u ON u.id = om.user_id
		 WHERE om.org_id = $1
		 ORDER BY om.created_at ASC`,
		claims.OrgID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer rows.Close()

	var members []memberResponse
	for rows.Next() {
		var m memberResponse
		if err := rows.Scan(&m.UserID, &m.Email, &m.Name, &m.Role, &m.JoinedAt); err != nil {
			writeError(w, http.StatusInternalServerError, "scan failed")
			return
		}
		m.Groups = []memberGroup{}
		members = append(members, m)
	}
	if members == nil {
		members = []memberResponse{}
	}

	// Group memberships for everyone in one query (no per-member round trips).
	groupRows, err := s.db.Pool.Query(ctx,
		`SELECT gm.user_id, g.id, COALESCE(NULLIF(g.display_name, ''), g.name)
		 FROM group_members gm
		 JOIN groups g ON g.id = gm.group_id
		 WHERE g.org_id = $1 AND g.source <> 'system'
		 ORDER BY g.name`,
		claims.OrgID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer groupRows.Close()
	byUser := map[string][]memberGroup{}
	for groupRows.Next() {
		var userID string
		var group memberGroup
		if err := groupRows.Scan(&userID, &group.ID, &group.Name); err != nil {
			writeError(w, http.StatusInternalServerError, "scan failed")
			return
		}
		byUser[userID] = append(byUser[userID], group)
	}
	for i := range members {
		if groups, ok := byUser[members[i].UserID]; ok {
			members[i].Groups = groups
		}
	}

	writeJSON(w, http.StatusOK, members)
}

type updateRoleRequest struct {
	Role string `json:"role"`
}

// @Summary Update member role
// @Description Update a member's role in the organization
// @Tags members
// @Accept json
// @Param user_id path string true "User ID"
// @Param request body object true "New role"
// @Success 204
// @Failure 400 {object} map[string]string
// @Failure 404 {object} map[string]string
// @Security BearerAuth
// @Router /members/{user_id} [put]
func (s *Server) handleUpdateMemberRole(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	targetUserID := r.PathValue("user_id")

	var req updateRoleRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Role != "admin" && req.Role != "non-admin" {
		writeError(w, http.StatusBadRequest, "role must be admin or non-admin")
		return
	}
	if targetUserID == claims.UserID {
		writeError(w, http.StatusBadRequest, "cannot change your own role")
		return
	}

	ctx := r.Context()

	// Fetch current role and email before updating
	var oldRole, targetEmail string
	s.db.Pool.QueryRow(ctx, `SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, claims.OrgID, targetUserID).Scan(&oldRole)
	s.db.Pool.QueryRow(ctx, `SELECT email FROM users WHERE id = $1`, targetUserID).Scan(&targetEmail)

	result, err := s.db.Pool.Exec(ctx,
		`UPDATE org_members SET role = $1 WHERE org_id = $2 AND user_id = $3`,
		req.Role, claims.OrgID, targetUserID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "update failed")
		return
	}
	if result.RowsAffected() == 0 {
		writeError(w, http.StatusNotFound, "member not found")
		return
	}

	s.audit.Log(ctx, audit.Entry{
		OrgID: claims.OrgID, UserID: claims.UserID,
		Action: "member.update_role", ResourceType: "member", ResourceID: targetUserID,
		Metadata: map[string]any{
			"email":    targetEmail,
			"old_role": oldRole,
			"new_role": req.Role,
		},
	})
	w.WriteHeader(http.StatusNoContent)
}

// @Summary Remove a member
// @Description Remove a member from the organization
// @Tags members
// @Param user_id path string true "User ID"
// @Success 204
// @Failure 400 {object} map[string]string
// @Failure 404 {object} map[string]string
// @Security BearerAuth
// @Router /members/{user_id} [delete]
func (s *Server) handleRemoveMember(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	targetUserID := r.PathValue("user_id")

	if targetUserID == claims.UserID {
		writeError(w, http.StatusBadRequest, "cannot remove yourself")
		return
	}

	ctx := r.Context()

	// Fetch role and email before removing
	var removedRole, targetEmail string
	s.db.Pool.QueryRow(ctx, `SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, claims.OrgID, targetUserID).Scan(&removedRole)
	s.db.Pool.QueryRow(ctx, `SELECT email FROM users WHERE id = $1`, targetUserID).Scan(&targetEmail)

	result, err := s.db.Pool.Exec(ctx,
		`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`,
		claims.OrgID, targetUserID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "delete failed")
		return
	}
	if result.RowsAffected() == 0 {
		writeError(w, http.StatusNotFound, "member not found")
		return
	}
	// The membership row is gone, so the removed user's group and everyone
	// relationships can no longer be resolved from their rows. Reconcile the
	// whole org; enqueues are debounced and unchanged warehouses are no-ops.
	s.enqueueWarehouseSyncForOrg(ctx, claims.OrgID)

	s.audit.Log(ctx, audit.Entry{
		OrgID: claims.OrgID, UserID: claims.UserID,
		Action: "member.remove", ResourceType: "member", ResourceID: targetUserID,
		Metadata: map[string]any{
			"email": targetEmail,
			"role":  removedRole,
		},
	})
	w.WriteHeader(http.StatusNoContent)
}

type inviteMemberRequest struct {
	Email string `json:"email"`
	Role  string `json:"role"`
}

// @Summary Invite a member
// @Description Invite a new member to the organization
// @Tags members
// @Accept json
// @Produce json
// @Param request body object true "Invitation details"
// @Success 204
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /members [post]
func (s *Server) handleInviteMember(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var req inviteMemberRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Email == "" {
		writeError(w, http.StatusBadRequest, "email is required")
		return
	}
	validRoles := map[string]bool{"admin": true, "editor": true, "non-admin": true}
	if !validRoles[req.Role] {
		writeError(w, http.StatusBadRequest, "role must be admin, editor, or non-admin")
		return
	}

	ctx := r.Context()
	var userID string
	err := s.db.Pool.QueryRow(ctx, `SELECT id FROM users WHERE email = $1`, req.Email).Scan(&userID)
	if err != nil {
		writeError(w, http.StatusNotFound, "user not found — they must register first")
		return
	}

	// ON CONFLICT upserts role if member already exists (re-invite = role update).
	_, err = s.db.Pool.Exec(ctx,
		`INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, $3)
		 ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
		claims.OrgID, userID, req.Role,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to add member")
		return
	}
	// A first-time invite is an org join: reconcile direct, group, and
	// everyone-scoped warehouse access for the new member.
	s.enqueueWarehouseSyncForUser(ctx, userID)

	s.audit.Log(ctx, audit.Entry{
		OrgID: claims.OrgID, UserID: claims.UserID,
		Action: "member.invite", ResourceType: "member", ResourceID: userID,
		Metadata: map[string]any{
			"email": req.Email,
			"role":  req.Role,
		},
	})
	w.WriteHeader(http.StatusNoContent)
}
