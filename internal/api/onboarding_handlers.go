package api

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"
)

const (
	onboardingVersion = 1
	onboardingMaxStep = 20
)

var onboardingTourIDs = map[string]struct{}{
	"notebook": {}, "files": {}, "connectors": {},
	"dashboards": {}, "sharing": {}, "agents": {},
}

type onboardingTour struct {
	Status string `json:"status"`
	// Step is the last visited step; 0 means "no resume point".
	Step        int        `json:"step,omitempty"`
	CompletedAt *time.Time `json:"completed_at,omitempty"`
}

type onboardingDoc struct {
	Version            int                       `json:"version"`
	Legacy             bool                      `json:"legacy"`
	Tours              map[string]onboardingTour `json:"tours"`
	StarterNotebookID  string                    `json:"starter_notebook_id"`
	StarterDashboardID string                    `json:"starter_dashboard_id"`
	ChecklistDismissed bool                      `json:"checklist_dismissed"`
}

// emptyOnboarding is the document a user without stored progress starts from.
func emptyOnboarding() onboardingDoc {
	return onboardingDoc{Version: onboardingVersion, Tours: map[string]onboardingTour{}}
}

// decodeOnboarding is the strict write-path decoder: it pins the server-owned
// version and guarantees a non-nil Tours map, but returns the storage error
// instead of masking it, so a caller never overwrites a document it could not
// read. Every writer of users.onboarding must lock the users row first
// (SELECT ... FOR UPDATE) because the document is a read-modify-write merge.
func decodeOnboarding(raw []byte) (onboardingDoc, error) {
	if len(raw) == 0 {
		return emptyOnboarding(), nil
	}
	doc := emptyOnboarding()
	if err := json.Unmarshal(raw, &doc); err != nil {
		return emptyOnboarding(), err
	}
	doc.Version = onboardingVersion
	if doc.Tours == nil {
		doc.Tours = map[string]onboardingTour{}
	}
	return doc, nil
}

// errOnboardingNewer marks a stored document written by a newer build. Writers
// refuse it rather than overwrite fields they do not understand.
var errOnboardingNewer = errors.New("onboarding document is newer")

// decodeOnboardingForWrite decodes the stored document and refuses one whose
// recorded version is newer than this build understands, so an older replica
// cannot downgrade a newer document. Every caller decodes before merging.
func decodeOnboardingForWrite(raw []byte) (onboardingDoc, error) {
	doc, err := decodeOnboarding(raw)
	if err != nil {
		return doc, err
	}
	if len(raw) == 0 {
		return doc, nil
	}
	var stored struct {
		Version int `json:"version"`
	}
	if err := json.Unmarshal(raw, &stored); err != nil {
		return onboardingDoc{}, err
	}
	if stored.Version > onboardingVersion {
		return onboardingDoc{}, errOnboardingNewer
	}
	return doc, nil
}

// encodeOnboardingMerged overlays the fields this build owns on the raw stored
// document, keeping every unknown top-level key a newer build may have written.
func encodeOnboardingMerged(raw []byte, doc onboardingDoc) ([]byte, error) {
	merged := map[string]json.RawMessage{}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &merged); err != nil {
			return nil, err
		}
		if merged == nil {
			merged = map[string]json.RawMessage{}
		}
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return nil, err
	}
	var known map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &known); err != nil {
		return nil, err
	}
	for k, v := range known {
		merged[k] = v
	}
	return json.Marshal(merged)
}

// normalizeOnboarding is the lenient read path: anything unparseable degrades
// to a legacy document, because GET must keep working on a corrupt row and the
// client must never mistake corruption for a brand-new account (which would
// re-run the first-run flow).
func normalizeOnboarding(raw []byte) onboardingDoc {
	doc, err := decodeOnboarding(raw)
	if err != nil {
		return onboardingDoc{
			Version: onboardingVersion,
			Legacy:  true,
			Tours:   map[string]onboardingTour{},
		}
	}
	return doc
}

