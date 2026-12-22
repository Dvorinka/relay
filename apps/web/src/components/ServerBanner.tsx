// Server-reachability strips under the top bar.
// Connected + server down: amber dot - cached data stays on screen, a
// probe loop reconnects on its own, and "Work locally" is offered where
// local mode exists.
// Local mode + remembered server back: green dot offering one-click
// sync-and-reconnect; while it's still down a strip says we're waiting.
import { useNavigate } from "@solidjs/router";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { connections } from "../lib/connections";
import { desktopServerUrl, isDesktop, isMobileShell } from "../lib/desktop";
import { net } from "../lib/net";
import {
  onServerUp,
  outboxPending,
  probeNow,
  serverState,
  watchServer,
} from "../lib/offline";
import { syncWithToken } from "../lib/sync";
import { useSession } from "../stores/session";
import { refreshUnread } from "../stores/unread";
import { Spinner, ConfirmDialog } from "./ui";

// Banners sit on the frame above the page, so they wear its ink.
export const bannerClass =
  "flex flex-wrap items-center gap-x-3 gap-y-2 px-4 pb-1.5 pt-2.5 text-base text-fg sm:px-5";
export const bannerButton =
  "flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-surface-2 px-2.5 text-base font-medium text-fg transition-opacity hover:opacity-80 disabled:opacity-50";

export function ServerBanner() {
  const session = useSession();
  const navigate = useNavigate();
  const [retrying, setRetrying] = createSignal(false);
  const [syncing, setSyncing] = createSignal(false);
  const [syncErr, setSyncErr] = createSignal("");
  const [shellUrl, setShellUrl] = createSignal("");
  const [localOpen, setLocalOpen] = createSignal(false);
  const [localBusy, setLocalBusy] = createSignal(false);

  const activeOrigin = () => net.serverUrl() || location.origin;
  const host = (url: string) => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  };
  const down = () =>
    !net.isLocal() && serverState(activeOrigin()) === "down";

  // Local mode keeps the last server URL (net.serverUrl, or the desktop
  // shell's config): watch it so "back online" appears without a reload.
  const remembered = () => net.serverUrl() || shellUrl();
  const rememberedState = () =>
    remembered() ? serverState(remembered()) : "unknown";
  const savedConn = () =>
    connections().find((c) => c.url === remembered() && c.token);

  // "Work locally" exists on the shells and cross-origin builds only —
  // same rule the login page and settings use.
  const altPaths = () => isDesktop() || isMobileShell() || !!net.serverUrl();

  onMount(() => {
    const off = onServerUp((origin) => {
      // Active server recovered: pull fresh session + unread state.
      if (!net.isLocal() && origin === activeOrigin()) {
        void session.refresh();
        void refreshUnread();
      }
    });
    onCleanup(off);
    if (net.isLocal()) {
      void desktopServerUrl().then((u) => {
        setShellUrl(u);
        const r = net.serverUrl() || u;
        if (r) watchServer(r);
      });
    } else {
      watchServer(activeOrigin());
    }
  });

  async function retryNow() {
    setRetrying(true);
    try {
      await probeNow(activeOrigin());
    } finally {
      setRetrying(false);
    }
  }

  // Saved-connection token present → replay local changes then adopt that
  // session; without one the Settings connect form is the path.
  async function reconnect() {
    const c = savedConn();
    if (!c) {
      navigate("/app/settings");
      return;
    }
    setSyncing(true);
    setSyncErr("");
    try {
      await syncWithToken(c.url, c.token);
      await session.adoptToken(c.url, c.token);
    } catch (e) {
      setSyncErr(e instanceof Error ? e.message : "Sync failed");
    } finally {
      setSyncing(false);
    }
  }

  return (
    <>
      <Show when={down()}>
        <div role="status" class={bannerClass}>
          <span class="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-warn" />
          <span class="min-w-0 flex-1">
            Cannot reach {host(activeOrigin())}. You are looking at the last saved copy, and Relay keeps trying.
            <Show when={outboxPending() > 0}>
              {" "}
              {outboxPending() === 1 ? "1 change waits" : `${outboxPending()} changes wait`} to be sent.
            </Show>
          </span>
          <button
            type="button"
            onClick={() => void retryNow()}
            disabled={retrying()}
            class={bannerButton}
          >
            {retrying() ? "Checking" : "Try now"}
          </button>
          <Show when={altPaths()}>
            <button
              type="button"
              onClick={() => setLocalOpen(true)}
              class={bannerButton}
            >
              Work locally
            </button>
          </Show>
        </div>
      </Show>
      <ConfirmDialog
        open={localOpen()}
        onOpenChange={setLocalOpen}
        title="Work locally on this device?"
        body={`Everything last synced from ${host(activeOrigin())} comes with you. What you do then stays on this device until you sign in again and sync. You can also stay here: changes wait and go out when the server is back.`}
        confirmLabel={localBusy() ? "Copying" : "Work locally"}
        pending={localBusy()}
        danger={false}
        onConfirm={() => {
          // Import can take a beat on a big cached workspace — keep the
          // dialog open with a busy label until enterLocal resolves.
          setLocalBusy(true);
          void session.enterLocal().finally(() => {
            setLocalBusy(false);
            setLocalOpen(false);
          });
        }}
      />
      <Show when={net.isLocal() && rememberedState() === "up"}>
        <div role="status" class={bannerClass}>
          <span class="h-2.5 w-2.5 shrink-0 rounded-full bg-good" />
          <span class="min-w-0 flex-1">
            {host(remembered())} is back online.
            <Show when={syncErr()}>
              <span class="text-bad"> {syncErr()}</span>
            </Show>
          </span>
          <button
            type="button"
            onClick={() => void reconnect()}
            disabled={syncing()}
            class={bannerButton}
          >
            <Show when={syncing()}>
              <Spinner class="h-3 w-3" />
            </Show>
            {syncing()
              ? "Syncing"
              : savedConn()
                ? "Send my changes and reconnect"
                : "Reconnect"}
          </button>
        </div>
      </Show>
      <Show when={net.isLocal() && rememberedState() === "down"}>
        <div role="status" class={bannerClass}>
          <span class="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-warn" />
          <span class="min-w-0 flex-1">
            Waiting for {host(remembered())} to come back. Your work is safe on this device.
          </span>
        </div>
      </Show>
    </>
  );
}
