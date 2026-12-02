package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/the-heaven-labs/aether/internal/agent"
	"github.com/the-heaven-labs/aether/internal/audit"
	"github.com/the-heaven-labs/aether/internal/config"
	"github.com/the-heaven-labs/aether/internal/models"
	"github.com/the-heaven-labs/aether/internal/validate"
)

type orgCreateRequest struct {
	OrgName string `json:"org_name"`
}

type orgJoinRequest struct {
	InviteToken     string `json:"invite_token"`
	InviteLinkToken string `json:"invite_link_token"`
}

type createInviteRequest struct {
	Email string `json:"email"`
	Role  string `json:"role"`
}

type createInviteLinkRequest struct {
	Role string `json:"role"`
}

// @Summary Create organization
// @Description Create a new organization (requires onboarding token)
// @Tags orgs
// @Accept json
// @Produce json
// @Param request body object true "Organization details"
// @Success 201 {object} object
// @Failure 400 {object} map[string]string
// @Failure 403 {object} map[string]string
// @Security BearerAuth
// @Router /auth/org/create [post]
func (s *Server) handleOrgCreate(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	if claims == nil || claims.Role != "onboarding" {
		writeError(w, http.StatusForbidden, "onboarding token required")
		return
	}

	var req orgCreateRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.OrgName == "" {
		writeError(w, http.StatusBadRequest, "org_name is required")
		return
	}

	ctx := r.Context()
	tx, err := s.db.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "database error")
		return
	}
	defer tx.Rollback(ctx)

	var orgID string
	slug := slugify(req.OrgName)
	err = tx.QueryRow(ctx,
		`INSERT INTO orgs (name, slug) VALUES ($1, $2) RETURNING id`,
		req.OrgName, slug,
	).Scan(&orgID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create organization")
		return
	}

	_, err = tx.Exec(ctx,
		`INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, 'admin')`,
		orgID, claims.UserID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to add member")
		return
	}

	var uName string
	if err := tx.QueryRow(ctx, `SELECT name FROM users WHERE id = $1`, claims.UserID).Scan(&uName); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to fetch user name")
		return
	}
	if err := createHomeFolder(ctx, tx, orgID, claims.UserID, uName); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create home folder")
		return
	}

	// Ensure Everyone group exists for this org
	if _, err := tx.Exec(ctx,
		`INSERT INTO groups (org_id, name, source) VALUES ($1, 'Everyone', 'system') ON CONFLICT DO NOTHING`,
		orgID,
	); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create Everyone group")
		return
	}

	if _, err := tx.Exec(ctx,
		`INSERT INTO group_members (group_id, user_id)
		 SELECT g.id, $1 FROM groups g WHERE g.org_id = $2 AND g.name = 'Everyone'
		 ON CONFLICT (group_id, user_id) DO NOTHING`,
		claims.UserID, orgID,
	); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to add user to Everyone group")
		return
	}

	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to commit")
		return
	}

	// Seed the sample connector after the commit, on the pool rather than the
	// transaction. It is a convenience, not part of org creation: a failure
	// must never 500 the org or roll it back. The starter-notebook endpoint and
	// the startup backfill heal a missing sample row later.
	if _, err := s.seedDemoConnector(ctx, s.db.Pool, orgID); err != nil {
		slog.Warn("seed demo connector for new org", "org_id", orgID, "error", err)
	}

	agent.SeedBuiltinTools(ctx, s.db.Pool, orgID)

	var isPlatformAdmin bool
	s.db.Pool.QueryRow(ctx, `SELECT is_platform_admin FROM users WHERE id = $1`, claims.UserID).Scan(&isPlatformAdmin)
	token, err := s.jwt.IssueFull(claims.UserID, orgID, "admin", isPlatformAdmin)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to issue token")
		return
	}

	// Fetch user info for response
	var email, name string
	s.db.Pool.QueryRow(ctx, `SELECT email, name FROM users WHERE id = $1`, claims.UserID).Scan(&email, &name)

	s.audit.Log(ctx, audit.Entry{
		OrgID: orgID, UserID: claims.UserID,
		Action: "org.create", ResourceType: "org", ResourceID: orgID,
	})

	resp := authResponse{}
	resp.Token = token
	resp.User.ID = claims.UserID
	resp.User.Email = email
	resp.User.Name = name
	resp.User.IsPlatformAdmin = isPlatformAdmin
	resp.Org.ID = orgID
	resp.Org.Name = req.OrgName
	resp.Org.Role = "admin"

	writeJSON(w, http.StatusCreated, resp)
}