// @Summary Get onboarding progress
// @Description Returns the caller's tour progress. Absent keys mean "not started".
// @Tags onboarding
// @Produce json
// @Success 200 {object} object
// @Security BearerAuth
// @Router /onboarding [get]
func (s *Server) handleGetOnboarding(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	w.Header().Set("Cache-Control", "private, no-store")
	var raw []byte
	if err := s.db.Pool.QueryRow(r.Context(),
		`SELECT onboarding FROM users WHERE id = $1`, claims.UserID).Scan(&raw); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load onboarding")
		return
	}
	writeJSON(w, http.StatusOK, normalizeOnboarding(raw))
}

type onboardingPatchRequest struct {
	Tour               *string `json:"tour"`
	Status             *string `json:"status"`
	Step               *int    `json:"step"`
	ChecklistDismissed *bool   `json:"checklist_dismissed"`
}

// @Summary Update onboarding progress
// @Description Merges one tour transition and/or the checklist dismissal into the caller's document.
// @Tags onboarding
// @Accept json
// @Produce json
// @Success 200 {object} object
// @Failure 400 {object} map[string]string
// @Failure 413 {object} map[string]string
// @Security BearerAuth
// @Router /onboarding [patch]
func (s *Server) handlePatchOnboarding(w http.ResponseWriter, r *http.Request) {
	claims := ClaimsFromContext(r.Context())
	w.Header().Set("Cache-Control", "private, no-store")
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
	r.Body.Close()
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "request body too large")
			return
		}
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	// The map decode rejects non-object bodies (null, arrays, scalars) and
	// trailing garbage before the typed decode can drop unknown keys.
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil || fields == nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	var req onboardingPatchRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Tour == nil && req.ChecklistDismissed == nil {
		writeError(w, http.StatusBadRequest, "no recognized fields to update")
		return
	}
	if req.Tour == nil && (req.Status != nil || req.Step != nil) {
		writeError(w, http.StatusBadRequest, "status or step requires tour")
		return
	}
	if req.Tour != nil {
		if _, ok := onboardingTourIDs[*req.Tour]; !ok {
			writeError(w, http.StatusBadRequest, "unknown tour")
			return
		}
		if req.Status == nil && req.Step == nil {
			writeError(w, http.StatusBadRequest, "status or step is required with tour")
			return
		}
	}
	if req.Status != nil {
		switch *req.Status {
		case "seen", "completed", "skipped":
		default:
			writeError(w, http.StatusBadRequest, "unknown status")
			return
		}
	}
	if req.Step != nil && (*req.Step < 0 || *req.Step > onboardingMaxStep) {
		writeError(w, http.StatusBadRequest, "step out of range")
		return
	}

	ctx := r.Context()
	tx, err := s.db.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update onboarding")
		return
	}
	defer tx.Rollback(ctx)

	// Every writer of users.onboarding must lock the users row first: the
	// document is a read-modify-write merge.
	var raw []byte
	if err := tx.QueryRow(ctx, `SELECT onboarding FROM users WHERE id = $1 FOR UPDATE`, claims.UserID).Scan(&raw); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load onboarding")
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
	if req.Tour != nil {
		tour, exists := doc.Tours[*req.Tour]
		if !exists && req.Status == nil {
			// A step-only patch opens the tour; "seen" keeps the frontend's
			// closed status union valid.
			tour.Status = "seen"
		}
		if req.Status != nil {
			tour.Status = *req.Status
			if *req.Status == "completed" {
				now := time.Now().UTC()
				tour.CompletedAt = &now
			}
		}
		if req.Step != nil {
			tour.Step = *req.Step
		}
		if tour.Status == "" {
			tour.Status = "seen"
		}
		doc.Tours[*req.Tour] = tour
	}
	if req.ChecklistDismissed != nil {
		doc.ChecklistDismissed = *req.ChecklistDismissed
	}

	encoded, err := encodeOnboardingMerged(raw, doc)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to encode onboarding")
		return
	}
	if _, err := tx.Exec(ctx, `UPDATE users SET onboarding = $1 WHERE id = $2`, encoded, claims.UserID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update onboarding")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update onboarding")
		return
	}
	writeJSON(w, http.StatusOK, doc)
}
