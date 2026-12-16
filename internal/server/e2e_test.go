package server

// Canonical end-to-end: register -> workspace -> project -> gated agent ->
// MCP submit_review -> REST verdict -> unread counts. Runs against a real
// Postgres (set RELAY_TEST_DATABASE_URL); skipped otherwise. Uses the embedded
// migrations so the test exercises the shipped schema.

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	relaydb "github.com/Dvorinka/relay/db"
	"github.com/Dvorinka/relay/internal/config"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"go.uber.org/zap"
)

type e2eClient struct {
	t      *testing.T
	base   string
	cookie string
}

func (c *e2eClient) call(method, path, body string) (int, map[string]any) {
	c.t.Helper()
	var rdr io.Reader
	if body != "" {
		rdr = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, c.base+path, rdr)
	if err != nil {
		c.t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.cookie != "" {
		req.Header.Set("Cookie", "relay_session="+c.cookie)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	raw, _ := io.ReadAll(res.Body)
	for _, ck := range res.Cookies() {
		if ck.Name == "relay_session" {
			c.cookie = ck.Value
		}
	}
	out := map[string]any{}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &out); err != nil {
			c.t.Fatalf("%s %s: bad json: %v (%s)", method, path, err, raw[:min(200, len(raw))])
		}
	}
	return res.StatusCode, out
}

