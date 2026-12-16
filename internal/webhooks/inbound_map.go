package webhooks

// Generic inbound payload mapping. A hook profile is data, never code:
// dotted object paths, numeric array indexes, and "*" array wildcards only.
// Repeated wildcard values join into one inbound post; Relay does not try to
// turn one third-party batch into a batch of tickets.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

const (
	payloadMapCap       = 4 << 10
	payloadPathMaxLen   = 200
	payloadPathMaxDepth = 8
	payloadPathMaxVals  = 32
	payloadMapMaxFields = 24
)

// payloadMapProfile mirrors the validated jsonb shape. Targets are Relay's
// canonical intake field names; "message" is the canonical body target even
// though unmapped payloads may use text/body aliases.
type payloadMapProfile struct {
	Message   string            `json:"message"`
	From      string            `json:"from"`
	Subject   string            `json:"subject"`
	Key       string            `json:"key"`
	Kind      string            `json:"kind"`
	Service   string            `json:"service"`
	State     string            `json:"state"`
	LatencyMs string            `json:"latency_ms"`
	Level     string            `json:"level"`
	Env       string            `json:"env"`
	Release   string            `json:"release"`
	URL       string            `json:"url"`
	At        string            `json:"at"`
	Fields    map[string]string `json:"fields"`
}

var payloadMapTargets = map[string]bool{
	"message": true, "from": true, "subject": true, "key": true,
	"kind": true, "service": true, "state": true, "latency_ms": true,
	"level": true, "env": true, "release": true, "url": true, "at": true,
}

// normalizePayloadMap validates and canonicalizes the admin-supplied profile.
// nil/"null"/{} all mean the empty profile; invalid input is rejected at the
// trust boundary instead of being stored and misunderstood at delivery time.
func normalizePayloadMap(raw json.RawMessage) ([]byte, error) {
	trim := bytes.TrimSpace(raw)
	if len(trim) == 0 || bytes.Equal(trim, []byte("null")) {
		return []byte("{}"), nil
	}
	if len(trim) > payloadMapCap {
		return nil, errors.New("payload_map must be at most 4KiB")
	}
	var in map[string]any
	if err := json.Unmarshal(trim, &in); err != nil || in == nil {
		return nil, errors.New("payload_map must be a JSON object")
	}
	out := map[string]any{}
	for target, value := range in {
		if target == "fields" {
			fields, ok := value.(map[string]any)
			if !ok {
				return nil, errors.New("payload_map.fields must be an object of label:path entries")
			}
			if len(fields) > payloadMapMaxFields {
				return nil, fmt.Errorf("payload_map.fields allows at most %d entries", payloadMapMaxFields)
			}
			fout := map[string]string{}
			for label, rawPath := range fields {
				if label == "" || len(label) > 40 || oneLine(label, 40) != label {
					return nil, errors.New("payload_map field labels must be single-line strings up to 40 chars")
				}
				path, ok := rawPath.(string)
				if !ok {
					return nil, errors.New("payload_map field paths must be strings")
				}
				if err := validatePayloadPath(path); err != nil {
					return nil, fmt.Errorf("payload_map.fields.%s: %w", label, err)
				}
				fout[label] = path
			}
			if len(fout) > 0 {
				out["fields"] = fout
			}
			continue
		}
		if !payloadMapTargets[target] {
			return nil, fmt.Errorf("unknown payload_map target %q", target)
		}
		path, ok := value.(string)
		if !ok {
			return nil, fmt.Errorf("payload_map.%s must be a path string", target)
		}
		if err := validatePayloadPath(path); err != nil {
			return nil, fmt.Errorf("payload_map.%s: %w", target, err)
		}
		out[target] = path
	}
	return json.Marshal(out)
}

func validatePayloadPath(path string) error {
	if path == "" {
		return errors.New("path is empty")
	}
	if len(path) > payloadPathMaxLen {
		return fmt.Errorf("path exceeds %d chars", payloadPathMaxLen)
	}
	parts := strings.Split(path, ".")
	if len(parts) > payloadPathMaxDepth {
		return fmt.Errorf("path exceeds %d segments", payloadPathMaxDepth)
	}
	for _, part := range parts {
		if part == "" {
			return errors.New("path contains an empty segment")
		}
		if len(part) > 80 {
			return errors.New("path segment exceeds 80 chars")
		}
	}
	return nil
}

func parsePayloadMapProfile(rawProfile []byte) (payloadMapProfile, bool) {
	var profile payloadMapProfile
	if len(bytes.TrimSpace(rawProfile)) <= 2 {
		return profile, false
	}
	if err := json.Unmarshal(rawProfile, &profile); err != nil {
		return profile, false
	}
	return profile, true
}

