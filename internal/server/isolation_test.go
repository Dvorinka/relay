package server

// Tenant-isolation e2e: cross-workspace denial regressions for the MCP
// activity feed, send_message create-before-scope, agent-invite deletion,
// deployment-global admin gates, and GitHub installation binding. Same
// harness as e2e_test.go — real Postgres via RELAY_TEST_DATABASE_URL.

import (
	"bufio"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	relaydb "github.com/Dvorinka/relay/db"
	"github.com/Dvorinka/relay/internal/config"
	"github.com/Dvorinka/relay/internal/secrets"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"go.uber.org/zap"
)

func newIsolationServer(t *testing.T) (*pgxpool.Pool, string) {
	t.Helper()
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	goose.SetBaseFS(relaydb.MigrationsFS)
	if err := goose.SetDialect("postgres"); err != nil {
		t.Fatal(err)
	}
	if err := goose.UpContext(ctx, stdlib.OpenDBFromPool(pool), "migrations"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "delete from rate_limits"); err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		DatabaseURL:     dsn,
		AuthSecret:      "test-secret-test-secret-test-secret",
		InsecureDev:     true,
		SessionTTLHours: 1,
	}
	srv := httptest.NewServer(New(cfg, zap.NewNop(), pool, "test"))
	t.Cleanup(srv.Close)
	return pool, srv.URL
}

func registerUser(t *testing.T, c *e2eClient, tag string) map[string]any {
	t.Helper()
	code, reg := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"%s-%d@relay.dev","password":"isopass12345","name":%q}`,
			tag, time.Now().UnixNano(), tag))
	if code != 201 && code != 200 {
		t.Fatalf("register %s: %d %v", tag, code, reg)
	}
	return reg
}

func makeWorkspace(t *testing.T, c *e2eClient, name string) string {
	t.Helper()
	code, ws := c.call("POST", "/api/workspaces", fmt.Sprintf(`{"name":%q}`, name))
	if code != 201 && code != 200 {
		t.Fatalf("workspace %s: %d %v", name, code, ws)
	}
	return ws["id"].(string)
}

func makeProject(t *testing.T, c *e2eClient, wsID, key, name string) string {
	t.Helper()
	code, proj := c.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":%q,"name":%q}`, wsID, key, name))
	if code != 201 && code != 200 {
		t.Fatalf("project %s: %d %v", name, code, proj)
	}
	return proj["id"].(string)
}

// grantAllAgent mints a workspace-wide agent token via the invite flow.
func grantAllAgent(t *testing.T, c *e2eClient, wsID, name string) string {
	t.Helper()
	code, inv := c.call("POST", "/api/workspaces/"+wsID+"/agent-invites", `{}`)
	if code != 201 && code != 200 {
		t.Fatalf("invite: %d %v", code, inv)
	}
	code, red := c.call("POST", "/api/agent-invites/redeem",
		fmt.Sprintf(`{"token":%q,"name":%q}`, inv["token"], name))
	if code != 201 && code != 200 {
		t.Fatalf("redeem: %d %v", code, red)
	}
	return red["token"].(string)
}

func mcpSession(t *testing.T, c *e2eClient, token string) string {
	t.Helper()
	sid, _ := c.mcp(token, "", "1", "initialize",
		`{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"e2e","version":"0"}}`)
	if sid == "" {
		t.Fatal("no mcp session id")
	}
	req, _ := http.NewRequest("POST", c.base+"/mcp",
		strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Mcp-Session-Id", sid)
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err == nil {
		_ = res.Body.Close()
	}
	return sid
}

func toolText(env map[string]any) string {
	result, _ := env["result"].(map[string]any)
	content, _ := result["content"].([]any)
	if len(content) == 0 {
		return ""
	}
	m, _ := content[0].(map[string]any)
	s, _ := m["text"].(string)
	return s
}

// The grant_all activity queries once matched projects in every workspace —
// a workspace-wide agent could read another tenant's open issues and recent
// message bodies. The agent must see its own workspace's feed and nothing
// from the second tenant.
func TestAgentActivityStaysInWorkspace(t *testing.T) {
	_, base := newIsolationServer(t)
	cA := &e2eClient{t: t, base: base}
	registerUser(t, cA, "acta")
	wsA := makeWorkspace(t, cA, "Act WS A")
	projA := makeProject(t, cA, wsA, "ACTA", "Act A")

	cB := &e2eClient{t: t, base: base}
	registerUser(t, cB, "actb")
	wsB := makeWorkspace(t, cB, "Act WS B")
	projB := makeProject(t, cB, wsB, "ACTB", "Act B")

	// B's private data: an open issue and a message.
	code, iss := cB.call("POST", "/api/projects/"+projB+"/issues",
		`{"title":"secret issue of tenant B"}`)
	if code != 201 && code != 200 {
		t.Fatalf("issue B: %d %v", code, iss)
	}
	code, conv := cB.call("GET", "/api/projects/"+projB+"/conversation", "")
	if code != 200 {
		t.Fatalf("conversation B: %d %v", code, conv)
	}
	code, _ = cB.call("POST", "/api/conversations/"+conv["id"].(string)+"/messages",
		`{"body":"tenant B private chatter"}`)
	if code != 201 && code != 200 {
		t.Fatalf("message B: %d", code)
	}

	rly := grantAllAgent(t, cA, wsA, "Act Bot")
	sid := mcpSession(t, cA, rly)

	// own-workspace positive control
	code, convA := cA.call("GET", "/api/projects/"+projA+"/conversation", "")
	if code != 200 {
		t.Fatalf("conversation A: %d", code)
	}
	code, _ = cA.call("POST", "/api/conversations/"+convA["id"].(string)+"/messages",
		`{"body":"tenant A feed entry"}`)
	if code != 201 && code != 200 {
		t.Fatalf("message A: %d", code)
	}

	_, env := cA.mcp(rly, sid, "2", "tools/call",
		`{"name":"activity","arguments":{}}`)
	got := mcpToolResult(t, env)

	foundA, sawB := false, false
	for _, m := range got["recent_messages"].([]any) {
		msg := m.(map[string]any)
		if msg["body"] == "tenant B private chatter" {
			sawB = true
		}
		if msg["body"] == "tenant A feed entry" {
			foundA = true
		}
	}
	for _, i := range got["open_issues"].([]any) {
		item := i.(map[string]any)
		if item["title"] == "secret issue of tenant B" {
			sawB = true
		}
	}
	if sawB {
		t.Fatalf("activity leaked tenant B data: %v", got)
	}
	if !foundA {
		t.Fatalf("activity missing own-workspace message: %v", got)
	}
}

// send_message used to create the project conversation before the grant
// check — the write was denied but the row landed in the foreign project.
// Now scope runs first: denied, and no conversation row must exist.
func TestSendMessageDeniedLeavesNoConversation(t *testing.T) {
	pool, base := newIsolationServer(t)
	ctx := context.Background()

	cA := &e2eClient{t: t, base: base}
	registerUser(t, cA, "smga")
	wsA := makeWorkspace(t, cA, "Smg WS A")

	cB := &e2eClient{t: t, base: base}
	registerUser(t, cB, "smgb")
	wsB := makeWorkspace(t, cB, "Smg WS B")
	projB := makeProject(t, cB, wsB, "SMGB", "Smg B")

	rly := grantAllAgent(t, cA, wsA, "Smg Bot")
	sid := mcpSession(t, cA, rly)

	_, env := cA.mcp(rly, sid, "2", "tools/call",
		fmt.Sprintf(`{"name":"send_message","arguments":{"project_id":%q,"body":"intruder"}}`, projB))
	if got := toolText(env); !strings.Contains(got, "no grant") &&
		!strings.Contains(got, "missing scope") && !strings.Contains(got, "not granted") {
		t.Fatalf("cross-workspace send_message was not denied: %v", env)
	}

	var n int
	if err := pool.QueryRow(ctx,
		"select count(*) from conversations where project_id=$1", projB).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("denied send_message still created %d conversation rows", n)
	}
}

