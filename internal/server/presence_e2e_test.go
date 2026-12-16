package server

// Channel-viewing presence is ephemeral collaboration metadata: it must be
// project-scoped, membership-gated, multi-tab aware, live over SSE, and must
// disappear when the viewer's last event stream closes. Runs against real
// Postgres; skipped without RELAY_TEST_DATABASE_URL.

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"testing"
	"time"
)

func presenceIDs(v any) []string {
	rows, _ := v.([]any)
	out := make([]string, 0, len(rows))
	for _, row := range rows {
		out = append(out, row.(string))
	}
	sort.Strings(out)
	return out
}

func TestPresenceViewing(t *testing.T) {
	c, pool, wsID, projID := e2eSetup(t, "presence")

	var userID string
	if err := pool.QueryRow(t.Context(),
		"select user_id::text from workspace_members where workspace_id=$1 limit 1", wsID,
	).Scan(&userID); err != nil {
		t.Fatalf("user id: %v", err)
	}
	code, conv := c.call("GET", "/api/projects/"+projID+"/conversation", "")
	if code != 200 {
		t.Fatalf("project conversation: %d %v", code, conv)
	}
	mainConvID := conv["id"].(string)
	code, ch := c.call("POST", "/api/projects/"+projID+"/channels", `{"name":"presence-alerts"}`)
	if code != 201 && code != 200 {
		t.Fatalf("channel: %d %v", code, ch)
	}
	channelID := ch["channel"].(map[string]any)["id"].(string)

	getPresence := func() map[string]any {
		t.Helper()
		code, got := c.call("GET", "/api/projects/"+projID+"/presence", "")
		if code != 200 {
			t.Fatalf("project presence: %d %v", code, got)
		}
		return got
	}
	viewingIDs := func() []string {
		t.Helper()
		got := getPresence()
		viewing, _ := got["viewing"].(map[string]any)
		return presenceIDs(viewing[userID])
	}

	// Open the ordinary user event stream; presence is defined by that
	// connection, not by a parallel client-side beacon.
	req, err := http.NewRequest("GET", c.base+"/api/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Cookie", "relay_session="+c.cookie)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("open events: %v", err)
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != 200 {
		t.Fatalf("events status: %d", res.StatusCode)
	}

	// The stream becoming visible in /me/presence is the synchronization
	// point that proves the server registered and subscribed it.
	deadline := time.Now().Add(2 * time.Second)
	for {
		code, online := c.call("GET", "/api/me/presence", "")
		if code == 200 && len(presenceIDs(online["online"])) == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("stream user never became online: %d %v", code, online)
		}
		time.Sleep(10 * time.Millisecond)
	}

	frameLines := make(chan string, 8)
	go func() {
		scanner := bufio.NewScanner(res.Body)
		for scanner.Scan() {
			line := scanner.Text()
			if strings.HasPrefix(line, "data: ") {
				frameLines <- strings.TrimPrefix(line, "data: ")
			}
		}
	}()

	// Viewer ids are correlation cookies for one tab, not free-form payloads.
	code, malformed := c.call("POST", "/api/projects/"+projID+"/presence/viewing",
		fmt.Sprintf(`{"viewer_id":"short","conversation_id":%q}`, channelID))
	if code != 400 {
		t.Fatalf("short viewer id accepted: %d %v", code, malformed)
	}

	// A tab starts viewing the side channel. The project endpoint exposes only
	// ids — no message content, no viewer token, no cross-project state.
	code, posted := c.call("POST", "/api/projects/"+projID+"/presence/viewing",
		fmt.Sprintf(`{"viewer_id":"viewer-tab-a","conversation_id":%q}`, channelID))
	if code != 200 {
		t.Fatalf("set viewing: %d %v", code, posted)
	}
	if got := viewingIDs(); len(got) != 1 || got[0] != channelID {
		t.Fatalf("viewing after set = %v, want [%s]", got, channelID)
	}

	// The same transition is live SSE data for other already-open clients.
	timeout := time.After(2 * time.Second)
	for {
		select {
		case raw := <-frameLines:
			var frame struct {
				Type string `json:"type"`
				Data struct {
					UserID          string   `json:"user_id"`
					ConversationIDs []string `json:"conversation_ids"`
				} `json:"data"`
			}
			if json.Unmarshal([]byte(raw), &frame) == nil && frame.Type == "presence.viewing" {
				if frame.Data.UserID != userID || len(frame.Data.ConversationIDs) != 1 || frame.Data.ConversationIDs[0] != channelID {
					t.Fatalf("presence.viewing frame = %s", raw)
				}
				goto sawEvent
			}
		case <-timeout:
			t.Fatal("timed out waiting for presence.viewing SSE frame")
		}
	}
