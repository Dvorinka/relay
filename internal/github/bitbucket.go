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

const defaultBitbucketAPIBase = "https://api.bitbucket.org/2.0"

// BitbucketClient talks to Bitbucket Cloud (API 2.0) using an app password
// or OAuth access token as a Bearer token. Bitbucket identifies repositories
// by workspace/repo-slug and pull requests/issues by numeric id.
type BitbucketClient struct {
	hc      *http.Client
	baseURL string
	token   string
}

func NewBitbucketClient(token, baseURL string) *BitbucketClient {
	if baseURL == "" {
		baseURL = defaultBitbucketAPIBase
	}
	baseURL = strings.TrimSuffix(baseURL, "/")
	return &BitbucketClient{
		hc:      &http.Client{Timeout: 15 * time.Second},
		baseURL: baseURL,
		token:   token,
	}
}

var _ Provider = (*BitbucketClient)(nil)

// bbPath builds a Bitbucket API path for a workspace/repository.
func (c *BitbucketClient) bbPath(workspace, repo, suffix string) string {
	return fmt.Sprintf("/repositories/%s/%s%s", url.PathEscape(workspace), url.PathEscape(repo), suffix)
}

func (c *BitbucketClient) do(ctx context.Context, method, path string, body io.Reader, out any) error {
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	res, err := c.hc.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		return fmt.Errorf("bitbucket %s %s: %s: %s", method, path, res.Status, raw)
	}
	if out != nil {
		return json.NewDecoder(res.Body).Decode(out)
	}
	return nil
}

// --- bitbucket response types ---

type bbRepo struct {
	Name    string `json:"name"`
	Slug    string `json:"slug"`
	FullName string `json:"full_name"`
	IsPrivate bool   `json:"is_private"`
	Description string `json:"description"`
	Mainbranch struct {
		Name string `json:"name"`
	} `json:"mainbranch"`
	Links struct {
		HTML struct {
			Href string `json:"href"`
		} `json:"html"`
	} `json:"links"`
	Owner struct {
		DisplayName string `json:"display_name"`
		UUID        string `json:"uuid"`
	} `json:"owner"`
	UpdatedOn time.Time `json:"updated_on"`
}

type bbIssue struct {
	ID      int       `json:"id"`
	Title   string    `json:"title"`
	State   string    `json:"state"`
	Content struct {
		Raw string `json:"raw"`
	} `json:"content"`
	Reporter struct {
		DisplayName string `json:"display_name"`
		Links struct {
			Avatar struct {
				Href string `json:"href"`
			} `json:"avatar"`
		} `json:"links"`
	} `json:"reporter"`
	UpdatedOn time.Time `json:"updated_on"`
	CreatedOn time.Time `json:"created_on"`
	Links struct {
		HTML struct {
			Href string `json:"href"`
		} `json:"html"`
	} `json:"links"`
}

type bbPullRequest struct {
	ID           int    `json:"id"`
	Title        string `json:"title"`
	State        string `json:"state"`
	Draft        bool   `json:"draft"`
	Description  string `json:"description"`
	CommentCount int    `json:"comment_count"`
	Author       struct {
		DisplayName string `json:"display_name"`
		Links       struct {
			Avatar struct {
				Href string `json:"href"`
			} `json:"avatar"`
		} `json:"links"`
	} `json:"author"`
	Source struct {
		Branch struct {
			Name string `json:"name"`
		} `json:"branch"`
		Commit struct {
			Hash string `json:"hash"`
		} `json:"commit"`
	} `json:"source"`
	Destination struct {
		Branch struct {
			Name string `json:"name"`
		} `json:"branch"`
	} `json:"destination"`
	Participants []struct {
		Approved bool   `json:"approved"`
		State    string `json:"state"`
		User     struct {
			DisplayName string `json:"display_name"`
			Links       struct {
				Avatar struct {
					Href string `json:"href"`
				} `json:"avatar"`
			} `json:"links"`
		} `json:"user"`
	} `json:"participants"`
	Links struct {
		HTML struct {
			Href string `json:"href"`
		} `json:"html"`
	} `json:"links"`
	UpdatedOn time.Time `json:"updated_on"`
	CreatedOn time.Time `json:"created_on"`
}

