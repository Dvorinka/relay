package github

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"go.uber.org/zap"

	"github.com/Dvorinka/relay/internal/db"
	"github.com/Dvorinka/relay/internal/httpx"
)

const (
	providerGitHub    = "github"
	providerGitLab    = "gitlab"
	providerBitbucket = "bitbucket"

	maxMirroredTitleRunes = 500
)

func validGitProvider(p string) bool {
	return p == providerGitLab || p == providerBitbucket
}

func defaultProviderBaseURL(provider string) string {
	switch provider {
	case providerGitLab:
		return defaultGitLabAPIBase
	case providerBitbucket:
		return defaultBitbucketAPIBase
	default:
		return defaultAPIBase
	}
}

func validHTTPBaseURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return false
	}
	return u.Scheme == "https" || u.Scheme == "http"
}

// providerWebURL derives the browser URL for a linked repository from its
// provider and API base URL.
func providerWebURL(provider, baseURL, owner, name string) string {
	switch provider {
	case providerGitLab:
		base := strings.TrimSuffix(strings.TrimSpace(baseURL), "/")
		if base == "" {
			base = defaultGitLabAPIBase
		}
		base = strings.TrimSuffix(base, "/api/v4")
		return base + "/" + owner + "/" + name
	case providerBitbucket:
		base := strings.TrimSuffix(strings.TrimSpace(baseURL), "/")
		if base == "" || base == defaultBitbucketAPIBase {
			return "https://bitbucket.org/" + owner + "/" + name
		}
		base = strings.TrimSuffix(base, "/2.0")
		return base + "/" + owner + "/" + name
	default:
		return "https://github.com/" + owner + "/" + name
	}
}

// mirrorTitle guarantees a mirrored external issue/PR title satisfies
// issues_title_check (1..500 non-whitespace characters) without burning
// issue numbers on repeated reconcile failures.
func mirrorTitle(raw, kind string, number int) string {
	t := strings.TrimSpace(raw)
	if t == "" {
		if kind == "pr" {
			return fmt.Sprintf("PR #%d", number)
		}
		return fmt.Sprintf("Issue #%d", number)
	}
	if utf8.RuneCountInString(t) <= maxMirroredTitleRunes {
		return t
	}
	runes := []rune(t)
	return strings.TrimSpace(string(runes[:maxMirroredTitleRunes-3])) + "..."
}

type providerConfig struct {
	baseURL  string
	token    string
	source   string // "db" | "env" | "none"
	enabled  bool
	hasToken bool
}

func (s *Service) resolveProviderConfig(ctx context.Context, provider string) providerConfig {
	defBase := defaultProviderBaseURL(provider)
	row, err := s.q.GetGitProviderSetting(ctx, provider)
	if err == nil {
		base := strings.TrimSpace(row.BaseUrl)
		if base == "" {
			base = defBase
		}
		cfg := providerConfig{
			baseURL:  base,
			source:   "db",
			enabled:  row.Enabled,
			hasToken: len(row.TokenEnc) > 0,
		}
		if len(row.TokenEnc) > 0 {
			if plain, oerr := open(row.TokenEnc, s.cfg.AuthSecret); oerr == nil {
				cfg.token = string(plain)
			} else {
				cfg.hasToken = false
				s.log.Warn("stored git provider token undecryptable",
					zap.String("provider", provider), zap.Error(oerr))
			}
		}
		return cfg
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		s.log.Warn("read git provider setting", zap.String("provider", provider), zap.Error(err))
	}
	switch provider {
	case providerGitLab:
		base := strings.TrimSpace(s.cfg.GitLabBaseURL)
		if base == "" {
			base = defBase
		}
		if s.cfg.GitLabToken != "" {
			return providerConfig{baseURL: base, token: s.cfg.GitLabToken, source: "env", enabled: true, hasToken: true}
		}
		return providerConfig{baseURL: base, source: "none"}
	case providerBitbucket:
		base := strings.TrimSpace(s.cfg.BitbucketBaseURL)
		if base == "" {
			base = defBase
		}
		if s.cfg.BitbucketToken != "" {
			return providerConfig{baseURL: base, token: s.cfg.BitbucketToken, source: "env", enabled: true, hasToken: true}
		}
		return providerConfig{baseURL: base, source: "none"}
	default:
		return providerConfig{baseURL: defBase, source: "none"}
	}
}

func (s *Service) newPATProvider(provider, baseURL, token string) (Provider, error) {
	switch provider {
	case providerGitLab:
		return NewGitLabClient(token, baseURL), nil
	case providerBitbucket:
		return NewBitbucketClient(token, baseURL), nil
	default:
		return nil, fmt.Errorf("provider %q not implemented", provider)
	}
}

func (s *Service) providerSettingJSON(provider string, cfg providerConfig) gin.H {
	return gin.H{
		"provider":   provider,
		"configured": cfg.enabled && cfg.token != "",
		"enabled":    cfg.enabled,
		"source":     cfg.source,
		"base_url":   cfg.baseURL,
		"has_token":  cfg.hasToken,
	}
}

