import { A, useNavigate, useSearchParams } from "@solidjs/router";
import {
  createMemo,
  createResource,
  createSignal,
  For,
  onCleanup,
  Show,
} from "solid-js";
import type { WorkspacePulls } from "@relay/api-client";
import { api } from "../lib/api";
import { subscribe } from "../lib/events";
import { timeAgo } from "../lib/time";
import { ProjectTile } from "../components/glyphs";
import {
  Empty,
  FullPageSpinner,
  listClass,
  PageHead,
  pageClass,
  SearchField,
  secondaryButtonClass,
  Segmented,
} from "../components/ui";
import { useProjects } from "../stores/projects";
import {
  GitPullRequestIcon,
  ThreadIcon,
} from "../components/icons";
import {
  GhAuthor,
  GhAvatar,
  GhLabelChip,
  ProviderMark,
} from "../features/github/GitHub";
import { openCreatePull } from "../features/github/CreateModals";
import { Select } from "../components/Select";
import { useSession } from "../stores/session";
import { activeWorkspace } from "../stores/workspace";

// Workspace-wide pull requests: every linked repo's open PRs in one list so
// nothing waits on per-project discovery. Rows deep-link into the project
// pulls view, where merge/review/close run in-app.
export default function Pulls() {
  const session = useSession();
  const projects = useProjects();
  const navigate = useNavigate();
  const active = activeWorkspace(session.workspaces);
  const [query, setQuery] = createSignal("");
  const [withPullsOnly, setWithPullsOnly] = createSignal(true);
  // "Needs review" — PRs still waiting on a requested reviewer. When the
  // user has bound their GitHub login in Settings, the Involvement select
  // narrows further to their own authored/reviewing/assigned sets.
  const [needsReview, setNeedsReview] = createSignal(false);
  const me = () => (session.user()?.github_login ?? "").toLowerCase();
  type Who = "any" | "mine" | "review" | "assigned";
  const [who, setWho] = createSignal<Who>("any");
  const involvesMe = (p: Group["pulls"][number]) => {
    switch (who()) {
      case "mine":
        return p.author.toLowerCase() === me();
      case "review":
        return p.reviewers.some((a) => a.login.toLowerCase() === me());
      case "assigned":
        return p.assignees.some((a) => a.login.toLowerCase() === me());
      default:
        return true;
    }
  };
  // state lives in the URL — shareable and survives reload/navigation.
  const [params, setParams] = useSearchParams<{ state?: string }>();
  const stateFilter = () =>
    params.state === "closed" || params.state === "all" ? params.state : "open";
  const setStateFilter = (s: "open" | "closed" | "all") =>
    setParams({ state: s === "open" ? undefined : s });

  const [failed, setFailed] = createSignal(false);
  const [data, { refetch }] = createResource(
    () => ({ ws: active()?.id, state: stateFilter() }),
    async (k, info: { value?: WorkspacePulls | null }) => {
      if (!k.ws) return null;
      // A thrown fetcher would leave the page on its spinner for good.
      try {
        const res = await api.workspacePulls(k.ws, k.state);
        setFailed(false);
        return res;
      } catch {
        setFailed(true);
        return info.value ?? { groups: [], fetched_at: "" };
      }
    },
  );

  // Mirrored PR issues emit issue.*; CI/deploy webhooks republish as
  // github.ci — both mean a pull row may have moved.
  const unsub = subscribe((e) => {
    if (
      e.type.startsWith("issue.") ||
      e.type === "github.ci" ||
      e.type === "stream.resync"
    )
      void refetch();
  });
  onCleanup(unsub);

  // Server-side payload is 60s-cached anyway — a quiet refresh keeps the
  // view fresh without hammering GitHub.
  const ticker = setInterval(() => void refetch(), 60_000);
  onCleanup(() => clearInterval(ticker));

  type Group = WorkspacePulls["groups"][number];
  const groups = createMemo(() => {
    const q = query().trim().toLowerCase();
    return (data.latest?.groups ?? [])
      .map((g) => ({
        ...g,
        pulls: g.pulls
          .slice()
          .sort(
            (a, b) =>
              +new Date(b.updated_at) - +new Date(a.updated_at),
          )
          .filter(
            (p) =>
              (!needsReview() ||
                p.reviewers.length > 0 ||
                (p.teams?.length ?? 0) > 0) &&
              involvesMe(p) &&
              (!q ||
                p.title.toLowerCase().includes(q) ||
                p.author.toLowerCase().includes(q) ||
                String(p.number).includes(q) ||
                g.repo.full_name.toLowerCase().includes(q) ||
                g.project_name.toLowerCase().includes(q)),
          ),
      }))
      .filter((g) => !withPullsOnly() || g.pulls.length > 0);
  });
  const total = createMemo(() =>
    groups().reduce((n, g) => n + g.pulls.length, 0),
  );

  const open = (g: Group, number: number) =>
    navigate(
      `/app/p/${g.project_id}?view=pulls&pr=${encodeURIComponent(`${g.repo.full_name}:${number}`)}`,
    );

  return (
    <div class={pageClass}>
      <PageHead
        title="Pull requests"
        note={
          <>
            Every linked repository in one list.
            <Show when={data.latest?.fetched_at}>{(t) => <> Updated {timeAgo(t())}.</>}</Show>
          </>
        }
      >
        <button type="button" onClick={() => void refetch()} class={secondaryButtonClass}>
          Refresh
        </button>
      </PageHead>
      <div class="flex flex-wrap items-center gap-2.5">
        <Segmented
          label="Which pull requests"
          value={stateFilter()}
          onChange={setStateFilter}
          options={[
            { value: "open", label: "Open", count: stateFilter() === "open" ? total() : undefined },
            { value: "closed", label: "Closed", count: stateFilter() === "closed" ? total() : undefined },
            { value: "all", label: "All", count: stateFilter() === "all" ? total() : undefined },
          ]}
        />
        <SearchField label="Find by title, repository or author" value={query()} onInput={setQuery} class="w-full sm:w-72" />
      </div>

      <div class="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2">
        <label class="flex cursor-pointer items-center gap-2 text-base text-muted">
          <input
            type="checkbox"
            checked={withPullsOnly()}
            onChange={(e) => setWithPullsOnly(e.currentTarget.checked)}
            class="accent-fg"
          />
          Hide repositories with none
        </label>
        <label class="flex cursor-pointer items-center gap-2 text-base text-muted">
          <input
            type="checkbox"
            checked={needsReview()}
            onChange={(e) => setNeedsReview(e.currentTarget.checked)}
            class="accent-fg"
          />
          Waiting for a review
        </label>
        <Show when={me()}>
          <Select
            value={who()}
            onChange={(v) => setWho(v as Who)}
            ariaLabel="Filter by my involvement"
            triggerClass="h-8 rounded-md border border-border bg-surface px-2.5 text-base"
            options={[
              { value: "any", label: "Everyone" },
              { value: "mine", label: "Filed by me" },
              { value: "review", label: "My review requested" },
              { value: "assigned", label: "Assigned to me" },
            ]}
          />
        </Show>
        <Show when={(data.latest?.failed?.length ?? 0) > 0}>
          <span class="text-sm text-warn">
            {data.latest!.failed!.join(", ")} failed to load
          </span>
        </Show>
      </div>

      <Show
        when={data.latest}
        fallback={
          <div class="py-16">
            <FullPageSpinner />
          </div>
        }
      >
        <Show
          when={groups().length > 0}
          fallback={
            <Empty
              title={
                failed()
                  ? "Could not reach your git provider"
                  : (data.latest?.groups.length ?? 0) === 0
                    ? "No repositories linked yet"
                    : query().trim()
                      ? "Nothing matches"
                      : `No ${stateFilter() === "all" ? "" : `${stateFilter()} `}pull requests`
              }
              note={
                failed()
                  ? "Check your git provider connection in Settings, then refresh."
                  : (data.latest?.groups.length ?? 0) === 0
                    ? "Open a project, go to Code, and link its repository. Its pull requests show up here."
                    : undefined
              }
            />
          }
        >
          <For each={groups()}>
            {(g) => (
              <section class="mt-8">
                <h2 class="mb-2 flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  <Show when={projects.projects()?.find((p) => p.id === g.project_id)}>
                    {(p) => <ProjectTile project={p()} size={24} />}
                  </Show>
                  <A href={`/app/p/${g.project_id}`} class="text-lg font-semibold hover:underline">
                    {g.project_name}
                  </A>
                  <a
                    href={g.repo.url}
                    target="_blank"
                    rel="noreferrer"
                    class="flex items-center gap-1.5 font-sans text-base font-normal text-muted hover:text-fg hover:underline"
                  >
                    <ProviderMark provider={g.repo.provider} class="h-3.5 w-3.5" />
                    {g.repo.full_name}
                  </a>
                  <button
                    type="button"
                    onClick={() => openCreatePull(g.project_id, g.repo.full_name)}
                    class={`${secondaryButtonClass} ml-auto !h-8 font-sans`}
                  >
                    New pull request
                  </button>
                </h2>
                <ul class={listClass}>
                  <For
                    each={g.pulls}
                    fallback={
                      <li class="px-4 py-3 text-base text-muted">
                        No open pull requests
                      </li>
                    }
                  >
                    {(p) => (
                      <li>
                        <button
                          type="button"
                          onClick={() => open(g, p.number)}
                          class="flex w-full items-center gap-3.5 px-4 py-3 text-left transition-colors hover:bg-hover"
                        >
                          <GitPullRequestIcon
                            class={`h-4 w-4 shrink-0 ${
                              p.merged_at
                                ? "text-merged"
                                : p.draft || p.state === "closed"
                                  ? "text-muted"
                                  : "text-good"
                            }`}
                          />
                          <span class="min-w-0 flex-1">
                            <span class="truncate text-md font-medium">
                              <span class="mr-1.5 tabular-nums text-sm font-normal text-muted">
                                #{p.number}
                              </span>
                              {p.title}
                              <Show when={p.draft}>
                                <span class="ml-1.5 rounded border border-border px-1 text-xs text-muted">
                                  draft
                                </span>
                              </Show>
                              <Show when={p.merged_at}>
                                <span class="ml-1.5 rounded border border-merged/40 px-1 text-xs text-merged">
                                  merged
                                </span>
                              </Show>
                              <Show when={!p.merged_at && p.state === "closed"}>
                                <span class="ml-1.5 rounded border border-border px-1 text-xs text-muted">
                                  closed
                                </span>
                              </Show>
                            </span>
                            <span class="mt-0.5 flex items-center gap-2 truncate text-sm text-muted">
                              <span class="truncate font-mono max-sm:hidden">{p.head}</span>
                              <span class="flex items-center gap-1.5 text-fg">
                                <GhAuthor
                                  author={p.author}
                                  url={p.avatar_url}
                                  type={p.author_type}
                                />
                              </span>
                              <For each={p.labels}>
                                {(l) => <GhLabelChip label={l} />}
                              </For>
                            </span>
                          </span>
                          <span class="flex shrink-0 items-center gap-2.5 text-xs text-muted">
                            <Show when={p.reviewers.length > 0 || (p.teams?.length ?? 0) > 0}>
                              <span
                                class="flex items-center -space-x-1.5"
                                title={`Review requested: ${[...p.reviewers.map((a) => a.login), ...(p.teams ?? []).map((t) => `${t.slug} (team)`)].join(", ")}`}
                              >
                                <For each={p.reviewers.slice(0, 3)}>
                                  {(a) => (
                                    <GhAvatar
                                      author={a.login}
                                      url={a.avatar_url}
                                      class="h-4.5 w-4.5 ring-1 ring-warn/60"
                                    />
                                  )}
                                </For>
                                <For each={p.teams ?? []}>
                                  {(t) => (
                                    <span
                                      class="flex h-4.5 w-4.5 items-center justify-center rounded-full bg-warn/15 text-[10px] font-semibold text-warn ring-1 ring-warn/60"
                                      title={`Team review requested: ${t.name}`}
                                    >
                                      T
                                    </span>
                                  )}
                                </For>
                              </span>
                            </Show>
                            <Show when={p.assignees.length > 0}>
                              <span
                                class="flex items-center -space-x-1.5"
                                title={`Assigned: ${p.assignees.map((a) => a.login).join(", ")}`}
                              >
                                <For each={p.assignees.slice(0, 3)}>
                                  {(a) => (
                                    <GhAvatar
                                      author={a.login}
                                      url={a.avatar_url}
                                      class="h-4.5 w-4.5"
                                    />
                                  )}
                                </For>
                              </span>
                            </Show>
                            <Show when={(p.comments ?? 0) > 0}>
                              <span class="flex items-center gap-1">
                                <ThreadIcon class="h-3.5 w-3.5" />
                                {p.comments}
                              </span>
                            </Show>
                            <span title={`opened ${timeAgo(p.created_at)}`}>
                              {timeAgo(p.updated_at)}
                            </span>
                          </span>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            )}
          </For>
        </Show>
      </Show>
    </div>
  );
}