type bbCommit struct {
	Hash     string    `json:"hash"`
	Message  string    `json:"message"`
	Author struct {
		Raw string `json:"raw"`
	} `json:"author"`
	Date     time.Time `json:"date"`
	Links struct {
		HTML struct {
			Href string `json:"href"`
		} `json:"html"`
	} `json:"links"`
}

type bbBranch struct {
	Name string `json:"name"`
}

type bbPipeline struct {
	UUID        string `json:"uuid"`
	BuildNumber int    `json:"build_number"`
	State       struct {
		Name   string `json:"name"`
		Result struct {
			Name string `json:"name"`
		} `json:"result"`
	} `json:"state"`
	Target struct {
		Commit struct {
			Hash string `json:"hash"`
		} `json:"commit"`
		RefName string `json:"ref_name"`
	} `json:"target"`
	Links struct {
		HTML struct {
			Href string `json:"href"`
		} `json:"html"`
	} `json:"links"`
	CreatedOn time.Time `json:"created_on"`
	UpdatedOn time.Time `json:"updated_on"`
}

// IsPAT reports that this client authenticates with a token.
func (c *BitbucketClient) IsPAT() bool { return c.token != "" }

// --- repos ---

func (c *BitbucketClient) ListViewerRepos(ctx context.Context) ([]Repo, error) {
	return c.listRepos(ctx, "/repositories?role=member&pagelen=100")
}

func (c *BitbucketClient) ListInstallationRepos(ctx context.Context, installID int64) ([]Repo, error) {
	return c.ListViewerRepos(ctx)
}

func (c *BitbucketClient) listRepos(ctx context.Context, path string) ([]Repo, error) {
	var out []Repo
	next := path
	for pages := 0; pages < maxImportPages && next != ""; pages++ {
		var page struct {
			Values []bbRepo `json:"values"`
			Next   string   `json:"next"`
		}
		if err := c.do(ctx, "GET", next, nil, &page); err != nil {
			return nil, err
		}
		for _, r := range page.Values {
			out = append(out, Repo{
				Name:          r.Slug,
				FullName:      r.FullName,
				DefaultBranch: r.Mainbranch.Name,
				Description:   r.Description,
				Owner:         struct{ AvatarURL string `json:"avatar_url"` }{},
			})
		}
		next = page.Next
		if next != "" {
			// page.Next is an absolute URL; keep the path relative to baseURL
			// so c.do's baseURL prepend doesn't duplicate /2.0
			next = strings.TrimPrefix(next, c.baseURL)
		}
	}
	return out, nil
}

// --- issues ---

func (c *BitbucketClient) ListIssuesAll(ctx context.Context, installID int64, owner, repo string) ([]GHIssue, error) {
	return c.bbIssues(ctx, owner, repo, "", maxImportPages)
}

func (c *BitbucketClient) ListIssues(ctx context.Context, installID int64, owner, repo string) ([]GHIssue, error) {
	return c.bbIssues(ctx, owner, repo, "", 1)
}

func (c *BitbucketClient) ListIssuesWithState(ctx context.Context, installID int64, owner, repo, state string) ([]GHIssue, error) {
	return c.bbIssues(ctx, owner, repo, state, 1)
}

func (c *BitbucketClient) ListIssuesRecently(ctx context.Context, installID int64, owner, repo string) ([]GHIssue, error) {
	path := fmt.Sprintf("%s/issues?sort=updated_on&pagelen=50", c.bbPath(owner, repo, ""))
	var page struct {
		Values []bbIssue `json:"values"`
	}
	if err := c.do(ctx, "GET", path, nil, &page); err != nil {
		return nil, err
	}
	return c.bbIssuesToGH(page.Values), nil
}

func (c *BitbucketClient) bbIssues(ctx context.Context, owner, repo, state string, pages int) ([]GHIssue, error) {
	path := c.bbPath(owner, repo, "/issues?pagelen=100")
	if state != "" {
		path += "&state=" + url.QueryEscape(state)
	}
	var out []GHIssue
	next := path
	for p := 0; p < pages && next != ""; p++ {
		var page struct {
			Values []bbIssue `json:"values"`
			Next   string   `json:"next"`
		}
		if err := c.do(ctx, "GET", next, nil, &page); err != nil {
			return nil, err
		}
		for _, i := range page.Values {
			out = append(out, c.bbIssueToGH(i))
		}
		next = page.Next
		if next != "" {
			next = strings.TrimPrefix(next, c.baseURL)
		}
	}
	return out, nil
}

