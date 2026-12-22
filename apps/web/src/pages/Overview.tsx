import { A } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import type { ActivityIssue, Project } from "@relay/api-client";
import { api } from "../lib/api";
import { subscribe } from "../lib/events";
import { ProjectTile } from "../components/glyphs";
import {
  Empty,
  FullPageSpinner,
  inputClass,
  listClass,
  PageHead,
  SearchField,
  Segmented,
} from "../components/ui";
import { ChevronDownIcon, GitPullRequestIcon } from "../components/icons";
import { useProjects } from "../stores/projects";
import { useSession } from "../stores/session";
import { activeWorkspace } from "../stores/workspace";
import { statusDefs, StatusDot, statusLabel } from "../features/issues/meta";
import { Calendar } from "../features/issues/Calendar";
import { TimelineFeed } from "../features/issues/TimelineFeed";
import { timeAgo } from "../lib/time";

type Kind = "all" | "issue" | "pr";
type View = "list" | "calendar" | "timeline";

// Custom project picker — searchable, shows the project color dot, closes on
// outside click and Escape. Replaces the bare <select>.
function ProjectPicker(props: {
  projects: Project[];
  value: string;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = createSignal(false);
  const [q, setQ] = createSignal("");
  let wrap: HTMLDivElement | undefined;
  let input: HTMLInputElement | undefined;

  const selected = () => props.projects.find((p) => p.id === props.value);
  const shown = () => {
    const needle = q().trim().toLowerCase();
    if (!needle) return props.projects;
    return props.projects.filter(
      (p) =>
        p.name.toLowerCase().includes(needle) ||
        p.key.toLowerCase().includes(needle),
    );
  };
  const pick = (id: string) => {
    props.onChange(id);
    setOpen(false);
    setQ("");
  };

  createEffect(() => {
    if (!open()) return;
    const onDoc = (e: MouseEvent) => {
      if (wrap && !wrap.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    input?.focus();
    onCleanup(() => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    });
  });

  return (
    <div ref={(el) => (wrap = el)} class="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open()}
        onClick={() => setOpen(!open())}
        class={`${inputClass} !w-auto flex items-center gap-1.5 pr-6`}
      >
        <Show when={selected()}>{(p) => <ProjectTile project={p()} size={18} />}</Show>
        <span class="max-w-40 truncate">
          {selected()?.name ?? "All projects"}
        </span>
        <ChevronDownIcon class="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
      </button>
      <Show when={open()}>
        <div class="absolute left-0 top-full z-30 mt-1 w-60 overflow-hidden rounded-lg border border-border bg-surface shadow-xl">
          <div class="border-b border-border p-1.5">
            <input
              ref={(el) => (input = el)}
              type="search"
              value={q()}
              onInput={(e) => setQ(e.currentTarget.value)}
              placeholder="Search projects"
              aria-label="Search projects"
              class={inputClass}
            />
          </div>
          <ul role="listbox" class="max-h-64 overflow-y-auto py-1">
            <li>
              <button
                type="button"
                role="option"
                aria-selected={props.value === ""}
                onClick={() => pick("")}
                class={`w-full px-3 py-1.5 text-left text-base transition-colors hover:bg-hover ${
                  props.value === "" ? "font-medium text-fg" : ""
                }`}
              >
                All projects
              </button>
            </li>
            <For
              each={shown()}
              fallback={
                <li class="px-3 py-2 text-sm text-muted">No matches</li>
              }
            >
              {(p) => (
                <li>
                  <button
                    type="button"
                    role="option"
                    aria-selected={props.value === p.id}
                    onClick={() => pick(p.id)}
                    class={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-base transition-colors hover:bg-hover ${
                      props.value === p.id ? "font-medium text-fg" : ""
                    }`}
                  >
                    <ProjectTile project={p} size={18} />
                    <span class="min-w-0 flex-1 truncate">{p.name}</span>
                    <span class="shrink-0 tabular-nums text-xs text-muted">
                      {p.key}
                    </span>
                  </button>
                </li>
              )}
            </For>
          </ul>
        </div>
      </Show>
    </div>
  );
}

// Every open issue and linked pull request across the caller's projects.
// myActivity is
// one aggregate call for the list; the calendar view fans out per project
// so it can also show commits, reviews and repo events.
export default function Overview() {
  const projects = useProjects();
  const session = useSession();
  const [activity, { refetch }] = createResource(() => api.myActivity());
  const [query, setQuery] = createSignal("");
  const [kind, setKind] = createSignal<Kind>("all");
  const [proj, setProj] = createSignal("");
  const [view, setView] = createSignal<View>(
    (localStorage.getItem("relay.overviewView") as View) || "list",
  );
  const pickView = (v: View) => {
    setView(v);
    localStorage.setItem("relay.overviewView", v);
  };

  const active = activeWorkspace(session.workspaces);
  const wsProjects = createMemo(() =>
    (projects.sorted() ?? []).filter(
      (p) => !active() || p.workspace_id === active()!.id,
    ),
  );

  const unsub = subscribe((e) => {
    if (
      e.type.startsWith("issue.") ||
      e.type.startsWith("review.") ||
      e.type === "stream.resync"
    ) {
      void refetch();
    }
  });
  onCleanup(unsub);

  const shown = (): ActivityIssue[] => {
    const a = activity();
    if (!a) return [];
    const q = query().trim().toLowerCase();
    const all =
      kind() === "issue" ? a.open_issues
      : kind() === "pr" ? a.open_prs
      : [...a.open_prs, ...a.open_issues].sort(
          (x, y) => Date.parse(y.updated_at) - Date.parse(x.updated_at),
        );
    return all.filter(
      (i) =>
        (!proj() || i.project_id === proj()) &&
        (!q ||
          i.title.toLowerCase().includes(q) ||
          i.key.toLowerCase().includes(q) ||
          i.project_name.toLowerCase().includes(q)),
    );
  };

  const project = (id: string) => projects.projects()?.find((p) => p.id === id);
  const items = createMemo(shown);

  return (
    <div class="flex h-full flex-col">
      <div class="mx-auto w-full max-w-[1120px] shrink-0 px-4 pt-7 sm:px-11 sm:pt-10">
        <PageHead title="Work" note="Everything open, in all of your projects.">
          <Segmented
            label="How to show it"
            value={view()}
            onChange={pickView}
            options={[
              { value: "list", label: "List" },
              { value: "calendar", label: "Calendar" },
              { value: "timeline", label: "Timeline" },
            ]}
          />
        </PageHead>
        <Show when={view() === "list"}>
          <div class="mb-5 flex flex-wrap items-center gap-2.5">
            <SearchField label="Find by title or key" value={query()} onInput={setQuery} class="w-full sm:w-60" />
            <Segmented
              label="What to show"
              value={kind()}
              onChange={setKind}
              options={[
                { value: "all", label: "All" },
                { value: "issue", label: "Issues", count: activity()?.open_issues.length },
                { value: "pr", label: "Pull requests", count: activity()?.open_prs.length },
              ]}
            />
            <ProjectPicker projects={wsProjects()} value={proj()} onChange={setProj} />
          </div>
        </Show>
      </div>
      <Switch>
        <Match when={view() === "calendar"}>
          <Calendar projects={wsProjects()} />
        </Match>
        <Match when={view() === "timeline"}>
          <TimelineFeed projects={wsProjects()} />
        </Match>
        <Match when={view() === "list"}>
          <div class="mx-auto w-full max-w-[1120px] px-4 pb-16 sm:px-11">
            <Show when={activity.state === "ready" || activity.latest} fallback={<div class="flex justify-center py-16"><FullPageSpinner /></div>}>
              <Show
                when={items().length > 0}
                fallback={
                  <Empty
                    title={query() || proj() ? "Nothing matches" : "Nothing open"}
                    note={query() || proj() ? undefined : "Open issues and pull requests from every project gather here."}
                  />
                }
              >
                <ul class={listClass}>
                  <For each={items()}>
                    {(i) => (
                      <li>
                        <A
                          href={`/app/p/${i.project_id}/i/${i.id}`}
                          class="flex items-center gap-3.5 px-4 py-3 transition-colors hover:bg-hover"
                        >
                          <Show when={project(i.project_id)} fallback={<span class="w-6" />}>
                            {(p) => <ProjectTile project={p()} size={24} />}
                          </Show>
                          <span class="w-16 shrink-0 truncate text-sm tabular-nums text-muted max-sm:hidden">{i.key}</span>
                          <Show when={i.github_kind === "pr"}>
                            <GitPullRequestIcon class="h-4 w-4 shrink-0 text-good" />
                          </Show>
                          <span class="min-w-0 flex-1 truncate text-md font-medium">{i.title}</span>
                          <span class="hidden w-28 shrink-0 truncate text-sm text-muted lg:block">{i.project_name}</span>
                          <span class="flex shrink-0 items-center gap-1.5 text-sm text-muted sm:w-28">
                            <StatusDot status={i.status} defs={statusDefs(project(i.project_id))} />
                            <span class="truncate max-sm:sr-only">{statusLabel(i.status, statusDefs(project(i.project_id)))}</span>
                          </span>
                          <span class="w-16 shrink-0 text-right text-sm text-muted">{timeAgo(i.updated_at)}</span>
                        </A>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </Show>
          </div>
        </Match>
      </Switch>
    </div>
  );
}