// applyPayloadMap overlays configured paths onto the direct Relay-shaped
// payload. Missing or empty paths leave the direct values intact, so one hook
// can accept both its native source shape and the standard contract.
func applyPayloadMap(root any, rawProfile []byte, req *inboundPayload) {
	profile, ok := parsePayloadMapProfile(rawProfile)
	if !ok {
		return
	}
	set := func(path, sep string, assign func(string)) {
		if path == "" {
			return
		}
		vals := mappedStrings(root, path)
		if len(vals) == 0 {
			return
		}
		assign(strings.Join(vals, sep))
	}
	set(profile.Message, "\n\n", func(v string) { req.Message = v })
	set(profile.From, ", ", func(v string) { req.From = v })
	set(profile.Subject, ", ", func(v string) { req.Subject = v })
	set(profile.Key, ", ", func(v string) { req.Key = v })
	first := func(path string, assign func(string)) {
		if path == "" {
			return
		}
		if vals := mappedStrings(root, path); len(vals) > 0 {
			assign(vals[0])
		}
	}
	// Ops metadata is singular: a batch must not turn state into
	// "firing, resolved" or make `at` unparseable. The body carries the full
	// joined alert text; these fields describe the first matching item.
	first(profile.Kind, func(v string) { req.Kind = v })
	first(profile.Service, func(v string) { req.Service = v })
	first(profile.State, func(v string) { req.State = v })
	first(profile.Level, func(v string) { req.Level = v })
	first(profile.Env, func(v string) { req.Env = v })
	first(profile.Release, func(v string) { req.Release = v })
	first(profile.URL, func(v string) { req.URL = v })
	first(profile.At, func(v string) { req.At = v })
	if profile.LatencyMs != "" {
		for _, val := range mappedStrings(root, profile.LatencyMs) {
			if n, err := strconv.ParseInt(strings.TrimSpace(val), 10, 64); err == nil {
				req.LatencyMs = &n
				break
			}
		}
	}
	for label, path := range profile.Fields {
		vals := mappedStrings(root, path)
		if len(vals) == 0 {
			continue
		}
		if req.Fields == nil {
			req.Fields = map[string]any{}
		}
		req.Fields[label] = strings.Join(vals, ", ")
	}
}

// directPayloadJSON prepares the direct Relay layer for strict decoding.
// In the resolving pass it strips only direct fields whose mapped counterpart
// resolves, preserving standard-field fallback when a path is absent. If that
// strict decode hits a type collision, the caller retries with resolvingOnly
// false, stripping every mapped target name; unmanned malformed fields still
// fail validation either way.
func directPayloadJSON(rawBody []byte, root any, rawProfile []byte, resolvingOnly bool) []byte {
	profile, ok := parsePayloadMapProfile(rawProfile)
	if !ok {
		return rawBody
	}
	obj, ok := root.(map[string]any)
	if !ok {
		return []byte("{}")
	}
	copy := make(map[string]any, len(obj))
	for k, v := range obj {
		copy[k] = v
	}
	removeWhenMapped := func(path string, keys ...string) {
		if path == "" || (resolvingOnly && len(mappedStrings(root, path)) == 0) {
			return
		}
		for _, key := range keys {
			delete(copy, key)
		}
	}
	removeWhenMapped(profile.Message, "message", "text", "body")
	removeWhenMapped(profile.From, "from")
	removeWhenMapped(profile.Subject, "subject")
	removeWhenMapped(profile.Key, "key")
	removeWhenMapped(profile.Kind, "kind")
	removeWhenMapped(profile.Service, "service")
	removeWhenMapped(profile.State, "state")
	removeWhenMapped(profile.LatencyMs, "latency_ms")
	removeWhenMapped(profile.Level, "level")
	removeWhenMapped(profile.Env, "env")
	removeWhenMapped(profile.Release, "release")
	removeWhenMapped(profile.URL, "url")
	removeWhenMapped(profile.At, "at")
	// Custom mapped fields merge with a valid direct fields object. Only a
	// conflicting non-object "fields" value is stripped.
	if len(profile.Fields) > 0 {
		if _, ok := copy["fields"].(map[string]any); !ok {
			delete(copy, "fields")
		}
	}
	out, err := json.Marshal(copy)
	if err != nil {
		return []byte("{}")
	}
	return out
}

func mappedStrings(root any, path string) []string {
	if validatePayloadPath(path) != nil {
		return nil
	}
	vals := payloadPathValues(root, strings.Split(path, "."), nil)
	out := make([]string, 0, len(vals))
	for _, v := range vals {
		if s, ok := scalarString(v); ok {
			out = append(out, s)
		}
	}
	return out
}

// payloadPathValues walks one exact object key, array index, or "*" array
// wildcard at a time. Objects win numeric keys before array indexing because
// JSON object keys are strings; arrays only accept decimal indexes or "*".
func payloadPathValues(v any, parts []string, out []any) []any {
	if len(out) >= payloadPathMaxVals {
		return out
	}
	if len(parts) == 0 {
		return append(out, v)
	}
	part := parts[0]
	rest := parts[1:]
	switch node := v.(type) {
	case map[string]any:
		next, ok := node[part]
		if !ok {
			return out
		}
		return payloadPathValues(next, rest, out)
	case []any:
		if part == "*" {
			for _, item := range node {
				out = payloadPathValues(item, rest, out)
				if len(out) >= payloadPathMaxVals {
					return out
				}
			}
			return out
		}
		idx, err := strconv.Atoi(part)
		if err != nil || idx < 0 || idx >= len(node) {
			return out
		}
		return payloadPathValues(node[idx], rest, out)
	default:
		return out
	}
}

func scalarString(v any) (string, bool) {
	switch t := v.(type) {
	case string:
		if strings.TrimSpace(t) == "" {
			return "", false
		}
		return t, true
	case json.Number:
		return t.String(), true
	case float64:
		return strconv.FormatFloat(t, 'f', -1, 64), true
	case bool:
		return strconv.FormatBool(t), true
	default:
		return "", false
	}
}