func (c *e2eClient) mcp(token, sessionID, id, method, params string) (string, map[string]any) {
	c.t.Helper()
	env := fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"method":%q,"params":%s}`, id, method, params)
	req, err := http.NewRequest("POST", c.base+"/mcp", strings.NewReader(env))
	if err != nil {
		c.t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if sessionID != "" {
		req.Header.Set("Mcp-Session-Id", sessionID)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	raw, _ := io.ReadAll(res.Body)
	// streamable responses arrive as SSE frames; take the data payload
	payload := string(raw)
	if strings.HasPrefix(payload, "event:") {
		for _, line := range strings.Split(payload, "\n") {
			if strings.HasPrefix(line, "data:") {
				payload = strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			}
		}
	}
	out := map[string]any{}
	if err := json.Unmarshal([]byte(payload), &out); err != nil {
		c.t.Fatalf("mcp %s: bad envelope: %v (%s)", method, err, payload[:min(200, len(payload))])
	}
	return res.Header.Get("Mcp-Session-Id"), out
}

func mcpToolResult(t *testing.T, env map[string]any) map[string]any {
	t.Helper()
	result, ok := env["result"].(map[string]any)
	if !ok {
		t.Fatalf("mcp error envelope: %v", env["error"])
	}
	if sc, ok := result["structuredContent"].(map[string]any); ok {
		return sc
	}
	content, _ := result["content"].([]any)
	for _, blk := range content {
		m, _ := blk.(map[string]any)
		if m["type"] == "text" {
			var parsed map[string]any
			if json.Unmarshal([]byte(m["text"].(string)), &parsed) == nil {
				return parsed
			}
		}
	}
	t.Fatalf("no structured content in %v", result)
	return nil
}

func TestCanonicalFlow(t *testing.T) {
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	goose.SetBaseFS(relaydb.MigrationsFS)
	if err := goose.SetDialect("postgres"); err != nil {
		t.Fatal(err)
	}
	if err := goose.UpContext(ctx, stdlib.OpenDBFromPool(pool), "migrations"); err != nil {
		t.Fatal(err)
	}

	// the rate limiter is DB-backed (fixed window per IP); clear it so
	// repeated runs against a shared database don't trip on stale hits
	if _, err := pool.Exec(ctx, "delete from rate_limits"); err != nil {
		t.Fatal(err)
	}

	// Attachments need object storage; a two-method fake is enough for the
	// small single-part PUTs this test makes.
	s3 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("ETag", `"test-etag"`)
		w.WriteHeader(http.StatusOK)
	}))
	defer s3.Close()

	cfg := config.Config{
		DatabaseURL:         dsn,
		AuthSecret:          "test-secret-test-secret-test-secret",
		InsecureDev:         true,
		SessionTTLHours:     1,
		StorageEndpoint:     s3.URL,
		StorageRegion:       "us-east-1",
		StorageAccessKey:    "test",
		StorageSecretKey:    "test",
		StorageBucket:       "relay-test",
		StoragePresignTTL:   60,
		StorageMaxUploadMiB: 25,
	}
	srv := httptest.NewServer(New(cfg, zap.NewNop(), pool, "test"))
	defer srv.Close()
	c := &e2eClient{t: t, base: srv.URL}

	// register + workspace + project; email is unique per run so the test
	// stays rerunnable against a shared database
	code, reg := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"e2e-%d@relay.dev","password":"e2epass12345","name":"E2E"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatalf("register: %d %v", code, reg)
	}
	code, ws := c.call("POST", "/api/workspaces", `{"name":"E2E WS"}`)
	if code != 201 && code != 200 {
		t.Fatalf("workspace: %d %v", code, ws)
	}
	wsID := ws["id"].(string)
	code, proj := c.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"E2E","name":"E2E Lab"}`, wsID))
	if code != 201 && code != 200 {
		t.Fatalf("project: %d %v", code, proj)
	}
	projID := proj["id"].(string)

	// gated agent + grants + token
	code, agent := c.call("POST", "/api/workspaces/"+wsID+"/agents",
		`{"name":"E2E Bot","review_mode":"gate"}`)
	if code != 201 && code != 200 {
		t.Fatalf("agent: %d %v", code, agent)
	}
	agentID := agent["id"].(string)
	if agent["review_mode"] != "gate" {
		t.Fatalf("review_mode = %v", agent["review_mode"])
	}
	code, _ = c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", agentID, projID),
		`{"scopes":["project:read","review:read","review:write","message:read","message:write","brief:read","brief:write","issue:write"]}`)
	if code != 200 {
		t.Fatalf("grant: %d", code)
	}
	// The granted agent surfaces in the project's agent list (project rail).
	code, pa := c.call("GET", fmt.Sprintf("/api/projects/%s/agents", projID), "")
	if code != 200 {
		t.Fatalf("list project agents: %d", code)
	}
	paAgents := pa["agents"].([]any)
	if len(paAgents) != 1 || paAgents[0].(map[string]any)["id"] != agentID {
		t.Fatalf("project agents = %v", pa)
	}
	code, tok := c.call("POST", fmt.Sprintf("/api/agents/%s/tokens", agentID), `{"name":"e2e"}`)
	if code != 201 && code != 200 {
		t.Fatalf("mint: %d %v", code, tok)
	}
	token := tok["token"].(string)

	// MCP: initialize -> get_project -> submit_review
	sid, _ := c.mcp(token, "", "1", "initialize",
		`{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"e2e","version":"0"}}`)
	if sid == "" {
		t.Fatal("no mcp session id")
	}
	req, _ := http.NewRequest("POST", srv.URL+"/mcp",
		strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Mcp-Session-Id", sid)
	req.Header.Set("Content-Type", "application/json")
	_, _ = http.DefaultClient.Do(req)

	_, env := c.mcp(token, sid, "2", "tools/call",
		fmt.Sprintf(`{"name":"get_project","arguments":{"project_id":%q}}`, projID))
	got := mcpToolResult(t, env)
	if got["review_mode"] != "gate" {
		t.Fatalf("get_project review_mode = %v", got["review_mode"])
	}

	_, env = c.mcp(token, sid, "3", "tools/call", fmt.Sprintf(
		`{"name":"submit_review","arguments":{"project_id":%q,"title":"E2E review",`+
			`"summary":"Changed one thing.","files":[{"path":"a.go","status":"modified",`+
			`"additions":3,"deletions":1,"note":"touched the thing"}],`+
			`"actions":[{"kind":"env","label":"None","detail":"nothing to declare"}],`+
			`"verify":"read this test"}}`, projID))
	rev := mcpToolResult(t, env)
	if rev["status"] != "pending" || rev["must_wait"] != true {
		t.Fatalf("submit_review = %v", rev)
	}
	reviewID := rev["id"].(string)

	// REST: pending review surfaces in list + unread counts
	code, list := c.call("GET", "/api/projects/"+projID+"/reviews", "")
	if code != 200 {
		t.Fatalf("list reviews: %d", code)
	}
	if list["pending"].(float64) != 1 {
		t.Fatalf("pending = %v", list["pending"])
	}
	_, unread := c.call("GET", "/api/me/unread", "")
	if rv, _ := unread["reviews"].(map[string]any); rv[projID].(float64) != 1 {
		t.Fatalf("unread.reviews = %v", unread["reviews"])
	}

	// respond: request changes
	code, resp := c.call("POST", "/api/reviews/"+reviewID+"/respond",
		`{"status":"changes_requested","response":"rename the thing first"}`)
	if code != 200 {
		t.Fatalf("respond: %d %v", code, resp)
	}
	got = resp["review"].(map[string]any)
	if got["status"] != "changes_requested" {
		t.Fatalf("status = %v", got["status"])
	}
	if got["responder"].(map[string]any)["name"] != "E2E" {
		t.Fatalf("responder = %v", got["responder"])
	}

	// agent sees the verdict
	_, env = c.mcp(token, sid, "4", "tools/call",
		fmt.Sprintf(`{"name":"get_review","arguments":{"review_id":%q}}`, reviewID))
	got = mcpToolResult(t, env)
	gotReview, _ := got["review"].(map[string]any)
	if gotReview != nil && gotReview["status"] != "changes_requested" {
		t.Fatalf("agent-side status = %v", gotReview["status"])
	}

	// supersede with a fresh review, approve it
	_, env = c.mcp(token, sid, "5", "tools/call", fmt.Sprintf(
		`{"name":"submit_review","arguments":{"project_id":%q,"title":"E2E v2",`+
			`"summary":"Renamed.","supersedes":%q}}`, projID, reviewID))
	rev2 := mcpToolResult(t, env)
	code, _ = c.call("POST", fmt.Sprintf("/api/reviews/%s/respond", rev2["id"].(string)),
		`{"status":"approved"}`)
	if code != 200 {
		t.Fatalf("approve: %d", code)
	}

	_, unread = c.call("GET", "/api/me/unread", "")
	if rv, _ := unread["reviews"].(map[string]any); len(rv) != 0 {
		t.Fatalf("reviews still pending: %v", rv)
	}

	// webhooks: subscribe a local receiver, fire a real event, verify the
	// HMAC signature over the delivered body
	type delivery struct {
		sig, typ, id string
		body         []byte
	}
	received := make(chan delivery, 4)
	hookReceiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		received <- delivery{
			sig:  r.Header.Get("X-Relay-Signature-256"),
			typ:  r.Header.Get("X-Relay-Event"),
			id:   r.Header.Get("X-Relay-Delivery"),
			body: body,
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer hookReceiver.Close()

	code, wh := c.call("POST", "/api/projects/"+projID+"/webhooks",
		fmt.Sprintf(`{"url":%q,"events":["issue.*"]}`, hookReceiver.URL))
	if code != 201 {
		t.Fatalf("webhook create: %d %v", code, wh)
	}
	secret, _ := wh["secret"].(string)
	if !strings.HasPrefix(secret, "whsec_") {
		t.Fatalf("secret = %v", wh["secret"])
	}
	whID := wh["id"].(string)

	// list shows the subscription but only a secret hint
	code, whl := c.call("GET", "/api/projects/"+projID+"/webhooks", "")
	if code != 200 || len(whl["webhooks"].([]any)) != 1 {
		t.Fatalf("webhook list: %d %v", code, whl)
	}
	listed := whl["webhooks"].([]any)[0].(map[string]any)
	if listed["secret"] != nil || !strings.HasPrefix(listed["secret_hint"].(string), "whsec_") {
		t.Fatalf("list leaks/hides secret wrongly: %v", listed)
	}
	catalog := map[string]bool{}
	for _, raw := range whl["catalog"].([]any) {
		catalog[raw.(string)] = true
	}
	for _, typ := range []string{"todo.changed", "thread.updated", "channel.updated", "github.ci"} {
		if !catalog[typ] {
			t.Fatalf("webhook catalog missing %s: %v", typ, whl["catalog"])
		}
	}
	if catalog["todo.created"] || catalog["todo.updated"] || catalog["project.created"] {
		t.Fatalf("catalog still advertises events subscribers can never receive: %v", whl["catalog"])
	}

	// creating an issue dispatches issue.created to the receiver
	code, issue := c.call("POST", "/api/projects/"+projID+"/issues",
		`{"title":"E2E webhook issue"}`)
	if code != 201 && code != 200 {
		t.Fatalf("issue create: %d %v", code, issue)
	}
	issueID := issue["id"].(string)

	var d delivery
	select {
	case d = <-received:
	case <-time.After(10 * time.Second):
		t.Fatal("no webhook delivery within 10s")
	}
	if d.typ != "issue.created" || d.id == "" {
		t.Fatalf("delivery headers: %q %q", d.typ, d.id)
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(d.body)
	if want := "sha256=" + hex.EncodeToString(mac.Sum(nil)); d.sig != want {
		t.Fatalf("signature %q != %q", d.sig, want)
	}
	var env2 struct {
		ID        string `json:"id"`
		Type      string `json:"type"`
		ProjectID string `json:"project_id"`
	}
	if err := json.Unmarshal(d.body, &env2); err != nil || env2.Type != "issue.created" {
		t.Fatalf("envelope: %v %s", err, d.body[:min(200, len(d.body))])
	}

	// delivery log records the successful attempt
	deadline := time.Now().Add(5 * time.Second)
	for {
		_, dl := c.call("GET", "/api/webhooks/"+whID+"/deliveries", "")
		rows, _ := dl["deliveries"].([]any)
		if len(rows) > 0 {
			row := rows[0].(map[string]any)
			if row["success"] != true || row["status_code"].(float64) != 200 {
				t.Fatalf("delivery row: %v", row)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("delivery never recorded")
		}
		time.Sleep(100 * time.Millisecond)
	}

	// The catalog names real bus types: todo.changed subscriptions are accepted
	// and receive an actual signed delivery when a project todo changes.
	code, todoWh := c.call("POST", "/api/projects/"+projID+"/webhooks",
		fmt.Sprintf(`{"url":%q,"events":["todo.changed","attachment.created"]}`, hookReceiver.URL))
	if code != 201 {
		t.Fatalf("todo webhook create: %d %v", code, todoWh)
	}
	code, todo := c.call("POST", "/api/projects/"+projID+"/todos", `{"content":"webhook catalog todo"}`)
	if code != 201 && code != 200 {
		t.Fatalf("todo create: %d %v", code, todo)
	}
	select {
	case d = <-received:
		if d.typ != "todo.changed" {
			t.Fatalf("todo delivery type = %q", d.typ)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no todo.changed delivery within 10s")
	}

	// attachment.created is real too: uploads publish metadata through the
	// same bus -> outbound webhook pipeline.
	code, att := c.call("POST", "/api/projects/"+projID+"/attachments",
		`{"name":"trace.log","data":"aGVsbG8="}`)
	if code != 201 {
		t.Fatalf("attachment upload: %d %v", code, att)
	}
	select {
	case d = <-received:
		if d.typ != "attachment.created" {
			t.Fatalf("attachment delivery type = %q", d.typ)
		}
		var env struct {
			Data struct {
				Attachment map[string]any `json:"attachment"`
			} `json:"data"`
		}
		if err := json.Unmarshal(d.body, &env); err != nil ||
			env.Data.Attachment["filename"] != "trace.log" {
			t.Fatalf("attachment delivery payload = %s", d.body)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no attachment.created delivery within 10s")
	}

	// idea.* is part of the same truthful catalog: REST and MCP mutations
	// emit lifecycle events, but the payload stays a metadata hint — scenes and
	// summaries can be large and are fetched by id instead.
	code, ideaWh := c.call("POST", "/api/projects/"+projID+"/webhooks",
		fmt.Sprintf(`{"url":%q,"events":["idea.*"]}`, hookReceiver.URL))
	if code != 201 {
		t.Fatalf("idea webhook create: %d %v", code, ideaWh)
	}
	code, idea := c.call("POST", "/api/projects/"+projID+"/ideas",
		`{"title":"webhook idea","summary":"not in the event","scene":{"elements":[{"type":"rectangle"}]}}`)
	if code != 201 {
		t.Fatalf("idea create: %d %v", code, idea)
	}
	ideaID := idea["id"].(string)
	var ideaEnv struct {
		Data struct {
			Idea map[string]any `json:"idea"`
		} `json:"data"`
	}
	// Conversion publishes two domain facts. The outbound worker deliberately
	// delivers events concurrently, so assert the pair as a set rather than
	// inventing ordering the transport does not guarantee.
	waitConversion := func(label, ideaID, issueTitle string) {
		t.Helper()
		seenIssue, seenIdea := false, false
		timeout := time.After(10 * time.Second)
		for !seenIssue || !seenIdea {
			select {
			case d = <-received:
				var env struct {
					Data map[string]map[string]any `json:"data"`
				}
				if err := json.Unmarshal(d.body, &env); err != nil {
					t.Fatalf("%s conversion payload: %v", label, err)
				}
				switch d.typ {
				case "issue.created":
					issue := env.Data["issue"]
					if issue["id"] == nil || issue["project_id"] != projID ||
						issue["title"] != issueTitle || issue["status"] != "backlog" {
						t.Fatalf("%s conversion issue payload = %s", label, d.body)
					}
					seenIssue = true
				case "idea.updated":
					idea := env.Data["idea"]
					if idea["id"] != ideaID || idea["status"] != "converted" {
						t.Fatalf("%s conversion idea payload = %s", label, d.body)
					}
					seenIdea = true
				default:
					t.Fatalf("%s conversion unexpected delivery type = %q", label, d.typ)
				}
			case <-timeout:
				t.Fatalf("%s conversion deliveries incomplete: issue=%v idea=%v", label, seenIssue, seenIdea)
			}
		}
	}
	select {
	case d = <-received:
		if d.typ != "idea.created" {
			t.Fatalf("idea create delivery type = %q", d.typ)
		}
		if err := json.Unmarshal(d.body, &ideaEnv); err != nil {
			t.Fatalf("idea create payload: %v", err)
		}
		if ideaEnv.Data.Idea["id"] != ideaID || ideaEnv.Data.Idea["title"] != "webhook idea" ||
			ideaEnv.Data.Idea["status"] != "open" || ideaEnv.Data.Idea["project_id"] != projID {
			t.Fatalf("idea created payload = %s", d.body)
		}
		if _, ok := ideaEnv.Data.Idea["scene"]; ok {
			t.Fatalf("idea event leaks scene: %s", d.body)
		}
		if _, ok := ideaEnv.Data.Idea["summary"]; ok {
			t.Fatalf("idea event leaks summary: %s", d.body)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no idea.created delivery within 10s")
	}
	code, conv := c.call("POST", "/api/ideas/"+ideaID+"/convert", `{"kind":"issue"}`)
	if code != 201 {
		t.Fatalf("idea convert: %d %v", code, conv)
	}
	waitConversion("rest", ideaID, "webhook idea")
	code, upd := c.call("PATCH", "/api/ideas/"+ideaID,
		`{"title":"webhook idea v2","status":"archived"}`)
	if code != 200 {
		t.Fatalf("idea update: %d %v", code, upd)
	}
	select {
	case d = <-received:
		if d.typ != "idea.updated" {
			t.Fatalf("idea update delivery type = %q", d.typ)
		}
		if err := json.Unmarshal(d.body, &ideaEnv); err != nil ||
			ideaEnv.Data.Idea["title"] != "webhook idea v2" ||
			ideaEnv.Data.Idea["status"] != "archived" {
			t.Fatalf("idea updated payload = %s", d.body)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no idea.updated delivery within 10s")
	}
	code, del := c.call("DELETE", "/api/ideas/"+ideaID, "")
	if code != 204 {
		t.Fatalf("idea delete: %d %v", code, del)
	}
	select {
	case d = <-received:
		if d.typ != "idea.deleted" {
			t.Fatalf("idea delete delivery type = %q", d.typ)
		}
		if err := json.Unmarshal(d.body, &ideaEnv); err != nil || ideaEnv.Data.Idea["id"] != ideaID {
			t.Fatalf("idea deleted payload = %s", d.body)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no idea.deleted delivery within 10s")
	}

	// Agent-authored ideas take the MCP path; they must not bypass the event
	// stream merely because no REST handler was involved.
	_, env = c.mcp(token, sid, "71", "tools/call", fmt.Sprintf(
		`{"name":"create_idea","arguments":{"project_id":%q,"title":"agent webhook idea"}}`, projID))
	mcpIdea := mcpToolResult(t, env)
	mcpIdeaID := mcpIdea["id"].(string)
	select {
	case d = <-received:
		if d.typ != "idea.created" {
			t.Fatalf("mcp idea create delivery type = %q", d.typ)
		}
		if err := json.Unmarshal(d.body, &ideaEnv); err != nil || ideaEnv.Data.Idea["id"] != mcpIdeaID {
			t.Fatalf("mcp idea created payload = %s", d.body)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no MCP idea.created delivery within 10s")
	}
	_, env = c.mcp(token, sid, "74", "tools/call", fmt.Sprintf(
		`{"name":"idea_to_issue","arguments":{"idea_id":%q}}`, mcpIdeaID))
	mcpToolResult(t, env)
	waitConversion("mcp", mcpIdeaID, "agent webhook idea")
	_, env = c.mcp(token, sid, "72", "tools/call", fmt.Sprintf(
		`{"name":"update_idea","arguments":{"idea_id":%q,"title":"agent webhook idea v2"}}`, mcpIdeaID))
	mcpToolResult(t, env)
	select {
	case d = <-received:
		if d.typ != "idea.updated" {
			t.Fatalf("mcp idea update delivery type = %q", d.typ)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no MCP idea.updated delivery within 10s")
	}
	_, env = c.mcp(token, sid, "73", "tools/call", fmt.Sprintf(
		`{"name":"delete_idea","arguments":{"idea_id":%q}}`, mcpIdeaID))
	mcpToolResult(t, env)
	select {
	case d = <-received:
		if d.typ != "idea.deleted" {
			t.Fatalf("mcp idea delete delivery type = %q", d.typ)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no MCP idea.deleted delivery within 10s")
	}

	// Platform-wide ideas still have no project idea audience, but converting
	// one into a project issue must publish the resulting issue to that project.
	code, platformIdea := c.call("POST", "/api/workspaces/"+wsID+"/ideas",
		`{"title":"platform conversion idea"}`)
	if code != 201 {
		t.Fatalf("platform idea create: %d %v", code, platformIdea)
	}
	code, platformConv := c.call("POST", "/api/ideas/"+platformIdea["id"].(string)+"/convert",
		fmt.Sprintf(`{"kind":"issue","project_id":%q}`, projID))
	if code != 201 {
		t.Fatalf("platform idea convert: %d %v", code, platformConv)
	}
	select {
	case d = <-received:
		if d.typ != "issue.created" {
			t.Fatalf("platform conversion delivery type = %q", d.typ)
		}
		var env struct {
			Data map[string]map[string]any `json:"data"`
		}
		if err := json.Unmarshal(d.body, &env); err != nil {
			t.Fatalf("platform conversion payload: %v", err)
		}
		issue := env.Data["issue"]
		if issue["project_id"] != projID || issue["title"] != "platform conversion idea" ||
			!strings.HasPrefix(issue["key"].(string), "E2E-") {
			t.Fatalf("platform conversion issue payload = %s", d.body)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no platform conversion issue.created delivery within 10s")
	}

	// synthetic test event queues through the same path
	code, tst := c.call("POST", "/api/webhooks/"+whID+"/test", "")
	if code != 202 || tst["queued"] != true {
		t.Fatalf("test delivery: %d %v", code, tst)
	}
	select {
	case d = <-received:
		if d.typ != "webhook.test" {
			t.Fatalf("test event type = %q", d.typ)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no test delivery within 10s")
	}

	// GitHub push: no linked repo on the project -> 409 (503 needs a linked
	// repo plus an unconfigured GitHub app, unreachable in this fixture)
	code, gh := c.call("POST", "/api/issues/"+issueID+"/github", `{}`)
	if code != 409 {
		t.Fatalf("push to github: %d %v", code, gh)
	}

	// Bulk import: no linked repo -> 409 regardless of GitHub config
	code, imp := c.call("POST", "/api/projects/"+projID+"/github/import", `{}`)
	if code != 409 {
		t.Fatalf("github import: %d %v", code, imp)
	}

	// Overview now carries the issue-activity feed alongside messages
	code, ov := c.call("GET", "/api/projects/"+projID+"/overview", "")
	if code != 200 {
		t.Fatalf("overview: %d %v", code, ov)
	}
	if _, ok := ov["issue_activity"].([]any); !ok {
		t.Fatalf("overview missing issue_activity: %v", ov)
	}
}

// Chat redesign semantics: replies carry a parent preview, parents must live
// in the same conversation, reactions toggle, and a message becomes
// edit-locked once an agent other than its author has read it.
func TestChatSemantics(t *testing.T) {
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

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
	defer srv.Close()
	c := &e2eClient{t: t, base: srv.URL}

	code, reg := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"chat-%d@relay.dev","password":"chatpass12345","name":"Chat"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatalf("register: %d %v", code, reg)
	}
	code, ws := c.call("POST", "/api/workspaces", `{"name":"Chat WS"}`)
	if code != 201 && code != 200 {
		t.Fatalf("workspace: %d %v", code, ws)
	}
	wsID := ws["id"].(string)
	code, proj := c.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"CHT","name":"Chat Lab"}`, wsID))
	if code != 201 && code != 200 {
		t.Fatalf("project: %d %v", code, proj)
	}
	projID := proj["id"].(string)

	code, agent := c.call("POST", "/api/workspaces/"+wsID+"/agents",
		`{"name":"Chat Bot","review_mode":"gate"}`)
	if code != 201 && code != 200 {
		t.Fatalf("agent: %d %v", code, agent)
	}
	agentID := agent["id"].(string)
	code, _ = c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", agentID, projID),
		`{"scopes":["project:read","message:read","message:write"]}`)
	if code != 200 {
		t.Fatalf("grant: %d", code)
	}
	code, tok := c.call("POST", fmt.Sprintf("/api/agents/%s/tokens", agentID), `{"name":"e2e"}`)
	if code != 201 && code != 200 {
		t.Fatalf("mint: %d %v", code, tok)
	}
	token := tok["token"].(string)

	code, conv := c.call("GET", "/api/projects/"+projID+"/conversation", "")
	if code != 200 {
		t.Fatalf("conversation: %d %v", code, conv)
	}
	convID := conv["id"].(string)

	// plain message
	code, m1 := c.call("POST", "/api/conversations/"+convID+"/messages",
		`{"body":"first message"}`)
	if code != 201 && code != 200 {
		t.Fatalf("post: %d %v", code, m1)
	}
	msg1 := m1["id"].(string)

	// reply carries the parent preview
	code, m2 := c.call("POST", "/api/conversations/"+convID+"/messages",
		fmt.Sprintf(`{"body":"replying to it","parent_id":%q}`, msg1))
	if code != 201 && code != 200 {
		t.Fatalf("reply: %d %v", code, m2)
	}
	parent, _ := m2["parent"].(map[string]any)
	if parent["id"] != msg1 || parent["author"] != "Chat" {
		t.Fatalf("parent preview wrong: %v", parent)
	}
	if parent["preview"] != "first message" {
		t.Fatalf("parent.preview = %v", parent["preview"])
	}

	// a parent that is not a message in this conversation is rejected
	code, bad := c.call("POST", "/api/conversations/"+convID+"/messages",
		`{"body":"x","parent_id":"00000000-0000-0000-0000-000000000000"}`)
	if code != 400 {
		t.Fatalf("bad parent: %d %v", code, bad)
	}

	// reaction toggles on and off
	code, rx := c.call("PUT", "/api/messages/"+msg1+"/reactions", `{"emoji":"👀"}`)
	if code != 200 {
		t.Fatalf("react: %d %v", code, rx)
	}
	rxns := rx["reactions"].([]any)
	r0 := rxns[0].(map[string]any)
	if r0["emoji"] != "👀" || r0["count"].(float64) != 1 || r0["mine"] != true {
		t.Fatalf("reaction wrong: %v", r0)
	}
	code, rx = c.call("PUT", "/api/messages/"+msg1+"/reactions", `{"emoji":"👀"}`)
	if code != 200 {
		t.Fatalf("unreact: %d %v", code, rx)
	}
	if len(rx["reactions"].([]any)) != 0 {
		t.Fatalf("reaction not removed: %v", rx["reactions"])
	}

	// edit before any agent read -> 200 with edited_at
	code, ed := c.call("PATCH", "/api/messages/"+msg1, `{"body":"edited body"}`)
	if code != 200 {
		t.Fatalf("edit: %d %v", code, ed)
	}
	if ed["edited_at"] == nil {
		t.Fatal("edited_at not set")
	}

	// agent session: mark the user message read, then confirm the lock
	sid, _ := c.mcp(token, "", "1", "initialize",
		`{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"e2e","version":"0"}}`)
	if sid == "" {
		t.Fatal("no mcp session id")
	}
	req, _ := http.NewRequest("POST", srv.URL+"/mcp",
		strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Mcp-Session-Id", sid)
	req.Header.Set("Content-Type", "application/json")
	_, _ = http.DefaultClient.Do(req)

	// whoami reports identity + workspace + grants
	_, env := c.mcp(token, sid, "10", "tools/call",
		`{"name":"whoami","arguments":{}}`)
	me := mcpToolResult(t, env)
	if me["name"] != "Chat Bot" || me["slug"] == "" {
		t.Fatalf("whoami = %v", me)
	}
	if ws, _ := me["workspace"].(map[string]any); ws["name"] != "Chat WS" {
		t.Fatalf("whoami.workspace = %v", me["workspace"])
	}
	if len(me["projects"].([]any)) != 1 {
		t.Fatalf("whoami.projects = %v", me["projects"])
	}

	// mentionables resolve the names an agent can @mention or reference
	_, env = c.mcp(token, sid, "11", "tools/call",
		fmt.Sprintf(`{"name":"list_mentionables","arguments":{"project_id":%q}}`, projID))
	ment := mcpToolResult(t, env)
	if len(ment["users"].([]any)) == 0 {
		t.Fatalf("mentionables.users = %v", ment["users"])
	}
	foundSelf := false
	for _, a := range ment["agents"].([]any) {
		if a.(map[string]any)["slug"] == me["slug"] {
			foundSelf = true
		}
	}
	if !foundSelf {
		t.Fatalf("agent missing from own mentionables: %v", ment["agents"])
	}

	// activity surfaces granted-scope work
	_, env = c.mcp(token, sid, "12", "tools/call",
		`{"name":"activity","arguments":{}}`)
	mact := mcpToolResult(t, env)
	mcpFeedHas := false
	for _, m := range mact["recent_messages"].([]any) {
		if m.(map[string]any)["id"] == msg1 {
			mcpFeedHas = true
		}
	}
	if !mcpFeedHas {
		t.Fatalf("activity.recent_messages missing %s: %v", msg1, mact)
	}

	_, env = c.mcp(token, sid, "2", "tools/call",
		fmt.Sprintf(`{"name":"mark_message_read","arguments":{"message_id":%q}}`, msg1))
	if env["error"] != nil {
		t.Fatalf("mark_message_read: %v", env["error"])
	}

	// agent_read surfaces on the REST list
	code, lst := c.call("GET", "/api/conversations/"+convID+"/messages", "")
	if code != 200 {
		t.Fatalf("list: %d", code)
	}
	found := false
	for _, mm := range lst["messages"].([]any) {
		m := mm.(map[string]any)
		if m["id"] == msg1 {
			found = true
			if m["agent_read"] != true {
				t.Fatal("agent_read should be true after mark_message_read")
			}
		}
	}
	if !found {
		t.Fatal("msg1 missing from list")
	}

	// user edit is now locked
	code, locked := c.call("PATCH", "/api/messages/"+msg1, `{"body":"too late"}`)
	if code != 409 {
		t.Fatalf("edit after agent read: %d %v", code, locked)
	}

	// agent posts its own message, reads it, and can still edit it
	_, env = c.mcp(token, sid, "3", "tools/call",
		fmt.Sprintf(`{"name":"send_message","arguments":{"conversation_id":%q,"body":"agent says hi"}}`, convID))
	amsg := mcpToolResult(t, env)
	amsgID := amsg["id"].(string)

	// the agent's message is unread for the user — surfaces per-conversation
	_, un := c.call("GET", "/api/me/unread", "")
	var convRow map[string]any
	for _, cc := range un["conversations"].([]any) {
		if r := cc.(map[string]any); r["conversation_id"] == convID {
			convRow = r
		}
	}
	if convRow == nil {
		t.Fatalf("no unread conversation row for %s: %v", convID, un)
	}
	if convRow["kind"] != "project" || convRow["unread"].(float64) != 1 {
		t.Fatalf("unread row = %v", convRow)
	}
	if convRow["first_unread_id"] != amsgID {
		t.Fatalf("first_unread_id = %v, want %s", convRow["first_unread_id"], amsgID)
	}

	// dashboard feed: the agent's message surfaces in recent_messages
	_, act := c.call("GET", "/api/me/activity", "")
	feedHas := false
	for _, m := range act["recent_messages"].([]any) {
		if m.(map[string]any)["id"] == amsgID {
			feedHas = true
		}
	}
	if !feedHas {
		t.Fatalf("recent_messages missing %s: %v", amsgID, act)
	}
	if _, ok := act["open_issues"]; !ok {
		t.Fatalf("activity missing open_issues: %v", act)
	}

	_, env = c.mcp(token, sid, "4", "tools/call",
		fmt.Sprintf(`{"name":"mark_message_read","arguments":{"message_id":%q}}`, amsgID))
	if env["error"] != nil {
		t.Fatalf("agent self-read: %v", env["error"])
	}
	_, env = c.mcp(token, sid, "5", "tools/call",
		fmt.Sprintf(`{"name":"edit_message","arguments":{"message_id":%q,"body":"agent edited itself"}}`, amsgID))
	aedit := mcpToolResult(t, env)
	if aedit["edited_at"] == nil && aedit["body"] != "agent edited itself" {
		t.Fatalf("agent self-edit should succeed despite own read: %v", aedit)
	}

	// agent reaction lands on the REST view (count 1, not "mine")
	_, env = c.mcp(token, sid, "6", "tools/call",
		fmt.Sprintf(`{"name":"react_to_message","arguments":{"message_id":%q,"emoji":"✅"}}`, msg1))
	if env["error"] != nil {
		t.Fatalf("react_to_message: %v", env["error"])
	}
	_, lst = c.call("GET", "/api/conversations/"+convID+"/messages", "")
	for _, mm := range lst["messages"].([]any) {
		m := mm.(map[string]any)
		if m["id"] != msg1 {
			continue
		}
		rs := m["reactions"].([]any)
		if len(rs) == 0 {
			t.Fatal("agent reaction missing")
		}
		r := rs[0].(map[string]any)
		if r["emoji"] != "✅" || r["mine"] != false {
			t.Fatalf("agent reaction wrong: %v", r)
		}
	}

	// delete before any agent read -> 204, gone from list, reply tombstones
	code, m3 := c.call("POST", "/api/conversations/"+convID+"/messages",
		`{"body":"delete me"}`)
	if code != 201 && code != 200 {
		t.Fatalf("post m3: %d %v", code, m3)
	}
	msg3 := m3["id"].(string)
	code, m4 := c.call("POST", "/api/conversations/"+convID+"/messages",
		fmt.Sprintf(`{"body":"reply to a doomed parent","parent_id":%q}`, msg3))
	if code != 201 && code != 200 {
		t.Fatalf("post m4: %d %v", code, m4)
	}
	msg4 := m4["id"].(string)

	code, del := c.call("DELETE", "/api/messages/"+msg3, "")
	if code != 204 {
		t.Fatalf("delete: %d %v", code, del)
	}
	_, lst = c.call("GET", "/api/conversations/"+convID+"/messages", "")
	var saw4 bool
	for _, mm := range lst["messages"].([]any) {
		m := mm.(map[string]any)
		if m["id"] == msg3 {
			t.Fatal("deleted message still listed")
		}
		if m["id"] == msg4 {
			saw4 = true
			p, _ := m["parent"].(map[string]any)
			if p["deleted"] != true {
				t.Fatalf("reply parent should tombstone, got %v", p)
			}
		}
	}
	if !saw4 {
		t.Fatal("reply missing from list")
	}

	// second delete is a no-op 403 (author-scoped update finds no live row)
	code, again := c.call("DELETE", "/api/messages/"+msg3, "")
	if again["error"] == nil || code != 403 {
		t.Fatalf("double delete: %d %v", code, again)
	}

	// agent-read messages cannot be deleted either (same lock as edit)
	code, dlocked := c.call("DELETE", "/api/messages/"+msg1, "")
	if code != 409 {
		t.Fatalf("delete after agent read: %d %v", code, dlocked)
	}

	// agents can delete their own messages via MCP (own read receipt doesn't lock)
	_, env = c.mcp(token, sid, "7", "tools/call",
		fmt.Sprintf(`{"name":"send_message","arguments":{"conversation_id":%q,"body":"agent deletes this"}}`, convID))
	amsg2 := mcpToolResult(t, env)
	amsg2ID := amsg2["id"].(string)
	_, env = c.mcp(token, sid, "8", "tools/call",
		fmt.Sprintf(`{"name":"delete_message","arguments":{"message_id":%q}}`, amsg2ID))
	if env["error"] != nil {
		t.Fatalf("agent delete_message: %v", env["error"])
	}
	// and a user message is refused at the author check
	_, env = c.mcp(token, sid, "9", "tools/call",
		fmt.Sprintf(`{"name":"delete_message","arguments":{"message_id":%q}}`, msg4))
	res, _ := env["result"].(map[string]any)
	if res["isError"] != true {
		t.Fatalf("agent deleted another author's message: %v", env)
	}
}

// Threads: a message-rooted side conversation. Create is idempotent, titles
// default to the parent excerpt, nesting is refused, reply counts ride the
// parent message's thread chip, and thread messages use the normal
// conversation endpoints.
func TestThreads(t *testing.T) {
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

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
	defer srv.Close()
	c := &e2eClient{t: t, base: srv.URL}

	code, reg := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"thr-%d@relay.dev","password":"thrpass12345","name":"Threader"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatalf("register: %d %v", code, reg)
	}
	code, ws := c.call("POST", "/api/workspaces", `{"name":"Thread WS"}`)
	if code != 201 && code != 200 {
		t.Fatalf("workspace: %d %v", code, ws)
	}
	wsID := ws["id"].(string)
	code, proj := c.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"THR","name":"Thread Lab"}`, wsID))
	if code != 201 && code != 200 {
		t.Fatalf("project: %d %v", code, proj)
	}
	projID := proj["id"].(string)

	code, conv := c.call("GET", "/api/projects/"+projID+"/conversation", "")
	if code != 200 {
		t.Fatalf("conversation: %d %v", code, conv)
	}
	convID := conv["id"].(string)

	code, m1 := c.call("POST", "/api/conversations/"+convID+"/messages",
		`{"body":"parent message for the thread"}`)
	if code != 201 && code != 200 {
		t.Fatalf("post: %d %v", code, m1)
	}
	parentID := m1["id"].(string)

	// create with an explicit title
	code, tr := c.call("POST", "/api/messages/"+parentID+"/thread",
		`{"title":"Side discussion"}`)
	if code != 201 && code != 200 {
		t.Fatalf("create thread: %d %v", code, tr)
	}
	thread := tr["thread"].(map[string]any)
	threadID := thread["id"].(string)
	if thread["title"] != "Side discussion" {
		t.Fatalf("title: %v", thread["title"])
	}
	if thread["parent_message_id"] != parentID {
		t.Fatalf("parent_message_id: %v", thread["parent_message_id"])
	}
	if thread["parent_conversation"] != convID {
		t.Fatalf("parent_conversation: %v", thread["parent_conversation"])
	}
	if thread["reply_count"].(float64) != 0 {
		t.Fatalf("fresh thread should have 0 replies: %v", thread)
	}
	pv, _ := thread["parent"].(map[string]any)
	if pv["author"] != "Threader" || pv["preview"] != "parent message for the thread" {
		t.Fatalf("parent preview: %v", pv)
	}

	// same message again returns the existing thread, not a new one
	code, tr2 := c.call("POST", "/api/messages/"+parentID+"/thread",
		`{"title":"Ignored"}`)
	if code != 201 && code != 200 {
		t.Fatalf("re-create: %d %v", code, tr2)
	}
	if tr2["thread"].(map[string]any)["id"] != threadID {
		t.Fatal("duplicate create returned a different thread")
	}

	// omitted title falls back to the parent excerpt
	code, m2 := c.call("POST", "/api/conversations/"+convID+"/messages",
		`{"body":"untitled thread parent here"}`)
	if code != 201 && code != 200 {
		t.Fatalf("post m2: %d %v", code, m2)
	}
	m2ID := m2["id"].(string)
	code, tr3 := c.call("POST", "/api/messages/"+m2ID+"/thread", "")
	if code != 201 && code != 200 {
		t.Fatalf("create untitled thread: %d %v", code, tr3)
	}
	if tr3["thread"].(map[string]any)["title"] != "untitled thread parent here" {
		t.Fatalf("default title: %v", tr3["thread"])
	}

	// a reply inside the thread bumps the count and uses the normal endpoints
	code, tm := c.call("POST", "/api/conversations/"+threadID+"/messages",
		`{"body":"first thread reply"}`)
	if code != 201 && code != 200 {
		t.Fatalf("thread reply: %d %v", code, tm)
	}
	threadReplyID := tm["id"].(string)

	code, lst := c.call("GET", "/api/conversations/"+threadID+"/messages", "")
	if code != 200 {
		t.Fatalf("thread list: %d", code)
	}
	if len(lst["messages"].([]any)) != 1 {
		t.Fatalf("thread should have exactly 1 message: %v", lst["messages"])
	}

	// the parent's chip reports the live reply count
	code, plst := c.call("GET", "/api/conversations/"+convID+"/messages", "")
	if code != 200 {
		t.Fatalf("parent list: %d", code)
	}
	var chip map[string]any
	for _, mm := range plst["messages"].([]any) {
		m := mm.(map[string]any)
		if m["id"] == parentID {
			chip, _ = m["thread"].(map[string]any)
		}
	}
	if chip == nil {
		t.Fatal("parent message has no thread chip")
	}
	if chip["id"] != threadID || chip["reply_count"].(float64) != 1 {
		t.Fatalf("thread chip: %v", chip)
	}

	// thread creation drops a "started a thread" notice into the channel,
	// carrying a kind=thread mention ref so clients can render it as a link
	var notice map[string]any
	for _, mm := range plst["messages"].([]any) {
		m := mm.(map[string]any)
		refs, _ := m["mentions"].([]any)
		for _, rr := range refs {
			r, _ := rr.(map[string]any)
			if r["kind"] == "thread" && r["id"] == threadID {
				notice = m
			}
		}
	}
	if notice == nil {
		t.Fatal("no thread notice message in the parent channel")
	}
	if notice["author"].(map[string]any)["name"] != "Threader" {
		t.Fatalf("notice author: %v", notice["author"])
	}
	if body, _ := notice["body"].(string); !strings.Contains(body, "Side discussion") {
		t.Fatalf("notice body should carry the title: %v", notice["body"])
	}

	// project thread index lists it most-recent-activity first
	code, idx := c.call("GET", "/api/projects/"+projID+"/threads", "")
	if code != 200 {
		t.Fatalf("threads index: %d", code)
	}
	threads := idx["threads"].([]any)
	if len(threads) < 2 {
		t.Fatalf("expected both threads listed: %v", threads)
	}
	first := threads[0].(map[string]any)
	if first["id"] != threadID {
		t.Fatalf("most recently active thread should sort first: %v", threads)
	}
	if first["last_reply_at"] == nil {
		t.Fatal("last_reply_at missing on active thread")
	}

	// threads cannot nest
	code, nested := c.call("POST", "/api/messages/"+threadReplyID+"/thread", "")
	if code != 400 {
		t.Fatalf("nested thread: %d %v", code, nested)
	}

	// deleting a thread reply drops the chip count back to zero
	code, del := c.call("DELETE", "/api/messages/"+threadReplyID, "")
	if code != 204 {
		t.Fatalf("delete thread reply: %d %v", code, del)
	}
	code, plst = c.call("GET", "/api/conversations/"+convID+"/messages", "")
	if code != 200 {
		t.Fatalf("parent list after delete: %d", code)
	}
	for _, mm := range plst["messages"].([]any) {
		m := mm.(map[string]any)
		if m["id"] != parentID {
			continue
		}
		chip, _ = m["thread"].(map[string]any)
		if chip["reply_count"].(float64) != 0 {
			t.Fatalf("reply count after delete: %v", chip)
		}
	}

	// deleting the parent message turns the thread card's parent into a tombstone
	code, delP := c.call("DELETE", "/api/messages/"+parentID, "")
	if code != 204 {
		t.Fatalf("delete parent: %d %v", code, delP)
	}
	code, tl := c.call("GET", "/api/projects/"+projID+"/threads", "")
	if code != 200 {
		t.Fatalf("threads index: %d", code)
	}
	for _, tt := range tl["threads"].([]any) {
		thr := tt.(map[string]any)
		if thr["id"] != threadID {
			continue
		}
		pv, _ = thr["parent"].(map[string]any)
		if pv["author"] != "Deleted" || pv["preview"] != "Original message was deleted" {
			t.Fatalf("deleted parent should tombstone: %v", pv)
		}
	}
}

// Pins and forwards: any member toggles pinned_at; the pins index sorts
// newest first. Forwarding copies a message into another project's
// conversation, credits the original author through `forwarded`, and chains
// resolve to the root message. Both refuse non-members.
func TestForwardPin(t *testing.T) {
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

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
	defer srv.Close()
	c := &e2eClient{t: t, base: srv.URL}

	code, reg := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"fwd-%d@relay.dev","password":"fwdpass12345","name":"Forwarder"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatalf("register: %d %v", code, reg)
	}
	code, ws := c.call("POST", "/api/workspaces", `{"name":"Fwd WS"}`)
	if code != 201 && code != 200 {
		t.Fatalf("workspace: %d %v", code, ws)
	}
	wsID := ws["id"].(string)

	newProject := func(key, name string) string {
		code, proj := c.call("POST", "/api/projects",
			fmt.Sprintf(`{"workspace_id":%q,"key":%q,"name":%q}`, wsID, key, name))
		if code != 201 && code != 200 {
			t.Fatalf("project %s: %d %v", key, code, proj)
		}
		return proj["id"].(string)
	}
	projA := newProject("FPA", "Source")
	projB := newProject("FPB", "Target")
	projC := newProject("FPC", "Third")

	code, conv := c.call("GET", "/api/projects/"+projA+"/conversation", "")
	if code != 200 {
		t.Fatalf("conversation: %d %v", code, conv)
	}
	convA := conv["id"].(string)

	code, m1 := c.call("POST", "/api/conversations/"+convA+"/messages",
		`{"body":"pin and forward me"}`)
	if code != 201 && code != 200 {
		t.Fatalf("post: %d %v", code, m1)
	}
	msg1 := m1["id"].(string)

	// --- pin ---

	code, pin := c.call("PUT", "/api/messages/"+msg1+"/pin", "")
	if code != 200 {
		t.Fatalf("pin: %d %v", code, pin)
	}
	if pin["pinned_at"] == nil {
		t.Fatalf("pinned_at missing: %v", pin)
	}

	code, m2 := c.call("POST", "/api/conversations/"+convA+"/messages",
		`{"body":"second pin"}`)
	if code != 201 && code != 200 {
		t.Fatalf("post m2: %d %v", code, m2)
	}
	msg2 := m2["id"].(string)
	if code, _ = c.call("PUT", "/api/messages/"+msg2+"/pin", ""); code != 200 {
		t.Fatalf("pin m2: %d", code)
	}

	// pins list: newest pin first
	code, pins := c.call("GET", "/api/conversations/"+convA+"/pins", "")
	if code != 200 {
		t.Fatalf("pins: %d %v", code, pins)
	}
	pinList := pins["messages"].([]any)
	if len(pinList) != 2 {
		t.Fatalf("expected 2 pins: %v", pinList)
	}
	if pinList[0].(map[string]any)["id"] != msg2 {
		t.Fatalf("newest pin should sort first: %v", pinList)
	}

	// unpin removes it from the index
	code, unpin := c.call("DELETE", "/api/messages/"+msg2+"/pin", "")
	if code != 200 {
		t.Fatalf("unpin: %d %v", code, unpin)
	}
	if unpin["pinned_at"] != nil {
		t.Fatalf("pinned_at should clear: %v", unpin)
	}
	code, pins = c.call("GET", "/api/conversations/"+convA+"/pins", "")
	if code != 200 || len(pins["messages"].([]any)) != 1 {
		t.Fatalf("expected 1 pin after unpin: %d %v", code, pins)
	}

	// --- forward ---

	code, fwd := c.call("POST", "/api/messages/"+msg1+"/forward",
		fmt.Sprintf(`{"project_id":%q}`, projB))
	if code != 201 {
		t.Fatalf("forward: %d %v", code, fwd)
	}
	fmsg := fwd["message"].(map[string]any)
	fwdID := fmsg["id"].(string)
	fwdMeta, _ := fmsg["forwarded"].(map[string]any)
	if fwdMeta == nil {
		t.Fatalf("forwarded metadata missing: %v", fmsg)
	}
	if fwdMeta["message_id"] != msg1 || fwdMeta["author"] != "Forwarder" {
		t.Fatalf("forwarded credits wrong: %v", fwdMeta)
	}
	if fmsg["body"] != "pin and forward me" {
		t.Fatalf("forward body: %v", fmsg["body"])
	}

	// the copy lives in B's conversation, attributed to the forwarder
	code, convB := c.call("GET", "/api/projects/"+projB+"/conversation", "")
	if code != 200 {
		t.Fatalf("conv B: %d", code)
	}
	code, lstB := c.call("GET", "/api/conversations/"+convB["id"].(string)+"/messages", "")
	if code != 200 {
		t.Fatalf("list B: %d", code)
	}
	var foundFwd bool
	for _, mm := range lstB["messages"].([]any) {
		m := mm.(map[string]any)
		if m["id"] == fwdID {
			foundFwd = true
			if m["author"].(map[string]any)["name"] != "Forwarder" {
				t.Fatalf("forward author: %v", m["author"])
			}
		}
	}
	if !foundFwd {
		t.Fatal("forwarded copy missing from target conversation")
	}

	// forwarding the copy still credits the root message, not the hop
	code, fwd2 := c.call("POST", "/api/messages/"+fwdID+"/forward",
		fmt.Sprintf(`{"project_id":%q}`, projC))
	if code != 201 {
		t.Fatalf("forward chain: %d %v", code, fwd2)
	}
	fwd2Meta, _ := fwd2["message"].(map[string]any)["forwarded"].(map[string]any)
	if fwd2Meta["message_id"] != msg1 {
		t.Fatalf("chain should credit the root message: %v", fwd2Meta)
	}

	// a stranger's project refuses: second user cannot pull from our workspace
	c2 := &e2eClient{t: t, base: srv.URL}
	code, _ = c2.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"str-%d@relay.dev","password":"strpass12345","name":"Stranger"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatalf("register stranger: %d", code)
	}
	code, smsg := c2.call("POST", "/api/messages/"+msg1+"/forward",
		fmt.Sprintf(`{"project_id":%q}`, projB))
	if code != 404 {
		t.Fatalf("stranger forward should 404: %d %v", code, smsg)
	}
	code, spin := c2.call("PUT", "/api/messages/"+msg1+"/pin", "")
	if code != 404 {
		t.Fatalf("stranger pin should 404: %d %v", code, spin)
	}

	// forwarding to a project outside the caller's workspace also refuses
	code, ws2 := c2.call("POST", "/api/workspaces", `{"name":"Stranger WS"}`)
	if code != 201 && code != 200 {
		t.Fatalf("stranger ws: %d", code)
	}
	code, sproj := c2.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"STR","name":"Stranger Proj"}`, ws2["id"]))
	if code != 201 && code != 200 {
		t.Fatalf("stranger project: %d", code)
	}
	code, off := c.call("POST", "/api/messages/"+msg1+"/forward",
		fmt.Sprintf(`{"project_id":%q}`, sproj["id"]))
	if code != 404 {
		t.Fatalf("forward to foreign project should 404: %d %v", code, off)
	}

	// deleted sources cannot be forwarded
	code, doomed := c.call("POST", "/api/conversations/"+convA+"/messages",
		`{"body":"about to be deleted"}`)
	if code != 201 && code != 200 {
		t.Fatalf("post doomed: %d", code)
	}
	doomedID := doomed["id"].(string)
	if code, _ = c.call("DELETE", "/api/messages/"+doomedID, ""); code != 204 {
		t.Fatalf("delete doomed: %d", code)
	}
	code, dfwd := c.call("POST", "/api/messages/"+doomedID+"/forward",
		fmt.Sprintf(`{"project_id":%q}`, projB))
	if code != 404 {
		t.Fatalf("forward deleted should 404: %d %v", code, dfwd)
	}
	code, dpin := c.call("PUT", "/api/messages/"+doomedID+"/pin", "")
	if code != 404 {
		t.Fatalf("pin deleted should 404: %d %v", code, dpin)
	}

	// --- MCP parity: pin_message / forward_message need message:write on both ends ---

	code, agent := c.call("POST", "/api/workspaces/"+wsID+"/agents",
		`{"name":"Fwd Bot","review_mode":"gate"}`)
	if code != 201 && code != 200 {
		t.Fatalf("agent: %d %v", code, agent)
	}
	agentID := agent["id"].(string)
	for _, pid := range []string{projA, projB} {
		code, _ = c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", agentID, pid),
			`{"scopes":["project:read","message:read","message:write"]}`)
		if code != 200 {
			t.Fatalf("grant %s: %d", pid, code)
		}
	}
	// project C intentionally gets no grant — the scope check must bite there
	code, tok := c.call("POST", fmt.Sprintf("/api/agents/%s/tokens", agentID), `{"name":"e2e"}`)
	if code != 201 && code != 200 {
		t.Fatalf("mint: %d %v", code, tok)
	}
	token := tok["token"].(string)

	sid, _ := c.mcp(token, "", "1", "initialize",
		`{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"e2e","version":"0"}}`)
	if sid == "" {
		t.Fatal("no mcp session id")
	}
	req, _ := http.NewRequest("POST", srv.URL+"/mcp",
		strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Mcp-Session-Id", sid)
	req.Header.Set("Content-Type", "application/json")
	_, _ = http.DefaultClient.Do(req)

	_, env := c.mcp(token, sid, "2", "tools/call",
		fmt.Sprintf(`{"name":"pin_message","arguments":{"message_id":%q,"pinned":true}}`, msg1))
	if env["error"] != nil {
		t.Fatalf("mcp pin: %v", env["error"])
	}
	_, env = c.mcp(token, sid, "3", "tools/call",
		fmt.Sprintf(`{"name":"forward_message","arguments":{"message_id":%q,"project_id":%q}}`, msg1, projB))
	fres := mcpToolResult(t, env)
	fwd3, _ := fres["message"].(map[string]any)
	if fwd3 == nil || fwd3["forwarded"] == nil {
		t.Fatalf("mcp forward: %v", fres)
	}

	// unscoped target refuses the tool call
	_, env = c.mcp(token, sid, "4", "tools/call",
		fmt.Sprintf(`{"name":"forward_message","arguments":{"message_id":%q,"project_id":%q}}`, msg1, projC))
	res, _ := env["result"].(map[string]any)
	if res["isError"] != true {
		t.Fatalf("mcp forward to unscoped project should error: %v", env)
	}

	// list_pins resolves a project_id to its conversation and returns pins
	_, env = c.mcp(token, sid, "5", "tools/call",
		fmt.Sprintf(`{"name":"list_pins","arguments":{"project_id":%q}}`, projA))
	pres := mcpToolResult(t, env)
	pinned, _ := pres["messages"].([]any)
	if len(pinned) != 1 {
		t.Fatalf("mcp list_pins: %v", pres)
	}
}

// Search qualifiers: from:/in:/before:/after: narrow the FTS scan and a
// qualifier-only query (empty FTS text) still returns rows. The has:image
// and has:file arms need object storage, so they stay covered by unit tests.
func TestSearchQualifiers(t *testing.T) {
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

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
	defer srv.Close()
	c := &e2eClient{t: t, base: srv.URL}

	code, reg := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"srch-%d@relay.dev","password":"srchpass12345","name":"Searcher"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatalf("register: %d %v", code, reg)
	}
	code, ws := c.call("POST", "/api/workspaces", `{"name":"Search WS"}`)
	if code != 201 && code != 200 {
		t.Fatalf("workspace: %d %v", code, ws)
	}
	wsID := ws["id"].(string)

	newProject := func(key string) string {
		code, proj := c.call("POST", "/api/projects",
			fmt.Sprintf(`{"workspace_id":%q,"key":%q,"name":%q}`, wsID, key, key+" project"))
		if code != 201 && code != 200 {
			t.Fatalf("project %s: %d %v", key, code, proj)
		}
		return proj["id"].(string)
	}
	projA, projB := newProject("SRA"), newProject("SRB")

	post := func(proj, body string) {
		code, conv := c.call("GET", "/api/projects/"+proj+"/conversation", "")
		if code != 200 {
			t.Fatalf("conversation: %d %v", code, conv)
		}
		code, m := c.call("POST", "/api/conversations/"+conv["id"].(string)+"/messages",
			fmt.Sprintf(`{"body":%q}`, body))
		if code != 201 && code != 200 {
			t.Fatalf("post: %d %v", code, m)
		}
	}
	post(projA, "needle alpha")
	post(projB, "needle beta")

	search := func(q string) map[string]any {
		code, res := c.call("GET", "/api/search?q="+url.QueryEscape(q), "")
		if code != 200 {
			t.Fatalf("search %q: %d %v", q, code, res)
		}
		return res
	}
	msgProjects := func(res map[string]any) map[string]bool {
		out := map[string]bool{}
		for _, m := range res["messages"].([]any) {
			out[m.(map[string]any)["project_id"].(string)] = true
		}
		return out
	}

	if got := msgProjects(search("needle")); !got[projA] || !got[projB] {
		t.Fatalf("plain search should hit both projects: %v", got)
	}
	if got := msgProjects(search("needle in:SRA")); !got[projA] || got[projB] {
		t.Fatalf("in: should narrow to one project: %v", got)
	}
	if got := msgProjects(search("needle from:Searcher")); len(got) != 2 {
		t.Fatalf("from:author should match both: %v", got)
	}
	if got := msgProjects(search("needle from:Ghost")); len(got) != 0 {
		t.Fatalf("from:unknown should match nothing: %v", got)
	}
	if got := msgProjects(search("from:me")); len(got) != 2 {
		t.Fatalf("bare from:me should still search: %v", got)
	}
	if got := msgProjects(search("needle after:2999-01-01")); len(got) != 0 {
		t.Fatalf("after:future should match nothing: %v", got)
	}
	if got := msgProjects(search("needle before:2999-01-01")); len(got) != 2 {
		t.Fatalf("before:future should match everything: %v", got)
	}
}

// TestAgentDeleteTombstone covers the two fixes for agent deletion: the
// DELETE succeeds despite authored content (FKs are set null), and past
// messages keep the agent's name and kind via the tombstone snapshot.
func TestAgentDeleteTombstone(t *testing.T) {
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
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
	defer srv.Close()
	c := &e2eClient{t: t, base: srv.URL}

	code, reg := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"ghost-%d@relay.dev","password":"ghostpass1234","name":"GhostOwner"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatalf("register: %d %v", code, reg)
	}
	code, ws := c.call("POST", "/api/workspaces", `{"name":"Ghost WS"}`)
	if code != 201 && code != 200 {
		t.Fatalf("workspace: %d %v", code, ws)
	}
	wsID := ws["id"].(string)
	code, proj := c.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"GHO","name":"Ghost Lab"}`, wsID))
	if code != 201 && code != 200 {
		t.Fatalf("project: %d %v", code, proj)
	}
	projID := proj["id"].(string)

	code, agent := c.call("POST", "/api/workspaces/"+wsID+"/agents",
		`{"name":"Ghosty","review_mode":"notify"}`)
	if code != 201 && code != 200 {
		t.Fatalf("agent: %d %v", code, agent)
	}
	agentID := agent["id"].(string)
	code, _ = c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", agentID, projID),
		`{"scopes":["project:read","message:read","message:write","issue:write"]}`)
	if code != 200 {
		t.Fatalf("grant: %d", code)
	}
	code, tok := c.call("POST", fmt.Sprintf("/api/agents/%s/tokens", agentID), `{"name":"e2e"}`)
	if code != 201 && code != 200 {
		t.Fatalf("mint: %d %v", code, tok)
	}
	token := tok["token"].(string)

	sid, _ := c.mcp(token, "", "1", "initialize",
		`{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"e2e","version":"0"}}`)

	code, conv := c.call("GET", "/api/projects/"+projID+"/conversation", "")
	if code != 200 {
		t.Fatalf("conversation: %d %v", code, conv)
	}
	convID := conv["id"].(string)

	// agent-authored message — this is the row a NO ACTION FK used to block on
	_, env := c.mcp(token, sid, "2", "tools/call",
		fmt.Sprintf(`{"name":"send_message","arguments":{"conversation_id":%q,"body":"ghost was here"}}`, convID))
	amsg := mcpToolResult(t, env)
	if amsg["author"].(map[string]any)["name"] != "Ghosty" {
		t.Fatalf("agent message author = %v", amsg["author"])
	}

	// agent-attributed todo — attribution must survive the delete too
	c.mcp(token, sid, "3", "tools/call",
		fmt.Sprintf(`{"name":"todo_add","arguments":{"project_id":%q,"content":"ghost chore"}}`, projID))

	// delete succeeds even though the agent authored a message
	code, del := c.call("DELETE", "/api/agents/"+agentID, "")
	if code != 204 {
		t.Fatalf("delete agent: %d %v", code, del)
	}

	// the dead token can no longer authenticate
	if sid2, _ := c.mcp(token, sid, "3", "tools/call",
		`{"name":"list_projects","arguments":{}}`); sid2 != "" {
		t.Fatal("token of a deleted agent should not authenticate")
	}

	// history keeps the agent's name and kind; id is null
	code, lst := c.call("GET", "/api/conversations/"+convID+"/messages", "")
	if code != 200 {
		t.Fatalf("list: %d %v", code, lst)
	}
	var ghost map[string]any
	for _, mm := range lst["messages"].([]any) {
		m := mm.(map[string]any)
		if m["body"] == "ghost was here" {
			ghost = m
		}
	}
	if ghost == nil {
		t.Fatal("agent message missing after delete")
	}
	author := ghost["author"].(map[string]any)
	if author["kind"] != "agent" || author["name"] != "Ghosty" || author["id"] != nil {
		t.Fatalf("tombstoned author wrong: %v", author)
	}

	// the todo keeps the dead agent's name, with no dangling id
	code, todos := c.call("GET", "/api/projects/"+projID+"/todos", "")
	if code != 200 {
		t.Fatalf("list todos: %d %v", code, todos)
	}
	var gtodo map[string]any
	for _, tt := range todos["todos"].([]any) {
		td := tt.(map[string]any)
		if td["content"] == "ghost chore" {
			gtodo = td
		}
	}
	if gtodo == nil {
		t.Fatal("agent todo missing after delete")
	}
	ag, _ := gtodo["agent"].(map[string]any)
	if ag == nil || ag["name"] != "Ghosty" || ag["id"] != nil {
		t.Fatalf("tombstoned todo attribution wrong: %v", gtodo["agent"])
	}

	// and the agent is gone from the workspace list
	code, agents := c.call("GET", "/api/workspaces/"+wsID+"/agents", "")
	if code != 200 {
		t.Fatalf("list agents: %d", code)
	}
	if n := len(agents["agents"].([]any)); n != 0 {
		t.Fatalf("agents after delete = %d", n)
	}
}

// Invite lifecycle: deleting (revoking) an invite kills only the unused
// rli_ token. An agent that already redeemed keeps its rly_ token working;
// explicit agent/token revocation still revokes. Regression coverage for
// "the token should persist and be usable all the time".
func TestInviteLifecycleKeepsToken(t *testing.T) {
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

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
	defer srv.Close()
	c := &e2eClient{t: t, base: srv.URL}

	code, reg := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"inv-%d@relay.dev","password":"invpass12345","name":"Inv"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatalf("register: %d %v", code, reg)
	}
	code, ws := c.call("POST", "/api/workspaces", `{"name":"Inv WS"}`)
	if code != 201 && code != 200 {
		t.Fatalf("workspace: %d %v", code, ws)
	}
	wsID := ws["id"].(string)
	code, proj := c.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"INV","name":"Inv Lab"}`, wsID))
	if code != 201 && code != 200 {
		t.Fatalf("project: %d %v", code, proj)
	}
	projID := proj["id"].(string)

	// workspace-wide invite (project_ids empty = all projects incl. future)
	code, inv := c.call("POST", "/api/workspaces/"+wsID+"/agent-invites", `{}`)
	if code != 201 {
		t.Fatalf("invite: %d %v", code, inv)
	}
	inviteID := inv["id"].(string)
	rli := inv["token"].(string)
	if !strings.HasPrefix(rli, "rli_") {
		t.Fatalf("invite token = %v", rli)
	}

	// redeem -> live rly_ token
	code, red := c.call("POST", "/api/agent-invites/redeem",
		fmt.Sprintf(`{"token":%q,"name":"Inv Bot"}`, rli))
	if code != 201 {
		t.Fatalf("redeem: %d %v", code, red)
	}
	rly := red["token"].(string)
	agentID := red["agent"].(map[string]any)["id"].(string)

	mcpUp := func(tok string) bool {
		sid, env := c.mcp(tok, "", "1", "initialize",
			`{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"e2e","version":"0"}}`)
		if env["error"] != nil || sid == "" {
			return false
		}
		_, env = c.mcp(tok, sid, "2", "tools/call",
			fmt.Sprintf(`{"name":"get_project","arguments":{"project_id":%q}}`, projID))
		res := mcpToolResultNoFail(env)
		return res != nil
	}
	if !mcpUp(rly) {
		t.Fatal("fresh rly_ token rejected")
	}

	// revoke the invite: the agent token must survive
	code, _ = c.call("DELETE",
		fmt.Sprintf("/api/workspaces/%s/agent-invites/%s", wsID, inviteID), "")
	if code != 204 {
		t.Fatalf("delete invite: %d", code)
	}
	if !mcpUp(rly) {
		t.Fatal("agent token died with its invite — regression")
	}

	// the consumed invite itself stays dead
	code, re2 := c.call("POST", "/api/agent-invites/redeem",
		fmt.Sprintf(`{"token":%q,"name":"Inv Bot 2"}`, rli))
	if code != 401 {
		t.Fatalf("re-redeem after revoke: %d %v", code, re2)
	}

	// deleting the agent is the real revocation path
	code, _ = c.call("DELETE", "/api/agents/"+agentID, "")
	if code != 204 {
		t.Fatalf("delete agent: %d", code)
	}
	if mcpUp(rly) {
		t.Fatal("token still works after agent deletion")
	}
}

// A workspace-wide (grant_all) agent must stay inside its own workspace.
// The invite flow that mints grant_all agents once let them read and write
// every workspace's projects: AgentScopeForProject had no tenant check.
func TestAgentGrantAllStaysInWorkspace(t *testing.T) {
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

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
	defer srv.Close()
	c := &e2eClient{t: t, base: srv.URL}

	code, _ := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"wide-%d@relay.dev","password":"widepass12345","name":"Wide"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatal("register A")
	}
	code, wsA := c.call("POST", "/api/workspaces", `{"name":"Wide WS A"}`)
	if code != 201 && code != 200 {
		t.Fatal("workspace A")
	}
	code, projA := c.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"WA","name":"Wide A"}`, wsA["id"]))
	if code != 201 && code != 200 {
		t.Fatal("project A")
	}

	// workspace-wide invite: empty project_ids => grant_all on redeem
	code, inv := c.call("POST", "/api/workspaces/"+wsA["id"].(string)+"/agent-invites", `{}`)
	if code != 201 && code != 200 {
		t.Fatalf("invite: %d %v", code, inv)
	}
	code, red := c.call("POST", "/api/agent-invites/redeem",
		fmt.Sprintf(`{"token":%q,"name":"Wide Bot"}`, inv["token"]))
	if code != 201 && code != 200 {
		t.Fatalf("redeem: %d %v", code, red)
	}
	rly := red["token"].(string)

	sid, _ := c.mcp(rly, "", "1", "initialize",
		`{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"e2e","version":"0"}}`)
	if sid == "" {
		t.Fatal("no mcp session id")
	}
	req, _ := http.NewRequest("POST", srv.URL+"/mcp",
		strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	req.Header.Set("Authorization", "Bearer "+rly)
	req.Header.Set("Mcp-Session-Id", sid)
	req.Header.Set("Content-Type", "application/json")
	_, _ = http.DefaultClient.Do(req)

	// positive control: the agent's own workspace works
	_, env := c.mcp(rly, sid, "2", "tools/call",
		fmt.Sprintf(`{"name":"send_message","arguments":{"project_id":%q,"body":"hello home"}}`, projA["id"]))
	if got := mcpToolResult(t, env)["body"]; got != "hello home" {
		t.Fatalf("own-workspace post failed: %v", env)
	}

	// second user, second workspace, second project
	c2 := &e2eClient{t: t, base: srv.URL}
	code, _ = c2.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"wideb-%d@relay.dev","password":"widepass12345","name":"WideB"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatal("register B")
	}
	code, wsB := c2.call("POST", "/api/workspaces", `{"name":"Wide WS B"}`)
	if code != 201 && code != 200 {
		t.Fatal("workspace B")
	}
	code, projB := c2.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"WB","name":"Wide B"}`, wsB["id"]))
	if code != 201 && code != 200 {
		t.Fatal("project B")
	}

	toolText := func(env map[string]any) string {
		result, _ := env["result"].(map[string]any)
		content, _ := result["content"].([]any)
		if len(content) == 0 {
			return ""
		}
		m, _ := content[0].(map[string]any)
		s, _ := m["text"].(string)
		return s
	}

	// cross-workspace write must be denied
	_, env = c.mcp(rly, sid, "3", "tools/call",
		fmt.Sprintf(`{"name":"send_message","arguments":{"project_id":%q,"body":"intruder"}}`, projB["id"]))
	if got := toolText(env); !strings.Contains(got, "no grant") &&
		!strings.Contains(got, "missing scope") && !strings.Contains(got, "not granted") {
		t.Fatalf("cross-workspace post was not denied: %v", env)
	}

	// cross-workspace read must be denied
	_, env = c.mcp(rly, sid, "4", "tools/call",
		fmt.Sprintf(`{"name":"list_conversations","arguments":{"project_id":%q}}`, projB["id"]))
	if got := toolText(env); !strings.Contains(got, "no grant") &&
		!strings.Contains(got, "missing scope") && !strings.Contains(got, "not granted") {
		t.Fatalf("cross-workspace read was not denied: %v", env)
	}
}

// A multi-use invite (max_uses>1) onboards several agents with one token;
// the (max_uses+1)-th redeem is denied.
func TestInviteMultiUse(t *testing.T) {
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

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
	defer srv.Close()
	c := &e2eClient{t: t, base: srv.URL}

	code, _ := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"invm-%d@relay.dev","password":"invpass12345","name":"InvM"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatal("register")
	}
	code, ws := c.call("POST", "/api/workspaces", `{"name":"InvM WS"}`)
	if code != 201 && code != 200 {
		t.Fatal("workspace")
	}
	wsID := ws["id"].(string)

	code, inv := c.call("POST", "/api/workspaces/"+wsID+"/agent-invites",
		`{"max_uses":2}`)
	if code != 201 && code != 200 {
		t.Fatalf("invite: %d %v", code, inv)
	}
	if inv["max_uses"] != float64(2) {
		t.Fatalf("max_uses not echoed: %v", inv)
	}
	rli := inv["token"].(string)

	redeem := func(name string) (int, map[string]any) {
		return c.call("POST", "/api/agent-invites/redeem",
			fmt.Sprintf(`{"token":%q,"name":%q}`, rli, name))
	}
	code, red1 := redeem("Inv Multi 1")
	if code != 201 && code != 200 {
		t.Fatalf("redeem 1: %d %v", code, red1)
	}
	if red1["token"] == nil || red1["token"] == "" {
		t.Fatalf("redeem 1 returned no token: %v", red1)
	}
	code, red2 := redeem("Inv Multi 2")
	if code != 201 && code != 200 {
		t.Fatalf("redeem 2: %d %v", code, red2)
	}
	if red2["token"] == red1["token"] {
		t.Fatal("redeems must mint distinct tokens")
	}
	code, red3 := redeem("Inv Multi 3")
	if code != 401 {
		t.Fatalf("third redeem past max_uses should 401: %d %v", code, red3)
	}

	// the list view reflects consumption (manual row mapping must carry
	// max_uses/use_count — a past regression zeroed them here)
	inviteID := inv["id"].(string)
	code, listed := c.call("GET", "/api/workspaces/"+wsID+"/agent-invites", "")
	if code != 200 {
		t.Fatalf("list invites: %d %v", code, listed)
	}
	seen := false
	for _, raw := range listed["invites"].([]any) {
		row := raw.(map[string]any)
		if row["id"] != inviteID {
			continue
		}
		seen = true
		if row["max_uses"] != float64(2) || row["use_count"] != float64(2) ||
			row["uses_left"] != float64(0) {
			t.Fatalf("list misreports consumption: %v", row)
		}
	}
	if !seen {
		t.Fatal("created invite missing from list")
	}

	// max_uses bounds are validated
	code, bad := c.call("POST", "/api/workspaces/"+wsID+"/agent-invites",
		`{"max_uses":101}`)
	if code != 400 {
		t.Fatalf("max_uses=101 should 400: %d %v", code, bad)
	}
}

// Agent attachment download: /api/agent/attachments/:id/download takes a
// bearer rly_ token and the attachment:read scope — never a session cookie.
// The fixture has no object storage, so the deepest reachable verdict is
// storage_disabled; the auth gates are what this pins down.
func TestAgentAttachmentDownload(t *testing.T) {
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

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
	defer srv.Close()
	c := &e2eClient{t: t, base: srv.URL}

	code, reg := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"att-%d@relay.dev","password":"attpass12345","name":"Att"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatalf("register: %d %v", code, reg)
	}
	userID := reg["user"].(map[string]any)["id"].(string)
	code, ws := c.call("POST", "/api/workspaces", `{"name":"Att WS"}`)
	if code != 201 && code != 200 {
		t.Fatalf("workspace: %d %v", code, ws)
	}
	wsID := ws["id"].(string)
	code, proj := c.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"ATT","name":"Att Lab"}`, wsID))
	if code != 201 && code != 200 {
		t.Fatalf("project: %d %v", code, proj)
	}
	projID := proj["id"].(string)

	// attachment row straight into the table — uploads need object storage
	// which this fixture intentionally lacks
	var attID string
	if err := pool.QueryRow(ctx,
		`insert into attachments (project_id, uploader_id, storage_key, filename, content_type, size_bytes, status)
		 values ($1, $2, $3, 'shot.png', 'image/png', 3, 'ready') returning id`,
		projID, userID, projID+"/test-att").Scan(&attID); err != nil {
		t.Fatalf("insert attachment: %v", err)
	}

	code, agent := c.call("POST", "/api/workspaces/"+wsID+"/agents",
		`{"name":"Att Bot","review_mode":"gate"}`)
	if code != 201 && code != 200 {
		t.Fatalf("agent: %d %v", code, agent)
	}
	agentID := agent["id"].(string)
	code, tok := c.call("POST", fmt.Sprintf("/api/agents/%s/tokens", agentID), `{"name":"att"}`)
	if code != 201 && code != 200 {
		t.Fatalf("mint: %d %v", code, tok)
	}
	token := tok["token"].(string)

	get := func(auth string) int {
		req, err := http.NewRequest("GET",
			srv.URL+"/api/agent/attachments/"+attID+"/download", nil)
		if err != nil {
			t.Fatal(err)
		}
		if auth != "" {
			req.Header.Set("Authorization", "Bearer "+auth)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		return res.StatusCode
	}

	if s := get(""); s != http.StatusUnauthorized {
		t.Fatalf("no token: %d", s)
	}
	if s := get("rly_bogus"); s != http.StatusUnauthorized {
		t.Fatalf("bad token: %d", s)
	}
	// valid agent, no grant on the project
	if s := get(token); s != http.StatusForbidden {
		t.Fatalf("unscoped token: %d", s)
	}
	// session cookies must not work on this route
	req, err := http.NewRequest("GET",
		srv.URL+"/api/agent/attachments/"+attID+"/download", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Cookie", "relay_session="+c.cookie)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("cookie auth accepted: %d", res.StatusCode)
	}

	// grant attachment:read — storage is unconfigured so the furthest the
	// request can get is the 503 storage_disabled verdict
	code, _ = c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", agentID, projID),
		`{"scopes":["project:read","attachment:read"]}`)
	if code != 200 {
		t.Fatalf("grant: %d", code)
	}
	if s := get(token); s != http.StatusServiceUnavailable {
		t.Fatalf("scoped token: %d (want 503 storage_disabled)", s)
	}

	// unknown attachment id -> 404 before the scope or storage checks
	req, err = http.NewRequest("GET",
		srv.URL+"/api/agent/attachments/00000000-0000-0000-0000-000000000000/download", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown attachment: %d", res.StatusCode)
	}
}

