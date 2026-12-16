package server

// Generic inbound payload mapping: a hook may declare dot paths from a
// third-party JSON shape into Relay's intake fields. Runs against real
// Postgres; skipped without RELAY_TEST_DATABASE_URL.

import (
	"fmt"
	"testing"
)

func TestInboundPayloadMap(t *testing.T) {
	c, _, _, projID := e2eSetup(t, "inmap")

	code, ch := c.call("POST", "/api/projects/"+projID+"/channels",
		`{"name":"mapped-alerts"}`)
	if code != 201 && code != 200 {
		t.Fatalf("channel: %d %v", code, ch)
	}
	chanID := ch["channel"].(map[string]any)["id"].(string)

	code, hook := c.call("POST", "/api/projects/"+projID+"/hooks",
		fmt.Sprintf(`{"name":"alertmanager","conversation_id":%q}`, chanID))
	if code != 201 {
		t.Fatalf("hook: %d %v", code, hook)
	}
	hookID := hook["hook"].(map[string]any)["id"].(string)
	token := hook["token"].(string)

	mapping := `{
		"message":"alerts.*.annotations.description",
		"subject":"alerts.*.labels.alertname",
		"from":"alerts.*.labels.instance",
		"key":"alerts.*.fingerprint",
		"kind":"alerts.*.labels.severity",
		"service":"alerts.*.labels.service",
		"state":"status",
		"latency_ms":"metrics.duration_ms",
		"level":"alerts.*.labels.level",
		"env":"deployment.env",
		"release":"deployment.release",
		"url":"links.dashboard",
		"at":"alerts.*.startsAt",
		"fields":{"host":"host.name","region":"cloud.region"}
	}`

	// The trust boundary validates the profile itself: unknown targets and
	// malformed paths are rejected instead of being silently stored.
	code, bad := c.call("PATCH", "/api/inbound-hooks/"+hookID,
		`{"payload_map":{"message":"alerts.*.annotations.description","bogus":"x"}}`)
	if code != 400 {
		t.Fatalf("unknown mapping target: %d %v", code, bad)
	}
	code, bad = c.call("PATCH", "/api/inbound-hooks/"+hookID,
		`{"payload_map":{"message":"alerts..annotations"}}`)
	if code != 400 {
		t.Fatalf("malformed mapping path: %d %v", code, bad)
	}

	code, upd := c.call("PATCH", "/api/inbound-hooks/"+hookID,
		`{"payload_map":`+mapping+`}`)
	if code != 200 {
		t.Fatalf("mapping patch: %d %v", code, upd)
	}
	gotMap := upd["hook"].(map[string]any)["payload_map"].(map[string]any)
	if gotMap["message"] != "alerts.*.annotations.description" {
		t.Fatalf("payload_map did not round-trip: %v", gotMap)
	}
	// A routine settings patch that omits payload_map must not clear it.
	code, noop := c.call("PATCH", "/api/inbound-hooks/"+hookID, `{"enabled":true}`)
	if code != 200 {
		t.Fatalf("noop patch: %d %v", code, noop)
	}
	gotMap = noop["hook"].(map[string]any)["payload_map"].(map[string]any)
	if gotMap["message"] != "alerts.*.annotations.description" {
		t.Fatalf("payload_map was cleared by an unrelated patch: %v", gotMap)
	}

	post := func(payload string) (int, map[string]any) {
		return c.call("POST", "/api/hooks/"+token, payload)
	}

	// Alertmanager-shaped JSON: no top-level Relay fields at all. The map
	// supplies every intake and ops field through array wildcards.
	code, posted := post(`{
		"status":"firing",
		"alerts":[{
			"labels":{
				"alertname":"HighCPU",
				"instance":"web-1:9100",
				"severity":"critical",
				"service":"api",
				"level":"error"
			},
			"annotations":{"description":"CPU above 95% for 10m"},
			"fingerprint":"fp-123",
			"startsAt":"2026-01-02T03:04:05Z"
		},{
			"labels":{
				"alertname":"HighMemory",
				"instance":"web-2:9100",
				"severity":"warning",
				"service":"worker",
				"level":"warn"
			},
			"annotations":{"description":"Memory above 90% for 5m"},
			"fingerprint":"fp-456",
			"startsAt":"2026-01-02T03:05:05Z"
		}],
		"metrics":{"duration_ms":1234},
		"deployment":{"env":"prod","release":"v1.2.3"},
		"links":{"dashboard":"https://grafana.example.com/d/cpu"},
		"host":{"name":"web-1"},
		"cloud":{"region":"eu-central"}
	}`)
	if code != 202 {
		t.Fatalf("mapped post: %d %v", code, posted)
	}
	if posted["thread_id"] == "" {
		t.Fatalf("mapped key did not open a ticket thread: %v", posted)
	}
	mid := posted["message_id"].(string)

	code, lst := c.call("GET", "/api/conversations/"+chanID+"/messages", "")
	if code != 200 {
		t.Fatalf("messages: %d %v", code, lst)
	}
	var got map[string]any
	for _, row := range lst["messages"].([]any) {
		m := row.(map[string]any)
		if m["id"] == mid {
			got = m
		}
	}
	if got == nil {
		t.Fatalf("mapped message missing: %v", lst)
	}
	wantBody := "`critical` **web-1:9100, web-2:9100** — *HighCPU, HighMemory*\n\nCPU above 95% for 10m\n\nMemory above 90% for 5m"
	if got["body"] != wantBody {
		t.Fatalf("mapped body = %q, want %q", got["body"], wantBody)
	}
	meta, _ := got["meta"].(map[string]any)
	if meta == nil {
		t.Fatalf("mapped message has no ops meta: %v", got)
	}
	for key, want := range map[string]any{
		"kind":       "critical",
		"service":    "api",
		"state":      "firing",
		"latency_ms": float64(1234),
		"level":      "error",
		"env":        "prod",
		"release":    "v1.2.3",
		"url":        "https://grafana.example.com/d/cpu",
		"at":         "2026-01-02T03:04:05Z",
	} {
		if meta[key] != want {
			t.Fatalf("meta[%s] = %#v, want %#v (meta %v)", key, meta[key], want, meta)
		}
	}
	fields, _ := meta["fields"].(map[string]any)
	if fields["host"] != "web-1" || fields["region"] != "eu-central" {
		t.Fatalf("mapped custom fields missing: %v", fields)
	}

	// Missing paths do not fabricate a body; the existing required-message
	// validation still rejects the post.
	code, missing := post(`{"status":"firing","alerts":[]}`)
	if code != 400 {
		t.Fatalf("missing mapped message: %d %v", code, missing)
	}

	// A third-party shape may reuse a Relay field name with another type.
	// The mapped fields still win; the conflicting direct field is ignored.
	code, conflict := post(`{
		"from":{"name":"not-a-string"},
		"status":"firing",
		"alerts":[{"labels":{"alertname":"ConflictShape"},"annotations":{"description":"mapped despite conflicting from"},"fingerprint":"fp-conflict"}]
	}`)
	if code != 202 {
		t.Fatalf("conflicting direct field type: %d %v", code, conflict)
	}

	// Collision tolerance does not weaken unmanned validation: malformed
	// attachments are still rejected rather than silently dropped.
	code, badAttachment := post(`{
		"attachments":"not-an-array",
		"alerts":[{"annotations":{"description":"must not post"},"fingerprint":"fp-bad-att"}]
	}`)
	if code != 400 {
		t.Fatalf("malformed attachments through mapped hook: %d %v", code, badAttachment)
	}

	// Direct Relay-shaped fields remain a fallback for partially mapped
	// payloads — the map is an alias layer, not a replacement contract.
	code, direct := post(`{"message":"direct fallback","subject":"standard shape"}`)
	if code != 202 {
		t.Fatalf("direct fallback: %d %v", code, direct)
	}

	// Both documented clear forms are explicit updates, not omitted fields.
	code, cleared := c.call("PATCH", "/api/inbound-hooks/"+hookID, `{"payload_map":null}`)
	if code != 200 {
		t.Fatalf("null clear mapping: %d %v", code, cleared)
	}
	if m := cleared["hook"].(map[string]any)["payload_map"].(map[string]any); len(m) != 0 {
		t.Fatalf("payload_map not cleared by null: %v", m)
	}
	code, restored := c.call("PATCH", "/api/inbound-hooks/"+hookID, `{"payload_map":`+mapping+`}`)
	if code != 200 {
		t.Fatalf("restore mapping: %d %v", code, restored)
	}
	code, cleared = c.call("PATCH", "/api/inbound-hooks/"+hookID, `{"payload_map":{}}`)
	if code != 200 {
		t.Fatalf("object clear mapping: %d %v", code, cleared)
	}
	if m := cleared["hook"].(map[string]any)["payload_map"].(map[string]any); len(m) != 0 {
		t.Fatalf("payload_map not cleared by empty object: %v", m)
	}
}
