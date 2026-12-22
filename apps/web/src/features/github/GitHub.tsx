import type {
  DevelopmentPanel as DevPanel,
  DevRepoPanel,
  LinkedRepo,
  WorkflowRun,
} from "@relay/api-client";
import { A, useNavigate } from "@solidjs/router";
import { Avatar } from "@ark-ui/solid";
import type { JSX } from "solid-js";
import {
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import {
  Empty,
  FormError,
  ColorField,
  inputClass,
  listClass,
  primaryButtonClass,
  SearchField,
  secondaryButtonClass,
  Spinner,
} from "../../components/ui";
import {
  ExternalLinkIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  LockIcon,
  ThreadIcon,
} from "../../components/icons";
import { api } from "../../lib/api";
import { subscribe } from "../../lib/events";
import { confirmDestructive } from "../../components/Confirm";
import { Markdown } from "../../lib/markdown";
import { timeAgo } from "../../lib/time";
import { initials } from "../../lib/text";
import { openCommit } from "./CommitModal";
import { openCreateIssue, openCreatePull } from "./CreateModals";
import { openGhIssue } from "./GitHubIssueModal";

export function markGitHub(path: string, cls = "h-4 w-4") {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" class={cls} aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

export function providerLabel(provider?: string): string {
  if (provider === "gitlab") return "GitLab";
  if (provider === "bitbucket") return "Bitbucket";
  return "GitHub";
}

export function ProviderMark(props: { provider?: string; class?: string }) {
  const cls = () => props.class ?? "h-4 w-4";
  return (
    <Switch fallback={markGitHub("", cls())}>
      <Match when={props.provider === "gitlab"}>
        <svg viewBox="0 0 16 16" fill="currentColor" class={cls()} aria-hidden="true">
          <path d="m15.65 9.2-.88-2.72-1.74-5.36a.46.46 0 0 0-.87 0L10.42 6.48H5.58L3.84 1.12a.46.46 0 0 0-.87 0L1.23 6.48.35 9.2a.94.94 0 0 0 .34 1.05L8 15.55l7.31-5.3a.94.94 0 0 0 .34-1.05Z" />
        </svg>
      </Match>
      <Match when={props.provider === "bitbucket"}>
        <svg viewBox="0 0 16 16" fill="currentColor" class={cls()} aria-hidden="true">
          <path d="M1.1 1.5a.5.5 0 0 0-.5.58l2.03 12.1a.67.67 0 0 0 .66.57h9.52a.5.5 0 0 0 .5-.42l2.09-12.25a.5.5 0 0 0-.5-.58H1.1Zm8.64 8.78H6.27L5.34 5.56h5.3l-.9 4.72Z" />
        </svg>
      </Match>
    </Switch>
  );
}

// GhAvatar shows a GitHub user's avatar with initials fallback. avatar_url
// hotlinks straight to avatars.githubusercontent.com — img-src https: already
// covers it, no proxy needed.
export function GhAvatar(props: {
  author: string;
  url?: string;
  class?: string;
}) {
  return (
    <Avatar.Root
      class={`flex shrink-0 items-center justify-center overflow-hidden rounded-full border border-border bg-surface ${props.class ?? "h-5 w-5"}`}
    >
      <Avatar.Fallback class="text-xs font-semibold text-muted">
        {initials(props.author)}
      </Avatar.Fallback>
      <Avatar.Image
        src={props.url}
        alt=""
        class="h-full w-full rounded-full object-cover"
      />
    </Avatar.Root>
  );
}

// GhLabelChip carries GitHub's label colour as a dot: GitHub's own hexes are
// unreadable as text on half of our surfaces.
export function GhLabelChip(props: {
  label: { name: string; color?: string };
}) {
  return (
    <span class="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-surface px-2 py-0.5 text-sm font-medium">
      <span
        class="h-2 w-2 shrink-0 rounded-full bg-faint"
        style={props.label.color ? { "background-color": `#${props.label.color}` } : undefined}
      />
      <span class="truncate">{props.label.name}</span>
    </span>
  );
}

/** Added and removed lines. */
export function DiffStat(props: { add: number; del: number; class?: string }) {
  return (
    <span class={`shrink-0 tabular-nums ${props.class ?? "text-sm"}`}>
      <span class="text-good">+{props.add}</span> <span class="text-bad">-{props.del}</span>
    </span>
  );
}

/** One file of a change: the folder steps back, the name stands out. */
export function ChangedFile(props: { filename: string; status: string; additions: number; deletions: number }) {
  const cut = () => props.filename.lastIndexOf("/") + 1;
  return (
    <li class="flex items-center gap-3 px-4 py-2">
      <span class="flex min-w-0 flex-1 font-mono text-base" title={props.filename}>
        <span class="truncate text-muted">{props.filename.slice(0, cut())}</span>
        <span class="max-w-full shrink-0 truncate">{props.filename.slice(cut())}</span>
      </span>
      <Show when={props.status !== "modified"}>
        <span class="shrink-0 text-base capitalize text-muted">{props.status}</span>
      </Show>
      <DiffStat add={props.additions} del={props.deletions} />
    </li>
  );
}

export const shaClass = "shrink-0 font-mono text-sm text-muted";

const CHECK_WORDS: Record<string, { dot: string; word: string }> = {
  success: { dot: "bg-good", word: "Passed" },
  failure: { dot: "bg-bad", word: "Failed" },
  timed_out: { dot: "bg-bad", word: "Timed out" },
  action_required: { dot: "bg-warn", word: "Needs an action on GitHub" },
  cancelled: { dot: "bg-border-hi", word: "Cancelled" },
  skipped: { dot: "bg-border-hi", word: "Skipped" },
  neutral: { dot: "bg-border-hi", word: "Finished" },
};

/** A check or CI run in words, with the dot that goes with them. */
export function checkState(status: string, conclusion: string) {
  if (status !== "completed") {
    return { dot: "bg-warn", word: status === "in_progress" ? "Running" : "Waiting to run" };
  }
  return CHECK_WORDS[conclusion] ?? { dot: "bg-border-hi", word: conclusion || "Finished" };
}

const PULL_STATE: Record<string, string> = {
  open: "bg-good/15 text-good",
  merged: "bg-merged/15 text-merged",
  closed: "bg-surface-2 text-muted",
  draft: "bg-surface-2 text-muted",
};

export function GhState(props: { state: string }) {
  return (
    <span
      class={`shrink-0 rounded-full px-2 py-0.5 text-sm font-medium capitalize ${PULL_STATE[props.state] ?? PULL_STATE.closed}`}
    >
      {props.state}
    </span>
  );
}

/** Rows about one thing, under its name. */
export function GhSection(props: {
  title: string;
  count?: number;
  action?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <section class="mt-8 first:mt-0">
      <div class="mb-2 flex min-h-8 items-center gap-2">
        <h3 class="text-lg font-semibold">{props.title}</h3>
        <Show when={props.count !== undefined}>
          <span class="text-base tabular-nums text-faint">{props.count}</span>
        </Show>
        <Show when={props.action}>
          <span class="ml-auto">{props.action}</span>
        </Show>
      </div>
      <ul class={listClass}>{props.children}</ul>
    </section>
  );
}

const rowClass = "flex items-center gap-3 px-4 py-2.5";
const smallButton = `${secondaryButtonClass} !h-8 !px-3`;

/** Leaves Relay: the only place an outward arrow is used. */
export function OnGitHub(props: { href: string; label: string }) {
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noreferrer"
      aria-label={props.label}
      title={props.label}
      class="grid h-7 w-7 shrink-0 place-items-center rounded-md text-faint transition-colors hover:bg-hover hover:text-fg"
    >
      <ExternalLinkIcon class="h-3.5 w-3.5" />
    </a>
  );
}

// isGhBot spots GitHub App/bot authors — the API's `type` field says "Bot"
// reliably; the [bot] suffix stays as the fallback for older payloads.
export function isGhBot(login: string, type?: string): boolean {
  return type === "Bot" || login.endsWith("[bot]");
}

// GhAuthor renders a GitHub login with avatar — the highlighted filer on
// every issue/PR row. Bots get a small badge instead of pretending human.
export function GhAuthor(props: {
  author: string;
  url?: string;
  type?: string;
  avatarClass?: string;
}) {
  return (
    <span class="flex items-center gap-1.5 text-fg">
      <GhAvatar
        author={props.author}
        url={props.url}
        class={props.avatarClass ?? "h-4.5 w-4.5"}
      />
      <span class="font-medium">{props.author}</span>
      <Show when={isGhBot(props.author, props.type)}>
        <span class="text-muted">(bot)</span>
      </Show>
    </span>
  );
}

// GhIssueMeta renders labels + assignees with an inline editor — the
// catalogs lazy-load on first expand and the PATCH replaces each set
// wholesale. Shared by the issue modal and the PR detail.
export function GhIssueMeta(props: {
  projectId: string;
  repo: string;
  number: number;
  labels: { name: string; color?: string }[];
  assignees: { login: string; avatar_url?: string }[];
  onApplied: (r: {
    labels: { name: string; color?: string }[];
    assignees: { login: string; avatar_url?: string }[];
  }) => void;
}) {
  const [editing, setEditing] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  // Draft selections seed from the live values each time editing opens.
  const [draftLabels, setDraftLabels] = createSignal<string[]>([]);
  const [draftAssignees, setDraftAssignees] = createSignal<string[]>([]);
  const [catalogs, { mutate: mutateCatalogs }] = createResource(
    () => (editing() ? `${props.repo}` : null),
    () =>
      Promise.all([
        api.repoLabels(props.projectId, props.repo),
        api.repoAssignees(props.projectId, props.repo),
      ]),
  );

  // Inline label creation — POSTs to the repo's label list, then the new
  // label lands in the catalog pre-checked.
  const [creatingLabel, setCreatingLabel] = createSignal(false);
  const [labelName, setLabelName] = createSignal("");
  const [labelColor, setLabelColor] = createSignal("#64748b");
  const [labelBusy, setLabelBusy] = createSignal(false);
  const createLabel = async () => {
    const name = labelName().trim();
    if (!name || labelBusy()) return;
    setLabelBusy(true);
    setErr("");
    try {
      const l = await api.createRepoLabel(props.projectId, props.repo, {
        name,
        color: labelColor().replace("#", ""),
      });
      mutateCatalogs((c) =>
        c ? [{ labels: [...c[0].labels, { name: l.name, color: l.color ?? "", description: l.description ?? "" }] }, c[1]] : c,
      );
      setDraftLabels((d) => (d.includes(l.name) ? d : [...d, l.name]));
      setLabelName("");
      setCreatingLabel(false);
    } catch {
      setErr("Could not create the label");
    } finally {
      setLabelBusy(false);
    }
  };

  const toggle = (list: () => string[], set: (v: string[]) => void, v: string) =>
    set(list().includes(v) ? list().filter((x) => x !== v) : [...list(), v]);

  const open = () => {
    setDraftLabels(props.labels.map((l) => l.name));
    setDraftAssignees(props.assignees.map((a) => a.login));
    setErr("");
    setEditing(true);
  };

  const apply = async () => {
    setBusy(true);
    setErr("");
    try {
      const r = await api.updateGitHubIssue(props.projectId, props.repo, {
        number: props.number,
        labels: draftLabels(),
        assignees: draftAssignees(),
      });
      props.onApplied(r);
      setEditing(false);
    } catch {
      setErr("GitHub refused the change. Check that the GitHub App may write issues.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <span class="block w-full">
      <span class="flex flex-wrap items-center gap-2">
        <For each={props.labels}>{(l) => <GhLabelChip label={l} />}</For>
        <Show when={props.assignees.length > 0}>
          <span
            class="flex items-center -space-x-1.5"
            title={`Assigned: ${props.assignees.map((a) => a.login).join(", ")}`}
          >
            <For each={props.assignees.slice(0, 4)}>
              {(a) => (
                <GhAvatar author={a.login} url={a.avatar_url} class="h-4.5 w-4.5" />
              )}
            </For>
          </span>
        </Show>
        <button
          type="button"
          aria-expanded={editing()}
          onClick={() => (editing() ? setEditing(false) : open())}
          class="text-base text-muted underline decoration-border-hi underline-offset-4 hover:text-fg"
        >
          {props.labels.length + props.assignees.length > 0
            ? "Change labels and people"
            : "Add labels and people"}
        </button>
      </span>
      <Show when={editing()}>
        <div class="mt-3 grid gap-6 rounded-xl bg-sunken p-4 sm:grid-cols-2">
          <fieldset class="min-w-0">
            <legend class="mb-2 text-base font-medium">Labels</legend>
            <Show when={catalogs.latest} fallback={<Spinner class="h-4 w-4" />}>
              <div class="max-h-44 space-y-1.5 overflow-y-auto">
                <For each={catalogs.latest![0].labels}>
                  {(l) => (
                    <label class="flex cursor-pointer items-center gap-2 text-base" title={l.description}>
                      <input
                        type="checkbox"
                        checked={draftLabels().includes(l.name)}
                        onChange={() => toggle(draftLabels, setDraftLabels, l.name)}
                        class="accent-fg"
                      />
                      <span
                        class="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ "background-color": `#${l.color}` }}
                      />
                      <span class="truncate">{l.name}</span>
                    </label>
                  )}
                </For>
              </div>
              <Show
                when={creatingLabel()}
                fallback={
                  <button
                    type="button"
                    onClick={() => setCreatingLabel(true)}
                    class="mt-2.5 text-base text-muted underline decoration-border-hi underline-offset-4 hover:text-fg"
                  >
                    New label
                  </button>
                }
              >
                <div class="mt-2.5 flex items-center gap-2">
                  <ColorField value={labelColor()} onPick={setLabelColor} label="Label colour" />
                  <input
                    value={labelName()}
                    onInput={(e) => setLabelName(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void createLabel();
                      }
                    }}
                    class={`${inputClass} !h-8 min-w-0 flex-1 !py-0`}
                    placeholder="Name"
                    aria-label="Label name"
                  />
                  <button
                    type="button"
                    disabled={labelBusy() || !labelName().trim()}
                    onClick={() => void createLabel()}
                    class={smallButton}
                  >
                    {labelBusy() ? "Adding" : "Add"}
                  </button>
                </div>
              </Show>
            </Show>
          </fieldset>
          <fieldset class="min-w-0">
            <legend class="mb-2 text-base font-medium">Assigned to</legend>
            <Show when={catalogs.latest} fallback={<Spinner class="h-4 w-4" />}>
              <div class="max-h-44 space-y-1.5 overflow-y-auto">
                <For each={catalogs.latest![1].users}>
                  {(u) => (
                    <label class="flex cursor-pointer items-center gap-2 text-base">
                      <input
                        type="checkbox"
                        checked={draftAssignees().includes(u.login)}
                        onChange={() => toggle(draftAssignees, setDraftAssignees, u.login)}
                        class="accent-fg"
                      />
                      <GhAvatar author={u.login} url={u.avatar_url} class="h-5 w-5" />
                      <span class="truncate">{u.login}</span>
                      <Show when={u.type === "Bot"}>
                        <span class="text-muted">(bot)</span>
                      </Show>
                    </label>
                  )}
                </For>
              </div>
            </Show>
          </fieldset>
          <div class="flex flex-wrap items-center gap-3 sm:col-span-2">
            <button type="button" disabled={busy()} onClick={() => void apply()} class={`${primaryButtonClass} !h-8`}>
              {busy() ? "Saving" : "Save"}
            </button>
            <button type="button" onClick={() => setEditing(false)} class={smallButton}>
              Cancel
            </button>
            <FormError message={err()} />
          </div>
        </div>
      </Show>
    </span>
  );
}

function RepoLinker(props: {
  projectId: string;
  workspaceId: string;
  onLinked: () => void;
}) {
  const [repos, { refetch }] = createResource(
    () => props.workspaceId,
    (ws) => api.listAvailableRepos(ws),
  );
  const [busy, setBusy] = createSignal<string | null>(null);
  const [err, setErr] = createSignal("");

  async function link(key: string) {
    const repo = repos()?.repos.find((r) => `${r.provider ?? "github"}:${r.full_name}` === key);
    if (!repo) return;
    setBusy(key);
    setErr("");
    try {
      await api.linkRepo(props.projectId, {
        installation_id: repo.installation_id,
        provider: repo.provider,
        owner: repo.owner,
        name: repo.name,
        default_branch: repo.default_branch,
      });
      props.onLinked();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Link failed");
      setBusy(null);
    }
  }

  const [installUrl, setInstallUrl] = createSignal<string>();
  const [installCount, setInstallCount] = createSignal<number>();
  createResource(
    () => props.workspaceId,
    async (ws) => {
      const inst = await api.listGitHubInstallations(ws);
      setInstallUrl(inst.install_url);
      setInstallCount(inst.installations.length);
      return inst.installations.length;
    },
  );

  const [query, setQuery] = createSignal("");
  const shown = () => {
    const q = query().trim().toLowerCase();
    return (repos()?.repos ?? []).filter((r) => r.full_name.toLowerCase().includes(q));
  };
  const install = (note: string) => (
    <Empty title="Choose which repositories Relay may see" note={note}>
      <Show
        when={installUrl()}
        fallback={
          <A href="/app/settings" class={primaryButtonClass}>
            Open workspace settings
          </A>
        }
      >
        {(url) => (
          <a href={url()} class={primaryButtonClass}>
            {markGitHub("", "h-4 w-4")}
            Install the GitHub App
          </a>
        )}
      </Show>
    </Empty>
  );

  return (
    <Switch
      fallback={
        <div class="flex justify-center py-16">
          <Spinner />
        </div>
      }
    >
      <Match when={repos.state === "ready" && (repos()?.repos.length ?? 0) > 0}>
        <div class="mx-auto max-w-2xl">
          <h2 class="text-xl font-semibold">Link a repository</h2>
          <p class="mt-1 text-md text-muted">
            Its issues and pull requests show up in this project and stay in sync.
          </p>
          <SearchField value={query()} onInput={setQuery} label="Find a repository" class="mt-5 w-full" />
          <ul class={`${listClass} mt-3`}>
            <For
              each={shown()}
              fallback={<li class="px-4 py-3 text-base text-muted">Nothing matches "{query()}"</li>}
            >
              {(r) => {
                const key = () => `${r.provider ?? "github"}:${r.full_name}`;
                return (
                  <li class={rowClass}>
                    <ProviderMark provider={r.provider} class="h-4 w-4 shrink-0 text-muted" />
                    <span class="min-w-0 flex-1 truncate text-md font-medium">{r.full_name}</span>
                    <Show when={r.provider && r.provider !== "github"}>
                      <span class="rounded border border-border px-1.5 text-xs text-muted">
                        {providerLabel(r.provider)}
                      </span>
                    </Show>
                    <Show when={r.private}>
                      <span class="flex items-center gap-1 text-base text-muted">
                        <LockIcon class="h-3.5 w-3.5" />
                        Private
                      </span>
                    </Show>
                    <button
                      type="button"
                      disabled={busy() !== null}
                      onClick={() => link(key())}
                      class={smallButton}
                    >
                      {busy() === key() ? "Linking" : "Link"}
                    </button>
                  </li>
                );
              }}
            </For>
          </ul>
          <div class="mt-3">
            <FormError message={err()} />
          </div>
        </div>
      </Match>
      <Match when={repos.state === "ready"}>
        {install(
          installUrl()
            ? "Relay's GitHub App is not installed on any repository yet. Install it, pick the repositories, then come back here to link one."
            : "This workspace has no GitHub App yet. An owner sets it up once in workspace settings.",
        )}
      </Match>
      <Match when={repos.state === "errored"}>
        <Show
          when={installUrl() && (installCount() ?? 0) > 0}
          fallback={install(
            installUrl()
              ? "Relay's GitHub App is not installed on any repository yet. Install it, pick the repositories, then come back here to link one."
              : "This workspace has no GitHub App yet. An owner sets it up once in workspace settings.",
          )}
        >
          <Empty title="Could not reach GitHub" note="The list of repositories did not load.">
            <button type="button" onClick={() => refetch()} class={secondaryButtonClass}>
              Try again
            </button>
          </Empty>
        </Show>
      </Match>
    </Switch>
  );
}

function IssueRow(
  props: DevRepoPanel["issues"][number] & { projectId: string; repo: string },
) {
  return (
    <li>
      <button
        type="button"
        onClick={() => openGhIssue(props.projectId, props.repo, props.number)}
        class={`${rowClass} w-full text-left transition-colors hover:bg-hover`}
      >
        <span
          class={`h-2.5 w-2.5 shrink-0 rounded-full border-2 ${
            props.state === "closed" ? "border-merged" : "border-good"
          }`}
        />
        <span class="min-w-0 flex-1">
          <span class="block truncate text-md font-medium">{props.title}</span>
          <span class="mt-0.5 flex items-center gap-1.5 text-base text-muted">
            <span class="tabular-nums">#{props.number}</span> by
            <GhAuthor author={props.author} url={props.avatar_url} type={props.author_type} />
          </span>
        </span>
        <Show when={(props.comments ?? 0) > 0}>
          <span class="flex shrink-0 items-center gap-1 text-base tabular-nums text-muted">
            <ThreadIcon class="h-3.5 w-3.5" />
            {props.comments}
          </span>
        </Show>
        <span class="shrink-0 text-base text-muted max-sm:hidden">{timeAgo(props.updated_at)}</span>
      </button>
    </li>
  );
}

function PrRow(props: DevRepoPanel["prs"][number] & { projectId: string; repo: string }) {
  const navigate = useNavigate();
  return (
    <li>
      <button
        type="button"
        onClick={() =>
          navigate(
            `/app/p/${props.projectId}?view=pulls&pr=${encodeURIComponent(`${props.repo}:${props.number}`)}`,
          )
        }
        class={`${rowClass} w-full text-left transition-colors hover:bg-hover`}
      >
        <GitPullRequestIcon class={`h-4 w-4 shrink-0 ${props.draft ? "text-muted" : "text-good"}`} />
        <span class="min-w-0 flex-1">
          <span class="block truncate text-md font-medium">{props.title}</span>
          <span class="mt-0.5 flex min-w-0 items-center gap-1.5 text-base text-muted">
            <span class="tabular-nums">#{props.number}</span> by
            <GhAuthor author={props.author} url={props.avatar_url} type={props.author_type} />
            <span class="truncate max-sm:hidden">
              wants to merge into <span class="font-mono text-sm">{props.base}</span>
            </span>
          </span>
        </span>
        <Show when={props.draft}>
          <GhState state="draft" />
        </Show>
      </button>
    </li>
  );
}

export function CommitRow(props: DevRepoPanel["commits"][number] & { repo: string; projectId: string }) {
  return (
    <li class={`${rowClass} !pr-2.5`}>
      <button
        type="button"
        onClick={() => openCommit(props.projectId, props.repo, props.sha)}
        class="min-w-0 flex-1 text-left"
      >
        <span class="block truncate text-md font-medium hover:underline">{props.message}</span>
        <span class="mt-0.5 block truncate text-base text-muted">
          {props.author}, {timeAgo(props.date)}
        </span>
      </button>
      <span class={shaClass}>{props.sha.slice(0, 7)}</span>
      <OnGitHub href={props.url} label="Open commit on GitHub" />
    </li>
  );
}

// Actions runs for one repo - the CI/CD readout plus an in-app rerun
// button for finished runs. Details link out to GitHub.
function ActionsRuns(props: { projectId: string; repo: string }) {
  const [runs, { refetch }] = createResource(
    () => props.repo,
    (r) => api.repoActions(props.projectId, r).catch(() => undefined),
  );
  // webhook → bus → SSE: a check/workflow event on this repo refreshes the list
  const unsub = subscribe((e) => {
    if (e.type === "stream.resync") {
      void refetch();
      return;
    }
    if (e.type === "github.ci" && e.data?.repo === props.repo) void refetch();
  });
  onCleanup(unsub);
  const [rerunning, setRerunning] = createSignal<number | null>(null);
  const [err, setErr] = createSignal("");
  const rerun = async (r: WorkflowRun) => {
    setRerunning(r.id);
    setErr("");
    try {
      await api.rerunAction(props.projectId, props.repo, r.id);
      // the run flips to queued - give GitHub a beat then refresh
      setTimeout(() => void refetch(), 1500);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not run it again");
    } finally {
      setRerunning(null);
    }
  };
  return (
    <Show when={(runs()?.runs.length ?? 0) > 0}>
      <GhSection title="Checks">
        <For each={runs()!.runs.slice(0, 8)}>
          {(r) => {
            const s = checkState(r.status, r.conclusion);
            return (
              <li class="flex items-start gap-3 py-2.5 pl-4 pr-2">
                <span class={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${s.dot}`} />
                <span class="min-w-0 flex-1">
                  <span class="block truncate text-md font-medium">{r.name}</span>
                  <span class="block truncate text-base text-muted">
                    {s.word} {timeAgo(r.created_at)} on <span class="font-mono text-sm">{r.head_branch}</span>
                  </span>
                  <Show when={r.status === "completed"}>
                    <button
                      type="button"
                      disabled={rerunning() === r.id}
                      onClick={() => void rerun(r)}
                      class="text-base text-muted underline decoration-border-hi underline-offset-4 hover:text-fg disabled:opacity-50"
                    >
                      {rerunning() === r.id ? "Asking GitHub" : "Run again"}
                    </button>
                  </Show>
                </span>
                <OnGitHub href={r.url} label={`Open ${r.name} on GitHub`} />
              </li>
            );
          }}
        </For>
        <Show when={err()}>
          <li class="px-4 py-2.5 text-base text-bad">{err()}</li>
        </Show>
      </GhSection>
    </Show>
  );
}

function Branches(props: { projectId: string; repo: string }) {
  const [branches] = createResource(
    () => props.repo,
    (r) => api.repoBranches(props.projectId, r).catch(() => null),
  );
  return (
    <GhSection title="Branches" count={branches()?.branches.length}>
      <For
        each={branches()?.branches.slice(0, 12)}
        fallback={
          <li class="px-4 py-2.5 text-base text-muted">
            {branches.loading ? "Loading" : branches() ? "No branches" : "Could not load the branches"}
          </li>
        }
      >
        {(b) => (
          <li class={rowClass}>
            <GitBranchIcon class="h-4 w-4 shrink-0 text-muted" />
            <span class="min-w-0 flex-1 truncate font-mono text-base">{b.name}</span>
            <Show when={b.protected}>
              <LockIcon class="h-3.5 w-3.5 shrink-0 text-faint" />
              <span class="sr-only">Protected</span>
            </Show>
            <Show when={b.name === branches()!.default_branch}>
              <span class="shrink-0 text-base text-muted">Default</span>
            </Show>
          </li>
        )}
      </For>
      <Show when={(branches()?.branches.length ?? 0) > 12}>
        <li class="px-4 py-2.5 text-base text-muted">
          and {branches()!.branches.length - 12} more
        </li>
      </Show>
    </GhSection>
  );
}

// The README renders in-app so "Code" never sends the user out to GitHub.
function Readme(props: { projectId: string; repo: string }) {
  const [readme] = createResource(
    () => props.repo,
    async (r) => {
      for (const path of ["README.md", "README", "readme.md"]) {
        try {
          const f = await api.repoFileRead(props.projectId, r, path);
          if (f.content) return f;
        } catch {
          /* try the next common filename */
        }
      }
      return undefined;
    },
  );
  const [open, setOpen] = createSignal(false);
  return (
    <Show when={readme()}>
      {(f) => (
        <GhSection
          title="Readme"
          action={
            <button type="button" aria-expanded={open()} onClick={() => setOpen((v) => !v)} class={smallButton}>
              {open() ? "Fold" : "Read all"}
            </button>
          }
        >
          <li
            class={`relative px-5 py-4 ${
              open() ? "" : "max-h-44 overflow-hidden [mask-image:linear-gradient(#000_45%,transparent)]"
            }`}
            inert={!open()}
          >
            <Markdown body={f().content.slice(0, 20000)} allowHtml class="text-md" />
          </li>
        </GhSection>
      )}
    </Show>
  );
}

export function DevelopmentPanel(props: {
  projectId: string;
  workspaceId: string;
}) {
  const [linked, { refetch: refetchLinked }] = createResource(
    () => props.projectId,
    (id) => api.listProjectRepos(id),
  );
  const [dev, { refetch: refetchDev }] = createResource(
    () => (linked.state === "ready" && (linked()?.repos.length ?? 0) > 0
      ? props.projectId
      : undefined),
    (id) => api.projectDevelopment(id),
  );
  // Mirror flips (issue.updated), CI runs (github.ci) and reconnects repaint
  // the linked list and snapshot — repo link/unlink has no event yet.
  const unsubDev = subscribe((e) => {
    if (e.type === "stream.resync") {
      void refetchLinked();
      return;
    }
    if (e.project_id !== props.projectId) return;
    if (e.type.startsWith("issue.") || e.type === "github.ci") {
      void refetchLinked();
      void refetchDev();
    }
  });
  onCleanup(unsubDev);
  const [importing, setImporting] = createSignal<string | null>(null);
  const [importMsg, setImportMsg] = createSignal<Record<string, string>>({});

  async function runImport(repoId: string) {
    setImporting(repoId);
    setImportMsg((m) => ({ ...m, [repoId]: "" }));
    try {
      const res = await api.importGitHub(props.projectId, repoId);
      const r = res.results[0];
      if (!r) return;
      const msg = r.error
        ? `The import stopped: ${r.error}`
        : `Brought in ${r.issues.created} new issues and ${r.prs.created} new pull requests, and refreshed ${r.issues.updated + r.prs.updated} others.${r.truncated ? " Only the latest 500 of each are imported." : ""}`;
      setImportMsg((m) => ({ ...m, [repoId]: msg }));
    } catch (err) {
      setImportMsg((m) => ({
        ...m,
        [repoId]: err instanceof Error ? err.message : "Import failed",
      }));
    } finally {
      setImporting(null);
    }
  }

  const hasRepos = createMemo(() => (linked.latest?.repos.length ?? 0) > 0);

  async function unlink(repo: LinkedRepo) {
    const ok = await confirmDestructive({
      title: `Unlink ${repo.full_name}?`,
      body: "Issues and pull requests already here stay. They stop following GitHub.",
      confirmLabel: "Unlink",
    });
    if (!ok) return;
    try {
      await api.unlinkRepo(props.projectId, repo.id);
      void refetchLinked();
    } catch (e) {
      setImportMsg((m) => ({
        ...m,
        [repo.id]: e instanceof Error ? e.message : "Could not unlink it",
      }));
    }
  }

  return (
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-[1060px] px-4 py-7 sm:px-6">
        <Switch>
          <Match when={linked.state === "ready" && !hasRepos()}>
            <RepoLinker
              projectId={props.projectId}
              workspaceId={props.workspaceId}
              onLinked={() => refetchLinked()}
            />
          </Match>
          <Match when={dev.state === "pending" || linked.state === "pending"}>
            <div class="flex justify-center py-16">
              <Spinner />
            </div>
          </Match>
          <Match when={dev.state === "errored" || linked.state === "errored"}>
            <Empty title="Could not reach GitHub" note="Nothing is lost. Try again in a moment.">
              <button
                type="button"
                onClick={() => void (linked.state === "errored" ? refetchLinked() : refetchDev())}
                class={secondaryButtonClass}
              >
                Try again
              </button>
            </Empty>
          </Match>
          <Match when={dev.latest}>
            {(d: () => DevPanel) => (
              <For each={d().repos}>
                {(rp) => (
                  <article class="mt-14 first:mt-0">
                    <header class="mb-6 flex flex-wrap items-center gap-x-3 gap-y-2">
                      <ProviderMark provider={rp.repo.provider} class="h-6 w-6 shrink-0" />
                      <div class="min-w-0 flex-1 max-sm:basis-[calc(100%-40px)]">
                        <h2 class="truncate text-xl font-semibold">
                          <a href={rp.repo.url} target="_blank" rel="noreferrer" class="hover:underline">
                            {rp.repo.full_name}
                          </a>
                        </h2>
                        <p class="text-base text-muted">
                          <Show
                            when={importMsg()[rp.repo.id]}
                            fallback={<>As {providerLabel(rp.repo.provider)} had it {timeAgo(d().fetched_at)}</>}
                          >
                            {(m) => <span role="status">{m()}</span>}
                          </Show>
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={importing() === rp.repo.id}
                        onClick={() => runImport(rp.repo.id)}
                        class={secondaryButtonClass}
                      >
                        {importing() === rp.repo.id ? "Importing" : "Import issues and pull requests"}
                      </button>
                      <button type="button" onClick={() => void unlink(rp.repo)} class={secondaryButtonClass}>
                        Unlink
                      </button>
                    </header>
                    <Show when={rp.error}>
                      <p class="mb-5 rounded-xl bg-bad/10 px-4 py-3 text-md">
                        {providerLabel(rp.repo.provider)} did not answer for this repository: {rp.error}
                      </p>
                    </Show>
                    <div class="grid gap-x-9 gap-y-8 lg:grid-cols-[minmax(0,1fr)_300px]">
                      <div class="min-w-0">
                        <GhSection
                          title="Open pull requests"
                          count={rp.prs.length}
                          action={
                            <button
                              type="button"
                              class={smallButton}
                              onClick={() => openCreatePull(props.projectId, rp.repo.full_name)}
                            >
                              New pull request
                            </button>
                          }
                        >
                          <For
                            each={rp.prs}
                            fallback={<li class="px-4 py-3 text-base text-muted">Nothing is waiting to merge</li>}
                          >
                            {(p) => <PrRow {...p} projectId={props.projectId} repo={rp.repo.full_name} />}
                          </For>
                        </GhSection>
                        <GhSection
                          title="Open issues"
                          count={rp.issues.length}
                          action={
                            <button
                              type="button"
                              class={smallButton}
                              onClick={() => openCreateIssue(props.projectId, rp.repo.full_name)}
                            >
                              New issue
                            </button>
                          }
                        >
                          <For
                            each={rp.issues}
                            fallback={<li class="px-4 py-3 text-base text-muted">No open issues</li>}
                          >
                            {(i) => <IssueRow {...i} projectId={props.projectId} repo={rp.repo.full_name} />}
                          </For>
                        </GhSection>
                        <GhSection title="Latest commits">
                          <For
                            each={rp.commits}
                            fallback={<li class="px-4 py-3 text-base text-muted">No commits yet</li>}
                          >
                            {(c) => <CommitRow {...c} repo={rp.repo.full_name} projectId={props.projectId} />}
                          </For>
                        </GhSection>
                        <Readme projectId={props.projectId} repo={rp.repo.full_name} />
                      </div>
                      <div class="min-w-0">
                        <ActionsRuns projectId={props.projectId} repo={rp.repo.full_name} />
                        <Branches projectId={props.projectId} repo={rp.repo.full_name} />
                      </div>
                    </div>
                  </article>
                )}
              </For>
            )}
          </Match>
        </Switch>
      </div>
    </div>
  );
}
