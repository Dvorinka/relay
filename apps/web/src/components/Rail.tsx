import type { Channel, Project, Thread } from "@relay/api-client";
import { A, useLocation, useNavigate, useParams } from "@solidjs/router";
import {
  createEffect,
  createResource,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  type ParentProps,
} from "solid-js";
import { api } from "../lib/api";
import { mediaURL, net } from "../lib/net";
import {
  checkForUpdates,
  loadServerVersion,
  parseTag,
  RELEASES_PAGE,
  setAutoUpdate,
  updateAvailable,
  useAutoUpdate,
  useUpdates,
  useVersion,
} from "../lib/updates";
import { subscribe } from "../lib/events";
import { deriveKey, messagePreview } from "../lib/text";
import { creatingProject, setCreatingProject, useNarrow, useNav } from "../stores/nav";
import {
  setProjectOrder,
  setProjectSort,
  useProjects,
} from "../stores/projects";
import { useSession } from "../stores/session";
import { activeWorkspace, setActiveWorkspace } from "../stores/workspace";
import {
  refreshUnread,
  useUnread,
  useUnreadConversations,
} from "../stores/unread";
import {
  activateConnection,
  connectionHue,
  foreignConnections,
  foreignProjects,
} from "../lib/connections";
import { serverState, watchServer } from "../lib/offline";
import {
  AgentIcon,
  BulbIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  CircleDotIcon,
  GitPullRequestIcon,
  GripIcon,
  BookmarkIcon,
  InboxIcon,
  ListIcon,
  LockIcon,
  MoonIcon,
  PlusIcon,
  ReplyIcon,
  SearchIcon,
  SettingsIcon,
  SunIcon,
  ThreadIcon,
  TrashIcon,
} from "./icons";
import { openPalette } from "./CommandPalette";
import { turnPhrase } from "./Frame";
import { Baton, Face, ProjectTile, RelayMark } from "./glyphs";
import { RepoPicker } from "./RepoPicker";
import { toggleTheme, useTheme } from "../stores/theme";
import { useTurn } from "../stores/turn";
import { confirmDestructive } from "./Confirm";
import { Modal } from "./Modal";
import { Field, FormError, inputClass, secondaryButtonClass, SubmitButton, Tip } from "./ui";

function NavItem(props: ParentProps<{ href: string; end?: boolean }>) {
  const { closeNav } = useNav();
  return (
    <A
      href={props.href}
      end={props.end}
      class="flex min-h-11 items-center gap-2.5 rounded-md px-2.5 text-md transition-colors hover:bg-hover md:min-h-9"
      activeClass="bg-surface font-semibold"
      onClick={closeNav}
    >
      {props.children}
    </A>
  );
}

/** Cyan: waiting on you. */
function TurnCount(props: { n: number; class?: string }) {
  return (
    <Show when={props.n > 0}>
      <span
        title={turnPhrase(props.n)}
        class={`min-w-5.5 shrink-0 rounded-full bg-turn px-1.5 text-center text-sm font-bold leading-5.5 tabular-nums text-turn-on ${props.class ?? ""}`}
      >
        {props.n > 99 ? "99+" : props.n}
      </span>
    </Show>
  );
}

/** Unread is only news, so it stays quiet: a number, no fill. */
function UnreadCount(props: { n: number }) {
  return (
    <Show when={props.n > 0}>
      <span class="shrink-0 px-1 text-sm font-semibold tabular-nums" title={`${props.n} unread`}>
        {props.n > 99 ? "99+" : props.n}
      </span>
    </Show>
  );
}

function ProjectRow(props: {
  project: Project;
  dragging: boolean;
  onGripDown: (e: PointerEvent) => void;
}) {
  const { unread } = useUnread();
  const { closeNav } = useNav();
  const { turn } = useTurn();
  const location = useLocation();
  const n = () => unread()[props.project.id] ?? 0;
  const waiting = () =>
    turn().filter((i) => i.projectId === props.project.id).length;
  // Channels nest under the project Discord-style. The viewed project
  // opens by default; others expand on demand so the rail stays quiet.
  const active = () =>
    location.pathname.startsWith(`/app/p/${props.project.id}`);
  // null = follow the route (the viewed project stays open); an explicit
  // toggle wins until the project is re-entered, so the arrow can actually
  // minimise the project you're looking at.
  const [manual, setManual] = createSignal<boolean | null>(null);
  const expanded = () => manual() ?? active();
  createEffect((was: boolean) => {
    const now = active();
    if (now && !was) setManual(null);
    return now;
  }, active());
  return (
    <div>
      <div
        data-rail-pid={props.project.id}
        class={`group relative flex items-center rounded-md transition-colors hover:bg-hover ${
          active() ? "bg-surface" : ""
        } ${props.dragging ? "opacity-50" : ""}`}
      >
        <A
          href={`/app/p/${props.project.id}`}
          onClick={closeNav}
          activeClass=""
          class={`flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-md pl-2.5 text-md md:min-h-9 ${
            active() || n() > 0 ? "font-semibold" : ""
          }`}
        >
          <ProjectTile project={props.project} />
          <span class="min-w-0 flex-1 truncate">{props.project.name}</span>
          <UnreadCount n={n()} />
          <TurnCount n={waiting()} />
        </A>
        <button
          type="button"
          aria-label={`${expanded() ? "Hide" : "Show"} channels in ${props.project.name}`}
          aria-expanded={expanded()}
          onClick={() => setManual(!expanded())}
          class="flex h-9 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:text-fg"
        >
          <ChevronDownIcon
            class={`h-3 w-3 transition-transform ${expanded() ? "" : "-rotate-90"}`}
          />
        </button>
        <button
          type="button"
          aria-label={`Reorder ${props.project.name}`}
          title="Drag to reorder"
          onPointerDown={(e) => props.onGripDown(e)}
          class="absolute -left-2 top-1/2 -translate-y-1/2 cursor-grab touch-none rounded p-0.5 text-muted opacity-0 transition-opacity hover:text-fg focus-visible:opacity-100 active:cursor-grabbing md:group-hover:opacity-100"
        >
          <GripIcon class="h-3 w-3" />
        </button>
      </div>
      <Show when={expanded()}>
        <ProjectChildren project={props.project} />
      </Show>
    </div>
  );
}

