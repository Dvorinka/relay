import {
  ApiClientError,
  type Issue,
  type JournalEntry,
  type Project,
  type SearchResults,
  type Todo,
} from "@relay/api-client";
import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  onCleanup,
  Match,
  Show,
  Switch,
} from "solid-js";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  CommitIcon,
  GitPullRequestIcon,
  IssueIcon,
  PlusIcon,
  TrashIcon,
  UsersIcon,
  XIcon,
} from "../../components/icons";
import {
  ColorField,
  Field,
  FormError,
  inputClass,
  secondaryButtonClass,
  Segmented,
  SubmitButton,
  Tip,
} from "../../components/ui";
import { turnVerb } from "../../components/Frame";
import { Baton, Face, ProjectTile } from "../../components/glyphs";
import { Select } from "../../components/Select";
import { api } from "../../lib/api";
import { confirmDestructive } from "../../components/Confirm";
import { openProfile } from "../../components/ProfileModal";
import { net } from "../../lib/net";
import { subscribe } from "../../lib/events";
import { messagePreview } from "../../lib/text";
import { timeAgo } from "../../lib/time";
import { useProjects } from "../../stores/projects";
import {
  clearPresenceTarget,
  isOnline,
  presenceLoaded,
  refreshProjectPresence,
  setPresenceTarget,
  viewingForUser,
} from "../../stores/presence";
import { useSession } from "../../stores/session";
import { useTurn } from "../../stores/turn";
import {
  CopyValue,
  PictureRow,
  SettingRow,
  SettingsCard,
  SettingsSection,
} from "../../components/settings";
import { ProjectHead, useBaton, type ProjectTab } from "./ProjectHead";
import { RepoPicker } from "../../components/RepoPicker";
import { Conversation } from "../conversations/Conversation";
import { DevelopmentPanel, ProviderMark } from "../github/GitHub";
import { GitLog } from "../github/GitLog";
import { PullRequestList } from "../github/PullRequestList";
import { IssueList } from "../issues/IssueList";
import { ProjectConfigSections } from "../issues/ProjectSettings";
import { isClosed, statusDefs } from "../issues/meta";
import { Reviews } from "../reviews/Reviews";
import { WebhooksSection } from "../webhooks/Webhooks";
import { openCommit } from "../github/CommitModal";
import { openGhIssue } from "../github/GitHubIssueModal";

type View = Exclude<ProjectTab, "chat" | "board">;

const VIEWS: { id: View; label: string }[] = [
  { id: "issues", label: "Issues" },
  { id: "pulls", label: "Pull requests" },
  { id: "reviews", label: "Reviews" },
  { id: "development", label: "Code" },
  { id: "commits", label: "Commits" },
  { id: "settings", label: "Project settings" },
];

// Each rail section collapses via its header chevron; the closed state
// persists per section id across sessions.
function RailSection(props: {
  id: string;
  label: string;
  count?: number;
  children: any;
}) {
  const key = `relay.railsec.${props.id}`;
  const [closed, setClosed] = createSignal(
    localStorage.getItem(key) === "1",
  );
  const toggle = () =>
    setClosed((v) => {
      localStorage.setItem(key, v ? "0" : "1");
      return !v;
    });
  return (
    <section class="pl-4 pr-7 pt-5">
      <h2 class="mb-1.5 flex items-center text-base font-semibold">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!closed()}
          aria-label={`${closed() ? "Expand" : "Collapse"} ${props.label}`}
          class="flex min-w-0 flex-1 items-center gap-1 text-left transition-colors hover:text-fg"
        >
          <ChevronDownIcon
            class={`order-last h-3 w-3 shrink-0 text-faint transition-transform ${closed() ? "-rotate-90" : ""}`}
          />
          <span class="truncate">{props.label}</span>
        </button>
        <Show when={props.count !== undefined}>
          <span class="ml-auto text-sm font-normal tabular-nums text-muted">{props.count}</span>
        </Show>
      </h2>
      <Show when={!closed()}>{props.children}</Show>
    </section>
  );
}