func bbIssueState(s string) string {
	switch strings.ToLower(s) {
	case "new", "open", "submitted", "on hold":
		return "open"
	default:
		return "closed"
	}
}

func (c *BitbucketClient) bbIssueToGH(i bbIssue) GHIssue {
	return GHIssue{
		Number:    i.ID,
		Title:     i.Title,
		State:     bbIssueState(i.State),
		HTMLURL:   i.Links.HTML.Href,
		Body:      i.Content.Raw,
		CreatedAt: i.CreatedOn,
		UpdatedAt: i.UpdatedOn,
		User: struct {
			Login     string `json:"login"`
			AvatarURL string `json:"avatar_url"`
			Type      string `json:"type"`
		}{Login: i.Reporter.DisplayName, AvatarURL: i.Reporter.Links.Avatar.Href, Type: "User"},
	}
}

func (c *BitbucketClient) bbIssuesToGH(list []bbIssue) []GHIssue {
	out := make([]GHIssue, 0, len(list))
	for _, i := range list {
		out = append(out, c.bbIssueToGH(i))
	}
	return out
}

func (c *BitbucketClient) GetIssue(ctx context.Context, installID int64, owner, repo string, number int) (*GHIssue, error) {
	path := fmt.Sprintf("%s/issues/%d", c.bbPath(owner, repo, ""), number)
	var i bbIssue
	if err := c.do(ctx, "GET", path, nil, &i); err != nil {
		return nil, err
	}
	gh := c.bbIssueToGH(i)
	return &gh, nil
}

func (c *BitbucketClient) CreateIssue(ctx context.Context, installID int64, owner, repo, title, body string) (*GHIssue, error) {
	path := fmt.Sprintf("%s/issues", c.bbPath(owner, repo, ""))
	payload, _ := json.Marshal(map[string]any{
		"title": title,
		"content": map[string]string{"raw": body},
	})
	var i bbIssue
	if err := c.do(ctx, "POST", path, bytes.NewReader(payload), &i); err != nil {
		return nil, err
	}
	gh := c.bbIssueToGH(i)
	return &gh, nil
}

func (c *BitbucketClient) SetIssueState(ctx context.Context, installID int64, owner, repo string, number int, state string) error {
	path := fmt.Sprintf("%s/issues/%d", c.bbPath(owner, repo, ""), number)
	payload, _ := json.Marshal(map[string]string{"state": state})
	return c.do(ctx, "PATCH", path, bytes.NewReader(payload), nil)
}

func (c *BitbucketClient) UpdateIssue(ctx context.Context, installID int64, owner, repo string, number int, patch IssuePatch) (*GHIssue, error) {
	path := fmt.Sprintf("%s/issues/%d", c.bbPath(owner, repo, ""), number)
	fields := map[string]any{}
	if patch.Title != "" {
		fields["title"] = patch.Title
	}
	if patch.Body != nil {
		fields["content"] = map[string]string{"raw": *patch.Body}
	}
	if patch.Labels != nil {
		fields["labels"] = patch.Labels
	}
	if len(fields) == 0 {
		return c.GetIssue(ctx, installID, owner, repo, number)
	}
	payload, _ := json.Marshal(fields)
	var i bbIssue
	if err := c.do(ctx, "PATCH", path, bytes.NewReader(payload), &i); err != nil {
		return nil, err
	}
	gh := c.bbIssueToGH(i)
	return &gh, nil
}

func (c *BitbucketClient) CreateIssueComment(ctx context.Context, installID int64, owner, repo string, number int, body string) error {
	path := fmt.Sprintf("%s/issues/%d/comments", c.bbPath(owner, repo, ""), number)
	payload, _ := json.Marshal(map[string]any{"content": map[string]string{"raw": body}})
	return c.do(ctx, "POST", path, bytes.NewReader(payload), nil)
}

