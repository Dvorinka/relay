package attachments

import (
	"testing"
	"time"

	"github.com/Dvorinka/relay/internal/db"
	"github.com/Dvorinka/relay/internal/events"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"go.uber.org/zap"
)

func TestPublishCreatedAnnouncesMetadata(t *testing.T) {
	t.Parallel()
	hub := events.New()
	_, ch := hub.Subscribe()
	s := &Service{log: zap.NewNop(), Bus: hub}
	projectID := uuid.New()
	attachmentID := uuid.New()
	row := db.Attachment{
		ID:          pgtype.UUID{Bytes: attachmentID, Valid: true},
		ProjectID:   pgtype.UUID{Bytes: projectID, Valid: true},
		Filename:    "trace.log",
		ContentType: "text/plain",
		SizeBytes:   42,
		CreatedAt:   pgtype.Timestamptz{Time: time.Now(), Valid: true},
	}

	s.publishCreated(row)

	select {
	case ev := <-ch:
		if ev.Type != "attachment.created" || ev.ProjectID != projectID {
			t.Fatalf("event = %#v", ev)
		}
		att, _ := ev.Data["attachment"].(gin.H)
		if att["id"] != attachmentID.String() || att["filename"] != "trace.log" ||
			att["content_type"] != "text/plain" || att["size_bytes"] != int64(42) {
			t.Fatalf("attachment payload = %#v", att)
		}
	case <-time.After(time.Second):
		t.Fatal("no attachment.created event")
	}
}
