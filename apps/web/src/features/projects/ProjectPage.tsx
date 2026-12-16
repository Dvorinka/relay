import {
  ApiClientError,
  type AgentReview,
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
  Show,
} from "solid-js";
import { Avatar } from "@ark-ui/solid";
import {
  BotIcon,
  BulbIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  CommitIcon,
  DownloadIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  IssueIcon,
  PlusIcon,
  ReviewIcon,
  SettingsIcon,
  TrashIcon,
  UsersIcon,
  XIcon,
} from "../../components/icons";
import {
  ColorField,
  FormError,
  ImageURLField,
  inputClass,
  Spinner,
  SubmitButton,
  Tip,
} from "../../components/ui";
import { Select } from "../../components/Select";
import { api } from "../../lib/api";
import { copyText } from "../../lib/clipboard";
import { confirmDestructive } from "../../components/Confirm";
import { openProfile } from "../../components/ProfileModal";
import { mediaURL, net } from "../../lib/net";
import { subscribe } from "../../lib/events";
import { initials } from "../../lib/text";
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
import { RepoPicker } from "../../components/RepoPicker";
import { Conversation } from "../conversations/Conversation";
import { DevelopmentPanel, markGitHub } from "../github/GitHub";
import { GitLog } from "../github/GitLog";
import { PullRequestList } from "../github/PullRequestList";
import { IssueList } from "../issues/IssueList";
import { ProjectConfigSections } from "../issues/ProjectSettings";
import { isClosed, statusDefs, StatusDot } from "../issues/meta";
import { Reviews } from "../reviews/Reviews";
import { WebhooksSection } from "../webhooks/Webhooks";
import { openCommit } from "../github/CommitModal";
import { openGhIssue } from "../github/GitHubIssueModal";

type View =
  | "issues"
  | "pulls"
  | "reviews"
  | "development"
  | "commits"
  | "settings";

const VIEWS: { id: View; label: string }[] = [
  { id: "issues", label: "Issues" },
  { id: "pulls", label: "Pull requests" },
  { id: "reviews", label: "Reviews" },
  { id: "development", label: "Development" },
  { id: "commits", label: "Commits" },
  { id: "settings", label: "Project settings" },
];

function BoardIcon(props: { class?: string }) {
  return (
    <svg
      class={props.class}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="3" y="3" width="5" height="18" rx="1.5" />
      <rect x="10" y="3" width="5" height="12" rx="1.5" />
      <rect x="17" y="3" width="5" height="8" rx="1.5" />
    </svg>
  );
}

function HashIcon(props: { class?: string }) {
  return (
    <svg
      class={props.class}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <line x1="4" y1="9" x2="20" y2="9" />
      <line x1="4" y1="15" x2="20" y2="15" />
      <line x1="10" y1="3" x2="8" y2="21" />
      <line x1="16" y1="3" x2="14" y2="21" />
    </svg>
  );
}