func (c *BitbucketClient) ListIssueComments(ctx context.Context, installID int64, owner, repo string, number int) ([]GHIssueComment, error) {
	path := fmt.Sprintf("%s/issues/%d/comments?pagelen=100", c.bbPath(owner, repo, ""), number)
	var page struct {
		Values []struct {
			Content struct { Raw string `json:"raw"` } `json:"content"`
			User struct {
				DisplayName string `json:"display_name"`
				Links struct {
					Avatar struct { Href string `json:"href"` } `json:"avatar"`
				} `json:"links"`
			} `json:"user"`
			CreatedOn time.Time `json:"created_on"`
		} `json:"values"`
	}
	if err := c.do(ctx, "GET", path, nil, &page); err != nil {
		return nil, err
	}
	res := make([]GHIssueComment, 0, len(page.Values))
	for _, n := range page.Values {
		res = append(res, GHIssueComment{
			Body:      n.Content.Raw,
			CreatedAt: n.CreatedOn,
			User: struct {
				Login     string `json:"login"`
				AvatarURL string `json:"avatar_url"`
				Type      string `json:"type"`
			}{Login: n.User.DisplayName, AvatarURL: n.User.Links.Avatar.Href, Type: "User"},
		})
	}
	return res, nil
}

// --- pull requests ---

func (c *BitbucketClient) ListPRs(ctx context.Context, installID int64, owner, repo string) ([]PR, error) {
	return c.bbPRs(ctx, owner, repo, "OPEN", 1)
}

func (c *BitbucketClient) ListPRsWithState(ctx context.Context, installID int64, owner, repo, state string) ([]PR, error) {
	return c.bbPRs(ctx, owner, repo, state, 1)
}

func (c *BitbucketClient) ListPRsAll(ctx context.Context, installID int64, owner, repo string) ([]PR, error) {
	return c.bbPRs(ctx, owner, repo, "", maxImportPages)
}

func (c *BitbucketClient) ListPRsRecently(ctx context.Context, installID int64, owner, repo string) ([]PR, error) {
	path := fmt.Sprintf("%s/pullrequests?sort=updated_on&pagelen=50", c.bbPath(owner, repo, ""))
	var page struct {
		Values []bbPullRequest `json:"values"`
	}
	if err := c.do(ctx, "GET", path, nil, &page); err != nil {
		return nil, err
	}
	return c.bbPRsToPR(page.Values), nil
}

func bbPRQueryStates(state string) string {
	switch strings.ToLower(state) {
	case "open":
		return "state=OPEN"
	case "closed":
		return "state=MERGED&state=DECLINED"
	default:
		return "state=OPEN&state=MERGED&state=DECLINED"
	}
}

func (c *BitbucketClient) bbPRs(ctx context.Context, owner, repo, state string, pages int) ([]PR, error) {
	path := fmt.Sprintf("%s/pullrequests?pagelen=100&%s", c.bbPath(owner, repo, ""), bbPRQueryStates(state))
	var out []PR
	next := path
	for p := 0; p < pages && next != ""; p++ {
		var page struct {
			Values []bbPullRequest `json:"values"`
			Next   string   `json:"next"`
		}
		if err := c.do(ctx, "GET", next, nil, &page); err != nil {
			return nil, err
		}
		for _, m := range page.Values {
			out = append(out, c.bbPRToPR(m))
		}
		next = page.Next
		if next != "" {
			next = strings.TrimPrefix(next, c.baseURL)
		}
	}
	return out, nil
}

func (c *BitbucketClient) bbPRToPR(m bbPullRequest) PR {
	merged := strings.EqualFold(m.State, "MERGED")
	var mergedAt *time.Time
	if merged && !m.UpdatedOn.IsZero() {
		t := m.UpdatedOn
		mergedAt = &t
	}
	return PR{
		Number:    m.ID,
		Title:     m.Title,
		State:     bbPRState(m.State),
		Merged:    merged,
		MergedAt:  mergedAt,
		HTMLURL:   m.Links.HTML.Href,
		Draft:     m.Draft,
		CreatedAt: m.CreatedOn,
		UpdatedAt: m.UpdatedOn,
		Head: struct {
			Ref string `json:"ref"`
			SHA string `json:"sha"`
		}{Ref: m.Source.Branch.Name, SHA: m.Source.Commit.Hash},
		Base: struct {
			Ref string `json:"ref"`
		}{Ref: m.Destination.Branch.Name},
		User: struct {
			Login     string `json:"login"`
			AvatarURL string `json:"avatar_url"`
			Type      string `json:"type"`
		}{Login: m.Author.DisplayName, AvatarURL: m.Author.Links.Avatar.Href, Type: "User"},
	}
}

