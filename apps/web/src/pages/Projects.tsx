import { A } from "@solidjs/router";
import {
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import type { Project } from "@relay/api-client";
import { subscribe } from "../lib/events";
import { Baton, ProjectTile, tileColor } from "../components/glyphs";
import {
  Empty,
  FullPageSpinner,
  PageHead,
  pageClass,
  primaryButtonClass,
  SearchField,
} from "../components/ui";
import { Select } from "../components/Select";
import { GripIcon } from "../components/icons";
import { timeAgo } from "../lib/time";
import {
  setProjectOrder,
  setProjectSort,
  useProjects,
  useProjectSort,
  type ProjectSort,
} from "../stores/projects";
import { startNewProject } from "../stores/nav";
import { useTurn } from "../stores/turn";
import { useUnread } from "../stores/unread";

export default function Projects() {
  const projects = useProjects();
  const { unread } = useUnread();
  const { turn } = useTurn();
  const { projectSort } = useProjectSort();
  const [query, setQuery] = createSignal("");
  const [dragId, setDragId] = createSignal<string | null>(null);
  // Counts and last activity move live, debounced so a busy channel doesn't
  // hammer the endpoint. Pull-to-refresh (phones) hits the same path.
  onMount(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const bump = () => {
      clearTimeout(t);
      // last_activity_at moves too — the activity sort reorders live
      t = setTimeout(() => {
        void projects.refresh();
      }, 600);
    };
    const unsub = subscribe((e) => {
      if (
        e.type.startsWith("message.") ||
        e.type.startsWith("issue.") ||
        e.type.startsWith("review.") ||
        e.type === "stream.resync"
      ) {
        bump();
      }
    });
    const onPull = () => {
      void projects.refresh();
    };
    window.addEventListener("relay:refresh", onPull);
    onCleanup(() => {
      unsub();
      clearTimeout(t);
      window.removeEventListener("relay:refresh", onPull);
    });
  });

  const rows = () => {
    const q = query().trim().toLowerCase();
    const list = projects.sorted();
    if (!q) return list;
    return list.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.key.toLowerCase().includes(q) ||
        (p.description ?? "").toLowerCase().includes(q),
    );
  };

  // Manual ordering: drag a card's handle over another card to re-slot it.
  // The order array covers every project — a filtered view disables drag so
  // hidden rows can't corrupt the sequence.
  const dragging = () => dragId() !== null;
  const startDrag = (e: PointerEvent, id: string) => {
    e.preventDefault();
    setDragId(id);
    let order = projects.sorted().map((p) => p.id);
    const move = (ev: PointerEvent) => {
      const over = document
        .elementFromPoint(ev.clientX, ev.clientY)
        ?.closest("[data-pid]")
        ?.getAttribute("data-pid");
      if (!over || over === id) return;
      const from = order.indexOf(id);
      const to = order.indexOf(over);
      if (from < 0 || to < 0) return;
      order = [...order];
      order.splice(to, 0, order.splice(from, 1)[0]!);
      setProjectOrder(order);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setDragId(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  return (
    <Show when={!projects.loading()} fallback={<FullPageSpinner />}>
      <div class={pageClass}>
        <PageHead title="Projects" note="Each one holds its chat, its board and the agents that work in it.">
          <button type="button" onClick={startNewProject} class={primaryButtonClass}>
            New project
          </button>
        </PageHead>
        <Show
          when={(projects.projects() ?? []).length > 0}
          fallback={<Empty title="No projects yet" note="Start one and invite an agent into it." />}
        >
          <div class="mb-5 flex flex-wrap items-center gap-2.5">
            <SearchField label="Search projects" value={query()} onInput={setQuery} class="w-full sm:w-64" />
            <Select
              value={projectSort()}
              onChange={(v) => setProjectSort(v as ProjectSort)}
              ariaLabel="Sort projects"
              options={[
                { value: "activity", label: "Active first" },
                { value: "name", label: "By name" },
                { value: "manual", label: "My own order" },
              ]}
            />
            <Show when={projectSort() === "manual"}>
              <p class="text-base text-muted">Drag a card by its handle. The sidebar follows.</p>
            </Show>
          </div>
          <Show when={rows().length > 0} fallback={<Empty title="Nothing matches" />}>
            <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <For each={rows()}>
                {(p) => (
                  <ProjectCard
                    project={p}
                    unread={unread()[p.id] ?? 0}
                    waiting={turn().filter((t) => t.projectId === p.id).length}
                    manual={projectSort() === "manual" && !query()}
                    dragging={dragging() && dragId() === p.id}
                    onDragStart={(e) => startDrag(e, p.id)}
                  />
                )}
              </For>
            </div>
          </Show>
        </Show>
      </div>
    </Show>
  );
}

function ProjectCard(props: {
  project: Project;
  unread: number;
  waiting: number;
  manual: boolean;
  dragging: boolean;
  onDragStart: (e: PointerEvent) => void;
}) {
  const p = () => props.project;
  const count = (n: number | undefined, one: string, many: string) =>
    n ? `${n} ${n === 1 ? one : many}` : "";
  const open = () =>
    [
      count(p().open_issues, "open issue", "open issues"),
      count(p().open_prs, "pull request", "pull requests"),
    ]
      .filter(Boolean)
      .join(", ");
  return (
    <div
      data-pid={p().id}
      class={`relative overflow-hidden rounded-2xl bg-surface shadow-sm ring-1 transition-shadow hover:shadow-md ${
        props.waiting ? "ring-turn" : "ring-border"
      } ${props.dragging ? "opacity-50" : ""}`}
    >
      <A href={`/app/p/${p().id}`} class="flex h-full flex-col rounded-2xl">
        <span
          class="flex items-center gap-3 px-5 py-4"
          style={{ "background-color": `color-mix(in oklab, ${tileColor(p())} 12%, var(--surface))` }}
        >
          <ProjectTile project={p()} size={38} />
          <span class={`min-w-0 flex-1 truncate font-display text-lg font-semibold ${props.manual ? "pr-7" : ""}`}>
            {p().name}
          </span>
        </span>
        <span class="flex flex-1 flex-col px-5 pb-4 pt-3.5">
          <span class="line-clamp-2 min-h-[2lh] text-md text-muted">{p().description}</span>
          <span class="mt-3 flex items-center gap-2 text-base">
            <Show
              when={props.waiting > 0}
              fallback={<span class="min-w-0 truncate">{open() || "Nothing open"}</span>}
            >
              <Baton state="yours" decorative class="h-5 w-5" />
              <span class="min-w-0 truncate font-semibold">
                {props.waiting} waiting on you
              </span>
            </Show>
            <Show when={props.unread > 0}>
              <span class="ml-auto shrink-0 rounded-full bg-fg px-2 text-sm font-semibold leading-6 tabular-nums text-bg">
                {props.unread > 99 ? "99+" : props.unread}
                <span class="sr-only"> unread</span>
              </span>
            </Show>
          </span>
          <span class="mt-1 text-sm text-muted">
            {p().last_activity_at ? `Active ${timeAgo(p().last_activity_at!)}` : "No activity yet"}
          </span>
        </span>
      </A>
      <Show when={props.manual}>
        <button
          type="button"
          aria-label={`Move ${p().name}`}
          title="Drag to reorder"
          onPointerDown={(e) => props.onDragStart(e)}
          class="absolute right-3 top-5 cursor-grab touch-none rounded-md p-1.5 text-faint transition-colors hover:text-fg"
        >
          <GripIcon class="h-4 w-4" />
        </button>
      </Show>
    </div>
  );
}
