// Package github implements the GitHub App integration: manifest-based app
// registration, installation tracking, repo linking, HMAC-verified webhooks
// with delivery-id idempotency, and the project development panel.
package github

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.uber.org/zap"

	"github.com/Dvorinka/relay/internal/auth"
	"github.com/Dvorinka/relay/internal/config"
	"github.com/Dvorinka/relay/internal/db"
	"github.com/Dvorinka/relay/internal/events"
	"github.com/Dvorinka/relay/internal/httpx"
	"github.com/Dvorinka/relay/internal/storage"
)

type Service struct {
	cfg  config.Config
	log  *zap.Logger
	q    *db.Queries
	pool *pgxpool.Pool

	mu     sync.Mutex
	client *Client        // built lazily from the stored app row
	cache  sync.Map       // dev-panel cache: key -> {data, expiry}
	Bus    *events.Hub    // optional — CI webhook events republish to subscribers
	Store  *storage.Store // optional — presigned URLs for auto-filed attachments

	// dispatchMu serializes webhook processing: GitHub delivers resource events
	// in order, and concurrent handlers would race read-modify-write.
	dispatchMu sync.Mutex
	// reconcileMu only prevents overlapping sweeps. It must not serialize
	// against dispatchMu: reconcile waits on GitHub's network, while live
	// webhooks are fresher and must not queue behind that network time.
	reconcileMu sync.Mutex

	// pendingInstalls records which workspace last asked for the install
	// URL — the only hint available when an installation.created webhook
	// arrives with no Relay-side context. Workspace admins viewing the
	// GitHub settings section prime it; the freshest entry within the TTL
	// wins.
	installMu       sync.Mutex
	pendingInstalls []pendingInstall
}

// pendingInstall is a "workspace X is about to install the app" marker.
type pendingInstall struct {
	ws pgtype.UUID
	at time.Time
}

const (
	pendingInstallTTL = 15 * time.Minute
	pendingInstallCap = 16
)

type cacheEntry struct {
	data   any
	expiry time.Time
}

func NewService(cfg config.Config, log *zap.Logger, pool *pgxpool.Pool) *Service {
	return &Service{cfg: cfg, log: log, q: db.New(pool), pool: pool}
}

func (s *Service) RegisterRoutes(g *gin.RouterGroup, pub *gin.RouterGroup) {
	g.GET("/github/app", s.handleGetApp)
	g.POST("/github/app/manifest", s.adminOnly, s.handleManifest)
	g.DELETE("/github/app", s.adminOnly, s.handleDeleteApp)
	g.GET("/settings/providers", s.handleListProviders)
	g.PUT("/settings/providers/:provider", s.adminOnly, s.handlePutProvider)
	g.DELETE("/settings/providers/:provider", s.adminOnly, s.handleDeleteProvider)
	g.POST("/settings/providers/:provider/test", s.adminOnly, s.handleTestProvider)
	g.GET("/workspaces/:id/github/installations", s.memberOnly, s.handleInstallations)
	g.POST("/workspaces/:id/github/installations/:installId/claim", s.wsAdminOnly, s.handleClaimInstallation)
	g.GET("/workspaces/:id/github/repos", s.memberOnly, s.handleAvailableRepos)
	g.GET("/projects/:id/github/repos", s.projectMemberOnly, s.handleProjectRepos)
	g.PUT("/projects/:id/github/repo", s.projectAdminOnly, s.handleLinkRepo)
	g.DELETE("/projects/:id/github/repo/:repoId", s.projectAdminOnly, s.handleUnlinkRepo)
	g.GET("/projects/:id/development", s.projectMemberOnly, s.handleDevelopment)
	g.GET("/projects/:id/github/files", s.projectMemberOnly, s.handleRepoTree)
	g.GET("/projects/:id/github/files/read", s.projectMemberOnly, s.handleRepoFile)
	g.GET("/projects/:id/github/pull", s.projectMemberOnly, s.handlePullDetail)
	g.GET("/projects/:id/github/issue", s.projectMemberOnly, s.handleIssueDetail)
	g.POST("/projects/:id/github/issues/state", s.projectMemberOnly, s.handleIssueState)
	g.POST("/projects/:id/github/issues/update", s.projectMemberOnly, s.handleIssueUpdate)
	g.GET("/projects/:id/github/labels", s.projectMemberOnly, s.handleRepoLabels)
	g.POST("/projects/:id/github/labels", s.projectMemberOnly, s.handleCreateLabel)
	g.GET("/projects/:id/github/assignees", s.projectMemberOnly, s.handleRepoAssignees)
	g.POST("/projects/:id/github/pulls", s.projectMemberOnly, s.handleCreatePull)
	g.POST("/projects/:id/github/issues", s.projectMemberOnly, s.handleCreateGitHubIssue)
	g.POST("/messages/:id/github", s.handleFileMessage)
	g.POST("/projects/:id/github/issues/comments", s.projectMemberOnly, s.handleIssueComment)
	g.POST("/projects/:id/github/pull/merge", s.projectMemberOnly, s.handlePullMerge)
	g.POST("/projects/:id/github/pull/state", s.projectMemberOnly, s.handlePullState)
	g.POST("/projects/:id/github/pull/review", s.projectMemberOnly, s.handlePullReview)
	g.GET("/projects/:id/github/actions", s.projectMemberOnly, s.handleActions)
	g.POST("/projects/:id/github/actions/rerun", s.projectMemberOnly, s.handleActionRerun)
	g.GET("/workspaces/:id/github/pulls", s.memberOnly, s.handleWorkspacePulls)
	g.GET("/workspaces/:id/github/issues", s.memberOnly, s.handleWorkspaceIssues)
	g.GET("/projects/:id/github/commits", s.projectMemberOnly, s.handleCommits)
	g.GET("/projects/:id/github/commit", s.projectMemberOnly, s.handleCommitDetail)
	g.GET("/projects/:id/github/branches", s.projectMemberOnly, s.handleBranches)
	g.POST("/projects/:id/github/import", s.projectAdminOnly, s.handleImport)
	// browser redirect targets / webhook entry
	pub.GET("/github/callback", s.handleCallback)
	pub.GET("/github/manifest-page", s.handleManifestPage)
	pub.POST("/github/webhook", s.handleWebhook)
}

// --- app registration (manifest flow) ---

func (s *Service) handleGetApp(c *gin.Context) {
	app, err := s.q.GetGitHubApp(c.Request.Context())
	if errors.Is(err, pgx.ErrNoRows) {
		c.JSON(http.StatusOK, gin.H{"registered": false})
		return
	}
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"registered": true, "app_id": app.AppID, "slug": app.Slug,
		"name": app.Name, "install_url": "https://github.com/apps/" + app.Slug + "/installations/new",
	})
}

// handleManifest returns the manifest JSON and the URL to POST it to. The
// browser auto-submits a form to github.com/settings/apps/new; GitHub then
// redirects to our callback with a one-shot code.
func (s *Service) handleManifest(c *gin.Context) {
	ws := c.Query("workspace")
	name := c.DefaultQuery("name", "relay")
	homepage := s.cfg.LandingURL
	if homepage == "" {
		homepage = s.cfg.PublicURL
	}
	manifest := gin.H{
		"name": "Relay (" + name + ")",
		"url":  homepage,
		"hook_attributes": gin.H{
			"url":    s.cfg.PublicURL + "/api/github/webhook",
			"active": true,
		},
		"redirect_url": s.cfg.PublicURL + "/api/github/callback?ws=" + url.QueryEscape(ws),
		"setup_url":    s.cfg.PublicURL + "/app/settings",
		"public":       false,
		"default_permissions": gin.H{
			"issues":        "write",
			"pull_requests": "write",
			"actions":       "write", // workflow run list + rerun
			"checks":        "read",  // CI check runs on commits/PRs
			"deployments":   "read",  // deployment_status events
			"contents":      "read",
			"metadata":      "read",
		},
		// "installation" is not a valid default_events entry - GitHub delivers
		// it to the app webhook automatically.
		"default_events": []string{"issues", "pull_request", "push", "check_run", "workflow_run", "deployment_status", "release"},
	}
	// page_url is a public auto-submitting page that POSTs the manifest to
	// github.com — desktop shells open it in the system browser, where the
	// user's GitHub session actually lives. The manifest contains no
	// secrets (those arrive later via the conversion), so embedding it in a
	// URL is safe.
	raw, _ := json.Marshal(manifest)
	c.JSON(http.StatusOK, gin.H{
		"manifest": manifest,
		"post_url": "https://github.com/settings/apps/new",
		"page_url": s.cfg.PublicURL + "/api/github/manifest-page?m=" +
			base64.RawURLEncoding.EncodeToString(raw),
	})
}

// handleManifestPage serves the auto-submitting manifest POST as a public
// page. The desktop app hands this URL to the OS browser; the SPA could also
// use it, but it submits the form itself since it already runs in a browser.
func (s *Service) handleManifestPage(c *gin.Context) {
	raw, err := base64.RawURLEncoding.DecodeString(c.Query("m"))
	if err != nil || len(raw) == 0 || len(raw) > 64<<10 {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "bad manifest payload")
		return
	}
	var probe map[string]any
	if err := json.Unmarshal(raw, &probe); err != nil {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "bad manifest payload")
		return
	}
	// The global CSP forbids inline scripts; this page's only job is its
	// auto-submit. Everything else stays locked down.
	c.Header("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'")
	c.Data(http.StatusOK, "text/html; charset=utf-8", []byte(`<!doctype html><meta charset="utf-8">
<title>Relay — register GitHub App</title>
<body style="font:14px system-ui;color:#9c9fa7;background:#0a0a0b;display:grid;place-items:center;min-height:100vh;margin:0">
<p>Opening GitHub…</p>
<form id="f" method="post" action="https://github.com/settings/apps/new">
<input type="hidden" name="manifest" value="`+html.EscapeString(string(raw))+`">
</form><script>document.getElementById('f').submit()</script>`))
}

type manifestConversion struct {
	ID            int64  `json:"id"`
	Slug          string `json:"slug"`
	Name          string `json:"name"`
	ClientID      string `json:"client_id"`
	ClientSecret  string `json:"client_secret"`
	WebhookSecret string `json:"webhook_secret"`
	PEM           string `json:"pem"`
}

func (s *Service) handleCallback(c *gin.Context) {
	code := c.Query("code")
	if code == "" {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "missing code")
		return
	}
	req, _ := http.NewRequestWithContext(c.Request.Context(), "POST",
		apiBaseURL()+"/app-manifests/"+code+"/conversions", nil)
	req.Header.Set("Accept", "application/vnd.github+json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", "manifest conversion failed")
		return
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != 201 {
		raw, _ := io.ReadAll(io.LimitReader(res.Body, 2048))
		s.log.Error("manifest conversion", zap.Int("status", res.StatusCode), zap.String("body", string(raw)))
		httpx.Error(c, http.StatusBadGateway, "github_error", "manifest conversion rejected")
		return
	}
	var mc manifestConversion
	if err := json.NewDecoder(res.Body).Decode(&mc); err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", "bad manifest response")
		return
	}
	cs, _ := seal([]byte(mc.ClientSecret), s.cfg.AuthSecret)
	pk, _ := seal([]byte(mc.PEM), s.cfg.AuthSecret)
	wh, _ := seal([]byte(mc.WebhookSecret), s.cfg.AuthSecret)
	if err := s.q.UpsertGitHubApp(c.Request.Context(), db.UpsertGitHubAppParams{
		AppID: mc.ID, Slug: mc.Slug, Name: mc.Name, ClientID: mc.ClientID,
		ClientSecretEnc: cs, PrivateKeyEnc: pk, WebhookSecretEnc: wh,
	}); err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	s.resetClient()
	// back to the app UI; ws param carries the workspace for context
	c.Redirect(http.StatusFound, "/app/settings?github=registered")
}

func (s *Service) handleDeleteApp(c *gin.Context) {
	if err := s.q.DeleteGitHubApp(c.Request.Context()); err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	s.resetClient()
	c.Status(http.StatusNoContent)
}

// --- github REST client ---

// Client returns the GitHub REST client (lazily built from the stored app).
func (s *Service) Client(ctx context.Context) (*Client, error) {
	return s.githubClient(ctx)
}

