import { Dialog } from "@ark-ui/solid";
import { createMemo, createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { Portal } from "solid-js/web";
import { A } from "@solidjs/router";
import { api } from "../../lib/api";
import { subscribe } from "../../lib/events";
import { Select } from "../../components/Select";
import { SearchField, secondaryButtonClass, Spinner } from "../../components/ui";
import { openCommit } from "../github/CommitModal";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CommitIcon,
  GitPullRequestIcon,
  IssueIcon,
  ReviewIcon,
  XIcon,
} from "../../components/icons";
import { statusColor } from "./meta";
import type { AgentReview, DevelopmentPanel, Issue, Project } from "@relay/api-client";

// Calendar: the same live feed the Timeline shows — issues, mirrored GitHub
// issues/PRs, commits, review requests — laid on a month grid. Pass a single
// `project` for the per-project view (issues page tab) or a `projects` list
// for the cross-project view on Overview — entries then carry project
// identity and a project filter appears beside the kind/repo filters.
export type Kind = "issue" | "gh-issue" | "pr" | "commit" | "review";

export type CalEntry = {
  id: string;
  kind: Kind;
  title: string;
  meta: string;
  day: string; // YYYY-MM-DD
  repo?: string;
  sha?: string;
  projectId?: string;
  projectName?: string;
  href?: string;
  external?: string;
  color?: string;
};

export const KIND_LABEL: Record<Kind, string> = {
  issue: "Issues",
  "gh-issue": "GitHub issues",
  pr: "Pull requests",
  commit: "Commits",
  review: "Reviews",
};

export const KIND_COLOR: Record<Kind, string> = {
  issue: "#8b5cf6",
  "gh-issue": "#0f8f63",
  pr: "#b0409a",
  commit: "#2f6fd0",
  review: "#b8720a",
};

const VERDICT: Record<string, string> = {
  pending: "waiting for a verdict",
  approved: "approved",
  changes_requested: "changes asked for",
  superseded: "replaced by a newer one",
};

export function EntryIcon(props: { entry: CalEntry; class?: string }) {
  const Icon = {
    pr: GitPullRequestIcon,
    commit: CommitIcon,
    review: ReviewIcon,
    issue: IssueIcon,
    "gh-issue": IssueIcon,
  }[props.entry.kind];
  return (
    <span class="shrink-0" style={{ color: props.entry.color ?? KIND_COLOR[props.entry.kind] }}>
      <Icon class={props.class ?? "h-4 w-4"} />
    </span>
  );
}

