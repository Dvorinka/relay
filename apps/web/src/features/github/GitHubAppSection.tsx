import { createEffect, createResource, createSignal, For, Show } from "solid-js";
import type { GitProviderSetting } from "@relay/api-client";
import { SettingRow, SettingsCard } from "../../components/settings";
import {
  Field,
  FormError,
  inputClass,
  primaryButtonClass,
  secondaryButtonClass,
  SubmitButton,
} from "../../components/ui";
import { api } from "../../lib/api";
import { net } from "../../lib/net";
import { confirmDestructive } from "../../components/Confirm";
import { desktopOpen } from "../../lib/desktop";
import { markGitHub, providerLabel, ProviderMark } from "./GitHub";

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export default function GitHubAppSection(props: {
  workspaceId: string;
  canManage: boolean;
}) {
  const [app, { refetch: refetchApp }] = createResource(() =>
    api.getGitHubApp(),
  );
  const [installations, { refetch: refetchInst }] = createResource(
    () => (app()?.registered ? props.workspaceId : null),
    (ws) => api.listGitHubInstallations(ws),
  );
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);

  // GitHub's app-manifest flow: POST the manifest JSON to
  // github.com/settings/apps/new in a new navigation. In the desktop app we
  // hand the server's hosted bridge page to the OS browser — the GitHub
  // login session lives there, not in the webview. In a normal browser we
  // build a real form and submit it — fetch can't cross-post a form.
  async function register() {
    setError(null);
    setPending(true);
    try {
      const { manifest, post_url, page_url } = await api.githubManifest(
        props.workspaceId,
      );
      if (page_url && (await desktopOpen(page_url))) {
        setPending(false);
        return;
      }
      const form = document.createElement("form");
      form.method = "POST";
      form.action = post_url;
      const input = document.createElement("input");
      input.type = "hidden";
      input.name = "manifest";
      input.value = JSON.stringify(manifest);
      form.appendChild(input);
      document.body.appendChild(form);
      form.submit();
    } catch (err) {
      setError(errorMessage(err, "GitHub did not open. Try again."));
      setPending(false);
    }
  }

  async function remove() {
    setPending(true);
    setError(null);
    try {
      if (
        !(await confirmDestructive({
          title: "Disconnect GitHub",
          body: "Linked repositories stop syncing. Issues and pull requests already here stay as they are.",
          confirmLabel: "Disconnect",
        }))
      )
        return;
      await api.deleteGitHubApp();
      refetchApp();
      refetchInst();
    } catch (err) {
      setError(errorMessage(err, "GitHub is still connected. Try again."));
    } finally {
      setPending(false);
    }
  }

  const claim = async (id: number) => {
    setError(null);
    try {
      await api.claimGitHubInstallation(props.workspaceId, id);
      void refetchInst();
    } catch (err) {
      setError(errorMessage(err, "That installation was not claimed. Try again."));
    }
  };

  return (
    <>
      {/* .latest instead of (): an errored fetch degrades to the empty
          state instead of throwing through the page (no ErrorBoundary). */}
      <Show when={app.latest}>
        {(a) => (
          <Show
            when={a().registered}
            fallback={
              <Show
                when={props.canManage}
                fallback={<p class="text-md text-muted">Not connected yet. An owner or admin can do it.</p>}
              >
                <div>
                  <SubmitButton pending={pending()} onClick={register} type="button">
                    {markGitHub("", "h-4 w-4")}
                    {pending() ? "Opening GitHub" : "Connect GitHub"}
                  </SubmitButton>
                  <p class="mt-2.5 max-w-[60ch] text-base text-muted">
                    GitHub asks you to confirm a name and permissions, then brings you back. After that you choose the
                    repositories.
                  </p>
                </div>
              </Show>
            }
          >
            <SettingsCard>
              <SettingRow
                title={
                  <span class="flex items-center gap-2.5">
                    {markGitHub("", "h-5 w-5")}
                    {a().name ?? a().slug}
                  </span>
                }
                note="Connected as a GitHub App"
              >
                <Show when={props.canManage}>
                  <button type="button" class={secondaryButtonClass} onClick={remove} disabled={pending()}>
                    Disconnect
                  </button>
                </Show>
                <Show when={a().install_url}>
                  {(url) => (
                    <a
                      href={url()}
                      class={primaryButtonClass}
                      onClick={async (e) => {
                        e.preventDefault();
                        if (!(await desktopOpen(url()))) window.location.href = url();
                      }}
                    >
                      Choose repositories
                    </a>
                  )}
                </Show>
              </SettingRow>
              <For
                each={installations.latest?.installations}
                fallback={
                  <p class="px-4 py-3.5 text-base text-muted">
                    {installations.error
                      ? "The list of accounts did not load. Reload the page to try again."
                      : "No accounts yet. Choose repositories to add one."}
                  </p>
                }
              >
                {(i) => <p class="px-4 py-3 text-md">{i.account_login}</p>}
              </For>
            </SettingsCard>

            {/* Installs that arrived without a workspace hint (multi-tenant
                instances): an admin claims them explicitly. */}
            <Show when={props.canManage && (installations.latest?.unclaimed?.length ?? 0) > 0}>
              <div>
                <h3 class="text-md font-semibold">Not in any workspace</h3>
                <p class="mb-2 text-base text-muted">Claim only the accounts that belong to this one.</p>
                <SettingsCard>
                  <For each={installations.latest?.unclaimed}>
                    {(u) => (
                      <SettingRow title={u.account_login}>
                        <button type="button" class={secondaryButtonClass} onClick={() => void claim(u.installation_id)}>
                          Claim
                        </button>
                      </SettingRow>
                    )}
                  </For>
                </SettingsCard>
              </div>
            </Show>
          </Show>
        )}
      </Show>
      <FormError message={error()} />
      <Show when={!net.isLocal()}>
        <GitProvidersList canManage={props.canManage} />
      </Show>
    </>
  );
}

