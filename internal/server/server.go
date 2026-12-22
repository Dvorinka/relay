// Package server wires the Gin router: REST under /api, the SPA static
// bundle, and (in later phases) SSE and MCP endpoints.
package server

import (
	"context"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/Dvorinka/relay/internal/agentdoc"
	"github.com/Dvorinka/relay/internal/agents"
	"github.com/Dvorinka/relay/internal/attachments"
	"github.com/Dvorinka/relay/internal/auth"
	"github.com/Dvorinka/relay/internal/avatars"
	"github.com/Dvorinka/relay/internal/briefs"
	"github.com/Dvorinka/relay/internal/config"
	"github.com/Dvorinka/relay/internal/conversations"
	"github.com/Dvorinka/relay/internal/db"
	"github.com/Dvorinka/relay/internal/events"
	"github.com/Dvorinka/relay/internal/github"
	"github.com/Dvorinka/relay/internal/httpx"
	"github.com/Dvorinka/relay/internal/ideas"
	"github.com/Dvorinka/relay/internal/issues"
	"github.com/Dvorinka/relay/internal/journal"
	"github.com/Dvorinka/relay/internal/mail"
	"github.com/Dvorinka/relay/internal/mailer"
	"github.com/Dvorinka/relay/internal/mcpserver"
	"github.com/Dvorinka/relay/internal/projects"
	"github.com/Dvorinka/relay/internal/push"
	"github.com/Dvorinka/relay/internal/realtime"
	"github.com/Dvorinka/relay/internal/reminders"
	"github.com/Dvorinka/relay/internal/reviews"
	"github.com/Dvorinka/relay/internal/saved"
	"github.com/Dvorinka/relay/internal/search"
	"github.com/Dvorinka/relay/internal/storage"
	"github.com/Dvorinka/relay/internal/todos"
	"github.com/Dvorinka/relay/internal/unfurl"
	"github.com/Dvorinka/relay/internal/webhooks"
	"github.com/Dvorinka/relay/internal/workspaces"
	"github.com/getsentry/sentry-go/gin"
	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.uber.org/zap"
)