func (s *Service) githubClient(ctx context.Context) (*Client, error) {
	s.mu.Lock()
	if s.client != nil {
		c := s.client
		s.mu.Unlock()
		return c, nil
	}
	s.mu.Unlock()
	// GITHUB_TOKEN dev override: when set, REST calls bypass the app/installation
	// flow entirely. Webhooks still need a registered app.
	if s.cfg.GitHubToken != "" {
		c := NewPATClient(s.cfg.GitHubToken)
		s.mu.Lock()
		s.client = c
		s.mu.Unlock()
		return c, nil
	}
	app, err := s.q.GetGitHubApp(ctx)
	if err == nil {
		key, err := open(app.PrivateKeyEnc, s.cfg.AuthSecret)
		if err != nil {
			return nil, err
		}
		c := NewClient(app.AppID, key)
		s.mu.Lock()
		s.client = c
		s.mu.Unlock()
		return c, nil
	}
	// Local-gh fallback: self-hosted/dev installs without an app use the
	// operator's `gh auth token` as a PAT — same REST surface, zero setup.
	if tok, err := ghCLIToken(ctx); err == nil && tok != "" {
		c := NewPATClient(tok)
		s.mu.Lock()
		s.client = c
		s.mu.Unlock()
		s.log.Info("github auth via local gh CLI")
		return c, nil
	}
	return nil, errors.New("github app not registered")
}

func (s *Service) resetClient() {
	s.mu.Lock()
	s.client = nil
	s.mu.Unlock()
}

// ClientFor returns the source-control client responsible for a linked
// repository, selected by the repo's provider column. GitHub is the reference
// implementation; GitLab and Bitbucket use encrypted DB settings or env tokens.
func (s *Service) ClientFor(ctx context.Context, repo db.Repository) (Provider, error) {
	switch repo.Provider {
	case providerGitHub, "":
		// Empty provider means a pre-0061 link - treat as GitHub.
		return s.Client(ctx)
	case providerGitLab, providerBitbucket:
		cfg := s.resolveProviderConfig(ctx, repo.Provider)
		if !cfg.enabled || cfg.token == "" {
			return nil, fmt.Errorf("%s not configured", repo.Provider)
		}
		return s.newPATProvider(repo.Provider, cfg.baseURL, cfg.token)
	default:
		return nil, fmt.Errorf("provider %q not implemented", repo.Provider)
	}
}

// ghCLIToken shells out to the GitHub CLI for a token. Returns "" when gh is
// absent or unauthenticated — callers treat that as "no provider".
func ghCLIToken(ctx context.Context) (string, error) {
	cmd := exec.CommandContext(ctx, "gh", "auth", "token")
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// --- installations & repos ---

func (s *Service) handleInstallations(c *gin.Context) {
	wsID, _ := httpx.PathUUID(c, "id")
	// Serving install_url means this workspace is about to install — the
	// marker is the only workspace signal available when the
	// installation.created webhook lands moments later.
	s.rememberPendingInstall(wsID)
	rows, err := s.q.ListInstallationsForWorkspace(c.Request.Context(), wsID)
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	app, _ := s.q.GetGitHubApp(c.Request.Context())
	out := gin.H{"installations": rows}
	if app.AppID != 0 {
		out["install_url"] = "https://github.com/apps/" + app.Slug + "/installations/new"
	}
	// Admins also see installs that arrived with no workspace hint so they
	// can claim theirs. The account login is what identifies whose install
	// it is; members don't need it, so it's admin-only.
	if role, _ := s.userWorkspaceRole(c, wsID); role == "owner" || role == "admin" {
		unclaimed := []gin.H{}
		if urows, err := s.pool.Query(c.Request.Context(),
			`select installation_id, account_login, account_type
			 from github_installations where workspace_id is null`); err == nil {
			defer urows.Close()
			for urows.Next() {
				var iid int64
				var login, typ string
				if err := urows.Scan(&iid, &login, &typ); err == nil {
					unclaimed = append(unclaimed, gin.H{
						"installation_id": iid, "account_login": login, "account_type": typ,
					})
				}
			}
		}
		out["unclaimed"] = unclaimed
	}
	c.JSON(http.StatusOK, out)
}

// rememberPendingInstall primes the install-binding hint for wsID.
func (s *Service) rememberPendingInstall(wsID pgtype.UUID) {
	s.installMu.Lock()
	defer s.installMu.Unlock()
	now := time.Now()
	kept := s.pendingInstalls[:0]
	for _, p := range s.pendingInstalls {
		if now.Sub(p.at) < pendingInstallTTL && p.ws != wsID {
			kept = append(kept, p)
		}
	}
	s.pendingInstalls = append(kept, pendingInstall{ws: wsID, at: now})
	if len(s.pendingInstalls) > pendingInstallCap {
		s.pendingInstalls = s.pendingInstalls[len(s.pendingInstalls)-pendingInstallCap:]
	}
}

// takePendingInstall returns and consumes the freshest live marker.
func (s *Service) takePendingInstall() (pgtype.UUID, bool) {
	s.installMu.Lock()
	defer s.installMu.Unlock()
	now := time.Now()
	freshest := -1
	for i, p := range s.pendingInstalls {
		if now.Sub(p.at) < pendingInstallTTL &&
			(freshest < 0 || p.at.After(s.pendingInstalls[freshest].at)) {
			freshest = i
		}
	}
	if freshest < 0 {
		return pgtype.UUID{}, false
	}
	ws := s.pendingInstalls[freshest].ws
	kept := s.pendingInstalls[:0]
	for i, p := range s.pendingInstalls {
		if i != freshest && now.Sub(p.at) < pendingInstallTTL {
			kept = append(kept, p)
		}
	}
	s.pendingInstalls = kept
	return ws, true
}

// soleWorkspace returns the workspace id only when exactly one exists —
// the self-host case, where binding an install is unambiguous.
func (s *Service) soleWorkspace(ctx context.Context) (pgtype.UUID, bool) {
	var id pgtype.UUID
	err := s.pool.QueryRow(ctx,
		`select id from workspaces
		 where (select count(*) from workspaces) = 1
		 limit 1`).Scan(&id)
	if err != nil {
		return pgtype.UUID{}, false
	}
	return id, true
}

// handleClaimInstallation attaches an unclaimed (NULL workspace)
// installation to the caller's workspace. Only unclaimed rows are
// claimable — once bound, an install can never be pulled into another
// workspace from here.
func (s *Service) handleClaimInstallation(c *gin.Context) {
	wsID, _ := httpx.PathUUID(c, "id")
	installID, err := strconv.ParseInt(c.Param("installId"), 10, 64)
	if err != nil || installID <= 0 {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "invalid installation id")
		return
	}
	tag, err := s.pool.Exec(c.Request.Context(),
		`update github_installations set workspace_id=$1
		 where installation_id=$2 and workspace_id is null`, wsID, installID)
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	if tag.RowsAffected() == 0 {
		httpx.Error(c, http.StatusNotFound, "not_found", "no unclaimed installation with that id")
		return
	}
	c.Status(http.StatusNoContent)
}

func (s *Service) handleAvailableRepos(c *gin.Context) {
	wsID, _ := httpx.PathUUID(c, "id")
	filter := strings.ToLower(strings.TrimSpace(c.DefaultQuery("provider", "all")))
	if filter != "all" && filter != providerGitHub && !validGitProvider(filter) {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "provider must be all, github, gitlab or bitbucket")
		return
	}
	ctx := c.Request.Context()
	type repoOut struct {
		InstallationID int64     `json:"installation_id"`
		Provider       string    `json:"provider"`
		FullName       string    `json:"full_name"`
		Owner          string    `json:"owner"`
		Name           string    `json:"name"`
		DefaultBranch  string    `json:"default_branch"`
		Private        bool      `json:"private"`
		Description    string    `json:"description,omitempty"`
		OwnerAvatar    string    `json:"owner_avatar,omitempty"`
		PushedAt       time.Time `json:"pushed_at,omitempty"`
	}
	toOut := func(provider string, installID int64, r Repo) repoOut {
		owner, name := r.FullName, r.Name
		if i := strings.LastIndex(r.FullName, "/"); i >= 0 && i+1 < len(r.FullName) {
			owner = r.FullName[:i]
			name = r.FullName[i+1:]
		}
		return repoOut{
			InstallationID: installID, Provider: provider,
			FullName: r.FullName, Owner: owner, Name: name,
			DefaultBranch: r.DefaultBranch, Private: r.Private,
			Description: r.Description, OwnerAvatar: r.Owner.AvatarURL,
			PushedAt: r.PushedAt,
		}
	}
	var repos []repoOut
	configured := 0

	if filter == "all" || filter == providerGitHub {
		if cli, err := s.githubClient(ctx); err == nil {
			configured++
			if cli.IsPAT() {
				if list, lerr := cli.ListViewerRepos(ctx); lerr != nil {
					if filter == providerGitHub {
						httpx.Error(c, http.StatusBadGateway, "github_error", "could not list repositories")
						return
					}
					s.log.Warn("list viewer repos", zap.String("provider", providerGitHub), zap.Error(lerr))
				} else {
					for _, r := range list {
						repos = append(repos, toOut(providerGitHub, 0, r))
					}
				}
			} else if installs, ierr := s.q.ListInstallationsForWorkspace(ctx, wsID); ierr == nil {
				for _, in := range installs {
					list, lerr := cli.ListInstallationRepos(ctx, in.InstallationID)
					if lerr != nil {
						s.log.Warn("list installation repos", zap.Int64("install", in.InstallationID), zap.Error(lerr))
						continue
					}
					for _, r := range list {
						repos = append(repos, toOut(providerGitHub, in.InstallationID, r))
					}
				}
			} else {
				httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
				return
			}
		}
	}

	for _, prov := range []string{providerGitLab, providerBitbucket} {
		if filter != "all" && filter != prov {
			continue
		}
		cfg := s.resolveProviderConfig(ctx, prov)
		if !cfg.enabled || cfg.token == "" {
			continue
		}
		cli, err := s.newPATProvider(prov, cfg.baseURL, cfg.token)
		if err != nil {
			continue
		}
		configured++
		list, err := cli.ListViewerRepos(ctx)
		if err != nil {
			if filter == prov {
				httpx.Error(c, http.StatusBadGateway, "provider_error", "could not list "+prov+" repositories")
				return
			}
			s.log.Warn("list viewer repos", zap.String("provider", prov), zap.Error(err))
			continue
		}
		for _, r := range list {
			repos = append(repos, toOut(prov, 0, r))
		}
	}

	if configured == 0 {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "no git provider is connected")
		return
	}
	// installation/repos and merged multi-provider results sort newest push first
	sort.Slice(repos, func(i, j int) bool { return repos[i].PushedAt.After(repos[j].PushedAt) })
	c.JSON(http.StatusOK, gin.H{"repos": repos})
}

func (s *Service) handleProjectRepos(c *gin.Context) {
	p := project(c)
	rows, err := s.q.ListProjectRepos(c.Request.Context(), p.ID)
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	out := make([]gin.H, 0, len(rows))
	for _, r := range rows {
		out = append(out, s.repoJSON(c.Request.Context(), r))
	}
	c.JSON(http.StatusOK, gin.H{"repos": out})
}