/** What a feed shows, shared by the calendar and the timeline. */
export function useFeed(projList: () => Project[]) {
  const [kinds, setKinds] = createSignal<Set<Kind>>(new Set(Object.keys(KIND_LABEL) as Kind[]));
  const [query, setQuery] = createSignal("");
  const [project, setProject] = createSignal("");
  const [repo, setRepo] = createSignal("");
  const { bundles } = useProjectBundles(projList);
  const all = createMemo(() => (bundles() ?? []).flatMap(projectEntries));
  const repos = createMemo(() => [...new Set(all().map((e) => e.repo).filter((r): r is string => !!r))].sort());
  // Only offer kinds that exist: no GitHub, no GitHub buttons.
  const present = createMemo(() => (Object.keys(KIND_LABEL) as Kind[]).filter((k) => all().some((e) => e.kind === k)));

  const entries = createMemo((): CalEntry[] => {
    const q = query().trim().toLowerCase();
    return all().filter(
      (e) =>
        kinds().has(e.kind) &&
        (!repo() || e.repo === repo()) &&
        (!project() || e.projectId === project()) &&
        (!q || `${e.title} ${e.meta} ${e.repo ?? ""} ${e.projectName ?? ""}`.toLowerCase().includes(q)),
    );
  });

  const filters = () => (
    <>
      <SearchField label="Search" value={query()} onInput={setQuery} class="w-full sm:w-48" />
      <Show when={present().length > 1}>
        <div role="group" aria-label="What to show" class="flex flex-wrap gap-1">
          <For each={present()}>
            {(k) => (
              <button
                type="button"
                aria-pressed={kinds().has(k)}
                onClick={() =>
                  setKinds((s) => {
                    const n = new Set(s);
                    if (!n.delete(k)) n.add(k);
                    return n;
                  })
                }
                class={`flex h-9 items-center gap-2 rounded-md px-2.5 text-base font-medium transition-colors hover:bg-hover ${
                  kinds().has(k) ? "" : "text-faint line-through"
                }`}
              >
                <span
                  class="h-2.5 w-2.5 rounded-full"
                  style={{ "background-color": kinds().has(k) ? KIND_COLOR[k] : "var(--border-hi)" }}
                />
                {KIND_LABEL[k]}
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={projList().length > 1}>
        <Select
          ariaLabel="Project"
          value={project()}
          onChange={setProject}
          options={[{ value: "", label: "All projects" }, ...projList().map((p) => ({ value: p.id, label: p.name }))]}
        />
      </Show>
      <Show when={repos().length > 1}>
        <Select
          ariaLabel="Repository"
          value={repo()}
          onChange={setRepo}
          options={[{ value: "", label: "All repositories" }, ...repos().map((r) => ({ value: r, label: r }))]}
        />
      </Show>
    </>
  );
  return { entries, filters, ready: () => bundles() !== undefined };
}

/** One entry, going to wherever it lives. */
export function EntryRow(props: { entry: CalEntry; showProject?: boolean }) {
  const e = () => props.entry;
  const cls =
    "flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors hover:bg-hover";
  const body = () => (
    <>
      <EntryIcon entry={e()} />
      <span class="min-w-0 flex-1">
        <span class="block truncate text-md font-medium">{e().title}</span>
        <span class="block truncate text-sm text-muted">
          {[props.showProject ? e().projectName : "", e().meta].filter(Boolean).join(", ")}
        </span>
      </span>
    </>
  );
  return (
    <Switch
      fallback={
        <a href={e().external} target="_blank" rel="noreferrer" class={cls}>
          {body()}
        </a>
      }
    >
      <Match when={e().kind === "commit" && e().sha && e().repo && e().projectId}>
        <button type="button" onClick={() => openCommit(e().projectId!, e().repo!, e().sha!)} class={cls}>
          {body()}
        </button>
      </Match>
      <Match when={e().href}>
        <A href={e().href!} class={cls}>
          {body()}
        </A>
      </Match>
    </Switch>
  );
}

function dayKey(iso: string): string {
  return iso.slice(0, 10);
}

export type ProjectBundle = {
  project: Project;
  issues: Issue[];
  dev?: DevelopmentPanel;
  reviews: AgentReview[];
};

// One resource keyed on the project list — fans out per project in parallel
// and merges. Development (GitHub) failures degrade to no repo rows for that
// project instead of blanking the view. Shared by Calendar and Timeline.
export function useProjectBundles(projList: () => Project[]) {
  const [bundles, { refetch }] = createResource(
    () => projList().map((p) => p.id).join(","),
    async () =>
      Promise.all(
        projList().map(async (p): Promise<ProjectBundle> => {
          const [issues, dev, reviews] = await Promise.all([
            api.listIssues(p.id, {}).then((r) => r.issues).catch(() => [] as Issue[]),
            api.projectDevelopment(p.id).catch(() => undefined),
            api.listReviews(p.id).then((r) => r.reviews).catch(() => [] as AgentReview[]),
          ]);
          return { project: p, issues, dev, reviews };
        }),
      ),
  );

  const unsub = subscribe((e) => {
    if (e.type === "stream.resync") {
      refetch();
      return;
    }
    if (!e.project_id || !projList().some((p) => p.id === e.project_id)) return;
    if (
      e.type.startsWith("issue.") ||
      e.type.startsWith("review.") ||
      e.type.startsWith("github.") ||
      e.type === "todo.changed"
    ) {
      refetch();
    }
  });
  onCleanup(unsub);

  return { bundles, refetch };
}

// projectEntries: one project's slice of the feed — local issues and PR
// mirrors link in-app, commits open the in-app commit modal, GitHub-only
// rows link out. Filtering happens in the view; this maps records to entries.
export function projectEntries(b: ProjectBundle): CalEntry[] {
  const out: CalEntry[] = [];
  const p = b.project;
  const tag = { projectId: p.id, projectName: p.name };
  for (const i of b.issues) {
    const isPR = i.github?.kind === "pr";
    out.push({
      id: `i-${i.id}`,
      kind: isPR ? "pr" : "issue",
      title: i.title,
      meta: `${i.key}${i.assignee ? `, ${i.assignee.name}` : ""}`,
      day: dayKey(i.created_at ?? i.updated_at),
      href: `/app/p/${p.id}/i/${i.id}`,
      color: statusColor(i.status, p.statuses),
      ...tag,
    });
  }
  for (const repo of b.dev?.repos ?? []) {
    const name = `${repo.repo.owner}/${repo.repo.name}`;
    for (const gi of repo.issues) {
      out.push({
        id: `gi-${p.id}-${name}-${gi.number}`,
        kind: "gh-issue",
        title: gi.title,
        meta: `${name} #${gi.number}, ${gi.author}`,
        day: dayKey(gi.updated_at),
        repo: name,
        external: gi.url,
        ...tag,
      });
    }
    for (const pr of repo.prs) {
      out.push({
        id: `pr-${p.id}-${name}-${pr.number}`,
        kind: "pr",
        title: pr.title,
        meta: `${name} #${pr.number}, ${pr.head} into ${pr.base}`,
        day: dayKey(pr.updated_at ?? ""),
        repo: name,
        external: pr.url,
        ...tag,
      });
    }
    for (const cm of repo.commits) {
      out.push({
        id: `cm-${p.id}-${name}-${cm.sha}`,
        kind: "commit",
        title: cm.message,
        meta: `${cm.sha.slice(0, 7)}, ${cm.author}`,
        day: dayKey(cm.date),
        repo: name,
        sha: cm.sha,
        external: cm.url,
        ...tag,
      });
    }
  }
  for (const r of b.reviews) {
    if (!r.created_at) continue;
    out.push({
      id: `rev-${r.id}`,
      kind: "review",
      title: r.title,
      meta: `${r.agent.name ?? "An agent"}, ${VERDICT[r.status] ?? r.status}`,
      day: dayKey(r.created_at),
      href: `/app/p/${p.id}?view=reviews&review=${r.id}`,
      ...tag,
    });
  }
  return out.filter((e) => e.day);
}

export function Calendar(props: { project?: Project; projects?: Project[] }) {
  const today = new Date();
  const [year, setYear] = createSignal(today.getFullYear());
  const [month, setMonth] = createSignal(today.getMonth()); // 0-based
  const [openDay, setOpenDay] = createSignal<string | null>(null);
  const feed = useFeed(() => props.projects ?? (props.project ? [props.project] : []));

  const byDay = createMemo(() => {
    const m = new Map<string, CalEntry[]>();
    for (const e of feed.entries()) m.set(e.day, [...(m.get(e.day) ?? []), e]);
    return m;
  });

  // Grid cells: leading blanks for the first weekday, then 1..daysInMonth.
  const cells = createMemo(() => {
    const y = year();
    const m = month();
    const lead = (new Date(y, m, 1).getDay() + 6) % 7; // week starts Monday
    const dim = new Date(y, m + 1, 0).getDate();
    const days: (string | null)[] = Array.from({ length: lead }, () => null);
    for (let d = 1; d <= dim; d++) {
      days.push(`${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
    }
    while (days.length % 7) days.push(null);
    return days;
  });

  const todayKey = dayKey(today.toISOString());
  const shift = (delta: number) => {
    const d = new Date(year(), month() + delta, 1);
    setYear(d.getFullYear());
    setMonth(d.getMonth());
  };
  const longDay = (d: string) =>
    new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
  const openEntries = () => (openDay() ? (byDay().get(openDay()!) ?? []) : []);
  const arrow = "grid h-9 w-9 place-items-center rounded-md transition-colors hover:bg-hover";

  return (
    <div class={feedClass}>
      <div class="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2.5">
        <div class="flex items-center">
          <button type="button" aria-label="Previous month" onClick={() => shift(-1)} class={arrow}>
            <ChevronLeftIcon class="h-4 w-4" />
          </button>
          <h2 class="min-w-40 text-center font-display text-lg font-semibold" aria-live="polite">
            {new Date(year(), month(), 1).toLocaleDateString(undefined, { month: "long", year: "numeric" })}
          </h2>
          <button type="button" aria-label="Next month" onClick={() => shift(1)} class={arrow}>
            <ChevronRightIcon class="h-4 w-4" />
          </button>
          <Show when={year() !== today.getFullYear() || month() !== today.getMonth()}>
            <button
              type="button"
              onClick={() => {
                setYear(today.getFullYear());
                setMonth(today.getMonth());
              }}
              class={`${secondaryButtonClass} ml-1`}
            >
              Today
            </button>
          </Show>
        </div>
        {feed.filters()}
      </div>

      <Show when={feed.ready()} fallback={<div class="flex justify-center py-16"><Spinner /></div>}>
        <div class="overflow-x-auto rounded-xl border border-border bg-surface shadow-sm">
          <div class="grid min-w-[640px] grid-cols-7 [&>*]:border-border">
            <For each={["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]}>
              {(d) => <div class="border-b px-2.5 py-2 text-sm font-semibold text-muted">{d}</div>}
            </For>
            <For each={cells()}>
              {(d, i) => {
                const edge = `${i() % 7 === 6 ? "" : "border-r"} ${i() >= cells().length - 7 ? "" : "border-b"}`;
                if (!d) return <div class={`min-h-28 bg-sunken ${edge}`} />;
                const items = () => byDay().get(d) ?? [];
                const show = () => (items().length > 4 ? 3 : 4);
                return (
                  <button
                    type="button"
                    disabled={items().length === 0}
                    aria-label={`${longDay(d)}, ${items().length} ${items().length === 1 ? "entry" : "entries"}`}
                    onClick={() => setOpenDay(d)}
                    class={`flex min-h-28 flex-col p-1.5 text-left transition-colors enabled:hover:bg-hover ${edge}`}
                  >
                    <span
                      class={`mb-1 grid h-6 min-w-6 place-items-center rounded-full px-1 text-sm tabular-nums ${
                        d === todayKey ? "bg-fg font-semibold text-bg" : items().length ? "font-medium" : "text-faint"
                      }`}
                    >
                      {Number(d.slice(8))}
                    </span>
                    <span class="flex w-full flex-col gap-0.5">
                      <For each={items().slice(0, show())}>
                        {(e) => (
                          <span
                            class="truncate rounded-sm px-1.5 py-0.5 text-xs font-medium"
                            style={{
                              "background-color": `color-mix(in oklab, ${e.color ?? KIND_COLOR[e.kind]} 15%, var(--surface))`,
                            }}
                          >
                            {e.title}
                          </span>
                        )}
                      </For>
                      <Show when={items().length > show()}>
                        <span class="px-1.5 text-xs font-semibold text-muted">{items().length - show()} more</span>
                      </Show>
                    </span>
                  </button>
                );
              }}
            </For>
          </div>
        </div>
      </Show>

      <Dialog.Root open={openDay() !== null} onOpenChange={(d) => !d.open && setOpenDay(null)}>
        <Portal>
          <Dialog.Backdrop class="fixed inset-0 z-50 bg-black/50" />
          <Dialog.Positioner class="fixed inset-0 z-50 grid place-items-center p-4">
            <Dialog.Content class="flex max-h-[75vh] w-full max-w-lg flex-col rounded-2xl border border-border bg-surface shadow-xl outline-none">
              <div class="flex items-center justify-between gap-3 px-5 pb-2 pt-4">
                <Dialog.Title class="font-display text-lg font-semibold">{openDay() && longDay(openDay()!)}</Dialog.Title>
                <Dialog.CloseTrigger
                  aria-label="Close"
                  class="grid h-9 w-9 place-items-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  <XIcon class="h-4 w-4" />
                </Dialog.CloseTrigger>
              </div>
              <ul class="min-h-0 overflow-y-auto px-2 pb-3">
                <For each={openEntries()}>
                  {(e) => (
                    <li onClick={() => setOpenDay(null)}>
                      <EntryRow entry={e} showProject={props.projects !== undefined} />
                    </li>
                  )}
                </For>
              </ul>
            </Dialog.Content>
          </Dialog.Positioner>
        </Portal>
      </Dialog.Root>
    </div>
  );
}

/** The column a feed sits in: the same edges as a page. */
export const feedClass = "mx-auto w-full max-w-[1120px] px-4 pb-16 sm:px-11";