// @Summary Join organization
// @Description Join an organization via invite token or invite link token (requires onboarding token)
// @Tags orgs
// @Accept json
// @Produce json
// @Param request body object true "Invite details"
// @Success 200 {object} object
// @Failure 400 {object} map[string]string
// @Failure 403 {object} map[string]string
// @Security BearerAuth
// @Router /auth/org/join [post]
func (s *Server) handleOrgJoin(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	if claims == nil || claims.Role != "onboarding" {
		writeError(w, http.StatusForbidden, "onboarding token required")
		return
	}

	var req orgJoinRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	ctx := r.Context()
	var orgID, role string

	var inviteMeta map[string]any

	if req.InviteToken != "" {
		// Validate invite from org_invites (Fix 3: also fetch email column)
		var inviteEmail, inviteID string
		err := s.db.Pool.QueryRow(ctx,
			`SELECT org_id, role, email, id FROM org_invites WHERE token = $1 AND accepted_at IS NULL AND expires_at > now()`,
			req.InviteToken,
		).Scan(&orgID, &role, &inviteEmail, &inviteID)
		if err == pgx.ErrNoRows {
			writeError(w, http.StatusBadRequest, "invalid, expired, or already used invite token")
			return
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "database error")
			return
		}

		// Fix 3: Look up the user's email and compare to the invite's email
		var userEmail string
		err = s.db.Pool.QueryRow(ctx, `SELECT email FROM users WHERE id = $1`, claims.UserID).Scan(&userEmail)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "database error")
			return
		}
		if userEmail != inviteEmail {
			writeError(w, http.StatusForbidden, "this invite was issued to a different email address")
			return
		}

		// Fix 4: Atomically mark invite as accepted; detect TOCTOU race via RowsAffected
		tag, err := s.db.Pool.Exec(ctx,
			`UPDATE org_invites SET accepted_at = now() WHERE token = $1 AND accepted_at IS NULL`,
			req.InviteToken,
		)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to accept invite")
			return
		}
		if tag.RowsAffected() == 0 {
			writeError(w, http.StatusConflict, "invite already used")
			return
		}

		inviteMeta = map[string]any{
			"invite_id": inviteID,
			"role":      role,
			"email":     inviteEmail,
		}
	} else if req.InviteLinkToken != "" {
		// Validate invite link from org_invite_links
		var linkID string
		err := s.db.Pool.QueryRow(ctx,
			`SELECT org_id, role, id FROM org_invite_links WHERE token = $1`,
			req.InviteLinkToken,
		).Scan(&orgID, &role, &linkID)
		if err != nil {
			writeError(w, http.StatusNotFound, "invalid invite link token")
			return
		}

		inviteMeta = map[string]any{
			"invite_link_id": linkID,
			"role":           role,
		}
	} else {
		writeError(w, http.StatusBadRequest, "invite_token or invite_link_token is required")
		return
	}

	// Add user to org and create home folder in a single transaction
	joinTx, err := s.db.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "database error")
		return
	}
	defer joinTx.Rollback(ctx)

	_, err = joinTx.Exec(ctx,
		`INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
		orgID, claims.UserID, role,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to join organization")
		return
	}

	var joinUserName string
	joinTx.QueryRow(ctx, `SELECT name FROM users WHERE id = $1`, claims.UserID).Scan(&joinUserName)
	if err := createHomeFolder(ctx, joinTx, orgID, claims.UserID, joinUserName); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create home folder")
		return
	}

	// Ensure Everyone group exists and add user
	if _, err := joinTx.Exec(ctx,
		`INSERT INTO groups (org_id, name, source) VALUES ($1, 'Everyone', 'system') ON CONFLICT DO NOTHING`,
		orgID,
	); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create Everyone group")
		return
	}

	if _, err := joinTx.Exec(ctx,
		`INSERT INTO group_members (group_id, user_id)
		 SELECT g.id, $1 FROM groups g WHERE g.org_id = $2 AND g.name = 'Everyone'
		 ON CONFLICT (group_id, user_id) DO NOTHING`,
		claims.UserID, orgID,
	); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to add user to Everyone group")
		return
	}

	// Materialize any group memberships pre-provisioned for this email.
	var joinUserEmail string
	joinTx.QueryRow(ctx, `SELECT email FROM users WHERE id = $1`, claims.UserID).Scan(&joinUserEmail)
	s.applyPendingGroups(ctx, joinTx, orgID, claims.UserID, joinUserEmail)
	s.applyPendingAccess(ctx, joinTx, orgID, claims.UserID, joinUserEmail)

	if err := joinTx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to commit")
		return
	}
	// New member: reconcile warehouses reachable directly, through
	// materialized pending groups, or through everyone grants.
	s.enqueueWarehouseSyncForUser(ctx, claims.UserID)

	var isPlatformAdmin bool
	s.db.Pool.QueryRow(ctx, `SELECT is_platform_admin FROM users WHERE id = $1`, claims.UserID).Scan(&isPlatformAdmin)
	token, err := s.jwt.IssueFull(claims.UserID, orgID, role, isPlatformAdmin)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to issue token")
		return
	}

	// Fetch user and org info for response
	var email, userName, orgName string
	s.db.Pool.QueryRow(ctx, `SELECT email, name FROM users WHERE id = $1`, claims.UserID).Scan(&email, &userName)
	s.db.Pool.QueryRow(ctx, `SELECT name FROM orgs WHERE id = $1`, orgID).Scan(&orgName)

	s.audit.Log(ctx, audit.Entry{
		OrgID: orgID, UserID: claims.UserID,
		Action: "org.join", ResourceType: "org", ResourceID: orgID,
		Metadata: inviteMeta,
	})

	resp := authResponse{}
	resp.Token = token
	resp.User.ID = claims.UserID
	resp.User.Email = email
	resp.User.Name = userName
	resp.User.IsPlatformAdmin = isPlatformAdmin
	resp.Org.ID = orgID
	resp.Org.Name = orgName
	resp.Org.Role = role

	writeJSON(w, http.StatusOK, resp)
}

// @Summary Create email invite
// @Description Create an email invite for a specific user (org admin only)
// @Tags orgs
// @Accept json
// @Produce json
// @Param request body object true "Invite details"
// @Success 201 {object} map[string]string
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /members/invite [post]
func (s *Server) handleCreateInvite(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	if claims == nil {
		writeError(w, http.StatusUnauthorized, "not authenticated")
		return
	}

	var req createInviteRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Email == "" {
		writeError(w, http.StatusBadRequest, "email is required")
		return
	}
	if req.Role == "" {
		req.Role = "admin"
	}
	if req.Role != "admin" {
		writeError(w, http.StatusBadRequest, "role must be admin")
		return
	}

	token, err := generateSecureToken(32)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate token")
		return
	}

	ctx := r.Context()
	expiresAt := time.Now().Add(7 * 24 * time.Hour)

	var inviteID string
	err = s.db.Pool.QueryRow(ctx,
		`INSERT INTO org_invites (org_id, email, role, token, expires_at, created_by)
		 VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
		claims.OrgID, req.Email, req.Role, token, expiresAt, claims.UserID,
	).Scan(&inviteID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create invite")
		return
	}

	s.audit.Log(ctx, audit.Entry{
		OrgID: claims.OrgID, UserID: claims.UserID,
		Action: "invite.create", ResourceType: "invite", ResourceID: inviteID,
		Metadata: map[string]any{
			"email": req.Email,
			"role":  req.Role,
		},
	})

	writeJSON(w, http.StatusCreated, map[string]string{
		"id":    inviteID,
		"token": token,
	})
}