func bbPRState(s string) string {
	switch strings.ToUpper(s) {
	case "OPEN":
		return "open"
	case "MERGED", "DECLINED", "SUPERSEDED":
		return "closed"
	default:
		return strings.ToLower(s)
	}
}

func (c *BitbucketClient) bbPRsToPR(list []bbPullRequest) []PR {
	out := make([]PR, 0, len(list))
	for _, m := range list {
		out = append(out, c.bbPRToPR(m))
	}
	return out
}

func (c *BitbucketClient) GetPR(ctx context.Context, installID int64, owner, repo string, number int) (*PR, error) {
	path := fmt.Sprintf("%s/pullrequests/%d", c.bbPath(owner, repo, ""), number)
	var m bbPullRequest
	if err := c.do(ctx, "GET", path, nil, &m); err != nil {
		return nil, err
	}
	pr := c.bbPRToPR(m)
	return &pr, nil
}

func (c *BitbucketClient) CreatePR(ctx context.Context, installID int64, owner, repo, head, base, title, body string, draft bool) (*PR, error) {
	path := fmt.Sprintf("%s/pullrequests", c.bbPath(owner, repo, ""))
	payload, _ := json.Marshal(map[string]any{
		"title": title, "description": body,
		"source": map[string]any{"branch": map[string]string{"name": head}},
		"destination": map[string]any{"branch": map[string]string{"name": base}},
	})
	var m bbPullRequest
	if err := c.do(ctx, "POST", path, bytes.NewReader(payload), &m); err != nil {
		return nil, err
	}
	pr := c.bbPRToPR(m)
	return &pr, nil
}

func (c *BitbucketClient) SetPRState(ctx context.Context, installID int64, owner, repo string, number int, state string) (*PR, error) {
	path := fmt.Sprintf("%s/pullrequests/%d/decline", c.bbPath(owner, repo, ""), number)
	if state == "open" {
		path = fmt.Sprintf("%s/pullrequests/%d", c.bbPath(owner, repo, ""), number)
	}
	var m bbPullRequest
	if err := c.do(ctx, "POST", path, nil, &m); err != nil {
		return nil, err
	}
	pr := c.bbPRToPR(m)
	return &pr, nil
}

func (c *BitbucketClient) MergePR(ctx context.Context, installID int64, owner, repo string, number int, method, commitTitle, commitMessage string) (*MergeResult, error) {
	path := fmt.Sprintf("%s/pullrequests/%d/merge", c.bbPath(owner, repo, ""), number)
	fields := map[string]string{}
	if commitMessage != "" {
		fields["message"] = commitMessage
	}
	if commitTitle != "" {
		fields["title"] = commitTitle
	}
	payload, _ := json.Marshal(fields)
	var out struct {
		MergeCommit struct {
			Hash string `json:"hash"`
		} `json:"merge_commit"`
		Merged bool `json:"merged"`
	}
	if err := c.do(ctx, "POST", path, bytes.NewReader(payload), &out); err != nil {
		return nil, err
	}
	return &MergeResult{Merged: out.Merged, SHA: out.MergeCommit.Hash}, nil
}

func (c *BitbucketClient) CreatePRReview(ctx context.Context, installID int64, owner, repo string, number int, event, body string) error {
	ev := strings.ToUpper(strings.TrimSpace(event))
	switch ev {
	case "APPROVE":
		path := fmt.Sprintf("%s/pullrequests/%d/approve", c.bbPath(owner, repo, ""), number)
		if err := c.do(ctx, "POST", path, nil, nil); err != nil {
			return err
		}
	case "REQUEST_CHANGES":
		path := fmt.Sprintf("%s/pullrequests/%d/request-changes", c.bbPath(owner, repo, ""), number)
		if err := c.do(ctx, "POST", path, nil, nil); err != nil {
			return err
		}
	}
	if note := strings.TrimSpace(body); note != "" {
		path := fmt.Sprintf("%s/pullrequests/%d/comments", c.bbPath(owner, repo, ""), number)
		payload, _ := json.Marshal(map[string]any{"content": map[string]string{"raw": note}})
		return c.do(ctx, "POST", path, bytes.NewReader(payload), nil)
	}
	return nil
}

