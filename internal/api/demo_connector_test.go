package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/the-heaven-labs/aether/internal/api"
	"github.com/the-heaven-labs/aether/internal/crypto"
	"github.com/the-heaven-labs/aether/internal/sso"
)

// demoConnectorRow lists connectors and returns the org's single built-in
// sample connector row.
func demoConnectorRow(t *testing.T, srv *api.Server, token string) map[string]any {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/connectors", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	var rows []map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &rows))
	var demo map[string]any
	for _, row := range rows {
		if row["type"] == "demo" {
			require.Nil(t, demo, "expected exactly one demo connector")
			demo = row
		}
	}
	require.NotNil(t, demo, "demo connector not seeded")
	return demo
}

func TestDemoConnectorSeededPerOrg(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-seed@example.com", "Demo Org")
	demo := demoConnectorRow(t, srv, token)
	require.Equal(t, "Sample data", demo["name"])
	require.Equal(t, true, demo["is_demo"])
}

func TestDemoConnectorReservedType(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-reserved@example.com", "Demo Org")

	req := httptest.NewRequest(http.MethodPost, "/api/v1/connectors",
		bytes.NewBufferString(`{"name":"mine","type":"demo","config":{}}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusBadRequest, rec.Code)
	require.Contains(t, rec.Body.String(), "connector type is reserved")
}

func TestDemoConnectorCannotBeDeletedOrEdited(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-guard@example.com", "Demo Org")
	demo := demoConnectorRow(t, srv, token)
	id, _ := demo["id"].(string)
	require.NotEmpty(t, id)

	req := httptest.NewRequest(http.MethodDelete, "/api/v1/connectors/"+id, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusBadRequest, rec.Code)

	req = httptest.NewRequest(http.MethodPut, "/api/v1/connectors/"+id,
		bytes.NewBufferString(`{"name":"renamed"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusBadRequest, rec.Code)

	req = httptest.NewRequest(http.MethodGet, "/api/v1/connectors/"+id, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec = httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	var got map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	require.Equal(t, true, got["is_demo"])
}

// TestDemoConnectorCannotBeLinkedToWarehouse pins the reserved demo connector
// out of warehouse management: an admin can never attach the sample dataset to
// a warehouse (which would make it a managed, provisioned connector).
func TestDemoConnectorCannotBeLinkedToWarehouse(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-warehouse@example.com", "Demo Org")
	demo := demoConnectorRow(t, srv, token)
	id, _ := demo["id"].(string)
	require.NotEmpty(t, id)

	req := httptest.NewRequest(http.MethodPost, "/api/v1/warehouses",
		bytes.NewBufferString(`{"name":"Demo Warehouse"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var warehouse map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &warehouse))
	warehouseID, _ := warehouse["id"].(string)
	require.NotEmpty(t, warehouseID)

	req = httptest.NewRequest(http.MethodPut, "/api/v1/connectors/"+id+"/warehouse",
		bytes.NewBufferString(`{"warehouse_id":"`+warehouseID+`"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusBadRequest, rec.Code, rec.Body.String())
	require.Contains(t, rec.Body.String(), "the sample connector cannot be edited")

	var linked *string
	require.NoError(t, srv.DB().Pool.QueryRow(context.Background(),
		`SELECT warehouse_id::text FROM connectors WHERE id = $1`, id).Scan(&linked))
	require.Nil(t, linked, "the demo connector must stay unmanaged")

	// An explicit unlink is also an edit and is refused the same way.
	req = httptest.NewRequest(http.MethodPut, "/api/v1/connectors/"+id+"/warehouse",
		bytes.NewBufferString(`{"warehouse_id":null}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusBadRequest, rec.Code, rec.Body.String())
	require.Contains(t, rec.Body.String(), "the sample connector cannot be edited")
}

func TestDemoConnectorHiddenFromSearch(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-search@example.com", "Demo Org")
	demo := demoConnectorRow(t, srv, token)
	demoID, _ := demo["id"].(string)
	require.NotEmpty(t, demoID)

	// A real connector with the same name proves the exclusion is by id/flag,
	// not by the title string.
	realID := createNamedConnector(t, srv, token, "Sample data")
	require.NotEmpty(t, realID)

	req := httptest.NewRequest(http.MethodGet, "/api/v1/search?q=Sample&types=connector", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)

	var resp searchResponseBody
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &resp))
	var ids []string
	for _, group := range resp.Groups {
		if group.ResourceType != "connector" {
			continue
		}
		for _, result := range group.Results {
			ids = append(ids, result.ID)
		}
	}
	require.Contains(t, ids, realID, "a real connector with the same name must be returned")
	require.NotContains(t, ids, demoID, "the demo connector must never be returned")
}

// createNamedConnector posts a postgres connector with the given name and
// returns its id.
func createNamedConnector(t *testing.T, srv *api.Server, token, name string) string {
	t.Helper()
	body, _ := json.Marshal(map[string]any{
		"name": name,
		"type": "postgres",
		"config": map[string]any{
			"host": "localhost", "port": 5432,
			"user": "aether", "password": "aether_dev", "database": "aether",
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/connectors", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var resp map[string]any
	require.NoError(t, json.NewDecoder(rec.Body).Decode(&resp))
	id, _ := resp["id"].(string)
	require.NotEmpty(t, id)
	return id
}

func TestDemoConnectorHiddenFromTrashAndCannotBeRestored(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-trash@example.com", "Demo Org")
	demo := demoConnectorRow(t, srv, token)
	id, _ := demo["id"].(string)

	// Simulate the pre-guard state directly.
	_, err := srv.DB().Pool.Exec(context.Background(),
		`UPDATE connectors SET deleted_at = NOW() WHERE id = $1`, id)
	require.NoError(t, err)

	req := httptest.NewRequest(http.MethodGet, "/api/v1/trash", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	require.NotContains(t, rec.Body.String(), id)

	req = httptest.NewRequest(http.MethodPost, "/api/v1/trash/restore",
		bytes.NewBufferString(`{"type":"connector","id":"`+id+`"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusBadRequest, rec.Code)
}

func TestBackfillResurrectsSoftDeletedDemoInPlace(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-backfill@example.com", "Demo Org")
	demo := demoConnectorRow(t, srv, token)
	id, _ := demo["id"].(string)

	_, err := srv.DB().Pool.Exec(context.Background(),
		`UPDATE connectors SET deleted_at = NOW() WHERE id = $1`, id)
	require.NoError(t, err)

	srv.BackfillDemoConnectors(context.Background())

	again := demoConnectorRow(t, srv, token)
	require.Equal(t, id, again["id"], "backfill must resurrect the same row")
	var deletedAt *string
	require.NoError(t, srv.DB().Pool.QueryRow(context.Background(),
		`SELECT deleted_at::text FROM connectors WHERE id = $1`, id).Scan(&deletedAt))
	require.Nil(t, deletedAt)
}

// TestBackfillHealsOrgWithoutEveryoneGroup reproduces an org created by a path
// that forgot the Everyone group (and lost its demo row entirely): the
// INSERT … SELECT ACL upsert would silently grant nothing, so seeding must
// create the group itself.
func TestBackfillHealsOrgWithoutEveryoneGroup(t *testing.T) {
	srv := setupTestServer(t)
	ctx := context.Background()
	token := registerAndGetToken(t, srv, "demo-heal@example.com", "Demo Org")
	demo := demoConnectorRow(t, srv, token)
	id, _ := demo["id"].(string)

	var orgID string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT org_id FROM connectors WHERE id = $1`, id).Scan(&orgID))

	// group_members cascades with the group; connectors have no FK dependents.
	_, err := srv.DB().Pool.Exec(ctx,
		`DELETE FROM groups WHERE org_id = $1 AND name = 'Everyone'`, orgID)
	require.NoError(t, err)
	_, err = srv.DB().Pool.Exec(ctx, `DELETE FROM connectors WHERE id = $1`, id)
	require.NoError(t, err)

	srv.BackfillDemoConnectors(ctx)

	var groupID string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT id FROM groups WHERE org_id = $1 AND name = 'Everyone'`, orgID).Scan(&groupID))

	again := demoConnectorRow(t, srv, token)
	newID, _ := again["id"].(string)
	require.NotEqual(t, id, newID, "a hard-deleted demo is re-inserted")

	var actions []string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT actions FROM acl_entries
		 WHERE resource_type = 'connector' AND resource_id = $1
		   AND subject_type = 'group' AND subject_id = $2`,
		newID, groupID).Scan(&actions))
	require.ElementsMatch(t, []string{"view", "use"}, actions)
}

// TestDemoConnectorACLEditSurvivesReseed pins that administrative edits to the
// sample connector's ACL are authoritative: reseeding inserts the initial grant
// only when it is absent, so it never rewrites an edited action list.
func TestDemoConnectorACLEditSurvivesReseed(t *testing.T) {
	srv := setupTestServer(t)
	const email = "demo-acl-edit@example.com"
	token := registerAndGetToken(t, srv, email, "Demo Org")
	ctx := context.Background()
	demo := demoConnectorRow(t, srv, token)
	id, _ := demo["id"].(string)

	var orgID, groupID string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT org_id FROM connectors WHERE id = $1`, id).Scan(&orgID))
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT id FROM groups WHERE org_id = $1 AND name = 'Everyone'`, orgID).Scan(&groupID))

	_, err := srv.DB().Pool.Exec(ctx,
		`UPDATE acl_entries SET actions = ARRAY['view']
		 WHERE resource_type = 'connector' AND resource_id = $1
		   AND subject_type = 'group' AND subject_id = $2`, id, groupID)
	require.NoError(t, err)

	srv.BackfillDemoConnectors(ctx)

	var actions []string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT actions FROM acl_entries
		 WHERE resource_type = 'connector' AND resource_id = $1
		   AND subject_type = 'group' AND subject_id = $2`, id, groupID).Scan(&actions))
	require.Equal(t, []string{"view"}, actions, "reseed must not revert the admin's ACL edit")

	// Membership in the Everyone group is not required: permission resolution
	// appends the org's Everyone group for every caller, so no group_members
	// backfill is needed and the sample stays usable.
	_, err = srv.DB().Pool.Exec(ctx, `DELETE FROM group_members WHERE group_id = $1`, groupID)
	require.NoError(t, err)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/connectors/"+id, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
}

func TestDemoConnectorHiddenFromFolderRootAndRecent(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-roots@example.com", "Demo Org")
	demo := demoConnectorRow(t, srv, token)
	id, _ := demo["id"].(string)
	require.NotEmpty(t, id)

	// A real connector proves the section queries still list normal rows.
	realID := createConnector(t, srv, token)
	require.NotEmpty(t, realID)

	for _, path := range []string{"/api/v1/folders", "/api/v1/recent"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		require.Equal(t, http.StatusOK, rec.Code, path)
		require.NotContains(t, rec.Body.String(), id, "%s must not list the demo connector", path)
		require.Contains(t, rec.Body.String(), realID, "%s must still list a real connector", path)
	}
}

func TestDemoConnectorCannotBeDefault(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-default@example.com", "Demo Org")
	demo := demoConnectorRow(t, srv, token)
	id, _ := demo["id"].(string)

	req := httptest.NewRequest(http.MethodPut, "/api/v1/connectors/"+id+"/default", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusBadRequest, rec.Code)

	var isDefault bool
	require.NoError(t, srv.DB().Pool.QueryRow(context.Background(),
		`SELECT is_default FROM connectors WHERE id = $1`, id).Scan(&isDefault))
	require.False(t, isDefault)
}

// TestOIDCCreateOrgSeedsDemoAndEveryone drives the full auto-provisioning
// callback (create_org branch, no subdomain) against the fake IdP harness.
func TestOIDCCreateOrgSeedsDemoAndEveryone(t *testing.T) {
	srv := setupTestServer(t)
	ctx := context.Background()
	ts := time.Now().UnixNano()

	// The provider must belong to some org; the new account still gets its own.
	var providerOrgID string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`INSERT INTO orgs (name, slug) VALUES ($1, $2) RETURNING id`,
		fmt.Sprintf("oidc-provider-org-%d", ts), fmt.Sprintf("oidc-provider-org-%d", ts),
	).Scan(&providerOrgID))

	email := fmt.Sprintf("oidc-create-%d@example.com", ts)
	oidcSrv := newTestOIDCServer(t, "create-sso-user", email, fmt.Sprintf("OIDC Create %d", ts), nil, false)
	created, err := sso.CreateProvider(ctx, srv.DB().Pool, srv.MasterKey(), sso.Provider{
		Scope:            "org",
		OrgID:            &providerOrgID,
		Name:             "Create Org OIDC",
		ProviderType:     "oidc",
		ClientID:         "test-client-id",
		ClientSecret:     "test-secret",
		DiscoveryURL:     oidcSrv.baseURL,
		AllowedDomains:   []string{"example.com"},
		Scopes:           []string{"openid", "profile", "email"},
		Enabled:          true,
		ProvisioningMode: "create_org",
	})
	require.NoError(t, err)

	state := fmt.Sprintf("create-state-%d", ts)
	_, err = srv.Cache.Client().SetNX(ctx, "oidc:state:"+state, "1", 10*time.Minute).Result()
	require.NoError(t, err)

	req := httptest.NewRequest(http.MethodGet,
		fmt.Sprintf("/api/v1/auth/oidc/%s/callback?code=test-code&state=%s", created.ID, state), nil)
	req.Host = "localhost"
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusFound, rec.Code, "callback body: %s", rec.Body.String())

	var userID, orgID string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT u.id, om.org_id FROM users u
		 JOIN org_members om ON om.user_id = u.id
		 WHERE u.email = $1`, email).Scan(&userID, &orgID))
	require.NotEqual(t, providerOrgID, orgID, "create_org must provision a new org")

	var groupID string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT id FROM groups WHERE org_id = $1 AND name = 'Everyone'`, orgID).Scan(&groupID))

	var member bool
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2)`,
		groupID, userID).Scan(&member))
	require.True(t, member, "new member must join Everyone")

	var demoID string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT id FROM connectors WHERE org_id = $1 AND is_demo`, orgID).Scan(&demoID))
	require.NotEmpty(t, demoID)

	var actions []string
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT actions FROM acl_entries
		 WHERE resource_type = 'connector' AND resource_id = $1
		   AND subject_type = 'group' AND subject_id = $2`,
		demoID, groupID).Scan(&actions))
	require.ElementsMatch(t, []string{"view", "use"}, actions)
}

func TestDemoConnectorIsOrgScoped(t *testing.T) {
	srv := setupTestServer(t)
	tokenA := registerAndGetToken(t, srv, "demo-org-a@example.com", "Demo Org A")
	demoA := demoConnectorRow(t, srv, tokenA)
	idA, _ := demoA["id"].(string)

	tokenB := registerAndGetToken(t, srv, "demo-org-b@example.com", "Demo Org B")
	demoB := demoConnectorRow(t, srv, tokenB)
	idB, _ := demoB["id"].(string)
	require.NotEqual(t, idA, idB, "each org gets its own demo row")

	req := httptest.NewRequest(http.MethodGet, "/api/v1/connectors/"+idA, nil)
	req.Header.Set("Authorization", "Bearer "+tokenB)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Contains(t, []int{http.StatusForbidden, http.StatusNotFound}, rec.Code,
		"another org's token must not read the demo")
}

// TestBackfillRepairsUndecryptableDemoConfig simulates a master-key rotation by
// corrupting the stored ciphertext: the next seed must rewrite it, keeping the
// row id and ACL intact.
func TestBackfillRepairsUndecryptableDemoConfig(t *testing.T) {
	srv := setupTestServer(t)
	ctx := context.Background()
	token := registerAndGetToken(t, srv, "demo-rotate@example.com", "Demo Org")
	demo := demoConnectorRow(t, srv, token)
	id, _ := demo["id"].(string)

	_, err := srv.DB().Pool.Exec(ctx,
		`UPDATE connectors SET config_encrypted = '\x00'::bytea WHERE id = $1`, id)
	require.NoError(t, err)

	var corrupted []byte
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT config_encrypted FROM connectors WHERE id = $1`, id).Scan(&corrupted))
	_, decErr := crypto.Decrypt(corrupted, srv.MasterKey())
	require.Error(t, decErr, "the fixture must actually be undecryptable")

	srv.BackfillDemoConnectors(ctx)

	again := demoConnectorRow(t, srv, token)
	require.Equal(t, id, again["id"], "repair must keep the same row")

	var stored []byte
	require.NoError(t, srv.DB().Pool.QueryRow(ctx,
		`SELECT config_encrypted FROM connectors WHERE id = $1`, id).Scan(&stored))
	_, decErr = crypto.Decrypt(stored, srv.MasterKey())
	require.NoError(t, decErr, "the repaired ciphertext must decrypt with the current key")

	// The demo executor answers locally, so this also proves execution works.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/connectors/"+id+"/schema", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
}

// TestDemoConnectorGuardsKeepMalformedIDsOn4xx pins that the demo guard helper
// short-circuits malformed ids instead of letting Postgres' 22P02 turn these
// endpoints into 500s.
func TestDemoConnectorGuardsKeepMalformedIDsOn4xx(t *testing.T) {
	srv := setupTestServer(t)
	token := registerAndGetToken(t, srv, "demo-malformed@example.com", "Demo Org")

	req := httptest.NewRequest(http.MethodPost, "/api/v1/trash/restore",
		bytes.NewBufferString(`{"type":"connector","id":"not-a-uuid"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.NotEqual(t, http.StatusInternalServerError, rec.Code)
	require.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())

	req = httptest.NewRequest(http.MethodPut, "/api/v1/connectors/not-a-uuid/default", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec = httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	require.NotEqual(t, http.StatusInternalServerError, rec.Code)
	require.Equal(t, http.StatusNotFound, rec.Code, rec.Body.String())
}
