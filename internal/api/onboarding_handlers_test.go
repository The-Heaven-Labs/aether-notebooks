package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/api"
)

type onboardingTourState struct {
	Status      string  `json:"status"`
	Step        int     `json:"step"`
	CompletedAt *string `json:"completed_at"`
}

type onboardingState struct {
	Version            int                            `json:"version"`
	Legacy             bool                           `json:"legacy"`
	Tours              map[string]onboardingTourState `json:"tours"`
	StarterNotebookID  string                         `json:"starter_notebook_id"`
	ChecklistDismissed bool                           `json:"checklist_dismissed"`
}

// doOnboardingHTTP sends a request to the onboarding endpoint and returns the
// raw recorder for tests that inspect headers or the response shape.
func doOnboardingHTTP(t *testing.T, srv *api.Server, token, method, body string) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = bytes.NewBufferString(body)
	}
	req := httptest.NewRequest(method, "/api/v1/onboarding", reader)
	req.Header.Set("Authorization", "Bearer "+token)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	return rec
}

// doOnboarding sends a request to the onboarding endpoint and decodes the
// document on 200. It returns the status code for the error-path tests.
func doOnboarding(t *testing.T, srv *api.Server, token, method, body string) (int, onboardingState) {
	t.Helper()
	rec := doOnboardingHTTP(t, srv, token, method, body)
	var doc onboardingState
	if rec.Code == http.StatusOK {
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &doc))
	}
	return rec.Code, doc
}

// seedOnboarding writes a raw document for email, bypassing the API so tests
// can start from states a client could not produce (legacy, corrupt rows).
func seedOnboarding(t *testing.T, srv *api.Server, email, doc string) {
	t.Helper()
	_, err := srv.DB().Pool.Exec(context.Background(),
		`UPDATE users SET onboarding = $1::jsonb WHERE email = $2`, doc, email)
	require.NoError(t, err)
}