// TodoList: the project's shared work list in the right rail — add, check
// off, delete. Agents write to the same list via the todo_* MCP tools.
function TodoList(props: {
  projectId: string;
  todos: Todo[];
  onChanged: () => void;
}) {
  const [text, setText] = createSignal("");
  const [err, setErr] = createSignal("");
  // Bulk-delete mode: a selection set plus a confirming flag.
  const [selecting, setSelecting] = createSignal(false);
  const [selected, setSelected] = createSignal<ReadonlySet<string>>(new Set());
  // in_progress floats to the top — that's what an agent is doing right now.
  const order = (t: Todo) =>
    t.status === "in_progress" ? 0 : t.done ? 2 : 1;
  const sorted = () =>
    [...props.todos].sort((a, b) => order(a) - order(b));
  const working = () =>
    props.todos.filter((t) => t.status === "in_progress");

  async function add(e: SubmitEvent) {
    e.preventDefault();
    const content = text().trim();
    if (!content) return;
    setErr("");
    try {
      await api.createTodo(props.projectId, content);
      setText("");
      props.onChanged();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "could not add todo");
    }
  }

  async function toggle(t: Todo) {
    try {
      await api.updateTodo(t.id, {
        done: !t.done,
        status: t.done ? "todo" : "done",
      });
      props.onChanged();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "could not update todo");
    }
  }

  async function remove(t: Todo) {
    try {
      if (
        !(await confirmDestructive({
          title: "Delete todo",
          body: `Delete "${t.content.slice(0, 80)}"? This cannot be undone.`,
        }))
      )
        return;
      await api.deleteTodo(t.id);
      props.onChanged();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "could not delete todo");
    }
  }

  function toggleSelected(id: string) {
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function endSelecting() {
    setSelecting(false);
    setSelected(new Set<string>());
  }

  async function removeSelected() {
    const ids = [...selected()];
    if (ids.length === 0) return;
    try {
      if (
        !(await confirmDestructive({
          title: "Delete todos",
          body: `Delete ${ids.length} ${ids.length === 1 ? "todo" : "todos"}? This cannot be undone.`,
        }))
      )
        return;
      await api.deleteTodos(props.projectId, ids);
      endSelecting();
      props.onChanged();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "could not delete todos");
    }
  }

  return (
    <div class="flex flex-col gap-1">
      <Show when={working().length > 0}>
        <p class="mb-1 flex items-center gap-1.5 text-sm text-muted">
          <Baton state="working" decorative class="h-4 w-4" />
          {[...new Set(working().map((t) => t.agent?.name ?? "Someone"))].join(", ")} on{" "}
          {working().length} {working().length === 1 ? "item" : "items"} now
        </p>
      </Show>
      <form onSubmit={add} class="flex gap-1.5">
        <input
          type="text"
          value={text()}
          onInput={(e) => setText(e.currentTarget.value)}
          placeholder="Add something to do"
          aria-label="New todo"
          class={`${inputClass} !py-1 text-sm`}
        />
        <button
          type="submit"
          disabled={!text().trim()}
          aria-label="Add todo"
          class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
        >
          <PlusIcon class="h-3.5 w-3.5" />
        </button>
      </form>
      <Show when={props.todos.length > 0}>
        <div class="flex items-center gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => (selecting() ? endSelecting() : setSelecting(true))}
            class="text-xs font-medium text-muted transition-colors hover:text-fg"
          >
            {selecting() ? "Done" : "Select"}
          </button>
          <Show when={selecting()}>
            <button
              type="button"
              onClick={() =>
                setSelected((cur) =>
                  cur.size === props.todos.length
                    ? new Set<string>()
                    : new Set(props.todos.map((t) => t.id)),
                )
              }
              class="text-xs font-medium text-muted transition-colors hover:text-fg"
            >
              {selected().size === props.todos.length
                ? "Select none"
                : "Select all"}
            </button>
            <button
              type="button"
              disabled={selected().size === 0}
              onClick={() => void removeSelected()}
              class="ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-bad transition-colors hover:bg-bad/10 disabled:opacity-40"
            >
              <TrashIcon class="h-3 w-3" />
              Delete
              {selected().size > 0 ? ` ${selected().size}` : ""}
            </button>
          </Show>
        </div>
      </Show>
      <For
        each={sorted()}
        fallback={<p class="text-sm text-muted">Nothing on the list. Agents add to it as they work.</p>}
      >
        {(t) => (
          <div
            class={`group flex items-start gap-2 rounded-md px-1 py-1 transition-colors hover:bg-hover ${
              selecting() ? "cursor-pointer" : ""
            } ${selecting() && selected().has(t.id) ? "bg-surface-2" : ""}`}
            onClick={() => {
              if (selecting()) toggleSelected(t.id);
            }}
          >
            <Show when={selecting()}>
              <span
                aria-hidden="true"
                class={`mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border transition-colors ${
                  selected().has(t.id)
                    ? "border-fg bg-fg text-bg"
                    : "border-muted/60 text-transparent"
                }`}
              >
                <CheckIcon class="h-2.5 w-2.5" />
              </span>
            </Show>
            <button
              type="button"
              role="checkbox"
              aria-checked={t.done}
              aria-label={t.done ? "Mark not done" : "Mark done"}
              onClick={(e) => {
                e.stopPropagation();
                void toggle(t);
              }}
              class={`mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border transition-colors ${
                t.done
                  ? "border-fg bg-fg text-bg"
                  : t.status === "in_progress"
                    ? "border-warn text-transparent"
                    : "border-muted/60 text-transparent hover:border-fg"
              }`}
            >
              <CheckIcon class="h-2.5 w-2.5" />
            </button>
            <span
              class={`min-w-0 flex-1 text-sm leading-snug ${
                t.done
                  ? "text-muted line-through"
                  : t.status === "in_progress"
                    ? "font-medium"
                    : ""
              }`}
            >
              {t.content}
              <Show when={t.agent || t.status === "in_progress"}>
                <span class="block text-xs font-normal text-muted">
                  {t.agent?.name ?? "Someone"}
                  {t.status === "in_progress" ? " is on it" : ""}
                </span>
              </Show>
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void remove(t);
              }}
              aria-label="Delete todo"
              class="invisible shrink-0 rounded p-0.5 text-muted transition-colors hover:text-bad group-hover:visible"
            >
              <TrashIcon class="h-3 w-3" />
            </button>
          </div>
        )}
      </For>
      <FormError message={err() || null} />
    </div>
  );
}

const railRow =
  "flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-hover";

function MiniIssue(props: { project: Project; issue: Issue }) {
  const baton = useBaton();
  return (
    <A href={`/app/p/${props.project.id}/i/${props.issue.id}`} class={railRow}>
      <Baton state={baton(props.issue, props.project)} class="mt-0.5 h-4.5 w-4.5" />
      <span class="min-w-0">
        <span class="line-clamp-2 text-base font-medium leading-snug">{props.issue.title}</span>
        <span class="block truncate text-sm text-muted">
          {props.issue.key}
          {props.issue.assignee ? `, ${props.issue.assignee.name}` : ""}
        </span>
      </span>
    </A>
  );
}

const JOURNAL_KINDS: Record<string, { label: string; dot: string }> = {
  note: { label: "noted", dot: "bg-info" },
  work_started: { label: "started", dot: "bg-info" },
  work_finished: { label: "finished", dot: "bg-good" },
  review_submitted: { label: "asked for review", dot: "bg-merged" },
  review_resolved: { label: "got a verdict", dot: "bg-warn" },
  todo_done: { label: "ticked off", dot: "bg-good" },
};

function JournalCard(props: { entry: JournalEntry }) {
  const meta = () =>
    JOURNAL_KINDS[props.entry.kind] ?? { label: props.entry.kind, dot: "bg-info" };
  return (
    <li class="relative pl-4">
      <span class={`absolute left-0 top-[7px] h-1.5 w-1.5 rounded-full ${meta().dot}`} />
      <p class="line-clamp-3 break-words text-sm leading-snug">{props.entry.body}</p>
      <p class="mt-0.5 text-xs text-muted">
        {props.entry.actor.name} {meta().label} {timeAgo(props.entry.created_at)}
      </p>
    </li>
  );
}