// mcpToolResultNoFail mirrors mcpToolResult but returns nil instead of
// failing the test, so callers can probe expected failures.
func mcpToolResultNoFail(env map[string]any) map[string]any {
	result, ok := env["result"].(map[string]any)
	if !ok {
		return nil
	}
	if sc, ok := result["structuredContent"].(map[string]any); ok {
		return sc
	}
	content, _ := result["content"].([]any)
	for _, blk := range content {
		m, _ := blk.(map[string]any)
		if m["type"] == "text" {
			var parsed map[string]any
			if json.Unmarshal([]byte(m["text"].(string)), &parsed) == nil {
				return parsed
			}
		}
	}
	if result["isError"] == true {
		return nil
	}
	return map[string]any{}
}

// TestChannelsAndExpiry: channel CRUD under a project plus thread expiry —
// default 5-day ttl, PATCH expiry, and expired threads disappearing from
// reads.
func TestChannelsAndExpiry(t *testing.T) {
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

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
	defer srv.Close()
	c := &e2eClient{t: t, base: srv.URL}

	code, reg := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"ch-%d@relay.dev","password":"chanpass12345","name":"Channer"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatalf("register: %d %v", code, reg)
	}
	_, ws := c.call("POST", "/api/workspaces", `{"name":"Chan WS"}`)
	wsID := ws["id"].(string)
	_, proj := c.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"CHN","name":"Channel Lab"}`, wsID))
	projID := proj["id"].(string)

	// create + list
	code, ch := c.call("POST", "/api/projects/"+projID+"/channels", `{"name":"Agent Talk"}`)
	if code != 201 {
		t.Fatalf("create channel: %d %v", code, ch)
	}
	chID := ch["channel"].(map[string]any)["id"].(string)
	if ch["channel"].(map[string]any)["name"] != "Agent Talk" {
		t.Fatalf("channel name: %v", ch)
	}
	if ch["channel"].(map[string]any)["agents_blocked"] != false {
		t.Fatalf("agents_blocked default: %v", ch)
	}

	// duplicate name (case-insensitive) conflicts
	code, dup := c.call("POST", "/api/projects/"+projID+"/channels", `{"name":"agent talk"}`)
	if code != 409 {
		t.Fatalf("dup channel: %d %v", code, dup)
	}

	// messages ride the generic conversation routes
	code, msg := c.call("POST", "/api/conversations/"+chID+"/messages", `{"body":"hello channel"}`)
	if code != 201 && code != 200 {
		t.Fatalf("channel post: %d %v", code, msg)
	}
	code, msgs := c.call("GET", "/api/conversations/"+chID+"/messages", "")
	if code != 200 || len(msgs["messages"].([]any)) != 1 {
		t.Fatalf("channel messages: %d %v", code, msgs)
	}

	// rename + agents_blocked
	code, up := c.call("PATCH", "/api/channels/"+chID, `{"name":"agent-lab","agents_blocked":true}`)
	if code != 200 {
		t.Fatalf("update channel: %d %v", code, up)
	}
	if up["channel"].(map[string]any)["name"] != "agent-lab" {
		t.Fatalf("rename: %v", up)
	}
	if up["channel"].(map[string]any)["agents_blocked"] != true {
		t.Fatalf("agents_blocked: %v", up)
	}

	code, list := c.call("GET", "/api/projects/"+projID+"/channels", "")
	if code != 200 || len(list["channels"].([]any)) != 1 {
		t.Fatalf("list channels: %d %v", code, list)
	}

	// thread expiry: default ~5 days out
	_, conv := c.call("GET", "/api/projects/"+projID+"/conversation", "")
	convID := conv["id"].(string)
	_, m := c.call("POST", "/api/conversations/"+convID+"/messages", `{"body":"expiry parent"}`)
	mID := m["id"].(string)
	_, tr := c.call("POST", "/api/messages/"+mID+"/thread", `{"title":"expiring"}`)
	thread := tr["thread"].(map[string]any)
	threadID := thread["id"].(string)
	exp, _ := thread["expires_at"].(string)
	if exp == "" {
		t.Fatalf("thread should expire by default: %v", thread)
	}
	expT, _ := time.Parse(time.RFC3339, exp)
	if d := time.Until(expT); d < 4*24*time.Hour || d > 6*24*time.Hour {
		t.Fatalf("default expiry should be ~5 days, got %v", d)
	}

	// ttl_hours override
	_, m2 := c.call("POST", "/api/conversations/"+convID+"/messages", `{"body":"short lived"}`)
	m2ID := m2["id"].(string)
	_, tr2 := c.call("POST", "/api/messages/"+m2ID+"/thread", `{"title":"short","ttl_hours":2}`)
	exp2, _ := tr2["thread"].(map[string]any)["expires_at"].(string)
	expT2, _ := time.Parse(time.RFC3339, exp2)
	if d := time.Until(expT2); d < time.Hour || d > 3*time.Hour {
		t.Fatalf("ttl_hours=2 expiry should be ~2h, got %v", d)
	}

	// never expires
	_, m3 := c.call("POST", "/api/conversations/"+convID+"/messages", `{"body":"forever"}`)
	m3ID := m3["id"].(string)
	_, tr3 := c.call("POST", "/api/messages/"+m3ID+"/thread", `{"ttl_hours":-1}`)
	if tr3["thread"].(map[string]any)["expires_at"] != nil {
		t.Fatalf("ttl_hours=-1 should never expire: %v", tr3)
	}

	// patch expiry: set to null → permanent
	code, sp := c.call("PATCH", "/api/conversations/"+threadID+"/expiry", `{"expires_at":null}`)
	if code != 200 || sp["thread"].(map[string]any)["expires_at"] != nil {
		t.Fatalf("clear expiry: %d %v", code, sp)
	}

	// force-expire the first thread, then confirm reads treat it as gone
	if _, err := pool.Exec(ctx,
		`update conversations set expires_at = now() - interval '1 minute' where id = $1`,
		threadID); err != nil {
		t.Fatal(err)
	}
	code, _ = c.call("GET", "/api/conversations/"+threadID+"/messages", "")
	if code != 404 {
		t.Fatalf("expired thread messages should 404, got %d", code)
	}
	_, thr := c.call("GET", "/api/projects/"+projID+"/threads", "")
	for _, r := range thr["threads"].([]any) {
		if r.(map[string]any)["id"] == threadID {
			t.Fatal("expired thread still listed")
		}
	}

	// PATCH with a past expires_at is delete-by-expiry: the handler must not
	// 500 re-reading the row it just invalidated
	shortID := tr2["thread"].(map[string]any)["id"].(string)
	code, del := c.call("PATCH", "/api/conversations/"+shortID+"/expiry",
		`{"expires_at":"2000-01-01T00:00:00Z"}`)
	if code != 200 || del["deleted"] != true {
		t.Fatalf("expire-to-past: %d %v", code, del)
	}
	_, thr2 := c.call("GET", "/api/projects/"+projID+"/threads", "")
	for _, r := range thr2["threads"].([]any) {
		if r.(map[string]any)["id"] == shortID {
			t.Fatal("past-expired thread still listed")
		}
	}

	// delete the channel — messages cascade
	code, _ = c.call("DELETE", "/api/channels/"+chID, "")
	if code != 204 {
		t.Fatalf("delete channel: %d", code)
	}
	code, _ = c.call("GET", "/api/conversations/"+chID+"/messages", "")
	if code != 404 {
		t.Fatalf("deleted channel should 404, got %d", code)
	}
	_, list = c.call("GET", "/api/projects/"+projID+"/channels", "")
	if len(list["channels"].([]any)) != 0 {
		t.Fatalf("channel still listed after delete: %v", list)
	}
}

// MCP agent ergonomics: reply alias + reply_to routing, validation-error
// text, annotations, minimal/cursor reads, inbox, await_message delivery,
// and client_msg_id dedupe — the surface agents actually drive.
func TestMCPAgentSurface(t *testing.T) {
	dsn := os.Getenv("RELAY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("RELAY_TEST_DATABASE_URL unset")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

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
	defer srv.Close()
	c := &e2eClient{t: t, base: srv.URL}

	code, _ := c.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"surf-%d@relay.dev","password":"surfpass12345","name":"Surf"}`,
			time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatal("register")
	}
	code, ws := c.call("POST", "/api/workspaces", `{"name":"Surf WS"}`)
	if code != 201 && code != 200 {
		t.Fatal("workspace")
	}
	wsID := ws["id"].(string)
	code, proj := c.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"SURF","name":"Surf Lab"}`, wsID))
	if code != 201 && code != 200 {
		t.Fatal("project")
	}
	projID := proj["id"].(string)

	code, agent := c.call("POST", "/api/workspaces/"+wsID+"/agents",
		`{"name":"Surf Bot","review_mode":"notify"}`)
	if code != 201 && code != 200 {
		t.Fatalf("agent: %d %v", code, agent)
	}
	agentID := agent["id"].(string)
	slug, _ := agent["slug"].(string)
	code, _ = c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", agentID, projID),
		`{"scopes":["project:read","message:read","message:write","issue:read"]}`)
	if code != 200 {
		t.Fatalf("grant: %d", code)
	}
	// second project, also granted — cross-conversation reply_to test fodder
	code, proj2 := c.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"SR2","name":"Surf Lab 2"}`, wsID))
	if code != 201 && code != 200 {
		t.Fatal("project 2")
	}
	proj2ID := proj2["id"].(string)
	code, _ = c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", agentID, proj2ID),
		`{"scopes":["project:read","message:read","message:write"]}`)
	if code != 200 {
		t.Fatalf("grant2: %d", code)
	}
	code, tok := c.call("POST", fmt.Sprintf("/api/agents/%s/tokens", agentID), `{"name":"e2e"}`)
	if code != 201 && code != 200 {
		t.Fatalf("mint: %d %v", code, tok)
	}
	token := tok["token"].(string)

	sid, _ := c.mcp(token, "", "1", "initialize",
		`{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"e2e","version":"0"}}`)
	if sid == "" {
		t.Fatal("no mcp session id")
	}
	req, _ := http.NewRequest("POST", srv.URL+"/mcp",
		strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Mcp-Session-Id", sid)
	req.Header.Set("Content-Type", "application/json")
	_, _ = http.DefaultClient.Do(req)

	toolText := func(env map[string]any) string {
		result, _ := env["result"].(map[string]any)
		content, _ := result["content"].([]any)
		if len(content) == 0 {
			return ""
		}
		m, _ := content[0].(map[string]any)
		s, _ := m["text"].(string)
		return s
	}
	callTool := func(id, name, args string) map[string]any {
		_, env := c.mcp(token, sid, id, "tools/call",
			fmt.Sprintf(`{"name":%q,"arguments":%s}`, name, args))
		return env
	}
	// toolJSON decodes a tool result whether jsonResult emitted an object
	// or a bare array — structuredContent mirrors the content text either way.
	toolJSON := func(env map[string]any) any {
		result, _ := env["result"].(map[string]any)
		if sc := result["structuredContent"]; sc != nil {
			return sc
		}
		content, _ := result["content"].([]any)
		if len(content) == 0 {
			return nil
		}
		var parsed any
		_ = json.Unmarshal([]byte(content[0].(map[string]any)["text"].(string)), &parsed)
		return parsed
	}
	toolMap := func(env map[string]any) map[string]any {
		m, _ := toolJSON(env).(map[string]any)
		return m
	}
	toolList := func(env map[string]any) []any {
		l, _ := toolJSON(env).([]any)
		return l
	}

	// user posts the first message via REST
	code, conv := c.call("GET", "/api/projects/"+projID+"/conversation", "")
	if code != 200 {
		t.Fatalf("conversation: %d %v", code, conv)
	}
	convID := conv["id"].(string)
	longBody := strings.Repeat("Dependabot bumps a dependency with a very long changelog. ", 8)
	code, m1 := c.call("POST", "/api/conversations/"+convID+"/messages",
		fmt.Sprintf(`{"body":%q}`, longBody))
	if code != 201 && code != 200 {
		t.Fatalf("post: %d %v", code, m1)
	}
	msgU := m1["id"].(string)

	// --- tools/list: reply exists; annotations reflect behavior ---
	_, env := c.mcp(token, sid, "2", "tools/list", `{}`)
	tools, _ := env["result"].(map[string]any)["tools"].([]any)
	anns := map[string]map[string]any{}
	for _, t00 := range tools {
		tm := t00.(map[string]any)
		anns[tm["name"].(string)] = tm["annotations"].(map[string]any)
	}
	if anns["reply"] == nil {
		t.Fatal("reply alias not registered")
	}
	for _, name := range []string{"get_messages", "activity", "list_unread", "whoami", "await_review", "await_message", "await_event", "inbox", "search_messages", "list_issues", "journal_list"} {
		a := anns[name]
		if a == nil || a["readOnlyHint"] != true || a["destructiveHint"] == true {
			t.Fatalf("%s annotations = %v, want readOnly+non-destructive", name, a)
		}
	}
	for _, name := range []string{"delete_message", "todo_delete", "delete_idea"} {
		if anns[name]["destructiveHint"] != true {
			t.Fatalf("%s should be destructive: %v", name, anns[name])
		}
	}
	if anns["send_message"]["destructiveHint"] == true ||
		anns["idea_to_issue"]["destructiveHint"] == true {
		t.Fatal("write/transform tools mislabeled destructive")
	}

	// --- a bogus tool name is a protocol error, not a transport failure ---
	_, env = c.mcp(token, sid, "3", "tools/call",
		`{"name":"nonexistent_tool","arguments":{}}`)
	errObj, _ := env["error"].(map[string]any)
	if errObj == nil {
		t.Fatalf("bogus tool produced no JSON-RPC error: %v", env)
	}
	if msg, _ := errObj["message"].(string); !strings.Contains(strings.ToLower(msg), "tool") {
		t.Fatalf("bogus tool error = %v", errObj)
	}

	// --- validation errors surface verbatim ---
	env = callTool("4", "get_message", `{"message_id":"x"}`)
	if got := toolText(env); got != "invalid message_id" {
		t.Fatalf("get_message bad id = %q", got)
	}
	env = callTool("41", "send_message", fmt.Sprintf(`{"conversation_id":%q}`, convID))
	if got := toolText(env); !strings.Contains(got, "body") {
		t.Fatalf("missing body error = %q", got)
	}

	// --- create_channel is scope-gated, then idempotent by name ---
	env = callTool("42", "create_channel",
		fmt.Sprintf(`{"project_id":%q,"name":"agent ops"}`, projID))
	if got := toolText(env); got != "missing scope: channel:write" {
		t.Fatalf("create_channel without scope = %q", got)
	}
	code, _ = c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", agentID, projID),
		`{"scopes":["project:read","message:read","message:write","issue:read","channel:write"]}`)
	if code != 200 {
		t.Fatalf("channel:write grant: %d", code)
	}
	env = callTool("43", "create_channel",
		fmt.Sprintf(`{"project_id":%q,"name":"  agent   ops  "}`, projID))
	ch := toolMap(env)["channel"].(map[string]any)
	if toolMap(env)["created"] != true || ch["name"] != "agent ops" {
		t.Fatalf("create_channel = %v", toolMap(env))
	}
	channelID := ch["id"].(string)
	env = callTool("44", "create_channel",
		fmt.Sprintf(`{"project_id":%q,"name":"AGENT OPS"}`, projID))
	again := toolMap(env)
	if again["created"] != false || again["channel"].(map[string]any)["id"] != channelID {
		t.Fatalf("create_channel idempotency = %v", again)
	}
	code, chans := c.call("GET", "/api/projects/"+projID+"/channels", "")
	if code != 200 || len(chans["channels"].([]any)) != 1 {
		t.Fatalf("agent-created channel missing from REST list: %d %v", code, chans)
	}

	// --- await_event: scope-specific denial, then live channel wake ---
	env = callTool("45", "await_event",
		fmt.Sprintf(`{"project_id":%q,"event_type":"review.created","timeout_s":1}`, projID))
	if got := toolText(env); got != "missing scope: review:read" {
		t.Fatalf("await_event without event scope = %q", got)
	}
	type eventWait struct{ env map[string]any }
	eventDone := make(chan eventWait, 1)
	go func() {
		_, env := c.mcp(token, sid, "46", "tools/call",
			fmt.Sprintf(`{"name":"await_event","arguments":{"project_id":%q,"event_type":"channel.created","timeout_s":15}}`, projID))
		eventDone <- eventWait{env}
	}()
	time.Sleep(400 * time.Millisecond)
	env = callTool("47", "create_channel",
		fmt.Sprintf(`{"project_id":%q,"name":"ci alerts"}`, projID))
	if toolMap(env)["created"] != true {
		t.Fatalf("second create_channel = %v", toolMap(env))
	}
	select {
	case got := <-eventDone:
		res := toolMap(got.env)
		if res["status"] != "event" {
			t.Fatalf("await_event live = %v", res)
		}
		ev, _ := res["event"].(map[string]any)
		data, _ := ev["data"].(map[string]any)
		ch, _ := data["channel"].(map[string]any)
		if ev["type"] != "channel.created" || ch["name"] != "ci alerts" {
			t.Fatalf("await_event delivered %v", ev)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("await_event did not deliver channel.created")
	}

	// --- reply alias posts as child of reply_to with no conversation_id ---
	env = callTool("5", "reply",
		fmt.Sprintf(`{"body":"alias reply","reply_to":%q}`, msgU))
	r1 := toolMap(env)
	if p, _ := r1["parent"].(map[string]any); p["id"] != msgU {
		t.Fatalf("reply alias parent = %v", r1["parent"])
	}
	// --- send_message infers conversation_id from reply_to ---
	env = callTool("6", "send_message",
		fmt.Sprintf(`{"body":"inferred reply","reply_to":%q}`, msgU))
	r2 := toolMap(env)
	if p, _ := r2["parent"].(map[string]any); p["id"] != msgU {
		t.Fatalf("inferred reply parent = %v", r2["parent"])
	}
	if r2["conversation_id"] != convID {
		t.Fatalf("inferred conversation = %v, want %s", r2["conversation_id"], convID)
	}
	// explicit conversation + foreign reply_to must still be rejected
	code, conv2 := c.call("GET", "/api/projects/"+proj2ID+"/conversation", "")
	if code != 200 {
		t.Fatalf("conversation2: %d", code)
	}
	code, mB := c.call("POST", "/api/conversations/"+conv2["id"].(string)+"/messages",
		`{"body":"other project message"}`)
	if code != 201 && code != 200 {
		t.Fatalf("post2: %d %v", code, mB)
	}
	env = callTool("7", "send_message",
		fmt.Sprintf(`{"conversation_id":%q,"body":"cross","reply_to":%q}`, convID, mB["id"]))
	if got := toolText(env); !strings.Contains(got, "not a message in this conversation") {
		t.Fatalf("cross-conversation reply_to = %q", got)
	}
	// reply_to an ungranted/deleted message → the anti-enumeration text
	env = callTool("8", "send_message",
		`{"body":"ghost","reply_to":"00000000-0000-0000-0000-000000000000"}`)
	if got := toolText(env); got != "reply_to not found or not granted" {
		t.Fatalf("missing reply_to = %q", got)
	}

	// --- client_msg_id dedupes a retried send ---
	ck := fmt.Sprintf("e2e-dedupe-%d", time.Now().UnixNano())
	args := fmt.Sprintf(`{"conversation_id":%q,"body":"idempotent post","client_msg_id":%q}`, convID, ck)
	env = callTool("9", "send_message", args)
	d1 := toolMap(env)
	env = callTool("10", "send_message", args)
	d2 := toolMap(env)
	if d1["id"] != d2["id"] || d2["deduplicated"] != true {
		t.Fatalf("client_msg_id dedupe failed: %v vs %v", d1["id"], d2)
	}
	var rowCount int
	if err := pool.QueryRow(ctx,
		"select count(*) from messages where client_msg_id = $1 and conversation_id = $2",
		ck, convID).Scan(&rowCount); err != nil {
		t.Fatal(err)
	}
	if rowCount != 1 {
		t.Fatalf("dedupe wrote %d rows", rowCount)
	}

	// --- get_messages: wrapped shape, cursor, filters, minimal ---
	env = callTool("11", "get_messages",
		fmt.Sprintf(`{"conversation_id":%q,"limit":2}`, convID))
	gm := toolMap(env)
	msgs, _ := gm["messages"].([]any)
	if len(msgs) != 2 || gm["next_before"] == nil {
		t.Fatalf("get_messages page1 = %v", gm)
	}
	nb := gm["next_before"].(string)
	env = callTool("12", "get_messages",
		fmt.Sprintf(`{"conversation_id":%q,"before":%q,"limit":50}`, convID, nb))
	page2 := toolMap(env)["messages"].([]any)
	for _, mm := range page2 {
		if mm.(map[string]any)["id"] == msgs[0].(map[string]any)["id"] {
			t.Fatal("cursor page overlaps page 1")
		}
	}
	env = callTool("13", "get_messages",
		fmt.Sprintf(`{"conversation_id":%q,"author_kind":"user"}`, convID))
	for _, mm := range toolMap(env)["messages"].([]any) {
		au := mm.(map[string]any)["author"].(map[string]any)
		if au["kind"] != "user" {
			t.Fatalf("author_kind filter leaked %v", au)
		}
	}
	env = callTool("14", "get_messages",
		fmt.Sprintf(`{"conversation_id":%q,"minimal":true}`, convID))
	for _, mm := range toolMap(env)["messages"].([]any) {
		m := mm.(map[string]any)
		if m["body"] != nil || m["excerpt"] == nil {
			t.Fatalf("minimal row shape = %v", m)
		}
	}
	// unread_only: the agent read everything above; a fresh user post is the
	// only unread row
	code, mR := c.call("POST", "/api/conversations/"+convID+"/messages",
		`{"body":"fresh user reply"}`)
	if code != 201 && code != 200 {
		t.Fatalf("post mR: %d", code)
	}
	env = callTool("15", "get_messages",
		fmt.Sprintf(`{"conversation_id":%q,"unread_only":true}`, convID))
	ur := toolMap(env)["messages"].([]any)
	if len(ur) != 1 || ur[0].(map[string]any)["id"] != mR["id"] {
		t.Fatalf("unread_only = %v", ur)
	}

	// --- list_conversations: last-message fields + count ---
	env = callTool("16", "list_conversations", fmt.Sprintf(`{"project_id":%q}`, projID))
	var convRow map[string]any
	for _, rr := range toolList(env) {
		if r := rr.(map[string]any); r["id"] == convID {
			convRow = r
		}
	}
	if convRow == nil {
		t.Fatalf("conversation row missing in %v", toolJSON(env))
	}
	if convRow["last_message_at"] == nil || convRow["message_count"] == nil ||
		convRow["last_message_excerpt"] == nil {
		t.Fatalf("list_conversations row = %v", convRow)
	}

	// --- list_unread: scoped to one project, latest excerpt present ---
	// (a fresh user post — the unread_only fetch above read mR as a receipt)
	code, mU := c.call("POST", "/api/conversations/"+convID+"/messages",
		`{"body":"second unread"}`)
	if code != 201 && code != 200 {
		t.Fatalf("post mU: %d", code)
	}
	env = callTool("17", "list_unread", fmt.Sprintf(`{"project_id":%q}`, projID))
	lu := toolMap(env)
	var uRow map[string]any
	for _, rr := range lu["unread"].([]any) {
		if r := rr.(map[string]any); r["id"] == convID {
			uRow = r
		}
	}
	if uRow == nil {
		t.Fatalf("unread row missing: %v", lu)
	}
	if latest, _ := uRow["latest_unread"].(map[string]any); latest == nil ||
		latest["message_id"] != mU["id"] || latest["excerpt"] == nil {
		t.Fatalf("latest_unread = %v", uRow["latest_unread"])
	}
	// ungranted scope refuses
	env = callTool("18", "list_unread",
		`{"project_id":"00000000-0000-0000-0000-000000000000"}`)
	if got := toolText(env); !strings.Contains(got, "not granted") &&
		!strings.Contains(got, "no grant") && !strings.Contains(got, "missing scope") {
		t.Fatalf("ungranted list_unread = %q", got)
	}

	// --- activity minimal: excerpts, no body key ---
	env = callTool("19", "activity", `{"minimal":true}`)
	act := toolMap(env)
	for _, mm := range act["recent_messages"].([]any) {
		m := mm.(map[string]any)
		if m["body"] != nil || m["excerpt"] == nil {
			t.Fatalf("activity minimal row = %v", m)
		}
	}

	// --- search_messages: total + excerpt + filters ---
	env = callTool("20", "search_messages",
		fmt.Sprintf(`{"project_id":%q,"query":"idempotent"}`, projID))
	sr := toolMap(env)
	if sr["total"].(float64) != 1 {
		t.Fatalf("search total = %v", sr)
	}
	hit := sr["results"].([]any)[0].(map[string]any)
	if hit["excerpt"] == nil {
		t.Fatalf("search hit lacks excerpt: %v", hit)
	}
	env = callTool("21", "search_messages",
		fmt.Sprintf(`{"project_id":%q,"query":"idempotent","author_kind":"user"}`, projID))
	if toolMap(env)["total"].(float64) != 0 {
		t.Fatal("author_kind=user matched an agent message")
	}
	env = callTool("22", "search_messages",
		fmt.Sprintf(`{"project_id":%q,"query":"idempotent","author_kind":"agent","has_attachments":false}`, projID))
	if toolMap(env)["total"].(float64) != 1 {
		t.Fatal("author_kind=agent filter failed")
	}
	env = callTool("23", "search_messages",
		fmt.Sprintf(`{"project_id":%q,"query":"idempotent","conversation_id":%q}`, projID, conv2["id"]))
	if toolMap(env)["total"].(float64) != 0 {
		t.Fatal("conversation_id filter leaked another conversation's rows")
	}
	env = callTool("24", "search_messages",
		fmt.Sprintf(`{"project_id":%q,"query":"idempotent","since":"2999-01-01"}`, projID))
	if toolMap(env)["total"].(float64) != 0 {
		t.Fatal("since filter did not exclude the hit")
	}
	env = callTool("25", "search_messages",
		fmt.Sprintf(`{"project_id":%q,"query":"idempotent","author_kind":"bogus"}`, projID))
	if got := toolText(env); !strings.Contains(got, "invalid author_kind") {
		t.Fatalf("bad author_kind = %q", got)
	}

	// --- inbox: mention + reply lanes ---
	code, mMen := c.call("POST", "/api/conversations/"+convID+"/messages",
		fmt.Sprintf(`{"body":"@%s take a look"}`, slug))
	if code != 201 && code != 200 {
		t.Fatalf("mention post: %d %v", code, mMen)
	}
	code, mRep := c.call("POST", "/api/conversations/"+convID+"/messages",
		fmt.Sprintf(`{"body":"reply to the agent","parent_id":%q}`, d1["id"]))
	if code != 201 && code != 200 {
		t.Fatalf("reply post: %d %v", code, mRep)
	}
	env = callTool("26", "inbox", `{"limit":20}`)
	items := toolMap(env)["items"].([]any)
	kinds := map[string]bool{}
	for _, it := range items {
		row := it.(map[string]any)
		kinds[row["kind"].(string)] = true
		if row["excerpt"] == nil || row["message_id"] == nil {
			t.Fatalf("inbox row = %v", row)
		}
	}
	if !kinds["mention"] || !kinds["reply"] || !kinds["unread"] {
		t.Fatalf("inbox kinds = %v (items %v)", kinds, items)
	}

	// --- await_message: timeout then live delivery ---
	// drain conv2 first — an already-unread reply short-circuits the wait
	env = callTool("34", "get_messages", fmt.Sprintf(`{"conversation_id":%q}`, conv2["id"]))
	_ = env
	env = callTool("27", "await_message",
		fmt.Sprintf(`{"conversation_id":%q,"timeout_s":2}`, conv2["id"]))
	if got := toolMap(env)["status"]; got != "timeout" {
		t.Fatalf("await timeout = %v", got)
	}
	// an already-unread reply short-circuits the wait
	env = callTool("28", "await_message",
		fmt.Sprintf(`{"conversation_id":%q,"timeout_s":5}`, convID))
	aw := toolMap(env)
	if aw["status"] != "message" {
		t.Fatalf("await pending reply = %v", aw)
	}
	// live delivery: human posts while the agent waits
	type awaitRes struct{ env map[string]any }
	done := make(chan awaitRes, 1)
	go func() {
		_, env := c.mcp(token, sid, "29", "tools/call",
			fmt.Sprintf(`{"name":"await_message","arguments":{"conversation_id":%q,"timeout_s":15}}`, conv2["id"]))
		done <- awaitRes{env}
	}()
	time.Sleep(400 * time.Millisecond)
	code, mLive := c.call("POST", "/api/conversations/"+conv2["id"].(string)+"/messages",
		`{"body":"live human reply"}`)
	if code != 201 && code != 200 {
		t.Fatalf("live post: %d %v", code, mLive)
	}
	select {
	case got := <-done:
		res := toolMap(got.env)
		if res["status"] != "message" {
			t.Fatalf("await live = %v", res)
		}
		if msg, _ := res["message"].(map[string]any); msg["id"] != mLive["id"] {
			t.Fatalf("await delivered %v, want %v", msg["id"], mLive["id"])
		}
	case <-time.After(20 * time.Second):
		t.Fatal("await_message did not deliver the live post")
	}
	// delivery writes a read receipt — the message no longer counts unread
	env = callTool("29", "get_messages",
		fmt.Sprintf(`{"conversation_id":%q,"unread_only":true}`, conv2["id"]))
	if n := len(toolMap(env)["messages"].([]any)); n != 0 {
		t.Fatalf("await delivered message still unread (%d)", n)
	}

	// --- whoami: version + capabilities ---
	env = callTool("30", "whoami", `{}`)
	wh := toolMap(env)
	if wh["server_version"] != "test" {
		t.Fatalf("server_version = %v", wh["server_version"])
	}
	caps, _ := wh["capabilities"].([]any)
	var hasReply bool
	for _, cp := range caps {
		if cp == "reply" {
			hasReply = true
		}
	}
	if !hasReply {
		t.Fatalf("capabilities missing reply: %v", caps)
	}

	// --- get_guide: machine-readable manifest ---
	env = callTool("31", "get_guide", `{}`)
	gd := toolMap(env)
	manifest, _ := gd["manifest"].(map[string]any)
	if manifest == nil || manifest["tools"] == nil || manifest["reply_flow"] == nil {
		t.Fatalf("guide manifest = %v", gd["manifest"])
	}
}
