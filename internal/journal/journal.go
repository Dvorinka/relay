// Package journal exposes the append-only per-project work log. MCP tools
// and domain services write entries; project members read them over REST.
package journal

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Dvorinka/relay/internal/auth"
	"github.com/Dvorinka/relay/internal/db"
	"github.com/Dvorinka/relay/internal/events"
	"github.com/Dvorinka/relay/internal/httpx"
)

const (
	KindNote            = "note"
	KindWorkStarted     = "work_started"
	KindWorkFinished    = "work_finished"
	KindReviewSubmitted = "review_submitted"
	KindReviewResolved  = "review_resolved"
	KindTodoDone        = "todo_done"
	maxBodyRunes        = 1000
)

var kinds = map[string]bool{
	KindNote: true, KindWorkStarted: true, KindWorkFinished: true,
	KindReviewSubmitted: true, KindReviewResolved: true, KindTodoDone: true,
}

type Service struct {
	q   *db.Queries
	Bus *events.Hub
}

func NewService(pool *pgxpool.Pool) *Service {
	return &Service{q: db.New(pool)}
}

func (s *Service) RegisterRoutes(g *gin.RouterGroup) {
	g.GET("/projects/:id/journal", s.memberOnly, s.handleList)
}

type Actor struct {
	Kind    string
	Name    string
	AgentID pgtype.UUID
	UserID  pgtype.UUID
}

func AgentActor(id pgtype.UUID, name string) Actor {
	return Actor{Kind: "agent", Name: name, AgentID: id}
}

func UserActor(u db.GetUserByIDRow) Actor {
	return Actor{Kind: "user", Name: u.Name, UserID: u.ID}
}

// Clip bounds generated journal text without splitting multibyte runes.
func Clip(v string, max int) string {
	r := []rune(strings.TrimSpace(v))
	if len(r) <= max {
		return string(r)
	}
	return string(r[:max])
}

// Append writes one immutable entry and wakes journal readers. It validates
// at the trust boundary so explicit agent notes cannot bypass the body cap.
func (s *Service) Append(ctx context.Context, projectID pgtype.UUID, kind, body string, actor Actor) (db.WorkJournalEntry, error) {
	body = strings.TrimSpace(body)
	if !kinds[kind] {
		return db.WorkJournalEntry{}, errors.New("unknown journal entry kind")
	}
	if actor.Kind != "agent" && actor.Kind != "user" {
		return db.WorkJournalEntry{}, errors.New("journal actor must be agent or user")
	}
	if body == "" || len([]rune(body)) > maxBodyRunes {
		return db.WorkJournalEntry{}, errors.New("journal body must be 1-1000 characters")
	}
	name := strings.TrimSpace(actor.Name)
	if name == "" {
		name = "unknown"
	}
	row, err := s.q.CreateWorkJournalEntry(ctx, db.CreateWorkJournalEntryParams{
		ProjectID: projectID, AgentID: actor.AgentID, UserID: actor.UserID,
		ActorKind: actor.Kind, ActorName: Clip(name, 120), Kind: kind, Body: body,
	})
	if err != nil {
		return row, err
	}
	if s.Bus != nil {
		pid, _ := uuid.FromBytes(projectID.Bytes[:])
		// Entries aggregate message/review/todo-derived text. The event is a
		// repaint hint only; scoped readers fetch the journal and receive the
		// entry classes their grants allow.
		s.Bus.Publish(events.Event{Type: "journal.changed", ProjectID: pid})
	}
	return row, nil
}

func EntryJSON(row db.WorkJournalEntry) gin.H {
	actor := gin.H{"kind": row.ActorKind, "name": row.ActorName}
	if row.AgentID.Valid {
		actor["id"] = row.AgentID.String()
	} else if row.UserID.Valid {
		actor["id"] = row.UserID.String()
	}
	return gin.H{
		"id": row.ID.String(), "project_id": row.ProjectID.String(),
		"kind": row.Kind, "body": row.Body, "actor": actor,
		"created_at": row.CreatedAt.Time.Format("2006-01-02T15:04:05Z07:00"),
	}
}

// ListKinds returns newest-first entries restricted to the classes an
// agent's read scopes allow.
func (s *Service) ListKinds(ctx context.Context, projectID pgtype.UUID, kinds []string, limit int) ([]db.WorkJournalEntry, error) {
	if limit < 1 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	return s.q.ListWorkJournalEntriesByKinds(ctx, db.ListWorkJournalEntriesByKindsParams{
		ProjectID: projectID, Kinds: kinds, Lim: int32(limit),
	})
}

// CountExcludingKinds reports how much history the caller's scopes omit.
func (s *Service) CountExcludingKinds(ctx context.Context, projectID pgtype.UUID, kinds []string) (int64, error) {
	return s.q.CountWorkJournalEntriesExcludingKinds(ctx, db.CountWorkJournalEntriesExcludingKindsParams{
		ProjectID: projectID, Kinds: kinds,
	})
}

// List returns newest-first entries for one project.
func (s *Service) List(ctx context.Context, projectID pgtype.UUID, limit int) ([]db.WorkJournalEntry, error) {
	if limit < 1 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	return s.q.ListWorkJournalEntries(ctx, db.ListWorkJournalEntriesParams{
		ProjectID: projectID, Lim: int32(limit),
	})
}

func (s *Service) memberOnly(c *gin.Context) {
	id, ok := httpx.PathUUID(c, "id")
	if !ok {
		c.Abort()
		return
	}
	p, err := s.q.GetProjectForUser(c.Request.Context(), db.GetProjectForUserParams{
		ID: id, UserID: auth.CurrentUser(c).ID,
	})
	if err != nil {
		httpx.Error(c, http.StatusForbidden, "forbidden", "not a member of this workspace")
		c.Abort()
		return
	}
	c.Set("relay.journal_project", p)
	c.Next()
}

func (s *Service) handleList(c *gin.Context) {
	p := c.MustGet("relay.journal_project").(db.GetProjectForUserRow)
	lim := 50
	if raw := strings.TrimSpace(c.Query("limit")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > 200 {
			httpx.Error(c, http.StatusBadRequest, "bad_request", "limit must be 1-200")
			return
		}
		lim = n
	}
	rows, err := s.List(c.Request.Context(), p.ID, lim)
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	out := make([]gin.H, 0, len(rows))
	for _, row := range rows {
		out = append(out, EntryJSON(row))
	}
	c.JSON(http.StatusOK, gin.H{"entries": out})
}
