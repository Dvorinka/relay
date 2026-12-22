// Package github also hosts the GitLab and Bitbucket provider clients beside
// the GitHub reference implementation, all satisfying the Provider interface
// declared in client.go. A repository's provider column selects which client
// handles its issue/PR mirror, dev panel and actions surface.

package github

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const defaultGitLabAPIBase = "https://gitlab.com/api/v4"

// GitLabClient talks to a GitLab instance (gitlab.com or self-managed)
// using a personal access token. GitLab identifies projects by their
// URL-encoded namespace/path and issues/merge requests by their internal iid.
type GitLabClient struct {
	hc      *http.Client
	baseURL string
	token   string
}

func NewGitLabClient(token, baseURL string) *GitLabClient {
	if baseURL == "" {
		baseURL = defaultGitLabAPIBase
	}
	baseURL = strings.TrimSuffix(baseURL, "/")
	return &GitLabClient{
		hc:      &http.Client{Timeout: 15 * time.Second},
		baseURL: baseURL,
		token:   token,
	}
}

var _ Provider = (*GitLabClient)(nil)

// projectPath URL-encodes owner/name for GitLab's :id segment, which expects
// the full namespace/path (e.g. "group%2Fsubgroup%2Fproject").
func (c *GitLabClient) projectPath(owner, name string) string {
	return url.PathEscape(owner + "/" + name)
}

func (c *GitLabClient) do(ctx context.Context, method, path string, body io.Reader, out any) error {
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("PRIVATE-TOKEN", c.token)
	res, err := c.hc.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		return fmt.Errorf("gitlab %s %s: %s: %s", method, path, res.Status, raw)
	}
	if out != nil {
		return json.NewDecoder(res.Body).Decode(out)
	}
	return nil
}

// --- gitlab response types ---

type glProject struct {
	ID             interface{} `json:"id"`
	Name           string      `json:"name"`
	Path           string      `json:"path"`
	FullPath       string      `json:"full_path"`
	DefaultBranch  string      `json:"default_branch"`
	Visibility     string      `json:"visibility"`
	WebURL         string      `json:"web_url"`
	Description    string      `json:"description"`
	AvatarURL      string      `json:"avatar_url"`
	LastActivityAt time.Time   `json:"last_activity_at"`
}

type glIssue struct {
	ID          int       `json:"id"`
	IID         int       `json:"iid"`
	Title       string    `json:"title"`
	State       string    `json:"state"`
	WebURL      string    `json:"web_url"`
	Description string    `json:"description"`
	Author      struct {
		Username  string `json:"username"`
		AvatarURL string `json:"avatar_url"`
	} `json:"author"`
	UpdatedAt time.Time `json:"updated_at"`
	CreatedAt time.Time `json:"created_at"`
}

type glMergeRequest struct {
	ID             int        `json:"id"`
	IID            int        `json:"iid"`
	Title          string     `json:"title"`
	State          string     `json:"state"`
	WebURL         string     `json:"web_url"`
	Draft          bool       `json:"draft"`
	SourceBranch   string     `json:"source_branch"`
	TargetBranch   string     `json:"target_branch"`
	SHA            string     `json:"sha"`
	UserNotesCount int        `json:"user_notes_count"`
	MergedAt       *time.Time `json:"merged_at"`
	DiffRefs       struct {
		HeadSHA string `json:"head_sha"`
	} `json:"diff_refs"`
	Author struct {
		Username  string `json:"username"`
		AvatarURL string `json:"avatar_url"`
	} `json:"author"`
	UpdatedAt time.Time `json:"updated_at"`
	CreatedAt time.Time `json:"created_at"`
}

type glCommit struct {
	ID         string    `json:"id"`
	ShortID    string    `json:"short_id"`
	Title      string    `json:"title"`
	AuthorName string    `json:"author_name"`
	AuthoredAt time.Time `json:"authored_date"`
	WebURL     string    `json:"web_url"`
	Stats      struct {
		Additions int `json:"additions"`
		Deletions int `json:"deletions"`
		Total     int `json:"total"`
	} `json:"stats"`
}