// @Summary Create invite link
// @Description Create a shareable invite link (org admin only)
// @Tags orgs
// @Accept json
// @Produce json
// @Param request body object true "Invite link details"
// @Success 201 {object} map[string]string
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /members/invite-link [post]
func (s *Server) handleCreateInviteLink(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	if claims == nil {
		writeError(w, http.StatusUnauthorized, "not authenticated")
		return
	}

	var invitationsEnabled bool
	s.db.Pool.QueryRow(r.Context(),
		`SELECT invitations_enabled FROM orgs WHERE id=$1`, claims.OrgID,
	).Scan(&invitationsEnabled)
	if !invitationsEnabled {
		writeError(w, http.StatusForbidden, "invitations are disabled for this organization")
		return
	}

	var req createInviteLinkRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Role == "" {
		req.Role = "non-admin"
	}
	if req.Role != "admin" && req.Role != "non-admin" {
		writeError(w, http.StatusBadRequest, "role must be admin or non-admin")
		return
	}

	token, err := generateSecureToken(32)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate token")
		return
	}

	ctx := r.Context()

	var linkID string
	err = s.db.Pool.QueryRow(ctx,
		`INSERT INTO org_invite_links (org_id, role, token, created_by)
		 VALUES ($1, $2, $3, $4) RETURNING id`,
		claims.OrgID, req.Role, token, claims.UserID,
	).Scan(&linkID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create invite link")
		return
	}

	s.audit.Log(ctx, audit.Entry{
		OrgID: claims.OrgID, UserID: claims.UserID,
		Action: "invite_link.create", ResourceType: "invite_link", ResourceID: linkID,
		Metadata: map[string]any{
			"role": req.Role,
		},
	})

	writeJSON(w, http.StatusCreated, map[string]string{
		"id":    linkID,
		"token": token,
		"url":   fmt.Sprintf("%s/join?token=%s", s.frontendURL, token),
	})
}

