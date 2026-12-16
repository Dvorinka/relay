package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"testing/fstest"

	"github.com/wailsapp/wails/v2/pkg/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options"
	assetserveropts "github.com/wailsapp/wails/v2/pkg/options/assetserver"
)

// stubRuntime satisfies assetserver.RuntimeAssets — the bridge JS is unused
// in tests but the AssetServer requires the interface.
type stubRuntime struct{}

func (stubRuntime) DesktopIPC() []byte       { return nil }
func (stubRuntime) WebsocketIPC() []byte     { return nil }
func (stubRuntime) RuntimeDesktopJS() []byte { return nil }

// The whole job of the shell is: webview hits app:// origin, API calls land
// on the configured server with cookies and bodies intact.
func TestProxyForwardsAPI(t *testing.T) {
	var gotPath, gotCookie, gotBody string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotCookie = r.Header.Get("Cookie")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		w.Header().Set("Set-Cookie", "relay_session=abc; HttpOnly")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()

	app := &App{cfg: &Config{ServerURL: upstream.URL}}
	app.handler.Store(app.buildHandler())

	req := httptest.NewRequest("POST", "/api/auth/login", strings.NewReader(`{"email":"a"}`))
	req.Header.Set("Cookie", "relay_session=xyz")
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	app.ServeHTTP(rr, req)

	if gotPath != "/api/auth/login" || gotCookie != "relay_session=xyz" || gotBody != `{"email":"a"}` {
		t.Fatalf("proxy dropped data: path=%s cookie=%s body=%s", gotPath, gotCookie, gotBody)
	}
	if !strings.Contains(rr.Header().Get("Set-Cookie"), "relay_session=abc") {
		t.Fatal("upstream Set-Cookie not relayed to webview")
	}
}

// Regression for the "Loading…" hang: embedded placeholder assets won the
// AssetServer's file-first lookup and shadowed "/", so the proxy handler never
// ran. Drive the real AssetServer to prove "/" reaches the app handler.
func TestAssetServerRoutesToApp(t *testing.T) {
	app := &App{cfg: &Config{}}
	app.handler.Store(app.buildHandler())

	srv, err := assetserver.NewAssetServer("", assetserveropts.Options{Handler: app}, false, nil, stubRuntime{})
	if err != nil {
		t.Fatal(err)
	}

	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, httptest.NewRequest("GET", "/", nil))
	body := rr.Body.String()
	if strings.Contains(body, "Loading") {
		t.Fatal("placeholder shadowed the handler — regression of the Loading… bug")
	}
	if !strings.Contains(body, "server_url") {
		t.Fatal("expected the connect form via the app handler")
	}
}

func TestSetupPageWhenUnconfigured(t *testing.T) {
	app := &App{cfg: &Config{}}
	app.handler.Store(app.buildHandler())
	rr := httptest.NewRecorder()
	app.ServeHTTP(rr, httptest.NewRequest("GET", "/", nil))
	if !strings.Contains(rr.Body.String(), "server_url") {
		t.Fatal("expected the connect form")
	}
}