// DELETE /workspaces/:id/agent-invites/:inviteId ran the workspace gate on
// :id but deleted by invite id alone — an admin in workspace B who knew an
// invite UUID from workspace A could cancel A's invite.
func TestAgentInviteDeleteCrossWorkspace(t *testing.T) {
	_, base := newIsolationServer(t)
	cA := &e2eClient{t: t, base: base}
	registerUser(t, cA, "inva")
	wsA := makeWorkspace(t, cA, "Inv WS A")

	cB := &e2eClient{t: t, base: base}
	registerUser(t, cB, "invb")
	wsB := makeWorkspace(t, cB, "Inv WS B")

	code, inv := cA.call("POST", "/api/workspaces/"+wsA+"/agent-invites", `{}`)
	if code != 201 && code != 200 {
		t.Fatalf("invite: %d %v", code, inv)
	}
	invID := inv["id"].(string)

	// B's admin path must not reach A's invite.
	code, _ = cB.call("DELETE",
		fmt.Sprintf("/api/workspaces/%s/agent-invites/%s", wsB, invID), "")
	if code != 404 {
		t.Fatalf("cross-workspace invite delete = %d, want 404", code)
	}

	// invite survives: it still redeems.
	code, red := cA.call("POST", "/api/agent-invites/redeem",
		fmt.Sprintf(`{"token":%q,"name":"Survivor"}`, inv["token"]))
	if code != 201 && code != 200 {
		t.Fatalf("redeem after foreign delete attempt: %d %v", code, red)
	}

	// own-workspace delete still works for A's second invite.
	code, inv2 := cA.call("POST", "/api/workspaces/"+wsA+"/agent-invites", `{}`)
	if code != 201 && code != 200 {
		t.Fatalf("invite2: %d %v", code, inv2)
	}
	code, _ = cA.call("DELETE",
		fmt.Sprintf("/api/workspaces/%s/agent-invites/%s", wsA, inv2["id"]), "")
	if code != 204 && code != 200 {
		t.Fatalf("own invite delete = %d", code)
	}
}

// github_app and smtp_settings are deployment-global singletons. Before the
// fix any workspace owner — every registrant — could register/delete them.
// Only an owner/admin of the first workspace passes now.
func TestDeploymentAdminRequiresFirstWorkspace(t *testing.T) {
	pool, base := newIsolationServer(t)
	ctx := context.Background()

	// wsA exists first so wsB can never be the oldest row.
	cA := &e2eClient{t: t, base: base}
	registerUser(t, cA, "adma")
	makeWorkspace(t, cA, "Adm WS A")

	cB := &e2eClient{t: t, base: base}
	regB := registerUser(t, cB, "admb")
	makeWorkspace(t, cB, "Adm WS B")
	userB := regB["user"].(map[string]any)["id"].(string)

	// B's workspaces are all younger than A's — B must be denied everywhere.
	if code, res := cB.call("POST", "/api/github/app/manifest", ""); code != 403 {
		t.Fatalf("github manifest as non-first-ws admin = %d %v", code, res)
	}
	if code, res := cB.call("DELETE", "/api/github/app", ""); code != 403 {
		t.Fatalf("github app delete as non-first-ws admin = %d %v", code, res)
	}
	if code, res := cB.call("GET", "/api/settings/smtp", ""); code != 403 {
		t.Fatalf("smtp read as non-first-ws owner = %d %v", code, res)
	}

	// Promote B to owner of the actual first workspace — the positive path.
	var firstWS string
	if err := pool.QueryRow(ctx,
		"select id from workspaces order by created_at limit 1").Scan(&firstWS); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx,
		`insert into workspace_members (workspace_id, user_id, role)
		 values ($1, $2, 'owner') on conflict do nothing`, firstWS, userB); err != nil {
		t.Fatal(err)
	}
	if code, res := cB.call("POST", "/api/github/app/manifest", ""); code != 200 {
		t.Fatalf("github manifest as first-ws admin = %d %v", code, res)
	}
	if code, res := cB.call("GET", "/api/settings/smtp", ""); code != 200 {
		t.Fatalf("smtp read as first-ws owner = %d %v", code, res)
	}
}

