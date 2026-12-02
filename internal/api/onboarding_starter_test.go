package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/api"
)

type starterResponse struct {
	NotebookID string `json:"notebook_id"`
	Created    bool   `json:"created"`
}

func postStarter(t *testing.T, srv *api.Server, token string) (int, starterResponse) {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/onboarding/starter-notebook", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	var out starterResponse
	if rec.Code == http.StatusOK {
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	}
	return rec.Code, out
}

func userAndOrgIDs(t *testing.T, srv *api.Server, email string) (userID, orgID string) {
	t.Helper()
	require.NoError(t, srv.DB().Pool.QueryRow(context.Background(),
		`SELECT u.id, m.org_id FROM users u JOIN org_members m ON m.user_id = u.id WHERE u.email = $1`,
		email).Scan(&userID, &orgID))
	return userID, orgID
}

func TestStarterNotebookCreatesOnce(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "starter@example.com", "Starter Org")
	ctx := context.Background()

	code, first := postStarter(t, srv, token)
	require.Equal(t, http.StatusOK, code)
	require.NotEmpty(t, first.NotebookID)
	require.True(t, first.Created)

	code, second := postStarter(t, srv, token)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, first.NotebookID, second.NotebookID)
	require.False(t, second.Created)

	var isHome bool
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT f.is_home FROM notebooks n JOIN folders f ON f.id = n.folder_id WHERE n.id = $1`,
		first.NotebookID).Scan(&isHome))
	require.True(t, isHome)

	var title string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT title FROM notebooks WHERE id = $1`, first.NotebookID).Scan(&title))
	require.Equal(t, "Your first notebook", title)

	var connectorType string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT c.type FROM notebooks n JOIN connectors c ON c.id = n.connector_id WHERE n.id = $1`,
		first.NotebookID).Scan(&connectorType))
	require.Equal(t, "demo", connectorType)

	type cellShape struct {
		Type     string
		Language string // "" when NULL
	}
	var shapes []cellShape
	rows, err := srv.DB().Pool.Query(ctx,
		`SELECT type, COALESCE(language, '') FROM cells WHERE notebook_id = $1 ORDER BY position`,
		first.NotebookID)
	require.NoError(t, err)
	for rows.Next() {
		var s cellShape
		require.NoError(t, rows.Scan(&s.Type, &s.Language))
		shapes = append(shapes, s)
	}
	rows.Close()
	require.NoError(t, rows.Err())
	require.Equal(t, []cellShape{
		{Type: "text", Language: ""},
		{Type: "code", Language: "sql"},
		{Type: "text", Language: ""},
	}, shapes)

	var sqlSource string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT source FROM cells WHERE notebook_id = $1 AND type = 'code'`, first.NotebookID).Scan(&sqlSource))
	require.Contains(t, sqlSource, "FROM sales")

	var actions []string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT actions FROM acl_entries
		 WHERE resource_type = 'notebook' AND resource_id = $1
		   AND subject_type = 'user'
		   AND subject_id = (SELECT id::text FROM users WHERE email = 'starter@example.com')`,
		first.NotebookID).Scan(&actions))
	require.ElementsMatch(t, []string{"view", "run", "edit", "share", "delete", "create"}, actions)
}

func TestStarterNotebookRecreatesAfterTrash(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "starter-trash@example.com", "Starter Org")
	ctx := context.Background()

	_, first := postStarter(t, srv, token)
	_, err := srv.DB().Pool.Exec(ctx, `UPDATE notebooks SET deleted_at = NOW() WHERE id = $1`, first.NotebookID)
	require.NoError(t, err)

	code, second := postStarter(t, srv, token)
	require.Equal(t, http.StatusOK, code)
	require.True(t, second.Created)
	require.NotEqual(t, first.NotebookID, second.NotebookID)
}

func TestStarterNotebookIsConcurrencySafe(t *testing.T) {
	srv := setupTestServer(t)
	const email = "starter-race@example.com"
	token := registerAndGetToken(t, srv, email, "Starter Org")
	ctx := context.Background()

	// Hold the user-row lock so every request reaches the handler's own
	// SELECT ... FOR UPDATE while the document is still empty. Without the
	// handler's lock the requests read the empty document concurrently and
	// each creates a notebook; this barrier makes that observable.
	tx, err := srv.DB().Pool.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(ctx)
	var raw []byte
	require.NoError(t, tx.QueryRow(ctx,
		`SELECT onboarding FROM users WHERE email = $1 FOR UPDATE`, email).Scan(&raw))

	const n = 5
	type result struct {
		code    int
		id      string
		created bool
	}
	results := make(chan result, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodPost, "/api/v1/onboarding/starter-notebook", nil)
			req.Header.Set("Authorization", "Bearer "+token)
			rec := httptest.NewRecorder()
			srv.ServeHTTP(rec, req)
			var out starterResponse
			if rec.Code == http.StatusOK {
				_ = json.Unmarshal(rec.Body.Bytes(), &out)
			}
			results <- result{rec.Code, out.NotebookID, out.Created}
		}()
	}
	// Give the requests time to block on the lock, then release the barrier.
	time.Sleep(200 * time.Millisecond)
	require.NoError(t, tx.Commit(ctx))

	wg.Wait()
	close(results)

	var ids []string
	created := 0
	for r := range results {
		require.Equal(t, http.StatusOK, r.code)
		ids = append(ids, r.id)
		if r.created {
			created++
		}
	}
	require.Equal(t, 1, created, "exactly one call creates the notebook")
	for _, id := range ids {
		require.Equal(t, ids[0], id)
	}

	var notebooks int
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT COUNT(*) FROM notebooks WHERE created_by = (SELECT id FROM users WHERE email = $1)`,
		email).Scan(&notebooks))
	require.Equal(t, 1, notebooks)
}

