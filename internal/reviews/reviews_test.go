package reviews

import (
	"testing"

	"github.com/Dvorinka/relay/internal/db"
)

func TestLinkedPRFromLinks(t *testing.T) {
	repos := []db.Repository{{Owner: "Dvorinka", Name: "Relay"}}
	cases := []struct {
		name string
		raw  string
		want int
		ok   bool
	}{
		{"pull link", `[{"label":"PR","url":"https://github.com/Dvorinka/Relay/pull/42"}]`, 42, true},
		{"case insensitive repo", `[{"url":"https://github.com/dvorinka/relay/pull/7"}]`, 7, true},
		{"query string ignored", `[{"url":"https://github.com/Dvorinka/Relay/pull/9?notification_referrer_id=1"}]`, 9, true},
		{"not a pull url", `[{"url":"https://github.com/Dvorinka/Relay/commit/abc"}]`, 0, false},
		{"unlinked repo", `[{"url":"https://github.com/other/repo/pull/1"}]`, 0, false},
		{"not github", `[{"url":"https://example.com/Dvorinka/Relay/pull/1"}]`, 0, false},
		{"empty", `[]`, 0, false},
	}
	for _, tc := range cases {
		repo, got, ok := linkedPRFromLinks([]byte(tc.raw), repos)
		if ok != tc.ok || got != tc.want {
			t.Errorf("%s: got number=%d ok=%v, want %d/%v", tc.name, got, ok, tc.want, tc.ok)
		}
		if ok && repo.Name != "Relay" {
			t.Errorf("%s: matched repo %q", tc.name, repo.Name)
		}
	}
}