func New(cfg config.Config, log *zap.Logger, pool *pgxpool.Pool, version string) http.Handler {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.Use(gin.Recovery(), sentrygin.New(sentrygin.Options{Repanic: true}), securityHeaders(), accessLog(log))

	store, err := storage.New(cfg.StorageEndpoint, cfg.StoragePublicEndpoint, cfg.StorageRegion,
		cfg.StorageAccessKey, cfg.StorageSecretKey, cfg.StorageBucket, cfg.StoragePresignTTL)
	if err != nil {
		// attachments degrade to 503 rather than taking the API down
		log.Error("storage init failed; attachments disabled", zap.Error(err))
	}
	if store != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		if err := store.EnsureBucket(ctx); err != nil {
			log.Error("storage bucket check failed", zap.Error(err))
		}
		cancel()
	}

	mailSvc := mailer.NewService(cfg, log, pool)
	// Auth mail: Resend-first chain on hosted (relay-hst sets only
	// RESEND_API_KEY); elsewhere the SMTP service covers in-app DB
	// settings with env fallback, logging when nothing is configured.
	authMailer := auth.Mailer(mailSvc)
	if cfg.ResendAPIKey != "" {
		authMailer = mail.New(cfg, log)
	}
	authSvc := auth.NewService(cfg, log, pool, authMailer)
	wsSvc := workspaces.NewService(log, pool)
	projSvc := projects.NewService(log, pool)
	convSvc := conversations.NewService(log, pool)
	attSvc := attachments.NewService(log, pool, store, cfg)
	issueSvc := issues.NewService(log, pool)
	agentSvc := agents.NewService(log, pool)
	ghSvc := github.NewService(cfg, log, pool)
	issueSvc.GH = ghSvc
	todoSvc := todos.NewService(log, pool)
	reviewSvc := reviews.NewService(log, pool)
	journalSvc := journal.NewService(pool)
	todoSvc.Journal = journalSvc
	reviewSvc.Journal = journalSvc
	reviewSvc.GH = ghSvc
	avSvc := avatars.NewService(log, pool, store, cfg.Limited)
	hub := events.New()
	projSvc.Bus = hub
	attSvc.Bus = hub
	avSvc.Bus = hub
	convSvc.Bus = hub
	issueSvc.Bus = hub
	todoSvc.Bus = hub
	reviewSvc.Bus = hub
	agentSvc.Bus = hub
	ghSvc.Bus = hub
	journalSvc.Bus = hub
	ghSvc.Store = store
	// Auto-file: marked messages ("bug:", "enhancement:", …) on repo-linked
	// projects become GitHub issues mirrored back onto the board.
	ghSvc.WatchMessages()
	// Mirror reconcile: webhooks are at-most-once — a delivery lost to a
	// deploy or transient error leaves a mirrored issue/PR stale forever.
	// The sweep re-pulls recent repo activity and self-heals drift.
	go ghSvc.StartReconcile(context.Background())
	rtSvc := realtime.NewService(hub, pool)
	searchSvc := search.NewService(pool)
	hookSvc := webhooks.NewService(log, pool, cfg.PublicURL)
	hookSvc.Bus = hub
	hookSvc.Store = store
	hookSvc.MaxUpload = cfg.EffectiveUploadMiB() << 20
	hookSvc.Limited = cfg.Limited
	pushSvc := push.NewService(log, pool, cfg)
	briefSvc := briefs.NewService(log, pool)
	ideaSvc := ideas.NewService(log, pool)
	ideaSvc.Bus = hub
	savedSvc := saved.NewService(log, pool)
	remSvc := reminders.NewService(log, pool)
	remSvc.Bus = hub
	remSvc.Push = pushSvc
	unfurlSvc := unfurl.NewService(log, pool)
	convSvc.Push = pushSvc
	hookSvc.Start(context.Background(), hub)
	mailSvc.Start(context.Background(), hub)
	go remSvc.Start(context.Background())
	go convSvc.StartScheduledSweep(context.Background())
	go pushSvc.StartDigestSweep(context.Background())
	// Janitor: expired threads and abandoned staged attachments were only
	// swept lazily on read paths. Run a first pass at boot — downtime may
	// have stranded both — then every ten minutes. Guarded: pgx panics on a
	// closed pool (tests shut pools while this goroutine still runs).
	go func() {
		sweep := func() {
			defer func() {
				if r := recover(); r != nil {
					log.Warn("janitor sweep aborted", zap.Any("panic", r))
				}
			}()
			convSvc.SweepExpired(context.Background())
			attSvc.SweepOrphans(context.Background())
		}
		sweep()
		t := time.NewTicker(10 * time.Minute)
		defer t.Stop()
		for range t.C {
			sweep()
		}
	}()
	mcpHandler := mcpserver.New(db.New(pool), store, cfg.EffectiveUploadMiB()<<20, cfg.Limited, log, ghSvc, hub, pushSvc, journalSvc, version)

	api := r.Group("/api", corsForTokenClients())
	// Gin 404s unmatched methods before group middleware — handle CORS
	// preflights explicitly.
	api.OPTIONS("/*path", func(c *gin.Context) {
		c.Status(http.StatusNoContent)
	})
	api.GET("/health", func(c *gin.Context) {
		if err := pool.Ping(c.Request.Context()); err != nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{
				"error": gin.H{"code": "db_unreachable", "message": "postgres ping failed"},
			})
			return
		}
		limits := gin.H{"uploads": !cfg.Limited}
		if !cfg.Limited {
			limits["upload_mib"] = cfg.EffectiveUploadMiB()
		}
		c.JSON(http.StatusOK, gin.H{
			"status": "ok", "version": version,
			// Limited-tier marker: clients surface the free-instance notice
			// and that the hosted tier stores no files.
			"limited": cfg.Limited,
			"limits":  limits,
		})
	})
	// The agent onboarding guide, embedded in the binary — public like the
	// health check so a fresh agent (or a human) can read it before any
	// auth exists. Same document the get_guide MCP tool returns.
	api.GET("/agent-guide", func(c *gin.Context) {
		c.Data(http.StatusOK, "text/markdown; charset=utf-8", []byte(agentdoc.Guide))
	})

	authSvc.RegisterRoutes(api)
	priv := api.Group("", authSvc.RequireAuth)
	wsSvc.RegisterRoutes(priv)
	projSvc.RegisterRoutes(priv)
	convSvc.RegisterRoutes(priv)
	attSvc.RegisterRoutes(priv)
	issueSvc.RegisterRoutes(priv)
	agentSvc.RegisterRoutes(priv)
	agentSvc.RegisterPublicRoutes(api)
	ghSvc.RegisterRoutes(priv, api)
	todoSvc.RegisterRoutes(priv)
	reviewSvc.RegisterRoutes(priv)
	journalSvc.RegisterRoutes(priv)
	hookSvc.RegisterRoutes(priv, api)
	avSvc.RegisterRoutes(priv)
	rtSvc.RegisterRoutes(priv)
	rtSvc.RegisterAgentRoutes(api)
	attSvc.RegisterAgentRoutes(api)
	searchSvc.RegisterRoutes(priv)
	pushSvc.RegisterRoutes(priv)
	briefSvc.RegisterRoutes(priv)
	ideaSvc.RegisterRoutes(priv)
	savedSvc.RegisterRoutes(priv)
	remSvc.RegisterRoutes(priv)
	unfurlSvc.RegisterRoutes(priv)
	mailSvc.RegisterRoutes(priv)

	// external agents: bearer-token MCP, not session cookies
	// Any — streamable HTTP is more than POST: GET opens the server's
	// listen stream, DELETE terminates the session, HEAD probes. Routing
	// only POST let those fall to NoRoute as 404s, which MCP clients can
	// read as a dead transport. The mcp-go handler dispatches per method
	// and 404s what it doesn't support — the spec-correct surface.
	r.Any("/mcp", mcpHandler)

	mountStatic(r, cfg.StaticDir)
	return r
}