func (s *Service) handleLinkRepo(c *gin.Context) {
	p := project(c)
	var req struct {
		InstallationID int64  `json:"installation_id"`
		Owner          string `json:"owner" binding:"required"`
		Name           string `json:"name" binding:"required"`
		DefaultBranch  string `json:"default_branch"`
		Provider       string `json:"provider"`
	}
	if !httpx.BindJSON(c, &req) {
		return
	}
	if req.DefaultBranch == "" {
		req.DefaultBranch = "main"
	}
	provider := strings.ToLower(strings.TrimSpace(req.Provider))
	if provider == "" {
		provider = providerGitHub // pre-0061 links and new links default to GitHub
	}
	if provider != providerGitHub && !validGitProvider(provider) {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "provider must be github, gitlab or bitbucket")
		return
	}
	if req.InstallationID == 0 {
		// Personal-token modes (GITHUB_TOKEN, local `gh`, GitLab, Bitbucket) have
		// no installation - a synthetic id-0 row groups their repo links.
		// ponytail: installation_id=0 is globally unique; multi-tenant PAT links share the first workspace owner.
		if provider == providerGitHub {
			cli, cerr := s.githubClient(c.Request.Context())
			if cerr != nil || !cli.IsPAT() {
				httpx.Error(c, http.StatusBadRequest, "bad_request", "unknown installation")
				return
			}
		} else {
			cfg := s.resolveProviderConfig(c.Request.Context(), provider)
			if !cfg.enabled || cfg.token == "" {
				httpx.Error(c, http.StatusBadRequest, "not_registered", provider+" is not configured")
				return
			}
		}
		if err := s.ensureZeroInstallation(c.Request.Context(), p.WorkspaceID); err != nil {
			s.log.Error("upsert token installation", zap.Error(err))
			httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
			return
		}
	}
	inst, err := s.q.GetInstallationByInstallID(c.Request.Context(), req.InstallationID)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "unknown installation")
		return
	}
	if inst.WorkspaceID != p.WorkspaceID {
		httpx.Error(c, http.StatusForbidden, "forbidden", "installation belongs to another workspace")
		return
	}
	uid := auth.CurrentUser(c).ID
	row, err := s.q.UpsertRepoLink(c.Request.Context(), db.UpsertRepoLinkParams{
		ProjectID: p.ID, InstallationID: req.InstallationID,
		Owner: req.Owner, Name: req.Name, DefaultBranch: req.DefaultBranch,
		Provider: provider, LinkedBy: uid,
	})
	if err != nil {
		s.log.Error("link repo", zap.Error(err))
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	c.JSON(http.StatusCreated, s.repoJSON(c.Request.Context(), row))
}

func (s *Service) handleUnlinkRepo(c *gin.Context) {
	p := project(c)
	rid, ok := httpx.PathUUID(c, "repoId")
	if !ok {
		return
	}
	r, err := s.q.GetRepoByID(c.Request.Context(), rid)
	if err != nil || r.ProjectID != p.ID {
		httpx.Error(c, http.StatusNotFound, "not_found", "repo not linked to this project")
		return
	}
	if err := s.q.DeleteRepoLink(c.Request.Context(), rid); err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	c.Status(http.StatusNoContent)
}

// --- development panel (60s in-memory cache) ---

func (s *Service) handleDevelopment(c *gin.Context) {
	p := project(c)
	key := "dev:" + p.ID.String()
	if v, ok := s.cache.Load(key); ok {
		if e := v.(cacheEntry); time.Now().Before(e.expiry) {
			c.JSON(http.StatusOK, e.data)
			return
		}
	}
	repos, err := s.q.ListProjectRepos(c.Request.Context(), p.ID)
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	type repoPanel struct {
		Repo    gin.H   `json:"repo"`
		Issues  []gin.H `json:"issues"`
		PRs     []gin.H `json:"prs"`
		Commits []gin.H `json:"commits"`
		Error   string  `json:"error,omitempty"`
	}
	panels := make([]repoPanel, 0, len(repos))
	for _, r := range repos {
		panel := repoPanel{Repo: s.repoJSON(c.Request.Context(), r), Issues: []gin.H{}, PRs: []gin.H{}, Commits: []gin.H{}}
		cli, cliErr := s.ClientFor(c.Request.Context(), r)
		if cliErr != nil {
			panel.Error = cliErr.Error()
			panels = append(panels, panel)
			continue
		}
		ctx, cancel := context.WithTimeout(c.Request.Context(), 10*time.Second)
		if issues, err := cli.ListIssues(ctx, r.InstallationID, r.Owner, r.Name); err != nil {
			panel.Error = "issues: " + err.Error()
		} else {
			for _, i := range issues {
				panel.Issues = append(panel.Issues, gin.H{
					"number": i.Number, "title": i.Title, "state": i.State,
					"url": i.HTMLURL, "author": i.User.Login,
					"avatar_url": i.User.AvatarURL, "author_type": i.User.Type,
					"comments":   i.Comments,
					"updated_at": i.UpdatedAt,
				})
			}
		}
		if prs, err := cli.ListPRs(ctx, r.InstallationID, r.Owner, r.Name); err == nil {
			for _, pr := range prs {
				panel.PRs = append(panel.PRs, gin.H{
					"number": pr.Number, "title": pr.Title, "state": pr.State,
					"draft": pr.Draft, "url": pr.HTMLURL, "author": pr.User.Login,
					"avatar_url": pr.User.AvatarURL, "author_type": pr.User.Type,
					"head": pr.Head.Ref, "base": pr.Base.Ref,
					"updated_at": pr.UpdatedAt,
				})
			}
		}
		if commits, err := cli.ListCommits(ctx, r.InstallationID, r.Owner, r.Name, r.DefaultBranch); err == nil {
			for _, cm := range commits {
				msg, _, _ := strings.Cut(cm.Commit.Message, "\n")
				panel.Commits = append(panel.Commits, gin.H{
					"sha": cm.SHA[:7], "message": msg, "url": cm.HTMLURL,
					"author": cm.Commit.Author.Name, "date": cm.Commit.Author.Date,
				})
			}
		}
		cancel()
		panels = append(panels, panel)
	}
	payload := gin.H{"repos": panels, "fetched_at": time.Now()}
	s.cache.Store(key, cacheEntry{data: payload, expiry: time.Now().Add(60 * time.Second)})
	c.JSON(http.StatusOK, payload)
}

// linkedRepo resolves the ?repo=owner/name query against the project's linked
// repositories — PR details, commits and branches all take it.
func (s *Service) linkedRepo(c *gin.Context, p db.GetProjectByIDRow) (db.Repository, bool) {
	full := c.Query("repo")
	rows, err := s.q.ListProjectRepos(c.Request.Context(), p.ID)
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return db.Repository{}, false
	}
	if full == "" && len(rows) == 1 {
		return rows[0], true // one linked repo — repo= is optional
	}
	for _, r := range rows {
		if r.Owner+"/"+r.Name == full || r.ID.String() == full {
			return r, true
		}
	}
	httpx.Error(c, http.StatusNotFound, "not_found", "repository not linked to this project")
	return db.Repository{}, false
}

// handlePullDetail bundles everything the in-app PR view needs: the pull
// itself, its changed files, commits and CI check runs.
func (s *Service) handlePullDetail(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	number, err := strconv.Atoi(c.Query("number"))
	if err != nil || number <= 0 {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "number is required")
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()

	pr, err := cli.GetPR(ctx, repo.InstallationID, repo.Owner, repo.Name, number)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", "could not load the pull request")
		return
	}
	// files/commits/checks are supplementary — a failure degrades to an empty
	// list rather than failing the whole detail view.
	files, _ := cli.ListPRFiles(ctx, repo.InstallationID, repo.Owner, repo.Name, number)
	commits, _ := cli.ListPRCommits(ctx, repo.InstallationID, repo.Owner, repo.Name, number)
	var checks []CheckRun
	if pr.Head.SHA != "" {
		checks, _ = cli.ListCheckRuns(ctx, repo.InstallationID, repo.Owner, repo.Name, pr.Head.SHA)
	}
	reviews, _ := cli.ListPRReviews(ctx, repo.InstallationID, repo.Owner, repo.Name, number)
	mergeable := ""
	if pr.Mergeable != nil {
		if *pr.Mergeable {
			mergeable = "clean"
		} else {
			mergeable = "conflicting"
		}
	}
	labels := make([]gin.H, 0, len(pr.Labels))
	for _, l := range pr.Labels {
		labels = append(labels, gin.H{"name": l.Name, "color": l.Color})
	}
	assignees := make([]gin.H, 0, len(pr.Assignees))
	for _, a := range pr.Assignees {
		assignees = append(assignees, gin.H{
			"login": a.Login, "avatar_url": a.AvatarURL,
		})
	}
	reviewers := make([]gin.H, 0, len(pr.RequestedReviewers))
	for _, a := range pr.RequestedReviewers {
		reviewers = append(reviewers, gin.H{
			"login": a.Login, "avatar_url": a.AvatarURL,
		})
	}
	teams := make([]gin.H, 0, len(pr.RequestedTeams))
	for _, t := range pr.RequestedTeams {
		teams = append(teams, gin.H{"slug": t.Slug, "name": t.Name})
	}
	var mergedBy gin.H
	if pr.MergedBy != nil {
		mergedBy = gin.H{
			"login": pr.MergedBy.Login, "avatar_url": pr.MergedBy.AvatarURL,
		}
	}
	outFiles := make([]gin.H, 0, len(files))
	for _, f := range files {
		outFiles = append(outFiles, gin.H{
			"filename": f.Filename, "status": f.Status,
			"additions": f.Additions, "deletions": f.Deletions,
		})
	}
	outCommits := make([]gin.H, 0, len(commits))
	for _, cm := range commits {
		msg, _, _ := strings.Cut(cm.Commit.Message, "\n")
		outCommits = append(outCommits, gin.H{
			"sha": cm.SHA, "message": msg, "url": cm.HTMLURL,
			"author": cm.Commit.Author.Name, "date": cm.Commit.Author.Date,
		})
	}
	outChecks := make([]gin.H, 0, len(checks))
	for _, ch := range checks {
		outChecks = append(outChecks, gin.H{
			"name": ch.Name, "status": ch.Status,
			"conclusion": ch.Conclusion, "url": ch.HTMLURL,
		})
	}
	// Latest submitted state per reviewer — DISMISSED cancels that reviewer's
	// earlier vote. COMMENTED reviews count as activity, not a decision.
	latest := map[string]gin.H{}
	for _, rv := range reviews {
		latest[rv.User.Login] = gin.H{
			"login": rv.User.Login, "avatar_url": rv.User.AvatarURL,
			"state": rv.State, "submitted_at": rv.SubmittedAt,
		}
	}
	outReviews := make([]gin.H, 0, len(latest))
	decision := ""
	for _, rv := range latest {
		outReviews = append(outReviews, rv)
		switch rv["state"] {
		case "CHANGES_REQUESTED":
			decision = "changes_requested"
		case "APPROVED":
			if decision == "" {
				decision = "approved"
			}
		}
	}
	if decision == "" && len(pr.RequestedReviewers) > 0 {
		decision = "pending"
	}
	c.JSON(http.StatusOK, gin.H{
		"pull": gin.H{
			"number": pr.Number, "title": pr.Title, "state": pr.State,
			"draft": pr.Draft, "merged": pr.Merged, "merged_at": pr.MergedAt,
			"mergeable": mergeable, "mergeable_state": pr.MergeableState,
			"body": pr.Body, "url": pr.HTMLURL, "author": pr.User.Login,
			"avatar_url": pr.User.AvatarURL, "author_type": pr.User.Type,
			"head": pr.Head.Ref, "base": pr.Base.Ref,
			"additions": pr.Additions, "deletions": pr.Deletions,
			"changed_files": pr.ChangedFiles, "commit_count": pr.Commits,
			"labels":    labels,
			"assignees": assignees, "reviewers": reviewers,
			"teams":      teams,
			"merged_by":  mergedBy,
			"created_at": pr.CreatedAt, "updated_at": pr.UpdatedAt,
			"repo": s.repoJSON(c.Request.Context(), repo),
		},
		"files":           outFiles,
		"commits":         outCommits,
		"checks":          outChecks,
		"reviews":         outReviews,
		"review_decision": decision,
	})
}

