import { A } from "@solidjs/router";
import { ApiClientError } from "@relay/api-client";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { ChevronLeftIcon } from "../../components/icons";
import { FormError, Spinner } from "../../components/ui";
import {
  browserAuth,
  desktopServerUrl,
  isDesktop,
  isMobileShell,
} from "../../lib/desktop";
import { net } from "../../lib/net";
import { FREE_SERVER_URL } from "../../lib/servers";
import { useSession } from "../../stores/session";
import {
  AuthChoice,
  AuthField,
  AuthLayout,
  authButtonClass,
  authInputClass,
  authQuietClass,
} from "./AuthLayout";

export default function Login() {
  const session = useSession();
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);
  const [showServer, setShowServer] = createSignal(!!net.serverUrl());
  const [serverUrl, setServerUrl] = createSignal(net.serverUrl());
  // Browser sign-in (desktop shell): browserAuth() mints a code on the target
  // server, the system browser approves it, the promise resolves with a token.
  // browserPending is the "waiting" state; cancelAuth stops polling.
  const [browserPending, setBrowserPending] = createSignal(false);
  let cancelAuth: (() => void) | null = null;
  // The proxied SPA clears localStorage relay.serverUrl on purpose (same-origin
  // calls), so in the desktop shell the configured URL only exists in Go —
  // fetched once for the browser sign-in open URL.
  const [shellUrl, setShellUrl] = createSignal("");
  // "Different server" and "Work locally" only exist where the API isn't
  // same-origin: the desktop or mobile shell, or a cross-origin SPA. On a
  // hosted server's own web UI they would point at itself — meaningless.
  const altPaths = () => isDesktop() || isMobileShell() || !!net.serverUrl();
  // First-run fork: when no server is configured the user chooses local vs
  // server before seeing a form that assumes one. Returning users (stored
  // server URL) skip the chooser straight to sign-in.
  const [choseServer, setChoseServer] = createSignal(false);
  const showChoice = () =>
    altPaths() && !net.serverUrl() && !choseServer();

  function pickServer() {
    setChoseServer(true);
    setShowServer(true);
  }

  function pickFree() {
    setServerUrl(FREE_SERVER_URL);
    setChoseServer(true);
    setShowServer(true);
  }

  onMount(() => {
    if (isDesktop() && !net.serverUrl()) {
      void desktopServerUrl().then(setShellUrl);
    }
  });

  onCleanup(() => cancelAuth?.());

  function stopBrowserAuth() {
    cancelAuth?.();
    setBrowserPending(false);
  }

  // The server URL field wins while it is visible; otherwise the stored
  // connection. In the desktop shell there is no same-origin fallback —
  // wails.localhost is the app's own proxy, not a Relay server.
  function targetServer(): string | null {
    const typed = serverUrl().trim().replace(/\/+$/, "");
    if (showServer() && typed) return typed;
    return (
      net.serverUrl() ||
      shellUrl() ||
      (isDesktop() ? null : window.location.origin)
    );
  }

  async function startBrowserAuth() {
    let url = targetServer();
    if (!url && isDesktop()) {
      // The onMount fetch may not have landed yet — ask the shell directly.
      const shell = await desktopServerUrl();
      if (shell) {
        setShellUrl(shell);
        url = shell;
      }
    }
    if (!url) {
      setShowServer(true);
      setError("Enter the server address first.");
      return;
    }
    setError(null);
    setBrowserPending(true);
    const { promise, cancel } = browserAuth(url);
    cancelAuth = cancel;
    try {
      const token = await promise;
      if (token !== null) await session.adoptToken(url, token);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign in failed");
    } finally {
      setBrowserPending(false);
      cancelAuth = null;
    }
  }

  async function onSubmit(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    setError(null);
    setPending(true);
    try {
      // On success the store updates and RequireAnon redirects to /.
      await session.login(
        {
          email: String(data.get("email") ?? ""),
          password: String(data.get("password") ?? ""),
        },
        String(data.get("server_url") ?? "").trim() || undefined,
      );
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.status === 401
            ? "That email and password do not match."
            : err.message
          : "That server did not answer. Check the address, or try again in a moment.",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <AuthLayout
      title={showChoice() ? "Where should your work live?" : "Sign in"}
      subtitle={showChoice() ? "You can change this later in Settings." : undefined}
      footer={
        showChoice() ? undefined : (
          <>
            New here?{" "}
            <A
              href="/register"
              class="link font-semibold"
            >
              Create an account
            </A>
          </>
        )
      }
    >
      <Show
        when={!showChoice()}
        fallback={
          <AuthChoice
            onLocal={() => void session.enterLocal()}
            onServer={pickServer}
            onFree={pickFree}
          />
        }
      >
        <Show when={altPaths() && !net.serverUrl()}>
          <button
            type="button"
            class="link mb-5 inline-flex items-center gap-1.5 text-base font-semibold"
            onClick={() => setChoseServer(false)}
          >
            <ChevronLeftIcon class="h-4 w-4" />
            All options
          </button>
        </Show>
        <form onSubmit={onSubmit} class="flex flex-col gap-5">
        <AuthField label="Email">
          <input
            type="email"
            name="email"
            required
            autocomplete="email"
            class={authInputClass}
          />
        </AuthField>
        <div>
          <AuthField label="Password">
            <input
              type="password"
              name="password"
              required
              autocomplete="current-password"
              class={authInputClass}
            />
          </AuthField>
          <div class="mt-1.5 flex items-center justify-between">
            <Show when={altPaths()} fallback={<span />}>
              <button
                type="button"
                class="link text-base"
                onClick={() => setShowServer((v) => !v)}
              >
                {showServer() ? "Use this server" : "Use another server"}
              </button>
            </Show>
            <A
              href="/forgot"
              class="link text-base"
            >
              Forgot password?
            </A>
          </div>
        </div>
        <Show when={showServer()}>
          <AuthField label="Server address">
            <input
              type="url"
              name="server_url"
              placeholder="https://relay.example.com"
              value={serverUrl()}
              onInput={(e) => setServerUrl(e.currentTarget.value)}
              class={authInputClass}
            />
          </AuthField>
        </Show>
        <FormError message={error()} />
        <button
          type="submit"
          disabled={pending()}
          class={authButtonClass}
        >
          {pending() ? "Signing in" : "Sign in"}
        </button>
      </form>
      <Show when={isDesktop()}>
        <div class="mt-3">
          <Show
            when={!browserPending()}
            fallback={
              <div class="flex h-12 items-center gap-3 rounded-lg bg-sunken px-4">
                <Spinner class="h-3.5 w-3.5" />
                <p class="flex-1 text-base">
                  Approve this in your browser
                </p>
                <button
                  type="button"
                  class="link text-base font-semibold"
                  onClick={stopBrowserAuth}
                >
                  Cancel
                </button>
              </div>
            }
          >
            <button
              type="button"
              class={authQuietClass}
              onClick={() => void startBrowserAuth()}
            >
              Sign in with your browser
            </button>
          </Show>
        </div>
      </Show>
        <Show when={net.serverUrl()}>
          <div class="mt-3">
            <button
              type="button"
              class={authQuietClass}
              onClick={() => session.enterLocal()}
            >
              Work on this device only
            </button>
          </div>
        </Show>
      </Show>
    </AuthLayout>
  );
}