// ProjectChildren: a project's nested surfaces in the rail — persistent
// channels, expiring threads, and the Ideas board — with inline create and
// hover-to-delete actions. Refetches on channel.*/thread.* SSE frames.
function ProjectChildren(props: { project: Project }) {
  const { unreadConversations } = useUnreadConversations();
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams<{ channelId?: string }>();
  const [channels, { refetch: refetchChannels }] = createResource(
    () => props.project.id,
    (id) => api.listChannels(id).then((r) => r.channels),
  );
  const [threads, { refetch: refetchThreads }] = createResource(
    () => props.project.id,
    (id) => api.listThreads(id).then((r) => r.threads),
  );
  const [adding, setAdding] = createSignal<"channel" | "thread" | null>(null);
  const [name, setName] = createSignal("");
  const [error, setError] = createSignal("");
  const unsub = subscribe((e) => {
    if (e.type === "stream.resync") {
      refetchChannels();
      refetchThreads();
      return;
    }
    if (e.project_id !== props.project.id) return;
    if (e.type.startsWith("channel.")) refetchChannels();
    if (e.type.startsWith("thread.")) refetchThreads();
    if (e.type === "conversation.cleared") refetchChannels();
  });
  onCleanup(unsub);

  const unreadFor = (id: string) =>
    unreadConversations().find((c) => c.conversation_id === id)?.unread ?? 0;
  const viewingChannel = (id: string) => params.channelId === id;
  const viewingThread = (id: string) => location.query.thread === id;

  async function add(e: SubmitEvent) {
    e.preventDefault();
    const n = name().trim();
    if (!n) return;
    try {
      if (adding() === "channel") {
        const res = await api.createChannel(props.project.id, n);
        setName("");
        setAdding(null);
        setError("");
        refetchChannels();
        navigate(`/app/p/${props.project.id}/c/${res.channel.id}`);
      } else {
        // Threads root at a message — the channel's latest is the anchor.
        const conv = await api.projectConversation(props.project.id);
        const latest = (
          await api.listMessages(conv.id, { limit: 1 })
        ).messages[0];
        if (!latest) {
          setError("Post a message in the chat first. A thread starts from one.");
          return;
        }
        const res = await api.createThread(latest.id, n);
        setName("");
        setAdding(null);
        setError("");
        refetchThreads();
        navigate(`/app/p/${props.project.id}?thread=${res.thread.id}`);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : `Could not create ${adding() ?? "item"}`,
      );
    }
  }

  async function removeChannel(ch: Channel) {
    const ok = await confirmDestructive({
      title: `Delete #${ch.name ?? "channel"}`,
      body: "All messages in this channel are deleted permanently.",
      confirmLabel: "Delete channel",
    });
    if (!ok) return;
    await api.deleteChannel(ch.id).catch(() => {});
    if (viewingChannel(ch.id)) navigate(`/app/p/${props.project.id}`);
    refetchChannels();
  }

  async function removeThread(t: Thread) {
    const ok = await confirmDestructive({
      title: `Delete thread "${t.title || "Thread"}"`,
      body: "The thread and its replies are removed permanently.",
      confirmLabel: "Delete thread",
    });
    if (!ok) return;
    // Expire-now — the next listThreads call sweeps the row server-side.
    await api
      .setThreadExpiry(t.id, new Date(Date.now() - 1000).toISOString())
      .catch(() => {});
    if (viewingThread(t.id)) navigate(`/app/p/${props.project.id}`);
    refetchThreads();
  }

  const rowClass = (on: boolean) =>
    `group flex min-h-10 items-center gap-1.5 rounded px-2.5 text-base transition-colors hover:bg-hover md:min-h-7.5 ${
      on ? "font-semibold text-fg" : "text-muted hover:text-fg"
    }`;
  const delBtn =
    "shrink-0 rounded p-0.5 text-faint opacity-0 transition-opacity hover:text-bad focus-visible:opacity-100 group-hover:opacity-100";

  const channelIDs = () => new Set((channels.latest ?? []).map((ch) => ch.id));
  // Threads rooted inside a channel are its sub-chats (support tickets);
  // threads rooted at the main conversation stay in the flat list.
  const channelThreads = (id: string) =>
    (threads.latest ?? []).filter((t) => t.parent_conversation === id);
  const rootThreads = () =>
    (threads.latest ?? []).filter(
      (t) => !channelIDs().has(t.parent_conversation),
    );

  const threadRow = (t: Thread, nested = false) => (
    <div class={rowClass(viewingThread(t.id)) + (nested ? " ml-3" : "")}>
      <A
        href={`/app/p/${props.project.id}?thread=${t.id}`}
        class="flex min-w-0 flex-1 items-center gap-1.5"
      >
        <ThreadIcon class="h-3 w-3 shrink-0 text-faint" />
        <span class="min-w-0 flex-1 truncate">{messagePreview(t.title ?? "") || "Thread"}</span>
        <UnreadCount n={unreadFor(t.id)} />
        <Show when={t.reply_count > 0 && unreadFor(t.id) === 0}>
          <span class="shrink-0 text-xs text-faint">{t.reply_count}</span>
        </Show>
      </A>
      <button
        type="button"
        aria-label={`Delete thread ${t.title ?? ""}`}
        title="Delete thread"
        onClick={() => void removeThread(t)}
        class={delBtn}
      >
        <TrashIcon class="h-3 w-3" />
      </button>
    </div>
  );

  return (
    <div class="mb-1.5 ml-5 mt-0.5 flex flex-col border-l-2 border-border pl-2">
      <For each={channels.latest}>
        {(ch: Channel) => (
          <>
            <div class={rowClass(viewingChannel(ch.id))}>
              <A
                href={`/app/p/${props.project.id}/c/${ch.id}`}
                class="flex min-w-0 flex-1 items-center gap-1.5"
              >
                                <span class="min-w-0 flex-1 truncate">{ch.name}</span>
                <Show when={ch.intake_mode}>
                  <Tip
                    text={
                      ch.intake_mode === "chat"
                        ? "Live chat with your product"
                        : ch.intake_mode === "ops"
                          ? "Service status"
                          : "Reports from your product"
                    }
                    hint={
                      ch.intake_mode === "chat"
                        ? "It posts here, and your replies go back to it"
                        : ch.intake_mode === "ops"
                          ? "Uptime checks, errors and deploys land here"
                          : "They land here. Replies stay in Relay"
                    }
                    class="shrink-0"
                  >
                    <Show
                      when={ch.intake_mode === "chat"}
                      fallback={
                        <InboxIcon class="h-3 w-3 shrink-0 text-faint" />
                      }
                    >
                      <ReplyIcon class="h-3 w-3 shrink-0 text-faint" />
                    </Show>
                  </Tip>
                </Show>
                <Show when={ch.agents_blocked}>
                  <Tip
                    text="Agents blocked"
                    hint="Agents can't see or post in this channel"
                    class="shrink-0"
                  >
                    <LockIcon class="h-3 w-3 shrink-0 text-faint" />
                  </Tip>
                </Show>
                <UnreadCount n={unreadFor(ch.id)} />
              </A>
              <button
                type="button"
                aria-label={`Delete channel ${ch.name ?? ""}`}
                title="Delete channel"
                onClick={() => void removeChannel(ch)}
                class={delBtn}
              >
                <TrashIcon class="h-3 w-3" />
              </button>
            </div>
            <For each={channelThreads(ch.id)}>
              {(t: Thread) => threadRow(t, true)}
            </For>
          </>
        )}
      </For>
      <For each={rootThreads()}>{(t: Thread) => threadRow(t)}</For>
      <Show
        when={adding()}
        fallback={
          <>
            <button
              type="button"
              onClick={() => setAdding("channel")}
              class="flex min-h-10 items-center gap-1.5 rounded px-2.5 text-base text-faint transition-colors hover:bg-hover hover:text-fg md:min-h-7.5"
            >
              <PlusIcon class="h-3 w-3" />
              New channel
            </button>
            <button
              type="button"
              onClick={() => setAdding("thread")}
              class="flex min-h-10 items-center gap-1.5 rounded px-2.5 text-base text-faint transition-colors hover:bg-hover hover:text-fg md:min-h-7.5"
            >
              <PlusIcon class="h-3 w-3" />
              New thread
            </button>
          </>
        }
      >
        <form onSubmit={add} class="px-2 py-1">
          <input
            ref={(el) => queueMicrotask(() => el.focus())}
            value={name()}
            onInput={(e) => setName(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setAdding(null);
                setName("");
              }
            }}
            placeholder={
              adding() === "channel" ? "Channel name" : "What the thread is about"
            }
            maxLength={60}
            class={inputClass + " h-6 px-1.5 text-sm"}
          />
          <FormError message={error()} />
        </form>
      </Show>
    </div>
  );
}

