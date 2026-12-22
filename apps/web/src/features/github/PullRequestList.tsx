import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  onCleanup,
  Show,
} from "solid-js";
import { A, useSearchParams } from "@solidjs/router";
import { api } from "../../lib/api";
import { subscribe } from "../../lib/events";
import {
  Empty,
  listClass,
  primaryButtonClass,
  SearchField,
  secondaryButtonClass,
  Segmented,
  Spinner,
} from "../../components/ui";
import { GitPullRequestIcon } from "../../components/icons";
import { GhAuthor, GhState } from "./GitHub";
import { PullRequestDetail } from "./PullRequestDetail";
import { openCreatePull } from "./CreateModals";
import type { Issue } from "@relay/api-client";

// Pull requests mirrored from the linked GitHub repos arrive as issues with
// github.kind="pr" (import + webhooks keep them current). Listed here —
// never in the Issues view — split into open and closed.
export function PullRequestList(props: { projectId: string }) {
  const [issues, { refetch }] = createResource(
    () => props.projectId,
    async (id) => (await api.listIssues(id)).issues,
  );
  // Mirrors flip via issue.updated (SyncMirroredIssue + webhooks) and CI
  // runs move via github.ci — repaint without a manual refresh.
  const unsub = subscribe((e) => {
    if (e.type === "stream.resync") {
      refetch();
      return;
    }
    if (e.project_id !== props.projectId) return;
    if (e.type.startsWith("issue.") || e.type === "github.ci") refetch();
  });
  onCleanup(unsub);
  const [repos] = createResource(
    () => props.projectId,
    async (id) => (await api.listProjectRepos(id)).repos,
  );
  const [selected, setSelected] = createSignal<{
    repo: string;
    number: number;
  } | null>(null);
  // ?pr=owner/name:number deep link — e.g. from the workspace Pulls page.
  const [searchParams, setSearchParams] = useSearchParams();
  createEffect(() => {
    const p = searchParams.pr;
    const raw = Array.isArray(p) ? p[0] : p;
    if (!raw) return;
    const sep = raw.lastIndexOf(":");
    const num = Number(raw.slice(sep + 1));
    if (sep > 0 && Number.isInteger(num) && num > 0) {
      setSelected({ repo: raw.slice(0, sep), number: num });
    }
  });
  const clearSelected = () => {
    setSelected(null);
    if (searchParams.pr) setSearchParams({ pr: undefined });
  };
  const [query, setQuery] = createSignal("");
  const [stateFilter, setStateFilter] = createSignal<
    "all" | "open" | "merged" | "closed"
  >("open");

  const prs = createMemo(() =>
    (issues.latest ?? []).filter((i) => i.github?.kind === "pr"),
  );
  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    return prs().filter((i) => {
      if (
        stateFilter() !== "all" &&
        (i.github?.state ?? "open") !== stateFilter()
      ) {
        return false;
      }
      if (!q) return true;
      return (
        i.title.toLowerCase().includes(q) ||
        (i.github?.repo ?? "").toLowerCase().includes(q) ||
        String(i.github?.number ?? "").includes(q)
      );
    });
  });
  const newPull = () => (
    <Show when={repos.latest?.length === 1 && repos.latest[0]}>
      {(r) => (
        <button
          type="button"
          class={secondaryButtonClass}
          onClick={() => openCreatePull(props.projectId, r().full_name)}
        >
          New pull request
        </button>
      )}
    </Show>
  );

  const row = (i: Issue) => {
    const state = () => i.github?.state ?? "open";
    return (
      <li>
        <button
          type="button"
          onClick={() => setSelected({ repo: i.github!.repo!, number: i.github!.number! })}
          class="flex w-full items-center gap-3.5 px-4 py-3 text-left transition-colors hover:bg-hover"
        >
          <GitPullRequestIcon
            class={`h-4 w-4 shrink-0 ${
              state() === "merged" ? "text-merged" : state() === "closed" ? "text-muted" : "text-good"
            }`}
          />
          <span class="min-w-0 flex-1">
            <span class="block truncate text-md font-medium">{i.title}</span>
            <span class="mt-0.5 flex min-w-0 items-center gap-1.5 text-base text-muted">
              <span class="tabular-nums">#{i.github?.number}</span>
              <Show when={i.github?.author}>
                {(a) => (
                  <>
                    by <GhAuthor author={a()} url={i.github?.avatar_url ?? undefined} />
                  </>
                )}
              </Show>
              <Show when={(repos.latest?.length ?? 0) > 1}>
                <span class="truncate max-sm:hidden">in {i.github?.repo}</span>
              </Show>
            </span>
          </span>
          <Show when={state() !== "open"}>
            <GhState state={state()} />
          </Show>
        </button>
      </li>
    );
  };

  const count = (s: "open" | "merged" | "closed") =>
    prs().filter((i) => (i.github?.state ?? "open") === s).length;

  return (
    <Show
      when={selected() === null}
      fallback={
        <PullRequestDetail
          projectId={props.projectId}
          repo={selected()!.repo}
          number={selected()!.number}
          onBack={clearSelected}
        />
      }
    >
      <div class="min-h-0 flex-1 overflow-y-auto">
        <div class="mx-auto w-full max-w-[1000px] px-4 py-7 sm:px-6">
          <Show
            when={issues.latest && repos.state !== "pending"}
            fallback={
              <Show
                when={issues.error}
                fallback={
                  <div class="flex justify-center py-16">
                    <Spinner />
                  </div>
                }
              >
                <Empty title="Could not load the pull requests" note="Try again in a moment.">
                  <button type="button" onClick={() => void refetch()} class={secondaryButtonClass}>
                    Try again
                  </button>
                </Empty>
              </Show>
            }
          >
            <Show
              when={(repos.latest?.length ?? 0) > 0}
              fallback={
                <Empty
                  title="No repository linked yet"
                  note="Link this project's GitHub repository and its pull requests show up here, ready to review and merge."
                >
                  <A href={`/app/p/${props.projectId}?view=development`} class={primaryButtonClass}>
                    Link a repository
                  </A>
                </Empty>
              }
            >
              <Show
                when={prs().length > 0}
                fallback={
                  <Empty
                    title="No pull requests yet"
                    note="New ones arrive on their own. To bring in what GitHub already has, import it from Code."
                  >
                    <A href={`/app/p/${props.projectId}?view=development`} class={secondaryButtonClass}>
                      Go to Code
                    </A>
                    {newPull()}
                  </Empty>
                }
              >
                <div class="mb-4 flex flex-wrap items-center gap-2.5">
                  <Segmented
                    label="Which pull requests"
                    value={stateFilter()}
                    onChange={setStateFilter}
                    options={[
                      { value: "open", label: "Open", count: count("open") },
                      { value: "merged", label: "Merged", count: count("merged") },
                      { value: "closed", label: "Closed", count: count("closed") },
                      { value: "all", label: "All" },
                    ]}
                  />
                  <SearchField
                    value={query()}
                    onInput={setQuery}
                    label="Find a pull request"
                    class="w-full sm:w-64"
                  />
                  <span class="sm:ml-auto">{newPull()}</span>
                </div>
                <Show
                  when={filtered().length > 0}
                  fallback={
                    <Empty
                      title={query().trim() ? "Nothing matches" : `Nothing ${stateFilter()}`}
                      note={
                        query().trim()
                          ? "Try fewer words, or look under All."
                          : stateFilter() === "open"
                            ? "Everything here is merged or closed."
                            : undefined
                      }
                    />
                  }
                >
                  <ul class={listClass}>
                    <For each={filtered()}>{row}</For>
                  </ul>
                </Show>
              </Show>
            </Show>
          </Show>
        </div>
      </div>
    </Show>
  );
}
