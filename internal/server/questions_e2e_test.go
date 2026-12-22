package server

// request_input -> /api/me/questions -> the person's reply clears it.
// Runs against a real Postgres (set RELAY_TEST_DATABASE_URL); skipped
// otherwise.

import (
	"fmt"
	"testing"
)

func openQuestions(t *testing.T, c *e2eClient) []map[string]any {
	t.Helper()
	code, out := c.call("GET", "/api/me/questions", "")
	if code != 200 {
		t.Fatalf("questions: %d %v", code, out)
	}
	rows := []map[string]any{}
	for _, r := range out["questions"].([]any) {
		rows = append(rows, r.(map[string]any))
	}
	return rows
}

func TestOpenQuestions(t *testing.T) {
	c, _, wsID, projID := e2eSetup(t, "asker")
	_, conv := c.call("GET", "/api/projects/"+projID+"/conversation", "")
	convID := conv["id"].(string)
	_, agent := c.call("POST", "/api/workspaces/"+wsID+"/agents", `{"name":"Ask Bot"}`)
	agentID := agent["id"].(string)
	if code, _ := c.call("PUT", fmt.Sprintf("/api/agents/%s/projects/%s", agentID, projID),
		`{"scopes":["project:read","message:read","message:write"]}`); code != 200 {
		t.Fatalf("grant: %d", code)
	}
	_, tok := c.call("POST", fmt.Sprintf("/api/agents/%s/tokens", agentID), `{"name":"e2e"}`)
	token := tok["token"].(string)
	sid, _ := c.mcp(token, "", "1", "initialize",
		`{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"e2e","version":"0"}}`)

	_, root := c.call("POST", "/api/conversations/"+convID+"/messages", `{"body":"ship the importer"}`)
	rootID := root["id"].(string)
	ask := func(q, options string) string {
		t.Helper()
		_, env := c.mcp(token, sid, "2", "tools/call", fmt.Sprintf(
			`{"name":"request_input","arguments":{"message_id":%q,"user":"asker","question":%q%s}}`,
			rootID, q, options))
		return mcpToolResult(t, env)["message"].(map[string]any)["id"].(string)
	}

	unread := func(id string) bool {
		t.Helper()
		_, out := c.call("GET", "/api/me/mentions", "")
		for _, m := range out["mentions"].([]any) {
			if row := m.(map[string]any); row["id"] == id {
				return row["is_read"] != true
			}
		}
		t.Fatalf("question %s is not in mentions: %v", id, out)
		return false
	}

	first := ask("which queue?", `,"options":["redis","  ","postgres"]`)
	second := ask("what about retries?", "")

	qs := openQuestions(t, c)
	if len(qs) != 2 || qs[0]["id"] != first || qs[1]["id"] != second {
		t.Fatalf("want both questions, oldest first: %v", qs)
	}
	if o := qs[0]["options"].([]any); len(o) != 2 || o[0] != "redis" || o[1] != "postgres" {
		t.Fatalf("options: %v", qs[0]["options"])
	}
	if o := qs[1]["options"].([]any); len(o) != 0 {
		t.Fatalf("open-ended question should carry no options: %v", o)
	}
	if ctx := qs[0]["context"].(map[string]any); ctx["body"] != "ship the importer" {
		t.Fatalf("context: %v", ctx)
	}
	threadID := qs[0]["conversation_id"].(string)

	// talking in the parent channel is not an answer
	c.call("POST", "/api/conversations/"+convID+"/messages", `{"body":"brb"}`)
	if n := len(openQuestions(t, c)); n != 2 {
		t.Fatalf("a channel message settled a thread question: %d left", n)
	}
	// a direct reply settles only the question it replies to
	if code, out := c.call("POST", "/api/conversations/"+threadID+"/messages",
		fmt.Sprintf(`{"body":"postgres","parent_id":%q}`, first)); code != 201 {
		t.Fatalf("reply: %d %v", code, out)
	}
	qs = openQuestions(t, c)
	if len(qs) != 1 || qs[0]["id"] != second {
		t.Fatalf("want only the second question left: %v", qs)
	}
	// the settled one must not come back as an unread mention
	if unread(first) || !unread(second) {
		t.Fatalf("mentions: first unread=%v, second unread=%v", unread(first), unread(second))
	}
	// a plain message in the thread settles the rest
	c.call("POST", "/api/conversations/"+threadID+"/messages", `{"body":"three, then give up"}`)
	if qs = openQuestions(t, c); len(qs) != 0 {
		t.Fatalf("want none left: %v", qs)
	}

	// answered in the terminal: the agent settles it, and it stays settled
	third := ask("ship today?", "")
	c.mcp(token, sid, "3", "tools/call", fmt.Sprintf(
		`{"name":"resolve_input","arguments":{"message_id":%q}}`, third))
	if qs = openQuestions(t, c); len(qs) != 0 || unread(third) {
		t.Fatalf("resolved question is still waiting: %v, unread=%v", qs, unread(third))
	}

	_, env := c.mcp(token, sid, "3", "tools/call", fmt.Sprintf(
		`{"name":"request_input","arguments":{"message_id":%q,"user":"asker","question":"x","options":["1","2","3","4","5","6"]}}`, rootID))
	if res, _ := env["result"].(map[string]any); res["isError"] != true {
		t.Fatalf("six options should be refused: %v", env)
	}
}