// handlePullMerge merges a pull request through the app — GitHub still owns
// the merge, Relay just holds the button. method is merge|squash|rebase
// (default merge). Errors map to what GitHub says: 405 not mergeable,
// 409 head changed, 403/404 the installation predates pull_requests:write.
func (s *Service) handlePullMerge(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	var req struct {
		Number int    `json:"number"`
		Method string `json:"method"`
		Title  string `json:"title"`
		Body   string `json:"body"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Number <= 0 {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "number is required")
		return
	}
	if req.Method == "" {
		req.Method = "merge"
	}
	if req.Method != "merge" && req.Method != "squash" && req.Method != "rebase" {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "method must be merge, squash, or rebase")
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 20*time.Second)
	defer cancel()
	res, err := cli.MergePR(ctx, repo.InstallationID, repo.Owner, repo.Name,
		req.Number, req.Method, req.Title, req.Body)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", truncate(err.Error(), 300))
		return
	}
	if !res.Merged {
		httpx.Error(c, http.StatusConflict, "merge_failed", res.Message)
		return
	}
	s.SyncMirroredIssue(c.Request.Context(), repo, req.Number, "merged")
	c.JSON(http.StatusOK, gin.H{"merged": true, "sha": res.SHA})
}

// SyncMirroredIssue pushes a GitHub-side state change into the mirrored
// issue row and broadcasts issue.updated — open lists repaint immediately
// instead of waiting for the webhook echo. Exported for the MCP server.
func (s *Service) SyncMirroredIssue(ctx context.Context, repo db.Repository, number int, state string) {
	iss, err := s.q.FindIssueByGitHub(ctx,
		db.FindIssueByGitHubParams{RepoID: repo.ID, Number: pgtype.Int4{Int32: int32(number), Valid: true}})
	if err != nil {
		return
	}
	if _, err := s.q.UpdateGitHubIssue(ctx, db.UpdateGitHubIssueParams{
		ID: iss.ID, GhState: pgtype.Text{String: state, Valid: true},
	}); err != nil {
		s.log.Warn("mirror pr state", zap.Error(err))
		return
	}
	if s.Bus != nil {
		pid, _ := uuid.FromBytes(iss.ProjectID.Bytes[:])
		s.Bus.Publish(events.Event{Type: "issue.updated", ProjectID: pid,
			Data: map[string]any{"issue": map[string]any{"id": iss.ID.String()}}})
	}
}

// handlePullState closes or reopens a pull request. The mirrored issue's
// github_state updates eagerly so in-app lists don't wait for the webhook.
func (s *Service) handlePullState(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	var req struct {
		Number int    `json:"number"`
		State  string `json:"state"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Number <= 0 ||
		(req.State != "open" && req.State != "closed") {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "number and state (open|closed) are required")
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	pr, err := cli.SetPRState(ctx, repo.InstallationID, repo.Owner, repo.Name, req.Number, req.State)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", truncate(err.Error(), 300))
		return
	}
	state := pr.State
	if pr.Merged {
		state = "merged"
	}
	// keep the mirrored issue row current ahead of the webhook, and tell
	// subscribers — the event body only needs the id, listeners refetch
	s.SyncMirroredIssue(c.Request.Context(), repo, req.Number, state)
	s.invalidateDevPanel(p.ID)
	c.JSON(http.StatusOK, gin.H{"state": state})
}

// handlePullReview submits a GitHub review on a pull request — the app acts
// as the installation, so approvals land as the Relay app/bot on GitHub.
// event is APPROVE | REQUEST_CHANGES | COMMENT.
func (s *Service) handlePullReview(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	var req struct {
		Number int    `json:"number"`
		Event  string `json:"event"`
		Body   string `json:"body"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Number <= 0 {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "number is required")
		return
	}
	switch req.Event {
	case "APPROVE", "COMMENT":
	case "REQUEST_CHANGES":
		if strings.TrimSpace(req.Body) == "" {
			httpx.Error(c, http.StatusBadRequest, "bad_request", "body is required when requesting changes")
			return
		}
	default:
		httpx.Error(c, http.StatusBadRequest, "bad_request", "event must be APPROVE, REQUEST_CHANGES, or COMMENT")
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	if err := cli.CreatePRReview(ctx, repo.InstallationID, repo.Owner, repo.Name,
		req.Number, req.Event, req.Body); err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", truncate(err.Error(), 300))
		return
	}
	c.JSON(http.StatusOK, gin.H{"submitted": true})
}

// handleActions lists recent GitHub Actions workflow runs for the linked
// repo — the CI/CD surface behind the development panel.
func (s *Service) handleActions(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	runs, err := cli.ListWorkflowRuns(ctx, repo.InstallationID, repo.Owner, repo.Name, 15)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", "could not load workflow runs")
		return
	}
	out := make([]gin.H, 0, len(runs))
	for _, r := range runs {
		out = append(out, gin.H{
			"id": r.ID, "name": r.Name, "status": r.Status,
			"conclusion": r.Conclusion, "event": r.Event,
			"head_branch": r.HeadBranch, "head_sha": r.HeadSHA,
			"run_number": r.RunNumber, "run_attempt": r.RunAttempt,
			"url": r.HTMLURL, "actor": r.Actor.Login,
			"created_at": r.CreatedAt, "updated_at": r.UpdatedAt,
		})
	}
	c.JSON(http.StatusOK, gin.H{"runs": out})
}

// handleActionRerun re-triggers a finished workflow run.
func (s *Service) handleActionRerun(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	var req struct {
		RunID int64 `json:"run_id"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.RunID <= 0 {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "run_id is required")
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	if err := cli.RerunWorkflowRun(ctx, repo.InstallationID, repo.Owner, repo.Name, req.RunID); err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", truncate(err.Error(), 300))
		return
	}
	c.JSON(http.StatusOK, gin.H{"rerun": true})
}

// handleCreateGitHubIssue files a new issue on the linked repo and mirrors
// it back as a Relay issue — create once, tracked in both places.
func (s *Service) handleCreateGitHubIssue(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	var req struct {
		Title string `json:"title"`
		Body  string `json:"body"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || strings.TrimSpace(req.Title) == "" {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "title is required")
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	gh, err := cli.CreateIssue(ctx, repo.InstallationID, repo.Owner, repo.Name,
		req.Title, req.Body)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", truncate(err.Error(), 300))
		return
	}
	issueID, err := s.MirrorIssue(c.Request.Context(), repo, *gh)
	if err != nil {
		s.log.Warn("mirror created issue", zap.Error(err))
	}
	s.invalidateDevPanel(p.ID)
	c.JSON(http.StatusCreated, gin.H{
		"issue": gin.H{"id": issueID.String(), "number": gh.Number,
			"url": gh.HTMLURL, "state": gh.State},
	})
}

// handleCreatePull opens a pull request on the linked repo and mirrors it
// back as a Relay issue of kind "pr".
func (s *Service) handleCreatePull(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	var req struct {
		Head  string `json:"head"`
		Base  string `json:"base"`
		Title string `json:"title"`
		Body  string `json:"body"`
		Draft bool   `json:"draft"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || strings.TrimSpace(req.Title) == "" ||
		strings.TrimSpace(req.Head) == "" {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "title and head are required")
		return
	}
	if req.Base == "" {
		req.Base = repo.DefaultBranch
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	pr, err := cli.CreatePR(ctx, repo.InstallationID, repo.Owner, repo.Name,
		req.Head, req.Base, req.Title, req.Body, req.Draft)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", truncate(err.Error(), 300))
		return
	}
	issueID, err := s.MirrorPR(c.Request.Context(), repo, *pr)
	if err != nil {
		s.log.Warn("mirror created pr", zap.Error(err))
	}
	s.invalidateDevPanel(p.ID)
	c.JSON(http.StatusCreated, gin.H{
		"pull": gin.H{"id": issueID.String(), "number": pr.Number,
			"url": pr.HTMLURL, "state": pr.State, "draft": pr.Draft},
	})
}

// handleIssueDetail bundles a GitHub issue with its comment thread for the
// in-app issue view — sibling of handlePullDetail.
func (s *Service) handleIssueDetail(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	number, err := strconv.Atoi(c.Query("number"))
	if err != nil || number <= 0 {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "number is required")
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()

	iss, err := cli.GetIssue(ctx, repo.InstallationID, repo.Owner, repo.Name, number)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", "could not load the issue")
		return
	}
	// Comments are supplementary — a failure degrades to an empty thread.
	comments, _ := cli.ListIssueComments(ctx, repo.InstallationID, repo.Owner, repo.Name, number)

	labels := make([]gin.H, 0, len(iss.Labels))
	for _, l := range iss.Labels {
		labels = append(labels, gin.H{"name": l.Name, "color": l.Color})
	}
	assignees := make([]gin.H, 0, len(iss.Assignees))
	for _, a := range iss.Assignees {
		assignees = append(assignees, gin.H{
			"login": a.Login, "avatar_url": a.AvatarURL,
		})
	}
	outComments := make([]gin.H, 0, len(comments))
	for _, cm := range comments {
		outComments = append(outComments, gin.H{
			"body": cm.Body, "url": cm.HTMLURL,
			"author": cm.User.Login, "avatar_url": cm.User.AvatarURL,
			"author_type": cm.User.Type, "created_at": cm.CreatedAt,
		})
	}
	issue := gin.H{
		"number": iss.Number, "title": iss.Title, "state": iss.State,
		"body": iss.Body, "url": iss.HTMLURL, "author": iss.User.Login,
		"avatar_url": iss.User.AvatarURL, "author_type": iss.User.Type,
		"labels":    labels,
		"assignees": assignees, "comment_count": iss.Comments,
		"created_at": iss.CreatedAt, "updated_at": iss.UpdatedAt,
	}
	if iss.Milestone != nil {
		issue["milestone"] = iss.Milestone.Title
	}
	c.JSON(http.StatusOK, gin.H{
		"issue":    issue,
		"comments": outComments,
		"repo":     s.repoJSON(c.Request.Context(), repo),
	})
}

// handleIssueState closes or reopens a GitHub issue — mirror of the pull
// state endpoint.
func (s *Service) handleIssueState(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	var req struct {
		Number int    `json:"number"`
		State  string `json:"state"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Number <= 0 ||
		(req.State != "open" && req.State != "closed") {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "number and state open|closed are required")
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	if err := cli.SetIssueState(ctx, repo.InstallationID, repo.Owner, repo.Name,
		req.Number, req.State); err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", truncate(err.Error(), 300))
		return
	}
	s.invalidateDevPanel(p.ID)
	c.JSON(http.StatusOK, gin.H{"state": req.State})
}

// handleRepoLabels returns the repo's label catalog — picker options for
// the issue/PR label editor.
func (s *Service) handleRepoLabels(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	labels, err := cli.ListRepoLabels(ctx, repo.InstallationID, repo.Owner, repo.Name)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", truncate(err.Error(), 300))
		return
	}
	out := make([]gin.H, 0, len(labels))
	for _, l := range labels {
		out = append(out, gin.H{
			"name": l.Name, "color": l.Color, "description": l.Description,
		})
	}
	c.JSON(http.StatusOK, gin.H{"labels": out})
}

var labelColorPattern = regexp.MustCompile(`^[0-9a-fA-F]{6}$`)

// handleCreateLabel defines a new label on the linked repo — feeds the
// "new label" affordance in the issue/PR meta editor.
func (s *Service) handleCreateLabel(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	var req struct {
		Name        string `json:"name"`
		Color       string `json:"color"`
		Description string `json:"description"`
	}
	if err := c.ShouldBindJSON(&req); err != nil ||
		strings.TrimSpace(req.Name) == "" {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "name is required")
		return
	}
	color := strings.TrimPrefix(strings.TrimSpace(req.Color), "#")
	if color != "" && !labelColorPattern.MatchString(color) {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "color must be a 6-char hex")
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	l, err := cli.CreateRepoLabel(ctx, repo.InstallationID, repo.Owner, repo.Name,
		strings.TrimSpace(req.Name), color, req.Description)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", truncate(err.Error(), 300))
		return
	}
	c.JSON(http.StatusCreated, gin.H{
		"name": l.Name, "color": l.Color, "description": l.Description,
	})
}

// handleRepoAssignees returns the repo's assignable users — picker options
// for the issue/PR assignee editor.
func (s *Service) handleRepoAssignees(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	users, err := cli.ListRepoAssignees(ctx, repo.InstallationID, repo.Owner, repo.Name)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", truncate(err.Error(), 300))
		return
	}
	out := make([]gin.H, 0, len(users))
	for _, u := range users {
		out = append(out, gin.H{
			"login": u.Login, "avatar_url": u.AvatarURL, "type": u.Type,
		})
	}
	c.JSON(http.StatusOK, gin.H{"users": out})
}

// handleIssueUpdate edits labels/assignees on a GitHub issue — PATCH
// replaces each set wholesale when provided. Works on PR numbers too.
func (s *Service) handleIssueUpdate(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	var req struct {
		Number    int       `json:"number"`
		Labels    *[]string `json:"labels"`
		Assignees *[]string `json:"assignees"`
		Title     *string   `json:"title"`
		Body      *string   `json:"body"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Number <= 0 ||
		(req.Labels == nil && req.Assignees == nil && req.Title == nil && req.Body == nil) {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "number plus at least one field to update are required")
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	patch := IssuePatch{Labels: req.Labels, Assignees: req.Assignees, Body: req.Body}
	if req.Title != nil {
		patch.Title = *req.Title
	}
	iss, err := cli.UpdateIssue(ctx, repo.InstallationID, repo.Owner, repo.Name,
		req.Number, patch)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", truncate(err.Error(), 300))
		return
	}
	s.invalidateDevPanel(p.ID)
	labels := make([]gin.H, 0, len(iss.Labels))
	for _, l := range iss.Labels {
		labels = append(labels, gin.H{"name": l.Name, "color": l.Color})
	}
	assignees := make([]gin.H, 0, len(iss.Assignees))
	for _, a := range iss.Assignees {
		assignees = append(assignees, gin.H{
			"login": a.Login, "avatar_url": a.AvatarURL,
		})
	}
	c.JSON(http.StatusOK, gin.H{
		"title": iss.Title, "body": iss.Body,
		"labels": labels, "assignees": assignees,
	})
}