// tourJSON returns one tour's raw JSON object from a 200 onboarding response,
// so tests can assert key presence (completed_at is omitted until completed).
func tourJSON(t *testing.T, rec *httptest.ResponseRecorder, id string) map[string]json.RawMessage {
	t.Helper()
	var body struct {
		Tours map[string]map[string]json.RawMessage `json:"tours"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	return body.Tours[id]
}

func TestOnboardingGetDefaults(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "onboarding-defaults@example.com", "Onboarding Org")

	rec := doOnboardingHTTP(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "private, no-store", rec.Header().Get("Cache-Control"))
	var keys map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &keys))
	require.Contains(t, keys, "legacy")
	require.Contains(t, keys, "starter_notebook_id")
	require.Contains(t, keys, "checklist_dismissed")

	var doc onboardingState
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &doc))
	require.Equal(t, 1, doc.Version)
	require.False(t, doc.Legacy)
	require.NotNil(t, doc.Tours)
	require.Empty(t, doc.Tours)
}

func TestOnboardingPatchMergesTours(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "onboarding-patch@example.com", "Onboarding Org")

	code, doc := doOnboarding(t, srv, token, http.MethodPatch, `{"tour":"notebook","status":"seen","step":2}`)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, "seen", doc.Tours["notebook"].Status)
	require.Equal(t, 2, doc.Tours["notebook"].Step)

	code, doc = doOnboarding(t, srv, token, http.MethodPatch, `{"tour":"notebook","status":"completed","step":7}`)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, "completed", doc.Tours["notebook"].Status)
	require.NotNil(t, doc.Tours["notebook"].CompletedAt)

	code, _ = doOnboarding(t, srv, token, http.MethodPatch, `{"tour":"files","status":"skipped"}`)
	require.Equal(t, http.StatusOK, code)

	// Read back through GET: the merged document must be persisted, not just
	// echoed in the PATCH response.
	rec := doOnboardingHTTP(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, rec.Code)
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &doc))
	require.Equal(t, "completed", doc.Tours["notebook"].Status)
	require.Equal(t, 7, doc.Tours["notebook"].Step)
	require.NotNil(t, doc.Tours["notebook"].CompletedAt)
	require.Equal(t, "skipped", doc.Tours["files"].Status)
	require.Contains(t, tourJSON(t, rec, "notebook"), "completed_at")
	require.NotContains(t, tourJSON(t, rec, "files"), "completed_at")
}

func TestOnboardingLegacyIsServerOwned(t *testing.T) {
	const email = "onboarding-legacy@example.com"
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, email, "Onboarding Org")
	seedOnboarding(t, srv, email,
		`{"version":1,"legacy":true,"tours":{"notebook":{"status":"seen","step":2}}}`)

	// A legacy-only patch has no recognized fields: rejected, and the stored
	// document (including the existing tour) is untouched.
	code, _ := doOnboarding(t, srv, token, http.MethodPatch, `{"legacy":false}`)
	require.Equal(t, http.StatusBadRequest, code)
	code, doc := doOnboarding(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code)
	require.True(t, doc.Legacy)
	require.Equal(t, "seen", doc.Tours["notebook"].Status)
	require.Equal(t, 2, doc.Tours["notebook"].Step)

	// A valid tour patch still applies while the unknown legacy key is ignored.
	code, doc = doOnboarding(t, srv, token, http.MethodPatch,
		`{"tour":"notebook","status":"completed","step":7,"legacy":false}`)
	require.Equal(t, http.StatusOK, code)
	require.True(t, doc.Legacy)

	code, doc = doOnboarding(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code)
	require.True(t, doc.Legacy)
	require.Equal(t, "completed", doc.Tours["notebook"].Status)
	require.Equal(t, 7, doc.Tours["notebook"].Step)
}

func TestOnboardingChecklistRoundTrip(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "onboarding-checklist@example.com", "Onboarding Org")

	rec := doOnboardingHTTP(t, srv, token, http.MethodPatch, `{"checklist_dismissed":true}`)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "private, no-store", rec.Header().Get("Cache-Control"))
	var keys map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &keys))
	require.Contains(t, keys, "legacy")
	require.Contains(t, keys, "starter_notebook_id")
	require.Contains(t, keys, "checklist_dismissed")

	code, doc := doOnboarding(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code)
	require.True(t, doc.ChecklistDismissed)

	code, _ = doOnboarding(t, srv, token, http.MethodPatch, `{"checklist_dismissed":false}`)
	require.Equal(t, http.StatusOK, code)
	_, doc = doOnboarding(t, srv, token, http.MethodGet, "")
	require.False(t, doc.ChecklistDismissed)
}

func TestOnboardingStepOnlyOpensTour(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "onboarding-step-only@example.com", "Onboarding Org")

	code, _ := doOnboarding(t, srv, token, http.MethodPatch, `{"tour":"notebook","step":2}`)
	require.Equal(t, http.StatusOK, code)
	code, doc := doOnboarding(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, "seen", doc.Tours["notebook"].Status)
	require.Equal(t, 2, doc.Tours["notebook"].Step)

	// Step 0 is a valid resume point and still opens the tour.
	code, _ = doOnboarding(t, srv, token, http.MethodPatch, `{"tour":"files","step":0}`)
	require.Equal(t, http.StatusOK, code)
	rec := doOnboardingHTTP(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, rec.Code)
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &doc))
	require.Equal(t, "seen", doc.Tours["files"].Status)
	require.Equal(t, 0, doc.Tours["files"].Step)
	require.NotContains(t, tourJSON(t, rec, "files"), "completed_at")
}

func TestOnboardingPatchRejectsOversizedBody(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "onboarding-oversized@example.com", "Onboarding Org")

	body := `{"tour":"notebook","status":"seen","pad":"` + strings.Repeat("x", 70<<10) + `"}`
	code, _ := doOnboarding(t, srv, token, http.MethodPatch, body)
	require.Equal(t, http.StatusRequestEntityTooLarge, code)

	// The rejected request must not have stored anything.
	code, doc := doOnboarding(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code)
	require.Empty(t, doc.Tours)
}

func TestOnboardingNewerDocumentIsRefused(t *testing.T) {
	const email = "onboarding-version@example.com"
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, email, "Onboarding Org")
	const newer = `{"version":2,"legacy":false,"tours":{"notebook":{"status":"seen","step":3}},"future_key":true}`
	seedOnboarding(t, srv, email, newer)

	// GET stays readable; this build pins the version it serves.
	code, doc := doOnboarding(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, 1, doc.Version)

	// A write from an older replica must never downgrade a newer document.
	rec := doOnboardingHTTP(t, srv, token, http.MethodPatch, `{"checklist_dismissed":true}`)
	require.Equal(t, http.StatusConflict, rec.Code)
	require.Contains(t, rec.Body.String(), "onboarding document is newer")

	var stored string
	require.NoError(t, srv.DB().Pool.QueryRow(context.Background(),
		`SELECT onboarding::text FROM users WHERE email = $1`, email).Scan(&stored))
	require.JSONEq(t, newer, stored)
}

// TestOnboardingPatchPreservesUnknownKeys pins that a write from this build
// never drops keys a newer build added to the document.
func TestOnboardingPatchPreservesUnknownKeys(t *testing.T) {
	const email = "onboarding-unknown-keys@example.com"
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, email, "Onboarding Org")
	seedOnboarding(t, srv, email,
		`{"version":1,"tours":{},"future_panel":{"enabled":true},"newer_list":[1,2]}`)

	code, _ := doOnboarding(t, srv, token, http.MethodPatch, `{"tour":"files","status":"seen"}`)
	require.Equal(t, http.StatusOK, code)

	var stored map[string]json.RawMessage
	var raw []byte
	require.NoError(t, srv.DB().Pool.QueryRow(context.Background(),
		`SELECT onboarding FROM users WHERE email = $1`, email).Scan(&raw))
	require.NoError(t, json.Unmarshal(raw, &stored))
	require.Contains(t, stored, "future_panel")
	require.JSONEq(t, `{"enabled":true}`, string(stored["future_panel"]))
	require.Contains(t, stored, "newer_list")
	require.JSONEq(t, `[1,2]`, string(stored["newer_list"]))

	var doc onboardingState
	require.NoError(t, json.Unmarshal(raw, &doc))
	require.Equal(t, "seen", doc.Tours["files"].Status)
}

// TestOnboardingCorruptDocumentReadsAsLegacy pins that a corrupt row is served
// as legacy rather than looking like a brand-new account (which would re-run
// the first-run flow).
func TestOnboardingCorruptDocumentReadsAsLegacy(t *testing.T) {
	const email = "onboarding-corrupt-read@example.com"
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, email, "Onboarding Org")
	seedOnboarding(t, srv, email, `{"version":1,"legacy":{"future":true},"tours":{}}`)

	code, doc := doOnboarding(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code)
	require.True(t, doc.Legacy)
	require.Equal(t, 1, doc.Version)
	require.NotNil(t, doc.Tours)
	require.Empty(t, doc.Tours)
}

func TestOnboardingPatchRejectsUndecodableDocument(t *testing.T) {
	const email = "onboarding-corrupt@example.com"
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, email, "Onboarding Org")
	const corrupt = `{"version":1,"legacy":{"future":true},"tours":{"notebook":{"status":"seen","step":2}}}`
	seedOnboarding(t, srv, email, corrupt)

	code, _ := doOnboarding(t, srv, token, http.MethodPatch, `{"checklist_dismissed":true}`)
	require.Equal(t, http.StatusInternalServerError, code)

	// The write path must never replace a document it could not decode.
	var stored string
	require.NoError(t, srv.DB().Pool.QueryRow(context.Background(),
		`SELECT onboarding::text FROM users WHERE email = $1`, email).Scan(&stored))
	require.JSONEq(t, corrupt, stored)

	// GET stays lenient on the same row.
	code, _ = doOnboarding(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code)
}

func TestOnboardingPatchValidation(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "onboarding-invalid@example.com", "Onboarding Org")

	for _, body := range []string{
		`{"tour":"nope","status":"seen"}`,
		`{"tour":"notebook","status":"done"}`,
		`{"tour":"notebook","step":99}`,
		`{"tour":"notebook","step":-1}`,
		`{"tour":"notebook"}`,
		`{"status":"seen"}`,
		`{"checklist_dismissed":true,"status":"seen"}`,
		`{"legacy":true}`,
		`{"foo":1}`,
		`{"tour":null}`,
		`{}`,
		`null`,
		`[]`,
		`"x"`,
		`123`,
		`{"tour":"notebook","status":"seen"} garbage`,
	} {
		code, _ := doOnboarding(t, srv, token, http.MethodPatch, body)
		require.Equalf(t, http.StatusBadRequest, code, "body %s", body)
	}

	// All rejected bodies left the document untouched.
	code, doc := doOnboarding(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code)
	require.Empty(t, doc.Tours)
	require.False(t, doc.ChecklistDismissed)
}

func TestOnboardingIsPerUser(t *testing.T) {
	srv := setupTestServer(t)
	tokenA := registerAndGetToken(t, srv, "onboarding-a@example.com", "Onboarding Org A")
	tokenB := registerAndGetToken(t, srv, "onboarding-b@example.com", "Onboarding Org B")

	code, _ := doOnboarding(t, srv, tokenA, http.MethodPatch, `{"tour":"files","status":"completed"}`)
	require.Equal(t, http.StatusOK, code)

	_, doc := doOnboarding(t, srv, tokenA, http.MethodGet, "")
	require.Equal(t, "completed", doc.Tours["files"].Status)

	_, doc = doOnboarding(t, srv, tokenB, http.MethodGet, "")
	require.Empty(t, doc.Tours)
}