// installation.created webhooks carry no Relay workspace context. Binding
// must use the workspace that just asked for the install page, or the sole
// workspace on a self-host — never "whichever workspace is oldest". On a
// multi-tenant instance an unattributed install lands unclaimed and a
// workspace admin claims it; bound installs are never rebindable.
func TestGitHubInstallBinding(t *testing.T) {
	pool, base := newIsolationServer(t)
	ctx := context.Background()

	// Seed the app row directly — the manifest flow itself is covered by the
	// boundary test above; here the webhook just needs a secret to verify.
	whsec := "whsec-isolation-e2e"
	sealed, err := secrets.Seal([]byte(whsec), "test-secret-test-secret-test-secret")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx,
		`insert into github_app (app_id, slug, name, client_id,
			client_secret_enc, private_key_enc, webhook_secret_enc)
		 values (1, 'iso-app', 'Iso', 'cid', $1, $1, $1)
		 on conflict (id) do update set webhook_secret_enc = excluded.webhook_secret_enc`,
		sealed); err != nil {
		t.Fatal(err)
	}

	cA := &e2eClient{t: t, base: base}
	registerUser(t, cA, "gba")
	wsA := makeWorkspace(t, cA, "Gb WS A")

	cB := &e2eClient{t: t, base: base}
	registerUser(t, cB, "gbb")
	wsB := makeWorkspace(t, cB, "Gb WS B")

	fire := func(delivery string, installationID int64, login string) {
		t.Helper()
		body := fmt.Sprintf(
			`{"action":"created","installation":{"id":%d,"account":{"login":%q,"type":"User"}}}`,
			installationID, login)
		mac := hmac.New(sha256.New, []byte(whsec))
		mac.Write([]byte(body))
		req, err := http.NewRequest("POST", base+"/api/github/webhook",
			strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(mac.Sum(nil)))
		req.Header.Set("X-GitHub-Event", "installation")
		req.Header.Set("X-GitHub-Delivery", delivery)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, res.Body)
		_ = res.Body.Close()
		if res.StatusCode != 202 {
			t.Fatalf("webhook = %d", res.StatusCode)
		}
	}

	// dispatch is async — wait for the installations row to appear.
	waitWS := func(installationID int64) *string {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			var ws *string
			err := pool.QueryRow(ctx,
				"select workspace_id::text from github_installations where installation_id=$1",
				installationID).Scan(&ws)
			if err == nil {
				return ws
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatalf("installation %d never landed", installationID)
		return nil
	}

	suffix := time.Now().UnixNano() % 1_000_000
	instUnclaimed := 900_000_000 + suffix
	instBound := 910_000_000 + suffix

	// 1) no marker anywhere in this fresh server: install lands unclaimed,
	//    NOT in whichever workspace happens to be oldest.
	fire(fmt.Sprintf("iso-%d-1", suffix), instUnclaimed, "tenant-a-gh")
	if ws := waitWS(instUnclaimed); ws != nil {
		t.Fatalf("unattributed install bound to %v — must stay unclaimed", *ws)
	}

	// 2) B asks for the install page -> marker -> next install binds to B.
	code, list := cB.call("GET", "/api/workspaces/"+wsB+"/github/installations", "")
	if code != 200 {
		t.Fatalf("installations B: %d %v", code, list)
	}
	fire(fmt.Sprintf("iso-%d-2", suffix), instBound, "tenant-b-gh")
	if ws := waitWS(instBound); ws == nil || *ws != wsB {
		t.Fatalf("marked install bound to %v, want %s", ws, wsB)
	}

	// The unclaimed install is visible to workspace admins for claiming.
	code, list = cB.call("GET", "/api/workspaces/"+wsB+"/github/installations", "")
	if code != 200 {
		t.Fatalf("installations refetch: %d", code)
	}
	seenUnclaimed := false
	for _, u := range list["unclaimed"].([]any) {
		if u.(map[string]any)["installation_id"] == float64(instUnclaimed) {
			seenUnclaimed = true
		}
	}
	if !seenUnclaimed {
		t.Fatalf("unclaimed install not visible to admin: %v", list)
	}

	// 3) A claims the unclaimed install; B cannot steal A's bound one and
	//    A cannot rebind B's.
	code, _ = cA.call("POST",
		fmt.Sprintf("/api/workspaces/%s/github/installations/%d/claim", wsA, instUnclaimed), "")
	if code != 204 && code != 200 {
		t.Fatalf("claim unclaimed = %d", code)
	}
	code, _ = cA.call("POST",
		fmt.Sprintf("/api/workspaces/%s/github/installations/%d/claim", wsA, instBound), "")
	if code != 404 {
		t.Fatalf("rebinding B's install = %d, want 404", code)
	}
	code, _ = cB.call("POST",
		fmt.Sprintf("/api/workspaces/%s/github/installations/%d/claim", wsB, instUnclaimed), "")
	if code != 404 {
		t.Fatalf("stealing A's claimed install = %d, want 404", code)
	}
}

