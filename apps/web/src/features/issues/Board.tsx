import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { subscribe } from "../../lib/events";
import { A } from "@solidjs/router";
import { api } from "../../lib/api";
import { confirmDestructive } from "../../components/Confirm";
import { inputClass, secondaryButtonClass } from "../../components/ui";
import type { Issue, IssueStatus, Project, Todo } from "@relay/api-client";
import { Baton, Face, type BatonState } from "../../components/glyphs";
import { ChevronDownIcon, XIcon } from "../../components/icons";
import { useSession } from "../../stores/session";
import { useBaton } from "../projects/ProjectHead";
import { GitHubBadge, isClosed, LabelChip, PRIORITY_LABEL, PriorityGlyph, statusDefs, StatusDot } from "./meta";

type Column = {
  id: string;
  label: string;
  slim?: boolean;
  highlight?: boolean;
  closed?: boolean;
  baton?: BatonState;
  statusColor?: string;
  has: (issue: Issue) => boolean;
  drop: (issue: Issue) => Promise<void>;
};

// Columns come from the project's lanes ("status") or from who holds each open
// issue ("holder"): you, each project agent, each workspace member, nobody, done.
export function Board(props: {
  project: Project;
  filters?: Record<string, string>;
  groupBy?: "status" | "holder";
}) {
  const session = useSession();
  const groupBy = () => props.groupBy ?? "status";
  // Named boards carry filters; the default board lists everything.
  const [issues, { refetch }] = createResource(
    () => [props.project.id, JSON.stringify(props.filters ?? {})] as const,
    async ([id, fj]) =>
      (
        await api.listIssues(
          id,
          JSON.parse(fj) as {
            status?: string;
            assignee?: string;
            label?: string;
            q?: string;
          },
        )
      ).issues,
  );
  const [todos, { refetch: refetchTodos }] = createResource(
    () => props.project.id,
    async (id) => (await api.listTodos(id)).todos,
  );
  const [agents] = createResource(
    () => (groupBy() === "holder" ? props.project.id : null),
    async (id) => (await api.listProjectAgents(id)).agents,
  );
  const [members] = createResource(
    () => (groupBy() === "holder" ? props.project.workspace_id : null),
    async (ws) => (await api.listWorkspaceMembers(ws)).members,
  );

  const unsub = subscribe((e) => {
    if (e.type === "stream.resync") {
      refetch();
      refetchTodos();
      return;
    }
    if (e.project_id !== props.project.id) return;
    if (e.type.startsWith("issue.")) refetch();
    if (e.type === "todo.changed") refetchTodos();
  });
  onCleanup(unsub);

  const move = async (issue: Issue, status: IssueStatus) => {
    if (issue.status === status) return;
    await api.updateIssue(issue.id, { status });
    void refetch();
  };

  const assignHolder = async (issue: Issue, patch: { assignee_id: string | null; agent_id: string | null }) => {
    const curId = issue.assignee?.id ?? null;
    const curKind = issue.assignee?.kind ?? null;
    if (patch.assignee_id && curKind === "user" && curId === patch.assignee_id) return;
    if (patch.agent_id && curKind === "agent" && curId === patch.agent_id) return;
    if (!patch.assignee_id && !patch.agent_id && !issue.assignee) return;
    await api.updateIssue(issue.id, patch);
    void refetch();
  };

  const baton = useBaton();
  const defs = () => statusDefs(props.project);
  const doneLaneId = () => defs().find((d) => d.closed)?.id ?? "done";
  const [over, setOver] = createSignal<string | null>(null);

  const columns = (): Column[] => {
    if (groupBy() === "status") {
      return defs().map((def) => ({
        id: def.id,
        label: def.label,
        closed: def.closed,
        statusColor: def.id,
        has: (i) => i.status === def.id,
        drop: (i) => move(i, def.id),
      }));
    }
    const me = session.user();
    const list = issues() ?? [];
    const open = (i: Issue) => !isClosed(i.status, defs());
    const agentList = agents.latest ?? [];
    const memberList = (members.latest ?? []).filter((m) => m.user.id !== me?.id);
    const cols: Column[] = [
      {
        id: "you",
        label: "With you",
        highlight: true,
        baton: "yours",
        has: (i) =>
          open(i) &&
          (baton(i, props.project) === "yours" ||
            (!!me && i.assignee?.kind === "user" && i.assignee.id === me.id)),
        drop: (i) =>
          me
            ? assignHolder(i, { assignee_id: me.id, agent_id: null })
            : Promise.resolve(),
      },
      ...agentList.map<Column>((a) => ({
        id: `agent:${a.id}`,
        label: a.name,
        baton: "working",
        has: (i) =>
          open(i) &&
          baton(i, props.project) !== "yours" &&
          i.assignee?.kind === "agent" &&
          i.assignee.id === a.id,
        drop: (i) => assignHolder(i, { assignee_id: null, agent_id: a.id }),
      })),
      ...memberList.map<Column>((m) => ({
        id: `user:${m.user.id}`,
        label: m.user.name,
        baton: "person",
        has: (i) =>
          open(i) &&
          baton(i, props.project) !== "yours" &&
          i.assignee?.kind === "user" &&
          i.assignee.id === m.user.id,
        drop: (i) => assignHolder(i, { assignee_id: m.user.id, agent_id: null }),
      })),
      {
        id: "nobody",
        label: "Nobody",
        baton: "open",
        has: (i) =>
          open(i) &&
          baton(i, props.project) !== "yours" &&
          !i.assignee,
        drop: (i) => assignHolder(i, { assignee_id: null, agent_id: null }),
      },
      {
        id: "done",
        label: "Done",
        closed: true,
        baton: "done",
        has: (i) => !open(i),
        drop: (i) => move(i, doneLaneId()),
      },
    ];
    // Preserve any issue whose assignee is not in the fetched member/agent lists.
    return cols.filter(
      (c) => c.id === "you" || c.id === "nobody" || c.id === "done" || list.some(c.has) || c.id.startsWith("agent:"),
    );
  };

  const nudge = (e: KeyboardEvent, issue: Issue) => {
    if (e.target !== e.currentTarget || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault();
    const cols = columns();
    const at = cols.findIndex((c) => c.has(issue));
    const target = cols[at + (e.key === "ArrowRight" ? 1 : -1)];
    if (!target) return;
    void target.drop(issue).then(() => {
      queueMicrotask(() => document.querySelector<HTMLElement>(`[data-card="${issue.id}"]`)?.focus());
    });
  };

  return (
    <div class="flex min-h-0 flex-1 flex-col gap-3 pb-4 pt-3">
      <div class="flex min-h-0 flex-1 gap-3 overflow-x-auto px-4 pb-1 sm:px-5 sm:pr-10">
        <For each={columns()}>
          {(col) => {
            const cards = () => (issues() ?? []).filter(col.has);
            // Empty closing lanes step aside, and open up under a drag.
            const slim = () =>
              cards().length === 0 && (col.closed || col.id === "other") && over() !== col.id;
            return (
              <section
                aria-label={`${col.label}, ${cards().length}`}
                class={`flex shrink-0 flex-col rounded-xl transition-[width] duration-200 ${
                  col.highlight ? "bg-turn-soft/60 ring-1 ring-turn/40" : "bg-sunken"
                } ${slim() ? "w-12" : "w-[272px]"} ${over() === col.id ? "ring-2 ring-fg" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                  setOver(col.id);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setOver(null);
                  const id = e.dataTransfer?.getData("text/relay-issue");
                  const issue = issues()?.find((i) => i.id === id);
                  if (issue) void col.drop(issue);
                }}
              >
                <h2
                  class={`flex items-center gap-2 text-base font-semibold ${
                    slim() ? "h-full py-4 [writing-mode:vertical-rl] text-muted" : "px-4 pb-1.5 pt-3.5"
                  }`}
                >
                  <Show
                    when={col.baton}
                    fallback={<StatusDot status={col.statusColor ?? col.id} defs={defs()} class="h-2.5 w-2.5" />}
                  >
                    {(b) => <Baton state={b()} decorative class="h-4 w-4 shrink-0" />}
                  </Show>
                  {col.label}
                  <Show when={!slim()}>
                    <span class="ml-auto font-sans text-sm font-normal tabular-nums text-muted">{cards().length}</span>
                  </Show>
                </h2>
                <Show when={!slim()}>
                  <div class="flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto p-2">
                    <For
                      each={cards()}
                      fallback={<p class="px-2 py-1 text-sm text-faint">Nothing here</p>}
                    >
                      {(issue) => {
                        const state = () => baton(issue, props.project);
                        return (
                          <A
                            href={`/app/p/${props.project.id}/i/${issue.id}`}
                            data-card={issue.id}
                            draggable="true"
                            onKeyDown={(e) => nudge(e, issue)}
                            onDragStart={(e) =>
                              e.dataTransfer?.setData("text/relay-issue", issue.id)
                            }
                            class={`board-card block rounded-lg bg-surface p-3.5 shadow-sm ring-1 transition-shadow hover:shadow-md ${
                              state() === "yours" ? "ring-turn" : "ring-border"
                            } ${col.closed ? "opacity-75" : ""}`}
                          >
                            <span class="flex items-center gap-2 text-sm text-muted">
                              <span class="tabular-nums">{issue.key}</span>
                              <Show when={issue.priority !== "none"}>
                                <span class="flex items-center gap-1">
                                  <PriorityGlyph priority={issue.priority} class="h-3 w-3" />
                                  {PRIORITY_LABEL[issue.priority]}
                                </span>
                              </Show>
                              <GitHubBadge issue={issue} />
                            </span>
                            <span class="mt-1.5 block text-md font-medium leading-snug">
                              {issue.title}
                            </span>
                            <Show when={issue.labels.length > 0}>
                              <span class="mt-2.5 flex flex-wrap gap-1">
                                <For each={issue.labels.slice(0, 3)}>
                                  {(l) => <LabelChip label={l} />}
                                </For>
                              </span>
                            </Show>
                            <Show when={groupBy() === "status" && (issue.assignee || state() === "yours")}>
                              <span class="mt-3 flex items-center gap-2 text-sm text-muted">
                                <Show when={issue.assignee}>
                                  {(a) => (
                                    <Face name={a().name} agent={a().kind === "agent"} avatar={a().avatar_url} size={22} />
                                  )}
                                </Show>
                                <span class="min-w-0 flex-1 truncate">
                                  {state() === "yours" ? "Waiting on you" : issue.assignee?.name}
                                </span>
                                <Baton state={state()} class="h-4.5 w-4.5" />
                              </span>
                            </Show>
                            <Show when={groupBy() === "holder" && !col.closed}>
                              <span class="mt-3 flex items-center gap-1.5 text-sm text-muted">
                                <StatusDot status={issue.status} defs={defs()} class="h-2 w-2" />
                                <span class="truncate">
                                  {defs().find((d) => d.id === issue.status)?.label ?? issue.status}
                                </span>
                              </span>
                            </Show>
                          </A>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              </section>
            );
          }}
        </For>
      </div>

      <TodoStrip project={props.project} todos={todos() ?? []} onChange={() => refetchTodos()} />
    </div>
  );
}

function TodoStrip(props: {
  project: Project;
  todos: Todo[];
  onChange: () => void;
}) {
  let input: HTMLInputElement | undefined;
  const [busy, setBusy] = createSignal(false);
  const [open, setOpen] = createSignal(localStorage.getItem("relay.boardTodos") !== "0");
  const toggle = () => {
    localStorage.setItem("relay.boardTodos", open() ? "0" : "1");
    setOpen((v) => !v);
  };

  const add = async (e: Event) => {
    e.preventDefault();
    const content = input?.value.trim();
    if (!content || busy()) return;
    setBusy(true);
    try {
      await api.createTodo(props.project.id, content);
      if (input) input.value = "";
      props.onChange();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="mx-4 shrink-0 rounded-xl border border-border bg-surface sm:mx-5 sm:mr-10">
      <button
        type="button"
        aria-expanded={open()}
        onClick={toggle}
        class="flex w-full items-baseline gap-2.5 rounded-xl px-4 py-2.5 text-left"
      >
        <span class="font-display text-base font-semibold">To do</span>
        <span class="text-sm tabular-nums text-muted">
          {props.todos.filter((t) => !t.done).length} open. Agents keep this list as they work.
        </span>
        <ChevronDownIcon class={`ml-auto h-4 w-4 self-center text-faint transition-transform ${open() ? "" : "rotate-180"}`} />
      </button>
      <Show when={open()}>
      <div class="flex max-h-40 flex-col gap-px overflow-y-auto px-2">
        <For
          each={props.todos}
          fallback={
            <p class="px-2 py-1 text-base text-muted">Nothing on the list yet.</p>
          }
        >
          {(t) => (
            <div class="group flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-hover/60">
              <input
                type="checkbox"
                checked={t.done}
                class="h-3.5 w-3.5 accent-fg"
                onChange={() =>
                  void api.updateTodo(t.id, { done: !t.done }).then(props.onChange)
                }
              />
              <span
                class="flex-1 text-base"
                classList={{
                  "line-through text-muted": t.done,
                }}
              >
                {t.content}
              </span>
              <Show when={t.issue}>
                {(i) => (
                  <A
                    href={`/app/p/${props.project.id}/i/${i().id}`}
                    class="tabular-nums text-xs link"
                  >
                    {i().key}
                  </A>
                )}
              </Show>
              <Show when={t.agent}>
                {(a) => (
                  <span class="flex items-center gap-1.5 text-sm text-muted">
                    <Face name={a().name} agent size={18} />
                    {a().name}
                  </span>
                )}
              </Show>
              <button
                type="button"
                class="p-1 text-faint opacity-0 transition-opacity hover:text-bad focus-visible:opacity-100 group-hover:opacity-100"
                onClick={async () => {
                  if (
                    !(await confirmDestructive({ title: "Delete this item" }))
                  )
                    return;
                  void api.deleteTodo(t.id).then(props.onChange);
                }}
                aria-label={`Delete ${t.content}`}
              >
                <XIcon class="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </For>
      </div>
      <form onSubmit={add} class="flex gap-2 p-3 pt-2">
        <input
          ref={(el) => (input = el)}
          maxlength={500}
          placeholder="Add something to do"
          aria-label="Add something to do"
          class={`${inputClass} flex-1`}
        />
        <button
          type="submit"
          disabled={busy()}
          class={secondaryButtonClass}
        >
          Add
        </button>
      </form>
      </Show>
    </section>
  );
}
