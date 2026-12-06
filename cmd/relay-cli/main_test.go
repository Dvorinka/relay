package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTruncate(t *testing.T) {
	if got := truncate("hello", 10); got != "hello" {
		t.Fatalf("truncate grew the string: %q", got)
	}
	if got := truncate("hello world", 5); got != "hello…" {
		t.Fatalf("truncate: %q", got)
	}
	// multi-byte: ellipsis counts as one rune
	if got := truncate("héllo wörld", 5); !strings.HasPrefix(got, "héllo") {
		t.Fatalf("truncate broke UTF-8: %q", got)
	}
}

func TestCompletionScripts(t *testing.T) {
	for _, sh := range []string{"bash", "zsh", "fish"} {
		out := completionScript(sh)
		if !strings.Contains(out, "projects") || !strings.Contains(out, "say") {
			t.Fatalf("%s completion missing commands", sh)
		}
	}
}

func TestStrHelpers(t *testing.T) {
	m := anyMap{"key": "MNT-1", "n": float64(3)}
	if str(m, "key") != "MNT-1" || str(m, "missing") != "" {
		t.Fatal("str")
	}
	if num(m["n"]) != 3 {
		t.Fatal("num")
	}
	if len(list(m, "items")) != 0 {
		t.Fatal("list on missing key")
	}
}

func TestConnectSendsVersionAndNotificationWithoutID(t *testing.T) {
	origVer := version
	version = "1.2.3-test"
	defer func() { version = origVer }()

	var seen []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var msg map[string]any
		if err := json.Unmarshal(raw, &msg); err != nil {
			t.Fatalf("bad JSON body %q: %v", raw, err)
		}
		seen = append(seen, msg)
		method, _ := msg["method"].(string)
		if method == "initialize" {
			w.Header().Set("Mcp-Session-Id", "sess-1")
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      msg["id"],
				"result":  map[string]any{"protocolVersion": "2025-06-18"},
			})
			return
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer srv.Close()

	s := connectSession(&session{hc: srv.Client(), relays: srv.URL, token: "rly_test"})
	if s.sessID != "sess-1" {
		t.Fatalf("sessID = %q, want sess-1", s.sessID)
	}
	if len(seen) != 2 {
		t.Fatalf("expected 2 RPC messages (initialize + notify), got %d", len(seen))
	}
	params, _ := seen[0]["params"].(map[string]any)
	ci, _ := params["clientInfo"].(map[string]any)
	if ci["version"] != "1.2.3-test" {
		t.Fatalf("clientInfo.version = %v, want 1.2.3-test", ci["version"])
	}
	if _, hasID := seen[1]["id"]; hasID {
		t.Fatalf("notification unexpectedly carried id field: %+v", seen[1])
	}
	if seen[1]["method"] != "notifications/initialized" {
		t.Fatalf("second method = %v, want notifications/initialized", seen[1]["method"])
	}
}