// @Summary Get org sharing settings
// @Description Get the public sharing settings for the organization
// @Tags orgs
// @Produce json
// @Success 200 {object} map[string]bool
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /org/sharing [get]
func (s *Server) handleGetOrgSharingSettings(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var enabled bool
	err := s.db.Pool.QueryRow(r.Context(),
		`SELECT public_sharing_enabled FROM orgs WHERE id=$1`, claims.OrgID,
	).Scan(&enabled)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"public_sharing_enabled": enabled})
}

// @Summary Update org sharing settings
// @Description Update the public sharing settings for the organization
// @Tags orgs
// @Accept json
// @Produce json
// @Param request body object true "Sharing settings"
// @Success 200 {object} map[string]bool
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /org/sharing [put]
func (s *Server) handleUpdateOrgSharingSettings(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var req struct {
		Enabled bool `json:"public_sharing_enabled"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid body")
		return
	}
	_, err := s.db.Pool.Exec(r.Context(),
		`UPDATE orgs SET public_sharing_enabled=$1 WHERE id=$2`,
		req.Enabled, claims.OrgID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "update failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"public_sharing_enabled": req.Enabled})
}

// @Summary Get org registration settings
// @Description Get the registration settings for the organization
// @Tags orgs
// @Produce json
// @Success 200 {object} map[string]bool
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /org/registration [get]
func (s *Server) handleGetOrgRegistrationSettings(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var enabled bool
	err := s.db.Pool.QueryRow(r.Context(),
		`SELECT registration_enabled FROM orgs WHERE id=$1`, claims.OrgID,
	).Scan(&enabled)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"registration_enabled": enabled})
}

// @Summary Update org registration settings
// @Description Update the registration settings for the organization
// @Tags orgs
// @Accept json
// @Produce json
// @Param request body object true "Registration settings"
// @Success 200 {object} map[string]bool
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /org/registration [put]
func (s *Server) handleUpdateOrgRegistrationSettings(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var req struct {
		Enabled bool `json:"registration_enabled"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid body")
		return
	}
	_, err := s.db.Pool.Exec(r.Context(),
		`UPDATE orgs SET registration_enabled=$1 WHERE id=$2`,
		req.Enabled, claims.OrgID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "update failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"registration_enabled": req.Enabled})
}

// @Summary Get org invitation settings
// @Description Get the invitation settings for the organization
// @Tags orgs
// @Produce json
// @Success 200 {object} map[string]bool
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /org/invitations [get]
func (s *Server) handleGetOrgInvitationSettings(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var enabled bool
	err := s.db.Pool.QueryRow(r.Context(),
		`SELECT invitations_enabled FROM orgs WHERE id=$1`, claims.OrgID,
	).Scan(&enabled)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"invitations_enabled": enabled})
}

