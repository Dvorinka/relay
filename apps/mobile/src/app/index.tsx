import AsyncStorage from "@react-native-async-storage/async-storage";
import { Asset } from "expo-asset";
import { fetch } from "expo/fetch";
import { Directory, File, Paths } from "expo-file-system";
import * as MediaLibrary from "expo-media-library";
import * as Notifications from "expo-notifications";
import * as Sharing from "expo-sharing";
import { useShareIntent } from "expo-share-intent";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Image,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  ToastAndroid,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import type { FileDownloadEvent } from "react-native-webview/lib/WebViewTypes";

import { ShareSheet } from "../ShareSheet";
import {
  filenameFromDisposition,
  loadSessionToken,
  saveSessionToken,
} from "../lib/relay";
import { C, display, sans, strong } from "../lib/theme";

// Relay on mobile is the server's web UI in a WebView — same screens, same
// fixes, zero duplicated client code. This file is only a shell: remember
// which server to load, keep in-app navigation inside the WebView, and hand
// everything else (auth, chat, issues, reviews) to the web app.
//
// Login persists on its own — the WebView keeps cookies + localStorage.

const STORE_KEY = "relay.serverUrl";

// Web notifications inside a WebView: Android's WebView has no Notification
// API, so inject a shim that relays `new Notification(...)` and
// requestPermission() to the native layer over postMessage. OS permission
// is asked only when the page requests it (the web app's Enable button).
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldPlaySound: true,
    shouldSetBadge: false,
    shouldShowBanner: true,
    shouldShowList: true,
  }),
});

const NOTIFY_BRIDGE = `
(function () {
  if (window.Notification) return;
  var pending = {};
  function N(title, opts) {
    opts = opts || {};
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: "notify", title: String(title), body: String(opts.body || "")
    }));
  }
  N.permission = window.__RN_NOTIFY_GRANTED__ ? "granted" : "default";
  N.requestPermission = function (cb) {
    var id = "p" + (N.__seq = (N.__seq || 0) + 1);
    var p = new Promise(function (res) {
      pending[id] = res;
      window.ReactNativeWebView.postMessage(
        JSON.stringify({ type: "notify-permission", id: id }));
    });
    p.then(function (r) { if (cb) cb(r); });
    return p;
  };
  window.__rnNotifyResolve = function (id, result) {
    N.permission = result;
    var r = pending[id];
    delete pending[id];
    if (r) r(result);
  };
  Object.defineProperty(window, "Notification", { value: N });
})();
true;
`;

function notifyBridge(granted: boolean): string {
  return (
    "window.__RN_NOTIFY_GRANTED__ = " + (granted ? "true" : "false") + ";" +
    NOTIFY_BRIDGE
  );
}

// Every page load pushes the web session token to native so the share sheet
// and download fallback can call REST endpoints with the same auth the SPA
// uses. Empty after sign-out — stored accordingly.
// It also reports the page's own colours, so the strips behind the status bar
// and the gesture bar belong to the app in light and dark.
// Also wires edge-swipe navigation: a right-swipe starting inside the left
// 28px of the screen goes back, the mirror on the right edge goes forward —
// hardware back already exists, this is the expected phone gesture.
const TOKEN_BRIDGE = `
try {
  window.ReactNativeWebView.postMessage(JSON.stringify({
    type: "token", token: localStorage.getItem("relay.token") || ""
  }));
} catch (e) {}
if (!window.__rnChrome) {
  window.__rnChrome = function () {
    var meta = document.querySelector('meta[name="theme-color"]');
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: "chrome",
      top: meta ? meta.content : "",
      bottom: getComputedStyle(document.body).backgroundColor
    }));
  };
  new MutationObserver(window.__rnChrome).observe(document.documentElement, {
    attributes: true, attributeFilter: ["class"]
  });
  window.__rnChrome();
}
if (!window.__rnSwipeNav) {
  window.__rnSwipeNav = true;
  var sx = 0, sy = 0, edge = 0;
  document.addEventListener("touchstart", function (e) {
    var t = e.touches[0];
    edge = t.clientX < 28 ? 1 : (t.clientX > window.innerWidth - 28 ? -1 : 0);
    sx = t.clientX; sy = t.clientY;
  }, { passive: true });
  document.addEventListener("touchend", function (e) {
    if (!edge) return;
    var t = e.changedTouches[0];
    var dx = t.clientX - sx, dy = t.clientY - sy;
    var e0 = edge;
    edge = 0;
    if (e0 === 1 && dx > 72 && Math.abs(dy) < dx / 2) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "nav-back" }));
    } else if (e0 === -1 && dx < -72 && Math.abs(dy) < -dx / 2) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "nav-forward" }));
    }
  }, { passive: true });
}
true;
`;