// Discord-style rail search: field pinned above the issues list, results
// scoped to this project swap in while typing; Esc/✕ returns to context.
// Qualifier autocomplete — Discord-style: typing "from:" offers members,
// "has:" offers content kinds, "in:" offers projects, date qualifiers offer
// formats. The active token is the whitespace-separated word at the caret.
type QualifierKind = "from" | "in" | "has" | "mentions" | "before" | "after" | "during";

const QUALIFIER_HINTS: Record<QualifierKind, string> = {
  from: "author is…",
  in: "project key",
  has: "has a…",
  mentions: "mentions…",
  before: "before YYYY-MM-DD",
  after: "after YYYY-MM-DD",
  during: "during YYYY[-MM[-DD]]",
};

const HAS_VALUES = ["image", "file", "link"] as const;

// parseToken splits the query at the caret — qualifier + partial value.
// Handles a half-typed quoted value: from:"jan|
function activeToken(value: string, caret: number): { qual: QualifierKind; partial: string; quoted: boolean } | null {
  const head = value.slice(0, caret);
  const m = head.match(/(^|\s)(from|in|has|mentions|before|after|during):(?:"([^"]*)"?|([^\s]*))$/);
  if (!m || !m[2]) return null;
  return {
    qual: m[2] as QualifierKind,
    partial: m[3] ?? m[4] ?? "",
    quoted: m[3] !== undefined,
  };
}