// @Summary Update org invitation settings
// @Description Update the invitation settings for the organization
// @Tags orgs
// @Accept json
// @Produce json
// @Param request body object true "Invitation settings"
// @Success 200 {object} map[string]bool
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /org/invitations [put]
func (s *Server) handleUpdateOrgInvitationSettings(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var req struct {
		Enabled bool `json:"invitations_enabled"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid body")
		return
	}
	_, err := s.db.Pool.Exec(r.Context(),
		`UPDATE orgs SET invitations_enabled=$1 WHERE id=$2`,
		req.Enabled, claims.OrgID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "update failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"invitations_enabled": req.Enabled})
}

// @Summary Get org data export settings
// @Description Get whether CSV/JSON data export is enabled for the organization
// @Tags orgs
// @Produce json
// @Success 200 {object} map[string]bool
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /org/data-export [get]
func (s *Server) handleGetOrgDataExportSettings(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var enabled bool
	err := s.db.Pool.QueryRow(r.Context(),
		`SELECT data_export_enabled FROM orgs WHERE id=$1`, claims.OrgID,
	).Scan(&enabled)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"data_export_enabled": enabled})
}

// @Summary Update org data export settings
// @Description Update whether CSV/JSON data export is enabled for the organization
// @Tags orgs
// @Accept json
// @Produce json
// @Param request body object true "Data export settings"
// @Success 200 {object} map[string]bool
// @Failure 400 {object} map[string]string
// @Security BearerAuth
// @Router /org/data-export [put]
func (s *Server) handleUpdateOrgDataExportSettings(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var req struct {
		Enabled bool `json:"data_export_enabled"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid body")
		return
	}
	_, err := s.db.Pool.Exec(r.Context(),
		`UPDATE orgs SET data_export_enabled=$1 WHERE id=$2`,
		req.Enabled, claims.OrgID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "update failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"data_export_enabled": req.Enabled})
}

func (s *Server) handleGetOrgSettings(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var settingsJSON []byte
	err := s.db.Pool.QueryRow(r.Context(),
		`SELECT settings FROM orgs WHERE id = $1`, claims.OrgID,
	).Scan(&settingsJSON)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	if settingsJSON == nil {
		settingsJSON = []byte("{}")
	}
	var settings models.OrgSettings
	json.Unmarshal(settingsJSON, &settings)
	writeJSON(w, http.StatusOK, settings)
}

// Org branding bounds, mirroring the dashboard app theme validators.
const (
	maxOrgAppNameRunes          = 60
	maxOrgBrandingPaletteColors = 12
)

// validateOrgBranding bounds the org-level branding overrides. Unknown JSON
// keys are already dropped by the struct round-trip; this only rejects values
// that would render incorrectly.
func validateOrgBranding(branding *models.OrgBranding) error {
	if branding == nil {
		return nil
	}
	if len([]rune(branding.AppName)) > maxOrgAppNameRunes {
		return fmt.Errorf("branding app_name must be at most %d characters", maxOrgAppNameRunes)
	}
	if branding.AccentColor != "" && !validate.IsHexColor(branding.AccentColor) {
		return fmt.Errorf("branding accent_color must be a hex color like #rrggbb")
	}
	if len(branding.DefaultChartPalette) > maxOrgBrandingPaletteColors {
		return fmt.Errorf("branding default_chart_palette must have at most %d colors", maxOrgBrandingPaletteColors)
	}
	for _, c := range branding.DefaultChartPalette {
		if !validate.IsHexColor(c) {
			return fmt.Errorf("branding default_chart_palette entries must be hex colors like #rrggbb")
		}
	}
	return nil
}

func (s *Server) handleUpdateOrgSettings(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	var req models.OrgSettings
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid body")
		return
	}
	if err := validateOrgBranding(req.Branding); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if req.Branding != nil {
		if writeLogoAttachmentError(w, s.validateLogoAttachment(r.Context(), claims.OrgID, req.Branding.LogoAttachmentID)) {
			return
		}
	}
	// Branding is replaced wholesale when provided: sending `"branding": {}` is
	// the documented clear path. An explicit JSON null decodes to a nil pointer
	// and is dropped by the struct's omitempty re-marshal, so it leaves the
	// stored value untouched (the settings merge only replaces provided keys).
	_, err := s.db.Pool.Exec(r.Context(),
		`UPDATE orgs SET settings = settings || $1::jsonb WHERE id = $2`,
		req, claims.OrgID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "update failed")
		return
	}
	writeJSON(w, http.StatusOK, req)
}