func TestStarterNotebookIgnoresForeignOrgStoredID(t *testing.T) {
	srv := setupTestServer(t)
	const emailA = "starter-foreign-a@example.com"
	tokenA := registerAndGetToken(t, srv, emailA, "Starter Org A")
	tokenB := registerAndGetToken(t, srv, "starter-foreign-b@example.com", "Starter Org B")
	ctx := context.Background()

	foreignID := createNotebook(t, srv, tokenB, "B's notebook")
	_, err := srv.DB().Pool.Exec(ctx,
		`UPDATE users SET onboarding = jsonb_build_object(
		   'version', 1, 'legacy', false, 'tours', '{}'::jsonb,
		   'starter_notebook_id', $1::text, 'checklist_dismissed', false)
		 WHERE email = $2`, foreignID, emailA)
	require.NoError(t, err)

	code, starter := postStarter(t, srv, tokenA)
	require.Equal(t, http.StatusOK, code)
	require.True(t, starter.Created)
	require.NotEqual(t, foreignID, starter.NotebookID)
}

func TestStarterNotebookCanonicalizesStoredIDs(t *testing.T) {
	srv := setupTestServer(t)
	const email = "starter-canonical@example.com"
	token := registerAndGetToken(t, srv, email, "Starter Org")
	ctx := context.Background()

	code, created := postStarter(t, srv, token)
	require.Equal(t, http.StatusOK, code)
	require.True(t, created.Created)
	canonical := created.NotebookID
	_, err := uuid.Parse(canonical)
	require.NoError(t, err)

	plant := func(stored string) {
		t.Helper()
		_, err := srv.DB().Pool.Exec(ctx,
			`UPDATE users SET onboarding = jsonb_build_object(
			   'version', 1, 'legacy', false, 'tours', '{}'::jsonb,
			   'starter_notebook_id', $1::text, 'checklist_dismissed', false)
			 WHERE email = $2`, stored, email)
		require.NoError(t, err)
	}

	// uuid.Parse accepts these non-canonical spellings, but Postgres only
	// accepts some of them: the handler must resolve them to the canonical
	// form instead of sending the stored string straight to the query.
	for _, stored := range []string{
		"urn:uuid:" + canonical,
		"{" + canonical + "}",
		strings.ToUpper(canonical),
	} {
		plant(stored)
		code, existing := postStarter(t, srv, token)
		require.Equal(t, http.StatusOK, code, "stored form %q", stored)
		require.False(t, existing.Created, "stored form %q", stored)
		require.Equal(t, canonical, existing.NotebookID, "stored form %q", stored)
	}

	var notebooks int
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT COUNT(*) FROM notebooks WHERE created_by = (SELECT id FROM users WHERE email = $1)`,
		email).Scan(&notebooks))
	require.Equal(t, 1, notebooks)
}

func TestStarterNotebookIgnoresSameOrgOtherUsersNotebook(t *testing.T) {
	srv := setupTestServer(t)
	const emailA = "starter-other-a@example.com"
	tokenA := registerAndGetToken(t, srv, emailA, "Starter Org A")
	userA, orgA := userAndOrgIDs(t, srv, emailA)
	ctx := context.Background()

	var otherID string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`INSERT INTO users (email, name) VALUES ('starter-other-person@example.com', 'Other')
		 RETURNING id`).Scan(&otherID))
	_, err := srv.DB().Pool.Exec(ctx,
		`INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, 'editor')`,
		orgA, otherID)
	require.NoError(t, err)

	var foreignID string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`INSERT INTO notebooks (org_id, title, created_by)
		 VALUES ($1, 'Someone else''s notebook', $2) RETURNING id`,
		orgA, otherID).Scan(&foreignID))

	_, err = srv.DB().Pool.Exec(ctx,
		`UPDATE users SET onboarding = jsonb_build_object(
		   'version', 1, 'legacy', false, 'tours', '{}'::jsonb,
		   'starter_notebook_id', $1::text, 'checklist_dismissed', false)
		 WHERE email = $2`, foreignID, emailA)
	require.NoError(t, err)

	code, starter := postStarter(t, srv, tokenA)
	require.Equal(t, http.StatusOK, code)
	require.True(t, starter.Created)
	require.NotEqual(t, foreignID, starter.NotebookID)

	var orgID, creator string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT org_id, created_by FROM notebooks WHERE id = $1`,
		starter.NotebookID).Scan(&orgID, &creator))
	require.Equal(t, orgA, orgID)
	require.Equal(t, userA, creator)
}

