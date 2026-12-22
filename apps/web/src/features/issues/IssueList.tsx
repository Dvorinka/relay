import type { Issue, Project, SavedFilter, StatusDef } from "@relay/api-client";
import { A, useNavigate } from "@solidjs/router";
import {
  createMemo,
  createResource,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { XIcon } from "../../components/icons";
import { Face, Baton } from "../../components/glyphs";
import {
  Empty,
  listClass,
  primaryButtonClass,
  SearchField,
  Segmented,
  Spinner,
} from "../../components/ui";
import { useBaton } from "../projects/ProjectHead";
import { api } from "../../lib/api";
import { confirmDestructive } from "../../components/Confirm";
import { subscribe } from "../../lib/events";
import { useSession } from "../../stores/session";
import { useUnreadByIssue } from "../../stores/unread";
import {
  isClosed,
  GitHubBadge,
  LabelChip,
  PRIORITY_LABEL,
  PriorityGlyph,
  statusDefs,
  statusLabel,
  StatusDot,
} from "./meta";
import { NewIssueDialog } from "./NewIssueDialog";

type Chip = "all" | "open" | "mine" | "done";

const CHIPS: { value: Chip; label: string }[] = [
  { value: "all", label: "All" },
  { value: "open", label: "Open" },
  { value: "mine", label: "Mine" },
  { value: "done", label: "Done" },
];

function IssueRow(props: {
  projectId: string;
  project: Project;
  issue: Issue;
  selected: boolean;
  onHover: () => void;
  defs: StatusDef[];
}) {
  const i = () => props.issue;
  const baton = useBaton();
  const unreadByIssue = useUnreadByIssue();
  const unread = () => unreadByIssue().get(i().id) ?? 0;
  return (
    <li>
      <A
        href={`/app/p/${props.projectId}/i/${i().id}`}
        onMouseEnter={props.onHover}
        class={`flex items-center gap-3 px-4 py-3 text-md transition-colors ${
          props.selected ? "bg-hover" : ""
        }`}
        data-selected={props.selected || undefined}
      >
        <Baton state={baton(i(), props.project)} class="h-4.5 w-4.5" />
        <span class="w-14 shrink-0 text-sm tabular-nums text-muted">{i().key}</span>
        <span class="min-w-0 flex-1 truncate font-medium">{i().title}</span>
        <Show when={unread() > 0}>
          <span
            title={`${unread()} unread`}
            class="shrink-0 rounded-full bg-fg px-1.5 text-xs font-semibold leading-5 tabular-nums text-bg"
          >
            {unread() > 99 ? "99+" : unread()}
          </span>
        </Show>
        <span class="max-sm:hidden"><GitHubBadge issue={i()} /></span>
        <span class="hidden shrink-0 gap-1 lg:flex">
          <For each={i().labels.slice(0, 3)}>{(l) => <LabelChip label={l} />}</For>
        </span>
        <span class="hidden w-20 shrink-0 items-center gap-1.5 text-sm text-muted md:flex">
          <Show when={i().priority !== "none"}>
            <PriorityGlyph priority={i().priority} />
            {PRIORITY_LABEL[i().priority]}
          </Show>
        </span>
        <span class="hidden w-28 shrink-0 items-center gap-1.5 text-sm text-muted sm:flex">
          <StatusDot status={i().status} defs={props.defs} />
          <span class="truncate">{statusLabel(i().status, props.defs)}</span>
        </span>
        <span class="flex w-7 shrink-0 justify-end">
          <Show when={i().assignee}>
            {(a) => (
              <span title={a().name}>
                <Face name={a().name} agent={a().kind === "agent"} avatar={a().avatar_url} size={24} />
              </span>
            )}
          </Show>
        </span>
      </A>
    </li>
  );
}

// IssueSection renders one labelled group (Local or GitHub) inside the list.
// The small glyph carries a custom Tip explaining what the section is.
function IssueSection(props: {
  label: string;
  hint: string;
  issues: Issue[];
  filtered: Issue[];
  project: Project;
  projectId: string;
  defs: StatusDef[];
  selectedId: string | undefined;
  onHover: (idx: number) => void;
}) {
  return (
    <Show when={props.issues.length > 0}>
      <h2 class="mb-2 mt-7 flex items-baseline gap-2.5 text-lg font-semibold first:mt-0">
        {props.label}
        <span class="font-sans text-base font-normal tabular-nums text-muted">{props.issues.length}</span>
        <span class="min-w-0 truncate font-sans text-sm font-normal text-muted max-sm:hidden">{props.hint}</span>
      </h2>
      <ul class={listClass}>
        <For each={props.issues}>
          {(i) => (
            <IssueRow
              projectId={props.projectId}
              project={props.project}
              issue={i}
              selected={i.id === props.selectedId}
              onHover={() =>
                props.onHover(props.filtered.findIndex((x) => x.id === i.id))
              }
              defs={props.defs}
            />
          )}
        </For>
      </ul>
    </Show>
  );
}

export function IssueList(props: { project: Project }) {
  const session = useSession();
  const navigate = useNavigate();
  const [chip, setChip] = createSignal<Chip>("all");
  const [q, setQ] = createSignal("");
  const [selIdx, setSelIdx] = createSignal(0);
  const [dialogOpen, setDialogOpen] = createSignal(false);
  let listEl: HTMLDivElement | undefined;

  const defs = () => statusDefs(props.project);

  const [issues, { refetch }] = createResource(
    () => props.project.id,
    async (id) => (await api.listIssues(id)).issues,
  );

  const [savedFilters, { refetch: refetchSaved }] = createResource(
    () => props.project.id,
    async (id) => (await api.listSavedFilters(id)).filters,
  );
  const [savingView, setSavingView] = createSignal(false);
  let filterNameEl: HTMLInputElement | undefined;

  const applySaved = (f: SavedFilter) => {
    const fl = f.filters as { chip?: Chip; q?: string };
    if (fl.chip === "all" || fl.chip === "open" || fl.chip === "mine" || fl.chip === "done") {
      setChip(fl.chip);
    }
    if (typeof fl.q === "string") {
      setQ(fl.q);
    }
    setSelIdx(0);
  };

  const saveView = async () => {
    const name = filterNameEl?.value.trim();
    if (!name) {
      return;
    }
    await api.createSavedFilter(props.project.id, {
      name,
      filters: { chip: chip(), q: q() },
    });
    if (filterNameEl) filterNameEl.value = "";
    setSavingView(false);
    refetchSaved();
  };

  const unsub = subscribe((e) => {
    if (e.type === "stream.resync") {
      refetch();
      return;
    }
    if (e.project_id === props.project.id && e.type.startsWith("issue.")) {
      refetch();
    }
  });
  onCleanup(unsub);

  const filtered = createMemo(() => {
    const me = session.user()?.id;
    const needle = q().trim().toLowerCase();
    return (issues() ?? []).filter((i) => {
      // GitHub PRs are mirrored as issues (github.kind="pr") but are pull
      // requests, not issues — they live under the Pull requests view.
      if (i.github?.kind === "pr") {
        return false;
      }
      switch (chip()) {
        case "open":
          if (isClosed(i.status, defs())) {
            return false;
          }
          break;
        case "mine":
          if (i.assignee?.id !== me) {
            return false;
          }
          break;
        case "done":
          if (!isClosed(i.status, defs())) {
            return false;
          }
          break;
        default:
          break;
      }
      return needle === "" || i.title.toLowerCase().includes(needle);
    });
  });

  // Two sections: issues authored in Relay vs issues mirrored from the
  // linked GitHub repository. Selection stays one flat list for j/k nav.
  const localIssues = createMemo(() =>
    filtered().filter((i) => i.github === undefined),
  );
  const ghIssues = createMemo(() =>
    filtered().filter((i) => i.github?.kind === "issue"),
  );
  const selectedId = () => filtered()[selIdx()]?.id;

  function scrollSelectedIntoView() {
    listEl
      ?.querySelector("[data-selected]")
      ?.scrollIntoView({ block: "nearest" });
  }

  function onKey(e: KeyboardEvent) {
    if (
      e.defaultPrevented ||
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      dialogOpen()
    ) {
      return;
    }
    const el = e.target;
    if (
      el instanceof HTMLElement &&
      el.closest("input, textarea, select, button, a, [contenteditable]")
    ) {
      return;
    }
    const list = filtered();
    if (e.key === "j" || e.key === "ArrowDown") {
      e.preventDefault();
      setSelIdx((i) => Math.min(i + 1, list.length - 1));
      scrollSelectedIntoView();
    } else if (e.key === "k" || e.key === "ArrowUp") {
      e.preventDefault();
      setSelIdx((i) => Math.max(i - 1, 0));
      scrollSelectedIntoView();
    } else if (e.key === "Enter") {
      const issue = list[selIdx()];
      if (issue) {
        navigate(`/app/p/${props.project.id}/i/${issue.id}`);
      }
    } else if (e.key === "c") {
      e.preventDefault();
      setDialogOpen(true);
    }
  }

  onMount(() => document.addEventListener("keydown", onKey));
  onCleanup(() => document.removeEventListener("keydown", onKey));

  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <div class="flex shrink-0 flex-wrap items-center gap-2 px-4 pb-4 pt-5 sm:px-6">
        <Segmented
          label="Which issues"
          value={chip()}
          onChange={(c) => {
            setChip(c);
            setSelIdx(0);
          }}
          options={CHIPS}
        />
        <SearchField
          label="Find by title"
          value={q()}
          onInput={(v) => {
            setQ(v);
            setSelIdx(0);
          }}
          class="w-full sm:w-52"
        />
        <For each={savedFilters() ?? []}>
          {(f) => (
            <span class="inline-flex h-8 items-center gap-0.5 rounded-md border border-border bg-surface pl-3 pr-1.5 text-base font-medium">
              <button
                type="button"
                onClick={() => applySaved(f)}
                class="py-0.5 text-muted transition-colors hover:text-fg"
              >
                {f.name}
              </button>
              <button
                type="button"
                aria-label={`Delete filter ${f.name}`}
                onClick={async () => {
                  if (
                    !(await confirmDestructive({
                      title: "Delete saved view",
                      body: `Delete "${f.name}"?`,
                    }))
                  )
                    return;
                  await api.deleteSavedFilter(props.project.id, f.id);
                  refetchSaved();
                }}
                class="rounded p-0.5 text-muted/60 transition-colors hover:text-fg"
              >
                <XIcon class="h-3 w-3" />
              </button>
            </span>
          )}
        </For>
        <div class="flex-1" />
        <Show
          when={savingView()}
          fallback={
            <button
              type="button"
              title="Keeps this filter and search as one click"
              onClick={() => {
                setSavingView(true);
                queueMicrotask(() => filterNameEl?.focus());
              }}
              class="h-9 rounded-md px-2.5 text-base font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              Save this view
            </button>
          }
        >
          <span class="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-surface pl-2">
            <input
              ref={(el) => (filterNameEl = el)}
              placeholder="View name"
              aria-label="Saved view name"
              class="w-28 bg-transparent text-base outline-none placeholder:text-muted/60"
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveView();
                if (e.key === "Escape") setSavingView(false);
              }}
            />
            <button
              type="button"
              onClick={() => void saveView()}
              class="h-full px-2 text-sm text-fg transition-colors hover:text-fg"
            >
              Save
            </button>
            <button
              type="button"
              aria-label="Cancel"
              onClick={() => setSavingView(false)}
              class="h-full px-1.5 text-muted/60 transition-colors hover:text-fg"
            >
              <XIcon class="h-3 w-3" />
            </button>
          </span>
        </Show>
        <button type="button" onClick={() => setDialogOpen(true)} class={primaryButtonClass}>
          New issue
        </button>
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto px-4 pb-10 sm:px-6">
        <Show
          when={issues.state === "ready"}
          fallback={
            <div class="flex justify-center py-10">
              <Show when={issues.state === "errored"} fallback={<Spinner />}>
                <p class="text-base text-muted">Could not load issues</p>
              </Show>
            </div>
          }
        >
          <div
            ref={(el) => {
              listEl = el;
            }}
          >
            <IssueSection
              label="In Relay"
              hint="These exist only here"
              issues={localIssues()}
              filtered={filtered()}
              project={props.project}
              projectId={props.project.id}
              defs={defs()}
              selectedId={selectedId()}
              onHover={(i) => setSelIdx(i)}
            />
            <IssueSection
              label="On GitHub"
              hint="Kept in step with the linked repository"
              issues={ghIssues()}
              filtered={filtered()}
              project={props.project}
              projectId={props.project.id}
              defs={defs()}
              selectedId={selectedId()}
              onHover={(i) => setSelIdx(i)}
            />
            <Show when={filtered().length === 0}>
              <Empty
                title={(issues() ?? []).length === 0 ? "No issues yet" : "Nothing matches"}
                note={(issues() ?? []).length === 0 ? "Write down the first piece of work. You can hand it to a person or an agent." : undefined}
              />
            </Show>
          </div>
          <p class="mt-2 text-sm text-faint max-sm:hidden">
            Arrow keys move, Enter opens, C starts a new issue.
          </p>
        </Show>
      </div>

      <NewIssueDialog
        project={props.project}
        open={dialogOpen()}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) {
            void refetch();
          }
        }}
      />
    </div>
  );
}