sawEvent:

	// A second tab can view the project chat concurrently; presence is a set,
	// not a last-write-wins single pointer.
	code, posted = c.call("POST", "/api/projects/"+projID+"/presence/viewing",
		fmt.Sprintf(`{"viewer_id":"viewer-tab-b","conversation_id":%q}`, mainConvID))
	if code != 200 {
		t.Fatalf("set second tab viewing: %d %v", code, posted)
	}
	want := []string{channelID, mainConvID}
	sort.Strings(want)
	if got := viewingIDs(); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("multi-tab viewing = %v, want %v", got, want)
	}

	// Two tabs on the same conversation still produce one conversation id:
	// viewers count as a set of places, not as a list of windows.
	code, posted = c.call("POST", "/api/projects/"+projID+"/presence/viewing",
		fmt.Sprintf(`{"viewer_id":"viewer-tab-c","conversation_id":%q}`, mainConvID))
	if code != 200 {
		t.Fatalf("set duplicate-tab viewing: %d %v", code, posted)
	}
	if got := viewingIDs(); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("duplicate-tab viewing = %v, want %v", got, want)
	}

	// A conversation outside the path project can never be claimed there.
	code, proj2 := c.call("POST", "/api/projects",
		fmt.Sprintf(`{"workspace_id":%q,"key":"PR2","name":"Presence Other"}`, wsID))
	if code != 201 && code != 200 {
		t.Fatalf("project2: %d %v", code, proj2)
	}
	code, conv2 := c.call("GET", "/api/projects/"+proj2["id"].(string)+"/conversation", "")
	if code != 200 {
		t.Fatalf("project2 conversation: %d %v", code, conv2)
	}
	code, bad := c.call("POST", "/api/projects/"+projID+"/presence/viewing",
		fmt.Sprintf(`{"viewer_id":"viewer-tab-a","conversation_id":%q}`, conv2["id"].(string)))
	if code != 400 {
		t.Fatalf("cross-project viewing accepted: %d %v", code, bad)
	}

	// A stranger cannot read or write another workspace's presence metadata.
	c2 := &e2eClient{t: t, base: c.base}
	code, reg := c2.call("POST", "/api/auth/register",
		fmt.Sprintf(`{"email":"presence-outsider-%d@relay.dev","password":"e2epass12345","name":"Outsider"}`, time.Now().UnixNano()))
	if code != 201 && code != 200 {
		t.Fatalf("outsider register: %d %v", code, reg)
	}
	code, denied := c2.call("GET", "/api/projects/"+projID+"/presence", "")
	if code != 403 {
		t.Fatalf("outsider read presence = %d, want 403 (%v)", code, denied)
	}
	code, denied = c2.call("POST", "/api/projects/"+projID+"/presence/viewing",
		fmt.Sprintf(`{"viewer_id":"evil","conversation_id":%q}`, channelID))
	if code != 403 {
		t.Fatalf("outsider write presence = %d, want 403 (%v)", code, denied)
	}

	// Explicit clear removes just that viewer session. Clearing the duplicate
	// leaves viewer-tab-b's id in place; clearing viewer-tab-b then removes it.
	code, cleared := c.call("POST", "/api/projects/"+projID+"/presence/viewing",
		`{"viewer_id":"viewer-tab-c","conversation_id":null}`)
	if code != 200 {
		t.Fatalf("clear duplicate viewing: %d %v", code, cleared)
	}
	if got := viewingIDs(); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("viewing after duplicate clear = %v, want %v", got, want)
	}
	code, cleared = c.call("POST", "/api/projects/"+projID+"/presence/viewing",
		`{"viewer_id":"viewer-tab-b","conversation_id":null}`)
	if code != 200 {
		t.Fatalf("clear viewing: %d %v", code, cleared)
	}
	if got := viewingIDs(); len(got) != 1 || got[0] != channelID {
		t.Fatalf("viewing after clear = %v, want [%s]", got, channelID)
	}

	// Closing the viewer's last event stream retracts viewing state even if the
	// tab could not send a final clear (crash, network drop, browser kill).
	_ = res.Body.Close()
	deadline = time.Now().Add(2 * time.Second)
	for {
		if got := viewingIDs(); len(got) == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("viewing survived final stream close: %v", viewingIDs())
		}
		time.Sleep(10 * time.Millisecond)
	}
}
