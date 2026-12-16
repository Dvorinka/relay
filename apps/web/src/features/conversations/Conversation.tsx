import { Avatar, Dialog } from "@ark-ui/solid";
import {
  ApiClientError,
  type Attachment,
  type Conversation as ApiConversation,
  type Mentionables,
  type Message,
  type LinkedRepo,
  type MessageEdit,
  type Reaction,
  type ScheduledMessage,
  type ReadReceipt,
  type Thread,
  type ThreadSummary,
} from "@relay/api-client";
import { A, useNavigate, useSearchParams } from "@solidjs/router";
import {
  createEffect,
  createResource,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
  createMemo,
} from "solid-js";
import { Portal } from "solid-js/web";
import {
  BookmarkIcon,
  BotIcon,
  CheckIcon,
  ChevronLeftIcon,
  ClockIcon,
  CopyIcon,
  DotsIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileIcon,
  FolderIcon,
  ForwardIcon,
  IssueIcon,
  LinkIcon,
  LockIcon,
  MaximizeIcon,
  MinimizeIcon,
  PaperclipIcon,
  PencilIcon,
  PinIcon,
  ReplyIcon,
  TagIcon,
  ThreadIcon,
  TrashIcon,
  XIcon,
} from "../../components/icons";
import {
  FormError,
  inputClass,
  primaryButtonClass,
  Spinner,
  SubmitButton,
  Tip,
} from "../../components/ui";
import { Select } from "../../components/Select";
import { api } from "../../lib/api";
import { copyImage, copyText } from "../../lib/clipboard";
import { confirmDestructive } from "../../components/Confirm";
import { openProfile } from "../../components/ProfileModal";
import { subscribe } from "../../lib/events";
import { loadNameColors, nameColorFor } from "../../lib/namecolors";
import { attachmentMarker, stripMarkerText } from "../../lib/markers";
import { tagChip } from "../../lib/tagcolor";
import { mediaURL, net } from "../../lib/net";
import { horizontalSwipe } from "../../lib/swipe";
import { createTouchHold } from "../../lib/touchhold";
import { useNarrow } from "../../stores/nav";
import {
  isQueuedError,
  queuedMessages,
  queuedUploadBlob,
  removeOutboxEntry,
  type QueuedMessage,
} from "../../lib/offline";
import { Markdown, renderMarkdown } from "../../lib/markdown";
import { markGitHub } from "../github/GitHub";
import { LinkPreview } from "../../components/LinkPreview";
import { OpsBanner, opsFrameCls, opsMetaOf } from "../../components/OpsCard";
import { formatBytes, initials, messagePreview } from "../../lib/text";
import { useProjects } from "../../stores/projects";
import { isSaved, seedSaved, toggleSaved } from "../../stores/saved";
import { useSession } from "../../stores/session";
import { useChatStyle, useClock } from "../../stores/theme";
import { timeAgo, timeUntil } from "../../lib/time";
import { refreshUnread } from "../../stores/unread";

const PAGE_SIZE = 50;
const MAX_FILE_MIB = 25;
const MAX_FILE_BYTES = MAX_FILE_MIB * 1024 * 1024;
// Matches the API's attachment_ids maxItems.
const MAX_ATTACHMENTS = 20;
// Quick-react set on the hover toolbar.
const QUICK_REACTIONS = ["👀", "✅", "❤️", "🎉"];

// First bare http(s) link in a body — the preview card anchors to it.
const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/;
function firstLink(body: string): string | null {
  const m = body.match(URL_RE);
  return m ? m[0].replace(/[.,;:!?'"’”()\]]+$/, "") : null;
}

// Slash commands typed at the start of a draft. `args` marks commands that
// need a tail ("/todo buy milk"); the composer suggests these when the text
// starts with "/" and dispatches them in send().
const SLASH_COMMANDS: { name: string; desc: string; args?: string }[] = [
  { name: "thread", desc: "start a thread here", args: "<title>" },
  { name: "channel", desc: "create a channel in this project", args: "<name>" },
  { name: "threads", desc: "list all threads" },
  { name: "todo", desc: "add a task to this project", args: "<task>" },
  { name: "issue", desc: "create an issue and link it here", args: "<title>" },
  { name: "bug", desc: "file a bug on the linked GitHub repo", args: "<what's broken>" },
  { name: "enhancement", desc: "file an enhancement on the linked GitHub repo", args: "<what to add>" },
  { name: "silent", desc: "post without notifying anyone", args: "<message>" },
  { name: "me", desc: "post an action line — /me waves", args: "<action>" },
  { name: "tag", desc: "tag your next message", args: "<tag>" },
  { name: "inbox", desc: "jump to your inbox" },
  { name: "overview", desc: "cross-project overview" },
  { name: "board", desc: "open this project's board" },
  { name: "issues", desc: "open the issue list" },
  { name: "pulls", desc: "open pull requests" },
  { name: "allpulls", desc: "pull requests across the workspace" },
  { name: "commits", desc: "recent commits on linked repos" },
  { name: "reviews", desc: "open the review queue" },
  { name: "ideas", desc: "open this project's ideas board" },
  { name: "settings", desc: "open settings" },
  { name: "projects", desc: "back to the project list" },
  { name: "clear", desc: "wipe the channel (asks first)" },
  { name: "new", desc: "fresh start — wipe the channel" },
];

// Shift+hover expands the toolbar with the heavy actions (pin / copy link /
// forward), Discord-style. Listeners attach once, lazily.
const [shiftHeld, setShiftHeld] = createSignal(false);
let shiftTracked = false;
const { clockFormat } = useClock();
function trackShift() {
  if (shiftTracked) return;
  shiftTracked = true;
  window.addEventListener("keydown", (e) => {
    if (e.key === "Shift") setShiftHeld(true);
  });
  window.addEventListener("keyup", (e) => {
    if (e.key === "Shift") setShiftHeld(false);
  });
  window.addEventListener("blur", () => setShiftHeld(false));
}

type PendingAttachment = {
  localId: string;
  file: File;
  previewUrl: string | null;
  // "queued" = bytes parked in the outbox; replays on reconnect. The
  // attachmentId is the outbox placeholder ("att:…"), not a server id.
  status: "uploading" | "ready" | "queued" | "error";
  attachmentId?: string;
  error?: string;
  // The exact [image N]/[filename] token inserted into the draft on stage.
  // Removed with the entry when its upload fails or its chip is removed,
  // so the draft never keeps a dead token.
  marker?: string;
  // Restored-from-localStorage entries carry a stub File (0 bytes); size
  // keeps the real byte count for the chip's label.
  size?: number;
};

// Staged attachments live outside the component, keyed by conversation, so
// navigating to Inbox and back keeps them — File objects can't survive
// localStorage. Entries (and their object URLs) live until the chip is
// removed, the message sends, or the app reloads.
const pendingDrafts = new Map<string, PendingAttachment[]>();

// Author palette: deterministic hue per name, Element-style. Token-safe in
// both themes because these stay readable on bg/surface.
const AUTHOR_COLORS = [
  "#0d9488", "#3b82f6", "#8b5cf6", "#db2777",
  "#ca8a04", "#16a34a", "#f43f5e", "#0ea5e9",
] as const;

function authorColor(name: string): string {
  const custom = nameColorFor(name);
  if (custom) return custom;
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return AUTHOR_COLORS[h % AUTHOR_COLORS.length] ?? "#0d9488";
}

function shortTime(iso: string): string {
  const f = clockFormat();
  return new Date(iso).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: f === "system" ? undefined : f === "12",
  });
}

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
}

// Discord-style group header stamp: "Today at 09:03", "Yesterday at 09:03".
function stamp(iso: string): string {
  return `${dayLabel(iso)} at ${shortTime(iso)}`;
}



function MessageAvatar(props: { message: Message; small?: boolean; tiny?: boolean }) {
  const m = () => props.message;
  // Clicking an avatar opens the author's detail page - user or agent.
  const href = () => {
    const a = m().author;
    if (a.id) return a.kind === "agent" ? `/app/ag/${a.id}` : `/app/u/${a.id}`;
    return undefined;
  };
  const size = () =>
    props.tiny ? "h-4 w-4" : props.small ? "h-7 w-7" : "h-10 w-10";
  const avatar = (
    <Avatar.Root
      class={`mt-0.5 flex shrink-0 items-center justify-center rounded-full border border-border ${size()}`}
    >
      <Avatar.Fallback
        class={props.tiny ? "text-[7px] font-semibold" : props.small ? "text-[10px] font-semibold" : "text-[13px] font-semibold"}
        style={{
          color: authorColor(m().author.name),
          "background-color": `color-mix(in srgb, ${authorColor(m().author.name)} 14%, transparent)`,
        }}
      >
        {initials(m().author.name)}
      </Avatar.Fallback>
      <Avatar.Image
        src={mediaURL(m().author.avatar_url)}
        alt=""
        class="h-full w-full rounded-full object-cover"
      />
    </Avatar.Root>
  );
  return (
    <Show when={href()} fallback={avatar} keyed>
      {(h) => (
        <A
          href={h}
          onClick={(e) => profileClick(e, m().author.id!, m().author.kind)}
          aria-label={`Open ${m().author.name}'s profile`}
          class="shrink-0 rounded-full transition-opacity hover:opacity-80"
        >
          {avatar}
        </A>
      )}
    </Show>
  );
}

// Plain left-click opens the profile modal; middle-/modified-clicks still
// navigate to the full profile page.
function profileClick(e: MouseEvent, id: string, kind: string) {
  if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    openProfile(id, kind);
  }
}

// The reply strip above a replied message: curved arrow + parent author +
// one-line snippet. Clicking jumps to the original (pages history until it
// mounts). Deleted parents render a muted, non-clickable placeholder.
function ReplyStrip(props: {
  parent: NonNullable<Message["parent"]>;
  onJump?: (messageId: string) => void;
}) {
  return (
    <div
      class={`mb-0.5 flex min-w-0 items-center gap-1.5 text-[12px] text-muted ${
        !props.parent.deleted && props.onJump
          ? "-mx-1 w-fit max-w-full cursor-pointer rounded px-1 transition-colors hover:bg-hover"
          : ""
      }`}
      role={!props.parent.deleted && props.onJump ? "button" : undefined}
      title={!props.parent.deleted ? "Jump to original message" : undefined}
      onClick={() => {
        if (!props.parent.deleted) props.onJump?.(props.parent.id);
      }}
    >
      <ReplyIcon class="h-3.5 w-3.5 shrink-0 text-faint" />
      <Show
        when={!props.parent.deleted}
        fallback={<span class="italic">Original message was deleted</span>}
      >
        <span
          class="shrink-0 font-semibold"
          style={{ color: authorColor(props.parent.author) }}
        >
          {props.parent.author}
        </span>
        <span class="truncate text-muted/80">{props.parent.preview}</span>
      </Show>
    </div>
  );
}