type glBranch struct {
	Name      string `json:"name"`
	Protected bool   `json:"protected"`
}

type glTreeEntry struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Path string `json:"path"`
	Type string `json:"type"` // "blob" | "tree"
}

type glLabel struct {
	Name          string `json:"name"`
	Color         string `json:"color"`
	Description   string `json:"description"`
}

type glPipeline struct {
	ID        int64     `json:"id"`
	Status    string    `json:"status"`
	Ref       string    `json:"ref"`
	SHA       string    `json:"sha"`
	WebURL    string    `json:"web_url"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// IsPAT reports that this client authenticates with a token.
func (c *GitLabClient) IsPAT() bool { return c.token != "" }

// --- repos ---

func (c *GitLabClient) ListViewerRepos(ctx context.Context) ([]Repo, error) {
	var out []Repo
	for page := 1; page <= maxImportPages; page++ {
		path := fmt.Sprintf("/projects?membership=true&simple=true&per_page=100&page=%d", page)
		var batch []glProject
		if err := c.do(ctx, "GET", path, nil, &batch); err != nil {
			return nil, err
		}
		for _, p := range batch {
			name := p.Path
			if i := strings.LastIndex(p.FullPath, "/"); i >= 0 && i+1 < len(p.FullPath) {
				name = p.FullPath[i+1:]
			}
			out = append(out, Repo{
				Name:          name,
				FullName:      p.FullPath,
				DefaultBranch: p.DefaultBranch,
				Private:       p.Visibility != "public",
				Description:   p.Description,
				PushedAt:      p.LastActivityAt,
				Owner:         struct{ AvatarURL string `json:"avatar_url"` }{AvatarURL: p.AvatarURL},
			})
		}
		if len(batch) < 100 {
			break
		}
	}
	return out, nil
}

func (c *GitLabClient) ListInstallationRepos(ctx context.Context, installID int64) ([]Repo, error) {
	// GitLab has no installation concept; the token's accessible projects are
	// the equivalent of the installation's repositories.
	return c.ListViewerRepos(ctx)
}

// --- issues ---

func (c *GitLabClient) ListIssuesAll(ctx context.Context, installID int64, owner, repo string) ([]GHIssue, error) {
	return c.glIssues(ctx, owner, repo, "all", maxImportPages)
}

func (c *GitLabClient) ListIssues(ctx context.Context, installID int64, owner, repo string) ([]GHIssue, error) {
	return c.glIssues(ctx, owner, repo, "opened", 1)
}

func glQueryState(state string) string {
	switch strings.ToLower(state) {
	case "open", "opened":
		return "opened"
	case "closed":
		return "closed"
	default:
		return "all"
	}
}

func glNormState(state string) string {
	if state == "opened" {
		return "open"
	}
	return state
}

func (c *GitLabClient) ListIssuesWithState(ctx context.Context, installID int64, owner, repo, state string) ([]GHIssue, error) {
	return c.glIssues(ctx, owner, repo, glQueryState(state), 1)
}

func (c *GitLabClient) ListIssuesRecently(ctx context.Context, installID int64, owner, repo string) ([]GHIssue, error) {
	path := fmt.Sprintf("/projects/%s/issues?order_by=updated_at&sort=desc&per_page=50", c.projectPath(owner, repo))
	var batch []glIssue
	if err := c.do(ctx, "GET", path, nil, &batch); err != nil {
		return nil, err
	}
	return c.glIssuesToGH(batch), nil
}

func (c *GitLabClient) glIssues(ctx context.Context, owner, repo, state string, pages int) ([]GHIssue, error) {
	path := fmt.Sprintf("/projects/%s/issues?state=%s", c.projectPath(owner, repo), url.QueryEscape(state))
	var out []GHIssue
	for page := 1; page <= pages; page++ {
		full := fmt.Sprintf("%s&per_page=100&page=%d", path, page)
		var batch []glIssue
		if err := c.do(ctx, "GET", full, nil, &batch); err != nil {
			return nil, err
		}
		for _, i := range batch {
			out = append(out, c.glIssueToGH(i))
		}
		if len(batch) < 100 {
			break
		}
	}
	return out, nil
}

func (c *GitLabClient) glIssueToGH(i glIssue) GHIssue {
	return GHIssue{
		Number:    i.IID,
		Title:     i.Title,
		State:     glNormState(i.State),
		HTMLURL:   i.WebURL,
		Body:      i.Description,
		CreatedAt: i.CreatedAt,
		UpdatedAt: i.UpdatedAt,
		User: struct {
			Login     string `json:"login"`
			AvatarURL string `json:"avatar_url"`
			Type      string `json:"type"`
		}{Login: i.Author.Username, AvatarURL: i.Author.AvatarURL, Type: "User"},
	}
}

func (c *GitLabClient) glIssuesToGH(list []glIssue) []GHIssue {
	out := make([]GHIssue, 0, len(list))
	for _, i := range list {
		out = append(out, c.glIssueToGH(i))
	}
	return out
}

func (c *GitLabClient) GetIssue(ctx context.Context, installID int64, owner, repo string, number int) (*GHIssue, error) {
	path := fmt.Sprintf("/projects/%s/issues/%d", c.projectPath(owner, repo), number)
	var i glIssue
	if err := c.do(ctx, "GET", path, nil, &i); err != nil {
		return nil, err
	}
	gh := c.glIssueToGH(i)
	return &gh, nil
}

func (c *GitLabClient) CreateIssue(ctx context.Context, installID int64, owner, repo, title, body string) (*GHIssue, error) {
	path := fmt.Sprintf("/projects/%s/issues", c.projectPath(owner, repo))
	payload, _ := json.Marshal(map[string]string{"title": title, "description": body})
	var i glIssue
	if err := c.do(ctx, "POST", path, bytes.NewReader(payload), &i); err != nil {
		return nil, err
	}
	gh := c.glIssueToGH(i)
	return &gh, nil
}

func (c *GitLabClient) SetIssueState(ctx context.Context, installID int64, owner, repo string, number int, state string) error {
	path := fmt.Sprintf("/projects/%s/issues/%d", c.projectPath(owner, repo), number)
	event := "close"
	if state == "open" {
		event = "reopen"
	}
	payload, _ := json.Marshal(map[string]string{"state_event": event})
	return c.do(ctx, "PUT", path, bytes.NewReader(payload), nil)
}

func (c *GitLabClient) UpdateIssue(ctx context.Context, installID int64, owner, repo string, number int, patch IssuePatch) (*GHIssue, error) {
	path := fmt.Sprintf("/projects/%s/issues/%d", c.projectPath(owner, repo), number)
	fields := map[string]any{}
	if patch.Title != "" {
		fields["title"] = patch.Title
	}
	if patch.Body != nil {
		fields["description"] = *patch.Body
	}
	if patch.Labels != nil {
		fields["labels"] = patch.Labels
	}
	if len(fields) == 0 {
		return c.GetIssue(ctx, installID, owner, repo, number)
	}
	payload, _ := json.Marshal(fields)
	var i glIssue
	if err := c.do(ctx, "PUT", path, bytes.NewReader(payload), &i); err != nil {
		return nil, err
	}
	gh := c.glIssueToGH(i)
	return &gh, nil
}

func (c *GitLabClient) CreateIssueComment(ctx context.Context, installID int64, owner, repo string, number int, body string) error {
	path := fmt.Sprintf("/projects/%s/issues/%d/notes", c.projectPath(owner, repo), number)
	payload, _ := json.Marshal(map[string]string{"body": body})
	return c.do(ctx, "POST", path, bytes.NewReader(payload), nil)
}

func (c *GitLabClient) ListIssueComments(ctx context.Context, installID int64, owner, repo string, number int) ([]GHIssueComment, error) {
	path := fmt.Sprintf("/projects/%s/issues/%d/notes?per_page=100", c.projectPath(owner, repo), number)
	var out []struct {
		Body       string `json:"body"`
		Author     struct {
			Username  string `json:"username"`
			AvatarURL string `json:"avatar_url"`
		} `json:"author"`
		CreatedAt time.Time `json:"created_at"`
	}
	if err := c.do(ctx, "GET", path, nil, &out); err != nil {
		return nil, err
	}
	res := make([]GHIssueComment, 0, len(out))
	for _, n := range out {
		res = append(res, GHIssueComment{
			Body:      n.Body,
			CreatedAt: n.CreatedAt,
			User: struct {
				Login     string `json:"login"`
				AvatarURL string `json:"avatar_url"`
				Type      string `json:"type"`
			}{Login: n.Author.Username, AvatarURL: n.Author.AvatarURL, Type: "User"},
		})
	}
	return res, nil
}

// --- pull requests (merge requests) ---

func (c *GitLabClient) ListPRs(ctx context.Context, installID int64, owner, repo string) ([]PR, error) {
	return c.glMRs(ctx, owner, repo, "opened", 1)
}

func (c *GitLabClient) ListPRsWithState(ctx context.Context, installID int64, owner, repo, state string) ([]PR, error) {
	return c.glMRs(ctx, owner, repo, glQueryState(state), 1)
}

func (c *GitLabClient) ListPRsAll(ctx context.Context, installID int64, owner, repo string) ([]PR, error) {
	return c.glMRs(ctx, owner, repo, "all", maxImportPages)
}

func (c *GitLabClient) ListPRsRecently(ctx context.Context, installID int64, owner, repo string) ([]PR, error) {
	path := fmt.Sprintf("/projects/%s/merge_requests?order_by=updated_at&sort=desc&per_page=50", c.projectPath(owner, repo))
	var batch []glMergeRequest
	if err := c.do(ctx, "GET", path, nil, &batch); err != nil {
		return nil, err
	}
	return c.glMRsToPR(batch), nil
}

func (c *GitLabClient) glMRs(ctx context.Context, owner, repo, state string, pages int) ([]PR, error) {
	path := fmt.Sprintf("/projects/%s/merge_requests?state=%s", c.projectPath(owner, repo), url.QueryEscape(state))
	var out []PR
	for page := 1; page <= pages; page++ {
		full := fmt.Sprintf("%s&per_page=100&page=%d", path, page)
		var batch []glMergeRequest
		if err := c.do(ctx, "GET", full, nil, &batch); err != nil {
			return nil, err
		}
		for _, m := range batch {
			out = append(out, c.glMRToPR(m))
		}
		if len(batch) < 100 {
			break
		}
	}
	return out, nil
}

func (c *GitLabClient) glMRToPR(m glMergeRequest) PR {
	state := glNormState(m.State)
	merged := m.State == "merged" || m.MergedAt != nil
	mergedAt := m.MergedAt
	if merged {
		state = "closed"
		if mergedAt == nil && !m.UpdatedAt.IsZero() {
			t := m.UpdatedAt
			mergedAt = &t
		}
	}
	headSHA := m.DiffRefs.HeadSHA
	if headSHA == "" {
		headSHA = m.SHA
	}
	return PR{
		Number:    m.IID,
		Title:     m.Title,
		State:     state,
		Merged:    merged,
		MergedAt:  mergedAt,
		HTMLURL:   m.WebURL,
		Draft:     m.Draft,
		CreatedAt: m.CreatedAt,
		UpdatedAt: m.UpdatedAt,
		Head: struct {
			Ref string `json:"ref"`
			SHA string `json:"sha"`
		}{Ref: m.SourceBranch, SHA: headSHA},
		Base: struct {
			Ref string `json:"ref"`
		}{Ref: m.TargetBranch},
		User: struct {
			Login     string `json:"login"`
			AvatarURL string `json:"avatar_url"`
			Type      string `json:"type"`
		}{Login: m.Author.Username, AvatarURL: m.Author.AvatarURL, Type: "User"},
	}
}

func (c *GitLabClient) glMRsToPR(list []glMergeRequest) []PR {
	out := make([]PR, 0, len(list))
	for _, m := range list {
		out = append(out, c.glMRToPR(m))
	}
	return out
}

func (c *GitLabClient) GetPR(ctx context.Context, installID int64, owner, repo string, number int) (*PR, error) {
	path := fmt.Sprintf("/projects/%s/merge_requests/%d", c.projectPath(owner, repo), number)
	var m glMergeRequest
	if err := c.do(ctx, "GET", path, nil, &m); err != nil {
		return nil, err
	}
	pr := c.glMRToPR(m)
	return &pr, nil
}

func (c *GitLabClient) CreatePR(ctx context.Context, installID int64, owner, repo, head, base, title, body string, draft bool) (*PR, error) {
	path := fmt.Sprintf("/projects/%s/merge_requests", c.projectPath(owner, repo))
	payload, _ := json.Marshal(map[string]string{
		"title": title, "description": body,
		"source_branch": head, "target_branch": base,
	})
	var m glMergeRequest
	if err := c.do(ctx, "POST", path, bytes.NewReader(payload), &m); err != nil {
		return nil, err
	}
	pr := c.glMRToPR(m)
	return &pr, nil
}

func (c *GitLabClient) SetPRState(ctx context.Context, installID int64, owner, repo string, number int, state string) (*PR, error) {
	path := fmt.Sprintf("/projects/%s/merge_requests/%d", c.projectPath(owner, repo), number)
	event := "close"
	if state == "open" {
		event = "reopen"
	}
	payload, _ := json.Marshal(map[string]string{"state_event": event})
	var m glMergeRequest
	if err := c.do(ctx, "PUT", path, bytes.NewReader(payload), &m); err != nil {
		return nil, err
	}
	pr := c.glMRToPR(m)
	return &pr, nil
}

func (c *GitLabClient) MergePR(ctx context.Context, installID int64, owner, repo string, number int, method, commitTitle, commitMessage string) (*MergeResult, error) {
	path := fmt.Sprintf("/projects/%s/merge_requests/%d/merge", c.projectPath(owner, repo), number)
	fields := map[string]string{}
	if commitTitle != "" {
		fields["merge_commit_message"] = commitTitle
	}
	payload, _ := json.Marshal(fields)
	var out struct {
		Merged bool `json:"merged"`
	}
	if err := c.do(ctx, "PUT", path, bytes.NewReader(payload), &out); err != nil {
		return nil, err
	}
	return &MergeResult{Merged: out.Merged}, nil
}

// --- reviews (GitLab approvals + MR notes) ---

func (c *GitLabClient) CreatePRReview(ctx context.Context, installID int64, owner, repo string, number int, event, body string) error {
	ev := strings.ToUpper(strings.TrimSpace(event))
	if ev == "APPROVE" {
		path := fmt.Sprintf("/projects/%s/merge_requests/%d/approve", c.projectPath(owner, repo), number)
		if err := c.do(ctx, "POST", path, nil, nil); err != nil {
			return err
		}
		if strings.TrimSpace(body) == "" {
			return nil
		}
	}
	note := strings.TrimSpace(body)
	if ev == "REQUEST_CHANGES" {
		if note == "" {
			note = "Changes requested"
		} else {
			note = "Changes requested: " + note
		}
	}
	if note == "" {
		return nil
	}
	path := fmt.Sprintf("/projects/%s/merge_requests/%d/notes", c.projectPath(owner, repo), number)
	payload, _ := json.Marshal(map[string]string{"body": note})
	return c.do(ctx, "POST", path, bytes.NewReader(payload), nil)
}

func (c *GitLabClient) ListPRReviews(ctx context.Context, installID int64, owner, repo string, number int) ([]PRReview, error) {
	path := fmt.Sprintf("/projects/%s/merge_requests/%d/approvals", c.projectPath(owner, repo), number)
	var out struct {
		ApprovedBy []struct {
			User struct {
				Username  string `json:"username"`
				AvatarURL string `json:"avatar_url"`
			} `json:"user"`
		} `json:"approved_by"`
	}
	if err := c.do(ctx, "GET", path, nil, &out); err != nil {
		return nil, err
	}
	res := make([]PRReview, 0, len(out.ApprovedBy))
	for _, a := range out.ApprovedBy {
		res = append(res, PRReview{
			User: struct {
				Login     string `json:"login"`
				AvatarURL string `json:"avatar_url"`
				Type      string `json:"type"`
			}{Login: a.User.Username, AvatarURL: a.User.AvatarURL, Type: "User"},
			State: "APPROVED",
		})
	}
	return res, nil
}

func (c *GitLabClient) ListPRFiles(ctx context.Context, installID int64, owner, repo string, number int) ([]PRFile, error) {
	path := fmt.Sprintf("/projects/%s/merge_requests/%d/changes?per_page=100", c.projectPath(owner, repo), number)
	var out struct {
		Changes []struct {
			OldPath    string `json:"old_path"`
			NewPath    string `json:"new_path"`
			Status     string `json:"status"`
			Additions  int    `json:"additions"`
			Deletions  int    `json:"deletions"`
		} `json:"changes"`
	}
	if err := c.do(ctx, "GET", path, nil, &out); err != nil {
		return nil, err
	}
	res := make([]PRFile, 0, len(out.Changes))
	for _, ch := range out.Changes {
		name := ch.NewPath
		if name == "" {
			name = ch.OldPath
		}
		res = append(res, PRFile{
			Filename:  name,
			Status:    ch.Status,
			Additions: ch.Additions,
			Deletions: ch.Deletions,
		})
	}
	return res, nil
}

func (c *GitLabClient) ListPRCommits(ctx context.Context, installID int64, owner, repo string, number int) ([]Commit, error) {
	path := fmt.Sprintf("/projects/%s/merge_requests/%d/commits?per_page=100", c.projectPath(owner, repo), number)
	var batch []glCommit
	if err := c.do(ctx, "GET", path, nil, &batch); err != nil {
		return nil, err
	}
	return c.glCommitsToCommit(batch), nil
}

func (c *GitLabClient) glCommitsToCommit(list []glCommit) []Commit {
	out := make([]Commit, 0, len(list))
	for _, cm := range list {
		out = append(out, Commit{
			SHA:     cm.ID,
			HTMLURL: cm.WebURL,
			Commit: struct {
				Message string    `json:"message"`
				Author  struct {
					Name string    `json:"name"`
					Date time.Time `json:"date"`
				} `json:"author"`
			}{Message: cm.Title, Author: struct {
				Name string    `json:"name"`
				Date time.Time `json:"date"`
			}{Name: cm.AuthorName, Date: cm.AuthoredAt}},
		})
	}
	return out
}

// --- CI / repo surface ---

func (c *GitLabClient) ListCheckRuns(ctx context.Context, installID int64, owner, repo, sha string) ([]CheckRun, error) {
	path := fmt.Sprintf("/projects/%s/pipelines?sha=%s&per_page=100", c.projectPath(owner, repo), url.QueryEscape(sha))
	var batch []glPipeline
	if err := c.do(ctx, "GET", path, nil, &batch); err != nil {
		return nil, err
	}
	res := make([]CheckRun, 0, len(batch))
	for _, p := range batch {
		st, concl := glPipelineState(p.Status)
		res = append(res, CheckRun{
			Name:       "pipeline",
			Status:     st,
			Conclusion: concl,
			HTMLURL:    p.WebURL,
		})
	}
	return res, nil
}

func (c *GitLabClient) ListBranches(ctx context.Context, installID int64, owner, repo string) ([]Branch, error) {
	path := fmt.Sprintf("/projects/%s/repository/branches?per_page=100", c.projectPath(owner, repo))
	var batch []glBranch
	if err := c.do(ctx, "GET", path, nil, &batch); err != nil {
		return nil, err
	}
	res := make([]Branch, 0, len(batch))
	for _, b := range batch {
		res = append(res, Branch(b))
	}
	return res, nil
}

func (c *GitLabClient) ListCommits(ctx context.Context, installID int64, owner, repo, branch string) ([]Commit, error) {
	return c.ListCommitsPaged(ctx, installID, owner, repo, branch, 15)
}

func (c *GitLabClient) ListCommitsPaged(ctx context.Context, installID int64, owner, repo, branch string, perPage int) ([]Commit, error) {
	if perPage <= 0 || perPage > 100 {
		perPage = 30
	}
	path := fmt.Sprintf("/projects/%s/repository/commits?ref_name=%s&per_page=%d",
		c.projectPath(owner, repo), url.QueryEscape(branch), perPage)
	var batch []glCommit
	if err := c.do(ctx, "GET", path, nil, &batch); err != nil {
		return nil, err
	}
	return c.glCommitsToCommit(batch), nil
}

func (c *GitLabClient) GetCommit(ctx context.Context, installID int64, owner, repo, sha string) (*CommitDetail, error) {
	path := fmt.Sprintf("/projects/%s/repository/commits/%s", c.projectPath(owner, repo), url.PathEscape(sha))
	var cm glCommit
	if err := c.do(ctx, "GET", path, nil, &cm); err != nil {
		return nil, err
	}
	out := CommitDetail{
		SHA:     cm.ID,
		HTMLURL: cm.WebURL,
		Commit: struct {
			Message string    `json:"message"`
			Author  struct {
				Name string    `json:"name"`
				Date time.Time `json:"date"`
			} `json:"author"`
		}{Message: cm.Title, Author: struct {
			Name string    `json:"name"`
			Date time.Time `json:"date"`
		}{Name: cm.AuthorName, Date: cm.AuthoredAt}},
	}
	return &out, nil
}

func (c *GitLabClient) RepoTree(ctx context.Context, installID int64, owner, repo, branch string) ([]TreeEntry, bool, error) {
	path := fmt.Sprintf("/projects/%s/repository/tree?ref=%s&recursive=1&per_page=10000",
		c.projectPath(owner, repo), url.QueryEscape(branch))
	var batch []glTreeEntry
	if err := c.do(ctx, "GET", path, nil, &batch); err != nil {
		return nil, false, err
	}
	res := make([]TreeEntry, 0, len(batch))
	for _, e := range batch {
		res = append(res, TreeEntry{Path: e.Path, Type: e.Type})
	}
	return res, false, nil
}

func (c *GitLabClient) RepoFile(ctx context.Context, installID int64, owner, repo, path, branch string) (string, int64, error) {
	full := fmt.Sprintf("/projects/%s/repository/files/%s/raw?ref=%s",
		c.projectPath(owner, repo), url.PathEscape(path), url.QueryEscape(branch))
	req, err := http.NewRequestWithContext(ctx, "GET", c.baseURL+full, nil)
	if err != nil {
		return "", 0, err
	}
	req.Header.Set("PRIVATE-TOKEN", c.token)
	res, err := c.hc.Do(req)
	if err != nil {
		return "", 0, err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		return "", 0, fmt.Errorf("gitlab GET %s: %s: %s", full, res.Status, raw)
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, 256*1024+1))
	if err != nil {
		return "", 0, err
	}
	if len(raw) > 256*1024 {
		return "", 0, fmt.Errorf("file exceeds 256KB")
	}
	return string(raw), int64(len(raw)), nil
}

func glPipelineState(s string) (status, conclusion string) {
	switch strings.ToLower(s) {
	case "success":
		return "completed", "success"
	case "failed":
		return "completed", "failure"
	case "canceled":
		return "completed", "cancelled"
	case "skipped":
		return "completed", "skipped"
	case "running", "pending":
		return "in_progress", ""
	default:
		return s, ""
	}
}

func (c *GitLabClient) ListWorkflowRuns(ctx context.Context, installID int64, owner, repo string, perPage int) ([]WorkflowRun, error) {
	if perPage <= 0 || perPage > 100 {
		perPage = 20
	}
	path := fmt.Sprintf("/projects/%s/pipelines?per_page=%d", c.projectPath(owner, repo), perPage)
	var batch []glPipeline
	if err := c.do(ctx, "GET", path, nil, &batch); err != nil {
		return nil, err
	}
	res := make([]WorkflowRun, 0, len(batch))
	for _, p := range batch {
		st, concl := glPipelineState(p.Status)
		res = append(res, WorkflowRun{
			ID:         p.ID,
			Name:       fmt.Sprintf("pipeline #%d", p.ID),
			Status:     st,
			Conclusion: concl,
			Event:      "pipeline",
			HeadBranch: p.Ref,
			HeadSHA:    p.SHA,
			RunNumber:  int(p.ID),
			RunAttempt: 1,
			HTMLURL:    p.WebURL,
			CreatedAt:  p.CreatedAt,
			UpdatedAt:  p.UpdatedAt,
		})
	}
	return res, nil
}

func (c *GitLabClient) RerunWorkflowRun(ctx context.Context, installID int64, owner, repo string, runID int64) error {
	path := fmt.Sprintf("/projects/%s/pipelines/%d/retry", c.projectPath(owner, repo), runID)
	return c.do(ctx, "POST", path, nil, nil)
}

// --- labels / assignees / repo metadata ---

func (c *GitLabClient) ListRepoLabels(ctx context.Context, installID int64, owner, repo string) ([]RepoLabel, error) {
	path := fmt.Sprintf("/projects/%s/labels?per_page=100", c.projectPath(owner, repo))
	var batch []glLabel
	if err := c.do(ctx, "GET", path, nil, &batch); err != nil {
		return nil, err
	}
	res := make([]RepoLabel, 0, len(batch))
	for _, l := range batch {
		res = append(res, RepoLabel(l))
	}
	return res, nil
}

func (c *GitLabClient) CreateRepoLabel(ctx context.Context, installID int64, owner, repo, name, color, description string) (*RepoLabel, error) {
	path := fmt.Sprintf("/projects/%s/labels", c.projectPath(owner, repo))
	payload, _ := json.Marshal(map[string]string{"name": name, "color": color, "description": description})
	var l glLabel
	if err := c.do(ctx, "POST", path, bytes.NewReader(payload), &l); err != nil {
		return nil, err
	}
	return &RepoLabel{Name: l.Name, Color: l.Color, Description: l.Description}, nil
}

func (c *GitLabClient) ListRepoAssignees(ctx context.Context, installID int64, owner, repo string) ([]GHUser, error) {
	path := fmt.Sprintf("/projects/%s/members/all?per_page=100", c.projectPath(owner, repo))
	var batch []struct {
		Username  string `json:"username"`
		AvatarURL string `json:"avatar_url"`
	}
	if err := c.do(ctx, "GET", path, nil, &batch); err != nil {
		return nil, err
	}
	res := make([]GHUser, 0, len(batch))
	for _, m := range batch {
		res = append(res, GHUser{Login: m.Username, AvatarURL: m.AvatarURL, Type: "User"})
	}
	return res, nil
}

func (c *GitLabClient) ListPRCommentCounts(ctx context.Context, installID int64, owner, repo, state string) (map[int]int, error) {
	path := fmt.Sprintf("/projects/%s/merge_requests?state=%s&per_page=100", c.projectPath(owner, repo), url.QueryEscape(glQueryState(state)))
	var batch []glMergeRequest
	if err := c.do(ctx, "GET", path, nil, &batch); err != nil {
		return nil, err
	}
	counts := make(map[int]int, len(batch))
	for _, m := range batch {
		counts[m.IID] = m.UserNotesCount
	}
	return counts, nil
}