function RailSearch(props: {
  projectId: string;
  members: { name: string }[];
  agents: { name: string }[];
  projects: { key: string; name: string }[];
  onCollapse: () => void;
}) {
  const [q, setQ] = createSignal("");
  const [results, setResults] = createSignal<SearchResults | null>(null);
  const [caret, setCaret] = createSignal(0);
  const [suggestIdx, setSuggestIdx] = createSignal(0);
  let inputEl: HTMLInputElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));

  function onInput(v: string, pos: number) {
    setQ(v);
    setCaret(pos);
    setSuggestIdx(0);
    clearTimeout(timer);
    const needle = v.trim();
    if (needle.length < 2) {
      setResults(null);
      return;
    }
    timer = setTimeout(async () => {
      try {
        const r = await api.search(needle);
        const pid = props.projectId;
        setResults({
          messages: r.messages.filter((m) => m.project_id === pid),
          issues: r.issues.filter((i) => i.project_id === pid),
          todos: r.todos.filter((t) => t.project_id === pid),
          projects: [],
        });
      } catch {
        setResults(null);
      }
    }, 250);
  }

  // Clamp — the list can shrink while navigated (resources reloading).
  const curIdx = () =>
    Math.min(suggestIdx(), Math.max(suggestions().length - 1, 0));

  // Suggestions for the qualifier under the caret.
  const suggestions = createMemo(() => {
    const tok = activeToken(q(), caret());
    if (!tok) return [] as { value: string; label: string; detail: string }[];
    const needle = tok.partial.toLowerCase();
    const match = (s: string) => s.toLowerCase().includes(needle);
    switch (tok.qual) {
      case "from":
      case "mentions":
        return [
          ...props.members.map((m) => ({
            value: m.name,
            label: m.name,
            detail: "member",
          })),
          ...props.agents.map((a) => ({
            value: a.name,
            label: a.name,
            detail: "agent",
          })),
          ...(tok.qual === "mentions"
            ? [{ value: "me", label: "me", detail: "yourself" }]
            : []),
        ].filter((s) => match(s.value));
      case "in":
        return props.projects
          .filter((p) => match(p.key) || match(p.name))
          .map((p) => ({ value: p.key, label: p.key, detail: p.name }));
      case "has":
        return HAS_VALUES.filter((v) => v.includes(needle)).map((v) => ({
          value: v,
          label: `has:${v}`,
          detail: { image: "image attachments", file: "any attachment", link: "URLs" }[v],
        }));
      case "before":
      case "after":
      case "during":
        return [{ value: "", label: `${tok.qual}:`, detail: QUALIFIER_HINTS[tok.qual] }];
    }
  });

  function applySuggestion(value: string) {
    const tok = activeToken(q(), caret());
    if (!tok || !inputEl) return;
    const head = q().slice(0, caret());
    const tail = q().slice(caret());
    // Quote multi-word values — the Go parser treats "..." as one token.
    const rendered = value.includes(" ") ? `${tok.qual}:"${value}"` : `${tok.qual}:${value}`;
    const next = head.replace(/(from|in|has|mentions|before|after|during):(?:"[^"]*"?|[^\s]*)$/, `${rendered} `) + tail;
    const pos = head.replace(/(from|in|has|mentions|before|after|during):(?:"[^"]*"?|[^\s]*)$/, `${rendered} `).length;
    setQ(next);
    onInput(next, pos);
    inputEl.focus();
  }

  return (
    <div class="pl-4 pr-3 pt-3.5">
      <div class="flex items-center gap-1">
      <div class="relative min-w-0 flex-1">
        <Tip
          text="Search this project"
          hint="Narrow it with from:name, in:KEY, has:image, mentions:name, before:2026-01-31 or during:2026-01"
          side="bottom"
          class="block"
        >
          <input
            ref={(el) => (inputEl = el)}
            type="text"
            value={q()}
            placeholder="Search this project"
            aria-label="Search this project"
            onInput={(e) => onInput(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
            onKeyUp={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onClick={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onKeyDown={(e) => {
              const list = suggestions();
              if (list.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSuggestIdx((i) => Math.min(i + 1, list.length - 1));
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSuggestIdx((i) => Math.max(i - 1, 0));
                  return;
                }
                if (e.key === "Tab" || e.key === "Enter") {
                  e.preventDefault();
                  applySuggestion(list[curIdx()]!.value);
                  return;
                }
              }
              if (e.key === "Escape") {
                setQ("");
                setResults(null);
                e.currentTarget.blur();
              }
            }}
            class="h-8 w-full rounded-md border border-border bg-surface px-2.5 pr-7 text-base placeholder:text-faint focus:border-border-hi focus:outline-none"
          />
        </Tip>
        <Show when={suggestions().length > 0}>
          <div class="absolute inset-x-0 top-full z-30 mt-1 overflow-hidden rounded-lg border border-border bg-surface shadow-lg">
            <p class="border-b border-border/60 px-2.5 py-1 text-xs font-medium text-faint">
              {QUALIFIER_HINTS[activeToken(q(), caret())!.qual]}
            </p>
            <For each={suggestions().slice(0, 8)}>
              {(s, i) => (
                <button
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySuggestion(s.value);
                  }}
                  class={`flex w-full items-baseline gap-2 px-2.5 py-1.5 text-left text-sm ${
                    i() === curIdx() ? "bg-surface-2 text-fg" : "text-muted hover:bg-hover"
                  }`}
                >
                  <span class="min-w-0 flex-1 truncate font-medium">{s.label}</span>
                  <span class="shrink-0 text-xs text-faint">{s.detail}</span>
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show when={q()}>
          <button
            type="button"
            aria-label="Clear search"
            class="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted hover:text-fg"
            onClick={() => {
              setQ("");
              setResults(null);
            }}
          >
            <XIcon class="h-3 w-3" />
          </button>
        </Show>
      </div>
        <button
          type="button"
          onClick={props.onCollapse}
          title="Collapse this panel"
          aria-label="Collapse this panel"
          class="flex h-8 w-7 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-fg"
        >
          <ChevronRightIcon class="h-4 w-4" />
        </button>
      </div>
      <SearchResultsView results={results()} query={q().trim()} />
    </div>
  );
}

function SearchResultsView(props: {
  results: SearchResults | null;
  query: string;
}) {
  const [sort, setSort] = createSignal<"relevant" | "newest" | "oldest">(
    "relevant",
  );
  const sortedMessages = (msgs: SearchResults["messages"]) => {
    if (sort() === "relevant") return msgs;
    const dir = sort() === "newest" ? -1 : 1;
    return [...msgs].sort(
      (a, b) => dir * (Date.parse(a.created_at) - Date.parse(b.created_at)),
    );
  };
  return (
    <Show when={props.results}>
      {(r) => {
        const empty = () =>
          r().messages.length + r().issues.length + r().todos.length === 0;
        return (
          <div class="mt-3 flex flex-col gap-3 border-b border-border pb-4">
            <div class="flex items-center justify-between">
              <p class="text-sm font-semibold">
                {empty() ? `No results for “${props.query}”` : "Results"}
              </p>
              <Show when={r().messages.length > 1}>
                <Select
                  ariaLabel="Sort results"
                  value={sort()}
                  onChange={(v) => setSort(v as "relevant" | "newest" | "oldest")}
                  triggerClass="h-6 rounded border border-border bg-surface px-1 text-xs text-muted focus:border-fg focus:outline-none"
                  options={[
                    { value: "relevant", label: "Relevant" },
                    { value: "newest", label: "Newest" },
                    { value: "oldest", label: "Oldest" },
                  ]}
                />
              </Show>
            </div>
            <For each={r().issues.slice(0, 5)}>
              {(i) => (
                <A
                  href={`/app/p/${i.project_id}/i/${i.id}`}
                  class="flex items-center gap-2 text-sm transition-colors hover:text-fg"
                >
                  <span class="tabular-nums text-xs text-fg">
                    {i.key}
                  </span>
                  <span class="truncate">{i.title}</span>
                </A>
              )}
            </For>
            <For each={sortedMessages(r().messages).slice(0, 5)}>
              {(m) => (
                <A
                  href={`/app/p/${m.project_id}?msg=${m.id}`}
                  class="block text-sm text-muted transition-colors hover:text-fg"
                >
                  <span class="font-medium text-fg">{m.author}</span>
                  {": "}
                  {messagePreview(m.body).slice(0, 90)}
                </A>
              )}
            </For>
            <For each={r().todos.slice(0, 3)}>
              {(t) => (
                <p class="text-sm text-muted">
                  {t.content}{t.done ? " (done)" : ""}
                </p>
              )}
            </For>
          </div>
        );
      }}
    </Show>
  );
}

function ContextRail(props: {
  project: Project;
  mainConversationId: string | undefined;
  onOpenView: (v: View) => void;
}) {
  const session = useSession();
  const projects = useProjects();
  const { turn } = useTurn();
  const baton = useBaton();
  const [issues, { refetch: refetchIssues }] = createResource(
    () => props.project.id,
    async (id) => (await api.listIssues(id)).issues,
  );
  const [todos, { refetch: refetchTodos }] = createResource(
    () => props.project.id,
    async (id) => (await api.listTodos(id)).todos,
  );
  const [journal, { refetch: refetchJournal }] = createResource(
    () => props.project.id,
    async (id) => (await api.listJournal(id, 12)).entries,
  );
  const [repos] = createResource(
    () => props.project.id,
    async (id) => (await api.listProjectRepos(id)).repos,
  );
  const [members, { refetch: refetchMembers }] = createResource(
    () => props.project.workspace_id,
    async (id) => (await api.listWorkspaceMembers(id)).members,
  );
  const [channels] = createResource(
    () => props.project.id,
    async (id) => (await api.listChannels(id)).channels,
  );
  createEffect(() => {
    void refreshProjectPresence(props.project.id);
  });

  const [agents, { refetch: refetchAgents }] = createResource(
    () => props.project.id,
    async (id) => (await api.listProjectAgents(id)).agents,
  );

  const unsub = subscribe((e) => {
    if (e.type === "stream.resync") {
      refetchIssues();
      refetchTodos();
      refetchJournal();
      refetchAgents();
      refetchMembers();
      refetchDev();
      return;
    }
    if (e.project_id !== props.project.id) return;
    if (e.type.startsWith("issue.")) refetchIssues();
    if (e.type.startsWith("todo.")) refetchTodos();
    if (e.type === "journal.changed") refetchJournal();
    if (e.type === "agent.changed") {
      refetchAgents();
      refetchMembers();
    }
    if (e.type === "github.ci") refetchDev();
  });
  onCleanup(unsub);

  // PR mirrors carry github.kind="pr" — they're pull requests, not issues.
  // Counts show the full open set; the list is short, held work first.
  const RANK = { yours: 0, working: 1, person: 2, open: 3, done: 4 };
  const openIssues = createMemo(() =>
    (issues.latest ?? [])
      .filter((i) => i.github?.kind !== "pr" && !isClosed(i.status, statusDefs(props.project)))
      .sort((a, b) => RANK[baton(a, props.project)] - RANK[baton(b, props.project)]),
  );
  const withYou = () => turn().filter((i) => i.projectId === props.project.id);
  const openPRs = createMemo(() =>
    (issues.latest ?? []).filter(
      (i) => i.github?.kind === "pr" && !isClosed(i.status, statusDefs(props.project)),
    ),
  );

  // Development snapshot powers the rail's commits strip — cached 60s upstream.
  const [dev, { refetch: refetchDev }] = createResource(
    () => ((repos.latest ?? []).length > 0 ? props.project.id : undefined),
    (id) => api.projectDevelopment(id).catch(() => undefined),
  );
  const commits = createMemo(() =>
    (dev()?.repos ?? [])
      .flatMap((r) => r.commits.map((c) => ({ ...c, repo: r.repo.full_name })))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 3),
  );

  const offline = (userId: string | undefined) =>
    !net.isLocal() && presenceLoaded() && !isOnline(userId);
  const conversationLabel = (id: string) => {
    if (props.mainConversationId === id) return "project chat";
    const ch = (channels.latest ?? []).find((c) => c.id === id);
    return ch?.name ? ch.name : "a conversation";
  };
  const viewingLabel = (userId: string) => {
    const labels = [
      ...new Set(viewingForUser(props.project.id, userId).map(conversationLabel)),
    ];
    if (labels.length === 0) return "";
    if (labels.length === 1) return `viewing ${labels[0]}`;
    return `viewing ${labels[0]} and ${labels.length - 1} more`;
  };

  // Rail width + collapse persist across sessions. Collapsed keeps a thin
  // icon strip with per-section counts instead of hiding outright.
  const [railW, setRailW] = createSignal(
    Math.min(520, Math.max(220, Number(localStorage.getItem("relay.ctxrail.w")) || 288)),
  );
  const [collapsed, setCollapsed] = createSignal(
    localStorage.getItem("relay.ctxrail.collapsed") === "1",
  );
  function startDrag(e: PointerEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = railW();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      setRailW(Math.min(520, Math.max(220, startW + (startX - ev.clientX))));
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      localStorage.setItem("relay.ctxrail.w", String(railW()));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  }
  function toggleCollapsed() {
    setCollapsed((v) => {
      localStorage.setItem("relay.ctxrail.collapsed", v ? "0" : "1");
      return !v;
    });
  }

  const collapsedSections = createMemo(
    () =>
      [
        { icon: IssueIcon, count: openIssues().length, act: () => props.onOpenView("issues"), tip: "Open issues" },
        { icon: GitPullRequestIcon, count: openPRs().length, act: () => props.onOpenView("pulls"), tip: "Open pull requests" },
        { icon: CheckIcon, count: (todos.latest ?? []).filter((t) => !t.done).length, act: toggleCollapsed, tip: "To do" },
        { icon: UsersIcon, count: null, act: toggleCollapsed, tip: "People and agents" },
        { icon: ClockIcon, count: null, act: toggleCollapsed, tip: "Work journal" },
      ] as const,
  );

  return (
    <Show
      when={!collapsed()}
      fallback={
        <aside class="hidden h-full w-14 shrink-0 flex-col items-center gap-1 border-l border-border bg-bg py-2 pr-2 lg:flex">
          <Tip text="Expand panel" hint="Show the project context rail">
            <button
              type="button"
              onClick={toggleCollapsed}
              aria-label="Expand panel"
              class="mb-2 flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <ChevronLeftIcon class="h-4 w-4" />
            </button>
          </Tip>
          <For each={collapsedSections()}>
            {(s) => (
              <Tip text={s.tip} hint="">
                <button
                  type="button"
                  onClick={() => s.act()}
                  class="relative flex h-9 w-9 flex-col items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  <s.icon class="h-4 w-4" />
                  <Show when={s.count !== null && s.count > 0}>
                    <span class="absolute -bottom-0.5 -right-0.5 rounded-full bg-fg px-1 tabular-nums text-[10px] font-bold leading-[14px] text-bg">
                      {s.count! > 99 ? "99+" : s.count}
                    </span>
                  </Show>
                </button>
              </Tip>
            )}
          </For>
        </aside>
      }
    >
      <aside
        class="relative hidden h-full shrink-0 overflow-y-auto border-l border-border bg-bg pb-6 lg:block"
        style={{ width: `${railW()}px` }}
      >
        {/* Drag handle — left edge resizes the rail; collapse lives next to it. */}
        <div
          class="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize transition-colors hover:bg-border-hi"
          onPointerDown={startDrag}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize panel"
        />
      <RailSearch
        projectId={props.project.id}
        members={(members.latest ?? []).map((m) => ({ name: m.user.name }))}
        agents={(agents.latest ?? []).map((a) => ({ name: a.name }))}
        projects={projects.projects() ?? []}
        onCollapse={toggleCollapsed}
      />
      <Show when={withYou().length > 0}>
        <RailSection id="yours" label="With you">
          <ul class="-mx-2">
            <For each={withYou()}>
              {(t) => (
                <li>
                  <A href={t.href} class={railRow}>
                    <Baton state="yours" class="mt-0.5 h-4.5 w-4.5" />
                    <span class="min-w-0">
                      <span class="line-clamp-2 text-base font-medium leading-snug">{t.ask}</span>
                      <span class="block truncate text-sm text-muted">
                        {t.who.name} {turnVerb(t)} {timeAgo(t.since)}
                      </span>
                    </span>
                  </A>
                </li>
              )}
            </For>
          </ul>
        </RailSection>
      </Show>

      <RailSection id="issues" label="Open issues" count={openIssues().length}>
        <div class="-mx-2">
          <For
            each={openIssues().slice(0, 5)}
            fallback={<p class="px-2 text-sm text-muted">No open issues.</p>}
          >
            {(i) => <MiniIssue project={props.project} issue={i} />}
          </For>
        </div>
        <Show when={openIssues().length > 5}>
          <button type="button" onClick={() => props.onOpenView("issues")} class="link mt-1 text-sm font-semibold">
            See all {openIssues().length}
          </button>
        </Show>
      </RailSection>

      <RailSection
        id="todos"
        label="To do"
        count={(todos.latest ?? []).filter((t) => !t.done).length}
      >
        <TodoList
          projectId={props.project.id}
          todos={todos.latest ?? []}
          onChanged={refetchTodos}
        />
      </RailSection>

      <Show when={openPRs().length > 0}>
        <RailSection id="pulls" label="Open pull requests" count={openPRs().length}>
          <div class="-mx-2">
            <For each={openPRs().slice(0, 3)}>
              {(i) => <MiniIssue project={props.project} issue={i} />}
            </For>
          </div>
          <Show when={openPRs().length > 3}>
            <button type="button" onClick={() => props.onOpenView("pulls")} class="link mt-1 text-sm font-semibold">
              See all {openPRs().length}
            </button>
          </Show>
        </RailSection>
      </Show>

      <RailSection id="members" label="People and agents">
        <div class="-mx-2">
          <For each={members.latest}>
            {(m) => (
              <button
                type="button"
                onClick={() => openProfile(m.user.id, "user")}
                class={`${railRow} !items-center ${offline(m.user.id) ? "opacity-60" : ""}`}
              >
                <span class="relative shrink-0">
                  <Face name={m.user.name} avatar={m.user.avatar_url} size={26} />
                  <Show when={isOnline(m.user.id)}>
                    <span class="absolute -bottom-px -right-px h-2.5 w-2.5 rounded-full border-2 border-bg bg-good">
                      <span class="sr-only">online</span>
                    </span>
                  </Show>
                </span>
                <span class="min-w-0 flex-1 text-base">
                  <span class="block truncate font-medium">
                    {m.user.id === session.user()?.id ? `${m.user.name} (you)` : m.user.name}
                  </span>
                  <Show when={viewingLabel(m.user.id)}>
                    {(label) => <span class="block truncate text-xs text-muted">{label()}</span>}
                  </Show>
                </span>
                <Show when={m.role !== "member"}>
                  <span class="text-sm text-muted">{m.role}</span>
                </Show>
              </button>
            )}
          </For>
          <For each={agents.latest}>
            {(a) => {
              const waiting = () => turn().some((t) => t.who.agent && t.who.name === a.name);
              return (
                <button type="button" onClick={() => openProfile(a.id, "agent")} class={`${railRow} !items-center`}>
                  <Face name={a.name} agent avatar={a.avatar_url} size={26} waiting={waiting()} />
                  <span class="min-w-0 flex-1 truncate text-base font-medium">{a.name}</span>
                  <Show when={waiting()}>
                    <span class="text-sm text-muted">waiting on you</span>
                  </Show>
                </button>
              );
            }}
          </For>
        </div>
      </RailSection>

      <Show when={!net.isLocal() && (journal.latest ?? []).length > 0}>
        <RailSection id="journal" label="Work journal">
          <ul class="flex flex-col gap-3">
            <For each={(journal.latest ?? []).slice(0, 8)}>
              {(entry) => <JournalCard entry={entry} />}
            </For>
          </ul>
        </RailSection>
      </Show>

      <Show when={commits().length > 0}>
        <RailSection id="commits" label="Latest commits">
          <ul class="-mx-2">
            <For each={commits()}>
              {(c) => (
                <li>
                  <button type="button" onClick={() => openCommit(props.project.id, c.repo, c.sha)} class={railRow}>
                    <CommitIcon class="mt-0.5 h-4 w-4 shrink-0 text-faint" />
                    <span class="min-w-0">
                      <span class="line-clamp-2 text-sm font-medium leading-snug">{c.message}</span>
                      <span class="block truncate text-xs text-muted">
                        <span class="font-mono">{c.sha.slice(0, 7)}</span> by {c.author} {timeAgo(c.date)}
                      </span>
                    </span>
                  </button>
                </li>
              )}
            </For>
          </ul>
          <button type="button" onClick={() => props.onOpenView("commits")} class="link mt-1 text-sm font-semibold">
            See all commits
          </button>
        </RailSection>
      </Show>
      </aside>
    </Show>
  );
}

// A project view covers the chat instead of replacing it: the conversation
// stays mounted underneath with its scroll position and draft.
function ViewPane(props: {
  view: View;
  project: Project;
  onClose: () => void;
  onProjectSaved: () => void;
  onOpenView: (v: View) => void;
}) {
  createEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.key !== "Escape" || el?.closest("input, textarea, select, [role=dialog], [role=listbox]")) return;
      if (document.querySelector("[role=dialog][data-state=open]")) return;
      props.onClose();
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });

  const label = () => VIEWS.find((v) => v.id === props.view)?.label ?? "";
  const code = () => props.view === "development" || props.view === "commits";

  return (
    <section
      aria-label={label()}
      class="absolute inset-0 z-20 flex flex-col bg-bg sm:pr-6"
    >
      <Show when={code()}>
        <div class="px-4 pt-4 sm:px-6">
          <Segmented
            label="Code views"
            value={props.view as "development" | "commits"}
            onChange={(v) => props.onOpenView(v)}
            options={[
              { value: "development", label: "Repository" },
              { value: "commits", label: "Commits" },
            ]}
          />
        </div>
      </Show>
      <Switch>
        <Match when={props.view === "issues"}>
          <IssueList project={props.project} />
        </Match>
        <Match when={props.view === "pulls"}>
          <PullRequestList projectId={props.project.id} />
        </Match>
        <Match when={props.view === "reviews"}>
          <Reviews project={props.project} />
        </Match>
        <Match when={props.view === "development"}>
          <DevelopmentPanel
            projectId={props.project.id}
            workspaceId={props.project.workspace_id}
          />
        </Match>
        <Match when={props.view === "commits"}>
          <GitLog projectId={props.project.id} />
        </Match>
        <Match when={props.view === "settings"}>
          <div class="min-h-0 flex-1 overflow-y-auto">
            <div class="mx-auto w-full max-w-[1000px] px-4 py-7 sm:px-8">
              <SettingsSection title="Project" note="Its name, colour and picture show wherever the project does.">
                <ProjectDetailsSection project={props.project} />
                <ProjectIconSection project={props.project} />
              </SettingsSection>
              <ProjectConfigSections project={props.project} onSaved={props.onProjectSaved} />
              <SettingsSection title="Repositories" note="Linked repositories fill the Issues, Pull requests and Code tabs.">
                <ProjectRepoSection project={props.project} />
              </SettingsSection>
              <WebhooksSection projectId={props.project.id} />
              <ChannelIdSection projectId={props.project.id} />
            </div>
          </div>
        </Match>
      </Switch>
    </section>
  );
}