func TestStarterNotebookIgnoresOtherOrgNotebookOfSameUser(t *testing.T) {
	srv := setupTestServer(t)
	const emailA = "starter-two-orgs@example.com"
	tokenA := registerAndGetToken(t, srv, emailA, "Starter Org A")
	userA, orgA := userAndOrgIDs(t, srv, emailA)
	ctx := context.Background()

	var orgB string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`INSERT INTO orgs (name, slug) VALUES ('Starter Org B', $1) RETURNING id`,
		"starter-org-b-"+uuid.NewString()).Scan(&orgB))
	_, err := srv.DB().Pool.Exec(ctx,
		`INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, 'editor')`,
		orgB, userA)
	require.NoError(t, err)

	var foreignID string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`INSERT INTO notebooks (org_id, title, created_by)
		 VALUES ($1, 'Notebook in another org', $2) RETURNING id`,
		orgB, userA).Scan(&foreignID))

	_, err = srv.DB().Pool.Exec(ctx,
		`UPDATE users SET onboarding = jsonb_build_object(
		   'version', 1, 'legacy', false, 'tours', '{}'::jsonb,
		   'starter_notebook_id', $1::text, 'checklist_dismissed', false)
		 WHERE email = $2`, foreignID, emailA)
	require.NoError(t, err)

	// Token A acts in org A; the planted notebook belongs to org B.
	code, starter := postStarter(t, srv, tokenA)
	require.Equal(t, http.StatusOK, code)
	require.True(t, starter.Created)
	require.NotEqual(t, foreignID, starter.NotebookID)

	var orgID string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT org_id FROM notebooks WHERE id = $1`, starter.NotebookID).Scan(&orgID))
	require.Equal(t, orgA, orgID)
}

func TestStarterNotebookPreservesToursAndLegacy(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "starter-merge@example.com", "Starter Org")

	code, _ := doOnboarding(t, srv, token, http.MethodPatch, `{"tour":"files","status":"completed"}`)
	require.Equal(t, http.StatusOK, code)
	_, starter := postStarter(t, srv, token)
	require.NotEmpty(t, starter.NotebookID)

	code, doc := doOnboarding(t, srv, token, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, "completed", doc.Tours["files"].Status)
	require.Equal(t, starter.NotebookID, doc.StarterNotebookID)

	// legacy survives the starter write.
	token2 := registerAndGetToken(t, srv, "starter-legacy@example.com", "Starter Org 2")
	_, _ = srv.DB().Pool.Exec(context.Background(),
		`UPDATE users SET onboarding = '{"version":1,"legacy":true,"tours":{}}'::jsonb WHERE email = 'starter-legacy@example.com'`)
	_, legacyStarter := postStarter(t, srv, token2)
	require.NotEmpty(t, legacyStarter.NotebookID)
	_, legacyDoc := doOnboarding(t, srv, token2, http.MethodGet, "")
	require.True(t, legacyDoc.Legacy)
	require.Equal(t, legacyStarter.NotebookID, legacyDoc.StarterNotebookID)
}

func TestStarterNotebookHealsMalformedStoredID(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "starter-malformed@example.com", "Starter Org")
	_, err := srv.DB().Pool.Exec(context.Background(),
		`UPDATE users SET onboarding = '{"version":1,"starter_notebook_id":"not-a-uuid","tours":{}}'::jsonb WHERE email = 'starter-malformed@example.com'`)
	require.NoError(t, err)

	// A decodable document with a non-UUID id must not abort the transaction:
	// the handler recreates the notebook and rewrites the document.
	code, first := postStarter(t, srv, token)
	require.Equal(t, http.StatusOK, code)
	require.True(t, first.Created)
	_, err = uuid.Parse(first.NotebookID)
	require.NoError(t, err)

	code, second := postStarter(t, srv, token)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, first.NotebookID, second.NotebookID)
	require.False(t, second.Created)
}

func TestStarterNotebookPreservesUnknownTopLevelKeys(t *testing.T) {
	srv := setupTestServer(t)
	const email = "starter-unknown-keys@example.com"
	token := registerAndGetToken(t, srv, email, "Starter Org")
	_, err := srv.DB().Pool.Exec(context.Background(),
		`UPDATE users SET onboarding = '{"version":1,"tours":{},"future_key":{"n":1}}'::jsonb WHERE email = $1`,
		email)
	require.NoError(t, err)

	code, starter := postStarter(t, srv, token)
	require.Equal(t, http.StatusOK, code)
	require.True(t, starter.Created)

	var raw []byte
	require.NoError(t, srv.DB().Pool.QueryRow(context.Background(),
		`SELECT onboarding FROM users WHERE email = $1`, email).Scan(&raw))
	var stored map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(raw, &stored))
	require.Contains(t, stored, "future_key")
	require.JSONEq(t, `{"n":1}`, string(stored["future_key"]))

	var doc onboardingState
	require.NoError(t, json.Unmarshal(raw, &doc))
	require.Equal(t, starter.NotebookID, doc.StarterNotebookID)
}

func TestStarterNotebookRejectsUndecodableDocument(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "starter-corrupt@example.com", "Starter Org")
	_, err := srv.DB().Pool.Exec(context.Background(),
		`UPDATE users SET onboarding = '{"version":1,"legacy":{"future":true}}'::jsonb WHERE email = 'starter-corrupt@example.com'`)
	require.NoError(t, err)

	code, _ := postStarter(t, srv, token)
	require.Equal(t, http.StatusInternalServerError, code)

	var notebooks int
	require.NoError(t, srv.DB().Pool.QueryRow(context.Background(),
		`SELECT COUNT(*) FROM notebooks WHERE created_by = (SELECT id FROM users WHERE email = 'starter-corrupt@example.com')`).Scan(&notebooks))
	require.Equal(t, 0, notebooks)
}
