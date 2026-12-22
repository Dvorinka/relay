import { A, useNavigate, useSearchParams } from "@solidjs/router";
import {
  createMemo,
  createResource,
  createSignal,
  For,
  onCleanup,
  Show,
} from "solid-js";
import type { WorkspaceIssues } from "@relay/api-client";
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
import { IssueIcon, ThreadIcon } from "../components/icons";
import {
  GhAuthor,
  GhAvatar,
  GhLabelChip,
  ProviderMark,
} from "../features/github/GitHub";
import { openGhIssue } from "../features/github/GitHubIssueModal";
import { openCreateIssue } from "../features/github/CreateModals";
import { Select } from "../components/Select";
import { useSession } from "../stores/session";
import { activeWorkspace } from "../stores/workspace";

// Workspace-wide GitHub issues: every linked repo's open issues in one list,
// sibling of the Pulls page. Rows deep-link to the mirrored Relay issue when
// one exists, else to the project's issues view.
export default function Issues() {
  const session = useSession();
  const projects = useProjects();
  const navigate = useNavigate();
  const active = activeWorkspace(session.workspaces);
  const [query, setQuery] = createSignal("");
  const [withIssuesOnly, setWithIssuesOnly] = createSignal(true);
  // Involvement filter — only offered once the user binds their GitHub
  // login in Settings (free-text bind, GitHub App is server-scoped).
  const me = () => (session.user()?.github_login ?? "").toLowerCase();
  type Who = "any" | "mine" | "assigned";
  const [who, setWho] = createSignal<Who>("any");
  const involvesMe = (i: Group["issues"][number]) => {
    switch (who()) {
      case "mine":
        return i.author.toLowerCase() === me();
      case "assigned":
        return i.assignees.some((a) => a.login.toLowerCase() === me());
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
    async (k, info: { value?: WorkspaceIssues | null }) => {
      if (!k.ws) return null;
      // A thrown fetcher would leave the page on its spinner for good.
      try {
        const res = await api.workspaceIssues(k.ws, k.state);
        setFailed(false);
        return res;
      } catch {
        setFailed(true);
        return info.value ?? { groups: [], fetched_at: "" };
      }
    },
  );

  const unsub = subscribe((e) => {
    if (e.type.startsWith("issue.") || e.type === "stream.resync")
      void refetch();
  });
  onCleanup(unsub);

  // The server-side payload is 60s-cached anyway — a quiet refresh keeps the
  // workspace view fresh without hammering GitHub.
  const ticker = setInterval(() => void refetch(), 60_000);
  onCleanup(() => clearInterval(ticker));

  type Group = WorkspaceIssues["groups"][number];
  const groups = createMemo(() => {
    const q = query().trim().toLowerCase();
    return (data.latest?.groups ?? [])
      .map((g) => ({
        ...g,
        issues: g.issues
          .slice()
          .sort(
            (a, b) =>
              +new Date(b.updated_at) - +new Date(a.updated_at),
          )
          .filter(
            (i) =>
              involvesMe(i) &&
              (!q ||
                i.title.toLowerCase().includes(q) ||
                i.author.toLowerCase().includes(q) ||
                String(i.number).includes(q) ||
                g.repo.full_name.toLowerCase().includes(q) ||
                g.project_name.toLowerCase().includes(q)),
          ),
      }))
      .filter((g) => !withIssuesOnly() || g.issues.length > 0);
  });
  const total = createMemo(() =>
    groups().reduce((n, g) => n + g.issues.length, 0),
  );

  const open = (g: Group, i: Group["issues"][number]) => {
    if (i.issue_id) {
      navigate(`/app/p/${g.project_id}/i/${i.issue_id}`);
    } else {
      // Not mirrored — show the live GitHub issue in-app instead of
      // dead-ending on the project's issues view.
      openGhIssue(g.project_id, g.repo.full_name, i.number);
    }
  };

  return (
    <div class={pageClass}>
      <PageHead
        title="Repository issues"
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
          label="Which issues"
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
            checked={withIssuesOnly()}
            onChange={(e) => setWithIssuesOnly(e.currentTarget.checked)}
            class="accent-fg"
          />
          Hide repositories with none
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
                      : `No ${stateFilter() === "all" ? "" : `${stateFilter()} `}issues`
              }
              note={
                failed()
                  ? "Check your git provider connection in Settings, then refresh."
                  : (data.latest?.groups.length ?? 0) === 0
                    ? "Open a project, go to Code, and link its repository. Its issues show up here."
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
                    onClick={() => openCreateIssue(g.project_id, g.repo.full_name)}
                    class={`${secondaryButtonClass} ml-auto !h-8 font-sans`}
                  >
                    New issue
                  </button>
                </h2>
                <ul class={listClass}>
                  <For
                    each={g.issues}
                    fallback={
                      <li class="px-4 py-3 text-base text-muted">
                        No open issues
                      </li>
                    }
                  >
                    {(i) => (
                      <li>
                        <button
                          type="button"
                          onClick={() => open(g, i)}
                          class="flex w-full items-center gap-3.5 px-4 py-3 text-left transition-colors hover:bg-hover"
                        >
                          <IssueIcon
                            class={`h-4 w-4 shrink-0 ${i.state === "closed" ? "text-merged" : "text-good"}`}
                          />
                          <span class="min-w-0 flex-1">
                            <span class="truncate text-md font-medium">
                              <span class="mr-1.5 tabular-nums text-sm font-normal text-muted">
                                #{i.number}
                              </span>
                              {i.title}
                              <Show when={i.state === "closed"}>
                                <span class="ml-1.5 rounded border border-merged/40 px-1 text-xs text-merged">
                                  closed
                                </span>
                              </Show>
                            </span>
                            <span class="mt-0.5 flex items-center gap-2 truncate text-sm text-muted">
                              <span class="flex items-center gap-1.5 text-fg">
                                <GhAuthor
                                  author={i.author}
                                  url={i.avatar_url}
                                  type={i.author_type}
                                />
                              </span>
                              <Show when={i.milestone}>
                                <span
                                  class="rounded border border-border px-1 text-xs"
                                  title="Milestone"
                                >
                                  {i.milestone}
                                </span>
                              </Show>
                              <For each={i.labels}>
                                {(l) => <GhLabelChip label={l} />}
                              </For>
                            </span>
                          </span>
                          <span class="flex shrink-0 items-center gap-2.5 text-xs text-muted">
                            <Show when={i.assignees.length > 0}>
                              <span
                                class="flex items-center -space-x-1.5"
                                title={`Assigned: ${i.assignees.map((a) => a.login).join(", ")}`}
                              >
                                <For each={i.assignees.slice(0, 3)}>
                                  {(a) => (
                                    <GhAvatar
                                      author={a.login}
                                      url={a.avatar_url}
                                      class="h-4.5 w-4.5"
                                    />
                                  )}
                                </For>
                                <Show when={i.assignees.length > 3}>
                                  <span class="pl-2">
                                    +{i.assignees.length - 3}
                                  </span>
                                </Show>
                              </span>
                            </Show>
                            <Show when={i.comments > 0}>
                              <span class="flex items-center gap-1">
                                <ThreadIcon class="h-3.5 w-3.5" />
                                {i.comments}
                              </span>
                            </Show>
                            <span title={`opened ${timeAgo(i.created_at)}`}>
                              {timeAgo(i.updated_at)}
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