// Cold-start local mode: apps/web ships a single-file SPA build as
// assets/relay-app.html (see apps/web/scripts/inline-bundle.mjs). Rendered
// with baseUrl = the server origin, the bundled page shares localStorage
// with the real site — so seeding relay.local puts it straight into the
// web app's existing local mode, and the remembered serverUrl powers its
// reconnect flow. Seeded once: after the user reconnects, a pull-to-refresh
// must not drop them back into local mode.
function localSeed(server: string): string {
  return `
try {
  localStorage.setItem("relay.serverUrl", ${JSON.stringify(server)});
  if (!localStorage.getItem("relay.appSeeded")) {
    localStorage.setItem("relay.appSeeded", "1");
    localStorage.setItem("relay.local", "1");
  }
} catch (e) {}
`;
}

// Only plain opaque colours: anything else keeps the ink.
function solid(v: string | undefined): string {
  return v && /^(#[0-9a-f]{6}|rgb\([\d, ]+\))$/i.test(v) ? v : C.bg;
}

function toast(msg: string) {
  if (Platform.OS === "android") ToastAndroid.show(msg, ToastAndroid.SHORT);
  else Alert.alert(msg);
}

// normalizeServer accepts "relay.example.com" or a full URL and returns the
// origin the WebView should load. Empty/invalid input gets a null.
function normalizeServer(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    return u.origin;
  } catch {
    return null;
  }
}

// relay://open/<path> and relay://open?to=<path> map onto in-app routes;
// anything unrecognised lands on the app's root which redirects sensibly.
function deepLinkPath(raw: string): string {
  const m = /^relay:\/\/(?:open\/)?(.*)$/.exec(raw.trim());
  let rest = m?.[1] ?? "";
  if (rest.startsWith("open?to=")) rest = decodeURIComponent(rest.slice(8));
  rest = rest.replace(/^\/+/, "");
  const path = "/" + rest.split("?")[0];
  const query = rest.includes("?")
    ? "?" + rest.split("?").slice(1).join("?")
    : "";
  const ok =
    path === "/app" ||
    path === "/connect" ||
    path === "/login" ||
    path.startsWith("/app/") ||
    path.startsWith("/connect/");
  return (ok ? path : "/") + query;
}