// The project chat's own conversation id: what an agent's harness needs to
// post here directly.
function ChannelIdSection(props: { projectId: string }) {
  const [conv] = createResource(() => props.projectId, (id) => api.projectConversation(id));
  return (
    <Show when={conv()}>
      {(c) => (
        <SettingsSection title="Chat ID" note="For an agent that should post in this project's chat.">
          <CopyValue label="Chat ID" value={c().id} />
        </SettingsSection>
      )}
    </Show>
  );
}

// Rename/recolor an existing project. PATCH /api/projects/:id — the store
// refresh repaints the rail and header.
function ProjectDetailsSection(props: { project: Project }) {
  const projects = useProjects();
  const [error, setError] = createSignal<string | null>(null);
  const [saved, setSaved] = createSignal(false);
  const [pending, setPending] = createSignal(false);
  const [color, setColor] = createSignal(props.project.color || "#2563eb");

  async function onSubmit(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    setPending(true);
    setError(null);
    setSaved(false);
    try {
      await api.updateProject(props.project.id, {
        name: String(data.get("name") ?? "").trim() || undefined,
        description: String(data.get("description") ?? ""),
        color: String(data.get("color") ?? "") || "",
      });
      await projects.refresh();
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} class="flex flex-col gap-4">
      <div class="flex items-end gap-3">
        <div class="max-w-sm flex-1">
          <Field label="Name">
            <input name="name" required maxlength={80} value={props.project.name} class={inputClass} />
          </Field>
        </div>
        <input type="hidden" name="color" value={color()} />
        <ColorField value={color()} onPick={setColor} label="Project colour" />
      </div>
      <Field label="Description">
        <textarea
          name="description"
          rows={2}
          value={props.project.description}
          class={`${inputClass} resize-none`}
        />
      </Field>
      <div class="flex items-center gap-3">
        <SubmitButton pending={pending()}>{pending() ? "Saving" : "Save"}</SubmitButton>
        <Show when={saved()}>
          <span class="text-base text-good" role="status">Saved</span>
        </Show>
        <FormError message={error()} />
      </div>
    </form>
  );
}

