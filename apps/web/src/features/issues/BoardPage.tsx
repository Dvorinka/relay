import { useParams } from "@solidjs/router";
import {
  createResource,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { api } from "../../lib/api";
import { subscribe } from "../../lib/events";
import { confirmDestructive } from "../../components/Confirm";
import {
  inputClass,
  primaryButtonClass,
  SearchField,
  secondaryButtonClass,
  Segmented,
  Spinner,
} from "../../components/ui";
import { ProjectHead } from "../projects/ProjectHead";
import { PlusIcon, XIcon } from "../../components/icons";
import { Board } from "./Board";
import { NewIssueDialog } from "./NewIssueDialog";
import { TimelineFeed } from "./TimelineFeed";
import { Calendar } from "./Calendar";

// Standalone kanban page - the chat header's Board button lands here so the
// board gets the full window instead of a sheet. Named boards (saved views)
// persist active filters.
export default function BoardPage() {
  const params = useParams<{ projectId: string }>();
  const [project] = createResource(
    () => params.projectId,
    (id) => api.getProject(id),
  );
  const [boards, { refetch: refetchBoards }] = createResource(
    () => params.projectId,
    async (id) => (await api.listBoards(id)).boards,
  );
  const [labels] = createResource(
    () => params.projectId,
    async (id) => (await api.listLabels(id)).labels,
  );
  // Board configs have no dedicated event type yet - this only reconciles
  // after reconnects. (Board/Timeline/Calendar children listen themselves.)
  const unsubBoards = subscribe((e) => {
    if (e.type === "stream.resync") refetchBoards();
  });
  onCleanup(unsubBoards);
  const [activeBoard, setActiveBoard] = createSignal<string | null>(null);
  const [filterQ, setFilterQ] = createSignal("");
  const [filterLabel, setFilterLabel] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [adding, setAdding] = createSignal(false);
  // Board|Timeline|Calendar pick - persisted so the page reopens where it left.
  type ViewMode = "board" | "timeline" | "calendar";
  const [view, setView] = createSignal<ViewMode>(
    (["board", "timeline", "calendar"] as const).find(
      (v) => v === localStorage.getItem("relay.boardView"),
    ) ?? "board",
  );
  const setViewMode = (v: ViewMode) => {
    localStorage.setItem("relay.boardView", v);
    setView(v);
  };
  type GroupMode = "status" | "holder";
  const [groupBy, setGroupBy] = createSignal<GroupMode>(
    localStorage.getItem("relay.boardGroup") === "holder" ? "holder" : "status",
  );
  const setGroupMode = (g: GroupMode) => {
    localStorage.setItem("relay.boardGroup", g);
    setGroupBy(g);
  };
  let nameEl: HTMLInputElement | undefined;

  const activeFilters = (): Record<string, string> => {
    const out: Record<string, string> = {};
    if (filterQ().trim()) out.q = filterQ().trim();
    if (filterLabel()) out.label = filterLabel();
    return out;
  };

  const selectBoard = (id: string | null) => {
    setActiveBoard(id);
    const saved = boards()?.find((b) => b.id === id)?.filters as Record<string, unknown> | undefined;
    setFilterQ(typeof saved?.q === "string" ? saved.q : "");
    setFilterLabel(typeof saved?.label === "string" ? saved.label : "");
  };

  const saveBoard = async () => {
    const name = nameEl?.value.trim();
    if (!name) return;
    await api.createBoard(params.projectId, { name, filters: activeFilters() });
    if (nameEl) nameEl.value = "";
    setSaving(false);
    refetchBoards();
  };

  return (
    <div class="flex h-full min-h-0 flex-col">
      <ProjectHead projectId={params.projectId} project={project()} at="board" />
      <div class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-4 pt-4 sm:px-5">
        <Segmented
          label="How to show issues"
          value={view()}
          onChange={setViewMode}
          options={[
            { value: "board", label: "Board" },
            { value: "timeline", label: "Timeline" },
            { value: "calendar", label: "Calendar" },
          ]}
        />
        <Show when={view() === "board"}>
          <Segmented
            label="Group cards by"
            value={groupBy()}
            onChange={setGroupMode}
            options={[
              { value: "status", label: "By status" },
              { value: "holder", label: "By who has it" },
            ]}
          />
          <SearchField
            label="Filter issues"
            value={filterQ()}
            onInput={setFilterQ}
            class="w-40"
          />
          <Show when={(labels() ?? []).length > 0}>
            <select
              aria-label="Filter by label"
              value={filterLabel()}
              onChange={(e) => setFilterLabel(e.currentTarget.value)}
              class={`${inputClass} !h-9 !w-auto`}
            >
              <option value="">All labels</option>
              <For each={labels()}>
                {(l) => <option value={l.id}>{l.name}</option>}
              </For>
            </select>
          </Show>
          <div class="flex min-w-0 flex-wrap items-center gap-1">
            <Show when={(boards() ?? []).length > 0}>
              <For each={[{ id: null as string | null, name: "Everything" }, ...(boards() ?? [])]}>
                {(b) => (
                  <span
                    class={`group inline-flex h-8 items-center rounded-md text-base font-medium transition-colors ${
                      activeBoard() === b.id ? "bg-surface-2 text-fg" : "text-muted hover:text-fg"
                    }`}
                  >
                    <button
                      type="button"
                      aria-pressed={activeBoard() === b.id}
                      onClick={() => selectBoard(b.id)}
                      class="h-full rounded-md px-2.5"
                    >
                      {b.name}
                    </button>
                    <Show when={b.id && activeBoard() === b.id}>
                      <button
                        type="button"
                        aria-label={`Delete board ${b.name}`}
                        onClick={async () => {
                          if (
                            !(await confirmDestructive({
                              title: "Delete board",
                              body: `Delete the "${b.name}" view? Issues are unaffected.`,
                            }))
                          )
                            return;
                          await api.deleteBoard(params.projectId, b.id!);
                          selectBoard(null);
                          refetchBoards();
                        }}
                        class="mr-1.5 rounded p-0.5 text-faint hover:text-bad"
                      >
                        <XIcon class="h-3 w-3" />
                      </button>
                    </Show>
                  </span>
                )}
              </For>
            </Show>
            <Show
              when={saving()}
              fallback={
                <button
                  type="button"
                  onClick={() => {
                    setSaving(true);
                    queueMicrotask(() => nameEl?.focus());
                  }}
                  class="flex h-8 items-center gap-1 rounded-md px-2 text-base text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  <PlusIcon class="h-3.5 w-3.5" />
                  Named board
                </button>
              }
            >
              <form
                class="inline-flex items-center gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveBoard();
                }}
              >
                <input
                  ref={(el) => (nameEl = el)}
                  placeholder="Board name"
                  aria-label="Board name"
                  class={`${inputClass} !h-8 !w-40`}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setSaving(false);
                  }}
                />
                <button type="submit" class={`${secondaryButtonClass} !h-8`}>Save</button>
              </form>
            </Show>
          </div>
        </Show>
        <button
          type="button"
          onClick={() => setAdding(true)}
          class={`${primaryButtonClass} ml-auto`}
        >
          New issue
        </button>
      </div>
      <div class="flex min-h-0 flex-1 flex-col">
        <Show
          when={project()}
          fallback={
            <div class="flex flex-1 items-center justify-center">
              <Spinner class="h-4 w-4" />
            </div>
          }
        >
          {(p) => (
            <Switch
              fallback={
                <Board
                  project={p()}
                  filters={activeFilters()}
                  groupBy={groupBy()}
                />
              }
            >
              <Match when={view() === "timeline"}>
                <div class="min-h-0 flex-1 overflow-y-auto pt-5">
                  <TimelineFeed project={p()} />
                </div>
              </Match>
              <Match when={view() === "calendar"}>
                <div class="min-h-0 flex-1 overflow-y-auto pt-5">
                  <Calendar project={p()} />
                </div>
              </Match>
            </Switch>
          )}
        </Show>
      </div>
      <Show when={project()}>
        {(p) => <NewIssueDialog project={p()} open={adding()} onOpenChange={setAdding} />}
      </Show>
    </div>
  );
}
