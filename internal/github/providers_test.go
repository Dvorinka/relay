package github

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestMirrorTitle(t *testing.T) {
	cases := []struct {
		name   string
		raw    string
		kind   string
		number int
		want   string
	}{
		{"empty issue", "   ", "issue", 7, "Issue #7"},
		{"empty pr", "", "pr", 12, "PR #12"},
		{"normal", "  Fix timeout  ", "issue", 1, "Fix timeout"},
		{"exact 500", strings.Repeat("a", 500), "issue", 1, strings.Repeat("a", 500)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := mirrorTitle(tc.raw, tc.kind, tc.number); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}

	// UTF-8 rune boundary: 520 multi-byte runes must truncate cleanly to <= 500 runes.
	long := strings.Repeat("ě", 520)
	got := mirrorTitle(long, "issue", 77)
	if !utf8.ValidString(got) {
		t.Fatal("truncated title is not valid UTF-8")
	}
	if n := utf8.RuneCountInString(got); n != 500 {
		t.Fatalf("rune count = %d, want 500", n)
	}
	if !strings.HasSuffix(got, "...") {
		t.Fatalf("expected ellipsis suffix, got %q", got[len(got)-10:])
	}
}

func TestProviderWebURL(t *testing.T) {
	cases := []struct {
		provider, base, owner, name, want string
	}{
		{"github", "", "Dvorinka", "relay", "https://github.com/Dvorinka/relay"},
		{"gitlab", "", "group/sub", "repo", "https://gitlab.com/group/sub/repo"},
		{"gitlab", "https://git.internal/api/v4/", "team", "svc", "https://git.internal/team/svc"},
		{"bitbucket", "https://api.bitbucket.org/2.0", "ws", "app", "https://bitbucket.org/ws/app"},
		{"bitbucket", "https://bb.internal/2.0", "ws", "app", "https://bb.internal/ws/app"},
	}
	for _, tc := range cases {
		if got := providerWebURL(tc.provider, tc.base, tc.owner, tc.name); got != tc.want {
			t.Errorf("%s (%s): got %q, want %q", tc.provider, tc.base, got, tc.want)
		}
	}
}

func TestGitLabClient(t *testing.T) {
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Method+" "+r.URL.RequestURI()+" ct="+r.Header.Get("Content-Type"))
		if r.Header.Get("PRIVATE-TOKEN") != "gl-tok" {
			t.Errorf("missing PRIVATE-TOKEN header on %s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "GET" && r.URL.EscapedPath() == "/api/v4/projects":
			_, _ = fmt.Fprint(w, `[{"id":1,"name":"svc","path":"svc","full_path":"org/sub/svc","default_branch":"main","visibility":"private","last_activity_at":"2026-12-01T10:00:00Z"}]`)
		case r.Method == "GET" && r.URL.EscapedPath() == "/api/v4/projects/org%2Fsub%2Fsvc/issues":
			if got := r.URL.Query().Get("state"); got != "opened" {
				t.Errorf("expected state=opened, got %q", got)
			}
			_, _ = fmt.Fprint(w, `[{"iid":5,"title":"Bug","state":"opened","web_url":"https://gitlab.example/org/sub/svc/-/issues/5"}]`)
		case r.Method == "GET" && r.URL.EscapedPath() == "/api/v4/projects/org%2Fsub%2Fsvc/merge_requests":
			if got := r.URL.Query().Get("state"); got != "all" {
				t.Errorf("expected state=all, got %q", got)
			}
			_, _ = fmt.Fprint(w, `[{"iid":9,"title":"MR","state":"merged","web_url":"https://gitlab.example/org/sub/svc/-/merge_requests/9","merged_at":"2026-12-02T10:00:00Z","user_notes_count":4,"diff_refs":{"head_sha":"deadbeef"}}]`)
		case r.Method == "POST" && r.URL.EscapedPath() == "/api/v4/projects/org%2Fsub%2Fsvc/merge_requests/9/approve":
			_, _ = fmt.Fprint(w, `{}`)
		case r.Method == "POST" && r.URL.EscapedPath() == "/api/v4/projects/org%2Fsub%2Fsvc/merge_requests/9/notes":
			b, _ := io.ReadAll(r.Body)
			if !strings.Contains(string(b), "LGTM") {
				t.Errorf("expected note body LGTM, got %s", b)
			}
			_, _ = fmt.Fprint(w, `{}`)
		case r.Method == "GET" && r.URL.EscapedPath() == "/api/v4/projects/org%2Fsub%2Fsvc/merge_requests/9/approvals":
			_, _ = fmt.Fprint(w, `{"approved_by":[{"user":{"username":"alice","avatar_url":"https://a/1"}}]}`)
		case r.Method == "GET" && r.URL.EscapedPath() == "/api/v4/projects/org%2Fsub%2Fsvc/pipelines":
			_, _ = fmt.Fprint(w, `[{"id":42,"status":"success","ref":"main","sha":"abc","web_url":"https://gitlab.example/p/42"}]`)
		case r.Method == "POST" && r.URL.EscapedPath() == "/api/v4/projects/org%2Fsub%2Fsvc/pipelines/42/retry":
			_, _ = fmt.Fprint(w, `{}`)
		case r.Method == "GET" && r.URL.EscapedPath() == "/api/v4/projects/org%2Fsub%2Fsvc/members/all":
			_, _ = fmt.Fprint(w, `[{"username":"bob","avatar_url":"https://a/2"}]`)
		default:
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.RequestURI())
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cli := NewGitLabClient("gl-tok", srv.URL+"/api/v4")
	ctx := context.Background()

	repos, err := cli.ListViewerRepos(ctx)
	if err != nil || len(repos) != 1 {
		t.Fatalf("ListViewerRepos: %v %+v", err, repos)
	}
	if repos[0].FullName != "org/sub/svc" || repos[0].Name != "svc" || !repos[0].Private {
		t.Fatalf("unexpected repo: %+v", repos[0])
	}

	issues, err := cli.ListIssuesWithState(ctx, 0, "org/sub", "svc", "open")
	if err != nil || len(issues) != 1 || issues[0].State != "open" {
		t.Fatalf("ListIssuesWithState: %v %+v", err, issues)
	}

	mrs, err := cli.ListPRsWithState(ctx, 0, "org/sub", "svc", "all")
	if err != nil || len(mrs) != 1 || !mrs[0].Merged || mrs[0].State != "closed" || mrs[0].Head.SHA != "deadbeef" {
		t.Fatalf("ListPRsWithState: %v %+v", err, mrs)
	}

	if err := cli.CreatePRReview(ctx, 0, "org/sub", "svc", 9, "APPROVE", "LGTM"); err != nil {
		t.Fatalf("CreatePRReview: %v", err)
	}
	reviews, err := cli.ListPRReviews(ctx, 0, "org/sub", "svc", 9)
	if err != nil || len(reviews) != 1 || reviews[0].State != "APPROVED" || reviews[0].User.Login != "alice" {
		t.Fatalf("ListPRReviews: %v %+v", err, reviews)
	}

	runs, err := cli.ListWorkflowRuns(ctx, 0, "org/sub", "svc", 10)
	if err != nil || len(runs) != 1 || runs[0].Status != "completed" || runs[0].Conclusion != "success" {
		t.Fatalf("ListWorkflowRuns: %v %+v", err, runs)
	}
	if err := cli.RerunWorkflowRun(ctx, 0, "org/sub", "svc", 42); err != nil {
		t.Fatalf("RerunWorkflowRun: %v", err)
	}

	members, err := cli.ListRepoAssignees(ctx, 0, "org/sub", "svc")
	if err != nil || len(members) != 1 || members[0].Login != "bob" {
		t.Fatalf("ListRepoAssignees: %v %+v", err, members)
	}
	counts, err := cli.ListPRCommentCounts(ctx, 0, "org/sub", "svc", "all")
	if err != nil || counts[9] != 4 {
		t.Fatalf("ListPRCommentCounts: %v %+v", err, counts)
	}

	foundNoteCT := false
	for _, line := range seen {
		if strings.Contains(line, "POST /api/v4/projects/org%2Fsub%2Fsvc/merge_requests/9/notes ct=application/json") {
			foundNoteCT = true
		}
	}
	if !foundNoteCT {
		t.Fatalf("expected Content-Type application/json on note POST, seen: %v", seen)
	}
}

func TestBitbucketClient(t *testing.T) {
	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer bb-tok" {
			t.Errorf("missing Bearer auth on %s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "GET" && r.URL.Path == "/2.0/repositories":
			if r.URL.Query().Get("page") == "2" {
				_, _ = fmt.Fprint(w, `{"values":[{"slug":"two","full_name":"ws/two","mainbranch":{"name":"main"}}]}`)
				return
			}
			_, _ = fmt.Fprintf(w, `{"values":[{"slug":"one","full_name":"ws/one","mainbranch":{"name":"main"}}],"next":"%s/2.0/repositories?role=member&page=2"}`, srvURL)
		case r.Method == "POST" && r.URL.Path == "/2.0/repositories/ws/one/issues/3/comments":
			if ct := r.Header.Get("Content-Type"); ct != "application/json" {
				t.Errorf("expected json content-type, got %q", ct)
			}
			var body map[string]map[string]string
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body["content"]["raw"] != "hi" {
				t.Errorf("bad comment payload: %v %+v", err, body)
			}
			_, _ = fmt.Fprint(w, `{}`)
		case r.Method == "GET" && r.URL.Path == "/2.0/repositories/ws/one/issues":
			_, _ = fmt.Fprint(w, `{"values":[{"id":3,"title":"Broken","state":"new"},{"id":4,"title":"Done","state":"resolved"}]}`)
		case r.Method == "GET" && r.URL.Path == "/2.0/repositories/ws/one/pullrequests":
			_, _ = fmt.Fprint(w, `{"values":[{"id":10,"title":"Ship","state":"MERGED","comment_count":6,"source":{"branch":{"name":"feat"},"commit":{"hash":"123abc"}},"destination":{"branch":{"name":"main"}},"updated_on":"2026-12-03T12:00:00Z"}]}`)
		case r.Method == "GET" && r.URL.Path == "/2.0/repositories/ws/one/pullrequests/10":
			_, _ = fmt.Fprint(w, `{"id":10,"participants":[{"approved":true,"user":{"display_name":"carol"}},{"state":"changes_requested","user":{"display_name":"dave"}}]}`)
		case r.Method == "POST" && r.URL.Path == "/2.0/repositories/ws/one/pullrequests/10/request-changes":
			_, _ = fmt.Fprint(w, `{}`)
		case r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/2.0/repositories/ws/one/pipelines"):
			_, _ = fmt.Fprint(w, `{"values":[{"build_number":7,"state":{"name":"COMPLETED","result":{"name":"SUCCESSFUL"}},"target":{"ref_name":"main","commit":{"hash":"123abc"}}}]}`)
		case r.Method == "GET" && r.URL.Path == "/2.0/repositories/ws/one/default-reviewers":
			_, _ = fmt.Fprint(w, `{"values":[{"display_name":"carol"}]}`)
		default:
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.RequestURI())
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	cli := NewBitbucketClient("bb-tok", srv.URL+"/2.0")
	ctx := context.Background()

	repos, err := cli.ListViewerRepos(ctx)
	if err != nil || len(repos) != 2 || repos[1].FullName != "ws/two" {
		t.Fatalf("ListViewerRepos pagination: %v %+v", err, repos)
	}
	issues, err := cli.ListIssues(ctx, 0, "ws", "one")
	if err != nil || len(issues) != 2 || issues[0].State != "open" || issues[1].State != "closed" {
		t.Fatalf("ListIssues: %v %+v", err, issues)
	}
	if err := cli.CreateIssueComment(ctx, 0, "ws", "one", 3, "hi"); err != nil {
		t.Fatalf("CreateIssueComment: %v", err)
	}
	prs, err := cli.ListPRsWithState(ctx, 0, "ws", "one", "all")
	if err != nil || len(prs) != 1 || !prs[0].Merged || prs[0].State != "closed" || prs[0].Head.SHA != "123abc" {
		t.Fatalf("ListPRsWithState: %v %+v", err, prs)
	}
	reviews, err := cli.ListPRReviews(ctx, 0, "ws", "one", 10)
	if err != nil || len(reviews) != 2 || reviews[0].State != "APPROVED" || reviews[1].State != "CHANGES_REQUESTED" {
		t.Fatalf("ListPRReviews: %v %+v", err, reviews)
	}
	if err := cli.CreatePRReview(ctx, 0, "ws", "one", 10, "REQUEST_CHANGES", ""); err != nil {
		t.Fatalf("CreatePRReview: %v", err)
	}
	runs, err := cli.ListWorkflowRuns(ctx, 0, "ws", "one", 5)
	if err != nil || len(runs) != 1 || runs[0].Status != "completed" || runs[0].Conclusion != "success" {
		t.Fatalf("ListWorkflowRuns: %v %+v", err, runs)
	}
	labels, err := cli.ListRepoLabels(ctx, 0, "ws", "one")
	if err != nil || len(labels) != 0 {
		t.Fatalf("ListRepoLabels: %v %+v", err, labels)
	}
	reviewers, err := cli.ListRepoAssignees(ctx, 0, "ws", "one")
	if err != nil || len(reviewers) != 1 || reviewers[0].Login != "carol" {
		t.Fatalf("ListRepoAssignees: %v %+v", err, reviewers)
	}
	counts, err := cli.ListPRCommentCounts(ctx, 0, "ws", "one", "all")
	if err != nil || counts[10] != 6 {
		t.Fatalf("ListPRCommentCounts: %v %+v", err, counts)
	}
}