function HeadButton(props: {
  title: string;
  hint?: string;
  active?: boolean;
  onClick: () => void;
  children: any;
}) {
  return (
    <Tip text={props.title} hint={props.hint} side="bottom">
      <button
        type="button"
        aria-label={props.title}
        aria-pressed={props.active}
        onClick={props.onClick}
        class={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
          props.active
            ? "bg-accent/10 text-accent"
            : "text-muted hover:bg-hover hover:text-fg"
        }`}
      >
        {props.children}
      </button>
    </Tip>
  );
}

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
    <section class="px-4 pt-4">
      <h3 class="mb-2 flex items-center text-[10.5px] font-semibold uppercase tracking-[0.07em] text-muted/80">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!closed()}
          aria-label={`${closed() ? "Expand" : "Collapse"} ${props.label}`}
          class="flex min-w-0 flex-1 items-center gap-1 text-left transition-colors hover:text-fg"
        >
          <ChevronDownIcon
            class={`h-3 w-3 shrink-0 transition-transform ${closed() ? "-rotate-90" : ""}`}
          />
          <span class="truncate">{props.label}</span>
        </button>
        <Show when={props.count !== undefined}>
          <span class="ml-auto rounded-md bg-surface px-1.5 py-0.5 text-[10px] font-medium text-muted">
            {props.count}
          </span>
        </Show>
      </h3>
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
        <p class="mb-0.5 flex items-center gap-1.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
          <span class="relative flex h-2 w-2">
            <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-500 opacity-60" />
            <span class="relative inline-flex h-2 w-2 rounded-full bg-amber-500" />
          </span>
          {working().map((t) => t.agent?.name ?? "Someone").join(", ")}{" "}
          working — {working().length} active
        </p>
      </Show>
      <form onSubmit={add} class="flex gap-1.5">
        <input
          type="text"
          value={text()}
          onInput={(e) => setText(e.currentTarget.value)}
          placeholder="Add a todo…"
          aria-label="New todo"
          class={`${inputClass} !py-1 text-[12.5px]`}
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
            class="text-[11px] font-medium text-muted transition-colors hover:text-accent"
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
              class="text-[11px] font-medium text-muted transition-colors hover:text-accent"
            >
              {selected().size === props.todos.length
                ? "Select none"
                : "Select all"}
            </button>
            <button
              type="button"
              disabled={selected().size === 0}
              onClick={() => void removeSelected()}
              class="ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-red-500 transition-colors hover:bg-red-500/10 disabled:opacity-40"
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
        fallback={<p class="text-[12px] text-muted">Nothing tracked yet.</p>}
      >
        {(t) => (
          <div
            class={`group flex items-start gap-2 rounded-md px-1 py-1 transition-colors hover:bg-hover ${
              selecting() ? "cursor-pointer" : ""
            } ${selecting() && selected().has(t.id) ? "bg-accent/5" : ""}`}
            onClick={() => {
              if (selecting()) toggleSelected(t.id);
            }}
          >
            <Show when={selecting()}>
              <span
                aria-hidden="true"
                class={`mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border transition-colors ${
                  selected().has(t.id)
                    ? "border-accent bg-accent text-white"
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
                  ? "border-accent bg-accent text-white"
                  : t.status === "in_progress"
                    ? "border-amber-500 text-transparent"
                    : "border-muted/60 text-transparent hover:border-accent"
              }`}
            >
              <CheckIcon class="h-2.5 w-2.5" />
            </button>
            <span
              class={`min-w-0 flex-1 text-[12.5px] leading-snug ${
                t.done
                  ? "text-muted line-through"
                  : t.status === "in_progress"
                    ? "font-medium"
                    : ""
              }`}
            >
              {t.content}
              <Show when={t.status === "in_progress"}>
                <span class="ml-1 text-[10.5px] font-medium text-amber-600 dark:text-amber-400">
                  in progress
                </span>
              </Show>
              <Show when={t.agent}>
                <span class="ml-1 text-[10.5px] text-muted">
                  · {t.agent!.name}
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
              class="invisible shrink-0 rounded p-0.5 text-muted transition-colors hover:text-red-500 group-hover:visible"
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

// Status-colored left edge, matching design/design.html's issue cards.
const ISSUE_EDGE: Record<string, string> = {
  backlog: "border-l-faint",
  todo: "border-l-blue-500",
  in_progress: "border-l-amber-500",
  review: "border-l-violet-500",
};

function MiniIssue(props: { project: Project; issue: Issue }) {
  return (
    <A
      href={`/app/p/${props.project.id}/i/${props.issue.id}`}
      class={`block rounded-lg border border-l-2 border-border bg-surface px-3 py-2 transition-colors hover:border-muted/60 ${
        ISSUE_EDGE[props.issue.status] ?? "border-l-border"
      }`}
    >
      <div class="flex items-baseline gap-2">
        <span class="font-mono text-[10.5px] font-medium text-accent">
          {props.project.key}-{props.issue.number}
        </span>
        <span class="min-w-0 flex-1 truncate text-[12.5px] font-medium">
          {props.issue.title}
        </span>
      </div>
      <div class="mt-1 flex items-center gap-2 text-[11px] text-muted">
        <StatusDot
          status={props.issue.status}
          defs={statusDefs(props.project)}
          class="h-1.5 w-1.5"
        />
        <Show when={props.issue.assignee}>
          {(a) => <span class="truncate">{a().name}</span>}
        </Show>
        <span class="ml-auto shrink-0">{timeAgo(props.issue.created_at)}</span>
      </div>
    </A>
  );
}

function MiniReview(props: { review: AgentReview; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={props.onOpen}
      class="block w-full rounded-lg border border-l-2 border-border border-l-violet-500 bg-surface px-3 py-2 text-left transition-colors hover:border-muted/60"
    >
      <div class="flex items-baseline gap-2">
        <span class="font-mono text-[10.5px] font-medium text-violet-500">
          REV
        </span>
        <span class="min-w-0 flex-1 truncate text-[12.5px] font-medium">
          {props.review.title}
        </span>
      </div>
      <div class="mt-1 flex items-center gap-2 text-[11px] text-muted">
        <span class="truncate">{props.review.agent.name ?? "agent"}</span>
        <span class="ml-auto shrink-0">
          {props.review.created_at ? timeAgo(props.review.created_at) : ""}
        </span>
      </div>
    </button>
  );
}

const JOURNAL_KINDS: Record<string, { label: string; dot: string }> = {
  note: { label: "note", dot: "bg-slate-400" },
  work_started: { label: "started", dot: "bg-blue-500" },
  work_finished: { label: "finished", dot: "bg-emerald-500" },
  review_submitted: { label: "review", dot: "bg-violet-500" },
  review_resolved: { label: "verdict", dot: "bg-amber-500" },
  todo_done: { label: "todo", dot: "bg-emerald-500" },
};

function JournalCard(props: { entry: JournalEntry }) {
  const meta = () =>
    JOURNAL_KINDS[props.entry.kind] ?? { label: props.entry.kind, dot: "bg-slate-400" };
  return (
    <div class="rounded-lg border border-border bg-surface px-3 py-2">
      <div class="flex items-center gap-2 text-[11px] text-muted">
        <span class={`h-1.5 w-1.5 shrink-0 rounded-full ${meta().dot}`} />
        <span class="font-medium uppercase tracking-wide text-[10px]">{meta().label}</span>
        <span class="truncate">{props.entry.actor.name}</span>
        <span class="ml-auto shrink-0">{timeAgo(props.entry.created_at)}</span>
      </div>
      <p class="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-snug">
        {props.entry.body}
      </p>
    </div>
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
    <div class="px-4 pt-4">
      <div class="relative">
        <Tip
          text="Search this project"
          hint="Qualifiers: from:name · in:KEY · has:image|file|link · mentions:name · before:/after:YYYY-MM-DD · during:YYYY-MM"
          side="bottom"
          class="block"
        >
          <input
            ref={(el) => (inputEl = el)}
            type="text"
            value={q()}
            placeholder="Search"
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
            class="h-8 w-full rounded-md border border-transparent bg-surface px-2.5 pr-7 text-[12.5px] placeholder:text-muted/70 focus:border-accent/50 focus:outline-none"
          />
        </Tip>
        <Show when={suggestions().length > 0}>
          <div class="absolute inset-x-0 top-full z-30 mt-1 overflow-hidden rounded-lg border border-border bg-surface shadow-lg">
            <p class="border-b border-border/60 px-2.5 py-1 text-[10px] font-medium uppercase tracking-wide text-faint">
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
                  class={`flex w-full items-baseline gap-2 px-2.5 py-1.5 text-left text-[12.5px] ${
                    i() === curIdx() ? "bg-accent-soft text-fg" : "text-muted hover:bg-hover"
                  }`}
                >
                  <span class="min-w-0 flex-1 truncate font-medium">{s.label}</span>
                  <span class="shrink-0 text-[10.5px] text-faint">{s.detail}</span>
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
              <p class="text-[11px] font-medium uppercase tracking-[0.07em] text-muted/80">
                {empty() ? `No results for “${props.query}”` : "Results"}
              </p>
              <Show when={r().messages.length > 1}>
                <Select
                  ariaLabel="Sort results"
                  value={sort()}
                  onChange={(v) => setSort(v as "relevant" | "newest" | "oldest")}
                  triggerClass="h-6 rounded border border-border bg-surface px-1 text-[10.5px] text-muted focus:border-accent focus:outline-none"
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
                  class="flex items-center gap-2 text-[12.5px] transition-colors hover:text-accent"
                >
                  <span class="font-mono text-[10.5px] text-accent">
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
                  class="block text-[12px] text-muted transition-colors hover:text-fg"
                >
                  <span class="font-medium text-fg">{m.author}</span>
                  {": "}
                  {m.body.slice(0, 90)}
                </A>
              )}
            </For>
            <For each={r().todos.slice(0, 3)}>
              {(t) => (
                <p class="text-[12px] text-muted">
                  {t.done ? "☑" : "☐"} {t.content}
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
  const [issues, { refetch: refetchIssues }] = createResource(
    () => props.project.id,
    async (id) => (await api.listIssues(id)).issues,
  );
  const [reviews, { refetch: refetchReviews }] = createResource(
    () => props.project.id,
    async (id) => (await api.listReviews(id, "pending")).reviews,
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
      refetchReviews();
      refetchAgents();
      refetchMembers();
      refetchDev();
      return;
    }
    if (e.project_id !== props.project.id) return;
    if (e.type.startsWith("issue.")) refetchIssues();
    if (e.type.startsWith("todo.")) refetchTodos();
    if (e.type === "journal.changed") refetchJournal();
    if (e.type.startsWith("review.")) refetchReviews();
    if (e.type === "agent.changed") {
      refetchAgents();
      refetchMembers();
    }
    if (e.type === "github.ci") refetchDev();
  });
  onCleanup(unsub);

  // PR mirrors carry github.kind="pr" — they're pull requests, not issues.
  // Counts show the full open set; cards cap at 3 with an "all" link.
  const openIssues = createMemo(() =>
    (issues.latest ?? []).filter(
      (i) => i.github?.kind !== "pr" && !isClosed(i.status, statusDefs(props.project)),
    ),
  );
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
    return ch?.name ? `#${ch.name}` : "a conversation";
  };
  const viewingLabel = (userId: string) => {
    const labels = [
      ...new Set(viewingForUser(props.project.id, userId).map(conversationLabel)),
    ];
    if (labels.length === 0) return "";
    if (labels.length === 1) return `viewing ${labels[0]}`;
    return `viewing ${labels[0]} +${labels.length - 1}`;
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
        { icon: ReviewIcon, count: reviews.latest?.length ?? 0, act: () => props.onOpenView("reviews"), tip: "Reviews" },
        { icon: CommitIcon, count: null, act: () => props.onOpenView("commits"), tip: "Recent commits" },
        { icon: UsersIcon, count: members.latest?.length ?? 0, act: toggleCollapsed, tip: "Members" },
        { icon: BotIcon, count: agents.latest?.length ?? 0, act: toggleCollapsed, tip: "Agents" },
        { icon: ClockIcon, count: null, act: toggleCollapsed, tip: "Work journal" },
        { icon: CheckIcon, count: (todos.latest ?? []).filter((t) => !t.done).length, act: toggleCollapsed, tip: "Open todos" },
      ] as const,
  );

  return (
    <Show
      when={!collapsed()}
      fallback={
        <aside class="hidden h-full w-12 shrink-0 flex-col items-center gap-1 border-l border-border bg-bg py-2 lg:flex">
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
                    <span class="absolute -bottom-0.5 -right-0.5 rounded-full bg-accent px-1 font-mono text-[8.5px] font-bold leading-3 text-white">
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
          class="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize transition-colors hover:bg-accent/40"
          onPointerDown={startDrag}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize panel"
        />
        <div class="absolute right-1.5 top-1.5 z-10">
          <Tip text="Collapse panel" hint="Shrink to icons — counts stay visible">
            <button
              type="button"
              onClick={toggleCollapsed}
              aria-label="Collapse panel"
              class="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <ChevronRightIcon class="h-3.5 w-3.5" />
            </button>
          </Tip>
        </div>
      <RailSearch
        projectId={props.project.id}
        members={(members.latest ?? []).map((m) => ({ name: m.user.name }))}
        agents={(agents.latest ?? []).map((a) => ({ name: a.name }))}
        projects={projects.projects() ?? []}
      />
      <Show when={!net.isLocal()}>
        <RailSection id="development" label="Development">
        <Show
          when={(repos.latest?.length ?? 0) > 0}
          fallback={
            <button
              type="button"
              onClick={() => props.onOpenView("development")}
              class="w-full rounded-lg border border-dashed border-border px-3 py-2.5 text-left text-[12px] text-muted transition-colors hover:border-accent hover:text-fg"
            >
              Link a GitHub repo →
            </button>
          }
        >
          <For each={repos.latest}>
            {(r) => (
              <div class="mb-1.5 flex items-center gap-2.5 rounded-lg border border-border bg-surface px-3 py-2 transition-colors hover:border-muted/60">
                <button
                  type="button"
                  onClick={() => props.onOpenView("development")}
                  class="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  <span class="text-fg">{markGitHub("h-4 w-4")}</span>
                  <span class="min-w-0">
                    <span class="block truncate text-[12.5px] font-medium">
                      {r.full_name}
                    </span>
                    <span class="block font-mono text-[10.5px] text-muted">
                      {r.default_branch}
                    </span>
                  </span>
                </button>
                <a
                  href={r.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Open ${r.full_name} on GitHub`}
                  class="shrink-0 text-muted transition-colors hover:text-fg"
                >
                  <ExternalLinkIcon class="h-3.5 w-3.5" />
                </a>
              </div>
            )}
          </For>
          <button
            type="button"
            onClick={() => props.onOpenView("development")}
            class="mt-0.5 text-[12px] text-accent hover:underline"
          >
            Branches &amp; files →
          </button>
        </Show>
        </RailSection>
      </Show>

      <RailSection id="issues" label="Open issues" count={openIssues().length}>
        <div class="flex flex-col gap-1.5">
          <For
            each={openIssues().slice(0, 3)}
            fallback={
              <p class="text-[12px] text-muted">Nothing open. Nice.</p>
            }
          >
            {(i) => <MiniIssue project={props.project} issue={i} />}
          </For>
        </div>
        <button
          type="button"
          onClick={() => props.onOpenView("issues")}
          class="mt-1.5 text-[12px] text-accent hover:underline"
        >
          All issues →
        </button>
      </RailSection>

      <Show when={(openPRs().length ?? 0) > 0 || (repos.latest?.length ?? 0) > 0}>
        <RailSection
          id="pulls"
          label="Open pull requests"
          count={openPRs().length}
        >
          <div class="flex flex-col gap-1.5">
            <For
              each={openPRs().slice(0, 3)}
              fallback={
                <p class="text-[12px] text-muted">No pull requests open.</p>
              }
            >
              {(i) => <MiniIssue project={props.project} issue={i} />}
            </For>
          </div>
          <button
            type="button"
            onClick={() => props.onOpenView("pulls")}
            class="mt-1.5 text-[12px] text-accent hover:underline"
          >
            All pull requests →
          </button>
        </RailSection>
      </Show>

      <RailSection
        id="reviews"
        label="Reviews"
        count={reviews.latest?.length ?? 0}
      >
        <div class="flex flex-col gap-1.5">
          <For
            each={(reviews.latest ?? []).slice(0, 3)}
            fallback={<p class="text-[12px] text-muted">Queue is clear.</p>}
          >
            {(r) => (
              <MiniReview
                review={r}
                onOpen={() => props.onOpenView("reviews")}
              />
            )}
          </For>
        </div>
        <button
          type="button"
          onClick={() => props.onOpenView("reviews")}
          class="mt-1.5 text-[12px] text-accent hover:underline"
        >
          All reviews →
        </button>
      </RailSection>

      <Show when={!net.isLocal()}>
        <RailSection id="journal" label="Work journal">
          <div class="flex max-h-64 flex-col gap-1.5 overflow-y-auto pr-0.5">
            <For
              each={(journal.latest ?? []).slice(0, 12)}
              fallback={
                <p class="text-[12px] text-muted">
                  Agent milestones and handoff notes will appear here.
                </p>
              }
            >
              {(entry) => <JournalCard entry={entry} />}
            </For>
          </div>
        </RailSection>
      </Show>

      <Show when={commits().length > 0 || (repos.latest?.length ?? 0) > 0}>
        <RailSection id="commits" label="Commits">
          <ul class="divide-y divide-border rounded-lg border border-border bg-surface">
            <For
              each={commits()}
              fallback={
                <li class="px-3 py-2 text-[12px] text-muted">
                  {repos.state === "ready" && (repos.latest?.length ?? 0) === 0
                    ? "Link a repo to see commits."
                    : "No commits fetched."}
                </li>
              }
            >
              {(c) => (
                <li class="px-3 py-2">
                  <div class="flex items-baseline gap-2">
                    <span class="shrink-0 font-mono text-[10.5px] font-medium text-accent">
                      {c.sha.slice(0, 7)}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        openCommit(props.project.id, c.repo, c.sha)
                      }
                      class="min-w-0 flex-1 truncate text-left text-[12.5px] hover:underline"
                    >
                      {c.message}
                    </button>
                  </div>
                  <div class="mt-0.5 flex items-center gap-2 text-[11px] text-muted">
                    <span class="truncate">{c.author}</span>
                    <span class="ml-auto shrink-0 font-mono text-[10px]">
                      {c.repo}
                    </span>
                    <span class="shrink-0">{timeAgo(c.date)}</span>
                  </div>
                </li>
              )}
            </For>
          </ul>
          <button
            type="button"
            onClick={() => props.onOpenView("commits")}
            class="mt-1.5 text-[12px] text-accent hover:underline"
          >
            All commits →
          </button>
        </RailSection>
      </Show>

      <RailSection id="members" label="Members" count={members.latest?.length}>
        <div class="flex flex-col gap-1">
          <For each={members.latest}>
            {(m) => (
              <button
                type="button"
                onClick={() => openProfile(m.user.id, "user")}
                class={`flex items-center gap-2.5 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-hover ${
                  offline(m.user.id) ? "opacity-55" : ""
                }`}
              >
                <span class="relative shrink-0">
                  <Avatar.Root class="flex h-6 w-6 items-center justify-center rounded-full bg-surface">
                    <Avatar.Fallback class="text-[10px] font-semibold text-muted">
                      {initials(m.user.name)}
                    </Avatar.Fallback>
                    <Avatar.Image
                      src={mediaURL(m.user.avatar_url)}
                      alt=""
                      class="h-full w-full rounded-full object-cover"
                    />
                  </Avatar.Root>
                  <Show when={isOnline(m.user.id)}>
                    <span class="absolute -bottom-px -right-px h-2 w-2 rounded-full border border-surface bg-emerald-500" />
                  </Show>
                </span>
                <span class="min-w-0 flex-1 text-[12.5px]">
                  <span class="block truncate">
                    {m.user.name}
                    <Show when={m.user.id === session.user()?.id}>
                      <span class="text-muted"> (you)</span>
                    </Show>
                  </span>
                  <Show when={viewingLabel(m.user.id)}>
                    {(label) => (
                      <span class="block truncate text-[10.5px] leading-tight text-accent">
                        {label()}
                      </span>
                    )}
                  </Show>
                </span>
                <Show when={m.role !== "member"}>
                  <span class="text-[10.5px] text-muted">{m.role}</span>
                </Show>
              </button>
            )}
          </For>
        </div>
      </RailSection>

      <Show when={(agents.latest ?? []).length > 0}>
        <RailSection id="agents" label="Agents" count={agents.latest?.length}>
          <div class="flex flex-col gap-1">
            <For each={agents.latest}>
              {(a) => (
                <button
                  type="button"
                  onClick={() => openProfile(a.id, "agent")}
                  class="flex items-center gap-2.5 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-hover"
                >
                  <Avatar.Root class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-surface">
                    <Avatar.Fallback class="text-[10px] font-semibold text-muted">
                      {initials(a.name)}
                    </Avatar.Fallback>
                    <Avatar.Image
                      src={mediaURL(a.avatar_url)}
                      alt=""
                      class="h-full w-full rounded-full object-cover"
                    />
                  </Avatar.Root>
                  <span class="min-w-0 flex-1 truncate text-[12.5px]">
                    {a.name}
                  </span>
                  <span class="text-[10.5px] text-muted">agent</span>
                </button>
              )}
            </For>
          </div>
        </RailSection>
      </Show>

      <RailSection
        id="todos"
        label="Todos"
        count={(todos.latest ?? []).filter((t) => !t.done).length}
      >
        <TodoList
          projectId={props.project.id}
          todos={todos.latest ?? []}
          onChanged={refetchTodos}
        />
      </RailSection>
      </aside>
    </Show>
  );
}

// ViewSheet hosts the heavyweight surfaces (board, full issue list, reviews,
// GitHub, webhooks) as a right-side sheet over the chat - the chat stays the
// page's spine; nothing navigates away.
function ViewSheet(props: {
  view: View;
  project: Project;
  onClose: () => void;
  onProjectSaved: () => void;
  onOpenView: (v: View) => void;
}) {
  createEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });

  const label = () => VIEWS.find((v) => v.id === props.view)?.label ?? "";

  return (
    <div class="fixed inset-0 z-40 flex justify-end">
      <button
        type="button"
        aria-label="Close panel"
        class="absolute inset-0 bg-black/30"
        onClick={props.onClose}
      />
      <div
        role="dialog"
        aria-label={label()}
        class="relative z-10 flex h-full w-full flex-col border-l border-border bg-bg shadow-2xl sm:w-[min(760px,92vw)]"
      >
        <div class="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
          <h2 class="text-[13.5px] font-semibold">{label()}</h2>
          <span class="font-mono text-[11px] text-muted">
            {props.project.key}
          </span>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="Close"
            class="ml-auto flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <XIcon class="h-4 w-4" />
          </button>
        </div>
        <div class="flex min-h-0 flex-1 flex-col">
          <Show when={props.view === "issues"}>
            <IssueList project={props.project} />
          </Show>
          <Show when={props.view === "pulls"}>
            <PullRequestList projectId={props.project.id} />
          </Show>
          <Show when={props.view === "reviews"}>
            <Reviews project={props.project} />
          </Show>
          <Show when={props.view === "development"}>
            <DevelopmentPanel
              projectId={props.project.id}
              workspaceId={props.project.workspace_id}
            />
          </Show>
          <Show when={props.view === "commits"}>
            <GitLog projectId={props.project.id} />
          </Show>
          <Show when={props.view === "settings"}>
            <div class="min-h-0 flex-1 overflow-y-auto">
              <div class="mx-auto w-full max-w-2xl px-6 py-6">
                <ProjectDetailsSection project={props.project} />
                <ProjectIconSection project={props.project} />
                <ProjectConfigSections
                  project={props.project}
                  onSaved={props.onProjectSaved}
                />
                <ProjectRepoSection project={props.project} />
                <WebhooksSection projectId={props.project.id} />
              </div>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}

// Rename/recolor an existing project. PATCH /api/projects/:id — the store
// refresh repaints the rail and header.
function ProjectDetailsSection(props: { project: Project }) {
  const projects = useProjects();
  const [error, setError] = createSignal<string | null>(null);
  const [saved, setSaved] = createSignal(false);
  const [pending, setPending] = createSignal(false);
  const [color, setColor] = createSignal(props.project.color || "#06b6d4");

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
    <div class="mb-6">
      <h3 class="mb-2 text-[13px] font-semibold">Project</h3>
      <form onSubmit={onSubmit} class="flex flex-col gap-3">
        <div class="flex items-center gap-3">
          <label class="w-20 text-[12px] text-muted" for="pd-name">
            Name
          </label>
          <input
            id="pd-name"
            name="name"
            required
            maxlength={80}
            value={props.project.name}
            class={`${inputClass} max-w-xs`}
          />
          <input type="hidden" name="color" value={color()} />
          <ColorField
            value={color()}
            onPick={setColor}
            label="Project color"
          />
        </div>
        <div class="flex items-start gap-3">
          <label class="w-20 pt-2 text-[12px] text-muted" for="pd-desc">
            Description
          </label>
          <textarea
            id="pd-desc"
            name="description"
            rows={2}
            value={props.project.description}
            class={`${inputClass} flex-1 resize-none`}
          />
        </div>
        <div class="flex items-center gap-2 pl-[92px]">
          <SubmitButton pending={pending()}>Save</SubmitButton>
          <Show when={saved()}>
            <span class="text-[12px] text-accent-ink">Saved</span>
          </Show>
        </div>
      </form>
      <FormError message={error()} />
    </div>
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
          (r) => r.owner === a.owner && r.name === a.name,
        ),
    );

  async function link(e: SubmitEvent) {
    e.preventDefault();
    const repo = linkable().find(
      (r) => `${r.owner}/${r.name}` === picked(),
    );
    if (!repo) return;
    setPending(true);
    setError(null);
    try {
      await api.linkRepo(props.project.id, {
        installation_id: repo.installation_id,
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
    <div class="mb-6">
      <h3 class="mb-2 text-[13px] font-semibold">GitHub</h3>
      <For each={repos() ?? []}>
        {(r) => (
          <div class="mb-1.5 flex items-center gap-2 text-[12.5px]">
            <span class="min-w-0 flex-1 truncate font-mono text-muted">
              {r.owner}/{r.name}
            </span>
            <button
              type="button"
              onClick={() => void unlink(r.id)}
              class="shrink-0 rounded px-1.5 py-0.5 text-[11.5px] text-muted hover:bg-hover hover:text-fg"
            >
              unlink
            </button>
          </div>
        )}
      </For>
      <Show
        when={linkable().length > 0}
        fallback={
          <Show when={(repos() ?? []).length === 0}>
            <p class="text-[12px] text-muted">
              {(available.latest?.length ?? 0) === 0
                ? "Install the GitHub App on a repository first (Settings → GitHub App)."
                : "No unlinked repositories available."}
            </p>
          </Show>
        }
      >
        <form onSubmit={link} class="flex items-start gap-2">
          <div class="w-72">
            <RepoPicker
              repos={linkable()}
              value={picked()}
              onPick={(r) => setPicked(r?.full_name ?? "")}
            />
          </div>
          <SubmitButton pending={pending()} disabled={!picked()}>
            Link
          </SubmitButton>
        </form>
      </Show>
      <FormError message={error()} />
    </div>
  );
}

// Project icon: upload an image, adopt the linked repo's GitHub owner avatar,
// or download the current one. Changes propagate to the rail via the store.
function ProjectIconSection(props: { project: Project }) {
  const projects = useProjects();
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);

  async function onFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const f = input.files?.[0];
    input.value = "";
    if (!f) return;
    setPending(true);
    setError(null);
    try {
      await api.uploadProjectIcon(props.project.id, f);
      await projects.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setPending(false);
    }
  }

  async function adoptGithub() {
    setPending(true);
    setError(null);
    try {
      await api.adoptGithubIcon(props.project.id);
      await projects.refresh();
    } catch (err) {
      setError(
        err instanceof ApiClientError && err.status === 400
          ? "Link a GitHub repository first"
          : err instanceof Error
            ? err.message
            : "Could not fetch the GitHub avatar",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <div class="mb-6">
      <h3 class="mb-2 text-[13px] font-semibold">Project icon</h3>
      <div class="flex items-center gap-3">
        <Show
          when={props.project.icon_url}
          fallback={
            <span class="flex h-10 w-10 items-center justify-center rounded-lg border border-border bg-surface text-[13px] font-medium text-muted">
              {initials(props.project.name)}
            </span>
          }
        >
          {(url) => (
            <img
              src={mediaURL(url())}
              alt=""
              class="h-10 w-10 rounded-lg border border-border object-cover"
            />
          )}
        </Show>
        <p class="min-w-0 flex-1 text-[12px] text-muted">
          Shown in the rail and header instead of the project key.
        </p>
        <Show when={props.project.icon_url}>
          {(url) => (
            <a
              href={url().startsWith("blob:") ? url() : mediaURL(`${url()}?download=1`)}
              download="project-icon"
              title="Download icon"
              aria-label="Download project icon"
              class="rounded-md border border-border bg-surface p-1.5 text-muted hover:bg-hover hover:text-fg"
            >
              <DownloadIcon class="h-3.5 w-3.5" />
            </a>
          )}
        </Show>
        <label
          class={`relative cursor-pointer rounded-md border border-border bg-surface px-2.5 py-1 text-[12px] hover:bg-hover ${pending() ? "pointer-events-none opacity-60" : ""}`}
        >
          <input
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp,image/avif,image/bmp,image/x-icon"
            class="sr-only"
            onChange={onFile}
          />
          Upload
        </label>
        <button
          type="button"
          disabled={pending()}
          onClick={() => void adoptGithub()}
          class="rounded-md border border-border bg-surface px-2.5 py-1 text-[12px] hover:bg-hover disabled:opacity-60"
          title="Use the linked repository's GitHub owner avatar"
        >
          Use GitHub icon
        </button>
      </div>
      <Show when={!net.isLocal()}>
        <div class="mt-2 max-w-sm">
          <ImageURLField
            onSubmit={async (u) => {
              setPending(true);
              setError(null);
              try {
                await api.uploadImageURL(
                  `/api/projects/${props.project.id}/icon`,
                  u,
                );
                await projects.refresh();
              } finally {
                setPending(false);
              }
            }}
          />
        </div>
      </Show>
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

  const [channelCopied, setChannelCopied] = createSignal(false);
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

  // The project's own conversation id is the channel id agents address —
  // copy it so the user can paste it straight into an agent's harness.
  async function copyChannelId() {
    const conv = projectConv() ?? (await api.projectConversation(params.projectId));
    if (await copyText(conv.id)) {
      setChannelCopied(true);
      setTimeout(() => setChannelCopied(false), 1500);
    }
  }

  const project = (): Project | undefined =>
    overview()?.project ??
    projects.projects()?.find((p) => p.id === params.projectId);

  return (
    <div class="flex h-full min-h-0">
      <div class="flex min-w-0 flex-1 flex-col">
        <header class="flex h-14 min-w-0 shrink-0 items-center gap-2 border-b border-border px-3 sm:gap-3 sm:px-4">
          <Show
            when={project()}
            fallback={
              <Show
                when={overview.state === "errored"}
                fallback={<Spinner class="h-4 w-4" />}
              >
                <button
                  type="button"
                  class="text-[13px] text-muted hover:text-fg"
                  onClick={() => navigate("/app")}
                >
                  Project not found — back home
                </button>
              </Show>
            }
          >
            {(p) => (
              <>
                <span
                  class="h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{ "background-color": p().color ?? "var(--accent)" }}
                />
                <Show when={p().icon_url}>
                  {(url) => (
                    <img
                      src={mediaURL(url())}
                      alt=""
                      class="h-5.5 w-5.5 shrink-0 rounded-md object-cover"
                    />
                  )}
                </Show>
                <h1 class="min-w-0 truncate text-[14.5px] font-semibold tracking-tight">
                  {p().name}
                </h1>
                <Show when={p().description}>
                  <span class="hidden truncate text-[12.5px] text-muted md:inline">
                    {p().description}
                  </span>
                </Show>
              </>
            )}
          </Show>
          <div class="ml-auto flex shrink-0 items-center gap-0.5 overflow-x-auto sm:gap-1">
            <HeadButton
              title="Board"
              hint="Kanban of this project's issues — opens a full-page view."
              onClick={() => navigate(`/app/p/${params.projectId}/board`)}
            >
              <BoardIcon class="h-4 w-4" />
            </HeadButton>
            <HeadButton
              title="Issues"
              hint="Local Relay issues plus mirrored GitHub issues. Pull requests sit under their own icon."
              active={view() === "issues"}
              onClick={() =>
                openView(view() === "issues" ? undefined : "issues")
              }
            >
              <IssueIcon class="h-4 w-4" />
            </HeadButton>
            <Show when={!net.isLocal()}>
              <HeadButton
                title="Pull requests"
                hint="PRs mirrored from the linked GitHub repository — open and closed."
                active={view() === "pulls"}
                onClick={() =>
                  openView(view() === "pulls" ? undefined : "pulls")
                }
              >
                <GitPullRequestIcon class="h-4 w-4" />
              </HeadButton>
              <HeadButton
                title="Commits"
                hint="Recent commits on the linked repository's default branch."
                active={view() === "commits"}
                onClick={() =>
                  openView(view() === "commits" ? undefined : "commits")
                }
              >
                <GitBranchIcon class="h-4 w-4" />
              </HeadButton>
            </Show>
            <HeadButton
              title="Ideas"
              hint="Brainstorm boards — sketches and mindmaps that convert into issues."
              onClick={() => navigate(`/app/ideas?project=${params.projectId}`)}
            >
              <BulbIcon class="h-4 w-4" />
            </HeadButton>
            <HeadButton
              title="Reviews"
              hint="Agent work waiting for your approval — the review queue."
              active={view() === "reviews"}
              onClick={() =>
                openView(view() === "reviews" ? undefined : "reviews")
              }
            >
              <ReviewIcon class="h-4 w-4" />
            </HeadButton>
            <HeadButton
              title="Project settings"
              hint="Issue lanes, linked folder, brief policy, repositories and webhooks."
              active={view() === "settings"}
              onClick={() =>
                openView(view() === "settings" ? undefined : "settings")
              }
            >
              <SettingsIcon class="h-4 w-4" />
            </HeadButton>
            <HeadButton
              title={channelCopied() ? "Channel ID copied" : "Copy channel ID"}
              hint="Copies this channel's conversation id — paste it to an agent's harness to address this channel directly."
              onClick={() => void copyChannelId()}
            >
              <Show
                when={channelCopied()}
                fallback={<HashIcon class="h-4 w-4" />}
              >
                <CheckIcon class="h-4 w-4" />
              </Show>
            </HeadButton>
          </div>
        </header>

        <Conversation projectId={params.projectId} />
      </div>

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

      <Show when={view() !== undefined && project()} keyed>
        {(p) => (
          <ViewSheet
            view={view()!}
            project={p}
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
  );
}