// handleIssueComment posts a comment on a GitHub issue or pull request —
// both ride the issues comments API upstream.
func (s *Service) handleIssueComment(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	var req struct {
		Number int    `json:"number"`
		Body   string `json:"body"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Number <= 0 ||
		strings.TrimSpace(req.Body) == "" {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "number and body are required")
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	if err := cli.CreateIssueComment(ctx, repo.InstallationID, repo.Owner, repo.Name,
		req.Number, req.Body); err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", truncate(err.Error(), 300))
		return
	}
	c.JSON(http.StatusCreated, gin.H{"commented": true})
}

// invalidateDevPanel drops the project's cached dev-panel payload so a
// write (issue created, PR merged) shows up on the next read.
func (s *Service) invalidateDevPanel(projectID pgtype.UUID) {
	s.cache.Delete("dev:" + projectID.String())
}

// handleWorkspacePulls aggregates open PRs across every linked repo in the
// workspace — the "all open pull requests" surface. Repos fan out four-wide
// and the result caches for 60s like the dev panel; per-repo failures drop
// that group rather than blanking the whole view.
func (s *Service) handleWorkspacePulls(c *gin.Context) {
	wsID, _ := httpx.PathUUID(c, "id")
	state := c.DefaultQuery("state", "open")
	key := "wspulls:" + wsID.String() + ":" + state
	if v, ok := s.cache.Load(key); ok {
		if e := v.(cacheEntry); time.Now().Before(e.expiry) {
			c.JSON(http.StatusOK, e.data)
			return
		}
	}
	repos, err := s.q.ListWorkspaceRepoProjects(c.Request.Context(), wsID)
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	type result struct {
		idx   int
		pulls []gin.H
	}
	jobs := make(chan int, len(repos))
	results := make(chan result, len(repos))
	workers := 4
	if len(repos) < workers {
		workers = len(repos)
	}
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				r := repos[i]
				repo := db.Repository{
					ID:             r.ID,
					ProjectID:      r.ProjectID,
					InstallationID: r.InstallationID,
					Owner:          r.Owner,
					Name:           r.Name,
					DefaultBranch:  r.DefaultBranch,
					LinkedBy:       r.LinkedBy,
					CreatedAt:      r.CreatedAt,
					Provider:       r.Provider,
				}
				cli, err := s.ClientFor(c.Request.Context(), repo)
				if err != nil {
					s.log.Warn("workspace pulls", zap.String("repo", r.Owner+"/"+r.Name), zap.Error(err))
					results <- result{i, nil}
					continue
				}
				ctx, cancel := context.WithTimeout(c.Request.Context(), 12*time.Second)
				prs, err := cli.ListPRsWithState(ctx, r.InstallationID, r.Owner, r.Name, state)
				// Comment counts ride the issues endpoint — best-effort, a
				// failure here degrades the field, not the whole group.
				counts, _ := cli.ListPRCommentCounts(ctx, r.InstallationID, r.Owner, r.Name, state)
				cancel()
				if err != nil {
					s.log.Warn("workspace pulls", zap.String("repo", r.Owner+"/"+r.Name), zap.Error(err))
					results <- result{i, nil}
					continue
				}
				out := make([]gin.H, 0, len(prs))
				for _, pr := range prs {
					labels := make([]gin.H, 0, len(pr.Labels))
					for _, l := range pr.Labels {
						labels = append(labels, gin.H{"name": l.Name, "color": l.Color})
					}
					assignees := make([]gin.H, 0, len(pr.Assignees))
					for _, a := range pr.Assignees {
						assignees = append(assignees, gin.H{
							"login": a.Login, "avatar_url": a.AvatarURL,
						})
					}
					reviewers := make([]gin.H, 0, len(pr.RequestedReviewers))
					for _, a := range pr.RequestedReviewers {
						reviewers = append(reviewers, gin.H{
							"login": a.Login, "avatar_url": a.AvatarURL,
						})
					}
					teams := make([]gin.H, 0, len(pr.RequestedTeams))
					for _, t := range pr.RequestedTeams {
						teams = append(teams, gin.H{"slug": t.Slug, "name": t.Name})
					}
					out = append(out, gin.H{
						"number": pr.Number, "title": pr.Title, "state": pr.State,
						"draft": pr.Draft, "url": pr.HTMLURL, "author": pr.User.Login,
						"avatar_url": pr.User.AvatarURL, "author_type": pr.User.Type,
						"merged_at": pr.MergedAt,
						"head":      pr.Head.Ref, "base": pr.Base.Ref, "labels": labels,
						"assignees": assignees, "reviewers": reviewers, "teams": teams,
						"comments":   counts[pr.Number],
						"created_at": pr.CreatedAt, "updated_at": pr.UpdatedAt,
					})
				}
				results <- result{i, out}
			}
		}()
	}
	for i := range repos {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	close(results)
	pulls := make([][]gin.H, len(repos))
	for res := range results {
		pulls[res.idx] = res.pulls
	}
	groups := make([]gin.H, 0, len(repos))
	var failed []string
	for i, r := range repos {
		if pulls[i] == nil {
			failed = append(failed, r.Owner+"/"+r.Name) // repo call failed
			continue
		}
		groups = append(groups, gin.H{
			"project_id":   r.ProjectID.String(),
			"project_name": r.ProjectName,
			"project_key":  r.ProjectKey,
			"repo": s.repoJSON(c.Request.Context(), db.Repository{
				ID: r.ID, Owner: r.Owner, Name: r.Name,
				DefaultBranch: r.DefaultBranch, InstallationID: r.InstallationID,
				Provider: r.Provider,
			}),
			"pulls": pulls[i],
		})
	}
	payload := gin.H{"groups": groups, "failed": failed, "fetched_at": time.Now()}
	s.cache.Store(key, cacheEntry{data: payload, expiry: time.Now().Add(60 * time.Second)})
	c.JSON(http.StatusOK, payload)
}

// handleWorkspaceIssues aggregates open issues across every linked repo in
// the workspace — sibling of handleWorkspacePulls. issue_id links the row to
// its mirrored Relay issue when one exists, so rows can deep-link in-app.
func (s *Service) handleWorkspaceIssues(c *gin.Context) {
	wsID, _ := httpx.PathUUID(c, "id")
	state := c.DefaultQuery("state", "open")
	key := "wsissues:" + wsID.String() + ":" + state
	if v, ok := s.cache.Load(key); ok {
		if e := v.(cacheEntry); time.Now().Before(e.expiry) {
			c.JSON(http.StatusOK, e.data)
			return
		}
	}
	repos, err := s.q.ListWorkspaceRepoProjects(c.Request.Context(), wsID)
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	type result struct {
		idx    int
		issues []gin.H
	}
	jobs := make(chan int, len(repos))
	results := make(chan result, len(repos))
	workers := 4
	if len(repos) < workers {
		workers = len(repos)
	}
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				r := repos[i]
				repo := db.Repository{
					ID:             r.ID,
					ProjectID:      r.ProjectID,
					InstallationID: r.InstallationID,
					Owner:          r.Owner,
					Name:           r.Name,
					DefaultBranch:  r.DefaultBranch,
					LinkedBy:       r.LinkedBy,
					CreatedAt:      r.CreatedAt,
					Provider:       r.Provider,
				}
				cli, err := s.ClientFor(c.Request.Context(), repo)
				if err != nil {
					s.log.Warn("workspace issues", zap.String("repo", r.Owner+"/"+r.Name), zap.Error(err))
					results <- result{i, nil}
					continue
				}
				ctx, cancel := context.WithTimeout(c.Request.Context(), 12*time.Second)
				list, err := cli.ListIssuesWithState(ctx, r.InstallationID, r.Owner, r.Name, state)
				if err != nil {
					cancel()
					s.log.Warn("workspace issues", zap.String("repo", r.Owner+"/"+r.Name), zap.Error(err))
					results <- result{i, nil}
					continue
				}
				out := make([]gin.H, 0, len(list))
				for _, iss := range list {
					labels := make([]gin.H, 0, len(iss.Labels))
					for _, l := range iss.Labels {
						labels = append(labels, gin.H{"name": l.Name, "color": l.Color})
					}
					assignees := make([]gin.H, 0, len(iss.Assignees))
					for _, a := range iss.Assignees {
						assignees = append(assignees, gin.H{
							"login": a.Login, "avatar_url": a.AvatarURL,
						})
					}
					entry := gin.H{
						"number": iss.Number, "title": iss.Title, "state": iss.State,
						"url": iss.HTMLURL, "author": iss.User.Login,
						"avatar_url": iss.User.AvatarURL, "author_type": iss.User.Type,
						"labels":    labels,
						"assignees": assignees, "comments": iss.Comments,
						"created_at": iss.CreatedAt, "updated_at": iss.UpdatedAt,
					}
					if iss.Milestone != nil {
						entry["milestone"] = iss.Milestone.Title
					}
					if mirrored, err := s.q.FindIssueByGitHub(ctx, db.FindIssueByGitHubParams{
						RepoID: r.ID, Number: pgtype.Int4{Int32: int32(iss.Number), Valid: true},
					}); err == nil {
						entry["issue_id"] = mirrored.ID.String()
					}
					out = append(out, entry)
				}
				cancel()
				results <- result{i, out}
			}
		}()
	}
	for i := range repos {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	close(results)
	issues := make([][]gin.H, len(repos))
	for res := range results {
		issues[res.idx] = res.issues
	}
	groups := make([]gin.H, 0, len(repos))
	var failed []string
	for i, r := range repos {
		if issues[i] == nil {
			failed = append(failed, r.Owner+"/"+r.Name) // repo call failed
			continue
		}
		groups = append(groups, gin.H{
			"project_id":   r.ProjectID.String(),
			"project_name": r.ProjectName,
			"project_key":  r.ProjectKey,
			"repo": s.repoJSON(c.Request.Context(), db.Repository{
				ID: r.ID, Owner: r.Owner, Name: r.Name,
				DefaultBranch: r.DefaultBranch, InstallationID: r.InstallationID,
				Provider: r.Provider,
			}),
			"issues": issues[i],
		})
	}
	payload := gin.H{"groups": groups, "failed": failed, "fetched_at": time.Now()}
	s.cache.Store(key, cacheEntry{data: payload, expiry: time.Now().Add(60 * time.Second)})
	c.JSON(http.StatusOK, payload)
}

// handleCommits serves the git log view — commits on any branch of a linked
// repo, ?branch= and ?per_page= (<=100) query params.
func (s *Service) handleCommits(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	branch := c.DefaultQuery("branch", repo.DefaultBranch)
	perPage, _ := strconv.Atoi(c.DefaultQuery("per_page", "50"))
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	commits, err := cli.ListCommitsPaged(ctx, repo.InstallationID, repo.Owner, repo.Name, branch, perPage)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", "could not load commits")
		return
	}
	out := make([]gin.H, 0, len(commits))
	for _, cm := range commits {
		msg, _, _ := strings.Cut(cm.Commit.Message, "\n")
		out = append(out, gin.H{
			"sha": cm.SHA, "message": msg, "url": cm.HTMLURL,
			"author": cm.Commit.Author.Name, "date": cm.Commit.Author.Date,
		})
	}
	c.JSON(http.StatusOK, gin.H{"commits": out, "branch": branch})
}

// handleCommitDetail serves the in-app commit modal — full message, stats,
// touched files and the CI checks on that SHA — so clicking a commit doesn't
// send the user out to github.com.
func (s *Service) handleCommitDetail(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	sha := c.Query("sha")
	if sha == "" {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "sha is required")
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()

	d, err := cli.GetCommit(ctx, repo.InstallationID, repo.Owner, repo.Name, sha)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", "could not load the commit")
		return
	}
	// checks are supplementary — a failure degrades to an empty list.
	checks, _ := cli.ListCheckRuns(ctx, repo.InstallationID, repo.Owner, repo.Name, d.SHA)
	outFiles := make([]gin.H, 0, len(d.Files))
	for _, f := range d.Files {
		outFiles = append(outFiles, gin.H{
			"filename": f.Filename, "status": f.Status,
			"additions": f.Additions, "deletions": f.Deletions,
		})
	}
	outChecks := make([]gin.H, 0, len(checks))
	for _, ch := range checks {
		outChecks = append(outChecks, gin.H{
			"name": ch.Name, "status": ch.Status,
			"conclusion": ch.Conclusion, "url": ch.HTMLURL,
		})
	}
	c.JSON(http.StatusOK, gin.H{
		"commit": gin.H{
			"sha": d.SHA, "message": d.Commit.Message, "url": d.HTMLURL,
			"author": d.Commit.Author.Name, "date": d.Commit.Author.Date,
			"additions": d.Stats.Additions, "deletions": d.Stats.Deletions,
			"repo": s.repoJSON(c.Request.Context(), repo),
		},
		"files":  outFiles,
		"checks": outChecks,
	})
}

// handleBranches lists branches of a linked repo for the git log picker.
func (s *Service) handleBranches(c *gin.Context) {
	p := project(c)
	repo, ok := s.linkedRepo(c, p)
	if !ok {
		return
	}
	cli, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "source-control provider not connected")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 10*time.Second)
	defer cancel()
	branches, err := cli.ListBranches(ctx, repo.InstallationID, repo.Owner, repo.Name)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", "could not load branches")
		return
	}
	out := make([]gin.H, 0, len(branches))
	for _, b := range branches {
		out = append(out, gin.H{"name": b.Name, "protected": b.Protected})
	}
	c.JSON(http.StatusOK, gin.H{"branches": out, "default_branch": repo.DefaultBranch})
}

// --- webhook ---

// validSignature checks GitHub's X-Hub-Signature-256 (HMAC-SHA256 of the raw body).
func validSignature(secret, body []byte, header string) bool {
	mac := hmac.New(sha256.New, secret)
	mac.Write(body)
	expected := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	return hmac.Equal([]byte(header), []byte(expected))
}

func (s *Service) handleWebhook(c *gin.Context) {
	app, err := s.q.GetGitHubApp(c.Request.Context())
	if err != nil {
		c.Status(http.StatusServiceUnavailable)
		return
	}
	secret, err := open(app.WebhookSecretEnc, s.cfg.AuthSecret)
	if err != nil {
		c.Status(http.StatusInternalServerError)
		return
	}
	body, err := io.ReadAll(io.LimitReader(c.Request.Body, 2<<20))
	if err != nil {
		c.Status(http.StatusBadRequest)
		return
	}
	if !validSignature(secret, body, c.GetHeader("X-Hub-Signature-256")) {
		c.Status(http.StatusUnauthorized)
		return
	}
	delivery := c.GetHeader("X-GitHub-Delivery")
	event := c.GetHeader("X-GitHub-Event")
	if delivery == "" || event == "" {
		c.Status(http.StatusBadRequest)
		return
	}
	// idempotent: seen delivery -> 200 without reprocessing
	if seen, _ := s.q.HasGitHubEvent(c.Request.Context(), delivery); seen {
		c.Status(http.StatusOK)
		return
	}
	if err := s.q.RecordGitHubEvent(c.Request.Context(), db.RecordGitHubEventParams{
		DeliveryID: delivery, Event: event,
	}); err != nil {
		c.Status(http.StatusInternalServerError)
		return
	}
	go s.dispatch(event, body)
	c.Status(http.StatusAccepted)
}

type webhookPayload struct {
	Action       string `json:"action"`
	Installation *struct {
		ID int64 `json:"id"`
	} `json:"installation"`
	Repository *struct {
		Name     string `json:"name"`
		FullName string `json:"full_name"`
		Owner    struct {
			Login string `json:"login"`
			Type  string `json:"type"`
		} `json:"owner"`
	} `json:"repository"`
	Issue *struct {
		Number    int       `json:"number"`
		Title     string    `json:"title"`
		Body      string    `json:"body"`
		State     string    `json:"state"`
		NodeID    string    `json:"node_id"`
		HTMLURL   string    `json:"html_url"`
		UpdatedAt time.Time `json:"updated_at"`
		User      struct {
			Login     string `json:"login"`
			AvatarURL string `json:"avatar_url"`
		} `json:"user"`
	} `json:"issue"`
	PullRequest *struct {
		Number    int       `json:"number"`
		Title     string    `json:"title"`
		Body      string    `json:"body"`
		State     string    `json:"state"`
		Merged    bool      `json:"merged"`
		Draft     bool      `json:"draft"`
		NodeID    string    `json:"node_id"`
		HTMLURL   string    `json:"html_url"`
		UpdatedAt time.Time `json:"updated_at"`
		User      struct {
			Login     string `json:"login"`
			AvatarURL string `json:"avatar_url"`
		} `json:"user"`
	} `json:"pull_request"`
}

func (s *Service) dispatch(event string, body []byte) {
	s.dispatchMu.Lock()
	defer s.dispatchMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	var p webhookPayload
	if err := json.Unmarshal(body, &p); err != nil {
		s.log.Warn("webhook decode", zap.Error(err))
		return
	}
	switch event {
	case "installation":
		s.onInstallation(ctx, body, p)
	case "issues":
		s.onIssue(ctx, p)
	case "pull_request":
		s.onPullRequest(ctx, p)
	case "check_run", "check_suite", "workflow_run", "deployment_status", "release":
		s.onCIEvent(ctx, event, body, p)
	}
}

// onCIEvent republishes check/workflow-run webhooks onto the bus so the
// Actions panel and PR check lists refresh live. The payload keeps only
// the fields a client needs to repaint.
func (s *Service) onCIEvent(ctx context.Context, event string, body []byte, p webhookPayload) {
	if s.Bus == nil || p.Repository == nil || p.Installation == nil {
		return
	}
	repo, err := s.q.GetRepoForIssue(ctx, db.GetRepoForIssueParams{
		InstallationID: p.Installation.ID,
		Owner:          p.Repository.Owner.Login,
		Name:           p.Repository.Name,
	})
	if err != nil {
		return // repo not linked to any project
	}
	var detail struct {
		WorkflowRun *struct {
			ID         int64  `json:"id"`
			Name       string `json:"name"`
			Status     string `json:"status"`
			Conclusion string `json:"conclusion"`
			HeadSHA    string `json:"head_sha"`
			HTMLURL    string `json:"html_url"`
		} `json:"workflow_run"`
		CheckRun *struct {
			ID         int64  `json:"id"`
			Name       string `json:"name"`
			Status     string `json:"status"`
			Conclusion string `json:"conclusion"`
			HeadSHA    string `json:"head_sha"`
			HTMLURL    string `json:"html_url"`
		} `json:"check_run"`
		DeploymentStatus *struct {
			State       string `json:"state"`
			Environment string `json:"environment"`
		} `json:"deployment_status"`
		Release *struct {
			TagName string `json:"tag_name"`
		} `json:"release"`
	}
	_ = json.Unmarshal(body, &detail)
	data := map[string]any{
		"repo": repo.Owner + "/" + repo.Name,
		"kind": event,
	}
	if detail.WorkflowRun != nil {
		data["run_id"] = detail.WorkflowRun.ID
		data["name"] = detail.WorkflowRun.Name
		data["status"] = detail.WorkflowRun.Status
		data["conclusion"] = detail.WorkflowRun.Conclusion
		data["head_sha"] = detail.WorkflowRun.HeadSHA
		data["url"] = detail.WorkflowRun.HTMLURL
	}
	if detail.CheckRun != nil {
		data["check_run_id"] = detail.CheckRun.ID
		data["name"] = detail.CheckRun.Name
		data["status"] = detail.CheckRun.Status
		data["conclusion"] = detail.CheckRun.Conclusion
		data["head_sha"] = detail.CheckRun.HeadSHA
		data["url"] = detail.CheckRun.HTMLURL
	}
	if detail.DeploymentStatus != nil {
		data["status"] = detail.DeploymentStatus.State
		data["environment"] = detail.DeploymentStatus.Environment
	}
	if detail.Release != nil {
		data["tag"] = detail.Release.TagName
	}
	pid, _ := uuid.FromBytes(repo.ProjectID.Bytes[:])
	s.Bus.Publish(events.Event{Type: "github.ci", ProjectID: pid, Data: data})
}

func (s *Service) onInstallation(ctx context.Context, body []byte, p webhookPayload) {
	var full struct {
		Action       string `json:"action"`
		Installation struct {
			ID      int64 `json:"id"`
			Account struct {
				Login string `json:"login"`
				Type  string `json:"type"`
			} `json:"account"`
		} `json:"installation"`
	}
	if err := json.Unmarshal(body, &full); err != nil {
		return
	}
	switch full.Action {
	case "created":
		// The webhook carries no Relay workspace context. Binding order:
		// the workspace that just asked for the install URL, then — when
		// exactly one workspace exists — that workspace. Anything else is
		// a guess we refuse to make on a multi-tenant instance: the row
		// goes in unclaimed (NULL workspace) and a workspace admin claims
		// it explicitly from settings.
		ws, ok := s.takePendingInstall()
		if !ok {
			ws, ok = s.soleWorkspace(ctx)
		}
		if !ok {
			s.log.Info("installation created with no workspace hint — left unclaimed",
				zap.Int64("installation", full.Installation.ID),
				zap.String("account", full.Installation.Account.Login))
		}
		if _, err := s.q.UpsertInstallation(ctx, db.UpsertInstallationParams{
			WorkspaceID: ws, InstallationID: full.Installation.ID,
			AccountLogin: full.Installation.Account.Login,
			AccountType:  full.Installation.Account.Type,
		}); err != nil {
			s.log.Warn("upsert installation", zap.Error(err))
		}
	case "deleted":
		_ = s.q.DeleteInstallation(ctx, full.Installation.ID)
	}
}

func (s *Service) onIssue(ctx context.Context, p webhookPayload) {
	if p.Issue == nil || p.Repository == nil || p.Installation == nil {
		return
	}
	repo, err := s.q.GetRepoForIssue(ctx, db.GetRepoForIssueParams{
		InstallationID: p.Installation.ID,
		Owner:          p.Repository.Owner.Login,
		Name:           p.Repository.Name,
	})
	if err != nil {
		return // repo not linked to any project — ignore
	}
	item := importItem{
		kind:   "issue",
		number: p.Issue.Number,
		title:  p.Issue.Title,
		body:   p.Issue.Body,
		state:  p.Issue.State,
		url:    p.Issue.HTMLURL,
		nodeID: p.Issue.NodeID,
		status: issueStatus(p.Issue.State),
		author: p.Issue.User.Login, avatarURL: p.Issue.User.AvatarURL,
		updatedAt: p.Issue.UpdatedAt,
	}
	id, created, _, err := s.upsertGitHub(ctx, repo, item)
	if err != nil {
		s.log.Warn("mirror issue", zap.Error(err))
		return
	}
	if created {
		s.ghActivity(ctx, id, "github_mirrored",
			fmt.Sprintf(`{"repo":"%s","number":%d,"state":%q}`, repo.Owner+"/"+repo.Name, p.Issue.Number, p.Issue.State))
	}
	s.publishIssue(repo.ProjectID, id, created)
}

// publishIssue tells live lists about external GitHub activity (webhook
// mirrors). Without it, issues/PRs opened or closed on github.com stay
// invisible until a manual refresh — only CI check events broadcast.
func (s *Service) publishIssue(projectID pgtype.UUID, issueID pgtype.UUID, created bool) {
	if s.Bus == nil {
		return
	}
	pid, _ := uuid.FromBytes(projectID.Bytes[:])
	typ := "issue.updated"
	if created {
		typ = "issue.created"
	}
	s.Bus.Publish(events.Event{Type: typ, ProjectID: pid,
		Data: map[string]any{"issue": map[string]any{"id": issueID.String()}}})
}

// importItem is one GitHub object normalized for upsertGitHub.
type importItem struct {
	kind      string // 'issue' | 'pr'
	number    int
	title     string
	body      string
	state     string // raw GitHub state: open|closed|merged
	url       string
	nodeID    string
	status    string    // mapped Relay status
	author    string    // GitHub login of whoever filed it
	avatarURL string    // their avatar — hotlinked, never stored
	updatedAt time.Time // GitHub source timestamp used for stale-write protection
}

// issueStatus maps a GitHub issue state onto a Relay status.
func issueStatus(state string) string {
	if state == "closed" {
		return "done"
	}
	return "todo"
}

// prStatus maps a GitHub PR onto a Relay status: merged lands done, closed
// without merge lands cancelled, drafts park in todo, open sits in review.
func prStatus(state string, merged, draft bool) string {
	switch {
	case merged:
		return "done"
	case state == "closed":
		return "cancelled"
	case draft:
		return "todo"
	default:
		return "review"
	}
}

func pgTime(t time.Time) pgtype.Timestamptz {
	return pgtype.Timestamptz{Time: t, Valid: !t.IsZero()}
}

// upsertGitHub creates or refreshes the Relay issue mirroring one GitHub
// object. Returns the issue id, whether the row was created, and whether
// any mirrored field moved — reconcile leans on `changed` to broadcast
// real diffs only, and skipping no-op writes keeps updated_at honest.
func (s *Service) upsertGitHub(ctx context.Context, repo db.Repository, in importItem) (pgtype.UUID, bool, bool, error) {
	in.title = mirrorTitle(in.title, in.kind, in.number)
	existing, err := s.q.FindIssueByGitHub(ctx, db.FindIssueByGitHubParams{
		RepoID: repo.ID, Number: pgtype.Int4{Int32: int32(in.number), Valid: true},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		n, err := s.q.NextIssueNumber(ctx, repo.ProjectID)
		if err != nil {
			return pgtype.UUID{}, false, false, err
		}
		row, createErr := s.q.CreateGitHubIssue(ctx, db.CreateGitHubIssueParams{
			ProjectID: repo.ProjectID, Number: n,
			Title: in.title, Description: truncate(in.body, 40000),
			Status: in.status,
			NodeID: pgtype.Text{String: in.nodeID, Valid: in.nodeID != ""},
			RepoID: repo.ID, GhNumber: pgtype.Int4{Int32: int32(in.number), Valid: true},
			Kind:        in.kind,
			GhState:     pgtype.Text{String: in.state, Valid: in.state != ""},
			GhUrl:       pgtype.Text{String: in.url, Valid: in.url != ""},
			GhAuthor:    pgtype.Text{String: in.author, Valid: in.author != ""},
			GhAvatarUrl: pgtype.Text{String: in.avatarURL, Valid: in.avatarURL != ""},
			GhUpdatedAt: pgTime(in.updatedAt),
		})
		if createErr == nil {
			return row.ID, true, true, nil
		}
		var pgErr *pgconn.PgError
		if !errors.As(createErr, &pgErr) || pgErr.Code != "23505" {
			return pgtype.UUID{}, false, false, createErr
		}
		// A webhook and a reconcile sweep can now race the first mirror of the
		// same object. The loser must merge into the winner's row, not drop the
		// event on the floor.
		existing, err = s.q.FindIssueByGitHub(ctx, db.FindIssueByGitHubParams{
			RepoID: repo.ID, Number: pgtype.Int4{Int32: int32(in.number), Valid: true},
		})
		if err != nil {
			return pgtype.UUID{}, false, false, err
		}
	} else if err != nil {
		return pgtype.UUID{}, false, false, err
	}
	desc := truncate(in.body, 40000)
	// Webhook payloads lack avatar_url — treat empty incoming fields as
	// "no data" rather than a change to blank.
	authorMoved := in.author != "" && existing.GithubAuthor.String != in.author
	avatarMoved := in.avatarURL != "" && existing.GithubAvatarUrl.String != in.avatarURL
	if existing.Status == in.status && existing.Title == in.title &&
		existing.Description == desc &&
		existing.GithubState.String == in.state && existing.GithubUrl.String == in.url &&
		!authorMoved && !avatarMoved {
		// Even when no mirrored field moved, the source object may have advanced
		// (comments, labels, metadata Relay does not mirror). Advance only the
		// source version so a later older snapshot is still rejected.
		if !in.updatedAt.IsZero() {
			if err := s.q.TouchGitHubIssueSource(ctx, db.TouchGitHubIssueSourceParams{
				ID: existing.ID, GhUpdatedAt: pgTime(in.updatedAt),
			}); err != nil {
				return existing.ID, false, false, err
			}
		}
		return existing.ID, false, false, nil
	}
	row, err := s.q.UpdateGitHubIssue(ctx, db.UpdateGitHubIssueParams{
		ID:          existing.ID,
		Title:       pgtype.Text{String: in.title, Valid: true},
		Description: pgtype.Text{String: desc, Valid: true},
		Status:      pgtype.Text{String: in.status, Valid: true},
		GhState:     pgtype.Text{String: in.state, Valid: in.state != ""},
		GhUrl:       pgtype.Text{String: in.url, Valid: in.url != ""},
		GhAuthor:    pgtype.Text{String: in.author, Valid: in.author != ""},
		GhAvatarUrl: pgtype.Text{String: in.avatarURL, Valid: in.avatarURL != ""},
		GhUpdatedAt: pgTime(in.updatedAt),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		// The SQL compare-and-update lost to a newer mirrored timestamp.
		return existing.ID, false, false, nil
	}
	if err == nil && existing.Status != in.status {
		s.ghActivity(ctx, existing.ID, "github_state",
			fmt.Sprintf(`{"number":%d,"state":%q}`, in.number, in.state))
	}
	return row.ID, false, true, err
}

// MirrorIssue mirrors a GitHub issue into Relay's issues table. Exported
// for the MCP server — an agent filing an issue should land on the board
// the same way the REST create path does.
func (s *Service) MirrorIssue(ctx context.Context, repo db.Repository, i GHIssue) (pgtype.UUID, error) {
	id, _, _, err := s.upsertGitHub(ctx, repo, importItem{
		kind: "issue", number: i.Number, title: i.Title, body: i.Body,
		state: i.State, url: i.HTMLURL, nodeID: i.NodeID,
		status: issueStatus(i.State),
		author: i.User.Login, avatarURL: i.User.AvatarURL,
		updatedAt: i.UpdatedAt,
	})
	return id, err
}

// MirrorPR mirrors a GitHub pull request into Relay's issues table.
func (s *Service) MirrorPR(ctx context.Context, repo db.Repository, p PR) (pgtype.UUID, error) {
	id, _, _, err := s.upsertGitHub(ctx, repo, importItem{
		kind: "pr", number: p.Number, title: p.Title, body: p.Body,
		state: p.State, url: p.HTMLURL, nodeID: p.NodeID,
		status: prStatus(p.State, p.Merged, p.Draft),
		author: p.User.Login, avatarURL: p.User.AvatarURL,
		updatedAt: p.UpdatedAt,
	})
	return id, err
}

// ghActivity records a GitHub-originated entry in the issue's activity feed.
func (s *Service) ghActivity(ctx context.Context, issueID pgtype.UUID, kind, payload string) {
	if _, err := s.q.RecordIssueActivity(ctx, db.RecordIssueActivityParams{
		IssueID: issueID, Kind: kind, Payload: []byte(payload),
	}); err != nil {
		s.log.Warn("issue activity", zap.Error(err))
	}
}

func (s *Service) onPullRequest(ctx context.Context, p webhookPayload) {
	if p.PullRequest == nil || p.Repository == nil || p.Installation == nil {
		return
	}
	repo, err := s.q.GetRepoForIssue(ctx, db.GetRepoForIssueParams{
		InstallationID: p.Installation.ID,
		Owner:          p.Repository.Owner.Login,
		Name:           p.Repository.Name,
	})
	if err != nil {
		return
	}
	pr := p.PullRequest
	state := pr.State
	if pr.Merged {
		state = "merged"
	}
	item := importItem{
		kind:   "pr",
		number: pr.Number,
		title:  pr.Title,
		body:   pr.Body,
		state:  state,
		url:    pr.HTMLURL,
		nodeID: pr.NodeID,
		status: prStatus(pr.State, pr.Merged, pr.Draft),
		author: pr.User.Login, avatarURL: pr.User.AvatarURL,
		updatedAt: pr.UpdatedAt,
	}
	id, created, _, err := s.upsertGitHub(ctx, repo, item)
	if err != nil {
		s.log.Warn("mirror pr", zap.Error(err))
		return
	}
	if created {
		s.ghActivity(ctx, id, "github_mirrored",
			fmt.Sprintf(`{"repo":"%s","number":%d,"state":%q,"kind":"pr","author":%q}`,
				repo.Owner+"/"+repo.Name, pr.Number, state, pr.User.Login))
	}
	s.publishIssue(repo.ProjectID, id, created)
}

// --- bulk import ---

// handleImport pulls the full issue and PR history of a linked repo into
// Relay issues. Idempotent: existing mirrors are refreshed, not duplicated.
func (s *Service) handleImport(c *gin.Context) {
	p := project(c)

	var req struct {
		RepoID string `json:"repo_id"`
	}
	if c.Request.ContentLength > 0 {
		if err := c.ShouldBindJSON(&req); err != nil {
			httpx.Error(c, http.StatusBadRequest, "bad_request", "invalid body")
			return
		}
	}

	repos, err := s.q.ListProjectRepos(c.Request.Context(), p.ID)
	if err != nil || len(repos) == 0 {
		httpx.Error(c, http.StatusConflict, "no_repo", "project has no linked GitHub repository")
		return
	}
	if req.RepoID != "" {
		rid, err := uuid.Parse(req.RepoID)
		if err != nil {
			httpx.Error(c, http.StatusBadRequest, "bad_request", "invalid repo_id")
			return
		}
		found := repos[:0]
		for _, r := range repos {
			if r.ID.Valid && uuid.UUID(r.ID.Bytes) == rid {
				found = append(found, r)
			}
		}
		if len(found) == 0 {
			httpx.Error(c, http.StatusNotFound, "not_found", "repository not linked to this project")
			return
		}
		repos = found
	}

	ctx, cancel := context.WithTimeout(c.Request.Context(), 2*time.Minute)
	defer cancel()

	results := make([]gin.H, 0, len(repos))
	for _, r := range repos {
		cli, cerr := s.ClientFor(ctx, r)
		if cerr != nil {
			results = append(results, gin.H{"repo": r.Owner + "/" + r.Name, "error": cerr.Error()})
			continue
		}
		res := s.importRepo(ctx, cli, r)
		res["repo"] = r.Owner + "/" + r.Name
		results = append(results, res)
	}
	c.JSON(http.StatusOK, gin.H{"results": results})
}

// importRepo pulls issues and PRs for one linked repo. Errors are recorded
// per repo so one bad repo does not sink the whole import.
func (s *Service) importRepo(ctx context.Context, cli Provider, repo db.Repository) gin.H {
	res := gin.H{"issues": gin.H{"created": 0, "updated": 0},
		"prs": gin.H{"created": 0, "updated": 0}}

	ghIssues, err := cli.ListIssuesAll(ctx, repo.InstallationID, repo.Owner, repo.Name)
	if err != nil {
		res["error"] = "issues: " + err.Error()
		return res
	}
	prs, err := cli.ListPRsAll(ctx, repo.InstallationID, repo.Owner, repo.Name)
	if err != nil {
		res["error"] = "pull_requests: " + err.Error()
		return res
	}
	res["truncated"] = len(ghIssues) >= maxImportPages*100 || len(prs) >= maxImportPages*100

	sort.Slice(ghIssues, func(i, j int) bool { return ghIssues[i].Number < ghIssues[j].Number })
	sort.Slice(prs, func(i, j int) bool { return prs[i].Number < prs[j].Number })

	for _, gi := range ghIssues {
		item := importItem{
			kind: "issue", number: gi.Number, title: gi.Title, body: gi.Body,
			state: gi.State, url: gi.HTMLURL, nodeID: gi.NodeID,
			status: issueStatus(gi.State),
			author: gi.User.Login, avatarURL: gi.User.AvatarURL,
			updatedAt: gi.UpdatedAt,
		}
		id, created, _, err := s.upsertGitHub(ctx, repo, item)
		if err != nil {
			s.log.Warn("import issue", zap.Int("number", gi.Number), zap.Error(err))
			continue
		}
		s.linkGitHubLabels(ctx, repo.ProjectID, id, gi.Labels)
		bump(res["issues"], created)
	}
	for _, pr := range prs {
		state := pr.State
		if pr.MergedAt != nil {
			state = "merged"
		}
		item := importItem{
			kind: "pr", number: pr.Number, title: pr.Title, body: pr.Body,
			state: state, url: pr.HTMLURL, nodeID: pr.NodeID,
			status: prStatus(pr.State, pr.MergedAt != nil, pr.Draft),
			author: pr.User.Login, avatarURL: pr.User.AvatarURL,
			updatedAt: pr.UpdatedAt,
		}
		_, created, _, err := s.upsertGitHub(ctx, repo, item)
		if err != nil {
			s.log.Warn("import pr", zap.Int("number", pr.Number), zap.Error(err))
			continue
		}
		bump(res["prs"], created)
	}
	return res
}

func bump(counts any, created bool) {
	m := counts.(gin.H)
	if created {
		m["created"] = m["created"].(int) + 1
	} else {
		m["updated"] = m["updated"].(int) + 1
	}
}

// --- mirror reconcile ---

// reconcileEvery bounds how stale a mirrored issue/PR can get when its
// webhook never lands: the record-then-async-dispatch path drops events
// that arrive during a deploy or hit a transient error, and GitHub does
// not redeliver on its own. The sweep re-pulls each linked repo's recent
// activity through the same upsert path the webhook handlers use.
const reconcileEvery = 10 * time.Minute

// StartReconcile runs a pass at boot — events lost while the process was
// down heal on the spot — then every reconcileEvery. Each pass is guarded:
// pgx panics on a closed pool (tests shut pools while this still runs).
func (s *Service) StartReconcile(ctx context.Context) {
	sweep := func() {
		defer func() {
			if r := recover(); r != nil {
				s.log.Warn("github reconcile aborted", zap.Any("panic", r))
			}
		}()
		s.ReconcileAll(ctx)
	}
	sweep()
	t := time.NewTicker(reconcileEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			sweep()
		}
	}
}

// ReconcileAll refreshes every mirrored issue/PR from live repo state.
// It runs apart from webhook dispatch: network latency must never starve
// fresher live events. Mirror writes carry GitHub's own updated_at and the
// SQL update is compare-and-set, so an older sweep snapshot cannot overwrite
// a newer webhook even when both race the same row.
func (s *Service) ReconcileAll(ctx context.Context) {
	s.reconcileMu.Lock()
	defer s.reconcileMu.Unlock()
	repos, err := s.q.ListAllRepos(ctx)
	if err != nil {
		s.log.Warn("reconcile repos", zap.Error(err))
		return
	}
	for _, r := range repos {
		cli, err := s.ClientFor(ctx, r)
		if err != nil {
			continue // provider not configured on this instance
		}
		s.reconcileRepo(ctx, cli, r)
	}
}

// reconcileRepo re-upserts a repo's recently-touched issues and PRs. Only
// rows that actually moved get written and broadcast — a sweep must not
// churn updated_at or spam clients over untouched mirrors.
func (s *Service) reconcileRepo(ctx context.Context, cli Provider, repo db.Repository) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	full := repo.Owner + "/" + repo.Name
	ghIssues, err := cli.ListIssuesRecently(ctx, repo.InstallationID, repo.Owner, repo.Name)
	if err != nil {
		s.log.Warn("reconcile issues", zap.String("repo", full), zap.Error(err))
	}
	for _, gi := range ghIssues {
		s.reconcileItem(ctx, repo, importItem{
			kind: "issue", number: gi.Number, title: gi.Title, body: gi.Body,
			state: gi.State, url: gi.HTMLURL, nodeID: gi.NodeID,
			status: issueStatus(gi.State),
			author: gi.User.Login, avatarURL: gi.User.AvatarURL,
			updatedAt: gi.UpdatedAt,
		})
	}
	prs, err := cli.ListPRsRecently(ctx, repo.InstallationID, repo.Owner, repo.Name)
	if err != nil {
		s.log.Warn("reconcile prs", zap.String("repo", full), zap.Error(err))
	}
	for _, pr := range prs {
		state := pr.State
		if pr.MergedAt != nil {
			state = "merged"
		}
		s.reconcileItem(ctx, repo, importItem{
			kind: "pr", number: pr.Number, title: pr.Title, body: pr.Body,
			state: state, url: pr.HTMLURL, nodeID: pr.NodeID,
			status: prStatus(pr.State, pr.MergedAt != nil, pr.Draft),
			author: pr.User.Login, avatarURL: pr.User.AvatarURL,
			updatedAt: pr.UpdatedAt,
		})
	}
}

func (s *Service) reconcileItem(ctx context.Context, repo db.Repository, item importItem) {
	id, created, changed, err := s.upsertGitHub(ctx, repo, item)
	if err != nil {
		s.log.Warn("reconcile mirror",
			zap.String("repo", repo.Owner+"/"+repo.Name),
			zap.Int("number", item.number), zap.Error(err))
		return
	}
	if created {
		s.ghActivity(ctx, id, "github_mirrored",
			fmt.Sprintf(`{"repo":"%s","number":%d,"state":%q,"kind":%q,"source":"reconcile"}`,
				repo.Owner+"/"+repo.Name, item.number, item.state, item.kind))
	}
	if changed {
		s.publishIssue(repo.ProjectID, id, created)
	}
}

// linkGitHubLabels ensures each GitHub label exists as a project label and
// links it to the issue. Relay-side labels the user added are never removed;
// GitHub-side removals do not propagate.
func (s *Service) linkGitHubLabels(ctx context.Context, projectID, issueID pgtype.UUID, labels []struct {
	Name  string `json:"name"`
	Color string `json:"color"`
}) {
	for _, l := range labels {
		name := strings.TrimSpace(l.Name)
		if name == "" {
			continue
		}
		color := "#" + l.Color
		if len(l.Color) != 6 {
			color = "#6b7280"
		}
		_ = s.q.InsertLabelIfMissing(ctx, db.InsertLabelIfMissingParams{
			ProjectID: projectID, Name: name, Color: color,
		})
		lab, err := s.q.GetLabelByName(ctx, db.GetLabelByNameParams{
			ProjectID: projectID, Name: name,
		})
		if err != nil {
			continue
		}
		_ = s.q.LinkIssueLabel(ctx, db.LinkIssueLabelParams{
			IssueID: issueID, LabelID: lab.ID,
		})
	}
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// --- gates ---

func project(c *gin.Context) db.GetProjectByIDRow {
	v, _ := c.Get("relay.project")
	p, _ := v.(db.GetProjectByIDRow)
	return p
}

func (s *Service) userWorkspaceRole(c *gin.Context, wsID pgtype.UUID) (string, bool) {
	uid := auth.CurrentUser(c).ID
	if !uid.Valid {
		return "", false
	}
	role, err := s.q.GetWorkspaceRole(c.Request.Context(), db.GetWorkspaceRoleParams{
		WorkspaceID: wsID, UserID: uid,
	})
	return role, err == nil
}

func (s *Service) adminOnly(c *gin.Context) {
	// app registration is a deployment-level decision: the app row is a
	// singleton shared by every workspace, so managing it requires admin
	// of the FIRST workspace — the deployment operator's. Any-workspace
	// admin would let any tenant hijack or delete the shared app on a
	// multi-user instance. Single-workspace self-hosts collapse to the
	// same rule: the only workspace is the first one.
	uid := auth.CurrentUser(c).ID
	var ok bool
	err := s.pool.QueryRow(c.Request.Context(),
		`select exists(select 1 from workspace_members wm
			where wm.user_id=$1 and wm.role in ('owner','admin')
			  and wm.workspace_id = (select id from workspaces order by created_at limit 1))`,
		uid).Scan(&ok)
	if err != nil || !ok {
		httpx.Error(c, http.StatusForbidden, "forbidden", "deployment admin required")
		c.Abort()
		return
	}
	c.Next()
}

func (s *Service) memberOnly(c *gin.Context) {
	wsID, ok := httpx.PathUUID(c, "id")
	if !ok {
		c.Abort()
		return
	}
	role, ok := s.userWorkspaceRole(c, wsID)
	if !ok || role == "" {
		httpx.Error(c, http.StatusForbidden, "forbidden", "workspace membership required")
		c.Abort()
		return
	}
	c.Next()
}

// wsAdminOnly is memberOnly plus the owner/admin role — for workspace-level
// mutations like claiming a GitHub installation.
func (s *Service) wsAdminOnly(c *gin.Context) {
	wsID, ok := httpx.PathUUID(c, "id")
	if !ok {
		c.Abort()
		return
	}
	role, ok := s.userWorkspaceRole(c, wsID)
	if !ok || (role != "owner" && role != "admin") {
		httpx.Error(c, http.StatusForbidden, "forbidden", "workspace admin required")
		c.Abort()
		return
	}
	c.Next()
}

// projectMemberOnly resolves the project and requires workspace membership.
func (s *Service) projectGate(c *gin.Context, admin bool) {
	pid, ok := httpx.PathUUID(c, "id")
	if !ok {
		c.Abort()
		return
	}
	p, err := s.q.GetProjectByID(c.Request.Context(), pid)
	if err != nil {
		httpx.Error(c, http.StatusNotFound, "not_found", "project not found")
		c.Abort()
		return
	}
	role, ok := s.userWorkspaceRole(c, p.WorkspaceID)
	if !ok || role == "" || (admin && role != "owner" && role != "admin") {
		httpx.Error(c, http.StatusForbidden, "forbidden", "insufficient workspace role")
		c.Abort()
		return
	}
	c.Set("relay.project", p)
	c.Next()
}

func (s *Service) projectMemberOnly(c *gin.Context) { s.projectGate(c, false) }
func (s *Service) projectAdminOnly(c *gin.Context)  { s.projectGate(c, true) }

// --- repo file browsing (feeds chat file mentions) ---

// repoForQuery resolves ?repo=owner/name against the project's linked repos.
func (s *Service) repoForQuery(c *gin.Context) (db.Repository, bool) {
	var zero db.Repository
	p := c.MustGet("relay.project").(db.GetProjectByIDRow)
	full := c.Query("repo")
	if full == "" {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "repo=owner/name required")
		return zero, false
	}
	repos, err := s.q.ListProjectRepos(c.Request.Context(), p.ID)
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return zero, false
	}
	for _, r := range repos {
		if r.Owner+"/"+r.Name == full {
			return r, true
		}
	}
	httpx.Error(c, http.StatusNotFound, "not_found", "repo not linked to this project")
	return zero, false
}

func (s *Service) handleRepoTree(c *gin.Context) {
	repo, ok := s.repoForQuery(c)
	if !ok {
		return
	}
	client, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusServiceUnavailable, "provider_unavailable", "source-control provider not configured")
		return
	}
	tree, truncated, err := client.RepoTree(c.Request.Context(),
		repo.InstallationID, repo.Owner, repo.Name, repo.DefaultBranch)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", "tree fetch failed")
		return
	}
	type entry struct {
		Path string `json:"path"`
		Dir  bool   `json:"dir"`
	}
	out := make([]entry, 0, len(tree))
	for _, t := range tree {
		out = append(out, entry{Path: t.Path, Dir: t.Type == "tree"})
		if len(out) >= 5000 {
			truncated = true
			break
		}
	}
	c.JSON(http.StatusOK, gin.H{"entries": out, "truncated": truncated,
		"repo": repo.Owner + "/" + repo.Name, "branch": repo.DefaultBranch})
}

func (s *Service) handleRepoFile(c *gin.Context) {
	repo, ok := s.repoForQuery(c)
	if !ok {
		return
	}
	path := c.Query("path")
	if path == "" || strings.Contains(path, "..") {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "path required")
		return
	}
	client, err := s.ClientFor(c.Request.Context(), repo)
	if err != nil {
		httpx.Error(c, http.StatusServiceUnavailable, "provider_unavailable", "source-control provider not configured")
		return
	}
	content, size, err := client.RepoFile(c.Request.Context(),
		repo.InstallationID, repo.Owner, repo.Name, path, repo.DefaultBranch)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "github_error", "file fetch failed")
		return
	}
	c.JSON(http.StatusOK, gin.H{"path": path, "content": content, "size": size,
		"repo": repo.Owner + "/" + repo.Name})
}