func (c *BitbucketClient) ListPRReviews(ctx context.Context, installID int64, owner, repo string, number int) ([]PRReview, error) {
	path := fmt.Sprintf("%s/pullrequests/%d", c.bbPath(owner, repo, ""), number)
	var m bbPullRequest
	if err := c.do(ctx, "GET", path, nil, &m); err != nil {
		return nil, err
	}
	res := make([]PRReview, 0, len(m.Participants))
	for _, p := range m.Participants {
		var st string
		if p.Approved || strings.EqualFold(p.State, "approved") {
			st = "APPROVED"
		} else if strings.EqualFold(p.State, "changes_requested") {
			st = "CHANGES_REQUESTED"
		} else {
			continue
		}
		res = append(res, PRReview{
			User: struct {
				Login     string `json:"login"`
				AvatarURL string `json:"avatar_url"`
				Type      string `json:"type"`
			}{Login: p.User.DisplayName, AvatarURL: p.User.Links.Avatar.Href, Type: "User"},
			State: st,
		})
	}
	return res, nil
}

func (c *BitbucketClient) ListPRFiles(ctx context.Context, installID int64, owner, repo string, number int) ([]PRFile, error) {
	path := fmt.Sprintf("%s/pullrequests/%d/patches", c.bbPath(owner, repo, ""), number)
	var out struct {
		Values []struct {
			New struct {
				Path string `json:"path"`
				Type string `json:"type"`
			} `json:"new"`
			LinesAdded   int `json:"lines_added"`
			LinesRemoved int `json:"lines_removed"`
		} `json:"values"`
	}
	if err := c.do(ctx, "GET", path, nil, &out); err != nil {
		return nil, err
	}
	res := make([]PRFile, 0, len(out.Values))
	for _, ch := range out.Values {
		res = append(res, PRFile{
			Filename:  ch.New.Path,
			Status:    bbFileStatus(ch.New.Type),
			Additions: ch.LinesAdded,
			Deletions: ch.LinesRemoved,
		})
	}
	return res, nil
}

func bbFileStatus(t string) string {
	switch t {
	case "added":
		return "added"
	case "modified":
		return "modified"
	case "removed":
		return "removed"
	default:
		return t
	}
}

func (c *BitbucketClient) ListPRCommits(ctx context.Context, installID int64, owner, repo string, number int) ([]Commit, error) {
	path := fmt.Sprintf("%s/pullrequests/%d/commits?pagelen=100", c.bbPath(owner, repo, ""), number)
	var page struct {
		Values []bbCommit `json:"values"`
	}
	if err := c.do(ctx, "GET", path, nil, &page); err != nil {
		return nil, err
	}
	return c.bbCommitsToCommit(page.Values), nil
}

func (c *BitbucketClient) bbCommitsToCommit(list []bbCommit) []Commit {
	out := make([]Commit, 0, len(list))
	for _, cm := range list {
		out = append(out, Commit{
			SHA:     cm.Hash,
			HTMLURL: cm.Links.HTML.Href,
			Commit: struct {
				Message string    `json:"message"`
				Author  struct {
					Name string    `json:"name"`
					Date time.Time `json:"date"`
				} `json:"author"`
			}{Message: cm.Message, Author: struct {
				Name string    `json:"name"`
				Date time.Time `json:"date"`
			}{Name: cm.Author.Raw, Date: cm.Date}},
		})
	}
	return out
}

// --- CI / repo surface ---

func bbPipelineState(name, result string) (status, conclusion string) {
	switch strings.ToUpper(name) {
	case "COMPLETED":
		switch strings.ToUpper(result) {
		case "SUCCESSFUL":
			return "completed", "success"
		case "FAILED", "ERROR":
			return "completed", "failure"
		case "STOPPED":
			return "completed", "cancelled"
		default:
			return "completed", strings.ToLower(result)
		}
	case "IN_PROGRESS", "PENDING":
		return "in_progress", ""
	default:
		return strings.ToLower(name), ""
	}
}

