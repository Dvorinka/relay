package ideas

import (
	"testing"
	"time"

	"github.com/Dvorinka/relay/internal/db"
	"github.com/Dvorinka/relay/internal/events"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
)

func testUUID() pgtype.UUID {
	return pgtype.UUID{Bytes: [16]byte(uuid.New()), Valid: true}
}

func TestPublishEventOmitsDocumentContent(t *testing.T) {
	t.Parallel()
	hub := events.New()
	sub, ch := hub.Subscribe()
	defer hub.Unsubscribe(sub)

	row := db.Idea{
		ID: testUUID(), WorkspaceID: testUUID(), ProjectID: testUUID(),
		Title: "roadmap", Summary: "large text", Scene: []byte(`{"elements":[{}]}`),
		Status: "open", CreatedAt: pgtype.Timestamptz{Time: time.Now(), Valid: true},
		UpdatedAt: pgtype.Timestamptz{Time: time.Now(), Valid: true},
	}
	PublishEvent(hub, "idea.created", row)

	select {
	case e := <-ch:
		if e.Type != "idea.created" || e.ProjectID != uuid.UUID(row.ProjectID.Bytes) {
			t.Fatalf("event = %+v", e)
		}
		idea, ok := e.Data["idea"].(gin.H)
		if !ok {
			t.Fatalf("idea payload type = %T", e.Data["idea"])
		}
		if idea["title"] != "roadmap" || idea["status"] != "open" {
			t.Fatalf("idea payload = %+v", idea)
		}
		if _, ok := idea["summary"]; ok {
			t.Fatalf("summary leaked in %+v", idea)
		}
		if _, ok := idea["scene"]; ok {
			t.Fatalf("scene leaked in %+v", idea)
		}
	default:
		t.Fatal("project idea did not publish")
	}
}

func TestPublishEventSkipsPlatformWideIdeas(t *testing.T) {
	t.Parallel()
	hub := events.New()
	sub, ch := hub.Subscribe()
	defer hub.Unsubscribe(sub)

	PublishEvent(hub, "idea.created", db.Idea{
		ID: testUUID(), WorkspaceID: testUUID(), Title: "platform", Status: "open",
	})
	select {
	case e := <-ch:
		t.Fatalf("platform-wide idea leaked into project stream: %+v", e)
	default:
	}
}

func TestPublishUpdateNotifiesBothSidesOfProjectMove(t *testing.T) {
	t.Parallel()
	hub := events.New()
	sub, ch := hub.Subscribe()
	defer hub.Unsubscribe(sub)

	oldProject, newProject := testUUID(), testUUID()
	before := db.Idea{ID: testUUID(), WorkspaceID: testUUID(), ProjectID: oldProject,
		Title: "move", Status: "open"}
	after := before
	after.ProjectID = newProject

	publishUpdate(hub, before, after)
	seen := map[[16]byte]bool{}
	for range 2 {
		select {
		case e := <-ch:
			if e.Type != "idea.updated" {
				t.Fatalf("event type = %q", e.Type)
			}
			seen[e.ProjectID] = true
		default:
			t.Fatal("missing move notification")
		}
	}
	if !seen[oldProject.Bytes] || !seen[newProject.Bytes] {
		t.Fatalf("move notifications = %v, want both projects", seen)
	}
}