export default function Shell() {
  const insets = useSafeAreaInsets();
  const web = useRef<WebView>(null);
  const [server, setServer] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [failed, setFailed] = useState(false);
  const [notifyGranted, setNotifyGranted] = useState(false);
  const [chrome, setChrome] = useState({ top: C.bg, bottom: C.bg });
  // Cold-start local mode: bundled single-file SPA loaded on demand.
  const [localMode, setLocalMode] = useState(false);
  const [localHtml, setLocalHtml] = useState<string | null>(null);
  const [localBusy, setLocalBusy] = useState(false);
  const { hasShareIntent, shareIntent, resetShareIntent } = useShareIntent();

  useEffect(() => {
    AsyncStorage.getItem(STORE_KEY).then((v) => {
      setServer(v ? normalizeServer(v) : null);
      setReady(true);
    });
    void Notifications.getPermissionsAsync().then((p) =>
      setNotifyGranted(p.granted),
    );
    if (Platform.OS === "android") {
      void Notifications.setNotificationChannelAsync("default", {
        name: "Messages",
        importance: Notifications.AndroidImportance.HIGH,
      });
    }
  }, []);

  const onWebMessage = useCallback((e: { nativeEvent: { data: string } }) => {
    let m: {
      type?: string;
      title?: string;
      body?: string;
      id?: string;
      token?: string;
      top?: string;
      bottom?: string;
    };
    try {
      m = JSON.parse(e.nativeEvent.data);
    } catch {
      return;
    }
    if (m.type === "token") {
      void saveSessionToken(m.token || null);
      return;
    }
    if (m.type === "chrome") {
      setChrome({ top: solid(m.top), bottom: solid(m.bottom) });
      return;
    }
    if (m.type === "nav-back") {
      if (canGoBack) web.current?.goBack();
      return;
    }
    if (m.type === "nav-forward") {
      if (canGoForward) web.current?.goForward();
      return;
    }
    if (m.type === "notify" && m.title) {
      void Notifications.scheduleNotificationAsync({
        content: { title: m.title, body: m.body },
        trigger: null,
      });
    } else if (m.type === "notify-permission" && m.id) {
      const id = m.id;
      void Notifications.requestPermissionsAsync().then((p) => {
        setNotifyGranted(p.granted);
        web.current?.injectJavaScript(
          `window.__rnNotifyResolve(${JSON.stringify(id)},` +
            `${JSON.stringify(p.granted ? "granted" : "denied")});true;`,
        );
      });
    }
  }, [canGoBack, canGoForward]);

  // Hardware back walks the WebView history before exiting.
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (canGoBack) {
        web.current?.goBack();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [canGoBack]);

  // Server down: keep retrying in the background — the app reconnects on
  // its own when the server comes back (same 15s cadence as desktop).
  useEffect(() => {
    if (!failed) return;
    const t = setInterval(() => web.current?.reload(), 15000);
    return () => clearInterval(t);
  }, [failed]);

  // "Work locally" from the down overlay: load the bundled SPA once, then
  // swap the WebView to it. The committed stub asset keeps the require
  // resolvable in builds that skipped `npm run build:bundle`.
  const workLocally = useCallback(async () => {
    if (!server || localBusy) return;
    setLocalBusy(true);
    try {
      const asset = Asset.fromModule(require("../../assets/relay-app.html"));
      await asset.downloadAsync();
      const uri = asset.localUri ?? asset.uri;
      if (!uri) throw new Error("no asset uri");
      const html = await new File(uri).text();
      if (html.includes("relay-app-stub")) {
        toast("This build has no offline app bundle");
        return;
      }
      setLocalHtml(html);
      setLocalMode(true);
      setFailed(false);
    } catch (e) {
      if (__DEV__) console.warn("local bundle load failed", e);
      toast("Local mode is unavailable in this build");
    } finally {
      setLocalBusy(false);
    }
  }, [server, localBusy]);

  // relay:// links (registered in app.json) open routes inside the web UI.
  // relay://server is the escape hatch back to the connect screen now that
  // the shell has no visible chrome. A link arriving before the WebView has
  // loaded is queued — injectJavaScript into a blank page is discarded.
  const webReady = useRef(false);
  const pendingLink = useRef<string | null>(null);
  // Set when the main request answers 5xx — onLoad still completes for the
  // error page, so clearing `failed` there must check this first.
  const navErr = useRef(false);
  const applyDeepLink = useCallback(
    (raw: string) => {
      if (!server) return;
      web.current?.injectJavaScript(
        `location.href=${JSON.stringify(server + deepLinkPath(raw))};true;`,
      );
    },
    [server],
  );
  const openDeepLink = useCallback(
    (raw: string | null) => {
      if (!raw) return;
      if (raw.trim().toLowerCase() === "relay://server") {
        void AsyncStorage.removeItem(STORE_KEY).then(() => {
          setServer(null);
          setFailed(false);
          setLocalMode(false);
        });
        return;
      }
      if (!server) return;
      if (webReady.current) applyDeepLink(raw);
      else pendingLink.current = raw;
    },
    [server, applyDeepLink],
  );
  useEffect(() => {
    void Linking.getInitialURL().then(openDeepLink);
    const sub = Linking.addEventListener("url", (e) => openDeepLink(e.url));
    return () => sub.remove();
  }, [openDeepLink]);

  // The Android WebView has no download path — the OS DownloadManager call
  // drops the auth headers/cookies Relay's attachment route needs, so the
  // transfer is done here with the bridged session token. Images and video
  // land in the gallery; everything else opens the system share/open-with
  // sheet so the file is never stranded in app storage.
  const onFileDownload = useCallback(async (e: FileDownloadEvent) => {
    const url = e.nativeEvent.downloadUrl;
    try {
      const token = await loadSessionToken();
      const res = await fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error("http_" + res.status);
      const mime = res.headers.get("content-type") ?? "";
      const name = filenameFromDisposition(
        res.headers.get("content-disposition"),
        url.split("?")[0].split("/").pop() || "download",
      );
      const dir = new Directory(Paths.cache, "downloads");
      if (!dir.exists) dir.create();
      const file = new File(dir, name);
      if (file.exists) file.delete();
      file.write(await res.bytes());

      if (mime.startsWith("image/") || mime.startsWith("video/")) {
        const perm = await MediaLibrary.requestPermissionsAsync();
        if (perm.granted) {
          await MediaLibrary.saveToLibraryAsync(file.uri);
          toast("Saved to gallery");
          return;
        }
      }
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(file.uri, { mimeType: mime || undefined });
      } else {
        toast("Saved to app storage");
      }
    } catch (err) {
      if (__DEV__) console.warn("download failed", err);
      toast("Download failed");
    }
  }, []);

  // Memoized so re-renders don't hand the WebView a new source object and
  // force a reload. baseUrl = the server origin keeps the bundled page's
  // localStorage/IndexedDB on the same origin as the real site.
  const source = useMemo(
    () =>
      localMode && localHtml && server
        ? { html: localHtml, baseUrl: server }
        : { uri: server ?? "" },
    [localMode, localHtml, server],
  );

  if (!ready) {
    return (
      <View style={[styles.fill, styles.center]}>
        <ActivityIndicator color={C.text} size="large" />
      </View>
    );
  }

  if (!server) {
    return <ConnectScreen onConnect={(s) => setServer(s)} insets={insets} />;
  }

  const host = new URL(server).host;

  return (
    <View style={styles.fill}>
      <View style={{ height: insets.top, backgroundColor: failed ? C.bg : chrome.top }} />
      <WebView
        ref={web}
        source={source}
        style={styles.fill}
        domStorageEnabled
        pullToRefreshEnabled
        setSupportMultipleWindows={false}
        setBuiltInZoomControls={false}
        setDisplayZoomControls={false}
        scalesPageToFit={false}
        sharedCookiesEnabled
        textZoom={100}
        injectedJavaScriptBeforeContentLoaded={
          notifyBridge(notifyGranted) + (localMode ? localSeed(server) : "")
        }
        onMessage={onWebMessage}
        onFileDownload={onFileDownload}
        allowsBackForwardNavigationGestures
        onNavigationStateChange={(nav) => {
          setCanGoBack(nav.canGoBack);
          setCanGoForward(nav.canGoForward);
        }}
        onLoadStart={() => {
          webReady.current = false;
          navErr.current = false;
        }}
        onLoadEnd={() => {
          webReady.current = true;
          web.current?.injectJavaScript(TOKEN_BRIDGE);
          const raw = pendingLink.current;
          pendingLink.current = null;
          if (raw) applyDeepLink(raw);
        }}
        onShouldStartLoadWithRequest={(req) => {
          // Same-origin stays inside; anything else goes to the real
          // browser (auth providers, downloads, external links). The
          // bundled local page loads as about:blank/baseUrl — let it.
          if (localMode && req.url === "about:blank") return true;
          if (req.url.startsWith(server)) return true;
          if (/^https?:\/\//.test(req.url)) void Linking.openURL(req.url);
          return false;
        }}
        onError={() => setFailed(true)}
        // A dead server can answer an error page instead of failing the
        // connection — a killed Cloudflare tunnel returns HTTP 530, which
        // loads "successfully". 5xx on the main request is still down.
        onHttpError={(e) => {
          if (e.nativeEvent.statusCode >= 500) {
            navErr.current = true;
            setFailed(true);
          }
        }}
        onLoad={() => {
          if (!navErr.current) setFailed(false);
        }}
        renderLoading={() => (
          <View style={[styles.fill, styles.center, styles.overlay]}>
            <ActivityIndicator color={C.text} size="large" />
          </View>
        )}
        startInLoadingState
      />
      <View style={{ height: insets.bottom, backgroundColor: failed ? C.bg : chrome.bottom }} />
      {failed && (
        <View style={[styles.overlay, styles.down]}>
          <Text style={styles.title}>Can{"\u2019"}t reach your server</Text>
          <Text style={styles.subtitle}>
            {host} is not answering. Relay tries again every 15 seconds and
            opens by itself when the server is back.
          </Text>
          <Pressable
            style={styles.connectBtn}
            onPress={() => {
              setFailed(false);
              web.current?.reload();
            }}
          >
            <Text style={styles.connectBtnText}>Try again now</Text>
          </Pressable>
          <Pressable
            style={styles.errBtn}
            onPress={() => void workLocally()}
            disabled={localBusy}
          >
            <Text style={styles.errBtnText}>
              {localBusy ? "Opening..." : "Work on this device for now"}
            </Text>
          </Pressable>
          <Pressable
            style={styles.errBtn}
            onPress={() =>
              AsyncStorage.removeItem(STORE_KEY).then(() => {
                setServer(null);
                setFailed(false);
                setLocalMode(false);
              })
            }
          >
            <Text style={styles.errBtnText}>Use another server</Text>
          </Pressable>
        </View>
      )}
      {hasShareIntent && (
        <ShareSheet
          server={server}
          files={shareIntent.files ?? []}
          text={shareIntent.text ?? shareIntent.webUrl}
          onDone={(projectId) => {
            resetShareIntent();
            if (projectId && webReady.current) {
              web.current?.injectJavaScript(
                `location.href=${JSON.stringify(server + "/app/p/" + projectId)};true;`,
              );
            }
          }}
        />
      )}
    </View>
  );
}