// Agent SSE is scope-aware, not merely grant-aware: an issue-only agent may
// receive issue lifecycle events but must never receive message-bearing bus
// frames for the same project.
func TestAgentEventStreamHonorsScopes(t *testing.T) {
	_, base := newIsolationServer(t)
	c := &e2eClient{t: t, base: base}
	registerUser(t, c, "evscope")
	wsID := makeWorkspace(t, c, "Event Scope WS")
	projID := makeProject(t, c, wsID, "EVS", "Event Scope")

	code, agent := c.call("POST", "/api/workspaces/"+wsID+"/agents",
		`{"name":"Issue Listener","review_mode":"notify"}`)
	if code != 201 && code != 200 {
		t.Fatalf("agent: %d %v", code, agent)
	}
	agentID := agent["id"].(string)
	code, _ = c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", agentID, projID),
		`{"scopes":["issue:read"]}`)
	if code != 200 {
		t.Fatalf("grant: %d", code)
	}
	code, tok := c.call("POST", fmt.Sprintf("/api/agents/%s/tokens", agentID), `{"name":"events"}`)
	if code != 201 && code != 200 {
		t.Fatalf("mint: %d %v", code, tok)
	}

	req, err := http.NewRequest("GET", base+"/api/agent/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+tok["token"].(string))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != 200 {
		t.Fatalf("agent events = %d", res.StatusCode)
	}
	type frame struct {
		Type string `json:"type"`
	}
	frames := make(chan frame, 8)
	go func() {
		sc := bufio.NewScanner(res.Body)
		for sc.Scan() {
			data, ok := strings.CutPrefix(sc.Text(), "data: ")
			if !ok {
				continue
			}
			var f frame
			if json.Unmarshal([]byte(data), &f) == nil {
				frames <- f
			}
		}
	}()
	time.Sleep(300 * time.Millisecond) // let the handler subscribe to the hub

	code, issue := c.call("POST", "/api/projects/"+projID+"/issues",
		`{"title":"scoped issue event"}`)
	if code != 201 && code != 200 {
		t.Fatalf("issue create: %d %v", code, issue)
	}
	select {
	case f := <-frames:
		if f.Type != "issue.created" {
			t.Fatalf("first event = %q, want issue.created", f.Type)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("issue-scoped agent did not receive issue.created")
	}

	code, conv := c.call("GET", "/api/projects/"+projID+"/conversation", "")
	if code != 200 {
		t.Fatalf("conversation: %d %v", code, conv)
	}
	code, msg := c.call("POST", "/api/conversations/"+conv["id"].(string)+"/messages",
		`{"body":"must not leak to issue-only agents"}`)
	if code != 201 && code != 200 {
		t.Fatalf("message create: %d %v", code, msg)
	}
	select {
	case f := <-frames:
		t.Fatalf("issue-only agent received %q after message create", f.Type)
	case <-time.After(700 * time.Millisecond):
	}
}

// A workflow_run webhook must reach an agent waiting on github.ci. This is
// the autonomous CI loop's wake path: webhook -> bus -> MCP await_event.
func TestGitHubCIEventWakesAgent(t *testing.T) {
	pool, base := newIsolationServer(t)
	ctx := context.Background()

	whsec := "whsec-ci-wake-e2e"
	sealed, err := secrets.Seal([]byte(whsec), "test-secret-test-secret-test-secret")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx,
		`insert into github_app (app_id, slug, name, client_id,
			client_secret_enc, private_key_enc, webhook_secret_enc)
		 values (1, 'ci-app', 'CI', 'cid', $1, $1, $1)
		 on conflict (id) do update set webhook_secret_enc = excluded.webhook_secret_enc`,
		sealed); err != nil {
		t.Fatal(err)
	}

	c := &e2eClient{t: t, base: base}
	registerUser(t, c, "ciwake")
	wsID := makeWorkspace(t, c, "CI Wake WS")
	projID := makeProject(t, c, wsID, "CIW", "CI Wake")
	token := grantAllAgent(t, c, wsID, "CI Wake Bot")
	sid := mcpSession(t, c, token)

	suffix := time.Now().UnixNano() % 1_000_000
	instID := int64(920_000_000 + suffix)
	owner := fmt.Sprintf("ci-owner-%d", suffix)
	if _, err := pool.Exec(ctx,
		`insert into github_installations (workspace_id, installation_id, account_login, account_type)
		 values ($1, $2, $3, 'User')`, wsID, instID, owner); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx,
		`insert into repositories (project_id, installation_id, owner, name, default_branch)
		 values ($1, $2, $3, 'relay', 'main')`, projID, instID, owner); err != nil {
		t.Fatal(err)
	}

	type waitRes struct{ env map[string]any }
	done := make(chan waitRes, 1)
	go func() {
		_, env := c.mcp(token, sid, "1", "tools/call", fmt.Sprintf(
			`{"name":"await_event","arguments":{"project_id":%q,"event_type":"github.ci","timeout_s":15}}`, projID))
		done <- waitRes{env}
	}()
	time.Sleep(400 * time.Millisecond)

	body := fmt.Sprintf(`{"action":"completed","installation":{"id":%d},`+
		`"repository":{"name":"relay","owner":{"login":%q,"type":"User"}},`+
		`"workflow_run":{"id":123456,"name":"ci","status":"completed","conclusion":"success",`+
		`"head_sha":"0123456789abcdef","html_url":"https://github.com/x/y/actions/runs/123456"}}`,
		instID, owner)
	mac := hmac.New(sha256.New, []byte(whsec))
	mac.Write([]byte(body))
	req, err := http.NewRequest("POST", base+"/api/github/webhook", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	req.Header.Set("X-GitHub-Event", "workflow_run")
	req.Header.Set("X-GitHub-Delivery", fmt.Sprintf("ci-wake-%d", suffix))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, res.Body)
	_ = res.Body.Close()
	if res.StatusCode != 202 {
		t.Fatalf("webhook = %d", res.StatusCode)
	}

	select {
	case got := <-done:
		out := mcpToolResult(t, got.env)
		if out["status"] != "event" {
			t.Fatalf("await_event = %v", out)
		}
		ev, _ := out["event"].(map[string]any)
		data, _ := ev["data"].(map[string]any)
		if ev["type"] != "github.ci" || data["kind"] != "workflow_run" ||
			data["conclusion"] != "success" || data["run_id"] != float64(123456) ||
			data["head_sha"] != "0123456789abcdef" {
			t.Fatalf("github.ci event = %v", ev)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("agent was not woken by github.ci")
	}
}

