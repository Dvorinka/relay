package realtime

import (
	"testing"
	"time"

	"github.com/Dvorinka/relay/internal/events"
)

func TestSweepViewingExpiresAndPublishesEmptySet(t *testing.T) {
	hub := events.New()
	s := &Service{hub: hub, viewing: map[viewingKey]viewingSession{}}
	var userID, projectID, conversationID [16]byte
	userID[15] = 1
	projectID[15] = 2
	conversationID[15] = 3
	s.viewing[viewingKey{userID: userID, viewerID: "viewer-expired"}] = viewingSession{
		projectID:      projectID,
		conversationID: conversationID,
		expiresAt:      time.Now().Add(-time.Second),
	}

	_, ch := hub.Subscribe()
	pubs := s.sweepViewing(time.Now())
	if len(pubs) != 1 {
		t.Fatalf("expired sweep publications = %d, want 1", len(pubs))
	}
	s.publishViewing(pubs)
	select {
	case e := <-ch:
		if e.Type != "presence.viewing" {
			t.Fatalf("event type = %q", e.Type)
		}
		ids, _ := e.Data["conversation_ids"].([]string)
		if len(ids) != 0 {
			t.Fatalf("expired publication carried ids: %v", ids)
		}
	case <-time.After(time.Second):
		t.Fatal("expired sweep did not publish presence.viewing")
	}
	if len(s.viewing) != 0 {
		t.Fatalf("expired session retained: %v", s.viewing)
	}
}