function NewProjectForm(props: { onDone: () => void }) {
  const session = useSession();
  const projects = useProjects();
  const navigate = useNavigate();
  const [name, setName] = createSignal("");
  const [key, setKey] = createSignal("");
  const [keyEdited, setKeyEdited] = createSignal(false);
  const [nameEdited, setNameEdited] = createSignal(false);
  const [desc, setDesc] = createSignal("");
  const [descEdited, setDescEdited] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);
  const [repo, setRepo] = createSignal("");
  // null = GitHub not connected (API 400s); resolved list = app installed
  const active = activeWorkspace(session.workspaces);
  const [repos] = createResource(
    () => active()?.id,
    (ws) => api.listAvailableRepos(ws).catch(() => null),
  );
  const repoList = () => repos()?.repos ?? [];

  async function onSubmit(e: SubmitEvent) {
    e.preventDefault();
    const workspace = active();
    if (!workspace) {
      setError("No workspace available");
      return;
    }
    setError(null);
    setPending(true);
    try {
      const project = await projects.create({
        workspace_id: workspace.id,
        name: name().trim(),
        key: key().trim(),
        ...(desc().trim() ? { description: desc().trim() } : {}),
      });
      const selected = repoList().find((r) => r.full_name === repo());
      if (selected) {
        // best effort — the link can always be redone from the project's
        // Development tab; don't lose the created project over it
        await api
          .linkRepo(project.id, {
            installation_id: selected.installation_id,
            provider: selected.provider,
            owner: selected.owner,
            name: selected.name,
            default_branch: selected.default_branch,
          })
          .then(() => api.adoptGithubIcon(project.id).catch(() => {}))
          .catch(() => {});
      }
      props.onDone();
      navigate(`/app/p/${project.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create project");
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} class="mt-4 flex flex-col gap-4">
      <Show when={repoList().length > 0}>
        <div>
          <p class="mb-1.5 text-base font-medium">GitHub repository</p>
          <RepoPicker
            repos={repoList()}
            value={repo()}
            placeholder="None, or pick one to link"
            onPick={(r) => {
              setRepo(r?.full_name ?? "");
              if (r) {
                // Prefill from GitHub metadata - only while the user hasn't
                // typed their own, so a re-pick still updates the fields.
                if (!nameEdited()) {
                  setName(r.name);
                  if (!keyEdited()) setKey(deriveKey(r.name));
                }
                if (!descEdited() && r.description) setDesc(r.description);
              }
            }}
          />
        </div>
      </Show>
      <div class="grid gap-4 sm:grid-cols-[minmax(0,1fr)_7rem]">
        <Field label="Name">
          <input
            ref={(el) => requestAnimationFrame(() => el.focus())}
            type="text"
            required
            value={name()}
            onInput={(e) => {
              setName(e.currentTarget.value);
              setNameEdited(true);
              if (!keyEdited()) {
                setKey(deriveKey(e.currentTarget.value));
              }
            }}
            class={inputClass}
          />
        </Field>
        <Field label="Short code">
          <input
            type="text"
            required
            pattern="[A-Z0-9]{2,6}"
            maxlength={6}
            title="2 to 6 letters or digits"
            value={key()}
            onInput={(e) => {
              setKeyEdited(true);
              setKey(e.currentTarget.value.toUpperCase());
            }}
            class={inputClass}
          />
        </Field>
      </div>
      <p class="-mt-2 text-base text-muted">
        Issues are numbered with the code, like {key() || "ABC"}-12.
      </p>
      <Field label="What it is about">
        <input
          type="text"
          placeholder="Optional"
          value={desc()}
          onInput={(e) => {
            setDesc(e.currentTarget.value);
            setDescEdited(true);
          }}
          class={inputClass}
        />
      </Field>
      <Show when={repos.state === "ready" && repoList().length === 0}>
        <p class="text-base text-muted">
          Want its GitHub issues and pull requests here too?{" "}
          <A href="/app/settings" class="link" onClick={props.onDone}>
            {repos() === null ? "Connect GitHub in Settings" : "Give Relay access to a repository"}
          </A>{" "}
          first, or do it later.
        </p>
      </Show>
      <FormError message={error()} />
      <div class="flex justify-end gap-2">
        <button type="button" onClick={props.onDone} class={secondaryButtonClass}>
          Cancel
        </button>
        <SubmitButton pending={pending()}>{pending() ? "Creating" : "Create project"}</SubmitButton>
      </div>
    </form>
  );
}

/** Mounted once in the frame, so every "New project" button can open it. */
export function NewProjectDialog() {
  const { closeNav } = useNav();
  const done = () => {
    setCreatingProject(false);
    closeNav();
  };
  return (
    <Modal open={creatingProject()} onClose={done} title="New project" note="One place for its chat, issues, code and agents.">
      <NewProjectForm onDone={done} />
    </Modal>
  );
}

const stripLink =
  "relative flex h-10 w-10 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg";

// Collapsed icon strip (desktop only): the same places, icons and counts.
function CollapsedRail(props: { onExpand: () => void }) {
  const projects = useProjects();
  const session = useSession();
  const { unread } = useUnread();
  const { turn } = useTurn();
  const active = activeWorkspace(session.workspaces);
  const list = () =>
    projects
      .sorted()
      .filter((p) => !active() || p.workspace_id === active()!.id);
  const totalUnread = () =>
    Object.values(unread()).reduce((s, n) => s + n, 0);
  const dot = "absolute h-2.5 w-2.5 rounded-full ring-2 ring-frame";
  return (
    <nav aria-label="Main" class="flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto pb-3 pt-4">
      <Tip text="Expand sidebar">
        <button
          type="button"
          onClick={props.onExpand}
          aria-label="Expand sidebar"
          class="mb-2 flex h-10 w-10 items-center justify-center rounded-md transition-colors hover:bg-hover"
        >
          <RelayMark class="h-7 w-7" closed={turn().length === 0} />
        </button>
      </Tip>
      <Tip text="Your turn">
        <A href="/app" end aria-label={turnPhrase(turn().length)} class={stripLink} activeClass="!bg-surface !text-fg">
          <Baton state={turn().length ? "yours" : "open"} decorative class="h-5 w-5" />
        </A>
      </Tip>
      <Tip text="Inbox">
        <A href="/app/inbox" aria-label={`Inbox, ${totalUnread()} unread`} class={stripLink} activeClass="!bg-surface !text-fg">
          <InboxIcon class="h-4.5 w-4.5" />
          <Show when={totalUnread() > 0}>
            <span class={`${dot} right-1.5 top-1.5 bg-fg`} />
          </Show>
        </A>
      </Tip>
      <Tip text="Work">
        <A href="/app/overview" aria-label="Work" class={stripLink} activeClass="!bg-surface !text-fg">
          <ListIcon class="h-4.5 w-4.5" />
        </A>
      </Tip>
      <Tip text="Agents">
        <A href="/app/agents" aria-label="Agents" class={stripLink} activeClass="!bg-surface !text-fg">
          <AgentIcon class="h-4.5 w-4.5" />
        </A>
      </Tip>
      <Tip text="Ideas">
        <A href="/app/ideas" aria-label="Ideas" class={stripLink} activeClass="!bg-surface !text-fg">
          <BulbIcon class="h-4.5 w-4.5" />
        </A>
      </Tip>
      <Tip text="Saved">
        <A href="/app/saved" aria-label="Saved" class={stripLink} activeClass="!bg-surface !text-fg">
          <BookmarkIcon class="h-4.5 w-4.5" />
        </A>
      </Tip>
      <span class="my-2 h-0.5 w-6 shrink-0 rounded-full bg-border" />
      <For each={list()}>
        {(p) => {
          const n = () => unread()[p.id] ?? 0;
          const waiting = () => turn().filter((i) => i.projectId === p.id).length;
          return (
            <Tip
              text={p.name}
              hint={waiting() ? turnPhrase(waiting()) : n() ? `${n()} unread` : undefined}
            >
              <A href={`/app/p/${p.id}`} aria-label={p.name} class={stripLink} activeClass="!bg-surface">
                <ProjectTile project={p} size={26} />
                <Show when={waiting() > 0 || n() > 0}>
                  <span class={`${dot} right-1 top-1 ${waiting() > 0 ? "bg-turn" : "bg-fg"}`} />
                </Show>
              </A>
            </Tip>
          );
        }}
      </For>
      <div class="mt-auto pt-3">
        <AccountMenu compact />
      </div>
    </nav>
  );
}

export function Rail() {
  const session = useSession();
  const projects = useProjects();
  const { navOpen, closeNav } = useNav();
  const narrow = useNarrow();
  // On a phone the rail is a drawer opened from the dock; desktop keeps the
  // resizable column. The drawer sits above thread panels.
  const drawer = () => narrow() && navOpen();
  const { turn } = useTurn();
  onMount(refreshUnread);
  const unsub = subscribe((e) => {
    if (
      e.type === "message.created" ||
      e.type === "conversation.cleared" ||
      e.type === "stream.resync"
    ) {
      void refreshUnread();
    }
    if (e.type === "review.created" || e.type === "review.responded") {
      void refreshUnread();
    }
    if (e.type.startsWith("issue.")) refetchGh();
  });
  onCleanup(unsub);
  createEffect(() => {
    if (!navOpen()) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeNav();
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });
  const active = activeWorkspace(session.workspaces);
  // Open-issue/PR counts for the nav badges. Both endpoints cache 60s
  // server-side; a missing GitHub app yields null and the badges hide.
  const [ghCounts, { refetch: refetchGh }] = createResource(
    () => active()?.id,
    async (ws) => {
      const [pulls, issues] = await Promise.all([
        api.workspacePulls(ws).catch(() => null),
        api.workspaceIssues(ws).catch(() => null),
      ]);
      return {
        pulls: pulls?.groups.reduce((n, g) => n + g.pulls.length, 0) ?? null,
        issues:
          issues?.groups.reduce((n, g) => n + g.issues.length, 0) ?? null,
      };
    },
  );
  // The rail shows one workspace at a time — workspaces are separate
  // namespaces, so switching swaps the whole project list.
  const list = () =>
    projects
      .sorted()
      .filter((p) => !active() || p.workspace_id === active()!.id);
  // Manual ordering by grip-drag, same scheme as the Home cards: pointermove
  // rewrites the stored order live so the rows reshuffle mid-drag. The
  // baseline is the full sorted list, not the workspace-filtered view —
  // hidden projects keep their slots. First move flips the sort to manual,
  // otherwise the new order would be invisible under activity/name sorts.
  const [dragId, setDragId] = createSignal<string | null>(null);
  function startProjectDrag(e: PointerEvent, id: string) {
    e.preventDefault();
    setDragId(id);
    let order = projects.sorted().map((p) => p.id);
    const move = (ev: PointerEvent) => {
      const over = document
        .elementFromPoint(ev.clientX, ev.clientY)
        ?.closest("[data-rail-pid]")
        ?.getAttribute("data-rail-pid");
      if (!over || over === id) return;
      const from = order.indexOf(id);
      const to = order.indexOf(over);
      if (from < 0 || to < 0) return;
      order = [...order];
      order.splice(to, 0, order.splice(from, 1)[0]!);
      setProjectOrder(order);
      setProjectSort("manual");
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
  }
  const { unread } = useUnread();
  const totalUnread = () =>
    Object.values(unread()).reduce((s, n) => s + n, 0);

  // Width + collapse persist; dragging the right edge resizes (left rail, so
  // dragging right grows it). The mobile drawer ignores both and stays w-64.
  const [railW, setRailW] = createSignal(
    Math.min(400, Math.max(208, Number(localStorage.getItem("relay.leftrail.w")) || 256)),
  );
  const [collapsed, setCollapsed] = createSignal(
    localStorage.getItem("relay.leftrail.collapsed") === "1",
  );
  function startDrag(e: PointerEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = railW();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      setRailW(Math.min(400, Math.max(208, startW + (ev.clientX - startX))));
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      localStorage.setItem("relay.leftrail.w", String(railW()));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  }
  function toggleCollapsed() {
    setCollapsed((v) => {
      localStorage.setItem("relay.leftrail.collapsed", v ? "0" : "1");
      return !v;
    });
  }

  return (
    <Show when={!narrow() || drawer()}>
      <Show when={drawer()}>
        <button
          type="button"
          aria-label="Close navigation"
          onClick={closeNav}
          class="fixed inset-0 z-[65] bg-black/50"
        />
      </Show>
      <aside
        class={`on-frame flex shrink-0 flex-col ${
          drawer()
            ? "rail-drawer fixed inset-y-0 left-0 z-[70] w-[min(304px,86vw)] rounded-r-3xl bg-frame pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)]"
            : "relative"
        }`}
        style={
          drawer() ? undefined : { width: collapsed() ? "4rem" : `${railW()}px` }
        }
      >
        <Show when={!drawer() && !collapsed()}>
          <div
            class="absolute inset-y-6 right-0 z-10 w-1.5 cursor-col-resize rounded-full transition-colors hover:bg-border-hi"
            onPointerDown={startDrag}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
          />
        </Show>
        <Show
          when={drawer() || !collapsed()}
          fallback={<CollapsedRail onExpand={toggleCollapsed} />}
        >
          <div class="flex items-center gap-1 px-3 pb-3 pt-4">
            <A
              href="/app"
              onClick={closeNav}
              aria-label="Relay, go to Your turn"
              class="ml-1.5 mr-1 rounded-sm"
            >
              <RelayMark class="h-7.5 w-7.5" closed={turn().length === 0} />
            </A>
            <WorkspaceSwitcher />
            <Show when={!drawer()}>
              <Tip text="Collapse sidebar" side="bottom">
                <button
                  type="button"
                  onClick={toggleCollapsed}
                  aria-label="Collapse sidebar"
                  class="flex h-8 w-8 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  <ChevronLeftIcon class="h-3.5 w-3.5" />
                </button>
              </Tip>
            </Show>
          </div>

          <div class="px-3">
            <button
              type="button"
              onClick={() => {
                closeNav();
                openPalette();
              }}
              class="flex h-10 w-full items-center gap-2.5 rounded-md bg-surface px-2.5 text-base text-muted transition-colors hover:text-fg"
            >
              <SearchIcon class="h-4 w-4" />
              Find anything
              <kbd class="ml-auto hidden font-sans text-xs md:inline">{MOD} K</kbd>
            </button>
          </div>

          <div class="min-h-0 flex-1 overflow-y-auto px-3 pb-3 pt-3">
            <nav aria-label="Main" class="flex flex-col gap-0.5">
              <NavItem href="/app" end>
                <Baton state={turn().length ? "yours" : "open"} decorative />
                Your turn
                <TurnCount n={turn().length} class="ml-auto" />
              </NavItem>
              <NavItem href="/app/inbox">
                <InboxIcon class="h-4.5 w-4.5" />
                Inbox
                <span class="ml-auto">
                  <UnreadCount n={totalUnread()} />
                </span>
              </NavItem>
              <NavItem href="/app/overview">
                <ListIcon class="h-4.5 w-4.5" />
                Work
              </NavItem>
              <NavItem href="/app/pulls">
                <GitPullRequestIcon class="h-4.5 w-4.5" />
                Pull requests
                <Show when={(ghCounts()?.pulls ?? 0) > 0}>
                  <span class="ml-auto px-1 text-sm tabular-nums text-muted">
                    {ghCounts()?.pulls}
                  </span>
                </Show>
              </NavItem>
              <NavItem href="/app/issues">
                <CircleDotIcon class="h-4.5 w-4.5" />
                GitHub issues
                <Show when={(ghCounts()?.issues ?? 0) > 0}>
                  <span class="ml-auto px-1 text-sm tabular-nums text-muted">
                    {ghCounts()?.issues}
                  </span>
                </Show>
              </NavItem>
              <NavItem href="/app/agents">
                <AgentIcon class="h-4.5 w-4.5" />
                Agents
              </NavItem>
              <NavItem href="/app/ideas">
                <BulbIcon class="h-4.5 w-4.5" />
                Ideas
              </NavItem>
              <NavItem href="/app/saved">
                <BookmarkIcon class="h-4.5 w-4.5" />
                Saved
              </NavItem>
            </nav>

            <div class="mb-1 mt-5 flex items-center justify-between pl-2.5">
              <A
                href="/app/projects"
                onClick={closeNav}
                class="rounded-sm text-sm font-medium text-muted transition-colors hover:text-fg"
                activeClass="!text-fg"
              >
                Projects
              </A>
              <button
                type="button"
                aria-label="New project"
                title="New project"
                onClick={() => setCreatingProject(true)}
                class="flex h-8 w-8 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
              >
                <PlusIcon class="h-4 w-4" />
              </button>
            </div>

            <div class="flex flex-col gap-0.5">
              <For each={list()}>
                {(p) => (
                  <ProjectRow
                    project={p}
                    dragging={dragId() === p.id}
                    onGripDown={(e) => startProjectDrag(e, p.id)}
                  />
                )}
              </For>
            </div>

            <Show when={list().length === 0 && !projects.loading() }>
              <button
                type="button"
                onClick={() => setCreatingProject(true)}
                class="w-full rounded-md border border-dashed border-border-hi px-3 py-3 text-left text-base text-muted transition-colors hover:text-fg"
              >
                Create your first project
              </button>
            </Show>

            <ForeignProjects />
          </div>

          <div class="px-3 pb-3 pt-1">
            <AccountMenu />
          </div>
        </Show>
      </aside>
    </Show>
  );
}

const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? "\u2318" : "Ctrl";

// The foot of the rail: who you are, the theme switch, and a panel with
// settings, version and sign out.
function AccountMenu(props: { compact?: boolean }) {
  const session = useSession();
  const navigate = useNavigate();
  const { closeNav } = useNav();
  const { theme } = useTheme();
  const [open, setOpen] = createSignal(false);
  let root: HTMLDivElement | undefined;
  createEffect(() => {
    if (!open()) return;
    const down = (e: PointerEvent) => {
      if (!root?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", down);
    window.addEventListener("keydown", key);
    onCleanup(() => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("keydown", key);
    });
  });
  const go = (href: string) => {
    setOpen(false);
    closeNav();
    navigate(href);
  };
  const item =
    "flex min-h-10 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-base transition-colors hover:bg-hover";
  const me = () => session.user();
  return (
    <div class="relative flex items-center gap-1" ref={(node) => (root = node)}>
      <button
        type="button"
        aria-label="Account menu"
        aria-expanded={open()}
        onClick={() => setOpen((v) => !v)}
        class={`flex items-center gap-2.5 rounded-md transition-colors hover:bg-hover ${
          props.compact ? "p-1" : "h-11 min-w-0 flex-1 px-2 text-left"
        }`}
      >
        <span class="relative">
          <Face name={me()?.name ?? "?"} avatar={me()?.avatar_url} size={30} class="block" />
          <Show when={updateAvailable()}>
            <span class="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-fg ring-2 ring-frame" />
          </Show>
        </span>
        <Show when={!props.compact}>
          <span class="min-w-0">
            <span class="block truncate text-base font-medium leading-tight">{me()?.name}</span>
            <Show when={updateAvailable()}>
              <span class="block text-xs leading-tight text-muted">Update ready</span>
            </Show>
          </span>
        </Show>
      </button>
      <Show when={!props.compact}>
        <button
          type="button"
          onClick={toggleTheme}
          title={theme() === "dark" ? "Use light theme" : "Use dark theme"}
          aria-label={theme() === "dark" ? "Use light theme" : "Use dark theme"}
          class="flex h-10 w-10 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <Show when={theme() === "dark"} fallback={<MoonIcon class="h-4 w-4" />}>
            <SunIcon class="h-4 w-4" />
          </Show>
        </button>
        <A
          href="/app/settings"
          onClick={closeNav}
          title="Settings"
          aria-label="Settings"
          class="flex h-10 w-10 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
          activeClass="!bg-surface !text-fg"
        >
          <SettingsIcon class="h-4 w-4" />
        </A>
      </Show>
      <Show when={open()}>
        <div class="absolute bottom-full left-0 z-50 mb-2 w-64 rounded-xl border border-border-hi bg-frame p-1.5 shadow-xl">
          <div class="px-2.5 pb-2 pt-1.5">
            <p class="truncate text-base font-semibold">{me()?.name}</p>
            <p class="truncate text-sm text-muted">{me()?.email}</p>
          </div>
          <Show when={me()?.id}>
            {(id) => (
              <button type="button" class={item} onClick={() => go(`/app/u/${id()}`)}>
                Profile
              </button>
            )}
          </Show>
          <button type="button" class={item} onClick={() => go("/app/settings")}>
            Settings
          </button>
          <Show when={props.compact}>
            <button type="button" class={item} onClick={toggleTheme}>
              {theme() === "dark" ? "Use light theme" : "Use dark theme"}
            </button>
          </Show>
          <button
            type="button"
            class={item}
            onClick={() => void session.logout().then(() => navigate("/login"))}
          >
            Sign out
          </button>
          <div class="mt-1 border-t border-border pt-1">
            <VersionFooter />
          </div>
        </div>
      </Show>
    </div>
  );
}

// Workspace switcher: the rail header shows the active workspace and opens
// a dropdown with every workspace plus an inline "new workspace" form.
// Switching is client-side only — the project list filters to the pick.
function WorkspaceSwitcher() {
  const session = useSession();
  const active = activeWorkspace(session.workspaces);
  const [open, setOpen] = createSignal(false);
  const [creatingWs, setCreatingWs] = createSignal(false);
  const [wsName, setWsName] = createSignal("");
  const [pending, setPending] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);
  let rootEl: HTMLDivElement | undefined;

  createEffect(() => {
    if (!open()) return;
    const onDown = (e: PointerEvent) => {
      if (rootEl && !rootEl.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    onCleanup(() => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    });
  });

  async function createWs(e: SubmitEvent) {
    e.preventDefault();
    const name = wsName().trim();
    if (!name) return;
    setErr(null);
    setPending(true);
    try {
      const ws = await api.createWorkspace({ name });
      await session.refresh();
      setActiveWorkspace(ws.id);
      setWsName("");
      setCreatingWs(false);
      setOpen(false);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Could not create workspace");
    } finally {
      setPending(false);
    }
  }

  return (
    <Show when={active()}>
      {(ws) => (
        <div class="relative min-w-0 flex-1" ref={(el) => (rootEl = el)}>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open()}
            aria-label="Switch workspace"
            class="flex h-10 w-full items-center gap-2 rounded-md px-2 text-left transition-colors hover:bg-hover"
          >
            <Show when={ws().avatar_url}>
              {(url) => (
                <img
                  src={mediaURL(url())}
                  alt=""
                  class="h-4.5 w-4.5 shrink-0 rounded-md object-cover"
                />
              )}
            </Show>
            <span class="min-w-0 truncate font-display text-[17px] font-semibold tracking-[-0.01em]">
              {ws().name}
            </span>
            <Show when={net.isLocal()}>
              <span class="shrink-0 text-sm text-muted">On this device</span>
            </Show>
            <ChevronDownIcon class="h-3 w-3 shrink-0 text-faint" />
          </button>
          <Show when={open()}>
            <div class="absolute left-0 top-full z-40 mt-1 w-60 overflow-hidden rounded-xl border border-border-hi bg-frame p-1.5 shadow-xl">
              <For each={session.workspaces()}>
                {(w) => (
                  <button
                    type="button"
                    onClick={() => {
                      setActiveWorkspace(w.id);
                      setOpen(false);
                    }}
                    class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-base transition-colors hover:bg-hover"
                  >
                    <Show when={w.avatar_url}>
                      {(url) => (
                        <img
                          src={mediaURL(url())}
                          alt=""
                          class="h-4 w-4 shrink-0 rounded object-cover"
                        />
                      )}
                    </Show>
                    <span
                      class={`min-w-0 flex-1 truncate ${w.id === ws().id ? "font-medium text-fg" : "text-muted"}`}
                    >
                      {w.name}
                    </span>
                    <Show when={w.id === ws().id}>
                      <CheckIcon class="h-3.5 w-3.5 shrink-0 text-fg" />
                    </Show>
                  </button>
                )}
              </For>
              <div class="mt-1 border-t border-border pt-1">
                <Show
                  when={creatingWs()}
                  fallback={
                    <button
                      type="button"
                      onClick={() => setCreatingWs(true)}
                      class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-base text-muted transition-colors hover:bg-hover hover:text-fg"
                    >
                      <PlusIcon class="h-3.5 w-3.5" />
                      New workspace
                    </button>
                  }
                >
                  <form onSubmit={createWs} class="flex flex-col gap-1.5 p-1.5">
                    <input
                      ref={(el) => el.focus()}
                      type="text"
                      required
                      value={wsName()}
                      onInput={(e) => setWsName(e.currentTarget.value)}
                      placeholder="Workspace name"
                      aria-label="Workspace name"
                      class={inputClass}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setCreatingWs(false);
                      }}
                    />
                    <FormError message={err()} />
                    <div class="flex gap-1.5">
                      <SubmitButton pending={pending()} class="h-7 px-2.5">
                        {pending() ? "Creating..." : "Create"}
                      </SubmitButton>
                      <button
                        type="button"
                        onClick={() => setCreatingWs(false)}
                        class="inline-flex h-7 items-center justify-center rounded-md px-2.5 text-base text-muted transition-colors hover:bg-hover hover:text-fg"
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                </Show>
              </div>
            </div>
          </Show>
        </div>
      )}
    </Show>
  );
}

// Other signed-in servers contribute their project lists under a labeled
// group; a click swaps the session onto that server (connections.ts). A
// server that stops answering keeps its label with an "offline" chip
// instead of vanishing silently (watchServer keeps the state live).
function ForeignProjects() {
  const conns = foreignConnections;
  return (
    <For each={conns()}>
      {(c) => {
        const [remote] = createResource(() => c.id, () => foreignProjects(c));
        const hue = connectionHue(c.url);
        onMount(() => watchServer(c.url));
        const down = () => serverState(c.url) === "down";
        return (
          <Show when={down() || (remote() ?? []).length > 0}>
            <div class="flex items-center gap-1.5 px-2 pb-1 pt-3">
              <span
                class="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{
                  "background-color": down()
                    ? "var(--faint, #9c9fa7)"
                    : `hsl(${hue} 65% 55%)`,
                }}
              />
              <span class="truncate text-xs font-medium text-muted">
                {c.label}
              </span>
              <Show when={down()}>
                <span class="ml-auto shrink-0 rounded border border-warn/40 px-1 py-px text-xs text-warn">
                  offline
                </span>
              </Show>
            </div>
            <div class="flex flex-col gap-0.5">
              <For each={remote() ?? []}>
                {(p) => (
                  <button
                    type="button"
                    title={`${p.name}, on ${c.label}`}
                    onClick={() =>
                      activateConnection(c, `/app/p/${p.id}`)
                    }
                    class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-base text-muted transition-colors hover:bg-hover hover:text-fg"
                  >
                    <span
                      class="h-2 w-2 shrink-0 rounded-full"
                      style={{
                        "background-color": p.color ?? `hsl(${hue} 65% 55%)`,
                      }}
                    />
                    <span class="truncate">{p.name}</span>
                    <span
                      class="ml-auto shrink-0 rounded border px-1 py-px tabular-nums text-xs"
                      style={{
                        color: `hsl(${hue} 65% 55%)`,
                        "border-color": `hsl(${hue} 65% 55% / 0.4)`,
                      }}
                    >
                      {c.label}
                    </span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        );
      }}
    </For>
  );
}

// VersionFooter: build + server versions and a manual update check, sitting
// above Settings at the bottom of the rail.
function VersionFooter() {
  const { appVersion, serverVersion, clientVersion } = useVersion();
  const {
    latest,
    checking,
    checked,
    checkError,
    canSelfUpdate,
    installing,
    installError,
    installUpdate,
  } = useUpdates();
  const autoUpdate = useAutoUpdate();
  onMount(() => {
    void loadServerVersion();
  });

  const versionLabel = () =>
    clientVersion().startsWith("v") ? clientVersion() : `v${clientVersion()}`;

  // Secondary line when a component carries a different *stamped* version —
  // "dev" means unstamped and conveys nothing, so it's filtered out.
  const versionMismatch = (): string | null => {
    if (appVersion !== "dev" && clientVersion() !== appVersion) {
      return `app ${appVersion}`;
    }
    const sv = serverVersion();
    if (sv && sv !== "dev" && sv !== clientVersion()) return `server ${sv}`;
    return null;
  };

  return (
    <div class="flex flex-col gap-2 px-2.5 py-2 text-sm leading-5 text-muted">
      <div class="flex flex-wrap items-center gap-x-1.5">
        <span>Relay {versionLabel()}</span>
        <Show when={versionMismatch()}>
          {(m) => <span class="truncate text-muted">{m()}</span>}
        </Show>
      </div>
      <Show when={checked()}>
        <Show
          when={!checkError()}
          fallback={<span class="text-muted">Update check failed</span>}
        >
            <Show
              when={updateAvailable()}
              fallback={
                // dev builds can't be compared — still offer the releases page
                // so downloads are reachable; release builds show "Up to date".
                <Show
                  when={parseTag(clientVersion()) === null}
                  fallback={
                    <span class="inline-flex items-center gap-1 text-muted">
                      <span class="h-1.5 w-1.5 rounded-full bg-good" />
                      Up to date
                    </span>
                  }
                >
                  <a
                    href={RELEASES_PAGE}
                    class="link"
                    target="_blank"
                    rel="noopener"
                  >
                    Download {latest()}
                  </a>
                </Show>
              }
            >
              <Show
                when={canSelfUpdate()}
                fallback={
                  <a
                    href={RELEASES_PAGE}
                    class="link"
                    target="_blank"
                    rel="noopener"
                  >
                    Download {latest()}
                  </a>
                }
              >
                <button
                  type="button"
                  class="inline-flex items-center gap-1 rounded bg-surface-2 px-1.5 py-px font-medium text-fg transition-colors hover:bg-border-hi disabled:opacity-60"
                  disabled={installing()}
                  onClick={() => void installUpdate()}
                >
                  {installing()
                    ? `Installing ${latest()}…`
                    : `Install ${latest()}`}
                </button>
              </Show>
              <Show when={installError()}>
                {(msg) => <span class="block text-bad">{msg()}</span>}
              </Show>
            </Show>
          </Show>
      </Show>
      <button
        type="button"
        onClick={() => void checkForUpdates(true)}
        disabled={checking()}
        class="self-start text-faint transition-colors hover:text-fg disabled:opacity-60"
      >
        {checking() ? "Checking…" : "Check for updates"}
      </button>
      <Show when={canSelfUpdate()}>
        <label class="flex cursor-pointer items-center gap-1.5 self-start text-faint transition-colors hover:text-fg">
          <input
            type="checkbox"
            checked={autoUpdate()}
            onChange={(e) => setAutoUpdate(e.currentTarget.checked)}
            class="h-3 w-3 accent-fg"
          />
          Install updates on launch
        </label>
      </Show>
    </div>
  );
}
