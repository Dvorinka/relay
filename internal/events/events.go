// Package events is a tiny in-process pub/sub hub. One Hub lives inside the
// API process; handlers Publish and the SSE endpoint fans out to subscribers.
// jarvis: ceiling is single-process; upgrade to LISTEN/NOTIFY if Relay ever
// runs multi-replica.
package events

import (
	"strings"
	"sync"

	"github.com/google/uuid"
)

// RequiredScope maps a project event to the narrowest agent grant allowed to
// receive it. The bus carries message bodies and review detail, not just
// repaint hints, so "any grant on the project" is not a sufficient gate.
// Unknown future events default to project:read rather than failing open.
func RequiredScope(typ string) string {
	switch {
	case typ == "typing" || typ == "agent.wake" || strings.HasPrefix(typ, "message.") ||
		strings.HasPrefix(typ, "thread.") || typ == "reaction.updated" ||
		typ == "conversation.cleared":
		return "message:read"
	case strings.HasPrefix(typ, "issue."):
		return "issue:read"
	case strings.HasPrefix(typ, "review."):
		return "review:read"
	case strings.HasPrefix(typ, "attachment."):
		return "attachment:read"
	case strings.HasPrefix(typ, "idea."):
		return "brief:read"
	default:
		return "project:read"
	}
}

// ScopeGranted reports whether the granted set contains the required scope.
func ScopeGranted(granted []string, required string) bool {
	for _, scope := range granted {
		if scope == required {
			return true
		}
	}
	return false
}

type Event struct {
	Type      string         `json:"type"`
	ProjectID uuid.UUID      `json:"project_id"`
	Data      map[string]any `json:"data,omitempty"`
	// TargetAgentID marks a point-to-point agent wake. It is transport
	// metadata, not payload: user streams drop targeted frames and agent
	// streams drop frames addressed elsewhere.
	TargetAgentID *uuid.UUID `json:"-"`
}

// ForAgent reports whether this frame may be delivered to agentID. Untargeted
// project frames remain broadcast; targeted wakes are point-to-point.
func (e Event) ForAgent(agentID uuid.UUID) bool {
	return e.TargetAgentID == nil || *e.TargetAgentID == agentID
}

type Hub struct {
	mu   sync.Mutex
	subs map[uint64]chan Event
	next uint64
}

func New() *Hub {
	return &Hub{subs: map[uint64]chan Event{}}
}

func (h *Hub) Publish(e Event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, ch := range h.subs {
		select {
		case ch <- e:
		default: // slow consumer drops; clients refetch on next event anyway
		}
	}
}

func (h *Hub) Subscribe() (uint64, <-chan Event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.next++
	ch := make(chan Event, 32)
	h.subs[h.next] = ch
	return h.next, ch
}

func (h *Hub) Unsubscribe(id uint64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if ch, ok := h.subs[id]; ok {
		close(ch)
		delete(h.subs, id)
	}
}
