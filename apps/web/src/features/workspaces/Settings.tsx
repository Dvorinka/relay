import {
  ApiClientError,
  createClient,
  type WorkspaceRole,
} from "@relay/api-client";
import {
  createResource,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import {
  ColorField,
  Field,
  FormError,
  PageHead,
  Segmented,
  Spinner,
  SubmitButton,
  inputClass,
  listClass,
  pageClass,
  secondaryButtonClass,
} from "../../components/ui";
import { Face, ProjectTile } from "../../components/glyphs";
import { iconButtonClass, PictureRow, SettingRow, SettingsCard, SettingsSection, SwitchRow } from "../../components/settings";
import { Select } from "../../components/Select";
import { TrashIcon } from "../../components/icons";
import {
  activateConnection,
  connectionHue,
  connections,
  forgetConnection,
  rememberConnection,
} from "../../lib/connections";
import { api } from "../../lib/api";
import { browserAuth } from "../../lib/desktop";
import { FREE_SERVER_URL } from "../../lib/servers";
import { subscribe } from "../../lib/events";
import { net } from "../../lib/net";
import {
  deliver,
  notifyCategory,
  notifyEnabled,
  requestNotifyPermission,
  setNotifyCategory,
  setNotifyEnabled,
  type NotifyCategory,
} from "../../lib/notify";
import {
  notifySound,
  playSound,
  setNotifySound,
  SOUNDS,
  type SoundId,
} from "../../lib/sounds";
import {
  desktopAutostart,
  desktopBackground,
  desktopQuit,
  desktopSetAutostart,
  desktopSetBackground,
  desktopSetWindowMode,
  desktopServerUrl,
  desktopWindowMode,
  isDesktop,
  isMobileShell,
} from "../../lib/desktop";
import {
  syncToServer,
  syncWithToken,
  type SyncResult,
} from "../../lib/sync";
import { useSession } from "../../stores/session";
import { activeWorkspace } from "../../stores/workspace";
import {
  setChatStyle,
  setClockFormat,
  setDensity,
  setThemePref,
  useChatStyle,
  useClock,
  useDensity,
  useTheme,
} from "../../stores/theme";
import GitHubAppSection from "../github/GitHubAppSection";
import SmtpSection from "./SmtpSection";

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiClientError
    ? err.message
    : err instanceof Error
      ? err.message
      : fallback;
}

