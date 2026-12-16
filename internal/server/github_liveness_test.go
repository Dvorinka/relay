package server

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	relaydb "github.com/Dvorinka/relay/db"
	"github.com/Dvorinka/relay/internal/config"
	"github.com/Dvorinka/relay/internal/db"
	"github.com/Dvorinka/relay/internal/github"
	"github.com/Dvorinka/relay/internal/secrets"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"go.uber.org/zap"
)

func seedGitHubMirrorRows(t *testing.T, pool *pgxpool.Pool, suffix int64) (string, int64, string) {
	t.Helper()
	ctx := context.Background()
	owner := fmt.Sprintf("live-owner-%d", suffix%1_000_000)
	instID := int64(930_000_000 + suffix%1_000_000)
	var wsID, projID string
	if err := pool.QueryRow(ctx,
		`insert into workspaces (name, slug) values ('Liveness WS', $1) returning id`,
		fmt.Sprintf("liveness-%d", suffix)).Scan(&wsID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx,
		`insert into projects (workspace_id, key, name) values ($1, 'LIV', 'Liveness') returning id`,
		wsID).Scan(&projID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx,
		`insert into project_counters (project_id) values ($1) on conflict (project_id) do nothing`, projID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx,
		`insert into github_installations (workspace_id, installation_id, account_login, account_type)
		 values ($1, $2, $3, 'User')`, wsID, instID, owner); err != nil {
		t.Fatal(err)
	}
	var repoID string
	if err := pool.QueryRow(ctx,
		`insert into repositories (project_id, installation_id, owner, name, default_branch)
		 values ($1, $2, $3, 'relay', 'main') returning id`, projID, instID, owner).Scan(&repoID); err != nil {
		t.Fatal(err)
	}
	return repoID, instID, owner
}

// A reconcile sweep can wait on GitHub's network for far longer than a live
// webhook may reasonably wait. The sweep must not hold the webhook dispatch
// mutex across that network time.
func TestGitHubReconcileDoesNotStarveWebhookDispatch(t *testing.T) {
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

	suffix := time.Now().UnixNano()
	authSecret := "test-secret-test-secret-test-secret"
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	pemKey := pem.EncodeToMemory(&pem.Block{
		Type:  "RSA PRIVATE KEY",
		Bytes: x509.MarshalPKCS1PrivateKey(priv),
	})
	keyEnc, err := secrets.Seal(pemKey, authSecret)
	if err != nil {
		t.Fatal(err)
	}
	whsec := "whsec-reconcile-liveness"
	whEnc, err := secrets.Seal([]byte(whsec), authSecret)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx,
		`insert into github_app (app_id, slug, name, client_id,
			client_secret_enc, private_key_enc, webhook_secret_enc)
		 values (1, 'live-app', 'Live', 'cid', $1, $2, $1)
		 on conflict (id) do update set
			client_secret_enc = excluded.client_secret_enc,
			private_key_enc = excluded.private_key_enc,
			webhook_secret_enc = excluded.webhook_secret_enc`,
		whEnc, keyEnc); err != nil {
		t.Fatal(err)
	}

	_, instID, owner := seedGitHubMirrorRows(t, pool, suffix)
	issueNumber := int(suffix % 100_000)

	issuesHit := make(chan struct{})
	pullsHit := make(chan struct{})
	releaseIssues := make(chan struct{})
	var hitOnce, pullsOnce, releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseIssues) }) }
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/access_tokens"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"token": "fake-installation-token", "expires_at": time.Now().Add(time.Hour),
			})
		case strings.HasSuffix(r.URL.Path, "/issues"):
			hitOnce.Do(func() { close(issuesHit) })
			<-releaseIssues
			if r.URL.Path == "/repos/"+owner+"/relay/issues" {
				_ = json.NewEncoder(w).Encode([]map[string]any{{
					"number": issueNumber, "title": "stale sweep", "state": "open",
					"html_url": "https://example.test/issue", "body": "stale body", "node_id": "node",
					"updated_at": "2026-01-01T00:00:00Z",
					"user":       map[string]any{"login": "octo", "avatar_url": ""},
				}})
				return
			}
			_, _ = w.Write([]byte(`[]`))
		case strings.HasSuffix(r.URL.Path, "/pulls"):
			if r.URL.Path == "/repos/"+owner+"/relay/pulls" {
				pullsOnce.Do(func() { close(pullsHit) })
			}
			_, _ = w.Write([]byte(`[]`))
		default:
			http.NotFound(w, r)
		}
	}))
	restoreAPI := github.SetAPIBaseForTest(api.URL)
	defer restoreAPI()
	defer api.Close()
	defer release()

	cfg := config.Config{
		DatabaseURL:     dsn,
		AuthSecret:      authSecret,
		InsecureDev:     true,
		SessionTTLHours: 1,
	}
	srv := httptest.NewServer(New(cfg, zap.NewNop(), pool, "test"))
	defer srv.Close()

	select {
	case <-issuesHit:
	case <-time.After(3 * time.Second):
		t.Fatal("boot reconcile never reached the fake GitHub API")
	}

	body := fmt.Sprintf(`{"action":"opened","installation":{"id":%d},`+
		`"repository":{"name":"relay","owner":{"login":%q,"type":"User"}},`+
		`"issue":{"number":%d,"title":"live webhook","body":"body","state":"open",`+
		`"node_id":"node","html_url":"https://example.test/issue","updated_at":"2026-01-02T00:00:00Z",`+
		`"user":{"login":"octo","avatar_url":""}}}`,
		instID, owner, issueNumber)
	mac := hmac.New(sha256.New, []byte(whsec))
	mac.Write([]byte(body))
	req, err := http.NewRequest("POST", srv.URL+"/api/github/webhook", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	req.Header.Set("X-GitHub-Event", "issues")
	req.Header.Set("X-GitHub-Delivery", fmt.Sprintf("liveness-%d", suffix))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, res.Body)
	_ = res.Body.Close()
	if res.StatusCode != 202 {
		t.Fatalf("webhook = %d", res.StatusCode)
	}

	var issueID string
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		err := pool.QueryRow(ctx,
			`select i.id from issues i join repositories r on r.id = i.github_repo_id
			 where r.installation_id=$1 and i.github_number=$2`, instID, issueNumber).Scan(&issueID)
		if err == nil {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if issueID == "" {
		t.Fatal("webhook mirror did not land while reconcile was blocked")
	}
	activityDeadline := time.Now().Add(time.Second)
	for {
		var activities int
		if err := pool.QueryRow(ctx,
			"select count(*) from issue_activity where issue_id=$1 and kind='github_mirrored'",
			issueID).Scan(&activities); err == nil && activities == 1 {
			break
		}
		if time.Now().After(activityDeadline) {
			t.Fatal("webhook mirror activity did not reference the mirrored issue")
		}
		time.Sleep(25 * time.Millisecond)
	}

	// The sweep was already inside its GitHub issues call. Release it with an
	// older snapshot of the same object; once it reaches this repo's pulls
	// endpoint, the stale issue write has definitely been attempted.
	release()
	select {
	case <-pullsHit:
	case <-time.After(5 * time.Second):
		t.Fatal("reconcile never reached the mirrored repo")
	}
	var title string
	var stamped time.Time
	if err := pool.QueryRow(ctx,
		"select title, github_updated_at from issues where id=$1", issueID).Scan(&title, &stamped); err != nil {
		t.Fatal(err)
	}
	wantStamp := time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC)
	if title != "live webhook" || !stamped.Equal(wantStamp) {
		t.Fatalf("stale sweep overwrote live webhook: title=%q stamped=%s", title, stamped)
	}
}

