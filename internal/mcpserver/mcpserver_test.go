package mcpserver

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	relaygithub "github.com/Dvorinka/relay/internal/github"
	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgtype"
)

func TestHasScope(t *testing.T) {
	granted := []string{"project:read", "message:read"}
	if !hasScope(granted, "message:read") {
		t.Fatal("granted scope rejected")
	}
	if hasScope(granted, "issue:write") {
		t.Fatal("ungated scope allowed")
	}
	if hasScope(nil, "project:read") {
		t.Fatal("nil grant allowed")
	}
}

func TestRateLimitWindow(t *testing.T) {
	s := &Service{
		windows: map[[16]byte]time.Time{},
		counts:  map[[16]byte]int{},
	}
	var id pgtype.UUID
	id.Bytes[15] = 1
	id.Valid = true
	for i := 0; i < requestsPerMinute; i++ {
		if !s.allow(id) {
			t.Fatalf("request %d under limit rejected", i+1)
		}
	}
	if s.allow(id) {
		t.Fatal("request over the limit allowed")
	}
	// a different token has its own window
	var other pgtype.UUID
	other.Bytes[15] = 2
	other.Valid = true
	if !s.allow(other) {
		t.Fatal("other token shared the rate-limit window")
	}
}

func TestRetryAfterMs(t *testing.T) {
	s := &Service{
		windows: map[[16]byte]time.Time{},
		counts:  map[[16]byte]int{},
	}
	var id pgtype.UUID
	id.Bytes[15] = 9
	id.Valid = true
	// untouched token: no window, nothing to wait for
	if got := s.retryAfterMs(id); got != 0 {
		t.Fatalf("retryAfterMs before window = %d", got)
	}
	if !s.allow(id) {
		t.Fatal("allow refused first request")
	}
	got := s.retryAfterMs(id)
	if got <= 0 || got > 60_000 {
		t.Fatalf("retryAfterMs = %d, want (0, 60000]", got)
	}
}

// toolAnns is the fix for mcp-go's destructive-by-default annotation: reads
// must be readOnly+non-destructive, deletes destructive, github_* openWorld.
func TestToolAnns(t *testing.T) {
	cases := []struct {
		name                             string
		readOnly, destructive, openWorld bool
	}{
		{"get_messages", true, false, false},
		{"search_messages", true, false, false},
		{"activity", true, false, false},
		{"list_unread", true, false, false},
		{"inbox", true, false, false},
		{"await_message", true, false, false},
		{"await_review", true, false, false},
		{"whoami", true, false, false},
		{"todo_list", true, false, false},
		{"ops_summary", true, false, false},
		{"github_list_prs", true, false, true},
		{"github_pr_checks", true, false, true},
		{"github_merge_pr", false, false, true},
		{"send_message", false, false, false},
		{"typing", false, false, false},
		{"create_channel", false, false, false},
		{"reply", false, false, false},
		{"edit_message", false, false, false},
		{"idea_to_issue", false, false, false}, // transform, not a delete
		{"todo_sync", false, true, false},      // deletes rows the caller omits
		{"delete_message", false, true, false},
		{"delete_brief", false, true, false},
		{"delete_idea", false, true, false},
		{"todo_delete", false, true, false},
	}
	for _, tc := range cases {
		a := toolAnns(tc.name)
		if got := a.ReadOnlyHint != nil && *a.ReadOnlyHint; got != tc.readOnly {
			t.Errorf("%s readOnlyHint = %v, want %v", tc.name, got, tc.readOnly)
		}
		if got := a.DestructiveHint != nil && *a.DestructiveHint; got != tc.destructive {
			t.Errorf("%s destructiveHint = %v, want %v", tc.name, got, tc.destructive)
		}
		if got := a.OpenWorldHint != nil && *a.OpenWorldHint; got != tc.openWorld {
			t.Errorf("%s openWorldHint = %v, want %v", tc.name, got, tc.openWorld)
		}
	}
	// every registered annotation sets all three hints — mcp-go's defaults
	// must never leak through
	for name := range readOnlyTools {
		a := toolAnns(name)
		if a.ReadOnlyHint == nil || a.DestructiveHint == nil || a.OpenWorldHint == nil {
			t.Errorf("%s has an unset hint: %+v", name, a)
		}
	}
}