func (c *BitbucketClient) ListCheckRuns(ctx context.Context, installID int64, owner, repo, sha string) ([]CheckRun, error) {
	path := fmt.Sprintf("%s/pipelines?pagelen=100", c.bbPath(owner, repo, ""))
	if sha != "" {
		path += "&commit=" + url.QueryEscape(sha)
	}
	var page struct {
		Values []bbPipeline `json:"values"`
	}
	if err := c.do(ctx, "GET", path, nil, &page); err != nil {
		return nil, err
	}
	res := make([]CheckRun, 0, len(page.Values))
	for _, p := range page.Values {
		st, concl := bbPipelineState(p.State.Name, p.State.Result.Name)
		res = append(res, CheckRun{
			Name:       "pipeline",
			Status:     st,
			Conclusion: concl,
			HTMLURL:    p.Links.HTML.Href,
		})
	}
	return res, nil
}

func (c *BitbucketClient) ListBranches(ctx context.Context, installID int64, owner, repo string) ([]Branch, error) {
	path := fmt.Sprintf("%s/refs/branches?pagelen=100", c.bbPath(owner, repo, ""))
	var page struct {
		Values []bbBranch `json:"values"`
	}
	if err := c.do(ctx, "GET", path, nil, &page); err != nil {
		return nil, err
	}
	res := make([]Branch, 0, len(page.Values))
	for _, b := range page.Values {
		res = append(res, Branch{Name: b.Name, Protected: false})
	}
	return res, nil
}

func (c *BitbucketClient) ListCommits(ctx context.Context, installID int64, owner, repo, branch string) ([]Commit, error) {
	return c.ListCommitsPaged(ctx, installID, owner, repo, branch, 15)
}

func (c *BitbucketClient) ListCommitsPaged(ctx context.Context, installID int64, owner, repo, branch string, perPage int) ([]Commit, error) {
	if perPage <= 0 || perPage > 100 {
		perPage = 30
	}
	path := fmt.Sprintf("%s/commits?pagelen=%d", c.bbPath(owner, repo, ""), perPage)
	if branch != "" {
		path += "&include=" + url.QueryEscape(branch)
	}
	var page struct {
		Values []bbCommit `json:"values"`
	}
	if err := c.do(ctx, "GET", path, nil, &page); err != nil {
		return nil, err
	}
	return c.bbCommitsToCommit(page.Values), nil
}

func (c *BitbucketClient) GetCommit(ctx context.Context, installID int64, owner, repo, sha string) (*CommitDetail, error) {
	path := fmt.Sprintf("%s/commits/%s", c.bbPath(owner, repo, ""), url.PathEscape(sha))
	var cm bbCommit
	if err := c.do(ctx, "GET", path, nil, &cm); err != nil {
		return nil, err
	}
	out := CommitDetail{
		SHA:     cm.Hash,
		HTMLURL: cm.Links.HTML.Href,
		Commit: struct {
			Message string    `json:"message"`
			Author  struct {
				Name string    `json:"name"`
				Date time.Time `json:"date"`
			} `json:"author"`
		}{Message: cm.Message, Author: struct {
			Name string    `json:"name"`
			Date time.Time `json:"date"`
		}{Name: cm.Author.Raw, Date: cm.Date}},
	}
	return &out, nil
}

func (c *BitbucketClient) RepoTree(ctx context.Context, installID int64, owner, repo, branch string) ([]TreeEntry, bool, error) {
	path := fmt.Sprintf("%s/src?pagelen=10000", c.bbPath(owner, repo, ""))
	if branch != "" {
		path += "?ref=" + url.QueryEscape(branch)
	}
	var page struct {
		Values []struct {
			Path string `json:"path"`
			Type string `json:"type"`
		} `json:"values"`
	}
	if err := c.do(ctx, "GET", path, nil, &page); err != nil {
		return nil, false, err
	}
	res := make([]TreeEntry, 0, len(page.Values))
	for _, e := range page.Values {
		res = append(res, TreeEntry{Path: e.Path, Type: e.Type})
	}
	return res, false, nil
}