// Link a different (or first) GitHub repo after creation — picks from the
// workspace's installed App repositories; unlink lives beside each entry.
function ProjectRepoSection(props: { project: Project }) {
  const [repos, { refetch }] = createResource(
    () => props.project.id,
    async (id) => (await api.listProjectRepos(id)).repos,
  );
  const [available] = createResource(
    () => props.project.workspace_id,
    async (id) => {
      try {
        return (await api.listAvailableRepos(id)).repos;
      } catch {
        return [] as Awaited<
          ReturnType<typeof api.listAvailableRepos>
        >["repos"];
      }
    },
  );
  const [picked, setPicked] = createSignal("");
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const linkable = () =>
    (available.latest ?? []).filter(
      (a) =>
        !(repos() ?? []).some(
          (r) =>
            (r.provider ?? "github") === (a.provider ?? "github") &&
            r.owner === a.owner &&
            r.name === a.name,
        ),
    );

  async function link(e: SubmitEvent) {
    e.preventDefault();
    const repo = linkable().find(
      (r) => `${r.provider ?? "github"}:${r.full_name}` === picked(),
    );
    if (!repo) return;
    setPending(true);
    setError(null);
    try {
      await api.linkRepo(props.project.id, {
        installation_id: repo.installation_id,
        provider: repo.provider,
        owner: repo.owner,
        name: repo.name,
        default_branch: repo.default_branch,
      });
      setPicked("");
      await refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Link failed");
    } finally {
      setPending(false);
    }
  }

  async function unlink(repoId: string) {
    setError(null);
    try {
      if (
        !(await confirmDestructive({
          title: "Unlink repository",
          body: "Unlink this repo? Mirrored issues and PRs stay; syncing stops.",
          confirmLabel: "Unlink",
        }))
      )
        return;
      await api.unlinkRepo(props.project.id, repoId);
      await refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unlink failed");
    }
  }

  return (
    <>
      <Show when={(repos() ?? []).length > 0}>
        <SettingsCard>
          <For each={repos()}>
            {(r) => (
              <SettingRow
                title={
                  <span class="flex items-center gap-2 break-all">
                    <ProviderMark provider={r.provider} class="h-4 w-4 shrink-0 text-muted" />
                    {r.owner}/{r.name}
                  </span>
                }
              >
                <button type="button" onClick={() => void unlink(r.id)} class={secondaryButtonClass}>
                  Unlink
                </button>
              </SettingRow>
            )}
          </For>
        </SettingsCard>
      </Show>
      <Show
        when={linkable().length > 0}
        fallback={
          <Show when={(repos() ?? []).length === 0}>
            <p class="text-md text-muted">
              No repository linked.{" "}
              <A href="/app/settings" class="link font-semibold">Connect a git provider</A>{" "}
              and choose which repositories Relay may read.
            </p>
          </Show>
        }
      >
        <form onSubmit={link} class="flex items-start gap-2">
          <div class="w-72">
            <RepoPicker
              repos={linkable()}
              value={picked()}
              onPick={(r) => setPicked(r ? `${r.provider ?? "github"}:${r.full_name}` : "")}
            />
          </div>
          <SubmitButton pending={pending()} disabled={!picked()}>
            Link
          </SubmitButton>
        </form>
      </Show>
      <FormError message={error()} />
    </>
  );
}

