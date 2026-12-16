package webhooks

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestNormalizePayloadMap(t *testing.T) {
	valid, err := normalizePayloadMap(json.RawMessage(`{
		"message":"alerts.*.annotations.description",
		"latency_ms":"metrics.duration_ms",
		"fields":{"host":"host.name","region":"cloud.region"}
	}`))
	if err != nil {
		t.Fatalf("valid map rejected: %v", err)
	}
	var got map[string]any
	if err := json.Unmarshal(valid, &got); err != nil {
		t.Fatalf("normalized map is not json: %v", err)
	}
	if got["message"] != "alerts.*.annotations.description" {
		t.Fatalf("path not preserved: %v", got)
	}
	fields, _ := got["fields"].(map[string]any)
	if fields["host"] != "host.name" || len(fields) != 2 {
		t.Fatalf("fields not preserved: %v", got)
	}

	for _, raw := range []json.RawMessage{nil, json.RawMessage("null"), json.RawMessage("{}"), json.RawMessage("  \n")} {
		out, err := normalizePayloadMap(raw)
		if err != nil || string(out) != "{}" {
			t.Fatalf("empty form %q = %s, %v", raw, out, err)
		}
	}

	deep := "a.b.c.d.e.f.g.h.i"
	fieldEntries := make([]string, 0, payloadMapMaxFields+1)
	for i := 0; i <= payloadMapMaxFields; i++ {
		fieldEntries = append(fieldEntries, fmt.Sprintf(`"k%02d":"v"`, i))
	}
	tooManyFields := strings.Join(fieldEntries, ",")
	for name, raw := range map[string]string{
		"array":           `[]`,
		"unknown target":  `{"bogus":"x"}`,
		"non-string path": `{"message":42}`,
		"empty segment":   `{"message":"alerts..annotations"}`,
		"too deep":        `{"message":"` + deep + `"}`,
		"fields not obj":  `{"fields":["host.name"]}`,
		"too many fields": `{"fields":{` + tooManyFields + `}}`,
		"bad field label": `{"fields":{"bad\nlabel":"host.name"}}`,
	} {
		if out, err := normalizePayloadMap(json.RawMessage(raw)); err == nil {
			t.Fatalf("%s accepted as %s", name, out)
		}
	}
}

func decodeJSONNumbered(t *testing.T, raw string) any {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader([]byte(raw)))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestApplyPayloadMap(t *testing.T) {
	profile, err := normalizePayloadMap(json.RawMessage(`{
		"message":"alerts.*.annotations.description",
		"subject":"alerts.*.labels.alertname",
		"key":"alerts.*.fingerprint",
		"latency_ms":"metrics.duration_ms",
		"service":"alerts.*.labels.service",
		"fields":{"host":"host.name"}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	root := decodeJSONNumbered(t, `{
		"alerts":[
			{"labels":{"alertname":"HighCPU","service":"api-edge"},"annotations":{"description":"cpu hot"},"fingerprint":9007199254740993},
			{"labels":{"alertname":"HighMemory","service":"api-worker"},"annotations":{"description":"memory hot"},"fingerprint":"fp-2"}
		],
		"metrics":{"duration_ms":"1234"},
		"service":{"name":"api"},
		"host":{"name":"web-1"}
	}`)
	req := inboundPayload{Body: "direct fallback"}
	applyPayloadMap(root, profile, &req)
	if req.Message != "cpu hot\n\nmemory hot" {
		t.Fatalf("wildcard message join wrong: %q", req.Message)
	}
	if req.Subject != "HighCPU, HighMemory" {
		t.Fatalf("wildcard subject join wrong: %q", req.Subject)
	}
	if req.Key != "9007199254740993, fp-2" {
		t.Fatalf("large numeric key was not preserved exactly: %q", req.Key)
	}
	if req.LatencyMs == nil || *req.LatencyMs != 1234 {
		t.Fatalf("mapped latency wrong: %v", req.LatencyMs)
	}
	if req.Service != "api-edge" || req.Fields["host"] != "web-1" {
		t.Fatalf("mapped metadata wrong: %+v", req)
	}

	// Wildcard extraction is capped so a batch cannot amplify one small body
	// into unbounded concatenation work.
	many := make([]any, 0, payloadPathMaxVals+8)
	for i := 0; i < payloadPathMaxVals+8; i++ {
		many = append(many, map[string]any{"annotations": map[string]any{"description": "x"}})
	}
	if got := mappedStrings(map[string]any{"alerts": many}, "alerts.*.annotations.description"); len(got) != payloadPathMaxVals {
		t.Fatalf("wildcard cap = %d, want %d", len(got), payloadPathMaxVals)
	}

	// Missing or non-scalar paths leave direct Relay-shaped fields alone.
	root = decodeJSONNumbered(t, `{"alerts":[{"annotations":{"description":{"nested":true}}}]}`)
	req = inboundPayload{Body: "direct fallback"}
	applyPayloadMap(root, profile, &req)
	if req.Message != "" || req.Body != "direct fallback" {
		t.Fatalf("missing path overwrote direct payload: %+v", req)
	}
}

func FuzzPayloadPath(f *testing.F) {
	for _, seed := range []string{
		"alerts.*.annotations.description", "alerts.0.labels.alertname",
		"", ".", "a..b", "*", "host.name",
	} {
		f.Add(seed)
	}
	root := map[string]any{
		"alerts": []any{
			map[string]any{"annotations": map[string]any{"description": "one"}},
			map[string]any{"annotations": map[string]any{"description": "two"}},
		},
		"host": map[string]any{"name": "web-1"},
	}
	f.Fuzz(func(t *testing.T, path string) {
		valid := validatePayloadPath(path) == nil
		got := mappedStrings(root, path)
		if !valid && len(got) != 0 {
			t.Fatalf("invalid path %q produced values %v", path, got)
		}
		if len(got) > payloadPathMaxVals {
			t.Fatalf("path values exceeded cap: %d", len(got))
		}
	})
}