// The mirror's stale-write protection lives in SQL, not in the mutexes:
// a compare-and-set update must reject an older GitHub updated_at even if
// the caller read the row before a fresher writer committed.
func TestGitHubMirrorUpdateRejectsStaleSourceTimestamp(t *testing.T) {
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

	suffix := time.Now().UnixNano()
	repoID, _, _ := seedGitHubMirrorRows(t, pool, suffix)
	q := db.New(pool)
	var projectID pgtype.UUID
	if err := pool.QueryRow(ctx, "select project_id from repositories where id=$1", repoID).Scan(&projectID); err != nil {
		t.Fatal(err)
	}
	newer := time.Date(2026, 1, 2, 12, 0, 0, 0, time.UTC)
	older := newer.Add(-time.Hour)
	row, err := q.CreateGitHubIssue(ctx, db.CreateGitHubIssueParams{
		ProjectID: projectID, Number: 1, Title: "fresh", Description: "fresh",
		Status: "todo", RepoID: pgtype.UUID{Bytes: uuid.MustParse(repoID), Valid: true},
		GhNumber:    pgtype.Int4{Int32: 424242, Valid: true},
		Kind:        "issue",
		GhUpdatedAt: pgtype.Timestamptz{Time: newer, Valid: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = q.UpdateGitHubIssue(ctx, db.UpdateGitHubIssueParams{
		ID:          row.ID,
		Title:       pgtype.Text{String: "stale", Valid: true},
		GhUpdatedAt: pgtype.Timestamptz{Time: older, Valid: true},
	})
	if !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("stale mirror update error = %v, want pgx.ErrNoRows", err)
	}
	var title string
	var stamped time.Time
	if err := pool.QueryRow(ctx,
		"select title, github_updated_at from issues where id=$1", row.ID).Scan(&title, &stamped); err != nil {
		t.Fatal(err)
	}
	if title != "fresh" || !stamped.Equal(newer) {
		t.Fatalf("stale update changed row: title=%q stamped=%s", title, stamped)
	}

	newest := newer.Add(time.Hour)
	if _, err := q.UpdateGitHubIssue(ctx, db.UpdateGitHubIssueParams{
		ID:          row.ID,
		Title:       pgtype.Text{String: "newest", Valid: true},
		GhUpdatedAt: pgtype.Timestamptz{Time: newest, Valid: true},
	}); err != nil {
		t.Fatalf("fresh mirror update rejected: %v", err)
	}

	var visibleUpdated time.Time
	if err := pool.QueryRow(ctx,
		"select updated_at from issues where id=$1", row.ID).Scan(&visibleUpdated); err != nil {
		t.Fatal(err)
	}
	sourceOnly := newest.Add(time.Hour)
	if err := q.TouchGitHubIssueSource(ctx, db.TouchGitHubIssueSourceParams{
		ID: row.ID, GhUpdatedAt: pgtype.Timestamptz{Time: sourceOnly, Valid: true},
	}); err != nil {
		t.Fatal(err)
	}
	var visibleAfter, sourceAfter time.Time
	if err := pool.QueryRow(ctx,
		"select updated_at, github_updated_at from issues where id=$1", row.ID).Scan(&visibleAfter, &sourceAfter); err != nil {
		t.Fatal(err)
	}
	if !visibleAfter.Equal(visibleUpdated) || !sourceAfter.Equal(sourceOnly) {
		t.Fatalf("source-only touch moved wrong timestamps: visible %s -> %s, source %s",
			visibleUpdated, visibleAfter, sourceAfter)
	}
}