function GitProvidersList(props: { canManage: boolean }) {
  const [data, { refetch }] = createResource(() => api.listGitProviders());
  return (
    <For each={data.latest?.providers ?? []}>
      {(p) => <ProviderCard setting={p} canManage={props.canManage} onChange={() => void refetch()} />}
    </For>
  );
}

function ProviderCard(props: {
  setting: GitProviderSetting;
  canManage: boolean;
  onChange: () => void;
}) {
  const label = () => providerLabel(props.setting.provider);
  const defaultUrl = () =>
    props.setting.provider === "gitlab"
      ? "https://gitlab.com/api/v4"
      : "https://api.bitbucket.org/2.0";
  const [editing, setEditing] = createSignal(false);
  const [baseUrl, setBaseUrl] = createSignal(props.setting.base_url || defaultUrl());
  const [token, setToken] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [testMsg, setTestMsg] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);

  createEffect(() => {
    if (!editing()) setBaseUrl(props.setting.base_url || defaultUrl());
  });

  const statusNote = () => {
    if (!props.setting.configured) return "Not connected";
    return props.setting.source === "env"
      ? "Connected via server environment"
      : `Connected at ${props.setting.base_url}`;
  };

  async function save(e: SubmitEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setTestMsg(null);
    try {
      await api.saveGitProvider(props.setting.provider, {
        base_url: baseUrl().trim(),
        ...(token().trim() ? { token: token().trim() } : {}),
        enabled: true,
      });
      setToken("");
      setEditing(false);
      props.onChange();
    } catch (err) {
      setError(errorMessage(err, `Could not save ${label()} settings.`));
    } finally {
      setBusy(false);
    }
  }

  async function test() {
    setBusy(true);
    setError(null);
    setTestMsg(null);
    try {
      const res = await api.testGitProvider(props.setting.provider, {
        base_url: baseUrl().trim(),
        ...(token().trim() ? { token: token().trim() } : {}),
      });
      setTestMsg(`Connected - ${res.repos} ${res.repos === 1 ? "repository" : "repositories"} reachable.`);
    } catch (err) {
      setError(errorMessage(err, `${label()} connection test failed.`));
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    if (
      !(await confirmDestructive({
        title: `Disconnect ${label()}`,
        body: "Linked repositories stop syncing. Issues and pull requests already here stay as they are.",
        confirmLabel: "Disconnect",
      }))
    )
      return;
    setBusy(true);
    setError(null);
    setTestMsg(null);
    try {
      await api.deleteGitProvider(props.setting.provider);
      setEditing(false);
      props.onChange();
    } catch (err) {
      setError(errorMessage(err, `${label()} is still connected. Try again.`));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="mt-3">
      <SettingsCard>
        <SettingRow
          title={
            <span class="flex items-center gap-2.5">
              <ProviderMark provider={props.setting.provider} class="h-5 w-5" />
              {label()}
            </span>
          }
          note={statusNote()}
        >
          <Show when={props.canManage}>
            <Show when={props.setting.source === "db"}>
              <button
                type="button"
                class={secondaryButtonClass}
                onClick={() => void disconnect()}
                disabled={busy()}
              >
                Disconnect
              </button>
            </Show>
            <button
              type="button"
              class={secondaryButtonClass}
              onClick={() => {
                setError(null);
                setTestMsg(null);
                setEditing((v) => !v);
              }}
            >
              {editing() ? "Close" : props.setting.configured ? "Edit" : "Configure"}
            </button>
          </Show>
        </SettingRow>
        <Show when={editing() && props.canManage}>
          <form onSubmit={(e) => void save(e)} class="flex flex-col gap-3 border-t border-border p-4">
            <Field label="API base URL">
              <input
                type="url"
                value={baseUrl()}
                onInput={(e) => setBaseUrl(e.currentTarget.value)}
                placeholder={defaultUrl()}
                class={inputClass}
              />
            </Field>
            <Field
              label={props.setting.provider === "gitlab" ? "Personal access token" : "App password or access token"}
            >
              <input
                type="password"
                value={token()}
                onInput={(e) => setToken(e.currentTarget.value)}
                placeholder={props.setting.has_token ? "Saved - leave blank to keep" : "Paste token"}
                autocomplete="new-password"
                class={inputClass}
              />
            </Field>
            <Show when={testMsg()}>
              {(m) => (
                <p role="status" class="text-base text-good">
                  {m()}
                </p>
              )}
            </Show>
            <FormError message={error()} />
            <div class="flex flex-wrap items-center gap-2">
              <SubmitButton pending={busy()} disabled={!props.setting.has_token && !token().trim()}>
                {busy() ? "Saving" : "Save"}
              </SubmitButton>
              <button
                type="button"
                class={secondaryButtonClass}
                disabled={busy() || (!props.setting.has_token && !token().trim())}
                onClick={() => void test()}
              >
                Test connection
              </button>
            </div>
          </form>
        </Show>
      </SettingsCard>
    </div>
  );
}
