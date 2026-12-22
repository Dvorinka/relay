// Package realtime serves the SSE stream and the notification reads
// (unread counts, mentions) that power live UI updates.
package realtime

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Dvorinka/relay/internal/auth"
	"github.com/Dvorinka/relay/internal/db"
	"github.com/Dvorinka/relay/internal/events"
	"github.com/Dvorinka/relay/internal/httpx"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
)

// heartbeatFrame is emitted on both streams every 25s. It goes out as a
// data: frame rather than an SSE comment so clients can watchdog on it —
// comment lines never reach EventSource.onmessage or frame parsers.
const heartbeatFrame = "data: {\"type\":\"heartbeat\",\"project_id\":\"\"}\n\n"

const presenceViewingTTL = 45 * time.Second

// viewingKey isolates one browser tab/session for one user. The viewer id is
// client-generated and not a secret; scoping it by user stops one user from
// clobbering another's ephemeral state by guessing it.
type viewingKey struct {
	userID   [16]byte
	viewerID string
}

type viewingSession struct {
	projectID      [16]byte
	conversationID [16]byte
	expiresAt      time.Time
}

type userProjectKey struct {
	userID    [16]byte
	projectID [16]byte
}

type viewingPublication struct {
	userProjectKey
	conversationIDs []string
}

type Service struct {
	q   *db.Queries
	hub *events.Hub
	// online counts open /events streams per user — a user with at least
	// one live stream is "online". viewing is the same process-local ephemeral
	// plane, keyed by tab so multi-window use does not overwrite itself.
	mu      sync.Mutex
	online  map[[16]byte]int
	viewing map[viewingKey]viewingSession
}

func NewService(hub *events.Hub, pool *pgxpool.Pool) *Service {
	return &Service{q: db.New(pool), hub: hub, online: map[[16]byte]int{}, viewing: map[viewingKey]viewingSession{}}
}

func (s *Service) RegisterRoutes(priv gin.IRoutes) {
	priv.GET("/events", s.handleStream)
	priv.GET("/me/unread", s.handleUnread)
	priv.GET("/me/mentions", s.handleMentions)
	priv.GET("/me/questions", s.handleQuestions)
	priv.GET("/me/activity", s.handleActivity)
	priv.GET("/me/presence", s.handlePresence)
	priv.GET("/projects/:id/presence", s.handleProjectPresence)
	priv.POST("/projects/:id/presence/viewing", s.handleSetViewing)
	priv.GET("/users/:id/profile", s.handleUserProfile)
}

func uuidString(id [16]byte) string {
	u, _ := uuid.FromBytes(id[:])
	return u.String()
}