// The work journal is the durable answer to "what did the agent do while I
// was away": explicit notes plus automatic milestones from work, todos and
// review verdicts. It is append-only project data, readable by members and
// scope-gated for agents.
func TestWorkJournalCapturesAutonomousWork(t *testing.T) {
	_, base := newIsolationServer(t)
	c := &e2eClient{t: t, base: base}
	registerUser(t, c, "journalowner")
	wsID := makeWorkspace(t, c, "Journal WS")
	projID := makeProject(t, c, wsID, "JRN", "Journal Project")
	token := grantAllAgent(t, c, wsID, "Journal Bot")
	sid := mcpSession(t, c, token)

	call := func(id string, name string, args string) map[string]any {
		t.Helper()
		_, env := c.mcp(token, sid, id, "tools/call",
			fmt.Sprintf(`{"name":%q,"arguments":%s}`, name, args))
		return mcpToolResult(t, env)
	}

	note := call("2", "journal_add", fmt.Sprintf(
		`{"project_id":%q,"body":"handoff: database migration is intentional"}`, projID))
	entry, _ := note["entry"].(map[string]any)
	actor, _ := entry["actor"].(map[string]any)
	if entry["kind"] != "note" || actor["kind"] != "agent" || actor["name"] != "Journal Bot" {
		t.Fatalf("journal_add = %v", note)
	}

	listed := call("3", "journal_list", fmt.Sprintf(`{"project_id":%q,"limit":5}`, projID))
	entries, _ := listed["entries"].([]any)
	if len(entries) != 1 || entries[0].(map[string]any)["body"] != "handoff: database migration is intentional" {
		t.Fatalf("initial journal_list = %v", listed)
	}

	started := call("4", "work_start", fmt.Sprintf(
		`{"project_id":%q,"title":"overnight migration"}`, projID))
	messageID, _ := started["message_id"].(string)
	if messageID == "" {
		t.Fatalf("work_start = %v", started)
	}
	call("5", "work_stop", fmt.Sprintf(
		`{"message_id":%q,"summary":"migration committed and verified"}`, messageID))

	todo := call("6", "todo_add", fmt.Sprintf(
		`{"project_id":%q,"content":"verify journal rollout"}`, projID))
	todoID, _ := todo["id"].(string)
	if todoID == "" {
		t.Fatalf("todo_add = %v", todo)
	}
	call("7", "todo_update", fmt.Sprintf(
		`{"todo_id":%q,"status":"done"}`, todoID))

	review := call("8", "submit_review", fmt.Sprintf(
		`{"project_id":%q,"title":"journal rollout","summary":"journal work",`+
			`"files":[],"decisions":[],"actions":[],"links":[],"verify":"tested"}`, projID))
	reviewID, _ := review["id"].(string)
	if reviewID == "" {
		t.Fatalf("submit_review = %v", review)
	}
	code, responded := c.call("POST", "/api/reviews/"+reviewID+"/respond",
		`{"status":"approved","response":"ship it"}`)
	if code != 200 {
		t.Fatalf("respond review: %d %v", code, responded)
	}

	code, rest := c.call("GET", "/api/projects/"+projID+"/journal?limit=20", "")
	if code != 200 {
		t.Fatalf("REST journal: %d %v", code, rest)
	}
	restEntries, _ := rest["entries"].([]any)
	seen := map[string]bool{}
	var verdictActor map[string]any
	for _, raw := range restEntries {
		e := raw.(map[string]any)
		kind, _ := e["kind"].(string)
		seen[kind] = true
		if kind == "review_resolved" {
			verdictActor, _ = e["actor"].(map[string]any)
		}
	}
	for _, kind := range []string{
		"note", "work_started", "work_finished", "todo_done",
		"review_submitted", "review_resolved",
	} {
		if !seen[kind] {
			t.Fatalf("journal missing %s: %v", kind, restEntries)
		}
	}
	if verdictActor == nil || verdictActor["kind"] != "user" || verdictActor["name"] != "journalowner" {
		t.Fatalf("verdict actor = %v in %v", verdictActor, restEntries)
	}

	// Agents without message:write can read the journal but cannot append.
	code, roAgent := c.call("POST", "/api/workspaces/"+wsID+"/agents",
		`{"name":"Journal Reader","review_mode":"notify"}`)
	if code != 201 && code != 200 {
		t.Fatalf("reader agent: %d %v", code, roAgent)
	}
	roID := roAgent["id"].(string)
	code, _ = c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", roID, projID),
		`{"scopes":["project:read"]}`)
	if code != 200 {
		t.Fatalf("reader grant: %d", code)
	}
	code, roTok := c.call("POST", fmt.Sprintf("/api/agents/%s/tokens", roID), `{"name":"reader"}`)
	if code != 201 && code != 200 {
		t.Fatalf("reader token: %d %v", code, roTok)
	}
	roToken := roTok["token"].(string)
	roSID := mcpSession(t, c, roToken)
	_, env := c.mcp(roToken, roSID, "1", "tools/call", fmt.Sprintf(
		`{"name":"journal_list","arguments":{"project_id":%q,"limit":20}}`, projID))
	roList := mcpToolResult(t, env)
	if len(roList["entries"].([]any)) != 0 || roList["hidden"].(float64) < 1 {
		t.Fatalf("project-only reader journal_list = %v", roList)
	}

	// Partial read scopes see only the matching entry classes, never the
	// review/todo/message text outside their grant.
	code, _ = c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", roID, projID),
		`{"scopes":["project:read","review:read"]}`)
	if code != 200 {
		t.Fatalf("reader review grant: %d", code)
	}
	_, env = c.mcp(roToken, roSID, "2", "tools/call", fmt.Sprintf(
		`{"name":"journal_list","arguments":{"project_id":%q,"limit":20}}`, projID))
	roList = mcpToolResult(t, env)
	visible := roList["entries"].([]any)
	if len(visible) != 2 || roList["hidden"].(float64) < 1 {
		t.Fatalf("review-scoped journal_list = %v", roList)
	}
	for _, raw := range visible {
		kind := raw.(map[string]any)["kind"].(string)
		if kind != "review_submitted" && kind != "review_resolved" {
			t.Fatalf("review-scoped reader saw %s in %v", kind, roList)
		}
	}
	_, env = c.mcp(roToken, roSID, "3", "tools/call", fmt.Sprintf(
		`{"name":"journal_add","arguments":{"project_id":%q,"body":"should fail"}}`, projID))
	if !strings.Contains(toolText(env), "missing scope: message:write") {
		t.Fatalf("journal_add denial = %v", env)
	}

	// Humans outside the project cannot read the log.
	outsider := &e2eClient{t: t, base: base}
	registerUser(t, outsider, "journaloutsider")
	code, denied := outsider.call("GET", "/api/projects/"+projID+"/journal", "")
	if code != 403 {
		t.Fatalf("outsider journal read = %d %v", code, denied)
	}
}