func (s *Service) handleListProviders(c *gin.Context) {
	ctx := c.Request.Context()
	out := make([]gin.H, 0, 2)
	for _, p := range []string{providerGitLab, providerBitbucket} {
		out = append(out, s.providerSettingJSON(p, s.resolveProviderConfig(ctx, p)))
	}
	c.JSON(http.StatusOK, gin.H{"providers": out})
}

func (s *Service) handlePutProvider(c *gin.Context) {
	provider := strings.ToLower(strings.TrimSpace(c.Param("provider")))
	if !validGitProvider(provider) {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "provider must be gitlab or bitbucket")
		return
	}
	var req struct {
		BaseURL    string `json:"base_url"`
		Token      string `json:"token"`
		Enabled    *bool  `json:"enabled"`
		ClearToken bool   `json:"clear_token"`
	}
	if !httpx.BindJSON(c, &req) {
		return
	}
	baseURL := strings.TrimRight(strings.TrimSpace(req.BaseURL), "/")
	if baseURL != "" && !validHTTPBaseURL(baseURL) {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "base_url must be an http or https URL")
		return
	}
	if baseURL == "" {
		baseURL = defaultProviderBaseURL(provider)
	}
	var sealed []byte
	tok := strings.TrimSpace(req.Token)
	if tok != "" {
		var err error
		sealed, err = seal([]byte(tok), s.cfg.AuthSecret)
		if err != nil {
			s.log.Error("seal git provider token", zap.String("provider", provider), zap.Error(err))
			httpx.Error(c, http.StatusInternalServerError, "internal", "could not encrypt token")
			return
		}
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	ctx := c.Request.Context()
	if _, err := s.q.UpsertGitProviderSetting(ctx, db.UpsertGitProviderSettingParams{
		Provider: provider,
		BaseUrl:  baseURL,
		TokenEnc: sealed,
		Enabled:  enabled,
	}); err != nil {
		s.log.Error("upsert git provider setting", zap.String("provider", provider), zap.Error(err))
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	if req.ClearToken && tok == "" {
		if err := s.q.ClearGitProviderToken(ctx, provider); err != nil {
			s.log.Error("clear git provider token", zap.String("provider", provider), zap.Error(err))
			httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
			return
		}
	}
	c.JSON(http.StatusOK, gin.H{"provider": s.providerSettingJSON(provider, s.resolveProviderConfig(ctx, provider))})
}

func (s *Service) handleDeleteProvider(c *gin.Context) {
	provider := strings.ToLower(strings.TrimSpace(c.Param("provider")))
	if !validGitProvider(provider) {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "provider must be gitlab or bitbucket")
		return
	}
	if err := s.q.DeleteGitProviderSetting(c.Request.Context(), provider); err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	c.Status(http.StatusNoContent)
}

func (s *Service) handleTestProvider(c *gin.Context) {
	provider := strings.ToLower(strings.TrimSpace(c.Param("provider")))
	if !validGitProvider(provider) {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "provider must be gitlab or bitbucket")
		return
	}
	var req struct {
		BaseURL string `json:"base_url"`
		Token   string `json:"token"`
	}
	if c.Request.ContentLength > 0 {
		if !httpx.BindJSON(c, &req) {
			return
		}
	}
	saved := s.resolveProviderConfig(c.Request.Context(), provider)
	baseURL := strings.TrimRight(strings.TrimSpace(req.BaseURL), "/")
	if baseURL == "" {
		baseURL = saved.baseURL
	}
	if !validHTTPBaseURL(baseURL) {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "base_url must be an http or https URL")
		return
	}
	tok := strings.TrimSpace(req.Token)
	if tok == "" {
		tok = saved.token
	}
	if tok == "" {
		httpx.Error(c, http.StatusBadRequest, "not_registered", "no token configured for "+provider)
		return
	}
	cli, err := s.newPATProvider(provider, baseURL, tok)
	if err != nil {
		httpx.Error(c, http.StatusBadRequest, "bad_request", err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 10*time.Second)
	defer cancel()
	repos, err := cli.ListViewerRepos(ctx)
	if err != nil {
		httpx.Error(c, http.StatusBadGateway, "provider_error", err.Error())
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "repos": len(repos)})
}

// repoJSON serializes a linked repository with a provider-accurate web URL.
func (s *Service) repoJSON(ctx context.Context, r db.Repository) gin.H {
	provider := r.Provider
	if provider == "" {
		provider = providerGitHub
	}
	baseURL := ""
	if validGitProvider(provider) {
		baseURL = s.resolveProviderConfig(ctx, provider).baseURL
	}
	return gin.H{
		"id": r.ID, "owner": r.Owner, "name": r.Name,
		"full_name": r.Owner + "/" + r.Name, "default_branch": r.DefaultBranch,
		"installation_id": r.InstallationID, "provider": provider,
		"url": providerWebURL(provider, baseURL, r.Owner, r.Name),
	}
}

// ensureZeroInstallation ensures the synthetic installation_id=0 row exists for
// PAT-backed providers inside wsID.
func (s *Service) ensureZeroInstallation(ctx context.Context, wsID pgtype.UUID) error {
	_, err := s.q.UpsertInstallation(ctx, db.UpsertInstallationParams{
		WorkspaceID: wsID, InstallationID: 0,
		AccountLogin: "(token)", AccountType: "Token",
	})
	return err
}