// Offline mode: embedded SPA serves files, unknown client-side routes fall
// back to index.html, and /api/* never gets HTML.
func TestOfflineSPARouting(t *testing.T) {
	dist := fstest.MapFS{
		"index.html":       {Data: []byte("<html>relay app</html>")},
		"assets/app.js":    {Data: []byte("console.log(1)")},
		"assets/style.css": {Data: []byte("body{}")},
	}
	h := spaHandler(dist)

	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest("GET", "/", nil))
	if !strings.Contains(rr.Body.String(), "relay app") {
		t.Fatal("index.html not served at /")
	}

	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest("GET", "/assets/app.js", nil))
	if rr.Body.String() != "console.log(1)" {
		t.Fatal("static asset not served")
	}

	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest("GET", "/projects/abc/chat", nil))
	if !strings.Contains(rr.Body.String(), "relay app") {
		t.Fatal("client route did not fall back to index.html")
	}

	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest("GET", "/api/health", nil))
	if rr.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for /api/*, got %d", rr.Code)
	}
}

// Stub builds (no real bundle embedded) must refuse offline mode rather
// than dead-end the user on a broken page.
func TestOfflineRejectedWhenBundleMissing(t *testing.T) {
	app := &App{cfg: &Config{}}
	app.handler.Store(app.buildHandler())
	req := httptest.NewRequest("POST", "/", strings.NewReader("offline=1"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rr := httptest.NewRecorder()
	app.ServeHTTP(rr, req)
	if rr.Code == http.StatusOK && !offlineAvailable() {
		t.Fatal("accepted offline mode without a bundled SPA")
	}
}

// The connect form submits as a plain GET (WebKitGTK can drop POST bodies):
// /?server_url=… persists the choice, swaps the handler, and redirects to /.
func TestSetupPageGetChoice(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("upstream app"))
	}))
	defer upstream.Close()

	app := &App{cfg: &Config{}}
	app.handler.Store(app.buildHandler())

	rr := httptest.NewRecorder()
	app.ServeHTTP(rr, httptest.NewRequest("GET", "/?server_url="+upstream.URL, nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("expected bridge page after choice, got %d", rr.Code)
	}
	if !strings.Contains(rr.Body.String(), "removeItem('relay.local')") {
		t.Fatalf("bridge page must clear local-mode flag for server connect, got %q", rr.Body.String())
	}
	if app.cfg.ServerURL != upstream.URL || app.cfg.Offline {
		t.Fatalf("choice not applied: %+v", app.cfg)
	}

	rr = httptest.NewRecorder()
	app.ServeHTTP(rr, httptest.NewRequest("GET", "/", nil))
	if rr.Body.String() != "upstream app" {
		t.Fatalf("expected proxied app after connect, got %q", rr.Body.String())
	}
}

// The SPA syncs the shell config when it changes mode itself (connect from
// local mode, or "Work locally" while connected): 204 on apply, 400 on bad
// input, and the handler hot-swaps to match.
func TestDesktopConfigFromSPA(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("upstream app"))
	}))
	defer upstream.Close()

	app := &App{cfg: &Config{Offline: true}}
	app.handler.Store(app.buildHandler())

	rr := httptest.NewRecorder()
	app.ServeHTTP(rr, httptest.NewRequest("GET",
		"/~desktop-config?server_url="+upstream.URL+"&offline=0", nil))
	if rr.Code != http.StatusNoContent {
		t.Fatalf("expected 204, got %d", rr.Code)
	}
	if app.cfg.ServerURL != upstream.URL || app.cfg.Offline {
		t.Fatalf("config not applied: %+v", app.cfg)
	}

	rr = httptest.NewRecorder()
	app.ServeHTTP(rr, httptest.NewRequest("GET", "/", nil))
	if rr.Body.String() != "upstream app" {
		t.Fatalf("expected proxy after config sync, got %q", rr.Body.String())
	}

	rr = httptest.NewRecorder()
	app.ServeHTTP(rr, httptest.NewRequest("GET", "/~desktop-config?server_url=&offline=0", nil))
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("empty server_url: got %d", rr.Code)
	}
}

// A dead server used to leave the webview on a bare 502. Navigations now get
// a page that names the server and offers retry + local mode; API calls keep
// a plain 502 so client code sees an error instead of HTML.
func TestServerDownPage(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	upstream.Close() // guaranteed connection refused

	app := &App{cfg: &Config{ServerURL: upstream.URL}}
	app.handler.Store(app.buildHandler())

	req := httptest.NewRequest("GET", "/", nil)
	req.Header.Set("Accept", "text/html,application/xhtml+xml")
	rr := httptest.NewRecorder()
	app.ServeHTTP(rr, req)
	body := rr.Body.String()
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("expected 502, got %d", rr.Code)
	}
	for _, want := range []string{"Can't reach the Relay server", "Try again"} {
		if !strings.Contains(body, want) {
			t.Fatalf("down page missing %q", want)
		}
	}
	if offlineAvailable() && !strings.Contains(body, "Work locally") {
		t.Fatal("down page should offer local mode when the bundle is embedded")
	}

	rr = httptest.NewRecorder()
	app.ServeHTTP(rr, httptest.NewRequest("GET", "/api/auth/session", nil))
	if rr.Code != http.StatusBadGateway || strings.Contains(rr.Body.String(), "<html") {
		t.Fatalf("API fetch should get a plain 502, got %d %q", rr.Code, rr.Body.String())
	}
}

// Gateway errors arrive as responses, not transport failures — a dead
// Cloudflare tunnel returns a 530 page. Navigations get the down page too.
func TestServerDownPageOnHTTPError(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(530)
		_, _ = w.Write([]byte("<html>cloudflare error</html>"))
	}))
	defer upstream.Close()

	app := &App{cfg: &Config{ServerURL: upstream.URL}}
	app.handler.Store(app.buildHandler())

	req := httptest.NewRequest("GET", "/", nil)
	req.Header.Set("Accept", "text/html")
	rr := httptest.NewRecorder()
	app.ServeHTTP(rr, req)
	if !strings.Contains(rr.Body.String(), "Can't reach the Relay server") {
		t.Fatalf("530 upstream should render the down page, got %q", rr.Body.String())
	}
}

// "Work locally" from the down page flips to the embedded SPA but keeps the
// configured server so reconnecting after the outage isn't a re-type.
func TestWorkOfflineKeepsServerURL(t *testing.T) {
	if !offlineAvailable() {
		t.Skip("test build has no embedded SPA bundle")
	}
	t.Setenv("HOME", t.TempDir())
	app := &App{cfg: &Config{ServerURL: "http://relay.test"}}
	app.handler.Store(app.buildHandler())

	rr := httptest.NewRecorder()
	app.ServeHTTP(rr, httptest.NewRequest("GET", "/~desktop-offline", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("expected bridge page, got %d", rr.Code)
	}
	if !strings.Contains(rr.Body.String(), "setItem('relay.local','1')") {
		t.Fatal("bridge must set local-mode flag")
	}
	if !app.cfg.Offline || app.cfg.ServerURL != "http://relay.test" {
		t.Fatalf("offline should keep the server URL for reconnect: %+v", app.cfg)
	}
}

func TestDesktopOpen(t *testing.T) {
	app := &App{cfg: &Config{ServerURL: "http://relay.test"}}
	app.handler.Store(app.buildHandler())

	cases := []struct {
		query string
		want  int
	}{
		{"u=https%3A%2F%2Fgithub.com%2Fapps%2Fx", http.StatusNoContent},
		{"u=/api/github/manifest-page%3Fm%3Dabc", http.StatusNoContent}, // resolves against server
		{"u=javascript%3Aalert(1)", http.StatusBadRequest},
		{"u=ftp%3A%2F%2Fx.test", http.StatusBadRequest},
		{"u=%2F%2Fevil.test", http.StatusBadRequest}, // scheme-relative must not become https
		{"", http.StatusBadRequest},
	}
	for _, tc := range cases {
		rr := httptest.NewRecorder()
		app.ServeHTTP(rr, httptest.NewRequest("GET", "/~desktop-open?"+tc.query, nil))
		if rr.Code != tc.want {
			t.Errorf("?%s: got %d, want %d", tc.query, rr.Code, tc.want)
		}
	}

	// Root-relative URL with no configured server must not resolve.
	app2 := &App{cfg: &Config{}}
	app2.handler.Store(app2.buildHandler())
	rr := httptest.NewRecorder()
	app2.ServeHTTP(rr, httptest.NewRequest("GET", "/~desktop-open?u=/api/x", nil))
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("relative URL without server: got %d", rr.Code)
	}
}

func TestDesktopWindowMode(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", home)
	app := &App{cfg: &Config{}}
	app.handler.Store(app.buildHandler())

	get := func() (int, map[string]any) {
		t.Helper()
		rr := httptest.NewRecorder()
		app.ServeHTTP(rr, httptest.NewRequest("GET", "/~desktop-window", nil))
		var body map[string]any
		if err := json.NewDecoder(rr.Body).Decode(&body); err != nil {
			t.Fatalf("window mode GET returned non-JSON: %v", err)
		}
		return rr.Code, body
	}
	post := func(path string) (int, map[string]any) {
		t.Helper()
		rr := httptest.NewRecorder()
		app.ServeHTTP(rr, httptest.NewRequest("POST", path, nil))
		var body map[string]any
		if rr.Header().Get("Content-Type") == "application/json" {
			_ = json.NewDecoder(rr.Body).Decode(&body)
		}
		return rr.Code, body
	}

	code, body := get()
	if code != http.StatusOK || body["fullscreen"] != false || body["always_on_top"] != false {
		t.Fatalf("initial window mode: %d %v", code, body)
	}

	code, body = post("/~desktop-window?fullscreen=1")
	if code != http.StatusOK || body["fullscreen"] != true || body["always_on_top"] != false {
		t.Fatalf("fullscreen update: %d %v", code, body)
	}
	if !app.cfg.WindowFullscreen || app.cfg.WindowAlwaysOnTop {
		t.Fatalf("fullscreen not persisted independently: %+v", app.cfg)
	}

	code, body = post("/~desktop-window?always_on_top=1")
	if code != http.StatusOK || body["fullscreen"] != true || body["always_on_top"] != true {
		t.Fatalf("always-on-top update: %d %v", code, body)
	}

	code, body = post("/~desktop-window?fullscreen=0")
	if code != http.StatusOK || body["fullscreen"] != false || body["always_on_top"] != true {
		t.Fatalf("independent clear: %d %v", code, body)
	}

	raw, err := os.ReadFile(mustConfigPath(t))
	if err != nil {
		t.Fatalf("config not written: %v", err)
	}
	var saved Config
	if err := json.Unmarshal(raw, &saved); err != nil {
		t.Fatalf("saved config malformed: %v", err)
	}
	if saved.WindowFullscreen || !saved.WindowAlwaysOnTop {
		t.Fatalf("saved window flags = %+v", saved)
	}

	if code, _ := post("/~desktop-window?fullscreen=perhaps"); code != http.StatusBadRequest {
		t.Fatalf("malformed fullscreen accepted: %d", code)
	}
	if code, _ := post("/~desktop-window?always_on_top=perhaps"); code != http.StatusBadRequest {
		t.Fatalf("malformed always_on_top accepted: %d", code)
	}

	code, _ = post("/~desktop-window?fullscreen=1&always_on_top=perhaps")
	if code != http.StatusBadRequest {
		t.Fatalf("mixed malformed update accepted: %d", code)
	}
	code, body = get()
	if code != http.StatusOK || body["fullscreen"] != false || body["always_on_top"] != true {
		t.Fatalf("rejected mixed update half-applied: %d %v", code, body)
	}
}

func mustConfigPath(t *testing.T) string {
	t.Helper()
	path, err := configPath()
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func TestInitialWindowStartState(t *testing.T) {
	if got := initialWindowStartState(true); got != options.Fullscreen {
		t.Fatalf("fullscreen start state = %v", got)
	}
	if got := initialWindowStartState(false); got != options.Normal {
		t.Fatalf("normal start state = %v", got)
	}
}