function ChangePasswordForm() {
  const [error, setError] = createSignal<string | null>(null);
  const [done, setDone] = createSignal(false);
  const [pending, setPending] = createSignal(false);

  async function onSubmit(e: SubmitEvent) {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    setError(null);
    setDone(false);
    setPending(true);
    try {
      await api.changePassword(
        String(data.get("current_password") ?? ""),
        String(data.get("new_password") ?? ""),
      );
      form.reset();
      setDone(true);
    } catch (err) {
      setError(
        err instanceof ApiClientError && err.status === 401
          ? "The current password is not right."
          : errorMessage(err, "Could not update password"),
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} class="flex max-w-sm flex-col gap-4">
      <h3 class="text-md font-semibold">Change your password</h3>
      <Field label="Current password">
        <input
          type="password"
          name="current_password"
          required
          autocomplete="current-password"
          class={inputClass}
        />
      </Field>
      <Field label="New password">
        <input
          type="password"
          name="new_password"
          required
          autocomplete="new-password"
          class={inputClass}
        />
      </Field>
      <FormError message={error()} />
      <Show when={done()}>
        <p class="text-base text-good" role="status">Password changed.</p>
      </Show>
      <div>
        <SubmitButton pending={pending()}>
          {pending() ? "Saving" : "Change password"}
        </SubmitButton>
      </div>
    </form>
  );
}

function MemberList(props: { workspaceId: string; canInvite: boolean }) {
  const [members, { refetch }] = createResource(
    () => props.workspaceId,
    async (id) => (await api.listWorkspaceMembers(id)).members,
  );
  // Roster joins/role changes have no dedicated event yet, but agent
  // membership changes fan out as agent.changed — repaint on those and
  // on reconnects.
  const unsub = subscribe((e) => {
    if (e.type === "agent.changed" || e.type === "stream.resync") refetch();
  });
  onCleanup(unsub);
  const [inviteError, setInviteError] = createSignal<string | null>(null);
  const [inviteRole, setInviteRole] = createSignal("member");
  const [pending, setPending] = createSignal(false);

  async function onInvite(e: SubmitEvent) {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    setInviteError(null);
    setPending(true);
    try {
      await api.inviteToWorkspace(props.workspaceId, {
        email: String(data.get("email") ?? ""),
        role: String(data.get("role") ?? "member") as WorkspaceRole,
      });
      form.reset();
      await refetch();
    } catch (err) {
      setInviteError(
        err instanceof ApiClientError && err.status === 404
          ? "Nobody has an account with that email yet. Ask them to sign up first."
          : errorMessage(err, "That person was not added. Try again."),
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <div class="flex flex-col gap-4">
      <ul class={listClass}>
        <For
          each={members()}
          fallback={
            <li class="px-4 py-3 text-base text-muted">
              {members.state === "errored"
                ? "The member list did not load. Reload the page to try again."
                : "Loading members"}
            </li>
          }
        >
          {(m) => (
            <li class="flex items-center gap-3.5 px-4 py-3">
              <Face name={m.user.name} avatar={m.user.avatar_url} size={34} />
              <div class="min-w-0 flex-1">
                <p class="truncate text-md font-medium">{m.user.name}</p>
                <p class="truncate text-base text-muted">{m.user.email}</p>
              </div>
              <span class="shrink-0 text-base text-muted">{roleLabel(m.role)}</span>
            </li>
          )}
        </For>
      </ul>

      <Show when={props.canInvite}>
        <form onSubmit={onInvite} class="flex flex-col gap-2">
          <div class="flex max-w-lg flex-wrap gap-2 sm:flex-nowrap">
            <input
              type="email"
              name="email"
              required
              placeholder="teammate@example.com"
              aria-label="Email of the person to add"
              class={inputClass}
            />
            <input type="hidden" name="role" value={inviteRole()} />
            <Select
              value={inviteRole()}
              onChange={setInviteRole}
              ariaLabel="Role"
              options={[
                { value: "member", label: "Member" },
                { value: "admin", label: "Admin" },
              ]}
            />
            <SubmitButton pending={pending()}>{pending() ? "Adding" : "Add"}</SubmitButton>
          </div>
          <FormError message={inviteError()} />
        </form>
      </Show>
    </div>
  );
}

function NewWorkspaceForm(props: { onCreated: () => void }) {
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);

  async function onSubmit(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    const slug = String(data.get("slug") ?? "").trim();
    setError(null);
    setPending(true);
    try {
      await api.createWorkspace({
        name: String(data.get("name") ?? "").trim(),
        ...(slug ? { slug } : {}),
      });
      props.onCreated();
    } catch (err) {
      setError(errorMessage(err, "Could not create workspace"));
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} class="flex max-w-sm flex-col gap-4">
      <Field label="Workspace name">
        <input type="text" name="name" required class={inputClass} />
      </Field>
      <Field label="Address name (optional, lowercase letters and dashes)">
        <input
          type="text"
          name="slug"
          pattern="[a-z0-9-]+"
          class={inputClass}
        />
      </Field>
      <FormError message={error()} />
      <div>
        <SubmitButton pending={pending()}>
          {pending() ? "Creating" : "Create workspace"}
        </SubmitButton>
      </div>
    </form>
  );
}

// Launch-at-login for the desktop shell — backed by the OS mechanism the
// shell manages (HKCU Run key / freedesktop entry / LaunchAgent).
function DesktopSection() {
  const [state, { refetch }] = createResource(desktopAutostart);
  const [bg, { refetch: refetchBg }] = createResource(desktopBackground);
  const [win, { refetch: refetchWin }] = createResource(desktopWindowMode);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  async function run(fn: () => Promise<void>, refetchFn: () => void) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      refetchFn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That setting did not change. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Show
        when={state.state === "ready" && bg.state === "ready" && win.state === "ready"}
        fallback={<Spinner />}
      >
        <SettingsCard>
          <SwitchRow
            title="Open Relay when I sign in"
            on={state()!.enabled}
            disabled={busy()}
            onChange={(on) => void run(() => desktopSetAutostart(on), refetch)}
          />
          <SwitchRow
            title="Keep running after I close the window"
            note="Alerts still arrive. Open it again from the tray icon."
            on={bg()!.enabled}
            disabled={busy()}
            onChange={(on) => void run(() => desktopSetBackground(on), refetchBg)}
          />
          <Show when={win()}>
            <SwitchRow
              title="Fill the whole screen"
              note="Remembered the next time it opens."
              on={win()!.fullscreen}
              disabled={busy()}
              onChange={(on) => void run(() => desktopSetWindowMode({ fullscreen: on }), refetchWin)}
            />
            <SwitchRow
              title="Stay above other windows"
              on={win()!.always_on_top}
              disabled={busy()}
              onChange={(on) => void run(() => desktopSetWindowMode({ alwaysOnTop: on }), refetchWin)}
            />
          </Show>
        </SettingsCard>
        <Show when={bg()!.enabled}>
          <div>
            <button type="button" onClick={() => desktopQuit()} class={secondaryButtonClass}>
              Quit Relay
            </button>
          </div>
        </Show>
      </Show>
      <FormError message={error()} />
    </>
  );
}

function AppearanceSection() {
  const { themePref } = useTheme();
  const { density } = useDensity();
  const { chatStyle } = useChatStyle();
  const { clockFormat } = useClock();
  return (
    <SettingsCard>
      <SettingRow title="Theme" note="Cyan always means your turn in every theme.">
        <Segmented
          label="Theme"
          value={themePref()}
          onChange={setThemePref}
          options={[
            { value: "system", label: "System" },
            { value: "light", label: "Light" },
            { value: "dark", label: "Dark" },
          ]}
        />
      </SettingRow>
      <SettingRow title="Spacing" note="Compact fits more rows on screen.">
        <Segmented
          label="Spacing"
          value={density()}
          onChange={setDensity}
          options={[
            { value: "comfortable", label: "Comfortable" },
            { value: "compact", label: "Compact" },
          ]}
        />
      </SettingRow>
      <SettingRow title="Messages" note="Two sides puts your own on the right.">
        <Segmented
          label="Messages"
          value={chatStyle()}
          onChange={setChatStyle}
          options={[
            { value: "grouped", label: "One side" },
            { value: "bubbles", label: "Two sides" },
          ]}
        />
      </SettingRow>
      <SettingRow title="Clock">
        <Segmented
          label="Clock"
          value={clockFormat()}
          onChange={setClockFormat}
          options={[
            { value: "system", label: "As on this device" },
            { value: "12", label: "12 hours" },
            { value: "24", label: "24 hours" },
          ]}
        />
      </SettingRow>
    </SettingsCard>
  );
}


// urlB64ToUint8Array converts the VAPID public key (URL-safe base64) into
// the ArrayBuffer PushManager.subscribe wants.
function urlB64ToUint8Array(b64: string): Uint8Array {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

// DigestRow is the server-side batching toggle — with it on, push for this
// user queues and flushes as one bundled notification roughly every half
// hour instead of per event.
function DigestRow() {
  const [on, setOn] = createSignal<boolean | null>(null);
  const [busy, setBusy] = createSignal(false);
  onMount(() => {
    void api
      .getDigestMode()
      .then((r) => setOn(r.digest_enabled))
      .catch(() => setOn(false));
  });
  async function toggleDigest() {
    if (on() === null || busy()) return;
    setBusy(true);
    try {
      const r = await api.setDigestMode(!on());
      setOn(r.digest_enabled);
    } catch {
      // Leave the toggle as it was — a failed flip reads as unchanged.
    } finally {
      setBusy(false);
    }
  }
  return (
    <Show when={on() !== null}>
      <SwitchRow
        title="Bundle them"
        note="One summary about every half hour instead of an alert for each message."
        on={on() === true}
        disabled={busy()}
        onChange={() => void toggleDigest()}
      />
    </Show>
  );
}

const CATEGORIES: [NotifyCategory, string][] = [
  ["mentions", "Someone mentions you"],
  ["replies", "Replies to your messages"],
  ["messages", "Every new message"],
  ["agents", "What agents are doing"],
  ["todos", "Changes to to do lists"],
  ["reviews", "An agent asks for a review"],
];

function NotificationsSection() {
  const supported = () =>
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window;
  const [permission, setPermission] = createSignal(
    supported() ? Notification.permission : "unsupported",
  );
  const [subscribed, setSubscribed] = createSignal(false);
  const [ephemeral, setEphemeral] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  createResource(async () => {
    if (!supported() || net.isLocal()) return;
    try {
      const v = await api.pushVapid();
      setEphemeral(v.ephemeral === true);
      if (!v.enabled) return;
      const reg = await navigator.serviceWorker.getRegistration("/sw.js");
      const sub = await reg?.pushManager.getSubscription();
      setSubscribed(!!sub);
    } catch {
      /* server without push */
    }
  });

  async function toggle() {
    setBusy(true);
    setError(null);
    try {
      const reg = await navigator.serviceWorker.ready;
      if (subscribed()) {
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          await api.pushUnsubscribe(sub.endpoint);
          await sub.unsubscribe();
        }
        setSubscribed(false);
        return;
      }
      const perm = await Notification.requestPermission();
      setPermission(perm);
      if (perm !== "granted") {
        setError("Your browser did not allow notifications.");
        return;
      }
      const vapid = await api.pushVapid();
      if (!vapid.enabled || !vapid.public_key) {
        setError("This server is not set up to send these.");
        return;
      }
      setEphemeral(vapid.ephemeral === true);
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlB64ToUint8Array(
          vapid.public_key,
        ).buffer as ArrayBuffer,
      });
      const json = sub.toJSON();
      await api.pushSubscribe(sub.endpoint, {
        p256dh: json.keys?.p256dh ?? "",
        auth: json.keys?.auth ?? "",
      });
      setSubscribed(true);
    } catch (err) {
      setError(errorMessage(err, "Subscription failed"));
    } finally {
      setBusy(false);
    }
  }

  // Foreground notifications fire while the app runs — the only delivery
  // path the desktop shell has (no service worker push there).
  const [fg, setFg] = createSignal(notifyEnabled());
  const [fgBusy, setFgBusy] = createSignal(false);
  const [fgError, setFgError] = createSignal<string | null>(null);
  const [sound, setSound] = createSignal<SoundId>(notifySound());

  async function toggleFg() {
    setFgBusy(true);
    setFgError(null);
    try {
      if (!fg()) {
        const ok = await requestNotifyPermission();
        if (!ok) {
          setFgError("Your browser did not allow notifications.");
          return;
        }
        setNotifyEnabled(true);
        setFg(true);
        await deliver("Relay", "Notifications are on");
      } else {
        setNotifyEnabled(false);
        setFg(false);
      }
    } finally {
      setFgBusy(false);
    }
  }

  return (
    <>
      <SettingsCard>
        <SwitchRow
          title="While Relay is open"
          on={fg()}
          disabled={fgBusy()}
          onChange={() => void toggleFg()}
        />
        {/* Web push needs a service worker, which the desktop shell has not:
            there, keeping it in the background does the same job. */}
        <Show when={supported() && !isDesktop()}>
          <SwitchRow
            title="When Relay is closed"
            note={
              permission() === "denied"
                ? "Your browser blocks these. Allow notifications for this site first."
                : ephemeral() && subscribed()
                  ? "This server forgets them when it restarts. Turn this off and on again after that."
                  : "Sent to this browser on this device."
            }
            on={subscribed()}
            disabled={busy() || permission() === "unsupported"}
            onChange={() => void toggle()}
          />
        </Show>
        <DigestRow />
      </SettingsCard>
      <FormError message={fgError() ?? error()} />
      <Show when={fg()}>
        <div>
          <h3 class="mb-2 text-md font-semibold">What to alert you about</h3>
          <SettingsCard>
            <For each={CATEGORIES}>
              {([cat, label]) => {
                const [on, setOn] = createSignal(notifyCategory(cat));
                return (
                  <SwitchRow
                    title={label}
                    on={on()}
                    onChange={(v) => {
                      setNotifyCategory(cat, v);
                      setOn(v);
                    }}
                  />
                );
              }}
            </For>
          </SettingsCard>
        </div>
        <div>
          <h3 class="mb-2 text-md font-semibold">Sound</h3>
          <Segmented
            label="Sound"
            value={sound()}
            onChange={(id) => {
              setNotifySound(id);
              setSound(id);
              playSound(id);
            }}
            options={SOUNDS.map((s) => ({ value: s.id, label: s.label }))}
          />
        </div>
      </Show>
    </>
  );
}