function ConnectScreen(props: {
  onConnect: (server: string) => void;
  insets: { top: number; bottom: number };
}) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState(false);

  function submit() {
    const s = normalizeServer(url);
    if (!s) {
      setError(true);
      return;
    }
    void AsyncStorage.setItem(STORE_KEY, s).then(() => props.onConnect(s));
  }

  return (
    <KeyboardAvoidingView
      style={[
        styles.fill,
        { paddingTop: props.insets.top, paddingBottom: props.insets.bottom },
      ]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View style={styles.connect}>
        <Image
          source={require("../../assets/icon.png")}
          style={styles.logo}
          resizeMode="contain"
          accessible={false}
        />
        <Text style={styles.title}>Where is your Relay?</Text>
        <Text style={styles.subtitle}>
          Type the address of the server you or your team run. You sign in on
          the next screen.
        </Text>
        <Text style={styles.label}>Server address</Text>
        <TextInput
          style={[styles.input, error && styles.inputError]}
          accessibilityLabel="Server address"
          value={url}
          onChangeText={(t) => {
            setUrl(t);
            setError(false);
          }}
          placeholder="relay.example.com"
          placeholderTextColor={C.muted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          returnKeyType="go"
          onSubmitEditing={submit}
        />
        {error && (
          <Text style={styles.errText}>
            That is not an address. It looks like relay.example.com
          </Text>
        )}
        <Pressable style={styles.connectBtn} onPress={submit} accessibilityRole="button">
          <Text style={styles.connectBtnText}>Connect</Text>
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: C.bg },
  center: { alignItems: "center", justifyContent: "center" },
  overlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: C.bg,
    padding: 24,
  },
  down: { justifyContent: "center" },
  errText: { ...sans, color: C.bad, fontSize: 15, marginTop: 8 },
  errBtn: {
    marginTop: 10,
    height: 52,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 12,
  },
  errBtnText: { ...strong, color: C.text, fontSize: 16 },
  connect: { flex: 1, paddingHorizontal: 24, paddingTop: 56 },
  logo: { width: 64, height: 64, marginLeft: -10, marginBottom: 28 },
  title: { ...display, color: C.text, fontSize: 32, lineHeight: 37 },
  subtitle: {
    ...sans,
    color: C.muted,
    fontSize: 17,
    lineHeight: 25,
    marginTop: 10,
    marginBottom: 32,
  },
  label: { ...strong, color: C.text, fontSize: 15, marginBottom: 8 },
  input: {
    ...sans,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 12,
    color: C.text,
    paddingHorizontal: 16,
    height: 52,
    fontSize: 17,
    backgroundColor: C.surface,
  },
  inputError: { borderColor: C.bad },
  connectBtn: {
    marginTop: 14,
    backgroundColor: C.text,
    borderRadius: 12,
    height: 52,
    alignItems: "center",
    justifyContent: "center",
  },
  connectBtnText: { ...strong, color: C.on, fontSize: 16 },
});
