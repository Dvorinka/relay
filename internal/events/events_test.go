package events

import "testing"

func TestRequiredScope(t *testing.T) {
	t.Parallel()
	cases := map[string]string{
		"typing":               "message:read",
		"message.created":      "message:read",
		"agent.wake":           "message:read",
		"thread.updated":       "message:read",
		"reaction.updated":     "message:read",
		"conversation.cleared": "message:read",
		"issue.updated":        "issue:read",
		"review.responded":     "review:read",
		"attachment.created":   "attachment:read",
		"idea.updated":         "brief:read",
		"github.ci":            "project:read",
		"channel.created":      "project:read",
		"journal.changed":      "project:read",
		"future.event":         "project:read",
	}
	for typ, want := range cases {
		if got := RequiredScope(typ); got != want {
			t.Errorf("RequiredScope(%q) = %q, want %q", typ, got, want)
		}
	}
}
