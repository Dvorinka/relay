package main

// Error reporting to the self-hosted Rustrak instance (Sentry protocol).
// SENTRY_DSN unset keeps the SDK a no-op, so local runs need no config.

import (
	"os"
	"time"

	"github.com/getsentry/sentry-go"
	"go.uber.org/zap"
)

// initSentry installs the global Sentry hub and returns the flush function the
// process should defer. Errors only: tracing is not wired here.
func initSentry(log *zap.Logger) func() {
	dsn := os.Getenv("SENTRY_DSN")
	if dsn == "" {
		return func() {}
	}
	env := os.Getenv("SENTRY_ENVIRONMENT")
	if env == "" {
		env = "production"
	}
	if err := sentry.Init(sentry.ClientOptions{
		Dsn:              dsn,
		Environment:      env,
		Release:          os.Getenv("SENTRY_RELEASE"),
		SendDefaultPII:   false,
		AttachStacktrace: true,
	}); err != nil {
		log.Warn("sentry init failed; error reporting disabled", zap.Error(err))
		return func() {}
	}
	log.Info("sentry error reporting enabled", zap.String("environment", env))
	return func() { sentry.Flush(3 * time.Second) }
}