// Multi-agent routing is point-to-point transport over the shared hub: a
// channel default catches otherwise-unaddressed work, explicit @agent mentions
// win, and a wake must never cross to another agent or the human SSE stream.
func TestAgentWakeRoutingTargetsCorrectAgent(t *testing.T) {
	_, base := newIsolationServer(t)
	c := &e2eClient{t: t, base: base}
	registerUser(t, c, "routing")
	wsID := makeWorkspace(t, c, "Routing WS")
	projID := makeProject(t, c, wsID, "ROU", "Routing")

	makeAgent := func(name string, scopes []string) (id, slug, token string) {
		t.Helper()
		code, agent := c.call("POST", "/api/workspaces/"+wsID+"/agents",
			fmt.Sprintf(`{"name":%q,"review_mode":"notify"}`, name))
		if code != 201 && code != 200 {
			t.Fatalf("agent %s: %d %v", name, code, agent)
		}
		id = agent["id"].(string)
		slug = agent["slug"].(string)
		scopeJSON, _ := json.Marshal(scopes)
		code, res := c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", id, projID),
			fmt.Sprintf(`{"scopes":%s}`, scopeJSON))
		if code != 200 {
			t.Fatalf("grant %s: %d %v", name, code, res)
		}
		code, tok := c.call("POST", fmt.Sprintf("/api/agents/%s/tokens", id), `{"name":"routing-test"}`)
		if code != 201 && code != 200 {
			t.Fatalf("token %s: %d %v", name, code, tok)
		}
		return id, slug, tok["token"].(string)
	}
	routerID, routerSlug, routerToken := makeAgent("Router", []string{"message:read", "message:write", "channel:write"})
	_, specialistSlug, specialistToken := makeAgent("Specialist", []string{"message:read", "message:write"})
	_, _, bystanderToken := makeAgent("Bystander", []string{"message:read"})
	issueOnlyID, issueOnlySlug, _ := makeAgent("Issue Only", []string{"issue:read"})

	code, created := c.call("POST", "/api/projects/"+projID+"/channels", `{"name":"routing"}`)
	if code != 201 && code != 200 {
		t.Fatalf("channel create: %d %v", code, created)
	}
	channelID := created["channel"].(map[string]any)["id"].(string)

	// The assignment boundary rejects malformed ids and agents that could not
	// read the messages routing would point at.
	code, bad := c.call("PATCH", "/api/channels/"+channelID, `{"default_agent_id":"not-a-uuid"}`)
	if code != 400 {
		t.Fatalf("malformed default agent = %d %v, want 400", code, bad)
	}
	code, bad = c.call("PATCH", "/api/channels/"+channelID,
		fmt.Sprintf(`{"default_agent_id":%q}`, issueOnlyID))
	if code != 400 {
		t.Fatalf("unreadable default agent = %d %v, want 400", code, bad)
	}
	code, updated := c.call("PATCH", "/api/channels/"+channelID,
		fmt.Sprintf(`{"default_agent_id":%q}`, routerID))
	if code != 200 || updated["channel"].(map[string]any)["default_agent_id"] != routerID {
		t.Fatalf("set default agent = %d %v", code, updated)
	}

	// Agents with channel:write can maintain the same routing over MCP;
	// empty string clears, then the test restores the router.
	sid := mcpSession(t, c, routerToken)
	_, env := c.mcp(routerToken, sid, "91", "tools/call",
		fmt.Sprintf(`{"name":"set_channel_default","arguments":{"channel_id":%q,"agent_id":""}}`, channelID))
	if out := mcpToolResult(t, env); out["channel"].(map[string]any)["default_agent_id"] != nil {
		t.Fatalf("MCP clear default = %v", out)
	}
	_, env = c.mcp(routerToken, sid, "92", "tools/call",
		fmt.Sprintf(`{"name":"set_channel_default","arguments":{"channel_id":%q,"agent_id":%q}}`, channelID, routerID))
	if out := mcpToolResult(t, env); out["channel"].(map[string]any)["default_agent_id"] != routerID {
		t.Fatalf("MCP set default = %v", out)
	}

	type frame struct {
		Type string         `json:"type"`
		Data map[string]any `json:"data"`
	}
	openStream := func(token, path, cookie string) (chan frame, func()) {
		t.Helper()
		req, err := http.NewRequest("GET", base+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if cookie != "" {
			req.Header.Set("Cookie", "relay_session="+cookie)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != 200 {
			_ = res.Body.Close()
			t.Fatalf("%s stream = %d", path, res.StatusCode)
		}
		frames := make(chan frame, 32)
		go func() {
			sc := bufio.NewScanner(res.Body)
			for sc.Scan() {
				data, ok := strings.CutPrefix(sc.Text(), "data: ")
				if !ok {
					continue
				}
				var f frame
				if json.Unmarshal([]byte(data), &f) == nil {
					frames <- f
				}
			}
		}()
		return frames, func() { _ = res.Body.Close() }
	}
	routerFrames, closeRouter := openStream(routerToken, "/api/agent/events", "")
	defer closeRouter()
	specialistFrames, closeSpecialist := openStream(specialistToken, "/api/agent/events", "")
	defer closeSpecialist()
	bystanderFrames, closeBystander := openStream(bystanderToken, "/api/agent/events", "")
	defer closeBystander()
	userFrames, closeUser := openStream("", "/api/events", c.cookie)
	defer closeUser()
	time.Sleep(300 * time.Millisecond) // let every stream subscribe before posting

	expectWake := func(frames chan frame, agentID, reason, messageID, conversationID string) {
		t.Helper()
		deadline := time.After(5 * time.Second)
		for {
			select {
			case f := <-frames:
				if f.Type != "agent.wake" {
					continue
				}
				if f.Data["agent_id"] != agentID || f.Data["reason"] != reason ||
					f.Data["message_id"] != messageID || f.Data["conversation_id"] != conversationID {
					t.Fatalf("agent.wake data = %v", f.Data)
				}
				if _, leaked := f.Data["body"]; leaked {
					t.Fatalf("agent.wake leaked a body: %v", f.Data)
				}
				return
			case <-deadline:
				t.Fatalf("no %s wake for %s", reason, agentID)
			}
		}
	}
	expectNoWake := func(frames chan frame, label string) {
		t.Helper()
		deadline := time.After(350 * time.Millisecond)
		for {
			select {
			case f := <-frames:
				if f.Type == "agent.wake" {
					t.Fatalf("%s received misrouted wake: %v", label, f.Data)
				}
			case <-deadline:
				return
			}
		}
	}

	// Unaddressed channel traffic goes to the default agent only.
	code, msg := c.call("POST", "/api/conversations/"+channelID+"/messages",
		`{"body":"unaddressed routing work"}`)
	if code != 201 && code != 200 {
		t.Fatalf("default-route post: %d %v", code, msg)
	}
	msgID := msg["id"].(string)
	expectWake(routerFrames, routerID, "default", msgID, channelID)
	expectNoWake(specialistFrames, "specialist")
	expectNoWake(bystanderFrames, "bystander")
	expectNoWake(userFrames, "user stream")

	// An explicit agent mention wins over the channel default.
	code, mention := c.call("POST", "/api/conversations/"+channelID+"/messages",
		fmt.Sprintf(`{"body":"@agent:%s please triage this"}`, specialistSlug))
	if code != 201 && code != 200 {
		t.Fatalf("mention post: %d %v", code, mention)
	}
	mentionID := mention["id"].(string)
	specialistID := ""
	// The mention target id is resolved on the message; using it in the assertion
	// proves the wake follows the resolved entity, not the typed text.
	for _, ref := range mention["mentions"].([]any) {
		r := ref.(map[string]any)
		if r["kind"] == "agent" {
			specialistID = r["id"].(string)
		}
	}
	if specialistID == "" {
		t.Fatalf("mention did not resolve: %v", mention)
	}
	expectWake(specialistFrames, specialistID, "mention", mentionID, channelID)
	expectNoWake(routerFrames, "router")
	expectNoWake(bystanderFrames, "bystander")
	expectNoWake(userFrames, "user stream")

	// Even an undeliverable explicit mention counts as addressed: the sender
	// chose a recipient, so the default agent must not silently inherit it.
	code, undeliverable := c.call("POST", "/api/conversations/"+channelID+"/messages",
		fmt.Sprintf(`{"body":"@agent:%s cannot read this"}`, issueOnlySlug))
	if code != 201 && code != 200 {
		t.Fatalf("unreadable mention post: %d %v", code, undeliverable)
	}
	expectNoWake(routerFrames, "router after unreadable mention")

	// Silent messages suppress only the fallback default; explicit mentions
	// still wake, matching the existing push-notification contract.
	code, silent := c.call("POST", "/api/conversations/"+channelID+"/messages",
		`{"body":"silent progress note","silent":true}`)
	if code != 201 && code != 200 {
		t.Fatalf("silent post: %d %v", code, silent)
	}
	expectNoWake(routerFrames, "router after silent post")

	// Threads opened under the channel inherit its routing owner: support and
	// CI follow-ups live in ticket threads, not the parent row.
	code, thread := c.call("POST", "/api/messages/"+msgID+"/thread", `{"title":"routing ticket"}`)
	if code != 201 && code != 200 {
		t.Fatalf("thread create: %d %v", code, thread)
	}
	threadID := thread["thread"].(map[string]any)["id"].(string)
	code, reply := c.call("POST", "/api/conversations/"+threadID+"/messages",
		`{"body":"follow-up inside the ticket"}`)
	if code != 201 && code != 200 {
		t.Fatalf("thread reply: %d %v", code, reply)
	}
	expectWake(routerFrames, routerID, "default", reply["id"].(string), threadID)

	// await_event applies the same point-to-point filter as the SSE stream.
	// Open the MCP session before starting the wait goroutine so session
	// setup latency cannot eat into the post window below.
	specSID := mcpSession(t, c, specialistToken)
	type waitOut struct{ env map[string]any }
	done := make(chan waitOut, 1)
	go func() {
		_, env := c.mcp(specialistToken, specSID, "93", "tools/call",
			fmt.Sprintf(`{"name":"await_event","arguments":{"project_id":%q,"event_type":"agent.wake","timeout_s":10}}`, projID))
		done <- waitOut{env}
	}()
	time.Sleep(300 * time.Millisecond)
	code, awaited := c.call("POST", "/api/conversations/"+channelID+"/messages",
		fmt.Sprintf(`{"body":"@agent:%s wake through MCP"}`, specialistSlug))
	if code != 201 && code != 200 {
		t.Fatalf("await mention post: %d %v", code, awaited)
	}
	expectWake(specialistFrames, specialistID, "mention", awaited["id"].(string), channelID)
	select {
	case got := <-done:
		out := mcpToolResult(t, got.env)
		if out["status"] != "event" {
			t.Fatalf("positive await_event = %v", out)
		}
		ev := out["event"].(map[string]any)
		data := ev["data"].(map[string]any)
		if data["agent_id"] != specialistID || data["reason"] != "mention" {
			t.Fatalf("await_event wake = %v", ev)
		}
	case <-time.After(12 * time.Second):
		t.Fatal("positive await_event did not return")
	}

	done = make(chan waitOut, 1)
	go func() {
		_, env := c.mcp(routerToken, sid, "94", "tools/call",
			fmt.Sprintf(`{"name":"await_event","arguments":{"project_id":%q,"event_type":"agent.wake","timeout_s":1}}`, projID))
		done <- waitOut{env}
	}()
	time.Sleep(300 * time.Millisecond)
	code, cross := c.call("POST", "/api/conversations/"+channelID+"/messages",
		fmt.Sprintf(`{"body":"@agent:%s not for the router"}`, specialistSlug))
	if code != 201 && code != 200 {
		t.Fatalf("cross mention post: %d %v", code, cross)
	}
	expectWake(specialistFrames, specialistID, "mention", cross["id"].(string), channelID)
	select {
	case got := <-done:
		out := mcpToolResult(t, got.env)
		if out["status"] != "timeout" {
			t.Fatalf("router received another agent's wake: %v", out)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("negative await_event did not return")
	}

	// Agent-authored delegation uses the same routing path: one specialist can
	// hand work to the router, while the default agent does not wake itself on
	// its own unaddressed status posts.
	specialistSID := mcpSession(t, c, specialistToken)
	_, env = c.mcp(specialistToken, specialistSID, "95", "tools/call",
		fmt.Sprintf(`{"name":"send_message","arguments":{"conversation_id":%q,"body":"@agent:%s delegated follow-up"}}`, channelID, routerSlug))
	delegated := mcpToolResult(t, env)
	expectWake(routerFrames, routerID, "mention", delegated["id"].(string), channelID)
	_, env = c.mcp(routerToken, sid, "96", "tools/call",
		fmt.Sprintf(`{"name":"send_message","arguments":{"conversation_id":%q,"body":"router status update"}}`, channelID))
	if selfPost := mcpToolResult(t, env); selfPost["id"] == nil {
		t.Fatalf("router self post = %v", selfPost)
	}
	expectNoWake(routerFrames, "router after its own post")

	// Blocking agents from the channel suppresses routing too; a wake to an
	// agent that cannot read the channel would be a false work signal.
	code, blocked := c.call("PATCH", "/api/channels/"+channelID, `{"agents_blocked":true}`)
	if code != 200 {
		t.Fatalf("block agents: %d %v", code, blocked)
	}
	code, hidden := c.call("POST", "/api/conversations/"+channelID+"/messages",
		`{"body":"humans only now"}`)
	if code != 201 && code != 200 {
		t.Fatalf("blocked-channel post: %d %v", code, hidden)
	}
	expectNoWake(routerFrames, "router in blocked channel")
	expectNoWake(specialistFrames, "specialist in blocked channel")
}