// conversationIDsForLocked aggregates one user's live viewing sessions in one
// project. The caller must hold s.mu. Ids are sorted so GETs and SSE frames
// are deterministic even though sessions are stored in a map.
func (s *Service) conversationIDsForLocked(userID, projectID [16]byte) []string {
	seen := map[string]bool{}
	for key, sess := range s.viewing {
		if key.userID != userID || sess.projectID != projectID {
			continue
		}
		seen[uuidString(sess.conversationID)] = true
	}
	ids := make([]string, 0, len(seen))
	for id := range seen {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func (s *Service) viewingPublicationLocked(userID, projectID [16]byte) viewingPublication {
	return viewingPublication{
		userProjectKey:  userProjectKey{userID: userID, projectID: projectID},
		conversationIDs: s.conversationIDsForLocked(userID, projectID),
	}
}

// sweepViewing expires dead tabs. Sweeping is driven by presence traffic rather
// than a goroutine: every live viewer heartbeats, so active projects clean
// themselves without a service-lifecycle leak in tests.
func (s *Service) sweepViewing(now time.Time) []viewingPublication {
	s.mu.Lock()
	defer s.mu.Unlock()
	pairs := map[userProjectKey]bool{}
	var expired bool
	for key, sess := range s.viewing {
		if sess.expiresAt.After(now) {
			continue
		}
		expired = true
		pairs[userProjectKey{userID: key.userID, projectID: sess.projectID}] = true
		delete(s.viewing, key)
	}
	if !expired {
		return nil
	}
	pubs := make([]viewingPublication, 0, len(pairs))
	for pair := range pairs {
		pubs = append(pubs, s.viewingPublicationLocked(pair.userID, pair.projectID))
	}
	return pubs
}

func (s *Service) removeViewingForUser(userID pgtype.UUID) []viewingPublication {
	s.mu.Lock()
	defer s.mu.Unlock()
	projects := map[[16]byte]bool{}
	for key, sess := range s.viewing {
		if key.userID != userID.Bytes {
			continue
		}
		projects[sess.projectID] = true
		delete(s.viewing, key)
	}
	if len(projects) == 0 {
		return nil
	}
	pubs := make([]viewingPublication, 0, len(projects))
	for projectID := range projects {
		pubs = append(pubs, s.viewingPublicationLocked(userID.Bytes, projectID))
	}
	return pubs
}

func (s *Service) publishViewing(pubs []viewingPublication) {
	for _, pub := range pubs {
		projectID, err := uuid.FromBytes(pub.projectID[:])
		if err != nil {
			continue
		}
		s.hub.Publish(events.Event{Type: "presence.viewing", ProjectID: projectID,
			Data: map[string]any{
				"user_id":          uuidString(pub.userID),
				"conversation_ids": pub.conversationIDs,
			}})
	}
}

func (s *Service) expireAndPublishViewing() {
	s.publishViewing(s.sweepViewing(time.Now()))
}

// mark tracks an /events stream open or close. On an online/offline
// transition it stamps last_seen_at and fans presence.update out to every
// project the user belongs to — the SSE membership gate does the rest.
func (s *Service) mark(userID pgtype.UUID, up bool) {
	var changed bool
	s.mu.Lock()
	n := s.online[userID.Bytes]
	if up {
		n++
	} else {
		n--
	}
	if n <= 0 {
		delete(s.online, userID.Bytes)
		changed = !up
	} else {
		s.online[userID.Bytes] = n
		changed = up && n == 1
	}
	s.mu.Unlock()
	if !changed {
		return
	}
	var viewingPubs []viewingPublication
	if !up {
		viewingPubs = s.removeViewingForUser(userID)
	}
	ctx := context.Background()
	_ = s.q.StampUserLastSeen(ctx, userID)
	projects, err := s.q.ListUserProjectIDs(ctx, userID)
	if err != nil {
		return
	}
	for _, pid := range projects {
		pu, _ := uuid.FromBytes(pid.Bytes[:])
		s.hub.Publish(events.Event{Type: "presence.update", ProjectID: pu,
			Data: map[string]any{"user_id": userID.String(), "online": up}})
	}
	s.publishViewing(viewingPubs)
}

func (s *Service) handlePresence(c *gin.Context) {
	visible, err := s.q.ListVisibleUserIDs(c, auth.CurrentUser(c).ID)
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", err.Error())
		return
	}
	s.mu.Lock()
	ids := make([]string, 0, len(s.online))
	for _, v := range visible {
		if _, ok := s.online[v.Bytes]; ok {
			ids = append(ids, v.String())
		}
	}
	s.mu.Unlock()
	c.JSON(http.StatusOK, gin.H{"online": ids})
}

// projectMemberForPresence scopes both presence verbs to the project in the
// path. Unknown projects are 404; existing projects outside the caller's
// workspace are 403, matching conversation gates.
func (s *Service) projectMemberForPresence(c *gin.Context) (pgtype.UUID, bool) {
	id, ok := httpx.PathUUID(c, "id")
	if !ok {
		return pgtype.UUID{}, false
	}
	if _, err := s.q.GetProjectByID(c.Request.Context(), id); err != nil {
		httpx.Error(c, http.StatusNotFound, "not_found", "project not found")
		return pgtype.UUID{}, false
	}
	if _, err := s.q.GetProjectForUser(c.Request.Context(), db.GetProjectForUserParams{
		ID: id, UserID: auth.CurrentUser(c).ID,
	}); err != nil {
		httpx.Error(c, http.StatusForbidden, "forbidden", "not a member of this workspace")
		return pgtype.UUID{}, false
	}
	return id, true
}

// handleProjectPresence is the project-scoped read side of viewing state.
// Keeping it off /me/presence prevents one shared workspace from learning
// which private-in-this-envelope project/conversation a user has open in
// another workspace.
func (s *Service) handleProjectPresence(c *gin.Context) {
	projectID, ok := s.projectMemberForPresence(c)
	if !ok {
		return
	}
	visible, err := s.q.ListProjectVisibleUserIDs(c.Request.Context(), projectID)
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	// Reads participate in expiry too; otherwise a project with no active
	// heartbeat writer would keep a stale viewer until the next mutation.
	s.expireAndPublishViewing()

	visibleSet := map[[16]byte]bool{}
	for _, id := range visible {
		visibleSet[id.Bytes] = true
	}
	online := make([]string, 0)
	viewingSets := map[string]map[string]bool{}
	s.mu.Lock()
	for _, id := range visible {
		if _, ok := s.online[id.Bytes]; ok {
			online = append(online, id.String())
		}
	}
	for key, sess := range s.viewing {
		if sess.projectID != projectID.Bytes || !visibleSet[key.userID] {
			continue
		}
		userID := uuidString(key.userID)
		if viewingSets[userID] == nil {
			viewingSets[userID] = map[string]bool{}
		}
		viewingSets[userID][uuidString(sess.conversationID)] = true
	}
	s.mu.Unlock()
	sort.Strings(online)
	viewing := map[string][]string{}
	for userID, set := range viewingSets {
		ids := make([]string, 0, len(set))
		for id := range set {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		viewing[userID] = ids
	}
	c.JSON(http.StatusOK, gin.H{"online": online, "viewing": viewing})
}

// handleSetViewing heartbeats one tab's current conversation. The same call
// with conversation_id null/empty clears that tab. State is memory-only and
// expires quickly; it is collaboration chrome, not an audit log.
func (s *Service) handleSetViewing(c *gin.Context) {
	projectID, ok := s.projectMemberForPresence(c)
	if !ok {
		return
	}
	var req struct {
		ViewerID       string  `json:"viewer_id"`
		ConversationID *string `json:"conversation_id"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "invalid body")
		return
	}
	if len(req.ViewerID) < 8 || len(req.ViewerID) > 80 || strings.TrimSpace(req.ViewerID) != req.ViewerID {
		httpx.Error(c, http.StatusBadRequest, "bad_request", "viewer_id must be 8-80 non-whitespace-padded chars")
		return
	}

	clear := req.ConversationID == nil || strings.TrimSpace(*req.ConversationID) == ""
	var conversationID pgtype.UUID
	if !clear {
		if err := conversationID.Scan(strings.TrimSpace(*req.ConversationID)); err != nil || !conversationID.Valid {
			httpx.Error(c, http.StatusBadRequest, "bad_request", "conversation_id must be a uuid")
			return
		}
		conv, err := s.q.GetConversationByID(c.Request.Context(), conversationID)
		if err != nil || conv.ProjectID.Bytes != projectID.Bytes {
			httpx.Error(c, http.StatusBadRequest, "bad_request", "conversation does not belong to this project")
			return
		}
		if conv.ExpiresAt.Valid && !conv.ExpiresAt.Time.After(time.Now()) {
			httpx.Error(c, http.StatusBadRequest, "bad_request", "conversation expired")
			return
		}
	}

	user := auth.CurrentUser(c)
	now := time.Now()
	pubs := s.sweepViewing(now)
	key := viewingKey{userID: user.ID.Bytes, viewerID: req.ViewerID}
	s.mu.Lock()
	old, existed := s.viewing[key]
	if clear {
		if existed {
			delete(s.viewing, key)
			pubs = append(pubs, s.viewingPublicationLocked(user.ID.Bytes, old.projectID))
		}
	} else {
		sess := viewingSession{
			projectID:      projectID.Bytes,
			conversationID: conversationID.Bytes,
			expiresAt:      now.Add(presenceViewingTTL),
		}
		changed := !existed || old.projectID != sess.projectID || old.conversationID != sess.conversationID
		s.viewing[key] = sess
		if changed {
			if existed && old.projectID != sess.projectID {
				pubs = append(pubs, s.viewingPublicationLocked(user.ID.Bytes, old.projectID))
			}
			pubs = append(pubs, s.viewingPublicationLocked(user.ID.Bytes, sess.projectID))
		}
	}
	s.mu.Unlock()
	s.publishViewing(pubs)
	c.JSON(http.StatusOK, gin.H{"ok": true, "expires_in": int(presenceViewingTTL / time.Second)})
}

// RegisterAgentRoutes mounts the agent-facing SSE stream outside session
// auth — it resolves Bearer rly_ tokens itself.
func (s *Service) RegisterAgentRoutes(g *gin.RouterGroup) {
	g.GET("/agent/events", s.handleAgentStream)
}

// handleStream is the single SSE endpoint. Events carry a project_id; each
// event is filtered through a membership check so a subscriber only receives
// events for workspaces they belong to. Self-hosted scale makes the per-event
// query acceptable.
func (s *Service) handleStream(c *gin.Context) {
	user := auth.CurrentUser(c)
	w := c.Writer
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	w.Flush()

	id, ch := s.hub.Subscribe()
	defer s.hub.Unsubscribe(id)

	s.mark(user.ID, true)
	defer s.mark(user.ID, false)

	ctx := c.Request.Context()
	keepalive := time.NewTicker(25 * time.Second)
	defer keepalive.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-keepalive.C:
			// A real data frame, not an SSE comment: clients watchdog on it —
			// three missed beats means the stream is silently dead.
			if _, err := w.WriteString(heartbeatFrame); err != nil {
				return
			}
			w.Flush()
		case e, ok := <-ch:
			if !ok {
				return
			}
			// Point-to-point agent wakes are transport control, not user UI data.
			if e.TargetAgentID != nil {
				continue
			}
			// membership gate — drop events from workspaces the user isn't in
			pid := pgtype.UUID{Bytes: e.ProjectID, Valid: true}
			if _, err := s.q.GetProjectForUser(ctx, db.GetProjectForUserParams{
				ID: pid, UserID: user.ID,
			}); err != nil {
				continue
			}
			data, _ := json.Marshal(e)
			if _, err := w.WriteString("data: " + string(data) + "\n\n"); err != nil {
				return
			}
			w.Flush()
		}
	}
}

func (s *Service) handleUnread(c *gin.Context) {
	user := auth.CurrentUser(c)
	rows, err := s.q.UnreadConversations(c.Request.Context(), user.ID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": gin.H{"code": "internal", "message": "internal error"}})
		return
	}
	// unread stays the per-project badge map; conversations breaks it down so
	// the UI can answer *where* the unread messages live.
	out := map[string]int{}
	convs := make([]gin.H, 0, len(rows))
	for _, r := range rows {
		out[r.ProjectID.String()] += int(r.Unread)
		item := gin.H{
			"conversation_id": r.ConversationID.String(),
			"project_id":      r.ProjectID.String(),
			"kind":            r.Kind,
			"unread":          int(r.Unread),
		}
		if r.FirstUnreadID.Valid {
			item["first_unread_id"] = r.FirstUnreadID.String()
			// Inbox row detail: who wrote the oldest unread + a short preview.
			if r.FirstUnreadBody != "" {
				snip := r.FirstUnreadBody
				if len([]rune(snip)) > 140 {
					snip = string([]rune(snip)[:140])
				}
				item["snippet"] = snip
				item["author_name"] = r.FirstUnreadAuthor
				item["first_unread_at"] = r.FirstUnreadAt.Time.Format("2006-01-02T15:04:05Z07:00")
			}
		}
		if r.IssueID.Valid {
			item["issue_id"] = r.IssueID.String()
			item["issue_number"] = r.IssueNumber.Int32
			item["issue_title"] = r.IssueTitle.String
		}
		if r.BriefID.Valid {
			item["brief_id"] = r.BriefID.String()
			item["brief_title"] = r.BriefTitle.String
		}
		if r.ParentMessageID.Valid {
			item["parent_message_id"] = r.ParentMessageID.String()
		}
		if r.ConversationTitle.Valid && r.ConversationTitle.String != "" {
			item["title"] = r.ConversationTitle.String
		}
		convs = append(convs, item)
	}
	pending, err := s.q.PendingReviewCounts(c.Request.Context(), user.ID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": gin.H{"code": "internal", "message": "internal error"}})
		return
	}
	rev := map[string]int{}
	for _, r := range pending {
		rev[r.ProjectID.String()] = int(r.Pending)
	}
	c.JSON(http.StatusOK, gin.H{"unread": out, "reviews": rev, "conversations": convs})
}

// handleAgentStream is the agent-facing SSE stream: Bearer rly_ token in the
// Authorization header or access_token query param (EventSource cannot set
// headers). Each event carries a project_id and is gated by the agent's
// effective scope for that project — grant_all or an explicit grant.
func (s *Service) handleAgentStream(c *gin.Context) {
	raw := c.GetHeader("Authorization")
	if strings.HasPrefix(raw, "Bearer ") {
		raw = strings.TrimPrefix(raw, "Bearer ")
	} else if q := c.Query("access_token"); q != "" {
		raw = q
	}
	if !strings.HasPrefix(raw, "rly_") {
		httpx.Error(c, http.StatusUnauthorized, "unauthorized", "agent bearer token required")
		return
	}
	sum := sha256.Sum256([]byte(raw))
	agent, err := s.q.GetTokenAgent(c.Request.Context(), sum[:])
	if err != nil {
		httpx.Error(c, http.StatusUnauthorized, "unauthorized", "invalid or revoked token")
		return
	}
	w := c.Writer
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	w.Flush()

	id, ch := s.hub.Subscribe()
	defer s.hub.Unsubscribe(id)

	ctx := c.Request.Context()
	keepalive := time.NewTicker(25 * time.Second)
	defer keepalive.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-keepalive.C:
			if _, err := w.WriteString(heartbeatFrame); err != nil {
				return
			}
			w.Flush()
		case e, ok := <-ch:
			if !ok {
				return
			}
			if !e.ForAgent(uuid.UUID(agent.ID.Bytes)) {
				continue
			}
			// scope gate — drop events for projects the agent has no grant on.
			// The query left-joins, so ungranted projects return empty scopes
			// rather than an error. The event type then picks the narrowest
			// required scope: message events carry bodies, so any-project-grant
			// is not enough to receive them.
			pid := pgtype.UUID{Bytes: e.ProjectID, Valid: true}
			scopes, err := s.q.AgentScopeForProject(ctx, db.AgentScopeForProjectParams{
				ProjectID: pid, AgentID: agent.ID,
			})
			if err != nil || !events.ScopeGranted(scopes, events.RequiredScope(e.Type)) {
				continue
			}
			data, _ := json.Marshal(e)
			if _, err := w.WriteString("data: " + string(data) + "\n\n"); err != nil {
				return
			}
			w.Flush()
		}
	}
}

func (s *Service) handleMentions(c *gin.Context) {
	user := auth.CurrentUser(c)
	rows, err := s.q.MentionsForUser(c.Request.Context(), user.ID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": gin.H{"code": "internal", "message": "internal error"}})
		return
	}
	out := make([]gin.H, 0, len(rows))
	for _, m := range rows {
		kind := "user"
		if m.AuthorAgentID.Valid || m.AuthorKindSnapshot == "agent" {
			kind = "agent"
		}
		var avatar any
		if m.AuthorAvatar.Valid && m.AuthorAvatar.String != "" {
			avatar = m.AuthorAvatar.String
		}
		item := gin.H{
			"id":                m.ID.String(),
			"body":              m.Body,
			"created_at":        m.CreatedAt.Time,
			"project_id":        m.ProjectID.String(),
			"conversation_id":   m.ConversationID.String(),
			"conversation_kind": m.ConversationKind,
			"is_read":           m.IsRead,
		}
		if m.ConversationKind == "thread" && m.ParentMessageID.Valid {
			item["parent_message_id"] = m.ParentMessageID.String()
			item["parent_conversation_id"] = m.ParentConversationID.String()
		}
		if m.IssueID.Valid {
			item["issue_id"] = m.IssueID.String()
		}
		item["author"] = gin.H{
			"name":   m.AuthorName,
			"avatar": avatar,
			"kind":   kind,
		}
		out = append(out, item)
	}
	c.JSON(http.StatusOK, gin.H{"mentions": out})
}

// handleQuestions lists what agents asked the caller through request_input
// and are still waiting on, longest wait first.
func (s *Service) handleQuestions(c *gin.Context) {
	rows, err := s.q.OpenQuestionsForUser(c.Request.Context(), auth.CurrentUser(c).ID)
	if err != nil {
		httpx.Error(c, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	out := make([]gin.H, 0, len(rows))
	for _, m := range rows {
		var avatar any
		if m.AuthorAvatar.Valid && m.AuthorAvatar.String != "" {
			avatar = "/api/files/" + m.AuthorAvatar.String
		}
		var meta struct {
			Options []string `json:"options"`
		}
		if len(m.Meta) > 0 {
			_ = json.Unmarshal(m.Meta, &meta)
		}
		if meta.Options == nil {
			meta.Options = []string{}
		}
		item := gin.H{
			"id":                m.ID.String(),
			"body":              m.Body,
			"options":           meta.Options,
			"created_at":        m.CreatedAt.Time,
			"project_id":        m.ProjectID.String(),
			"conversation_id":   m.ConversationID.String(),
			"conversation_kind": m.ConversationKind,
			"agent": gin.H{
				"id": m.AuthorAgentID.String(), "name": m.AuthorName, "avatar_url": avatar,
			},
		}
		if m.ConversationKind == "thread" && m.ParentMessageID.Valid {
			item["parent_message_id"] = m.ParentMessageID.String()
			item["parent_conversation_id"] = m.ParentConversationID.String()
		}
		if m.IssueID.Valid {
			item["issue_id"] = m.IssueID.String()
		}
		if m.ContextBody != "" {
			item["context"] = gin.H{"author": m.ContextAuthor, "body": m.ContextBody}
		}
		out = append(out, item)
	}
	c.JSON(http.StatusOK, gin.H{"questions": out})
}

// handleActivity powers the projects dashboard: open issues and GitHub PRs
// plus the latest messages across every project the user can see — one call,
// no per-project fan-out.
func (s *Service) handleActivity(c *gin.Context) {
	user := auth.CurrentUser(c)
	ctx := c.Request.Context()

	issues := []gin.H{}
	prs := []gin.H{}
	if rows, err := s.q.ListMyOpenIssues(ctx, user.ID); err == nil {
		for _, i := range rows {
			item := gin.H{
				"id": i.ID.String(), "project_id": i.ProjectID.String(),
				"key": i.Key, "title": i.Title, "status": i.Status,
				"priority": i.Priority, "updated_at": i.UpdatedAt.Time,
				"project_key": i.ProjectKey, "project_name": i.ProjectName,
			}
			if i.GithubKind == "pr" {
				prs = append(prs, item)
			} else {
				issues = append(issues, item)
			}
		}
	}

	msgs := []gin.H{}
	if rows, err := s.q.ListMyRecentMessages(ctx, user.ID); err == nil {
		for _, m := range rows {
			author := gin.H{"name": m.AuthorName, "kind": m.AuthorKind}
			if m.AuthorID.Valid {
				author["id"] = m.AuthorID.String()
			}
			msgs = append(msgs, gin.H{
				"id": m.ID.String(), "body": m.Body,
				"created_at":        m.CreatedAt.Time,
				"conversation_id":   m.ConversationID.String(),
				"conversation_kind": m.ConversationKind,
				"project_id":        m.ProjectID.String(),
				"project_key":       m.ProjectKey, "project_name": m.ProjectName,
				"author": author,
			})
		}
	}
	c.JSON(http.StatusOK, gin.H{
		"open_issues": issues, "open_prs": prs, "recent_messages": msgs,
	})
}

// handleUserProfile returns what the caller may see of another user: profile
// fields plus their footprint inside workspaces BOTH parties share. Nothing
// leaks across a workspace the caller isn't in — no shared workspace, 404.
func (s *Service) handleUserProfile(c *gin.Context) {
	user := auth.CurrentUser(c)
	target, ok := httpx.PathUUID(c, "id")
	if !ok {
		return
	}
	ctx := c.Request.Context()
	shared, err := s.q.SharedWorkspaces(ctx, db.SharedWorkspacesParams{
		UserID:   user.ID,
		UserID_2: target,
	})
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": gin.H{"code": "internal", "message": "internal error"}})
		return
	}
	if len(shared) == 0 {
		c.JSON(http.StatusNotFound, gin.H{"error": gin.H{"code": "not_found", "message": "user not found"}})
		return
	}
	tu, err := s.q.GetUserByID(ctx, target)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": gin.H{"code": "not_found", "message": "user not found"}})
		return
	}
	issues, _ := s.q.ProfileAssignedIssues(ctx, db.ProfileAssignedIssuesParams{UserID: user.ID, AssigneeID: target})
	recent, _ := s.q.ProfileRecentMessages(ctx, db.ProfileRecentMessagesParams{UserID: user.ID, AuthorUserID: target})
	mentionRows, _ := s.q.ProfileMentionsOf(ctx, db.ProfileMentionsOfParams{UserID: user.ID, ID: target})
	msgCount, _ := s.q.ProfileMessageCount(ctx, db.ProfileMessageCountParams{UserID: user.ID, AuthorUserID: target})

	wss := make([]gin.H, 0, len(shared))
	for _, w := range shared {
		wss = append(wss, gin.H{
			"id": w.ID.String(), "name": w.Name, "slug": w.Slug, "role": w.Role,
		})
	}
	iout := make([]gin.H, 0, len(issues))
	for _, i := range issues {
		iout = append(iout, gin.H{
			"id": i.ID.String(), "project_id": i.ProjectID.String(),
			"key":   i.ProjectKey + "-" + strconv.Itoa(int(i.Number)),
			"title": i.Title, "status": i.Status, "priority": i.Priority,
			"project": i.ProjectName, "updated_at": i.UpdatedAt.Time,
		})
	}
	mout := make([]gin.H, 0, len(recent))
	for _, m := range recent {
		mout = append(mout, gin.H{
			"id": m.ID.String(), "body": m.Body,
			"project_id": m.ProjectID.String(), "project": m.ProjectName,
			"created_at": m.CreatedAt.Time,
		})
	}
	ment := make([]gin.H, 0, len(mentionRows))
	for _, m := range mentionRows {
		kind := "user"
		if m.AuthorIsAgent.Bool {
			kind = "agent"
		}
		ment = append(ment, gin.H{
			"id": m.ID.String(), "body": m.Body,
			"project_id": m.ProjectID.String(),
			"created_at": m.CreatedAt.Time,
			"author":     gin.H{"name": m.AuthorName, "kind": kind},
		})
	}
	c.JSON(http.StatusOK, gin.H{
		"user": gin.H{
			"id": tu.ID.String(), "name": tu.Name, "name_color": tu.NameColor.String,
			"avatar_key": tu.AvatarKey.String, "created_at": tu.CreatedAt.Time,
		},
		"workspaces":      wss,
		"stats":           gin.H{"messages": msgCount, "issues": len(issues)},
		"issues":          iout,
		"recent_messages": mout,
		"mentions":        ment,
	})
}