// securityHeaders sets baseline headers on every response. img-src allows
// https: so presigned storage URLs on any host render; style-src keeps
// 'unsafe-inline' because UI libs set element styles directly.
func securityHeaders() gin.HandlerFunc {
	return func(c *gin.Context) {
		h := c.Writer.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		h.Set("Content-Security-Policy",
			"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "+
				"img-src 'self' data: blob: https:; connect-src 'self' http: https:; font-src 'self'; "+
				"object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
		c.Next()
	}
}

// corsForTokenClients lets browser clients hosted off-origin (the offline/
// local-mode SPA) call the API. "*" is safe because cross-origin requests
// authenticate via Authorization bearer, not ambient cookies - browsers do
// not attach cookies without credentials:include.
func corsForTokenClients() gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.GetHeader("Origin") == "" {
			c.Next()
			return
		}
		h := c.Writer.Header()
		h.Set("Access-Control-Allow-Origin", "*")
		h.Set("Vary", "Origin")
		h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
		h.Set("Access-Control-Max-Age", "600")
		if c.Request.Method == http.MethodOptions {
			c.AbortWithStatus(http.StatusNoContent)
			return
		}
		c.Next()
	}
}

// mountStatic serves the built SPA from dir when it exists; API routes win,
// everything else falls back to index.html for client-side routing.
func mountStatic(r *gin.Engine, dir string) {
	index := filepath.Join(dir, "index.html")
	if _, err := os.Stat(index); err != nil {
		return // no bundle (dev mode serves the SPA via Vite)
	}
	// Hashed assets are immutable — a year of cache is safe. Everything else
	// (index.html fallbacks) must revalidate so a deploy can't leave clients
	// on a stale bundle.
	r.Use(func(c *gin.Context) {
		if strings.HasPrefix(c.Request.URL.Path, "/assets/") {
			c.Header("Cache-Control", "public, max-age=31536000, immutable")
		}
		c.Next()
	})
	r.Static("/assets", filepath.Join(dir, "assets"))
	r.StaticFile("/favicon.svg", filepath.Join(dir, "favicon.svg"))
	r.NoRoute(func(c *gin.Context) {
		c.Header("Cache-Control", "no-cache")
		name := path.Clean("/" + c.Request.URL.Path)
		// API misses must answer 404 JSON — falling through to index.html
		// returns 200 + the SPA shell, which API clients read as success.
		if name == "/api" || name == "/mcp" || strings.HasPrefix(name, "/api/") || strings.HasPrefix(name, "/mcp/") {
			httpx.Error(c, http.StatusNotFound, "not_found", "unknown route")
			return
		}
		if info, err := os.Stat(filepath.Join(dir, name)); err == nil && info.Mode().IsRegular() {
			c.File(filepath.Join(dir, name))
			return
		}
		c.File(index)
	})
}

func accessLog(log *zap.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		start := time.Now()
		c.Next()
		status := c.Writer.Status()
		p := c.Request.URL.Path
		fields := []zap.Field{
			zap.String("method", c.Request.Method),
			zap.String("path", p),
			zap.Int("status", status),
			zap.Duration("dur", time.Since(start)),
		}
		if status < 400 && (p == "/api/health" || strings.HasSuffix(p, "/presence/viewing")) {
			log.Debug("http", fields...)
			return
		}
		log.Info("http", fields...)
	}
}