// orgBranding returns the org's branding settings, or nil when none are set.
// Dashboard read paths embed it so app surfaces render without a second
// request; a read failure deliberately degrades to nil rather than failing the
// whole dashboard payload.
func (s *Server) orgBranding(ctx context.Context, orgID string) *models.OrgBranding {
	var settingsJSON []byte
	if err := s.db.Pool.QueryRow(ctx, `SELECT settings FROM orgs WHERE id = $1`, orgID).Scan(&settingsJSON); err != nil {
		slog.Debug("org branding read failed", "org_id", orgID, "error", err)
		return nil
	}
	var settings models.OrgSettings
	if err := json.Unmarshal(settingsJSON, &settings); err != nil {
		slog.Debug("org branding decode failed", "org_id", orgID, "error", err)
		return nil
	}
	return settings.Branding
}

// orgHTMLPanelsEnabled reports whether html panels are enabled for the org.
// Absent settings mean enabled; a read failure degrades to enabled so a
// transient DB error never blanks a surface.
func (s *Server) orgHTMLPanelsEnabled(ctx context.Context, orgID string) bool {
	var settingsJSON []byte
	if err := s.db.Pool.QueryRow(ctx, `SELECT settings FROM orgs WHERE id = $1`, orgID).Scan(&settingsJSON); err != nil {
		slog.Debug("org settings read failed", "org_id", orgID, "error", err)
		return true
	}
	var settings models.OrgSettings
	if err := json.Unmarshal(settingsJSON, &settings); err != nil {
		return true
	}
	return settings.HTMLPanelsEnabled == nil || *settings.HTMLPanelsEnabled
}

// orgCustomCodeEnabled reports whether custom components are enabled for the
// org. Absent settings mean DISABLED (arbitrary code is opt-in); a read
// failure degrades to disabled so a transient DB error never enables code.
func (s *Server) orgCustomCodeEnabled(ctx context.Context, orgID string) bool {
	var settingsJSON []byte
	if err := s.db.Pool.QueryRow(ctx, `SELECT settings FROM orgs WHERE id = $1`, orgID).Scan(&settingsJSON); err != nil {
		slog.Debug("org settings read failed", "org_id", orgID, "error", err)
		return false
	}
	var settings models.OrgSettings
	if err := json.Unmarshal(settingsJSON, &settings); err != nil {
		return false
	}
	return settings.CustomCodeEnabled != nil && *settings.CustomCodeEnabled
}