// Upload an image, paste a link, or adopt the linked repo's GitHub owner
// avatar. Changes propagate to the rail via the store.
function ProjectIconSection(props: { project: Project }) {
  const projects = useProjects();
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);

  async function adoptGithub() {
    setPending(true);
    setError(null);
    try {
      await api.adoptGithubIcon(props.project.id);
      await projects.refresh();
    } catch (err) {
      setError(
        err instanceof ApiClientError && err.status === 400
          ? "Link a GitHub repository first."
          : "GitHub did not send its picture. Try again.",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <div>
      <SettingsCard>
        <PictureRow
          title="Picture"
          note="Used instead of the first letter"
          tile={<ProjectTile project={props.project} size={44} />}
          url={props.project.icon_url}
          file="project-icon"
          canEdit
          onFile={async (f) => {
            await api.uploadProjectIcon(props.project.id, f);
            await projects.refresh();
          }}
          onUrl={
            net.isLocal()
              ? undefined
              : async (u) => {
                  await api.uploadImageURL(`/api/projects/${props.project.id}/icon`, u);
                  await projects.refresh();
                }
          }
        >
          <button type="button" disabled={pending()} onClick={() => void adoptGithub()} class={secondaryButtonClass}>
            From GitHub
          </button>
        </PictureRow>
      </SettingsCard>
      <FormError message={error()} />
    </div>
  );
}

export default function ProjectPage() {
  const params = useParams<{ projectId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const projects = useProjects();

  // Legacy ?tab= links open the matching sheet once, then drop the param.
  const view = (): View | undefined => {
    const v = searchParams.view ?? searchParams.tab;
    return VIEWS.some((x) => x.id === v) ? (v as View) : undefined;
  };
  const openView = (v: View | undefined) =>
    setSearchParams({ view: v ?? undefined, tab: undefined });

  // The board became its own page — old ?view=board / ?tab=board links land
  // there instead of opening a sheet.
  createEffect(() => {
    const v = searchParams.view ?? searchParams.tab;
    if (v === "board") {
      navigate(`/app/p/${params.projectId}/board`, { replace: true });
    }
  });

  // ?briefs=1 was the briefs-panel deep link — briefs folded into reviews;
  // old links land on the review queue instead of 404ing the concept.
  createEffect(() => {
    if (searchParams.briefs) {
      setSearchParams({ briefs: undefined, view: "reviews" });
    }
  });

  // ?gh=owner/name:number deep link — opens the GitHub issue modal once,
  // then drops the param (mirrors ?pr= on the pulls view).
  createEffect(() => {
    const raw = searchParams.gh;
    const gh = Array.isArray(raw) ? raw[0] : raw;
    if (!gh) return;
    const sep = gh.lastIndexOf(":");
    const num = Number(gh.slice(sep + 1));
    if (sep > 0 && Number.isInteger(num) && num > 0) {
      openGhIssue(params.projectId, gh.slice(0, sep), num);
      setSearchParams({ gh: undefined });
    }
  });

  const [overview, { refetch: refetchOverview }] = createResource(
    () => params.projectId,
    (id) => api.projectOverview(id),
  );

  const [projectConv] = createResource(
    () => params.projectId,
    (id) => api.projectConversation(id),
  );

  // The main chat is a viewed channel for presence purposes just like a
  // named channel. Keep the target reactive; because the viewer key is per
  // tab, asserting a new project conversation replaces the old one server-side.
  let viewingTarget: { projectId: string; conversationId: string } | undefined;
  createEffect(() => {
    const convId = projectConv()?.id;
    const next = convId
      ? { projectId: params.projectId, conversationId: convId }
      : undefined;
    if (viewingTarget && !next) {
      clearPresenceTarget(viewingTarget.projectId, viewingTarget.conversationId);
    }
    if (
      next &&
      (!viewingTarget ||
        viewingTarget.projectId !== next.projectId ||
        viewingTarget.conversationId !== next.conversationId)
    ) {
      setPresenceTarget(next.projectId, next.conversationId);
    }
    viewingTarget = next;
  });
  onCleanup(() => {
    if (viewingTarget) {
      clearPresenceTarget(viewingTarget.projectId, viewingTarget.conversationId);
    }
  });

  const project = (): Project | undefined =>
    overview()?.project ??
    projects.projects()?.find((p) => p.id === params.projectId);

  return (
    <Show
      when={project() || overview.state !== "errored"}
      fallback={
        <div class="grid h-full place-content-center justify-items-center gap-3 p-6 text-center">
          <h1 class="text-xl font-semibold">This project is not here</h1>
          <p class="max-w-[44ch] text-md text-muted">It was deleted, or you are not a member of its workspace.</p>
          <A href="/app/projects" class="link text-md font-semibold">See your projects</A>
        </div>
      }
    >
      <div class="flex h-full min-h-0 flex-col">
        <ProjectHead projectId={params.projectId} project={project()} at={view() ?? "chat"} />
        <div class="relative flex min-h-0 flex-1">
          <div class="flex min-w-0 flex-1" inert={view() !== undefined}>
            <Conversation projectId={params.projectId} />
            <Show when={project()} keyed>
              {(p) => (
                <div class="hidden lg:block">
                  <ContextRail
                    project={p}
                    mainConversationId={projectConv()?.id}
                    onOpenView={openView}
                  />
                </div>
              )}
            </Show>
          </div>
          <Show when={view() !== undefined && project()}>
            {(p) => (
              <ViewPane
                view={view()!}
                project={p()}
                onClose={() => openView(undefined)}
                onProjectSaved={() => {
                  refetchOverview();
                  projects.refresh();
                }}
                onOpenView={openView}
              />
            )}
          </Show>
        </div>
      </div>
    </Show>
  );
}