func TestExcerpt(t *testing.T) {
	short, tr := excerpt("hello world", 200)
	if tr || short != "hello world" {
		t.Fatalf("short excerpt = %q tr=%v", short, tr)
	}
	long := strings.Repeat("x", 300)
	ex, tr := excerpt(long, 200)
	if !tr || len([]rune(ex)) != 201 || !strings.HasSuffix(ex, "…") {
		t.Fatalf("long excerpt len=%d tr=%v", len([]rune(ex)), tr)
	}
	// whitespace collapses before measuring
	ws, tr := excerpt("a  b\n\nc", 200)
	if ws != "a b c" || tr {
		t.Fatalf("whitespace excerpt = %q tr=%v", ws, tr)
	}
}

func TestRateLimitEviction(t *testing.T) {
	s := &Service{
		windows: map[[16]byte]time.Time{},
		counts:  map[[16]byte]int{},
	}
	stale := time.Now().Add(-2 * time.Minute)
	for i := 0; i < maxRateWindowsBeforeSweep+10; i++ {
		var k [16]byte
		k[0] = byte(i)
		k[1] = byte(i >> 8)
		s.windows[k] = stale
		s.counts[k] = 5
	}
	var fresh pgtype.UUID
	fresh.Bytes[0] = 0xff
	fresh.Bytes[15] = 0xff
	if !s.allow(fresh) {
		t.Fatal("fresh token rejected")
	}
	if len(s.windows) != 1 || len(s.counts) != 1 {
		t.Fatalf("expected stale rate-limit windows evicted, got windows=%d counts=%d",
			len(s.windows), len(s.counts))
	}
}

func TestAuthorizeAndRateLimitHTTPStatuses(t *testing.T) {
	gin.SetMode(gin.TestMode)
	s := &Service{
		windows: map[[16]byte]time.Time{},
		counts:  map[[16]byte]int{},
	}

	// 401 + WWW-Authenticate on auth failure
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/mcp", nil)
	if _, ok := s.authorizeAndRateLimit(c, func(*gin.Context) (*Agent, error) {
		return nil, errors.New("missing bearer token")
	}); ok {
		t.Fatal("expected auth failure")
	}
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("auth status = %d, want 401", w.Code)
	}
	if got := w.Header().Get("WWW-Authenticate"); got == "" {
		t.Fatal("missing WWW-Authenticate header on 401")
	}

	// 429 + Retry-After on rate limit exceeded
	var tok pgtype.UUID
	tok.Bytes[15] = 7
	s.windows[tok.Bytes] = time.Now()
	s.counts[tok.Bytes] = requestsPerMinute

	w2 := httptest.NewRecorder()
	c2, _ := gin.CreateTestContext(w2)
	c2.Request = httptest.NewRequest(http.MethodPost, "/mcp", nil)
	if _, ok := s.authorizeAndRateLimit(c2, func(*gin.Context) (*Agent, error) {
		return &Agent{TokenID: tok}, nil
	}); ok {
		t.Fatal("expected rate limit rejection")
	}
	if w2.Code != http.StatusTooManyRequests {
		t.Fatalf("rate limit status = %d, want 429", w2.Code)
	}
	ra, err := strconv.Atoi(w2.Header().Get("Retry-After"))
	if err != nil || ra < 1 {
		t.Fatalf("unexpected Retry-After header %q: %v", w2.Header().Get("Retry-After"), err)
	}
	var body struct {
		Error struct {
			Code int `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(w2.Body.Bytes(), &body); err != nil || body.Error.Code != -32001 {
		t.Fatalf("unexpected 429 body: %s (%v)", w2.Body.String(), err)
	}
}

func TestCheckRunsState(t *testing.T) {
	cases := []struct {
		name   string
		checks []relaygithub.CheckRun
		want   string
	}{
		{"none", nil, "none"},
		{"passing", []relaygithub.CheckRun{{Status: "completed", Conclusion: "success"}, {Status: "completed", Conclusion: "skipped"}}, "passing"},
		{"pending", []relaygithub.CheckRun{{Status: "completed", Conclusion: "success"}, {Status: "in_progress"}}, "pending"},
		{"failure wins over pending", []relaygithub.CheckRun{{Status: "in_progress"}, {Status: "completed", Conclusion: "failure"}}, "failing"},
		{"timeout counts as failing", []relaygithub.CheckRun{{Status: "completed", Conclusion: "timed_out"}}, "failing"},
	}
	for _, tc := range cases {
		if got := checkRunsState(tc.checks); got != tc.want {
			t.Errorf("%s: got %q want %q", tc.name, got, tc.want)
		}
	}
}