func (c *BitbucketClient) RepoFile(ctx context.Context, installID int64, owner, repo, path, branch string) (string, int64, error) {
	full := fmt.Sprintf("%s/src/%s?ref=%s", c.bbPath(owner, repo, ""), url.PathEscape(path), url.QueryEscape(branch))
	req, err := http.NewRequestWithContext(ctx, "GET", c.baseURL+full, nil)
	if err != nil {
		return "", 0, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	res, err := c.hc.Do(req)
	if err != nil {
		return "", 0, err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		return "", 0, fmt.Errorf("bitbucket GET %s: %s: %s", full, res.Status, raw)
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

func (c *BitbucketClient) ListWorkflowRuns(ctx context.Context, installID int64, owner, repo string, perPage int) ([]WorkflowRun, error) {
	if perPage <= 0 || perPage > 100 {
		perPage = 20
	}
	path := fmt.Sprintf("%s/pipelines/?sort=-created_on&pagelen=%d", c.bbPath(owner, repo, ""), perPage)
	var page struct {
		Values []bbPipeline `json:"values"`
	}
	if err := c.do(ctx, "GET", path, nil, &page); err != nil {
		return nil, err
	}
	res := make([]WorkflowRun, 0, len(page.Values))
	for _, p := range page.Values {
		st, concl := bbPipelineState(p.State.Name, p.State.Result.Name)
		res = append(res, WorkflowRun{
			ID:         int64(p.BuildNumber),
			Name:       fmt.Sprintf("pipeline #%d", p.BuildNumber),
			Status:     st,
			Conclusion: concl,
			Event:      "pipeline",
			HeadBranch: p.Target.RefName,
			HeadSHA:    p.Target.Commit.Hash,
			RunNumber:  p.BuildNumber,
			RunAttempt: 1,
			HTMLURL:    p.Links.HTML.Href,
			CreatedAt:  p.CreatedOn,
			UpdatedAt:  p.UpdatedOn,
		})
	}
	return res, nil
}

func (c *BitbucketClient) RerunWorkflowRun(ctx context.Context, installID int64, owner, repo string, runID int64) error {
	return fmt.Errorf("bitbucket: pipeline rerun not supported via API")
}

// --- labels / assignees / repo metadata ---

func (c *BitbucketClient) ListRepoLabels(ctx context.Context, installID int64, owner, repo string) ([]RepoLabel, error) {
	// Bitbucket Cloud has no native repository labels.
	return []RepoLabel{}, nil
}

func (c *BitbucketClient) CreateRepoLabel(ctx context.Context, installID int64, owner, repo, name, color, description string) (*RepoLabel, error) {
	return nil, fmt.Errorf("bitbucket: repository labels not supported")
}

func (c *BitbucketClient) ListRepoAssignees(ctx context.Context, installID int64, owner, repo string) ([]GHUser, error) {
	path := fmt.Sprintf("%s/default-reviewers?pagelen=100", c.bbPath(owner, repo, ""))
	var page struct {
		Values []struct {
			DisplayName string `json:"display_name"`
			Links       struct {
				Avatar struct {
					Href string `json:"href"`
				} `json:"avatar"`
			} `json:"links"`
		} `json:"values"`
	}
	if err := c.do(ctx, "GET", path, nil, &page); err != nil {
		return []GHUser{}, nil
	}
	res := make([]GHUser, 0, len(page.Values))
	for _, u := range page.Values {
		res = append(res, GHUser{Login: u.DisplayName, AvatarURL: u.Links.Avatar.Href, Type: "User"})
	}
	return res, nil
}

func (c *BitbucketClient) ListPRCommentCounts(ctx context.Context, installID int64, owner, repo, state string) (map[int]int, error) {
	path := fmt.Sprintf("%s/pullrequests?pagelen=100&%s", c.bbPath(owner, repo, ""), bbPRQueryStates(state))
	var page struct {
		Values []bbPullRequest `json:"values"`
	}
	if err := c.do(ctx, "GET", path, nil, &page); err != nil {
		return nil, err
	}
	counts := make(map[int]int, len(page.Values))
	for _, m := range page.Values {
		counts[m.ID] = m.CommentCount
	}
	return counts, nil
}