function ReactionRow(props: {
  messageId: string;
  reactions: Reaction[];
  onChange: (reactions: Reaction[]) => void;
}) {
  async function toggle(emoji: string) {
    try {
      const res = await api.toggleReaction(props.messageId, emoji);
      props.onChange(res.reactions);
    } catch {
      // transient - the SSE reaction.updated frame keeps the truth
    }
  }
  return (
    <Show when={(props.reactions ?? []).length > 0}>
      <div class="mt-1 flex flex-wrap gap-1">
        <For each={props.reactions ?? []}>
          {(r) => (
            <button
              type="button"
              title={r.names.join(", ")}
              onClick={() => void toggle(r.emoji)}
              class={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-[12px] transition-colors ${
                r.mine
                  ? "border-accent/60 bg-accent-soft text-accent-ink"
                  : "border-border bg-surface text-muted hover:border-border-hi hover:text-fg"
              }`}
            >
              <span>{r.emoji}</span>
              <span class="font-medium">{r.count}</span>
            </button>
          )}
        </For>
      </div>
    </Show>
  );
}

// Named agent read receipts — "seen by" row under a message. Only agents
// appear (the author's own receipt is excluded server-side); hovering shows
// who read it and when. Users' own reads stay private.
function ReadByRow(props: { readBy: ReadReceipt[] }) {
  const names = () =>
    props.readBy
      .map((r) => `${r.name} · ${timeAgo(r.read_at)}`)
      .join("\n");
  return (
    <Show when={props.readBy.length > 0}>
      <div
        class="mt-1 flex items-center gap-1.5 text-[11px] text-faint"
        title={names()}
      >
        <span>Seen by</span>
        <div class="flex -space-x-1">
          <For each={props.readBy.slice(0, 6)}>
            {(r) => (
              <Avatar.Root
                class="flex h-4.5 w-4.5 items-center justify-center rounded-full border border-bg"
              >
                <Avatar.Fallback
                  class="text-[7px] font-semibold"
                  style={{
                    color: authorColor(r.name),
                    "background-color": `color-mix(in srgb, ${authorColor(r.name)} 18%, var(--color-surface))`,
                  }}
                >
                  {initials(r.name)}
                </Avatar.Fallback>
                <Avatar.Image
                  src={mediaURL(r.avatar_url)}
                  alt={r.name}
                  class="h-full w-full rounded-full object-cover"
                />
              </Avatar.Root>
            )}
          </For>
        </div>
        <span class="truncate">
          {props.readBy.map((r) => r.name).join(", ")}
        </span>
      </div>
    </Show>
  );
}

function AttachmentView(props: { projectId: string; attachment: Attachment }) {
  const url = () =>
    mediaURL(api.attachmentURL(props.projectId, props.attachment.id));
  return (
    <Show
      when={props.attachment.content_type.startsWith("image/")}
      fallback={
        <a
          href={url()}
          download={props.attachment.filename}
          class="inline-flex max-w-full items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-[13px] transition-colors hover:bg-hover"
        >
          <FileIcon class="h-4 w-4 shrink-0 text-muted" />
          <span class="truncate">{props.attachment.filename}</span>
          <span class="shrink-0 text-muted">
            {formatBytes(props.attachment.size_bytes)}
          </span>
        </a>
      }
    >
      <ImageLightbox url={url()} filename={props.attachment.filename} />
    </Show>
  );
}

// Right-click menu for image attachments, shown on the inline thumb and
// inside the lightbox: view, copy the image bytes, save, copy the link.
function ImageMenu(props: {
  x: number;
  y: number;
  url: string;
  filename: string;
  onView?: () => void;
  onClose: () => void;
}) {
  createEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });
  const item =
    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] text-fg transition-colors hover:bg-hover";

  async function copy() {
    props.onClose();
    if (!(await copyImage(props.url))) await copyText(props.url);
  }

  async function save() {
    props.onClose();
    try {
      const blob = await (await fetch(props.url)).blob();
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href;
      a.download = props.filename || "image";
      a.click();
      URL.revokeObjectURL(href);
    } catch {
      window.open(props.url, "_blank", "noopener");
    }
  }

  return (
    <>
      <div
        class="fixed inset-0 z-[60]"
        onPointerDown={props.onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          props.onClose();
        }}
      />
      <div
        class="fixed z-[61] w-48 overflow-hidden rounded-xl border border-border bg-surface p-1 shadow-xl"
        style={{
          left: `${Math.min(props.x, window.innerWidth - 200)}px`,
          top: `${Math.min(props.y, window.innerHeight - 240)}px`,
        }}
      >
        <Show when={props.onView}>
          {(view) => (
            <button
              type="button"
              onClick={() => {
                props.onClose();
                view()();
              }}
              class={item}
            >
              <MaximizeIcon class="h-4 w-4 text-faint" />
              View image
            </button>
          )}
        </Show>
        <button
          type="button"
          onClick={() => {
            props.onClose();
            window.open(props.url, "_blank", "noopener");
          }}
          class={item}
        >
          <ExternalLinkIcon class="h-4 w-4 text-faint" />
          Open original
        </button>
        <button type="button" onClick={() => void copy()} class={item}>
          <CopyIcon class="h-4 w-4 text-faint" />
          Copy image
        </button>
        <button type="button" onClick={() => void save()} class={item}>
          <DownloadIcon class="h-4 w-4 text-faint" />
          Save image
        </button>
        <button
          type="button"
          onClick={() => {
            props.onClose();
            void copyText(props.url);
          }}
          class={item}
        >
          <LinkIcon class="h-4 w-4 text-faint" />
          Copy image link
        </button>
        <button
          type="button"
          onClick={() => {
            props.onClose();
            void copyText(props.filename);
          }}
          class={item}
        >
          <FileIcon class="h-4 w-4 text-faint" />
          Copy filename
        </button>
      </div>
    </>
  );
}

// Click-to-zoom for image attachments: inline thumb opens a lightbox modal
// instead of navigating away. Esc/backdrop close; "Open original" is the
// escape hatch for a full-tab view. Right-click offers the quick-action
// menu on both surfaces.
function ImageLightbox(props: { url: string | undefined; filename: string }) {
  const [open, setOpen] = createSignal(false);
  const [menu, setMenu] = createSignal<{ x: number; y: number } | null>(null);
  const openMenu = (e: MouseEvent) => {
    if (!props.url) return;
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY });
  };
  createEffect(() => {
    if (!open()) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });
  return (
    <>
      <button
        type="button"
        disabled={!props.url}
        onClick={() => setOpen(true)}
        onContextMenu={openMenu}
        aria-label={`View ${props.filename}`}
        class="block w-fit cursor-zoom-in"
      >
        <img
          src={props.url ?? ""}
          alt={props.filename}
          loading="lazy"
          class="max-h-[30rem] max-w-full rounded-xl border border-border object-contain sm:max-w-[560px]"
        />
      </button>
      <Show when={open() && props.url}>
        <Portal>
          <div
            class="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
            role="dialog"
            aria-label={props.filename}
            onClick={(e) => {
              if (e.target === e.currentTarget) setOpen(false);
            }}
          >
            <div class="flex max-h-full max-w-full flex-col items-center gap-2">
              <img
                src={props.url}
                alt={props.filename}
                onContextMenu={openMenu}
                class="max-h-[85vh] max-w-full rounded-lg object-contain"
              />
              <div class="flex items-center gap-3 text-[12px]">
                <span class="max-w-[60vw] truncate text-white/70">
                  {props.filename}
                </span>
                <a
                  href={props.url}
                  target="_blank"
                  rel="noreferrer"
                  class="rounded-md bg-white/10 px-2 py-1 text-white/90 hover:bg-white/20"
                >
                  Open original
                </a>
              </div>
            </div>
          </div>
        </Portal>
      </Show>
      <Show when={menu()}>
        {(pos) => (
          <Portal>
            <ImageMenu
              x={pos().x}
              y={pos().y}
              url={props.url!}
              filename={props.filename}
              onView={open() ? undefined : () => setOpen(true)}
              onClose={() => setMenu(null)}
            />
          </Portal>
        )}
      </Show>
    </>
  );
}

// The ⋯ overflow menu on a message: the personal actions (save, remind,
// hand to an agent) that would crowd the hover bar. Remind and Ask-agent
// swap to a preset/agent picker inside the same menu.
function MessageMoreMenu(props: {
  x: number;
  y: number;
  saved: boolean;
  agents: Mentionables["agents"];
  fileable: { projectId: string; messageId: string } | null;
  onSave: () => void;
  onRemind: (fireAt: Date) => void;
  onAskAgent: (agent: Mentionables["agents"][number]) => void;
  onClose: () => void;
}) {
  const [view, setView] = createSignal<"main" | "remind" | "agents" | "github">(
    "main",
  );
  const [ghRepos, setGhRepos] = createSignal<LinkedRepo[] | null>(null);
  const [ghBusy, setGhBusy] = createSignal(false);
  const [ghError, setGhError] = createSignal<string | null>(null);
  const [ghDone, setGhDone] = createSignal<{
    number: number;
    url: string;
  } | null>(null);

  async function fileOnGitHub(repoId?: string) {
    const f = props.fileable;
    if (!f || ghBusy()) return;
    setGhBusy(true);
    setGhError(null);
    try {
      const res = await api.fileMessageOnGitHub(
        f.messageId,
        repoId ? { repo_id: repoId } : undefined,
      );
      setGhDone(res.issue);
    } catch (err) {
      setGhError(
        err instanceof ApiClientError ? err.message : "filing failed",
      );
    } finally {
      setGhBusy(false);
    }
  }

  // Repo picker rows only render when there is an actual choice to make.
  const pickRepos = () => {
    const r = ghRepos();
    return r && r.length > 1 ? r : [];
  };

  // One linked repo files immediately; several offer a picker inside the
  // menu; none surface the server's no_repo error verbatim anyway.
  async function openGitHub() {
    setView("github");
    setGhError(null);
    try {
      const repos =
        ghRepos() ??
        (await api.listProjectRepos(props.fileable?.projectId ?? "")).repos;
      setGhRepos(repos);
      if (repos.length === 1) void fileOnGitHub();
    } catch (err) {
      setGhError(
        err instanceof ApiClientError ? err.message : "couldn't load repos",
      );
    }
  }
  createEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });
  const item =
    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] text-fg transition-colors hover:bg-hover";

  // Presets evaluated at render: tonight rolls to tomorrow once 20:00
  // has passed; next week is the coming Monday 09:00.
  const presets = () => {
    const now = new Date();
    const at = (d: Date, h: number, m = 0) => {
      const t = new Date(d);
      t.setHours(h, m, 0, 0);
      return t;
    };
    const tonight = at(now, 20);
    const tomorrow = at(now, 9);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const monday = at(now, 9);
    monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7 || 7));
    return [
      { label: "In 1 hour", at: new Date(now.getTime() + 3600_000) },
      { label: "In 3 hours", at: new Date(now.getTime() + 3 * 3600_000) },
      {
        label: tonight > now ? "Tonight (20:00)" : "Tomorrow evening",
        at: tonight > now ? tonight : at(tomorrow, 20),
      },
      { label: "Tomorrow 9:00", at: tomorrow },
      { label: "Next week (Mon 9:00)", at: monday },
    ];
  };

  return (
    <>
      <div
        class="fixed inset-0 z-[60]"
        onPointerDown={props.onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          props.onClose();
        }}
      />
      <div
        class="fixed z-[61] w-56 overflow-hidden rounded-xl border border-border bg-surface p-1 shadow-xl"
        style={{
          left: `${Math.min(props.x, window.innerWidth - 240)}px`,
          top: `${Math.min(props.y, window.innerHeight - 300)}px`,
        }}
      >
        <Switch>
          <Match when={view() === "main"}>
            <button
              type="button"
              onClick={() => {
                props.onClose();
                props.onSave();
              }}
              class={item}
            >
              <BookmarkIcon class="h-4 w-4 text-faint" />
              {props.saved ? "Remove from saved" : "Save for later"}
            </button>
            <button type="button" onClick={() => setView("remind")} class={item}>
              <ClockIcon class="h-4 w-4 text-faint" />
              Remind me…
            </button>
            <Show when={props.agents.length > 0}>
              <button
                type="button"
                onClick={() => setView("agents")}
                class={item}
              >
                <BotIcon class="h-4 w-4 text-faint" />
                Ask agent…
              </button>
            </Show>
            <Show when={props.fileable}>
              <button
                type="button"
                onClick={() => void openGitHub()}
                class={item}
              >
                {markGitHub("", "h-4 w-4 text-faint")}
                File on GitHub
              </button>
            </Show>
          </Match>
          <Match when={view() === "remind"}>
            <button
              type="button"
              onClick={() => setView("main")}
              class={`${item} text-muted`}
            >
              <ChevronLeftIcon class="h-4 w-4 text-faint" />
              Remind me
            </button>
            <For each={presets()}>
              {(p) => (
                <button
                  type="button"
                  onClick={() => {
                    props.onClose();
                    props.onRemind(p.at);
                  }}
                  class={item}
                >
                  <span class="w-4" />
                  {p.label}
                </button>
              )}
            </For>
          </Match>
          <Match when={view() === "agents"}>
            <button
              type="button"
              onClick={() => setView("main")}
              class={`${item} text-muted`}
            >
              <ChevronLeftIcon class="h-4 w-4 text-faint" />
              Ask agent
            </button>
            <For each={props.agents}>
              {(a) => (
                <button
                  type="button"
                  onClick={() => {
                    props.onClose();
                    props.onAskAgent(a);
                  }}
                  class={item}
                >
                  <BotIcon class="h-4 w-4 text-faint" />
                  <span class="min-w-0 truncate">{a.name}</span>
                </button>
              )}
            </For>
          </Match>
          <Match when={view() === "github"}>
            <button
              type="button"
              onClick={() => setView("main")}
              class={`${item} text-muted`}
            >
              <ChevronLeftIcon class="h-4 w-4 text-faint" />
              File on GitHub
            </button>
            <Show
              when={ghDone()}
              fallback={
                <>
                  <Show when={ghRepos()?.length === 0 && !ghError()}>
                    <div class="px-2.5 py-2 text-[13px] text-muted">
                      No GitHub repository linked to this project
                    </div>
                  </Show>
                  <For each={pickRepos()}>
                    {(r) => (
                      <button
                        type="button"
                        disabled={ghBusy()}
                        onClick={() => void fileOnGitHub(r.id)}
                        class={`${item} disabled:opacity-50`}
                      >
                        {markGitHub("", "h-4 w-4 text-faint")}
                        <span class="min-w-0 truncate">
                          {r.owner}/{r.name}
                        </span>
                      </button>
                    )}
                  </For>
                  <Show when={ghBusy()}>
                    <div class="flex items-center gap-2 px-2.5 py-2 text-[13px] text-muted">
                      <Spinner class="h-3.5 w-3.5" />
                      Filing issue…
                    </div>
                  </Show>
                  <Show when={ghError()}>
                    {(e) => (
                      <div class="px-2.5 py-2 text-[13px] leading-snug text-danger">
                        {e()}
                      </div>
                    )}
                  </Show>
                </>
              }
            >
              {(issue) => (
                <a
                  href={issue().url}
                  target="_blank"
                  rel="noreferrer"
                  class={item}
                >
                  {markGitHub("", "h-4 w-4 text-faint")}
                  <span class="min-w-0 truncate">
                    Issue #{issue().number} filed — open
                  </span>
                </a>
              )}
            </Show>
          </Match>
        </Switch>
      </div>
    </>
  );
}

// ScheduleSendMenu is the composer's clock-button popover: presets or a
// custom time parks the current draft server-side; the bottom half lists
// this conversation's pending sends with cancel.
function ScheduleSendMenu(props: {
  conversationId: string;
  canSchedule: boolean;
  onSchedule: (sendAt: Date) => void;
  onClose: () => void;
}) {
  const [custom, setCustom] = createSignal("");
  const [pending, setPending] = createSignal<ScheduledMessage[]>([]);
  const item =
    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] text-fg transition-colors hover:bg-hover";
  createEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });
  onMount(() => {
    void api
      .listScheduledMessages(props.conversationId)
      .then((r) => setPending(r.scheduled))
      .catch(() => {});
  });

  const presets = () => {
    const now = new Date();
    const at = (d: Date, h: number, m = 0) => {
      const t = new Date(d);
      t.setHours(h, m, 0, 0);
      return t;
    };
    const tomorrow = at(now, 9);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const monday = at(now, 9);
    monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7 || 7));
    return [
      { label: "In 1 hour", at: new Date(now.getTime() + 3600_000) },
      { label: "In 3 hours", at: new Date(now.getTime() + 3 * 3600_000) },
      { label: "Tomorrow 9:00", at: tomorrow },
      { label: "Next week (Mon 9:00)", at: monday },
    ];
  };

  const customDate = () => {
    const v = custom();
    return v ? new Date(v) : null;
  };

  async function cancel(id: string) {
    setPending((cur) => cur.filter((x) => x.id !== id));
    try {
      await api.cancelScheduledMessage(id);
    } catch {
      // Optimistic — a stale row does nothing on the next sweep.
    }
  }

  return (
    <>
      <div
        class="fixed inset-0 z-[60]"
        onPointerDown={props.onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          props.onClose();
        }}
      />
      <div class="absolute bottom-full right-0 z-[61] mb-2 w-64 overflow-hidden rounded-xl border border-border bg-surface p-1 shadow-xl">
        <div class="px-2.5 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-wide text-faint">
          Schedule send
        </div>
        <For each={presets()}>
          {(p) => (
            <button
              type="button"
              disabled={!props.canSchedule}
              onClick={() => props.onSchedule(p.at)}
              class={`${item} disabled:opacity-50`}
            >
              <ClockIcon class="h-4 w-4 text-faint" />
              {p.label}
            </button>
          )}
        </For>
        <div class="mt-1 flex items-center gap-1.5 border-t border-border px-1.5 py-2">
          <input
            type="datetime-local"
            value={custom()}
            min={new Date(Date.now() + 60_000).toISOString().slice(0, 16)}
            onInput={(e) => setCustom(e.currentTarget.value)}
            class={`${inputClass} !h-8 flex-1 !px-2 text-[12.5px]`}
          />
          <button
            type="button"
            disabled={!props.canSchedule || !customDate()}
            onClick={() => {
              const d = customDate();
              if (d) props.onSchedule(d);
            }}
            class={`${primaryButtonClass} !h-8 rounded-lg text-[12px]`}
          >
            Set
          </button>
        </div>
        <Show when={pending().length > 0}>
          <div class="border-t border-border px-2.5 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-wide text-faint">
            Pending
          </div>
          <For each={pending()}>
            {(s) => (
              <div class="group flex items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-hover">
                <div class="min-w-0 flex-1">
                  <div class="truncate text-[12.5px] text-fg">{s.body}</div>
                  <div class="text-[10.5px] text-faint">
                    {new Date(s.send_at).toLocaleString()} · {timeUntil(s.send_at)}
                  </div>
                </div>
                <button
                  type="button"
                  title="Cancel scheduled send"
                  aria-label="Cancel scheduled send"
                  onClick={() => void cancel(s.id)}
                  class="rounded p-1 text-faint transition-colors hover:bg-surface hover:text-fg"
                >
                  <XIcon class="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </For>
        </Show>
      </div>
    </>
  );
}

// EditHistoryPopover lists a message's prior bodies — the "(edited)" marker
// becomes a button opening it.
function EditHistoryPopover(props: {
  messageId: string;
  onClose: () => void;
}) {
  const [edits, setEdits] = createSignal<MessageEdit[] | null>(null);
  createEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });
  onMount(() => {
    void api
      .listMessageEdits(props.messageId)
      .then((r) => setEdits(r.edits))
      .catch(() => setEdits([]));
  });
  return (
    <>
      <div
        class="fixed inset-0 z-[60]"
        onPointerDown={props.onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          props.onClose();
        }}
      />
      <div class="absolute bottom-full left-0 z-[61] mb-1 w-72 overflow-hidden rounded-xl border border-border bg-surface p-1 shadow-xl">
        <div class="px-2.5 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-wide text-faint">
          Edit history
        </div>
        <Show when={edits() !== null} fallback={<div class="px-2.5 pb-2 text-[12px] text-faint">Loading…</div>}>
          <Show
            when={edits()!.length > 0}
            fallback={<div class="px-2.5 pb-2 text-[12px] text-faint">No earlier versions.</div>}
          >
            <div class="max-h-60 overflow-y-auto">
              <For each={edits()}>
                {(e) => (
                  <div class="border-t border-border/60 px-2.5 py-2 first:border-t-0">
                    <div class="whitespace-pre-wrap break-words text-[12.5px] text-fg">
                      {e.body}
                    </div>
                    <div class="mt-1 text-[10.5px] text-faint">
                      {e.editor_name ?? "you"} · {new Date(e.edited_at).toLocaleString()}
                    </div>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </Show>
      </div>
    </>
  );
}

function ConvertToIssueDialog(props: {
  projectId: string;
  message: Message;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const [title, setTitle] = createSignal("");
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [repos] = createResource(
    () => (props.open ? props.projectId : null),
    async (id) => {
      try {
        return (await api.listProjectRepos(id)).repos;
      } catch {
        return [];
      }
    },
  );
  const [toGitHub, setToGitHub] = createSignal(false);
  const [repoId, setRepoId] = createSignal("");

  createEffect(() => {
    if (props.open) {
      // Prefill from the message body, stripped of markdown.
      setTitle(messagePreview(props.message.body).slice(0, 60));
      setError(null);
      setToGitHub(false);
      setRepoId("");
    }
  });

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (pending()) {
      return;
    }
    setPending(true);
    setError(null);
    try {
      const t = title().trim();
      const issue = await api.createIssueFromMessage(
        props.message.id,
        t === "" ? undefined : t,
      );
      if (toGitHub() && (repos() ?? []).length > 0) {
        try {
          await api.pushIssueToGitHub(
            issue.id,
            repoId() || (repos() ?? [])[0]?.id,
          );
        } catch {
          setError("Issue created — pushing it to GitHub failed");
          setPending(false);
          navigate(`/app/p/${props.projectId}/i/${issue.id}`);
          return;
        }
      }
      props.onOpenChange(false);
      navigate(`/app/p/${props.projectId}/i/${issue.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create issue");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog.Root
      open={props.open}
      onOpenChange={(d) => props.onOpenChange(d.open)}
    >
      <Portal>
        <Dialog.Backdrop class="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Positioner class="fixed inset-0 z-40 flex items-start justify-center p-4 pt-[15vh]">
          <Dialog.Content class="w-full max-w-md rounded-xl border border-border bg-surface p-4 shadow-lg outline-none">
            <Dialog.Title class="text-[14px] font-semibold">
              Convert to issue
            </Dialog.Title>
            <Dialog.Description class="mt-1 text-[13px] text-muted">
              Creates an issue in this project and copies the message into its
              thread.
            </Dialog.Description>
            <form onSubmit={submit} class="mt-3 flex flex-col gap-3">
              <input
                ref={(el) => requestAnimationFrame(() => el.focus())}
                type="text"
                value={title()}
                onInput={(e) => setTitle(e.currentTarget.value)}
                placeholder="Issue title"
                aria-label="Issue title"
                maxlength={200}
                class={inputClass}
              />
              <Show when={(repos() ?? []).length > 0}>
                <label class="flex cursor-pointer items-center gap-2 text-[12.5px] text-muted transition-colors hover:text-fg">
                  <input
                    type="checkbox"
                    checked={toGitHub()}
                    onChange={(e) => setToGitHub(e.currentTarget.checked)}
                    class="h-3.5 w-3.5 accent-accent"
                  />
                  Also open on GitHub
                  <Show when={(repos() ?? []).length > 1}>
                    <Select
                      ariaLabel="Repository"
                      value={repoId()}
                      onChange={setRepoId}
                      triggerClass={`${inputClass} !h-7 !w-auto !py-0 text-[12px]`}
                      options={(repos() ?? []).map((r) => ({
                        value: r.id,
                        label: `${r.owner}/${r.name}`,
                      }))}
                    />
                  </Show>
                </label>
              </Show>
              <FormError message={error()} />
              <div class="flex justify-end gap-2">
                <Dialog.CloseTrigger
                  type="button"
                  class="inline-flex h-8 items-center justify-center rounded-md px-3 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  Cancel
                </Dialog.CloseTrigger>
                <SubmitButton pending={pending()}>
                  {pending() ? "Creating..." : "Create issue"}
                </SubmitButton>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

// ClearChatDialog: confirmation for /clear and /new — wipes every message in
// the channel for everyone. Owner/admin only server-side.
function ClearChatDialog(props: {
  open: boolean;
  fresh: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (pending()) return;
    setPending(true);
    setError(null);
    try {
      await props.onConfirm();
      props.onOpenChange(false);
    } catch (err) {
      setError(
        err instanceof ApiClientError && err.status === 403
          ? "Only workspace owners and admins can clear the chat."
          : err instanceof Error
            ? err.message
            : "Could not clear the chat",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog.Root
      open={props.open}
      onOpenChange={(d) => props.onOpenChange(d.open)}
    >
      <Portal>
        <Dialog.Backdrop class="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Positioner class="fixed inset-0 z-40 flex items-start justify-center p-4 pt-[15vh]">
          <Dialog.Content class="w-full max-w-md rounded-xl border border-border bg-surface p-4 shadow-lg outline-none">
            <Dialog.Title class="text-[14px] font-semibold">
              {props.fresh ? "Start a new chat" : "Clear chat"}
            </Dialog.Title>
            <Dialog.Description class="mt-1 text-[13px] text-muted">
              Every message in this channel will be removed for everyone —
              including pinned and agent-posted ones. This cannot be undone.
            </Dialog.Description>
            <form onSubmit={submit} class="mt-3">
              <FormError message={error()} />
              <div class="mt-3 flex justify-end gap-2">
                <Dialog.CloseTrigger
                  type="button"
                  class="inline-flex h-8 items-center justify-center rounded-md px-3 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  Cancel
                </Dialog.CloseTrigger>
                <button
                  type="submit"
                  disabled={pending()}
                  class="inline-flex h-8 items-center justify-center rounded-md bg-red-600 px-3 text-[13px] font-medium text-white transition-colors hover:bg-red-500 disabled:opacity-60"
                >
                  {pending()
                    ? "Clearing…"
                    : props.fresh
                      ? "Start fresh"
                      : "Clear everything"}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

function DeleteMessageDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (pending()) return;
    setPending(true);
    setError(null);
    try {
      await props.onConfirm();
      props.onOpenChange(false);
    } catch (err) {
      setError(
        err instanceof ApiClientError && err.status === 409
          ? "An agent has read this message - it can no longer be deleted."
          : err instanceof Error
            ? err.message
            : "Could not delete",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog.Root
      open={props.open}
      onOpenChange={(d) => props.onOpenChange(d.open)}
    >
      <Portal>
        <Dialog.Backdrop class="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Positioner class="fixed inset-0 z-40 flex items-start justify-center p-4 pt-[15vh]">
          <Dialog.Content class="w-full max-w-md rounded-xl border border-border bg-surface p-4 shadow-lg outline-none">
            <Dialog.Title class="text-[14px] font-semibold">
              Delete message
            </Dialog.Title>
            <Dialog.Description class="mt-1 text-[13px] text-muted">
              This message will be permanently removed for everyone. Replies
              to it keep a "deleted" placeholder.
            </Dialog.Description>
            <form onSubmit={submit} class="mt-3">
              <FormError message={error()} />
              <div class="mt-3 flex justify-end gap-2">
                <Dialog.CloseTrigger
                  type="button"
                  class="inline-flex h-8 items-center justify-center rounded-md px-3 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  Cancel
                </Dialog.CloseTrigger>
                <button
                  type="submit"
                  disabled={pending()}
                  class="inline-flex h-8 items-center justify-center rounded-md bg-red-600 px-3 text-[13px] font-medium text-white transition-colors hover:bg-red-500 disabled:opacity-60"
                >
                  {pending() ? "Deleting..." : "Delete"}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

function CreateThreadDialog(props: {
  message: Message;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (t: Thread) => void;
}) {
  const [title, setTitle] = createSignal("");
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  createEffect(() => {
    if (props.open) {
      setTitle("");
      setError(null);
    }
  });

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (pending()) return;
    setPending(true);
    setError(null);
    try {
      const { thread } = await api.createThread(
        props.message.id,
        title().trim() || undefined,
      );
      props.onOpenChange(false);
      props.onCreated(thread);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create thread");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog.Root
      open={props.open}
      onOpenChange={(d) => props.onOpenChange(d.open)}
    >
      <Portal>
        <Dialog.Backdrop class="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Positioner class="fixed inset-0 z-40 flex items-start justify-center p-4 pt-[15vh]">
          <Dialog.Content class="w-full max-w-md rounded-xl border border-border bg-surface p-4 shadow-lg outline-none">
            <Dialog.Title class="text-[14px] font-semibold">
              Create thread
            </Dialog.Title>
            <Dialog.Description class="mt-1 text-[13px] text-muted">
              A dedicated conversation under this message, so side topics don't
              drown the channel.
            </Dialog.Description>
            <form onSubmit={submit} class="mt-3 flex flex-col gap-3">
              <input
                ref={(el) => requestAnimationFrame(() => el.focus())}
                type="text"
                value={title()}
                onInput={(e) => setTitle(e.currentTarget.value)}
                placeholder="Thread title (optional)"
                aria-label="Thread title"
                maxlength={120}
                class={inputClass}
              />
              <FormError message={error()} />
              <div class="flex justify-end gap-2">
                <Dialog.CloseTrigger
                  type="button"
                  class="inline-flex h-8 items-center justify-center rounded-md px-3 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  Cancel
                </Dialog.CloseTrigger>
                <SubmitButton pending={pending()}>
                  {pending() ? "Creating..." : "Create thread"}
                </SubmitButton>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

// Forward a message into another project's conversation. The copy credits
// the original author server-side; the dialog lists every other project the
// caller belongs to.
function ForwardDialog(props: {
  message: Message;
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const projects = useProjects();
  const [busyId, setBusyId] = createSignal<string | null>(null);
  const [sentTo, setSentTo] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);

  createEffect(() => {
    if (props.open) {
      setSentTo(null);
      setError(null);
    }
  });

  const targets = () =>
    (projects.projects() ?? []).filter((p) => p.id !== props.projectId);

  async function forward(projectId: string) {
    if (busyId()) return;
    setBusyId(projectId);
    setError(null);
    try {
      await api.forwardMessage(props.message.id, projectId);
      setSentTo(projectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not forward");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Dialog.Root
      open={props.open}
      onOpenChange={(d) => props.onOpenChange(d.open)}
    >
      <Portal>
        <Dialog.Backdrop class="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Positioner class="fixed inset-0 z-40 flex items-start justify-center p-4 pt-[15vh]">
          <Dialog.Content class="w-full max-w-md rounded-xl border border-border bg-surface p-4 shadow-lg outline-none">
            <Dialog.Title class="text-[14px] font-semibold">
              Forward message
            </Dialog.Title>
            <Dialog.Description class="mt-1 text-[13px] text-muted">
              Share a copy into another project's chat, credited to the
              original author.
            </Dialog.Description>
            <div class="mt-3 max-h-64 overflow-y-auto rounded-lg border border-border">
              <For
                each={targets()}
                fallback={
                  <p class="px-3 py-4 text-center text-[13px] text-muted">
                    No other projects to forward to
                  </p>
                }
              >
                {(p) => (
                  <button
                    type="button"
                    disabled={busyId() !== null}
                    onClick={() => void forward(p.id)}
                    class="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13.5px] transition-colors hover:bg-hover disabled:opacity-60"
                  >
                    <Show
                      when={p.icon_url}
                      fallback={
                        <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-md font-mono text-[10px] text-muted">
                          {p.key.slice(0, 2)}
                        </span>
                      }
                    >
                      {(url) => (
                        <img
                          src={mediaURL(url())}
                          alt=""
                          class="h-6 w-6 shrink-0 rounded-md object-cover"
                        />
                      )}
                    </Show>
                    <span class="min-w-0 flex-1 truncate">{p.name}</span>
                    <Show when={sentTo() === p.id}>
                      <span class="flex shrink-0 items-center gap-1 text-[12px] text-accent-ink">
                        <CheckIcon class="h-3.5 w-3.5" /> Sent
                      </span>
                    </Show>
                  </button>
                )}
              </For>
            </div>
            <FormError message={error()} />
            <div class="mt-3 flex justify-end">
              <Dialog.CloseTrigger
                type="button"
                class="inline-flex h-8 items-center justify-center rounded-md px-3 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg"
              >
                Done
              </Dialog.CloseTrigger>
            </div>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

// A "started a thread" notice — posted by the thread creator into the parent
// channel, carrying the thread ref in mentions so the title links straight in.
function ThreadNoticeRow(props: {
  message: Message;
  onOpenThread?: (t: ThreadSummary) => void;
  onOpenThreads?: () => void;
}) {
  const m = () => props.message;
  const ref = () => (m().mentions ?? []).find((r) => r.kind === "thread");
  const open = () => {
    const r = ref();
    if (r?.id) {
      props.onOpenThread?.({
        id: r.id,
        title: r.label || null,
        reply_count: 0,
      });
    }
  };
  return (
    <div class="group relative flex items-center gap-2 px-4 py-1 text-[12.5px] text-muted hover:bg-hover/60">
      <MessageAvatar message={m()} small />
      <Show
        when={m().author.kind === "user" && m().author.id}
        fallback={
          <span class="font-medium" style={{ color: authorColor(m().author.name) }}>
            {m().author.name}
          </span>
        }
      >
        <A
          href={`/app/u/${m().author.id}`}
          onClick={(e) => profileClick(e, m().author.id!, "user")}
          class="font-medium hover:underline"
          style={{ color: authorColor(m().author.name) }}
        >
          {m().author.name}
        </A>
      </Show>
      <span>started a thread:</span>
      <button
        type="button"
        onClick={open}
        class="max-w-[360px] truncate font-medium text-accent hover:underline"
      >
        {ref()?.label || "thread"}
      </button>
      <Show when={props.onOpenThreads}>
        <span class="text-faint">·</span>
        <button
          type="button"
          onClick={() => props.onOpenThreads?.()}
          class="text-faint transition-colors hover:text-fg"
        >
          See all threads
        </button>
      </Show>
      <span class="ml-auto shrink-0 text-[11px] text-faint">
        {stamp(m().created_at)}
      </span>
    </div>
  );
}

function MessageRow(props: {
  projectId: string;
  message: Message;
  grouped: boolean;
  meId: string | undefined;
  highlighted: boolean;
  agents: Mentionables["agents"];
  onReply: (m: Message) => void;
  onChanged: (m: Message) => void;
  onDeleted: (id: string) => void;
  onJumpTo?: (messageId: string) => void;
  onOpenThread?: (t: ThreadSummary) => void;
  onOpenThreads?: () => void;
  onTagClick?: (tag: string) => void;
  onAskAgent?: (m: Message, agent: Mentionables["agents"][number]) => void;
}) {
  const m = () => props.message;
  const { chatStyle } = useChatStyle();
  const bubbles = () => chatStyle() === "bubbles";
  const [convertOpen, setConvertOpen] = createSignal(false);
  const [deleteOpen, setDeleteOpen] = createSignal(false);
  const [threadOpen, setThreadOpen] = createSignal(false);
  const [forwardOpen, setForwardOpen] = createSignal(false);
  const [moreMenu, setMoreMenu] = createSignal<{ x: number; y: number } | null>(
    null,
  );
  const [histOpen, setHistOpen] = createSignal(false);
  const [editing, setEditing] = createSignal(false);
  const [editDraft, setEditDraft] = createSignal("");
  const [editError, setEditError] = createSignal<string | null>(null);
  const [savingEdit, setSavingEdit] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  let editEl: HTMLTextAreaElement | undefined;
  trackShift();

  const mine = () =>
    props.meId !== undefined &&
    m().author.kind === "user" &&
    m().author.id === props.meId;
  const canEdit = () => mine() && !m().agent_read;
  const canDelete = canEdit; // same lock: agent-read makes messages immutable

  async function doDelete() {
    await api.deleteMessage(m().id);
    props.onDeleted(m().id);
  }

  async function togglePin() {
    try {
      const updated = await api.pinMessage(m().id, !m().pinned_at);
      props.onChanged(updated);
    } catch {
      // SSE message.updated reconciles
    }
  }

  async function copyLink() {
    const base = net.serverUrl() || location.origin;
    const url = `${base}${location.pathname}?msg=${m().id}`;
    if (await copyText(url)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  }

  const [copiedId, setCopiedId] = createSignal(false);
  async function copyId() {
    // Agents take raw message ids (get_message, edit_message, threads) -
    // one click hands the exact id over.
    if (await copyText(m().id)) {
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 1500);
    }
  }

  async function remind(fireAt: Date) {
    try {
      await api.createReminder(m().id, fireAt.toISOString());
    } catch {
      /* validation or network — leave silent like other soft actions */
    }
  }

  async function react(emoji: string) {
    try {
      const res = await api.toggleReaction(m().id, emoji);
      props.onChanged({ ...m(), reactions: res.reactions });
    } catch {
      // SSE reaction.updated reconciles
    }
  }

  function startEdit() {
    setEditDraft(m().body);
    setEditError(null);
    for (const p of editFiles()) {
      if (p.previewUrl) URL.revokeObjectURL(p.previewUrl);
    }
    setEditFiles([]);
    setEditing(true);
    requestAnimationFrame(() => {
      editEl?.focus();
      editEl?.setSelectionRange(editEl.value.length, editEl.value.length);
    });
  }

  // Files staged while editing upload immediately and are linked on save -
  // the message keeps its existing attachments; new ones append after them.
  const [editFiles, setEditFiles] = createSignal<PendingAttachment[]>([]);
  let editFileInput: HTMLInputElement | undefined;

  function removeEditFile(localId: string) {
    const item = editFiles().find((p) => p.localId === localId);
    if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
    if (item?.marker) {
      setEditDraft((cur) => stripMarkerText(cur, item.marker!));
    }
    setEditFiles((cur) => cur.filter((p) => p.localId !== localId));
  }

  // Returns the staged entry ids so callers (paste) can link draft markers.
  function addEditFiles(files: readonly File[]): string[] {
    const ids: string[] = [];
    for (const file of files) {
      const localId = `${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2)}`;
      ids.push(localId);
      const entry: PendingAttachment = {
        localId,
        file,
        previewUrl: file.type.startsWith("image/")
          ? URL.createObjectURL(file)
          : null,
        status: file.size > MAX_FILE_BYTES ? "error" : "uploading",
        error:
          file.size > MAX_FILE_BYTES
            ? `Files can be at most ${MAX_FILE_MIB} MiB`
            : undefined,
      };
      setEditFiles((cur) => [...cur, entry]);
      if (entry.status === "uploading") {
        void api
          .uploadAttachment(props.projectId, file)
          .then((att) =>
            setEditFiles((cur) =>
              cur.map((p) =>
                p.localId === localId
                  ? { ...p, status: "ready", attachmentId: att.id }
                  : p,
              ),
            ),
          )
          .catch((err) => {
            setEditFiles((cur) =>
              cur.map((p) =>
                p.localId === localId
                  ? {
                      ...p,
                      status: "error",
                      error:
                        err instanceof Error ? err.message : "Upload failed",
                    }
                  : p,
              ),
            );
            const marker = editFiles().find(
              (p) => p.localId === localId,
            )?.marker;
            if (marker) {
              setEditDraft((cur) => stripMarkerText(cur, marker));
            }
          });
      }
    }
    return ids;
  }

  const editFilesReady = () =>
    editFiles().every((p) => p.status !== "uploading");

  // Pasting a screenshot while editing stages it like the composer's flow:
  // upload starts immediately and an [image N] marker lands at the caret so
  // the reader can tell which words describe which image.
  function onEditPaste(e: ClipboardEvent & { currentTarget: HTMLTextAreaElement }) {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length === 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    let n = editFiles().filter(
      (p) => p.file.type.startsWith("image/") && p.status !== "error",
    ).length;
    for (const file of files) {
      const [stagedId] = addEditFiles([file]);
      if (!file.type.startsWith("image/")) continue;
      n += 1;
      const text = `[image ${n}]`;
      if (stagedId) {
        setEditFiles((cur) =>
          cur.map((p) =>
            p.localId === stagedId ? { ...p, marker: text } : p,
          ),
        );
      }
      const cur = editDraft();
      const start = el.selectionStart ?? cur.length;
      const end = el.selectionEnd ?? cur.length;
      const pre = start > 0 && !/\s/.test(cur[start - 1]!) ? " " : "";
      const post = end < cur.length && !/\s/.test(cur[end]!) ? " " : " ";
      setEditDraft(cur.slice(0, start) + pre + text + post + cur.slice(end));
      const pos = start + pre.length + text.length + post.length;
      el.selectionStart = el.selectionEnd = pos;
    }
  }

  async function saveEdit() {
    const body = editDraft().trim();
    const newIds = editFiles().flatMap((p) =>
      p.attachmentId === undefined ? [] : [p.attachmentId],
    );
    if (!body || (body === m().body.trim() && newIds.length === 0)) {
      setEditing(false);
      return;
    }
    if (!editFilesReady()) {
      setEditError("Wait for uploads to finish");
      return;
    }
    setSavingEdit(true);
    setEditError(null);
    try {
      const updated = await api.editMessage(m().id, body, newIds);
      props.onChanged(updated);
      for (const p of editFiles()) {
        if (p.previewUrl) URL.revokeObjectURL(p.previewUrl);
      }
      setEditFiles([]);
      setEditing(false);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        setEditError("An agent has read this message - it can no longer be edited.");
      } else {
        setEditError(err instanceof Error ? err.message : "Could not edit");
      }
    } finally {
      setSavingEdit(false);
    }
  }

  // Touch devices have no hover: holding the row opens the toolbar, while
  // an ordinary tap only closes an already-open one. This keeps accidental
  // message taps inert and matches the mobile chat gesture.
  const [tapped, setTapped] = createSignal(false);
  let suppressRowClick = false;
  const touchOnly = () => window.matchMedia("(hover: none)").matches;
  const hold = createTouchHold(() => {
    if (!touchStart || swipeActive) return;
    suppressRowClick = true;
    setTapped(true);
    navigator.vibrate?.(8);
  });
  onCleanup(() => hold.cancel());
  const mobileActions = () => tapped() && touchOnly();

  // Swipe right replies. Swipe left opens the thread, or the create
  // dialog when the message has none. Vertical scrolling stays a scroll.
  const [swipeX, setSwipeX] = createSignal(0);
  let touchStart: { x: number; y: number } | null = null;
  let swipeActive = false;
  let didSwipe = false;
  const resetTouch = () => {
    setSwipeX(0);
    touchStart = null;
    swipeActive = false;
  };
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    if (!t) return;
    suppressRowClick = false;
    touchStart = { x: t.clientX, y: t.clientY };
    swipeActive = false;
    const interactive = (e.target as HTMLElement | null)?.closest(
      "a,button,textarea,input,pre",
    );
    if (touchOnly() && !interactive) hold.start(t.clientX, t.clientY);
    else hold.cancel();
  };
  const onTouchMove = (e: TouchEvent) => {
    const t = e.touches[0];
    if (!touchStart || !t) return;
    const dx = t.clientX - touchStart.x;
    const dy = t.clientY - touchStart.y;
    hold.move(t.clientX, t.clientY);
    if (!swipeActive) {
      if (Math.abs(dx) > 10 && Math.abs(dy) < Math.abs(dx) * 0.6) {
        swipeActive = true;
      } else if (Math.abs(dy) > 10) touchStart = null;
      else return;
    }
    if (swipeActive) setSwipeX(Math.max(-72, Math.min(dx, 72)));
  };
  const onTouchEnd = () => {
    hold.end();
    if (touchStart) {
      const dx = swipeX();
      const intent = horizontalSwipe(dx, 0);
      if (swipeActive && intent === "right") {
        props.onReply(m());
        didSwipe = true;
      } else if (swipeActive && intent === "left") {
        const thread = m().thread;
        if (thread && props.onOpenThread) props.onOpenThread(thread);
        else setThreadOpen(true);
        didSwipe = true;
        navigator.vibrate?.(8);
      }
    }
    resetTouch();
  };
  const onTouchCancel = () => {
    hold.cancel();
    resetTouch();
  };

  // Esc cancels edit even when focus has left the textarea (Discord parity).
  createEffect(() => {
    if (!editing()) return;
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        !document.querySelector('[role="dialog"]')
      ) {
        setEditing(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => window.removeEventListener("keydown", onKey, true));
  });

  const toolBtn =
    "flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg";

  // A "started a thread" notice renders as a slim system row, not a chat bubble.
  if ((m().mentions ?? []).some((r) => r.kind === "thread")) {
    return (
      <ThreadNoticeRow
        message={m()}
        onOpenThread={props.onOpenThread}
        onOpenThreads={props.onOpenThreads}
      />
    );
  }

  return (
    <div class="relative">
      <div
        aria-hidden="true"
        class="pointer-events-none absolute inset-y-0 left-3 z-0 flex items-center text-accent-ink"
        style={{ opacity: swipeX() > 12 ? "1" : "0" }}
      >
        <ReplyIcon class="h-4 w-4" />
      </div>
      <div
        aria-hidden="true"
        class="pointer-events-none absolute inset-y-0 right-3 z-0 flex items-center text-accent-ink"
        style={{ opacity: swipeX() < -12 ? "1" : "0" }}
      >
        <ThreadIcon class="h-4 w-4" />
      </div>
    <div
      id={`msg-${m().id}`}
      class={
        (bubbles()
          ? `group relative flex bg-bg px-4 ${
              mine() ? "justify-end" : "justify-start"
            } ${props.grouped ? "py-[1px]" : "mt-2 py-[1px]"}`
          : `group relative flex gap-3 bg-bg px-4 hover:bg-hover/60 ${
              props.grouped ? "py-[2px]" : "mt-3 py-1"
            }`) +
        (props.highlighted ? " rounded-xl bg-hover transition-colors" : " transition-colors")
      }
      style={
        swipeX() !== 0
          ? { transform: `translateX(${swipeX()}px)` }
          : undefined
      }
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
      onContextMenu={(e) => {
        if (touchOnly() && tapped()) e.preventDefault();
      }}
      onClick={(e) => {
        if (didSwipe) {
          didSwipe = false;
          return;
        }
        if (suppressRowClick) {
          suppressRowClick = false;
          return;
        }
        if (touchOnly() &&
            !(e.target as HTMLElement).closest("a,button,textarea,input,pre")) {
          setTapped(false);
        }
      }}
    >
      <Show when={!bubbles()}>
        <Show
          when={!props.grouped}
          fallback={
            <div class="w-10 shrink-0 text-right">
              <span
                class="text-[10px] leading-[22px] text-faint opacity-0 transition-opacity group-hover:opacity-100"
                title={new Date(m().created_at).toLocaleString()}
              >
                {shortTime(m().created_at)}
              </span>
            </div>
          }
        >
          <MessageAvatar message={m()} />
        </Show>
      </Show>
      <div
        class={
          bubbles()
            ? `min-w-0 rounded-2xl px-3 py-1.5 ${
                editing() ? "w-full" : "max-w-[78%]"
              } ${
                mine()
                  ? "rounded-br-md bg-accent-soft"
                  : "rounded-bl-md border border-border bg-surface"
              }`
            : "min-w-0 flex-1"
        }
      >
        <Show when={!props.grouped && !bubbles()}>
          <div class="flex items-baseline gap-2">
            <Show
              when={m().author.id}
              fallback={
                <span
                  class="text-[14.5px] font-semibold"
                  style={{ color: authorColor(m().author.name) }}
                >
                  {m().author.name}
                </span>
              }
            >
              <A
                href={
                  m().author.kind === "agent"
                    ? `/app/ag/${m().author.id}`
                    : `/app/u/${m().author.id}`
                }
                onClick={(e) =>
                  profileClick(e, m().author.id!, m().author.kind)
                }
                class="text-[14.5px] font-semibold hover:underline"
                style={{ color: authorColor(m().author.name) }}
              >
                {m().author.name}
              </A>
            </Show>
            <Show when={m().author.kind === "agent"}>
              <span class="rounded bg-accent-soft px-1 py-px font-mono text-[9.5px] font-semibold uppercase tracking-wide text-accent-ink">
                agent
              </span>
            </Show>
            <For each={m().tags ?? []}>
              {(t) => (
                <button
                  type="button"
                  onClick={() => props.onTagClick?.(t)}
                  title={`Filter by ${t}`}
                  class={`rounded-full border px-1.5 py-px font-mono text-[9.5px] font-medium lowercase tracking-wide transition-colors ${tagChip(t).cls}`}
                >
                  {tagChip(t).label}
                </button>
              )}
            </For>
            <Show when={!bubbles()}>
              <span
                class="text-[11.5px] text-faint"
                title={new Date(m().created_at).toLocaleString()}
              >
                {stamp(m().created_at)}
              </span>
            </Show>
          </div>
        </Show>
        <Show when={bubbles() && (m().tags ?? []).length > 0}>
          <div class="mb-0.5 flex flex-wrap gap-1">
            <For each={m().tags ?? []}>
              {(t) => (
                <button
                  type="button"
                  onClick={() => props.onTagClick?.(t)}
                  title={`Filter by ${t}`}
                  class={`rounded-full border px-1.5 py-px font-mono text-[9.5px] font-medium lowercase tracking-wide transition-colors ${tagChip(t).cls}`}
                >
                  {tagChip(t).label}
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show when={m().pinned_at}>
          <div class="mb-0.5 flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wide text-faint">
            <PinIcon class="h-3 w-3" />
            Pinned
          </div>
        </Show>
        <Show when={m().forwarded} keyed>
          {(f) => (
            <div class="mb-0.5 flex items-center gap-1.5 text-[12px] italic text-muted">
              <ForwardIcon class="h-3 w-3 shrink-0 text-faint" />
              <span class="truncate">
                Forwarded from <span class="font-medium not-italic">{f.author}</span>
              </span>
            </div>
          )}
        </Show>
        <Show when={m().parent}>
          {(p) => <ReplyStrip parent={p()} onJump={props.onJumpTo} />}
        </Show>
        <Show
          when={editing()}
          fallback={
            <>
              <Show when={opsMetaOf(m())} keyed>
                {(meta) => (
                  <div
                    class={`my-1 max-w-xl rounded-lg border-l-[3px] px-3 py-2 ${opsFrameCls(meta)}`}
                  >
                    <OpsBanner meta={meta} />
                  </div>
                )}
              </Show>
              <Show when={m().body.trim().length > 0}>
                <Markdown
                  body={m().body}
                  projectId={props.projectId}
                  mentions={m().mentions}
                />
              </Show>
              <Show when={firstLink(m().body)}>
                {(url) => <LinkPreview url={url()} />}
              </Show>
              <Show when={m().edited_at && !bubbles()}>
                <span class="relative ml-0 align-middle">
                  <button
                    type="button"
                    title="View edit history"
                    onClick={() => setHistOpen(true)}
                    class="text-[10.5px] text-faint transition-colors hover:text-fg hover:underline"
                  >
                    (edited)
                  </button>
                  <Show when={histOpen()}>
                    <EditHistoryPopover
                      messageId={m().id}
                      onClose={() => setHistOpen(false)}
                    />
                  </Show>
                </span>
              </Show>
              <Show when={m().silent}>
                <span
                  class="ml-1 align-middle text-[10.5px] text-faint italic"
                  title="Silent update — no notification was sent"
                >
                  (silent)
                </span>
              </Show>
            </>
          }
        >
          <div class="mt-1 rounded-xl border border-accent/50 bg-surface p-1.5">
            <textarea
              ref={(el) => {
                editEl = el;
                requestAnimationFrame(() => {
                  el.style.height = "auto";
                  el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
                });
              }}
              value={editDraft()}
              rows={2}
              aria-label="Edit message"
              disabled={savingEdit()}
              onInput={(e) => {
                setEditDraft(e.currentTarget.value);
                const el = e.currentTarget;
                el.style.height = "auto";
                el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void saveEdit();
                }
                if (e.key === "Escape") {
                  setEditing(false);
                }
              }}
              onPaste={onEditPaste}
              class="max-h-80 w-full resize-none bg-transparent px-2 py-1.5 text-[14px] leading-6 outline-none"
            />
            <Show when={editFiles().length > 0}>
              <ul class="mt-1 flex flex-col gap-1.5 px-1">
                <For each={editFiles()}>
                  {(p) => (
                    <PendingChip
                      item={p}
                      onRemove={() => removeEditFile(p.localId)}
                    />
                  )}
                </For>
              </ul>
            </Show>
            <div class="flex items-center justify-between gap-2 px-1.5 pb-0.5 pt-1 text-[10.5px] text-faint">
              <div class="flex items-center gap-1">
                <button
                  type="button"
                  title="Attach an image or file"
                  aria-label="Attach an image or file"
                  onClick={() => editFileInput?.click()}
                  class="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  <PaperclipIcon class="h-3.5 w-3.5" />
                </button>
                <span>Esc to cancel · Enter to save</span>
              </div>
              <Show when={editError()}>
                <span class="text-red-500">{editError()}</span>
              </Show>
            </div>
            <input
              ref={(el) => {
                editFileInput = el;
              }}
              type="file"
              multiple
              class="hidden"
              onChange={(e) => {
                addEditFiles(Array.from(e.currentTarget.files ?? []));
                e.currentTarget.value = "";
              }}
            />
          </div>
        </Show>
        <Show when={m().attachments.length > 0}>
          <div class="mt-1.5 flex flex-wrap items-center gap-2">
            <For each={m().attachments}>
              {(a) => (
                <AttachmentView projectId={props.projectId} attachment={a} />
              )}
            </For>
          </div>
        </Show>
        <ReactionRow
          messageId={m().id}
          reactions={m().reactions}
          onChange={(reactions) => props.onChanged({ ...m(), reactions })}
        />
        <ReadByRow readBy={m().read_by ?? []} />
        <Show when={m().thread} keyed>
          {(t) => (
            <button
              type="button"
              onClick={() => props.onOpenThread?.(t)}
              class="mt-1 flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[12px] font-medium text-accent-ink transition-colors hover:bg-hover"
            >
              <ThreadIcon class="h-3.5 w-3.5" />
              <span class="truncate">
                {t.title || "Thread"}
              </span>
              <span class="text-faint">
                · {t.reply_count} {t.reply_count === 1 ? "reply" : "replies"}
              </span>
            </button>
          )}
        </Show>
        <Show when={bubbles()}>
          {/* Author signature: avatar + name anchored to the bottom of the
              bubble so the sender is visible even in a long group. */}
          <div
            class={`mt-1 flex items-center gap-1.5 text-[10px] leading-3 text-faint ${
              mine() ? "flex-row-reverse" : ""
            }`}
          >
            <MessageAvatar message={m()} tiny />
            <Show
              when={m().author.id}
              fallback={
                <span
                  class="font-semibold"
                  style={{ color: authorColor(m().author.name) }}
                >
                  {m().author.name}
                </span>
              }
            >
              <A
                href={
                  m().author.kind === "agent"
                    ? `/app/ag/${m().author.id}`
                    : `/app/u/${m().author.id}`
                }
                class="font-semibold hover:underline"
                style={{ color: authorColor(m().author.name) }}
                title={`Open ${m().author.name}'s profile`}
              >
                {m().author.name}
              </A>
            </Show>
            <Show when={m().author.kind === "agent"}>
              <span class="rounded bg-accent-soft px-1 py-px font-mono text-[8.5px] font-semibold uppercase tracking-wide text-accent-ink">
                agent
              </span>
            </Show>
            <Show when={m().edited_at}>
              <span class="relative">
                <button
                  type="button"
                  title="View edit history"
                  onClick={() => setHistOpen(true)}
                  class="transition-colors hover:text-fg hover:underline"
                >
                  (edited)
                </button>
                <Show when={histOpen()}>
                  <EditHistoryPopover
                    messageId={m().id}
                    onClose={() => setHistOpen(false)}
                  />
                </Show>
              </span>
            </Show>
            <span title={new Date(m().created_at).toLocaleString()}>
              {shortTime(m().created_at)}
            </span>
          </div>
        </Show>
      </div>
      <div
        role="toolbar"
        aria-label="Message actions"
        class={
          mobileActions()
            ? "msg-actions fixed inset-x-2 bottom-36 z-40 flex max-h-40 flex-wrap items-center justify-center gap-0.5 overflow-y-auto rounded-xl border border-border bg-surface px-1 py-1 shadow-lg"
            : `msg-actions absolute -top-3 z-10 hidden max-w-[calc(100vw-2rem)] flex-wrap items-center gap-0.5 rounded-lg border border-border bg-surface px-1 py-0.5 shadow-sm group-hover:flex ${
                bubbles() && !mine() ? "left-4" : "right-3"
              }`
        }
        style={{
          display: !mobileActions() && tapped() ? "flex" : undefined,
        }}
        onClick={(e) => {
          if (mobileActions() && (e.target as HTMLElement).closest("button")) {
            setTapped(false);
          }
        }}
      >
        <For each={QUICK_REACTIONS}>
          {(emoji) => (
            <button
              type="button"
              title={`React ${emoji}`}
              aria-label={`React with ${emoji}`}
              onClick={() => void react(emoji)}
              class={`${toolBtn} text-[14px]`}
            >
              {emoji}
            </button>
          )}
        </For>
        <button
          type="button"
          title="Reply"
          aria-label="Reply"
          onClick={() => props.onReply(m())}
          class={toolBtn}
        >
          <ReplyIcon class="h-4 w-4" />
        </button>
        <Show when={!shiftHeld() && !tapped()}>
          {/* Always-reachable door into the extended actions — Shift+hover
              stays the shortcut, this is the discoverable path. */}
          <button
            type="button"
            title="More actions"
            aria-label="More actions"
            onClick={() => setTapped(true)}
            class={toolBtn}
          >
            <DotsIcon class="h-4 w-4" />
          </button>
        </Show>
        <Show when={shiftHeld() || tapped()}>
          <button
            type="button"
            title={m().pinned_at ? "Unpin message" : "Pin message"}
            aria-label={m().pinned_at ? "Unpin message" : "Pin message"}
            onClick={() => void togglePin()}
            class={toolBtn}
          >
            <PinIcon class="h-4 w-4" />
          </button>
          <button
            type="button"
            title={copied() ? "Copied" : "Copy link"}
            aria-label="Copy link to message"
            onClick={() => void copyLink()}
            class={toolBtn}
          >
            <Show when={!copied()} fallback={<CheckIcon class="h-4 w-4 text-accent-ink" />}>
              <LinkIcon class="h-4 w-4" />
            </Show>
          </button>
          <button
            type="button"
            title="Forward"
            aria-label="Forward message"
            onClick={() => setForwardOpen(true)}
            class={toolBtn}
          >
            <ForwardIcon class="h-4 w-4" />
          </button>
          <button
            type="button"
            title={copiedId() ? "Copied" : "Copy message ID"}
            aria-label="Copy message ID"
            onClick={() => void copyId()}
            class={toolBtn}
          >
            <Show when={!copiedId()} fallback={<CheckIcon class="h-4 w-4 text-accent-ink" />}>
              <TagIcon class="h-4 w-4" />
            </Show>
          </button>
          <button
            type="button"
            title="Save, remind, ask agent"
            aria-label="More message actions"
            onClick={(e) => {
              seedSaved();
              const r = e.currentTarget.getBoundingClientRect();
              setMoreMenu({ x: r.left, y: r.bottom + 4 });
            }}
            class={toolBtn}
          >
            <BookmarkIcon class="h-4 w-4" />
          </button>
        </Show>
        <Show when={props.onOpenThread && !m().thread}>
          <button
            type="button"
            title="Create thread"
            aria-label="Create thread"
            onClick={() => setThreadOpen(true)}
            class={toolBtn}
          >
            <ThreadIcon class="h-4 w-4" />
          </button>
        </Show>
        <Show
          when={canEdit()}
          fallback={
            <Show when={mine()}>
              <span
                class={`${toolBtn} cursor-not-allowed opacity-60`}
                title="Seen by an agent - editing and deletion locked"
                aria-label="Editing and deletion locked"
              >
                <LockIcon class="h-4 w-4" />
              </span>
            </Show>
          }
        >
          <button
            type="button"
            title="Edit"
            aria-label="Edit message"
            onClick={startEdit}
            class={toolBtn}
          >
            <PencilIcon class="h-4 w-4" />
          </button>
        </Show>
        <button
          type="button"
          onClick={() => setConvertOpen(true)}
          title="Convert to issue"
          aria-label="Convert message to issue"
          class={toolBtn}
        >
          <IssueIcon class="h-4 w-4" />
        </button>
        <Show when={canDelete()}>
          <button
            type="button"
            onClick={() => setDeleteOpen(true)}
            title="Delete message"
            aria-label="Delete message"
            class={`${toolBtn} hover:!text-red-500`}
          >
            <TrashIcon class="h-4 w-4" />
          </button>
        </Show>
        <Show when={mobileActions()}>
          <button
            type="button"
            title="Close message actions"
            aria-label="Close message actions"
            onClick={() => setTapped(false)}
            class={toolBtn}
          >
            <XIcon class="h-4 w-4" />
          </button>
        </Show>
      </div>
      <ConvertToIssueDialog
        projectId={props.projectId}
        message={m()}
        open={convertOpen()}
        onOpenChange={setConvertOpen}
      />
      <DeleteMessageDialog
        open={deleteOpen()}
        onOpenChange={setDeleteOpen}
        onConfirm={doDelete}
      />
      <CreateThreadDialog
        message={m()}
        open={threadOpen()}
        onOpenChange={setThreadOpen}
        onCreated={(t) => props.onOpenThread?.(t)}
      />
      <ForwardDialog
        message={m()}
        projectId={props.projectId}
        open={forwardOpen()}
        onOpenChange={setForwardOpen}
      />
      <Show when={moreMenu()}>
        {(pos) => (
          <Portal>
            <MessageMoreMenu
              x={pos().x}
              y={pos().y}
              saved={isSaved(m().id)}
              agents={props.agents}
              fileable={
                !net.isLocal() &&
                m().author.kind === "user" &&
                !(m().tags ?? []).some((t) => t === "autofile" || t === "filed")
                  ? { projectId: props.projectId, messageId: m().id }
                  : null
              }
              onSave={() => void toggleSaved(m().id)}
              onRemind={(at) => void remind(at)}
              onAskAgent={(a) => props.onAskAgent?.(m(), a)}
              onClose={() => setMoreMenu(null)}
            />
          </Portal>
        )}
      </Show>
    </div>
    </div>
  );
}

// One queued file's own preview — the bytes sit in the outbox blob store,
// so the lane shows the real image/file, not an attachment count.
function QueuedAttachment(props: { placeholderId: string }) {
  const [res] = createResource(
    () => props.placeholderId,
    async (id) => {
      const got = await queuedUploadBlob(id);
      if (!got) return null;
      return {
        url: URL.createObjectURL(got.blob),
        name: got.filename,
        type: got.blob.type,
        size: got.blob.size,
      };
    },
  );
  onCleanup(() => {
    const r = res();
    if (r) URL.revokeObjectURL(r.url);
  });
  return (
    <Show when={res()}>
      {(f) => (
        <Show
          when={f().type.startsWith("image/")}
          fallback={
            <span class="inline-flex max-w-full items-center gap-2 rounded-lg border border-dashed border-amber-500/40 bg-surface px-3 py-2 text-[13px]">
              <FileIcon class="h-4 w-4 shrink-0 text-muted" />
              <span class="truncate">{f().name}</span>
              <span class="shrink-0 text-muted">{formatBytes(f().size)}</span>
            </span>
          }
        >
          <img
            src={f().url}
            alt={f().name}
            class="max-h-48 max-w-full rounded-lg border border-border object-cover opacity-80"
          />
        </Show>
      )}
    </Show>
  );
}

// A parked send, drawn under the real messages. The outbox replays it the
// moment the server answers and the real message lands via SSE/refetch —
// the amber chip says "not there yet", the row itself says "not lost".
function QueuedRow(props: {
  q: QueuedMessage;
  meName: string;
  meAvatar: string | null;
  projectId: string;
}) {
  const { chatStyle } = useChatStyle();
  const bubbles = () => chatStyle() === "bubbles";
  const q = () => props.q;
  return (
    <div
      class={`group relative flex px-4 opacity-75 ${
        bubbles() ? "mt-3 justify-end py-[1px]" : "mt-3 gap-3 py-1"
      }`}
    >
      <Show when={!bubbles()}>
        <Avatar.Root class="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-border">
          <Avatar.Fallback
            class="text-[13px] font-semibold"
            style={{
              color: authorColor(props.meName),
              "background-color": `color-mix(in srgb, ${authorColor(props.meName)} 14%, transparent)`,
            }}
          >
            {initials(props.meName)}
          </Avatar.Fallback>
          <Avatar.Image
            src={mediaURL(props.meAvatar)}
            alt=""
            class="h-full w-full rounded-full object-cover"
          />
        </Avatar.Root>
      </Show>
      <div
        class={
          bubbles()
            ? "min-w-0 max-w-[78%] rounded-2xl rounded-br-md border border-dashed border-amber-500/50 bg-accent-soft px-3 py-1.5"
            : "min-w-0 flex-1"
        }
      >
        <div class="flex flex-wrap items-baseline gap-2">
          <Show when={!bubbles()}>
            <span
              class="text-[14.5px] font-semibold"
              style={{ color: authorColor(props.meName) }}
            >
              {props.meName}
            </span>
          </Show>
          <span class="inline-flex items-center gap-1 rounded border border-amber-500/40 px-1 py-px text-[9.5px] font-semibold uppercase tracking-wide text-amber-600 dark:text-amber-400">
            <ClockIcon class="h-2.5 w-2.5" />
            Queued — sends on reconnect
          </span>
        </div>
        <Show when={q().body.trim().length > 0}>
          <Markdown body={q().body} projectId={props.projectId} />
        </Show>
        <div class="mt-1 flex flex-wrap items-center gap-2">
          <For each={q().attachmentIds.filter((id) => id.startsWith("att:"))}>
            {(id) => <QueuedAttachment placeholderId={id} />}
          </For>
          <Show
            when={
              q().attachmentIds.filter((id) => !id.startsWith("att:")).length >
              0
            }
          >
            <p class="flex items-center gap-1.5 text-[12px] italic text-muted">
              <PaperclipIcon class="h-3 w-3" />
              {q().attachmentIds.filter((id) => !id.startsWith("att:")).length}{" "}
              attachment
              {q().attachmentIds.filter((id) => !id.startsWith("att:"))
                .length === 1
                ? ""
                : "s"}{" "}
              uploaded
            </p>
          </Show>
        </div>
      </div>
      <button
        type="button"
        title="Discard queued message"
        aria-label="Discard queued message"
        onClick={() => void removeOutboxEntry(q().entryId)}
        class="absolute right-3 top-1 rounded-md p-1 text-faint opacity-0 transition-opacity hover:bg-hover hover:text-red-500 group-hover:opacity-100"
      >
        <XIcon class="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

function PendingChip(props: {
  item: PendingAttachment;
  onRemove: () => void;
  onPreview?: () => void;
}) {
  const item = () => props.item;
  const meta = () => {
    const ext = item().file.name.split(".").pop()?.toUpperCase() ?? "FILE";
    if (item().status === "error") {
      return item().error ?? "Upload failed";
    }
    const size = formatBytes(item().file.size || item().size || 0);
    if (item().status === "queued") return `${size} · ${ext} · queued`;
    return item().status === "uploading"
      ? "uploading…"
      : `${size} · ${ext} · ready`;
  };
  return (
    <li
      class={`flex items-center gap-3 rounded-xl border bg-surface py-1.5 pl-1.5 pr-2 ${
        item().status === "error" ? "border-red-500/50" : "border-border"
      }`}
    >
      <Show
        when={item().previewUrl}
        fallback={
          <span class="flex h-[52px] w-[52px] shrink-0 items-center justify-center rounded-lg border border-border bg-surface-2">
            <FileIcon class="h-5 w-5 text-muted" />
          </span>
        }
      >
        {(url) => (
          <button
            type="button"
            onClick={props.onPreview}
            aria-label={`Preview ${item().file.name}`}
            class="shrink-0 rounded-lg transition-opacity hover:opacity-80"
          >
            <img
              src={url()}
              alt=""
              class="h-[52px] w-[52px] rounded-lg border border-border object-cover"
            />
          </button>
        )}
      </Show>
      <div class="min-w-0">
        <p class="truncate text-[13px] font-medium leading-tight">
          {item().file.name}
        </p>
        <p
          class={`mt-0.5 flex items-center gap-1.5 text-[11.5px] leading-tight ${
            item().status === "error" ? "text-red-500" : "text-muted"
          }`}
        >
          <Show when={item().status === "uploading"}>
            <Spinner class="h-2.5 w-2.5" />
          </Show>
          {meta()}
        </p>
      </div>
      <button
        type="button"
        onClick={props.onRemove}
        aria-label={`Remove ${item().file.name}`}
        class="ml-1 shrink-0 rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-red-500"
      >
        <XIcon class="h-3.5 w-3.5" />
      </button>
    </li>
  );
}

// Deleting a thread = expiring it now; the next listThreads call sweeps the
// row server-side. Confirmed via the shared destructive modal.
async function expireThreadNow(t: { id: string; title?: string | null }) {
  const ok = await confirmDestructive({
    title: `Delete thread "${t.title || "Thread"}"`,
    body: "The thread and its replies are removed permanently.",
    confirmLabel: "Delete thread",
  });
  if (!ok) return false;
  await api
    .setThreadExpiry(t.id, new Date(Date.now() - 1000).toISOString())
    .catch(() => {});
  return true;
}

// ThreadsModal — the project's thread index ("See all threads"), most
// recently active first. Picking one opens the thread panel; hover shows a
// delete action.
function ThreadsModal(props: {
  projectId: string;
  onPick: (t: ThreadSummary) => void;
  onClose: () => void;
}) {
  const [threads, { refetch }] = createResource(
    () => props.projectId,
    async (id) => (await api.listThreads(id)).threads,
  );
  const unsub = subscribe((e) => {
    if (e.type === "stream.resync") {
      refetch();
      return;
    }
    if (e.project_id === props.projectId && e.type.startsWith("thread.")) {
      refetch();
    }
  });
  onCleanup(unsub);

  async function remove(t: ThreadSummary) {
    if (!(await expireThreadNow(t))) return;
    refetch(); // listThreads sweeps expired rows
  }
  return (
    <div
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") props.onClose();
      }}
    >
      <div class="flex max-h-[80vh] w-full max-w-lg flex-col rounded-xl border border-border bg-surface shadow-xl">
        <div class="flex items-center justify-between border-b border-border px-5 py-3">
          <h2 class="flex items-center gap-2 text-[14px] font-semibold">
            <ThreadIcon class="h-4 w-4" /> Threads
          </h2>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="Close"
            class="rounded p-1 text-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <XIcon class="h-4 w-4" />
          </button>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto">
          <Show
            when={threads.latest}
            fallback={
              <div class="flex justify-center py-12">
                <Spinner class="h-4 w-4" />
              </div>
            }
          >
            <ul class="divide-y divide-border">
              <For
                each={threads()}
                fallback={
                  <li class="px-5 py-10 text-center text-[13px] text-muted">
                    No threads yet — start one from a message.
                  </li>
                }
              >
                {(t) => (
                  <li class="group flex items-center transition-colors hover:bg-hover">
                    <button
                      type="button"
                      onClick={() => props.onPick(t)}
                      class="block min-w-0 flex-1 px-5 py-3 text-left"
                    >
                      <div class="flex items-baseline gap-2">
                        <span class="min-w-0 flex-1 truncate text-[13.5px] font-medium">
                          {t.title || "Thread"}
                        </span>
                        <span class="shrink-0 text-[11px] text-faint">
                          {timeAgo(t.last_reply_at ?? t.created_at)}
                        </span>
                      </div>
                      <p class="mt-0.5 truncate text-[12px] text-muted">
                        {t.reply_count}{" "}
                        {t.reply_count === 1 ? "reply" : "replies"}
                        {t.expires_at
                          ? ` · expires ${timeUntil(t.expires_at)}`
                          : ""}
                        {t.parent?.preview
                          ? ` · ${t.parent?.author ?? ""}: ${t.parent?.preview}`
                          : ""}
                      </p>
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete thread ${t.title ?? ""}`}
                      title="Delete thread"
                      onClick={(e) => {
                        e.stopPropagation();
                        void remove(t);
                      }}
                      class="mr-3 shrink-0 rounded p-1 text-faint opacity-0 transition-opacity hover:text-red-500 focus-visible:opacity-100 group-hover:opacity-100"
                    >
                      <TrashIcon class="h-3.5 w-3.5" />
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
      </div>
    </div>
  );
}

function ConversationThread(props: {
  conversationId: string;
  projectId: string;
  onOpenThread?: (t: ThreadSummary) => void;
}) {
  const session = useSession();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [messages, setMessages] = createSignal<Message[]>([]);
  const [highlightId, setHighlightId] = createSignal<string | null>(null);
  const [pinsOpen, setPinsOpen] = createSignal(false);
  const [pinFilter, setPinFilter] = createSignal("");
  const filteredPins = () => {
    const list = pins() ?? [];
    const q = pinFilter().trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (p) =>
        p.body.toLowerCase().includes(q) ||
        p.author.name.toLowerCase().includes(q),
    );
  };
  const [threadsOpen, setThreadsOpen] = createSignal(false);
  const [hasMore, setHasMore] = createSignal(false);
  const [loadingMore, setLoadingMore] = createSignal(false);
  // Drafts persist per conversation — navigating to the board and back keeps
  // an unsent message (and its tags) intact. Stored locally; cleared on send.
  const draftKey = `relay.draft.${props.conversationId}`;
  const savedDraft = (() => {
    try {
      const raw = localStorage.getItem(draftKey);
      return raw
        ? (JSON.parse(raw) as {
            body?: string;
            tags?: string[];
            attachments?: { id: string; name: string; size: number; type: string }[];
          })
        : null;
    } catch {
      return null;
    }
  })();
  const [draft, setDraft] = createSignal(savedDraft?.body ?? "");
  const [sending, setSending] = createSignal(false);
  // Message tags: draftTags ride on the next send; tagFilter narrows the
  // view server-side (ListMessages accepts ?tag=).
  const [draftTags, setDraftTags] = createSignal<string[]>(
    savedDraft?.tags ?? [],
  );
  createEffect(() => {
    const body = draft();
    const tags = draftTags();
    // Already-uploaded attachments persist too — the file is on the server,
    // so restoring only needs its id/name/size. "uploading"/"error" entries
    // don't survive a reload (their File object is gone anyway).
    const attachments = pending()
      .flatMap((p) =>
        p.status === "ready" && p.attachmentId
          ? [
              {
                id: p.attachmentId,
                name: p.file.name,
                size: p.file.size || p.size || 0,
                type: p.file.type,
              },
            ]
          : [],
      );
    try {
      if (!body.trim() && tags.length === 0 && attachments.length === 0) {
        localStorage.removeItem(draftKey);
      } else {
        localStorage.setItem(
          draftKey,
          JSON.stringify({ body, tags, attachments }),
        );
      }
    } catch {
      /* storage full/denied — drafts are best-effort */
    }
  });
  const [tagPickerOpen, setTagPickerOpen] = createSignal(false);
  const [customTag, setCustomTag] = createSignal("");
  const [tagFilter, setTagFilter] = createSignal("");
  const PRESET_TAGS = ["frontend", "backend", "visual", "mcp", "docs", "review"];

  function normalizeTag(t: string): string {
    return t.trim().toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 24);
  }
  function toggleDraftTag(t: string) {
    setDraftTags((cur) =>
      cur.includes(t)
        ? cur.filter((x) => x !== t)
        : cur.length < 8
          ? [...cur, t]
          : cur,
    );
  }
  function addCustomTag() {
    const t = normalizeTag(customTag());
    if (t) toggleDraftTag(t);
    setCustomTag("");
  }
  // Tags seen on loaded messages feed the filter chip row.
  const seenTags = createMemo(() => {
    const s = new Set<string>();
    for (const m of messages()) for (const t of m.tags ?? []) s.add(t);
    return [...s].sort();
  });
  const [sendError, setSendError] = createSignal<string | null>(null);
  const [schedOpen, setSchedOpen] = createSignal(false);
  // Messages that arrived while the reader was scrolled up — drives the
  // Discord-style "New messages" jump pill above the composer.
  const [newBelow, setNewBelow] = createSignal(0);
  // Restore staged attachments for this conversation: in-session navigation
  // keeps the live File objects (pendingDrafts); a reload restores the
  // already-uploaded ones from localStorage with stub Files — the bytes live
  // on the server under attachmentId, so sending still links them.
  const [pending, setPending] = createSignal<PendingAttachment[]>(
    pendingDrafts.get(props.conversationId) ??
      (savedDraft?.attachments ?? []).map((a) => ({
        localId: `restored-${a.id}`,
        file: new File([], a.name, { type: a.type }),
        previewUrl: a.type.startsWith("image/")
          ? api.attachmentURL(props.projectId, a.id)
          : null,
        status: "ready",
        attachmentId: a.id,
        size: a.size,
      })),
  );
  createEffect(() => {
    const list = pending();
    if (list.length > 0) pendingDrafts.set(props.conversationId, list);
    else pendingDrafts.delete(props.conversationId);
  });
  // Lightbox for a staged image chip (pending files aren't on the server
  // yet, so FilePreview's repo read can't show them).
  const [pendingPreview, setPendingPreview] = createSignal<{
    url: string;
    name: string;
  } | null>(null);
  const [dragging, setDragging] = createSignal(false);
  const [replyTo, setReplyTo] = createSignal<Message | null>(null);
  // /clear and /new both wipe the channel — confirmClear records which
  // command was typed (false = /clear, true = /new) or null when closed.
  const [confirmClear, setConfirmClear] = createSignal<boolean | null>(null);
  // One attach button opens a small menu: file picker or folder picker —
  // <input type=file> can't offer both modes at once.
  const [attachOpen, setAttachOpen] = createSignal(false);
  let attachWrapEl: HTMLDivElement | undefined;
  createEffect(() => {
    if (!attachOpen()) return;
    const onDown = (e: PointerEvent) => {
      if (attachWrapEl && !attachWrapEl.contains(e.target as Node)) {
        setAttachOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAttachOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    onCleanup(() => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    });
  });

  // Custom name colors come from the workspace member list, loaded once.
  createResource(() => props.projectId, async (id) => {
    try {
      const p = await api.getProject(id);
      await loadNameColors(p.workspace_id);
    } catch {
      /* palette defaults are fine */
    }
  });

  // Mentions: @ opens the unified menu (people, agents, issues, PRs, files),
  // # jumps straight to issues. @file:/@gh: keep their prefixes for paths.
  const [repos, { refetch: refetchRepos }] = createResource(
    () => props.projectId,
    async (id) => (await api.listProjectRepos(id)).repos,
  );
  const [mentionables, { refetch: refetchMentionables }] = createResource(
    () => props.projectId,
    async (id) => {
      try {
        return await api.mentionables(id);
      } catch {
        return { users: [], agents: [], issues: [], repos: [] };
      }
    },
  );
  // The @-menu loads once — a new agent/member/channel would otherwise stay
  // invisible until remount. Repos ride along (cheap, same trigger).
  const unsubMenus = subscribe((e) => {
    if (e.type === "stream.resync") {
      refetchMentionables();
      return;
    }
    if (e.project_id !== props.projectId) return;
    if (
      e.type === "agent.changed" ||
      e.type.startsWith("channel.") ||
      e.type.startsWith("issue.")
    ) {
      refetchMentionables();
      refetchRepos();
    }
  });
  onCleanup(unsubMenus);
  const [localPaths, setLocalPaths] = createSignal<string[] | null>(null);
  const [ghPaths, setGhPaths] = createSignal<string[] | null>(null);
  const [mention, setMention] = createSignal<{
    kind: "all" | "issue" | "file" | "gh" | "cmd";
    part: string;
    start: number;
  } | null>(null);
  const [mentionIdx, setMentionIdx] = createSignal(0);
  const [preview, setPreview] = createSignal<{
    src: string;
    repo?: string;
    path: string;
  } | null>(null);
  let scrollEl: HTMLDivElement | undefined;
  let inputEl: HTMLTextAreaElement | undefined;
  let fileEl: HTMLInputElement | undefined;
  let dirEl: HTMLInputElement | undefined;

  const [firstPage] = createResource(
    () => ({ id: props.conversationId, tag: tagFilter() }),
    ({ id, tag }) =>
      api.listMessages(id, { limit: PAGE_SIZE, tag: tag || undefined }),
  );

  const [pins, { refetch: refetchPins }] = createResource(
    () => props.conversationId,
    async (id) => {
      try {
        return (await api.listPins(id)).messages;
      } catch {
        return [] as Message[];
      }
    },
  );

  function markLatestRead() {
    // Bulk: the badge counts every unread message, so marking only the
    // latest leaves the rest flagged. Mark the whole conversation read.
    void api
      .markConversationRead(props.conversationId)
      .then(() => refreshUnread())
      .catch(() => {});
  }

  function replaceMessage(m: Message) {
    setMessages((cur) => cur.map((x) => (x.id === m.id ? { ...m } : x)));
  }

  function removeMessage(id: string) {
    setMessages((cur) =>
      cur
        .filter((x) => x.id !== id)
        .map((x) =>
          x.parent?.id === id
            ? { ...x, parent: { ...x.parent, deleted: true } }
            : x,
        ),
    );
  }

  // Typing indicators — ephemeral. Each event grants ~4s of visibility;
  // senders throttle to one POST per 3s of keystrokes.
  const [typers, setTypers] = createSignal<
    Record<string, { name: string; until: number }>
  >({});
  const pruneTypers = setInterval(() => {
    const now = Date.now();
    setTypers((cur) => {
      const next = Object.fromEntries(
        Object.entries(cur).filter(([, t]) => t.until > now),
      );
      return Object.keys(next).length === Object.keys(cur).length
        ? cur
        : next;
    });
  }, 1000);
  onCleanup(() => clearInterval(pruneTypers));
  let lastTypingSent = 0;
  const maybeTyping = () => {
    if (Date.now() - lastTypingSent < 3000) return;
    lastTypingSent = Date.now();
    api.sendTyping(props.conversationId).catch(() => {});
  };
  const typingLabel = () => {
    const names = Object.values(typers()).map((t) => t.name);
    if (names.length === 0) return "";
    if (names.length === 1) return `${names[0]} is typing…`;
    if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
    return "Several people are typing…";
  };

  const unsub = subscribe((e) => {
    const data = e.data as Record<string, unknown> | undefined;
    if (e.type === "stream.resync") {
      // Frames may have been missed while the stream was dead — replace the
      // tail with a fresh latest page so new, edited and deleted messages
      // all reconcile in one pass.
      void api
        .listMessages(props.conversationId, {
          limit: PAGE_SIZE,
          tag: tagFilter() || undefined,
        })
        .then((page) => {
          if (page.messages.length === 0) {
            if (!tagFilter()) setMessages([]);
            return;
          }
          const oldest = page.messages[0]!.created_at;
          setMessages((cur) => [
            ...cur.filter((m) => m.created_at < oldest),
            ...page.messages,
          ]);
          void refetchPins();
          markLatestRead();
        })
        .catch(() => {});
      return;
    }
    if (!data || data.conversation_id !== props.conversationId) return;
    if (e.type === "typing") {
      const u = data.user as { id: string; name: string } | undefined;
      if (u && u.id !== session.user()?.id) {
        setTypers((cur) => ({
          ...cur,
          [u.id]: { name: u.name, until: Date.now() + 4000 },
        }));
      }
      return;
    }
    if (e.type === "message.created") {
      // Broadcasts from the MCP/agent write path carry a slimmer shape than
      // the REST serializer: reactions/read_by/agent_read are absent and the
      // author uses `avatar` rather than `avatar_url`. Fill the defaults so
      // downstream views (ReactionRow reads props.reactions.length) don't
      // throw mid-render and silently drop the live append.
      const m = data.message as Message;
      m.reactions ??= [];
      m.read_by ??= [];
      m.agent_read ??= false;
      const author = m.author as Message["author"] & { avatar?: string | null };
      if (author.avatar_url == null && author.avatar != null) {
        author.avatar_url = author.avatar;
      }
      // Under an active tag filter only matching messages join the view.
      if (tagFilter() && !(m.tags ?? []).includes(tagFilter())) return;
      setMessages((cur) =>
        cur.some((x) => x.id === m.id) ? cur : [...cur, m],
      );
      if (!stickToBottom) setNewBelow((n) => n + 1);
      markLatestRead();
    } else if (e.type === "message.updated") {
      replaceMessage(data.message as Message);
      const upd = data.message as Message;
      if (upd.pinned_at !== undefined) void refetchPins();
    } else if (e.type === "message.deleted") {
      removeMessage(data.message_id as string);
      void refetchPins();
    } else if (e.type === "conversation.cleared") {
      setMessages([]);
      setHasMore(false);
      void refetchPins();
      void refreshUnread();
    } else if (e.type === "reaction.updated") {
      const mid = data.message_id as string;
      const reactions = (data.reactions ?? []) as Reaction[];
      setMessages((cur) =>
        cur.map((x) => (x.id === mid ? { ...x, reactions } : x)),
      );
    } else if (e.type === "message.read") {
      // Read receipt — agent or human reader — merge into each message.
      const ids = (data.message_ids ?? []) as string[];
      const who = (data.agent ?? data.user) as ReadReceipt | undefined;
      if (ids.length && who) {
        const receipt: ReadReceipt = {
          id: who.id,
          name: who.name,
          avatar_url: who.avatar_url ?? null,
          read_at: new Date().toISOString(),
        };
        setMessages((cur) =>
          cur.map((x) =>
            ids.includes(x.id) &&
            x.author.id !== receipt.id &&
            !(x.read_by ?? []).some((r) => r.id === receipt.id)
              ? { ...x, read_by: [...(x.read_by ?? []), receipt], agent_read: true }
              : x,
          ),
        );
      }
    } else if (e.type === "thread.created" || e.type === "thread.updated") {
      // Events are keyed to the parent conversation — patch the chip on the
      // parent message live (create shows it, replies bump the count).
      const mid = data.parent_message_id as string;
      const t = data.thread as Thread | undefined;
      if (t) {
        const chip: ThreadSummary = {
          id: t.id,
          title: t.title,
          reply_count: t.reply_count,
        };
        setMessages((cur) =>
          cur.map((x) => (x.id === mid ? { ...x, thread: chip } : x)),
        );
      }
    } else if (e.type === "thread.deleted") {
      // Expired/deleted thread — drop its chip from the parent message.
      const mid = data.parent_message_id as string;
      const tid = data.thread_id as string;
      if (mid && tid) {
        setMessages((cur) =>
          cur.map((x) =>
            x.id === mid && x.thread?.id === tid
              ? { ...x, thread: undefined }
              : x,
          ),
        );
      }
    }
  });
  onCleanup(unsub);

  let seededFor = "";
  // "New" divider boundary — the oldest message this user hadn't read when
  // the channel opened. Snapshot from the first page before the bulk
  // mark-read, kept for the session so the divider doesn't flicker away.
  const [unreadBoundary, setUnreadBoundary] = createSignal<string | null>(
    null,
  );
  createEffect(() => {
    const page = firstPage();
    const key = props.conversationId + "|" + tagFilter();
    if (page && seededFor !== key) {
      seededFor = key;
      // Re-anchor: a fresh page always starts pinned to the bottom,
      // whatever the previous conversation's scroll position was. The
      // reset must precede setMessages so the lastId effect below fires
      // with stickToBottom already true.
      stickToBottom = true;
      lastSeenId = undefined;
      const boundary = page.first_unread_id ?? null;
      setUnreadBoundary(boundary);
      setMessages(page.messages);
      setHasMore(page.has_more);
      markLatestRead();
      // Fonts/images decode after this paint and can push content taller —
      // two snaps cover the common late-layout cases (RO catches the rest).
      requestAnimationFrame(() => {
        const target =
          boundary &&
          (document.getElementById("unread-divider") ??
            document.getElementById(`msg-${boundary}`));
        if (target) {
          stickToBottom = false;
          target.scrollIntoView({ block: "start" });
        } else if (boundary) {
          // Boundary older than the loaded window — page history back to it
          // instead of landing at the bottom.
          stickToBottom = false;
          void jumpTo(boundary);
        } else if (stickToBottom) {
          snapToBottom();
        }
      });
      setTimeout(() => {
        if (stickToBottom) snapToBottom();
      }, 120);
    }
  });

  // Scroll to the bottom when the latest message changes AND the reader is
  // already near the bottom (or this is the first page). "Load earlier"
  // prepends keep the viewport anchored instead of jumping.
  let stickToBottom = true;
  let lastSeenId: string | undefined;
  let lastScrollTop = 0;
  // Programmatic snaps fire scroll events that look exactly like user
  // scrolls; while a snap is in flight the handler must not read them as
  // "user scrolled away" (this broke autoscroll in non-maximized windows,
  // where resize churn emits extra scroll events).
  let snapping = false;
  function snapToBottom() {
    if (!scrollEl) return;
    snapping = true;
    scrollEl.scrollTop = scrollEl.scrollHeight;
  }
  createEffect(() => {
    const lastId = messages().at(-1)?.id;
    if (lastId && lastId !== lastSeenId) {
      lastSeenId = lastId;
      if (stickToBottom) snapToBottom();
    }
  });

  // Late layout shifts (avatars, images arriving after first paint) grow the
  // column — snap back down while the reader is pinned to the bottom.
  const ro = new ResizeObserver(() => {
    if (stickToBottom) snapToBottom();
  });
  onCleanup(() => ro.disconnect());

  // NOTE: pending preview URLs are intentionally NOT revoked on unmount —
  // pendingDrafts retains them so a navigation round-trip keeps the chips.

  async function loadEarlier() {
    const first = messages()[0];
    if (!first || loadingMore() || !hasMore()) {
      return;
    }
    setLoadingMore(true);
    try {
      // Anchor to the first visible message row, not a raw scrollHeight delta:
      // attachments settling above it during the fetch would still shift a
      // delta-based restore. Solid applies DOM updates synchronously, so the
      // post-render rect read below forces layout with the new rows mounted.
      let anchorEl: HTMLElement | undefined;
      let anchorOffset = 0;
      if (scrollEl) {
        const boxTop = scrollEl.getBoundingClientRect().top;
        for (const el of scrollEl.querySelectorAll<HTMLElement>(
          '[id^="msg-"]',
        )) {
          const r = el.getBoundingClientRect();
          if (r.bottom > boxTop) {
            anchorEl = el;
            anchorOffset = r.top - boxTop;
            break;
          }
        }
      }
      const page = await api.listMessages(props.conversationId, {
        limit: PAGE_SIZE,
        before: first.id,
        tag: tagFilter() || undefined,
      });
      if (page.messages.length > 0) {
        setMessages((cur) => [...page.messages, ...cur]);
      }
      setHasMore(page.has_more);
      if (scrollEl && anchorEl?.isConnected) {
        const drift =
          anchorEl.getBoundingClientRect().top -
          scrollEl.getBoundingClientRect().top -
          anchorOffset;
        if (drift !== 0) scrollEl.scrollTop += drift;
      }
    } finally {
      setLoadingMore(false);
    }
  }

  // Center a message in the scroll port, paging history back until it mounts
  // (permalinks and pin jumps can target messages older than the first page).
  async function jumpTo(messageId: string) {
    for (let i = 0; i <= 8; i++) {
      const el = document.getElementById(`msg-${messageId}`);
      if (el) {
        el.scrollIntoView({ block: "center" });
        setHighlightId(messageId);
        setTimeout(
          () => setHighlightId((cur) => (cur === messageId ? null : cur)),
          1800,
        );
        return;
      }
      if (!hasMore() || loadingMore() || i === 8) break;
      await loadEarlier();
    }
  }

  // ?msg=<id> permalinks land here after the first page seeds; tracking the
  // last target (not a boolean) lets a second permalink jump work without a
  // remount.
  let permalinkLast: string | null = null;
  createEffect(() => {
    const raw = searchParams.msg;
    const target = (Array.isArray(raw) ? raw[0] : raw) ?? null;
    if (!target) {
      permalinkLast = null;
      return;
    }
    if (target === permalinkLast || firstPage.state !== "ready") return;
    permalinkLast = target;
    void jumpTo(target);
  });

  function autogrow() {
    if (inputEl) {
      inputEl.style.height = "auto";
      inputEl.style.height = `${Math.min(inputEl.scrollHeight, 160)}px`;
    }
  }

  // --- file mentions ---

  async function loadLocalPaths() {
    if (localPaths() !== null) return;
    setLocalPaths([]);
    try {
      const r = await api.listProjectFiles(props.projectId, "", true);
      setLocalPaths(r.entries.map((e) => e.path));
    } catch {
      setLocalPaths([]); // no folder linked or unreadable
    }
  }

  async function loadGhPaths() {
    if (ghPaths() !== null) return;
    setGhPaths([]);
    try {
      const out: string[] = [];
      for (const r of repos() ?? []) {
        const t = await api.repoFileTree(props.projectId, r.full_name);
        for (const e of t.entries) {
          if (!e.dir) {
            out.push(`${r.full_name}:${e.path}`);
          }
        }
      }
      setGhPaths(out);
    } catch {
      setGhPaths([]);
    }
  }

  // Detects the mention token under the caret: "@<part>" (unified), "#<part>"
  // (issues only), "@file:<part>", "@gh:<part>". Trigger must sit at the
  // start of a word — emails and prose don't open the menu.
  function detectMention(text: string, caret: number) {
    const before = text.slice(0, caret);
    // "/" only opens the command menu at the very start of the draft — a
    // slash mid-sentence (and/or, /usr/bin) is just text.
    const c = before.match(/^\/([\w-]*)$/);
    if (c) {
      setMention({ kind: "cmd", part: c[1] ?? "", start: 0 });
      setMentionIdx(0);
      return;
    }
    const m = before.match(/(?:^|\s)([@#])([\w:./-]*)$/);
    if (!m) {
      setMention(null);
      return;
    }
    const start = caret - m[2]!.length - 1;
    const part = m[2] ?? "";
    let kind: "all" | "issue" | "file" | "gh" = "all";
    if (m[1] === "#") {
      kind = "issue";
    } else if (part.startsWith("file:")) {
      kind = "file";
    } else if (part.startsWith("gh:")) {
      kind = "gh";
    }
    setMention({
      kind,
      part: kind === "file" || kind === "gh" ? part.slice(part.indexOf(":") + 1) : part,
      start,
    });
    setMentionIdx(0);
    if (kind === "file") {
      void loadLocalPaths();
    } else if (kind === "gh") {
      void loadGhPaths();
    }
  }

  interface MentionItem {
    icon: "user" | "agent" | "issue" | "pr" | "file" | "cmd";
    label: string;
    sub?: string;
    insert: string;
  }

  const mentionCandidates = (): MentionItem[] => {
    const m = mention();
    if (!m) return [];
    const needle = m.part.toLowerCase();
    const fit = (...hay: (string | undefined)[]) =>
      !needle || hay.some((h) => h?.toLowerCase().includes(needle));
    if (m.kind === "cmd") {
      return SLASH_COMMANDS.filter(
        (c) => !needle || c.name.startsWith(needle),
      ).map((c) => ({
        icon: "cmd" as const,
        label: `/${c.name}${c.args ? " " + c.args : ""}`,
        sub: c.desc,
        insert: `/${c.name}`,
      }));
    }
    if (m.kind === "file" || m.kind === "gh") {
      const src = m.kind === "file" ? (localPaths() ?? []) : (ghPaths() ?? []);
      return src
        .filter((p) => fit(p))
        .slice(0, 8)
        .map((p) => ({
          icon: "file" as const,
          label: p.split("/").pop() ?? p,
          sub: p,
          insert: m.kind === "file" ? `@file:${p}` : `@gh:${p}`,
        }));
    }
    const mm = mentionables();
    if (!mm) return [];
    const out: MentionItem[] = [];
    if (m.kind === "all") {
      for (const u of mm.users) {
        if (fit(u.name)) {
          out.push({
            icon: "user",
            label: u.name,
            sub: "member",
            insert: `@user:${u.name.toLowerCase().replace(/\s+/g, "-")}`,
          });
        }
      }
      for (const a of mm.agents) {
        if (fit(a.name, a.slug)) {
          out.push({
            icon: "agent",
            label: a.name,
            sub: `agent · ${a.slug}`,
            insert: `@agent:${a.slug}`,
          });
        }
      }
    }
    for (const i of mm.issues) {
      if (!fit(i.key, i.title)) continue;
      if (i.kind === "pull_request") {
        out.push({
          icon: "pr",
          label: `${i.repo}#${i.github_number}`,
          sub: i.title,
          insert: `${i.repo}#${i.github_number}`,
        });
      } else {
        out.push({
          icon: "issue",
          label: i.key,
          sub: i.title,
          insert: i.key,
        });
      }
    }
    if (m.kind === "all") {
      for (const r of mm.repos) {
        if (fit(r)) {
          out.push({
            icon: "pr",
            label: `${r}#…`,
            sub: "GitHub issue or PR number",
            insert: `${r}#`,
          });
        }
      }
    }
    return out.slice(0, 8);
  };

  function pickMention(item: MentionItem) {
    const m = mention();
    if (!m || !inputEl) return;
    const text = draft();
    const token = item.insert;
    // repo# items leave the caret mid-token so the user types the number
    const tail = token.endsWith("#") ? "" : " ";
    const next = `${text.slice(0, m.start)}${token}${tail}${text.slice(inputEl.selectionStart)}`;
    setDraft(next);
    setMention(null);
    const el = inputEl;
    queueMicrotask(() => {
      el.focus();
      const pos = m.start + token.length + tail.length;
      el.setSelectionRange(pos, pos);
      autogrow();
      if (tail === "") detectMention(next, pos);
    });
  }

  // File preview modal, opened by md-file chip clicks anywhere in the thread.
  const onOpenFile = (e: Event) => {
    const d = (e as CustomEvent).detail as {
      src: string;
      repo?: string;
      path: string;
      projectId?: string;
    };
    if (d.projectId !== props.projectId || !d.path) return;
    setPreview({ src: d.src, repo: d.repo, path: d.path });
  };
  onMount(() => {
    window.addEventListener("relay:open-file", onOpenFile);
    // A restored draft needs the composer sized to its content.
    requestAnimationFrame(autogrow);
    // Entering a chat puts the caret in the composer — pointer:fine only,
    // so touch devices don't get a surprise keyboard.
    if (window.matchMedia("(pointer: fine)").matches) {
      requestAnimationFrame(() => inputEl?.focus());
    }
  });
  onCleanup(() => window.removeEventListener("relay:open-file", onOpenFile));

  // --- attachments ---

  const hasUploading = () =>
    pending().some((p) => p.status === "uploading");

  function updatePending(localId: string, patch: Partial<PendingAttachment>) {
    setPending((cur) =>
      cur.map((p) => (p.localId === localId ? { ...p, ...patch } : p)),
    );
  }

  function removePending(localId: string) {
    const item = pending().find((p) => p.localId === localId);
    if (item?.previewUrl) {
      URL.revokeObjectURL(item.previewUrl);
    }
    // A placeholder id IS the outbox entry id — removing the chip drops
    // the parked upload so it never replays.
    if (item?.attachmentId?.startsWith("att:")) {
      void removeOutboxEntry(item.attachmentId);
    }
    // The entry's draft marker goes with it — otherwise a removed (or
    // never-uploaded) file leaves a dead [filename] token behind.
    if (item?.marker) {
      setDraft((cur) => stripMarkerText(cur, item.marker!));
    }
    setPending((cur) => cur.filter((p) => p.localId !== localId));
  }

  async function upload(localId: string, file: File) {
    try {
      const attachment = await api.uploadAttachment(props.projectId, file);
      // Parked uploads come back with an outbox placeholder id — the chip
      // says "queued" and the message can still send behind it.
      updatePending(localId, {
        status: attachment.id.startsWith("att:") ? "queued" : "ready",
        attachmentId: attachment.id,
      });
    } catch (err) {
      updatePending(localId, {
        status: "error",
        error:
          err instanceof ApiClientError && err.status === 413
            ? `Files can be at most ${MAX_FILE_MIB} MiB`
            : err instanceof Error
              ? err.message
              : "Upload failed",
      });
      // The file will never attach (e.g. 403 on a limited-tier server) —
      // drop its draft marker now so it can't send as a dead token. The
      // error chip stays, with the reason.
      const marker = pending().find((p) => p.localId === localId)?.marker;
      if (marker) {
        setDraft((cur) => stripMarkerText(cur, marker));
      }
    }
  }

  // crypto.randomUUID requires a secure context; LAN dev origins are not.
  const newLocalId = () =>
    crypto.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  // insertAtCursor splices text into the draft where the caret sits,
  // padding with a space when the marker would butt up against a word.
  function insertAtCursor(el: HTMLTextAreaElement, text: string) {
    const cur = draft();
    const start = el.selectionStart ?? cur.length;
    const end = el.selectionEnd ?? cur.length;
    const pre = start > 0 && !/\s/.test(cur[start - 1]!) ? " " : "";
    const post = end < cur.length && !/\s/.test(cur[end]!) ? " " : " ";
    const next = cur.slice(0, start) + pre + text + post + cur.slice(end);
    setDraft(next);
    requestAnimationFrame(() => {
      const pos = start + pre.length + text.length + post.length;
      el.selectionStart = el.selectionEnd = pos;
      autogrow();
    });
  }

  function addFiles(files: readonly File[]) {
    // [image N] / [filename] markers anchor each staged attachment in the
    // draft so readers (and agents) can tell which file maps to which
    // words. Runs for every attach path — picker, folder, drop, paste.
    let imgN = pending().filter(
      (p) => p.file.type.startsWith("image/") && p.status !== "error",
    ).length;
    for (const file of files) {
      const localId = newLocalId();
      let entry: PendingAttachment;
      if (file.size > MAX_FILE_BYTES) {
        entry = {
          localId,
          file,
          previewUrl: null,
          status: "error",
          error: `Files can be at most ${MAX_FILE_MIB} MiB`,
        };
      } else if (
        pending().filter((p) => p.status !== "error").length >=
        MAX_ATTACHMENTS
      ) {
        entry = {
          localId,
          file,
          previewUrl: null,
          status: "error",
          error: `A message can have at most ${MAX_ATTACHMENTS} attachments`,
        };
      } else {
        entry = {
          localId,
          file,
          previewUrl: file.type.startsWith("image/")
            ? URL.createObjectURL(file)
            : null,
          status: "uploading",
        };
      }
      setPending((cur) => [...cur, entry]);
      if (entry.status === "uploading") {
        void upload(localId, file);
        if (inputEl) {
          if (document.activeElement !== inputEl) {
            // Never-focused textareas report caret 0 — append at the end.
            inputEl.selectionStart = inputEl.selectionEnd = draft().length;
          }
          const marker = attachmentMarker(file, file.type.startsWith("image/") ? ++imgN : 0);
          updatePending(localId, { marker });
          insertAtCursor(inputEl, marker);
        }
      }
    }
  }

  const readyIds = () =>
    pending().flatMap((p) =>
      p.attachmentId === undefined ? [] : [p.attachmentId],
    );

  const canSend = () =>
    !sending() &&
    !hasUploading() &&
    (draft().trim().length > 0 || readyIds().length > 0);

  function clearDraft() {
    setDraft("");
    setMention(null);
    if (inputEl) inputEl.style.height = "auto";
  }

  // The textarea is disabled while sending() — a same-tick focus() is a
  // no-op, so refocus on the next frame once it has re-enabled.
  const refocus = () => requestAnimationFrame(() => inputEl?.focus());

  async function send() {
    const body = draft().trim();
    if (!canSend()) {
      return;
    }
    // Slash commands run locally or hit other endpoints — never posted as
    // plain messages. Unknown "/…" text falls through and posts as-is.
    if (body.startsWith("/")) {
      const sp = body.indexOf(" ");
      const cmd = (sp === -1 ? body : body.slice(0, sp)).toLowerCase();
      const arg = sp === -1 ? "" : body.slice(sp + 1).trim();
      const needArg = (usage: string) => {
        setSendError(`Usage: ${usage}`);
        return true;
      };
      switch (cmd) {
        case "/thread": {
          // Threads root at a message — the reply target wins, else the
          // channel's latest. createThread posts the "started a thread"
          // notice itself.
          const rootId = replyTo()?.id ?? messages().at(-1)?.id;
          if (!rootId) {
            setSendError("Nothing to thread yet — send a message first");
            return;
          }
          setSending(true);
          setSendError(null);
          try {
            const { thread } = await api.createThread(
              rootId,
              arg || undefined,
            );
            props.onOpenThread?.({
              id: thread.id,
              title: thread.title,
              reply_count: thread.reply_count,
            });
            clearDraft();
            setReplyTo(null);
          } catch (err) {
            setSendError(
              err instanceof Error ? err.message : "Could not create thread",
            );
          } finally {
            setSending(false);
            refocus();
          }
          return;
        }
        case "/threads":
          clearDraft();
          setThreadsOpen(true);
          return;
        case "/channel": {
          if (!arg && needArg("/channel <name>")) return;
          setSending(true);
          setSendError(null);
          try {
            const res = await api.createChannel(props.projectId, arg);
            clearDraft();
            navigate(`/app/p/${props.projectId}/c/${res.channel.id}`);
          } catch (err) {
            setSendError(
              err instanceof Error ? err.message : "Could not create channel",
            );
          } finally {
            setSending(false);
          }
          return;
        }
        case "/reviews":
        case "/review":
          clearDraft();
          navigate(`/app/p/${props.projectId}?view=reviews`);
          return;
        case "/issues":
          clearDraft();
          navigate(`/app/p/${props.projectId}?view=issues`);
          return;
        case "/pulls":
          clearDraft();
          navigate(`/app/p/${props.projectId}?view=pulls`);
          return;
        case "/allpulls":
          clearDraft();
          navigate("/app/pulls");
          return;
        case "/commits":
          clearDraft();
          navigate(`/app/p/${props.projectId}?view=commits`);
          return;
        case "/ideas":
          clearDraft();
          navigate(`/app/ideas?project=${props.projectId}`);
          return;
        case "/overview":
          clearDraft();
          navigate("/app/overview");
          return;
        case "/clear":
        case "/new": {
          clearDraft();
          setConfirmClear(cmd === "/new");
          return;
        }
        case "/todo": {
          if (!arg && needArg("/todo <task>")) return;
          setSending(true);
          setSendError(null);
          try {
            await api.createTodo(props.projectId, arg);
            clearDraft();
          } catch (err) {
            setSendError(
              err instanceof Error ? err.message : "Could not add todo",
            );
          } finally {
            setSending(false);
            refocus();
          }
          return;
        }
        case "/issue": {
          if (!arg && needArg("/issue <title>")) return;
          setSending(true);
          setSendError(null);
          try {
            const issue = await api.createIssue(props.projectId, {
              title: arg,
              status: "backlog",
              priority: "none",
            });
            // Silent provenance line — links the issue without pinging.
            await api.postMessage(
              props.conversationId,
              `created issue [${issue.key} — ${issue.title}](/app/p/${props.projectId}/i/${issue.id})`,
              undefined,
              undefined,
              undefined,
              true,
            );
            clearDraft();
          } catch (err) {
            setSendError(
              err instanceof Error ? err.message : "Could not create issue",
            );
          } finally {
            setSending(false);
            refocus();
          }
          return;
        }
        case "/silent": {
          if (!arg && needArg("/silent <message>")) return;
          await postBody(arg, true);
          return;
        }
        case "/me": {
          if (!arg && needArg("/me <action>")) return;
          await postBody(`_${arg}_`, false);
          return;
        }
        case "/tag": {
          const t = normalizeTag(arg);
          if (!t) {
            needArg("/tag <slug>");
            return;
          }
          toggleDraftTag(t);
          clearDraft();
          refocus();
          return;
        }
        case "/inbox":
          clearDraft();
          navigate("/app/inbox");
          return;
        case "/board":
          clearDraft();
          navigate(`/app/p/${props.projectId}/board`);
          return;
        case "/settings":
          clearDraft();
          navigate("/app/settings");
          return;
        case "/projects":
          clearDraft();
          navigate("/app");
          return;
      }
    }
    await postBody(body, false);
  }

  // Scheduled sends carry body + optional reply only — attachments and tags
  // stay out of the parked payload, so the affordance hides for those.
  const canSchedule = () =>
    draft().trim().length > 0 && pending().length === 0 && !sending();

  async function doSchedule(sendAt: Date) {
    setSchedOpen(false);
    setSendError(null);
    try {
      await api.createScheduledMessage(
        props.conversationId,
        draft(),
        sendAt.toISOString(),
        replyTo()?.id,
      );
      setDraft("");
      setReplyTo(null);
      if (inputEl) {
        inputEl.style.height = "auto";
      }
    } catch (err) {
      setSendError(
        err instanceof Error ? err.message : "Could not schedule message",
      );
    } finally {
      refocus();
    }
  }

  async function postBody(body: string, silent: boolean) {
    const ids = readyIds();
    setSendError(null);
    setSending(true);
    // Idempotency key: generated per send before the request exists, so an
    // outbox replay carries the same key and the server dedupes instead of
    // double-posting a send that already landed before the drop.
    const clientMsgId = crypto.randomUUID();
    try {
      const message = await api.postMessage(
        props.conversationId,
        body,
        ids,
        replyTo()?.id,
        draftTags(),
        silent,
        clientMsgId,
      );
      // The SSE message.created frame can land before this POST resolves;
      // skip the local append when it already arrived.
      if (!tagFilter() || (message.tags ?? []).includes(tagFilter())) {
        setMessages((cur) =>
          cur.some((x) => x.id === message.id) ? cur : [...cur, message],
        );
      }
      // Own sends always land at the bottom — even when the reader was
      // scrolled up composing. Without this the new message posts but stays
      // out of view, which reads as "send did nothing".
      stickToBottom = true;
      setNewBelow(0);
      requestAnimationFrame(snapToBottom);
      setDraft("");
      setDraftTags([]);
      setReplyTo(null);
      // Drop the attachments that were sent; failed uploads stay listed.
      const sentIds = new Set(ids);
      const keep: PendingAttachment[] = [];
      for (const p of pending()) {
        if (p.attachmentId !== undefined && sentIds.has(p.attachmentId)) {
          if (p.previewUrl) {
            URL.revokeObjectURL(p.previewUrl);
          }
        } else {
          keep.push(p);
        }
      }
      setPending(keep);
      if (inputEl) {
        inputEl.style.height = "auto";
      }
      markLatestRead();
    } catch (err) {
      if (isQueuedError(err)) {
        // Never left the device — the outbox replays it on reconnect. Clear
        // the composer exactly like a sent message so it isn't sent twice;
        // it lands in the list via SSE/refetch after replay.
        setDraft("");
        setDraftTags([]);
        setReplyTo(null);
        const sentIds = new Set(ids);
        setPending((cur) =>
          cur.filter(
            (p) => p.attachmentId === undefined || !sentIds.has(p.attachmentId),
          ),
        );
      } else {
        setSendError(
          err instanceof Error ? err.message : "Could not send message",
        );
      }
    } finally {
      setSending(false);
      refocus();
    }
  }

  async function doClear() {
    await api.clearConversation(props.conversationId);
    setMessages([]);
    setHasMore(false);
    setReplyTo(null);
    void refetchPins();
    void refreshUnread();
  }

  function startReply(m: Message) {
    setReplyTo(m);
    inputEl?.focus();
  }

  // Ask agent: reply to the message with the agent's mention already in the
  // draft — the mention refs machinery delivers it to the agent.
  function askAgent(m: Message, agent: Mentionables["agents"][number]) {
    startReply(m);
    if (inputEl) {
      insertAtCursor(inputEl, `@agent:${agent.slug} `);
      inputEl.focus();
    }
  }

  return (
    <div class="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <Show when={newBelow() > 0}>
        <button
          type="button"
          class="absolute bottom-24 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-accent px-3 py-1.5 text-[12px] font-semibold text-white shadow-lg transition-transform hover:scale-[1.03]"
          onClick={() => {
            stickToBottom = true;
            setNewBelow(0);
            scrollEl?.scrollTo({ top: scrollEl.scrollHeight });
          }}
        >
          <span class="rounded-full bg-white/25 px-1.5 font-mono text-[10.5px]">
            {newBelow()}
          </span>
          New messages ↓
        </button>
      </Show>
      {/* Pinned header sits outside the scroll container — it must stay
          visible no matter how far down the user has scrolled. */}
      <div class="border-b border-border/60 px-4 py-1.5">
          <div class="flex items-center gap-4">
            <button
              type="button"
              onClick={() => setPinsOpen((v) => !v)}
              aria-label="Show pinned messages"
              class={`flex items-center gap-2 text-[12px] transition-colors hover:text-fg ${
                (pins()?.length ?? 0) > 0 ? "text-muted" : "text-faint"
              }`}
            >
              <PinIcon class="h-3.5 w-3.5" />
              <span class="font-medium">
                {(pins()?.length ?? 0) > 0 ? `${pins()!.length} pinned` : "Pinned"}
              </span>
            </button>
            <Show when={!pinsOpen() && pins()?.[0]}>
              {/* The newest pin is always visible — the toggle hides the list,
                  not the fact that something important is pinned. */}
              {(pin) => (
                <button
                  type="button"
                  onClick={() => void jumpTo(pin().id)}
                  class="flex min-w-0 items-baseline gap-1.5 text-[12px] transition-colors hover:text-fg"
                  title="Jump to latest pinned message"
                >
                  <span
                    class="shrink-0 font-medium"
                    style={{ color: authorColor(pin().author.name) }}
                  >
                    {pin().author.name}
                  </span>
                  <span class="truncate text-muted">
                    {messagePreview(pin().body).slice(0, 80) || "(attachment)"}
                  </span>
                </button>
              )}
            </Show>
            <Show when={props.onOpenThread}>
              <button
                type="button"
                onClick={() => setThreadsOpen(true)}
                class="flex items-center gap-2 text-[12px] text-muted transition-colors hover:text-fg"
              >
                <ThreadIcon class="h-3.5 w-3.5" />
                <span class="font-medium">Threads</span>
              </button>
            </Show>
          </div>
          <Show when={pinsOpen()}>
            <Show
              when={(pins()?.length ?? 0) > 0}
              fallback={
                <p class="mt-1 pb-1 text-[12px] text-faint">
                  No pinned messages — hover a message and pin it.
                </p>
              }
            >
              <div class="mt-1 flex max-h-56 flex-col gap-0.5 overflow-y-auto pb-1">
                <Show when={pins()!.length > 3}>
                  <input
                    type="text"
                    value={pinFilter()}
                    onInput={(e) => setPinFilter(e.currentTarget.value)}
                    placeholder="Filter pinned messages"
                    class="mb-1 h-7 w-full rounded-md border border-border bg-surface px-2 text-[12px] text-fg placeholder:text-faint focus:border-accent focus:outline-none"
                  />
                </Show>
                <For each={filteredPins()}>
                  {(p) => (
                    <div class="group/pin flex items-center gap-2 rounded-md px-2 py-1 text-[12.5px] hover:bg-hover">
                      <button
                        type="button"
                        onClick={() => void jumpTo(p.id)}
                        class="flex min-w-0 flex-1 items-baseline gap-2 text-left"
                      >
                        <span
                          class="shrink-0 font-semibold"
                          style={{ color: authorColor(p.author.name) }}
                        >
                          {p.author.name}
                        </span>
                        <span class="truncate text-muted">
                          {messagePreview(p.body).slice(0, 80) || "(attachment)"}
                        </span>
                      </button>
                      <Tip text="Unpin" hint="Remove this message from pinned">
                        <button
                          type="button"
                          aria-label="Unpin message"
                          onClick={() =>
                            void api
                              .pinMessage(p.id, false)
                              .then(() => refetchPins())
                          }
                          class="hidden shrink-0 rounded p-0.5 text-muted hover:text-fg group-hover/pin:block"
                        >
                          <XIcon class="h-3 w-3" />
                        </button>
                      </Tip>
                    </div>
                  )}
                </For>
                <Show when={filteredPins().length === 0}>
                  <p class="px-2 py-1 text-[12px] text-faint">
                    No pinned messages match "{pinFilter()}"
                  </p>
                </Show>
              </div>
            </Show>
          </Show>
      </div>
      <div
        ref={(el) => {
          scrollEl = el;
        }}
        onScroll={() => {
          if (!scrollEl) return;
          const gap =
            scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
          const wentUp = scrollEl.scrollTop < lastScrollTop;
          lastScrollTop = scrollEl.scrollTop;
          if (snapping) {
            // A programmatic snap is still landing — its intermediate events
            // carry a big gap that must not unpin the reader.
            if (gap > 1) return;
            snapping = false;
          }
          // Only an upward move unpins; downward clamps, layout shifts, and
          // resizes leave the pin alone.
          if (wentUp) stickToBottom = false;
          if (gap < 60) {
            stickToBottom = true;
            setNewBelow(0);
          }
          // Infinite history: an upward scroll near the top pulls the previous
          // page. `loadingMore` dedupes bursts; the anchor restore inside
          // loadEarlier shifts scrollTop downward, so our own correction can't
          // re-trigger this branch.
          if (wentUp && scrollEl.scrollTop < 320) {
            void loadEarlier();
          }
        }}
        class="chat-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden"
      >
        <Show when={tagFilter() || seenTags().length > 0}>
          <div class="flex flex-wrap items-center gap-1.5 px-1 pb-1 pt-1">
            <TagIcon class="h-3.5 w-3.5 text-faint" />
            <For each={seenTags()}>
              {(t) => (
                <button
                  type="button"
                  onClick={() =>
                    setTagFilter((cur) => (cur === t ? "" : t))
                  }
                  class={`rounded-full border px-2 py-0.5 font-mono text-[10.5px] lowercase transition-colors ${
                    tagFilter() === t
                      ? "border-accent bg-accent-soft text-accent-ink"
                      : "border-border text-muted hover:bg-hover hover:text-fg"
                  }`}
                >
                  {t}
                </button>
              )}
            </For>
            <Show when={tagFilter()}>
              <button
                type="button"
                onClick={() => setTagFilter("")}
                class="text-[11px] text-muted underline-offset-2 hover:text-fg hover:underline"
              >
                Clear filter
              </button>
            </Show>
          </div>
        </Show>
        <Show when={loadingMore()}>
          <div class="flex justify-center py-2" aria-live="polite">
            <Spinner class="h-4 w-4" />
          </div>
        </Show>
        <Show when={hasMore() && !loadingMore()}>
          <div class="flex justify-center py-2">
            <button
              type="button"
              onClick={() => void loadEarlier()}
              class="rounded-md px-2.5 py-1 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              Load earlier
            </button>
          </div>
        </Show>

        <Show when={firstPage.state === "pending"}>
          <div class="flex justify-center py-8">
            <Spinner />
          </div>
        </Show>
        <Show when={firstPage.state === "errored"}>
          <p class="py-8 text-center text-[13px] text-muted">
            Could not load messages
          </p>
        </Show>

        <div ref={(el) => ro.observe(el)} class="flex flex-col px-1 py-2">
          <For
            each={messages()}
            fallback={
              <Show when={firstPage.state === "ready"}>
                <p class="py-8 text-center text-[13px] text-muted">
                  No messages yet
                </p>
              </Show>
            }
          >
            {(m, i) => {
              // Group under the same avatar when the author repeats within
              // 5 minutes on the same day; insert a day separator otherwise.
              const prev = () => (i() > 0 ? messages()[i() - 1] : undefined);
              const grouped = () => {
                const p = prev();
                if (!p) return false;
                const a = new Date(p.created_at).getTime();
                const b = new Date(m.created_at).getTime();
                return (
                  p.author.id === m.author.id &&
                  p.author.kind === m.author.kind &&
                  !m.parent && // replies always break the group - strip needs the header slot
                  b - a < 5 * 60 * 1000 &&
                  dayLabel(p.created_at) === dayLabel(m.created_at)
                );
              };
              const newDay = () => {
                const p = prev();
                return !p || dayLabel(p.created_at) !== dayLabel(m.created_at);
              };
              return (
                <>
                  <Show when={newDay()}>
                    <div class="mx-3 my-3 flex items-center gap-3">
                      <span class="h-px flex-1 bg-border" />
                      <span class="text-[11px] font-semibold tracking-wide text-muted">
                        {dayLabel(m.created_at)}
                      </span>
                      <span class="h-px flex-1 bg-border" />
                    </div>
                  </Show>
                  <Show when={unreadBoundary() === m.id}>
                    <div
                      id="unread-divider"
                      class="mx-3 mb-1 mt-3 flex items-center gap-3"
                    >
                      <span class="h-px flex-1 bg-accent/60" />
                      <span class="text-[10.5px] font-semibold uppercase tracking-wider text-accent">
                        New
                      </span>
                      <span class="h-px flex-1 bg-accent/60" />
                    </div>
                  </Show>
                  <MessageRow
                    projectId={props.projectId}
                    message={m}
                    grouped={grouped()}
                    meId={session.user()?.id}
                    highlighted={highlightId() === m.id}
                    onReply={startReply}
                    onChanged={replaceMessage}
                    onDeleted={removeMessage}
                    onJumpTo={jumpTo}
                    onOpenThread={props.onOpenThread}
                    onOpenThreads={() => setThreadsOpen(true)}
                    onTagClick={(t) => setTagFilter(t)}
                    agents={mentionables()?.agents ?? []}
                    onAskAgent={askAgent}
                  />
                </>
              );
            }}
          </For>
          <For each={queuedMessages(props.conversationId)}>
            {(q) => (
              <QueuedRow
                q={q}
                meName={session.user()?.name ?? "You"}
                meAvatar={session.user()?.avatar_url ?? null}
                projectId={props.projectId}
              />
            )}
          </For>
        </div>
      </div>

      <div
        class="relative shrink-0 px-3 pb-4 pt-1 [padding-bottom:max(1rem,env(safe-area-inset-bottom))] sm:px-4"
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => {
          if (
            !(e.relatedTarget instanceof Node) ||
            !e.currentTarget.contains(e.relatedTarget)
          ) {
            setDragging(false);
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          addFiles(Array.from(e.dataTransfer?.files ?? []));
        }}
      >
        <FormError message={sendError()} />
        <Show when={mention() && mentionCandidates().length > 0}>
          <div
            role="listbox"
            aria-label="Mention suggestions"
            class="absolute bottom-full left-3 right-3 z-20 mb-1 max-h-64 overflow-y-auto rounded-lg border border-border bg-surface shadow-lg sm:left-4 sm:right-4"
          >
            <For each={mentionCandidates()}>
              {(item, i) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={i() === mentionIdx()}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickMention(item);
                  }}
                  class={`flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[12.5px] transition-colors ${
                    i() === mentionIdx()
                      ? "bg-hover text-fg"
                      : "text-muted"
                  }`}
                >
                  <span class="w-4 shrink-0 text-center text-[11px] text-faint">
                    {item.icon === "user"
                      ? "@"
                      : item.icon === "agent"
                        ? "◆"
                        : item.icon === "pr"
                          ? "⑃"
                          : item.icon === "issue"
                            ? "#"
                            : item.icon === "cmd"
                              ? "/"
                              : "◻"}
                  </span>
                  <span class="truncate font-medium">{item.label}</span>
                  <Show when={item.sub}>
                    <span class="truncate text-[11px] text-faint">
                      {item.sub}
                    </span>
                  </Show>
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show when={typingLabel()}>
          <p class="px-3 pb-1 text-[11.5px] italic text-muted">
            {typingLabel()}
          </p>
        </Show>
        <div
          class={`rounded-2xl border bg-surface transition-colors ${
            dragging()
              ? "border-accent ring-1 ring-accent/40"
              : "border-border focus-within:border-accent/50"
          }`}
        >
          <Show when={replyTo()}>
            {(target) => (
              <div class="mx-2 mt-2 flex items-center gap-2 rounded-lg bg-surface-2 px-3 py-1.5 text-[12.5px]">
                <ReplyIcon class="h-3.5 w-3.5 shrink-0 text-faint" />
                <span class="text-muted">Replying to</span>
                <span
                  class="font-semibold"
                  style={{ color: authorColor(target().author.name) }}
                >
                  {target().author.name}
                </span>
                <span
                  class="min-w-0 flex-1 truncate text-muted/80"
                  innerHTML={renderMarkdown(
                    messagePreview(target().body).slice(0, 120) ||
                      "(attachment)",
                    props.projectId,
                  )}
                />
                <button
                  type="button"
                  onClick={() => setReplyTo(null)}
                  aria-label="Cancel reply"
                  class="shrink-0 rounded p-0.5 text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  <XIcon class="h-3 w-3" />
                </button>
              </div>
            )}
          </Show>
          <Show when={pending().length > 0}>
            <ul class="flex flex-wrap gap-2 px-2.5 pt-2.5">
              <For each={pending()}>
                {(p) => (
                  <PendingChip
                    item={p}
                    onRemove={() => removePending(p.localId)}
                    onPreview={() =>
                      p.previewUrl &&
                      setPendingPreview({
                        url: p.previewUrl,
                        name: p.file.name,
                      })
                    }
                  />
                )}
              </For>
            </ul>
          </Show>
          <Show when={draftTags().length > 0 || tagPickerOpen()}>
            <div class="flex flex-wrap items-center gap-1.5 px-2.5 pt-2">
              <For each={draftTags()}>
                {(t) => (
                  <button
                    type="button"
                    onClick={() => toggleDraftTag(t)}
                    title="Remove tag"
                    class="flex items-center gap-1 rounded-full border border-accent/40 bg-accent-soft px-2 py-0.5 font-mono text-[10.5px] lowercase text-accent-ink hover:bg-accent-soft/60"
                  >
                    {t}
                    <XIcon class="h-2.5 w-2.5" />
                  </button>
                )}
              </For>
              <Show when={tagPickerOpen()}>
                <For each={PRESET_TAGS.filter((t) => !draftTags().includes(t))}>
                  {(t) => (
                    <button
                      type="button"
                      onClick={() => toggleDraftTag(t)}
                      class="rounded-full border border-border px-2 py-0.5 font-mono text-[10.5px] lowercase text-muted transition-colors hover:bg-hover hover:text-fg"
                    >
                      {t}
                    </button>
                  )}
                </For>
                <input
                  value={customTag()}
                  onInput={(e) => setCustomTag(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addCustomTag();
                    }
                    if (e.key === "Escape") setTagPickerOpen(false);
                  }}
                  placeholder="custom tag"
                  aria-label="Custom tag"
                  class="w-24 rounded-full border border-border bg-transparent px-2 py-0.5 font-mono text-[10.5px] lowercase outline-none placeholder:text-faint focus:border-accent/50"
                />
              </Show>
            </div>
          </Show>
          <div class="flex items-center gap-1 p-1.5">
            <div
              class="relative shrink-0"
              ref={(el) => (attachWrapEl = el)}
            >
              <button
                type="button"
                onClick={() => setAttachOpen((v) => !v)}
                aria-label="Attach"
                title="Attach files or a folder"
                aria-expanded={attachOpen()}
                class="flex h-10 w-10 items-center justify-center rounded-xl text-muted transition-colors hover:bg-hover hover:text-fg"
              >
                <Show
                  when={hasUploading()}
                  fallback={<PaperclipIcon class="h-4.5 w-4.5" />}
                >
                  <Spinner class="h-4 w-4 text-accent-ink" />
                </Show>
              </button>
              <Show when={attachOpen()}>
                <div class="absolute bottom-full left-0 z-40 mb-1.5 w-44 overflow-hidden rounded-xl border border-border bg-surface p-1 shadow-xl">
                  <button
                    type="button"
                    onClick={() => {
                      setAttachOpen(false);
                      fileEl?.click();
                    }}
                    class="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] text-fg transition-colors hover:bg-hover"
                  >
                    <PaperclipIcon class="h-4 w-4 text-faint" />
                    Files
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAttachOpen(false);
                      dirEl?.click();
                    }}
                    class="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] text-fg transition-colors hover:bg-hover"
                  >
                    <FolderIcon class="h-4 w-4 text-faint" />
                    Folder
                  </button>
                </div>
              </Show>
            </div>
            <button
              type="button"
              onClick={() => setTagPickerOpen((o) => !o)}
              aria-label="Tag message"
              title="Tag this message (frontend, backend, visual, mcp, …)"
              class={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-colors hover:bg-hover ${
                draftTags().length > 0 || tagPickerOpen()
                  ? "text-accent-ink"
                  : "text-muted hover:text-fg"
              }`}
            >
              <TagIcon class="h-4.5 w-4.5" />
            </button>
            <textarea
              ref={(el) => {
                inputEl = el;
              }}
              rows={1}
              value={draft()}
              placeholder="Message"
              aria-label="Message"
              disabled={sending()}
              onInput={(e) => {
                setDraft(e.currentTarget.value);
                autogrow();
                maybeTyping();
                detectMention(
                  e.currentTarget.value,
                  e.currentTarget.selectionStart,
                );
              }}
              onKeyDown={(e) => {
                const m = mention();
                if (m && mentionCandidates().length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setMentionIdx((i) =>
                      Math.min(i + 1, mentionCandidates().length - 1),
                    );
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setMentionIdx((i) => Math.max(i - 1, 0));
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    pickMention(mentionCandidates()[mentionIdx()]!);
                    return;
                  }
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
                if (e.key === "Escape") {
                  if (mention()) {
                    setMention(null);
                  } else if (replyTo()) {
                    setReplyTo(null);
                  }
                }
              }}
              onPaste={(e) => {
                const files = Array.from(e.clipboardData?.files ?? []);
                if (files.length === 0) return;
                e.preventDefault();
                addFiles(files);
              }}
              class="max-h-40 flex-1 resize-none bg-transparent px-1.5 py-2.5 text-[14.5px] leading-6 outline-none placeholder:text-faint disabled:opacity-50"
            />
            <div class="relative">
              <button
                type="button"
                title="Schedule send"
                aria-label="Schedule send"
                onClick={() => setSchedOpen((v) => !v)}
                class="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-surface text-faint transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
              >
                <ClockIcon class="h-4 w-4" />
              </button>
              <Show when={schedOpen()}>
                <ScheduleSendMenu
                  conversationId={props.conversationId}
                  canSchedule={canSchedule()}
                  onSchedule={(d) => void doSchedule(d)}
                  onClose={() => setSchedOpen(false)}
                />
              </Show>
            </div>
            <button
              type="button"
              onClick={() => void send()}
              disabled={!canSend()}
              class={`${primaryButtonClass} !h-10 rounded-xl`}
            >
              Send
            </button>
          </div>
        </div>
        <p class="mt-1.5 px-1 text-[11px] text-faint sm:hidden">
          Hold a message for actions · swipe right to reply · swipe left for the thread
        </p>
        <input
          ref={(el) => {
            fileEl = el;
          }}
          type="file"
          multiple
          class="hidden"
          onChange={(e) => {
            const files = Array.from(e.currentTarget.files ?? []);
            e.currentTarget.value = "";
            addFiles(files);
          }}
        />
        <input
          ref={(el) => {
            dirEl = el;
            // webkitdirectory has no DOM property — setAttribute is the
            // reliable way to turn this into a directory picker.
            el.setAttribute("webkitdirectory", "");
          }}
          type="file"
          multiple
          class="hidden"
          onChange={(e) => {
            const files = Array.from(e.currentTarget.files ?? []);
            e.currentTarget.value = "";
            addFiles(files);
          }}
        />
      </div>
      <Show when={pendingPreview()} keyed>
        {(pp) => (
          <div
            class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6"
            onClick={(e) => {
              if (e.target === e.currentTarget) setPendingPreview(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") setPendingPreview(null);
            }}
          >
            <div class="flex max-h-full max-w-4xl flex-col gap-2">
              <div class="flex items-center justify-between gap-3">
                <span class="min-w-0 truncate text-[13px] text-white/90">
                  {pp.name}
                </span>
                <button
                  type="button"
                  onClick={() => setPendingPreview(null)}
                  aria-label="Close preview"
                  class="rounded-md p-1.5 text-white/80 transition-colors hover:bg-white/10 hover:text-white"
                >
                  <XIcon class="h-5 w-5" />
                </button>
              </div>
              <img
                src={pp.url}
                alt={pp.name}
                class="max-h-[80vh] max-w-full rounded-lg object-contain"
              />
            </div>
          </div>
        )}
      </Show>
      <Show when={preview()} keyed>
        {(pv) => (
          <FilePreview
            projectId={props.projectId}
            src={pv.src}
            repo={pv.repo}
            path={pv.path}
            onClose={() => setPreview(null)}
          />
        )}
      </Show>
      <ClearChatDialog
        open={confirmClear() !== null}
        fresh={confirmClear() === true}
        onOpenChange={(open) => {
          if (!open) setConfirmClear(null);
        }}
        onConfirm={doClear}
      />
      <Show when={threadsOpen()}>
        <ThreadsModal
          projectId={props.projectId}
          onPick={(t) => {
            setThreadsOpen(false);
            props.onOpenThread?.(t);
          }}
          onClose={() => setThreadsOpen(false)}
        />
      </Show>
    </div>
  );
}

// FilePreview: read a mentioned local/GitHub file into a modal. Content is
// text-only, capped at 256KB server-side.
function FilePreview(props: {
  projectId: string;
  src: string;
  repo?: string;
  path: string;
  onClose: () => void;
}) {
  const [file] = createResource(
    () => [props.src, props.repo, props.path] as const,
    ([src, repo, path]) =>
      src === "github" && repo
        ? api.repoFileRead(props.projectId, repo, path)
        : api.readProjectFile(props.projectId, path),
  );
  return (
    <div
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") props.onClose();
      }}
    >
      <div class="flex max-h-[80vh] w-full max-w-3xl flex-col rounded-xl border border-border bg-surface shadow-xl">
        <div class="flex items-center gap-2 border-b border-border px-4 py-2.5">
          <FileIcon class="h-4 w-4 shrink-0 text-faint" />
          <span class="min-w-0 flex-1 truncate font-mono text-[12px] text-muted">
            <Show when={props.src === "github"}>
              <span class="text-accent-ink">{props.repo}</span>
              <span>:</span>
            </Show>
            {props.path}
          </span>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="Close preview"
            class="rounded p-1 text-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <XIcon class="h-4 w-4" />
          </button>
        </div>
        <div class="min-h-0 flex-1 overflow-auto">
          <Show
            when={file.state === "ready"}
            fallback={
              <div class="flex justify-center py-10">
                <Show when={file.state === "errored"} fallback={<Spinner />}>
                  <p class="px-4 py-8 text-[13px] text-muted">
                    Could not read file
                  </p>
                </Show>
              </div>
            }
          >
            <pre class="px-4 py-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-all">
              {file()?.content}
            </pre>
          </Show>
        </div>
      </div>
    </div>
  );
}

// ThreadPanel: a message-rooted conversation in a side rail. On small
// screens it is a full overlay; on sm+ it sits beside the chat, resizable
// by dragging its left edge, with a fullscreen toggle. Width persists.
const THREAD_MIN_W = 260;
const THREAD_W_KEY = "relay.threadWidth";

function threadWidth(): number {
  const n = Number(localStorage.getItem(THREAD_W_KEY));
  return n > 0 ? n : 384;
}

function ThreadPanel(props: {
  projectId: string;
  thread: ThreadSummary;
  onClose: () => void;
}) {
  const narrow = useNarrow();
  const [width, setWidth] = createSignal(threadWidth());
  const [full, setFull] = createSignal(false);
  const [idCopied, setIdCopied] = createSignal(false);
  const [expiryOpen, setExpiryOpen] = createSignal(false);
  const [expiresAt, setExpiresAt] = createSignal<string | null | undefined>(
    undefined,
  );
  // reply_count arrives as a snapshot in ThreadSummary; the panel is open
  // while replies land, so it tracks thread.updated frames itself.
  const [replyCount, setReplyCount] = createSignal(props.thread.reply_count);
  let expiryWrapEl: HTMLDivElement | undefined;
  let dragging = false;

  onMount(() =>
    onCleanup(
      subscribe((e) => {
        if (e.type !== "thread.updated" && e.type !== "thread.created") return;
        const t = e.data?.thread as Thread | undefined;
        if (t?.id === props.thread.id) setReplyCount(t.reply_count);
      }),
    ),
  );

  createEffect(() => {
    if (!expiryOpen()) return;
    // read current expiry once per open — the index endpoint already lists it
    void api
      .listThreads(props.projectId)
      .then((r) =>
        setExpiresAt(
          r.threads.find((t) => t.id === props.thread.id)?.expires_at ?? null,
        ),
      )
      .catch(() => setExpiresAt(null));
    const onDown = (e: PointerEvent) => {
      if (expiryWrapEl && !expiryWrapEl.contains(e.target as Node)) {
        setExpiryOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpiryOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    onCleanup(() => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    });
  });

  async function setExpiry(hours: number | null) {
    setExpiryOpen(false);
    const at =
      hours === null
        ? null
        : new Date(Date.now() + hours * 3600_000).toISOString();
    const res = await api
      .setThreadExpiry(props.thread.id, at)
      .catch(() => undefined);
    if (res?.thread) setExpiresAt(res.thread.expires_at ?? null);
  }

  const clamp = (w: number) =>
    Math.min(
      Math.max(w, THREAD_MIN_W),
      Math.max(THREAD_MIN_W, Math.round(window.innerWidth * 0.9)),
    );

  const startDrag = (e: PointerEvent) => {
    if (full()) return;
    dragging = true;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    e.preventDefault();
  };
  const onDrag = (e: PointerEvent) => {
    if (!dragging) return;
    setWidth(clamp(window.innerWidth - e.clientX));
  };
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    localStorage.setItem(THREAD_W_KEY, String(width()));
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && full()) setFull(false);
  };
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));

  // Swipe right closes the thread. The gesture ignores fields so a
  // composer drag does not dismiss the panel.
  let swipeStart: { x: number; y: number } | null = null;
  const onSwipeStart = (e: TouchEvent) => {
    const t = e.touches[0];
    const el = e.target as HTMLElement | null;
    if (!t || el?.closest("textarea, input, button, a")) {
      swipeStart = null;
      return;
    }
    swipeStart = { x: t.clientX, y: t.clientY };
  };
  const onSwipeEnd = (e: TouchEvent) => {
    const start = swipeStart;
    swipeStart = null;
    const t = e.changedTouches[0];
    if (!start || !t) return;
    if (horizontalSwipe(t.clientX - start.x, t.clientY - start.y, 72) === "right") {
      props.onClose();
    }
  };

  // Cover the conversation column, never the app rail or the top bar.
  // Fullscreen and phones overlay the chat; sm+ sits beside it.
  const overlay = () => full() || narrow();

  return (
    <div
      class={
        overlay()
          ? "absolute inset-0 z-20 flex flex-col bg-surface"
          : "thread-rail relative z-auto shrink-0 border-l border-border bg-surface"
      }
      style={{ "--thread-w": `${width()}px` }}
      onTouchStart={onSwipeStart}
      onTouchEnd={onSwipeEnd}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize thread panel"
        class="absolute inset-y-0 -left-1.5 z-10 hidden w-3 cursor-col-resize touch-none sm:block"
        onPointerDown={startDrag}
        onPointerMove={onDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <div class="mx-auto h-full w-px bg-border transition-colors hover:bg-accent" />
      </div>
      <div class="flex items-center gap-2 border-b border-border px-3 py-2.5">
        <ThreadIcon class="h-4 w-4 shrink-0 text-faint" />
        <div class="min-w-0 flex-1">
          <p class="truncate text-[13px] font-semibold">
            {props.thread.title || "Thread"}
          </p>
          <p class="text-[10.5px] text-faint">
            {replyCount()} {replyCount() === 1 ? "reply" : "replies"}
          </p>
        </div>
        <div class="relative" ref={(el) => (expiryWrapEl = el)}>
          <button
            type="button"
            onClick={() => setExpiryOpen((v) => !v)}
            aria-label="Thread expiry"
            aria-expanded={expiryOpen()}
            title="Set when this thread expires"
            class="rounded p-1 text-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <ClockIcon class="h-4 w-4" />
          </button>
          <Show when={expiryOpen()}>
            <div class="absolute right-0 top-full z-50 mt-1 w-48 overflow-hidden rounded-xl border border-border bg-surface p-1 shadow-xl">
              <p class="px-2.5 pb-1 pt-1.5 text-[10.5px] uppercase tracking-wider text-faint">
                Expires
                {expiresAt() === undefined
                  ? ""
                  : expiresAt()
                    ? ` ${timeUntil(expiresAt()!)}`
                    : " — never"}
              </p>
              <For
                each={[
                  { label: "In 24 hours", hours: 24 },
                  { label: "In 5 days (default)", hours: 120 },
                  { label: "Never", hours: null },
                ]}
              >
                {(opt) => (
                  <button
                    type="button"
                    onClick={() => void setExpiry(opt.hours)}
                    class="flex w-full items-center rounded-lg px-2.5 py-2 text-[13px] text-fg transition-colors hover:bg-hover"
                  >
                    {opt.label}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
        <button
          type="button"
          onClick={async () => {
            if (await copyText(props.thread.id)) {
              setIdCopied(true);
              setTimeout(() => setIdCopied(false), 1500);
            }
          }}
          aria-label="Copy thread ID"
          title={idCopied() ? "Thread ID copied" : "Copy thread ID"}
          class="rounded p-1 text-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <Show when={idCopied()} fallback={<LinkIcon class="h-4 w-4" />}>
            <CheckIcon class="h-4 w-4" />
          </Show>
        </button>
        <button
          type="button"
          aria-label="Delete thread"
          title="Delete thread"
          onClick={async () => {
            if (await expireThreadNow(props.thread)) props.onClose();
          }}
          class="rounded p-1 text-muted transition-colors hover:bg-hover hover:text-red-500"
        >
          <TrashIcon class="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={() => setFull((v) => !v)}
          aria-label={full() ? "Restore thread panel" : "Enlarge thread"}
          title={full() ? "Restore" : "Enlarge to fullscreen"}
          class="hidden rounded p-1 text-muted transition-colors hover:bg-hover hover:text-fg sm:block"
        >
          <Show when={full()} fallback={<MaximizeIcon class="h-4 w-4" />}>
            <MinimizeIcon class="h-4 w-4" />
          </Show>
        </button>
        <button
          type="button"
          onClick={props.onClose}
          aria-label="Close thread"
          class="rounded p-1 text-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <XIcon class="h-4 w-4" />
        </button>
      </div>
      <div class="flex min-h-0 flex-1 flex-col">
        <ConversationThread
          conversationId={props.thread.id}
          projectId={props.projectId}
        />
      </div>
    </div>
  );
}

/**
 * Message list + composer for a conversation. Pass `conversation` when the
 * caller already resolved it (e.g. an issue thread); otherwise the project's
 * own conversation is fetched for `projectId`. Messages can spawn threads,
 * which open in a side panel.
 */
export function Conversation(props: {
  projectId: string;
  conversation?: ApiConversation;
}) {
  const [resolved] = createResource(
    () => props.conversation?.id ?? props.projectId,
    () =>
      props.conversation
        ? Promise.resolve(props.conversation)
        : api.projectConversation(props.projectId),
  );
  const [activeThread, setActiveThread] = createSignal<ThreadSummary | null>(
    null,
  );
  // ?thread=<id> deep links (left rail, inbox) open the side panel — resolve
  // the summary from the project's thread index once the conversation is up.
  const [searchParams] = useSearchParams();
  let threadLast: string | null = null;
  createEffect(() => {
    const raw = searchParams.thread;
    const id = (Array.isArray(raw) ? raw[0] : raw) ?? null;
    if (!id || !resolved() || activeThread()?.id === id || id === threadLast) {
      return;
    }
    threadLast = id;
    void api
      .listThreads(props.projectId)
      .then((r) => {
        const t = r.threads.find((x) => x.id === id);
        if (t) setActiveThread(t);
      })
      .catch(() => {});
  });
  return (
    <Show
      when={resolved()}
      keyed
      fallback={
        <div class="flex min-h-0 flex-1 items-center justify-center">
          <Show when={resolved.state === "errored"} fallback={<Spinner />}>
            <p class="text-[13px] text-muted">Could not load conversation</p>
          </Show>
        </div>
      }
    >
      {(c) => (
        <div class="relative flex min-h-0 min-w-0 flex-1">
          <ConversationThread
            conversationId={c.id}
            projectId={props.projectId}
            onOpenThread={setActiveThread}
          />
          <Show when={activeThread()} keyed>
            {(t) => (
              <ThreadPanel
                projectId={props.projectId}
                thread={t}
                onClose={() => setActiveThread(null)}
              />
            )}
          </Show>
        </div>
      )}
    </Show>
  );
}
