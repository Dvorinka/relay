package server

// In-app git provider settings (GitLab/Bitbucket), multi-provider repo linking,
// long mirrored issue title handling, and /api/me/activity author.id.
// Runs against real Postgres; skipped without RELAY_TEST_DATABASE_URL.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Dvorinka/relay/internal/config"
	"github.com/Dvorinka/relay/internal/db"
	"github.com/Dvorinka/relay/internal/github"
	"github.com/jackc/pgx/v5/pgtype"
	"go.uber.org/zap"
)

func TestGitProviderSettingsAndLinking(t *testing.T) {
	c, pool, wsID, projID := e2eSetup(t, "prov-owner")
	ctx := context.Background()

	// Non-admin check: create a separate workspace/user without first-workspace admin.
	nonAdmin, _, _, _ := e2eSetup(t, "prov-member")
	// Ensure prov-owner is admin of the first workspace (shared test DB may have earlier rows).
	var uid, firstWS string
	if err := pool.QueryRow(ctx,
		"select user_id::text from workspace_members where workspace_id=$1 limit 1",
		wsID).Scan(&uid); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx,
		"select id::text from workspaces order by created_at limit 1").Scan(&firstWS); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx,
		`insert into workspace_members (workspace_id, user_id, role)
		 values ($1, $2::uuid, 'owner') on conflict do nothing`, firstWS, uid); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `delete from git_provider_settings where provider in ('gitlab','bitbucket')`)
	})

	// Non-admin rejected on PUT/DELETE/TEST.
	if code, _ := nonAdmin.call("PUT", "/api/settings/providers/gitlab", `{"token":"nope"}`); code != 403 {
		t.Fatalf("non-admin PUT gitlab: got %d, want 403", code)
	}
	if code, _ := nonAdmin.call("DELETE", "/api/settings/providers/gitlab", ""); code != 403 {
		t.Fatalf("non-admin DELETE gitlab: got %d, want 403", code)
	}

	// Validation negatives.
	if code, _ := c.call("PUT", "/api/settings/providers/svn", `{"token":"x"}`); code != 400 {
		t.Fatalf("invalid provider: got %d, want 400", code)
	}
	if code, _ := c.call("PUT", "/api/settings/providers/gitlab", `{"base_url":"ftp://bad"}`); code != 400 {
		t.Fatalf("invalid base_url: got %d, want 400", code)
	}

	// Mock GitLab API for /test and /available repos.
	gl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("PRIVATE-TOKEN") != "gl-secret-token" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/api/v4/projects" {
			_, _ = fmt.Fprint(w, `[{"id":7,"name":"svc","path":"svc","full_path":"team/sub/svc","default_branch":"main","visibility":"private"}]`)
			return
		}
		http.NotFound(w, r)
	}))
	defer gl.Close()

	// Save encrypted token.
	code, saved := c.call("PUT", "/api/settings/providers/gitlab",
		fmt.Sprintf(`{"base_url":%q,"token":"gl-secret-token","enabled":true}`, gl.URL+"/api/v4"))
	if code != 200 {
		t.Fatalf("save gitlab: %d %v", code, saved)
	}
	raw, _ := json.Marshal(saved)
	if strings.Contains(string(raw), "gl-secret-token") {
		t.Fatalf("PUT response leaked raw token: %s", raw)
	}

	// GET never exposes raw token.
	code, list := c.call("GET", "/api/settings/providers", "")
	if code != 200 {
		t.Fatalf("list providers: %d %v", code, list)
	}
	raw, _ = json.Marshal(list)
	if strings.Contains(string(raw), "gl-secret-token") {
		t.Fatalf("GET response leaked raw token: %s", raw)
	}

	// Updating URL/enabled without sending token preserves stored token.
	code, updated := c.call("PUT", "/api/settings/providers/gitlab",
		fmt.Sprintf(`{"base_url":%q,"enabled":true}`, gl.URL+"/api/v4"))
	if code != 200 {
		t.Fatalf("update gitlab url: %d %v", code, updated)
	}
	if prov := updated["provider"].(map[string]any); prov["has_token"] != true || prov["configured"] != true {
		t.Fatalf("token was not preserved: %v", prov)
	}

	// Test connection hits the stub server using the stored encrypted token.
	code, tested := c.call("POST", "/api/settings/providers/gitlab/test", `{}`)
	if code != 200 || tested["ok"] != true || tested["repos"].(float64) != 1 {
		t.Fatalf("test gitlab: %d %v", code, tested)
	}

	// Link a GitLab repo (installation_id=0).
	// On a shared test DB where installation_id=0 may belong to an earlier workspace,
	// ensure we link against this test's workspace only when unclaimed or owned by wsID.
	_, _ = pool.Exec(ctx, `update github_installations set workspace_id=$1::uuid where installation_id=0`, wsID)
	code, linked := c.call("PUT", "/api/projects/"+projID+"/github/repo",
		`{"installation_id":0,"provider":"gitlab","owner":"team/sub","name":"svc","default_branch":"main"}`)
	if code != 201 {
		t.Fatalf("link gitlab repo: %d %v", code, linked)
	}
	if linked["provider"] != "gitlab" {
		t.Fatalf("linked provider = %v, want gitlab", linked["provider"])
	}
	if wantURL := gl.URL + "/team/sub/svc"; linked["url"] != wantURL {
		t.Fatalf("linked url = %v, want %s", linked["url"], wantURL)
	}

	// Long mirrored issue title (350 chars) succeeds and does not burn numbers on repeat upsert.
	ghSvc := github.NewService(config.Config{AuthSecret: "test-secret-test-secret-test-secret"}, zap.NewNop(), pool)
	var repoUUID, projUUID pgtype.UUID
	_ = repoUUID.Scan(linked["id"].(string))
	_ = projUUID.Scan(projID)
	repo := db.Repository{
		ID: repoUUID, ProjectID: projUUID, InstallationID: 0,
		Owner: "team/sub", Name: "svc", DefaultBranch: "main", Provider: "gitlab",
	}
	longTitle := strings.Repeat("Long title segment ", 19) // ~361 chars
	firstID, err := ghSvc.MirrorIssue(ctx, repo, github.GHIssue{
		Number: 77, Title: longTitle, State: "open", HTMLURL: gl.URL + "/team/sub/svc/-/issues/77",
	})
	if err != nil {
		t.Fatalf("first MirrorIssue long title: %v", err)
	}
	var beforeNext int32
	if err := pool.QueryRow(ctx, `select next_issue_number from project_counters where project_id=$1::uuid`, projID).Scan(&beforeNext); err != nil {
		t.Fatal(err)
	}
	secondID, err := ghSvc.MirrorIssue(ctx, repo, github.GHIssue{
		Number: 77, Title: longTitle, State: "open", HTMLURL: gl.URL + "/team/sub/svc/-/issues/77",
	})
	if err != nil {
		t.Fatalf("second MirrorIssue long title: %v", err)
	}
	if firstID != secondID {
		t.Fatalf("expected idempotent mirror id, got %v vs %v", firstID, secondID)
	}
	var afterNext int32
	if err := pool.QueryRow(ctx, `select next_issue_number from project_counters where project_id=$1::uuid`, projID).Scan(&afterNext); err != nil {
		t.Fatal(err)
	}
	if beforeNext != afterNext {
		t.Fatalf("repeat mirror burned issue number: %d -> %d", beforeNext, afterNext)
	}

	// /api/me/activity returns author.id on recent_messages.
	_, conv := c.call("GET", "/api/projects/"+projID+"/conversation", "")
	convID := conv["id"].(string)
	c.call("POST", "/api/conversations/"+convID+"/messages", `{"body":"hello activity"}`)
	code, act := c.call("GET", "/api/me/activity", "")
	if code != 200 {
		t.Fatalf("activity: %d %v", code, act)
	}
	msgs := act["recent_messages"].([]any)
	if len(msgs) == 0 {
		t.Fatal("expected at least one recent message in activity")
	}
	author := msgs[0].(map[string]any)["author"].(map[string]any)
	if author["id"] != uid {
		t.Fatalf("activity author.id = %v, want %s", author["id"], uid)
	}

	// Board holder assignment: PATCH issue with agent_id and assignee_id null/set.
	_, agent := c.call("POST", "/api/workspaces/"+wsID+"/agents", `{"name":"Board Bot"}`)
	agentID := agent["id"].(string)
	code, iss := c.call("POST", "/api/projects/"+projID+"/issues", `{"title":"Holder test"}`)
	if code != 201 {
		t.Fatalf("create issue: %d %v", code, iss)
	}
	issID := iss["id"].(string)
	code, patched := c.call("PATCH", "/api/issues/"+issID,
		fmt.Sprintf(`{"assignee_id":null,"agent_id":%q}`, agentID))
	if code != 200 {
		t.Fatalf("assign agent: %d %v", code, patched)
	}
	if a, _ := patched["assignee"].(map[string]any); a == nil || a["kind"] != "agent" || a["id"] != agentID {
		t.Fatalf("expected agent assignee, got %v", patched["assignee"])
	}

	// Delete removes the DB setting.
	if code, _ := c.call("DELETE", "/api/settings/providers/gitlab", ""); code != 204 {
		t.Fatalf("delete gitlab: got %d, want 204", code)
	}
}