// @Summary Get org output limits
// @Description Get the org's cell output byte caps. The stored values are
// @Description returned alongside the resolved (platform-clamped) values used at
// @Description runtime, plus the platform ceiling itself.
// @Tags org
// @Produce json
// @Success 200 {object} map[string]int64
// @Security BearerAuth
// @Router /org/output-limits [get]
func (s *Server) handleGetOrgOutputLimits(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	ctx := r.Context()

	var cellMax, inlineMax int64
	err := s.db.Pool.QueryRow(ctx,
		`SELECT cell_output_max_bytes, notebook_inline_outputs_max_bytes FROM orgs WHERE id = $1`,
		claims.OrgID,
	).Scan(&cellMax, &inlineMax)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}

	writeJSON(w, http.StatusOK, map[string]int64{
		"cell_output_max_bytes":                      cellMax,
		"cell_output_max_bytes_resolved":             config.ResolveOutputLimit(cellMax, s.outputLimitsMaxBytes),
		"notebook_inline_outputs_max_bytes":          inlineMax,
		"notebook_inline_outputs_max_bytes_resolved": config.ResolveOutputLimit(inlineMax, s.outputLimitsMaxBytes),
		"platform_max_bytes":                         s.outputLimitsMaxBytes,
	})
}

// @Summary Update org output limits
// @Description Set the org's per-cell output byte cap and/or notebook inline
// @Description output budget. Values must be non-negative; 0 means unlimited.
// @Tags org
// @Accept json
// @Produce json
// @Param request body object true "Output limits"
// @Success 200 {object} map[string]int64
// @Security BearerAuth
// @Router /org/output-limits [put]
func (s *Server) handleUpdateOrgOutputLimits(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	ctx := r.Context()

	var req struct {
		CellOutputMaxBytes            *int64 `json:"cell_output_max_bytes"`
		NotebookInlineOutputsMaxBytes *int64 `json:"notebook_inline_outputs_max_bytes"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid body")
		return
	}
	if req.CellOutputMaxBytes == nil && req.NotebookInlineOutputsMaxBytes == nil {
		writeError(w, http.StatusBadRequest, "at least one field must be provided")
		return
	}

	query := "UPDATE orgs SET"
	args := []any{}
	argN := 1
	if req.CellOutputMaxBytes != nil {
		if *req.CellOutputMaxBytes < 0 {
			writeError(w, http.StatusBadRequest, "cell_output_max_bytes must be non-negative")
			return
		}
		query += fmt.Sprintf(" cell_output_max_bytes = $%d,", argN)
		args = append(args, *req.CellOutputMaxBytes)
		argN++
	}
	if req.NotebookInlineOutputsMaxBytes != nil {
		if *req.NotebookInlineOutputsMaxBytes < 0 {
			writeError(w, http.StatusBadRequest, "notebook_inline_outputs_max_bytes must be non-negative")
			return
		}
		query += fmt.Sprintf(" notebook_inline_outputs_max_bytes = $%d,", argN)
		args = append(args, *req.NotebookInlineOutputsMaxBytes)
		argN++
	}
	query = strings.TrimSuffix(query, ",")
	query += fmt.Sprintf(", updated_at = NOW() WHERE id = $%d", argN)
	args = append(args, claims.OrgID)

	if _, err := s.db.Pool.Exec(ctx, query, args...); err != nil {
		writeError(w, http.StatusInternalServerError, "update failed")
		return
	}

	// Return the stored (unclamped) values for echo; the UI shows resolved values.
	writeJSON(w, http.StatusOK, map[string]int64{
		"cell_output_max_bytes":                      derefInt64(req.CellOutputMaxBytes),
		"cell_output_max_bytes_resolved":             config.ResolveOutputLimit(derefInt64(req.CellOutputMaxBytes), s.outputLimitsMaxBytes),
		"notebook_inline_outputs_max_bytes":          derefInt64(req.NotebookInlineOutputsMaxBytes),
		"notebook_inline_outputs_max_bytes_resolved": config.ResolveOutputLimit(derefInt64(req.NotebookInlineOutputsMaxBytes), s.outputLimitsMaxBytes),
		"platform_max_bytes":                         s.outputLimitsMaxBytes,
	})
}

func derefInt64(v *int64) int64 {
	if v == nil {
		return 0
	}
	return *v
}

// generateSecureToken returns a hex-encoded random token of the given byte length.
func generateSecureToken(byteLen int) (string, error) {
	b := make([]byte, byteLen)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