// Chat name color: #rrggbb stored on the user; empty clears back to the
// deterministic palette color.
function NameColorRow() {
  const session = useSession();
  const [value, setValue] = createSignal(session.user()?.name_color ?? "");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  async function save(v: string) {
    setBusy(true);
    setError(null);
    try {
      await api.updateMe({ name_color: v });
      await session.refresh();
      setValue(v);
    } catch (err) {
      setError(errorMessage(err, "Could not save color"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingRow title="Name colour" note={error() ?? "How your name looks in chat."}>
      <Show when={value()}>
        <button type="button" disabled={busy()} onClick={() => void save("")} class="link text-base">
          Use the default
        </button>
      </Show>
      <ColorField
        value={value() || "#3b82f6"}
        disabled={busy()}
        label="Name colour"
        onPick={(hex) => void save(hex)}
      />
    </SettingRow>
  );
}

// GitHub login: binds the Relay user to their GitHub account so the
// workspace Issues/Pulls pages can offer "mine" / "assigned to me" filters.
// Free-text bind, not OAuth — the GitHub App is server-scoped, not per-user.
function GitHubLoginRow() {
  const session = useSession();
  const [value, setValue] = createSignal(session.user()?.github_login ?? "");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api.updateMe({ github_login: value().trim() });
      await session.refresh();
    } catch (err) {
      setError(errorMessage(err, "Could not save GitHub username"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingRow title="GitHub username" note={error() ?? "Lets the issue and pull request pages show what is yours."}>
      <input
        value={value()}
        onInput={(e) => setValue(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void save();
        }}
        disabled={busy()}
        aria-label="GitHub username"
        class={`${inputClass} !w-44`}
      />
      <button
        type="button"
        disabled={busy() || value().trim() === (session.user()?.github_login ?? "")}
        onClick={() => void save()}
        class={secondaryButtonClass}
      >
        Save
      </button>
    </SettingRow>
  );
}

// Connection card: which backend this app talks to. Local mode stores
// everything on this device; one connect form handles both auth styles —
// email+password in-app or approval in the system browser — and the
// "copy data" checkbox decides whether the local store syncs up first.
function ConnectionSection() {
  const session = useSession();
  const [syncPending, setSyncPending] = createSignal(false);
  const [connectPending, setConnectPending] = createSignal(false);
  const [browserPending, setBrowserPending] = createSignal(false);
  const [switching, setSwitching] = createSignal(false);
  const [step, setStep] = createSignal("");
  const [result, setResult] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  let cancelAuth: (() => void) | null = null;
  onCleanup(() => cancelAuth?.());

  // Local mode and server switching only make sense off the server's own
  // hosted UI — the desktop app or a cross-origin client. Same rule as
  // the login page.
  const altPaths = () => isDesktop() || isMobileShell() || !!net.serverUrl();

  // Prefill the connect form with the last server this device used — held
  // in localStorage for cross-origin sessions, or the desktop shell's
  // config after a server-outage fallback into local mode.
  const [remembered, setRemembered] = createSignal(net.serverUrl());
  onMount(() => {
    if (!net.serverUrl()) void desktopServerUrl().then(setRemembered);
  });

  const mode = () =>
    net.isLocal()
      ? "This device only"
      : net.serverUrl() || window.location.origin;

  const syncSummary = (r: SyncResult) =>
    `Copied: projects ${r.projects}, messages ${r.messages}, issues ${r.issues}, to dos ${r.todos}, briefs ${r.briefs}.` +
    (r.skipped_files
      ? ` Files left out: ${r.skipped_files}. That server does not keep attachments.`
      : "");

  // Any button inside the merged connect form reaches the shared fields.
  function formData(el: HTMLElement): FormData | null {
    const form = el.closest("form");
    return form ? new FormData(form) : null;
  }

  // "Copy data without connecting": sync and stay local.
  async function onSyncOnly(e: MouseEvent) {
    const form = (e.currentTarget as HTMLElement).closest("form");
    if (!form?.reportValidity()) return;
    const data = new FormData(form);
    setError(null);
    setResult(null);
    setSyncPending(true);
    try {
      const r = await syncToServer(
        String(data.get("server_url") ?? ""),
        String(data.get("email") ?? ""),
        String(data.get("password") ?? ""),
        setStep,
      );
      setResult(`${syncSummary(r)} The copy on this device is unchanged.`);
    } catch (err) {
      setError(errorMessage(err, "Sync failed"));
    } finally {
      setSyncPending(false);
      setStep("");
    }
  }

  // "Connect & sign in": optional sync first (data lands before we leave
  // local mode), then the normal login switches the session over.
  async function onConnect(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    const url = String(data.get("server_url") ?? "");
    const email = String(data.get("email") ?? "");
    const password = String(data.get("password") ?? "");
    setError(null);
    setResult(null);
    setConnectPending(true);
    try {
      if (data.get("copy") === "on") {
        setResult(`${syncSummary(await syncToServer(url, email, password, setStep))}`);
      }
      await session.login({ email, password }, url);
    } catch (err) {
      setError(errorMessage(err, "Could not connect"));
    } finally {
      setConnectPending(false);
      setStep("");
    }
  }

  // Browser sign-in: no password fields needed — approval happens on the
  // server's /connect page in the system browser. Sync runs on the minted
  // token before the session switches.
  async function onBrowserAuth(e: MouseEvent) {
    const el = e.currentTarget as HTMLElement;
    const urlInput = el.closest("form")?.elements.namedItem("server_url");
    if (urlInput instanceof HTMLInputElement && !urlInput.reportValidity()) {
      return;
    }
    const data = formData(el);
    const url = String(data?.get("server_url") ?? "");
    setError(null);
    setResult(null);
    setBrowserPending(true);
    const { promise, cancel } = browserAuth(url);
    cancelAuth = cancel;
    try {
      const token = await promise;
      if (token === null) return; // user cancelled
      if (data?.get("copy") === "on") {
        setResult(`${syncSummary(await syncWithToken(url, token, setStep))}`);
      }
      await session.adoptToken(url, token);
    } catch (err) {
      setError(errorMessage(err, "Browser sign-in failed"));
    } finally {
      setBrowserPending(false);
      cancelAuth = null;
      setStep("");
    }
  }

  function stopBrowserAuth() {
    cancelAuth?.();
    setBrowserPending(false);
  }

  // Add a second server WITHOUT leaving the current one: sign in there,
  // stash the bearer, and its projects join the rail's foreign group.
  const [adding, setAdding] = createSignal(false);
  const [addPending, setAddPending] = createSignal(false);
  async function onAddServer(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    const url = String(data.get("server_url") ?? "").replace(/\/+$/, "");
    setError(null);
    setAddPending(true);
    try {
      const res = await createClient(url).login({
        email: String(data.get("email") ?? ""),
        password: String(data.get("password") ?? ""),
      });
      if (!res.token) throw new Error("server did not return a token");
      rememberConnection(url, res.token);
      setAdding(false);
    } catch (err) {
      setError(errorMessage(err, "Could not reach or sign in"));
    } finally {
      setAddPending(false);
    }
  }

  const others = () => connections().filter((c) => c.url !== net.serverUrl());

  return (
    <>
      <SettingsCard>
        <SettingRow
          title={
            <span class="flex items-center gap-2.5">
              <span class={`h-2 w-2 shrink-0 rounded-full ${net.isLocal() ? "bg-warn" : "bg-good"}`} aria-hidden="true" />
              <span class="min-w-0 truncate">{mode()}</span>
            </span>
          }
          note={
            net.isLocal()
              ? "Everything is stored here. Nothing is shared."
              : "Connected. The same on every device you sign in on."
          }
        >
          <Show when={!net.isLocal() && altPaths()}>
            <button type="button" class={secondaryButtonClass} onClick={() => void session.enterLocal()}>
              Work on this device only
            </button>
            <button type="button" class={secondaryButtonClass} onClick={() => setSwitching((v) => !v)}>
              {switching() ? "Cancel" : "Move to another server"}
            </button>
          </Show>
        </SettingRow>
        <For each={net.isLocal() ? [] : others()}>
          {(c) => (
            <SettingRow
              title={
                <span class="flex items-center gap-2.5">
                  <span
                    class="h-2 w-2 shrink-0 rounded-full"
                    aria-hidden="true"
                    style={{ "background-color": `hsl(${connectionHue(c.url)} 65% 45%)` }}
                  />
                  <span class="min-w-0 truncate">{c.label}</span>
                </span>
              }
              note={c.url}
            >
              <button type="button" onClick={() => activateConnection(c, "/app")} class={secondaryButtonClass}>
                Switch
              </button>
              <button
                type="button"
                aria-label={`Forget ${c.label}`}
                title="Forget this server"
                onClick={() => forgetConnection(c.id)}
                class={iconButtonClass}
              >
                <TrashIcon class="h-4 w-4" />
              </button>
            </SettingRow>
          )}
        </For>
      </SettingsCard>

      <Show when={!net.isLocal() && switching()}>
        <form onSubmit={onConnect} class="flex max-w-sm flex-col gap-4">
          <ServerFields
            title="Move to another server"
            note="You sign in there and leave this one."
            free
          />
          <div>
            <SubmitButton pending={connectPending()}>{connectPending() ? "Signing in" : "Sign in"}</SubmitButton>
          </div>
        </form>
      </Show>

      <Show when={net.isLocal()}>
        <form onSubmit={onConnect} class="flex max-w-sm flex-col gap-4">
          <ServerFields
            title="Connect to a server"
            note="Your work then syncs between devices. What is on this device stays here either way."
            url={remembered()}
            free
          />
          <label class="flex items-center gap-2.5 text-base">
            <input type="checkbox" name="copy" checked class="h-4 w-4 accent-fg" />
            Take the work on this device along
          </label>
          <Show when={step()}>
            <p class="text-base text-muted" role="status">{step()}</p>
          </Show>
          <div class="flex flex-wrap items-center gap-2">
            <SubmitButton pending={connectPending()}>{connectPending() ? "Signing in" : "Sign in"}</SubmitButton>
            <button
              type="button"
              onClick={onSyncOnly}
              disabled={syncPending() || connectPending() || browserPending()}
              class={secondaryButtonClass}
            >
              {syncPending() ? "Copying" : "Only copy my work there"}
            </button>
          </div>
          <Show when={isDesktop()}>
            <Show
              when={!browserPending()}
              fallback={
                <div class="flex h-12 items-center gap-3 rounded-lg bg-sunken px-4">
                  <Spinner class="h-3.5 w-3.5" />
                  <p class="flex-1 text-base">Approve this in your browser</p>
                  <button type="button" class="link text-base font-semibold" onClick={stopBrowserAuth}>
                    Cancel
                  </button>
                </div>
              }
            >
              <button
                type="button"
                onClick={onBrowserAuth}
                disabled={syncPending() || connectPending()}
                class={secondaryButtonClass}
              >
                Sign in with your browser instead
              </button>
            </Show>
          </Show>
        </form>
      </Show>

      <Show when={!net.isLocal()}>
        <Show
          when={adding()}
          fallback={
            <p class="text-base text-muted">
              Work on more than one server?{" "}
              <button type="button" onClick={() => setAdding(true)} class="link font-semibold">
                Add another
              </button>{" "}
              and its projects join your sidebar.
            </p>
          }
        >
          <form onSubmit={onAddServer} class="flex max-w-sm flex-col gap-4">
            <ServerFields title="Add another server" note="You stay signed in here as well." />
            <div class="flex gap-2">
              <SubmitButton pending={addPending()}>{addPending() ? "Signing in" : "Add server"}</SubmitButton>
              <button type="button" class={secondaryButtonClass} onClick={() => setAdding(false)}>
                Cancel
              </button>
            </div>
          </form>
        </Show>
      </Show>

      <FormError message={error()} />
      <Show when={result()}>
        <p class="text-base text-good" role="status">{result()}</p>
      </Show>
    </>
  );
}

// Where to sign in and as whom: the same three fields in every place that
// reaches for a server.
function ServerFields(props: { title: string; note: string; url?: string; free?: boolean }) {
  let urlInput: HTMLInputElement | undefined;
  return (
    <>
      <div>
        <h3 class="text-md font-semibold">{props.title}</h3>
        <p class="text-base text-muted">{props.note}</p>
      </div>
      <div>
        <Field label="Server address">
          <input
            ref={(el) => (urlInput = el)}
            type="url"
            name="server_url"
            required
            placeholder="https://relay.example.com"
            value={props.url ?? ""}
            class={inputClass}
          />
        </Field>
        <Show when={props.free}>
          <p class="mt-1.5 text-base text-muted">
            None yet?{" "}
            <button
              type="button"
              class="link font-semibold"
              onClick={() => {
                if (!urlInput) return;
                urlInput.value = FREE_SERVER_URL;
                urlInput.focus();
              }}
            >
              Use the free shared one
            </button>
            . It does not keep file attachments.
          </p>
        </Show>
      </div>
      <Field label="Email">
        <input type="email" name="email" required autocomplete="email" class={inputClass} />
      </Field>
      <Field label="Password">
        <input type="password" name="password" required autocomplete="current-password" class={inputClass} />
      </Field>
    </>
  );
}

const roleLabel = (role: string) => role.charAt(0).toUpperCase() + role.slice(1);

export default function Settings() {
  const session = useSession();
  const current = activeWorkspace(session.workspaces);
  const canInvite = () => {
    const role = current()?.role;
    return role === "owner" || role === "admin";
  };
  const [showNew, setShowNew] = createSignal(false);

  return (
    <div class={pageClass}>
      <PageHead title="Settings" />

      <SettingsSection title="You">
        <SettingsCard>
          <PictureRow
            title={session.user()?.name ?? ""}
            note={session.user()?.email}
            tile={<Face name={session.user()?.name ?? "?"} avatar={session.user()?.avatar_url} size={44} />}
            url={session.user()?.avatar_url}
            file="avatar"
            canEdit
            onFile={async (f) => {
              await api.uploadAvatar(f);
              await session.refresh();
            }}
            onUrl={
              net.isLocal()
                ? undefined
                : async (u) => {
                    await api.uploadImageURL("/api/me/avatar", u);
                    await session.refresh();
                  }
            }
          />
          <Show when={!net.isLocal()}>
            <NameColorRow />
            <GitHubLoginRow />
          </Show>
        </SettingsCard>
        <Show when={!net.isLocal()}>
          <ChangePasswordForm />
        </Show>
      </SettingsSection>

      <SettingsSection title="Appearance" note="On this device.">
        <AppearanceSection />
      </SettingsSection>

      <Show when={!net.isLocal()}>
        <SettingsSection title="Notifications" note="What waits on you is always on Your turn, with or without these.">
          <NotificationsSection />
        </SettingsSection>
      </Show>

      <SettingsSection title="Server" note="Where your work is stored.">
        <ConnectionSection />
      </SettingsSection>

      <Show when={isDesktop()}>
        <SettingsSection title="Desktop app">
          <DesktopSection />
        </SettingsSection>
      </Show>

      <SettingsSection title="Workspace" note="The people and projects you share.">
        <Show
          when={current()}
          fallback={
            <>
              <p class="text-md text-muted">You are not in a workspace yet. Start one, or ask to be added to theirs.</p>
              <NewWorkspaceForm onCreated={() => session.refresh()} />
            </>
          }
        >
          {(ws) => (
            <>
              <SettingsCard>
                <PictureRow
                  title={ws().name}
                  note={`You are ${/^[aeiou]/.test(ws().role) ? "an" : "a"} ${ws().role} here`}
                  tile={<ProjectTile project={{ name: ws().name, icon_url: ws().avatar_url }} size={44} />}
                  url={ws().avatar_url}
                  file="workspace-icon"
                  canEdit={canInvite()}
                  onFile={async (f) => {
                    await api.uploadWorkspaceIcon(ws().id, f);
                    await session.refresh();
                  }}
                  onUrl={
                    net.isLocal()
                      ? undefined
                      : async (u) => {
                          await api.uploadImageURL(`/api/workspaces/${ws().id}/icon`, u);
                          await session.refresh();
                        }
                  }
                />
              </SettingsCard>
              <div>
                <h3 class="mb-2 text-md font-semibold">Members</h3>
                <MemberList workspaceId={ws().id} canInvite={canInvite()} />
              </div>
              <Show
                when={showNew()}
                fallback={
                  <div>
                    <button type="button" class={secondaryButtonClass} onClick={() => setShowNew(true)}>
                      New workspace
                    </button>
                  </div>
                }
              >
                <NewWorkspaceForm
                  onCreated={() => {
                    setShowNew(false);
                    void session.refresh();
                  }}
                />
              </Show>
            </>
          )}
        </Show>
      </SettingsSection>

      <Show when={!net.isLocal() && current()}>
        {(ws) => (
          <>
            <SettingsSection
              title="Git providers"
              note="Connect GitHub, GitLab or Bitbucket to mirror issues, pull requests and code."
            >
              <GitHubAppSection workspaceId={ws().id} canManage={canInvite()} />
            </SettingsSection>
            <SettingsSection
              title="Email"
              note="The mail server for password resets and for channels that copy messages to an inbox."
            >
              <SmtpSection canManage={current()?.role === "owner"} />
            </SettingsSection>
          </>
        )}
      </Show>
    </div>
  );
}
