import { A } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  onCleanup,
  Show,
} from "solid-js";
import type { UnreadConversation } from "@relay/api-client";
import { Face, ProjectTile } from "../components/glyphs";
import {
  Empty,
  listClass,
  PageHead,
  pageClass,
  SearchField,
  secondaryButtonClass,
  Segmented,
  Spinner,
} from "../components/ui";
import { Select } from "../components/Select";
import { CheckIcon } from "../components/icons";
import { api } from "../lib/api";
import { subscribe } from "../lib/events";
import { messagePreview } from "../lib/text";
import { timeAgo } from "../lib/time";
import { useProjects } from "../stores/projects";
import { messageHref } from "../stores/turn";
import {
  markAllRead,
  markConversationRead,
  refreshUnread,
  useUnread,
  useUnreadConversations,
} from "../stores/unread";

// Filter kinds unify the three sections: "unread" means any unread row or
// unread mention; thread/issue/channel match both unread rows and mentions
// living inside those surfaces.
type Kind =
  | "all"
  | "unread"
  | "mention"
  | "review"
  | "thread"
  | "issue"
  | "channel";

const KIND_CHIPS: { value: Kind; label: string }[] = [
  { value: "all", label: "All" },
  { value: "unread", label: "Unread" },
  { value: "mention", label: "Mentions" },
  { value: "review", label: "Reviews" },
  { value: "thread", label: "Threads" },
  { value: "issue", label: "Issues" },
  { value: "channel", label: "Channels" },
];

type Filters = {
  q: () => string;
  kind: () => Kind;
  project: () => string;
};

function PendingReviews(props: {
  f: Filters;
  onCount: (n: number) => void;
}) {
  const [reviews, { refetch }] = createResource(() =>
    api.myReviews().then((r) => r.reviews),
  );
  const unsub = subscribe((e) => {
    if (
      e.type === "review.created" ||
      e.type === "review.responded" ||
      e.type === "stream.resync"
    ) {
      void refetch();
    }
  });
  onCleanup(unsub);

  const shown = createMemo(() => {
    const q = props.f.q().toLowerCase();
    const k = props.f.kind();
    const pid = props.f.project();
    return (reviews() ?? []).filter((r) => {
      if (k !== "all" && k !== "review") return false;
      if (pid !== "all" && r.project_id !== pid) return false;
      if (
        q &&
        !`${r.title} ${r.agent.name} ${r.project_name} ${r.project_key}`
          .toLowerCase()
          .includes(q)
      )
        return false;
      return true;
    });
  });
  createEffect(() => props.onCount(shown().length));

  return (
    <Show when={shown().length > 0}>
      <section class="mb-9">
        <h2 class="mb-2 text-lg font-semibold">Waiting for your verdict</h2>
        <ul class={listClass}>
          <For each={shown()}>
            {(r) => (
              <li>
                <A
                  href={`/app/p/${r.project_id}?view=reviews&review=${r.id}`}
                  class="flex items-center gap-3.5 px-4 py-3 transition-colors hover:bg-hover"
                >
                  <Face name={r.agent.name} agent avatar={r.agent.avatar_url} size={34} waiting />
                  <span class="min-w-0 flex-1">
                    <span class="block truncate text-md font-semibold">{r.title}</span>
                    <span class="block truncate text-base text-muted">
                      {r.agent.name} in {r.project_name}
                    </span>
                  </span>
                  <span class="shrink-0 text-sm text-muted">{timeAgo(r.created_at)}</span>
                </A>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  );
}

// Conversations with unread messages — each row lands on the exact place:
// the channel scrolls to its "New" divider, issues open their page, threads
// jump to the parent message. Older servers return only per-project counts —
// fall back to project rows for those.
function UnreadChannels(props: {
  f: Filters;
  onCount: (n: number) => void;
}) {
  const { unread } = useUnread();
  const { unreadConversations } = useUnreadConversations();
  const projects = useProjects();
  const projectOf = (id: string) =>
    projects.projects()?.find((p) => p.id === id);

  type Row = {
    count: number;
    project: NonNullable<ReturnType<typeof projectOf>>;
    where: string | null;
    href: string;
    conv: UnreadConversation | null;
  };

  const hrefFor = (c: UnreadConversation): string => {
    switch (c.kind) {
      case "issue":
        return `/app/p/${c.project_id}/i/${c.issue_id}`;
      case "brief":
        return `/app/p/${c.project_id}?view=reviews`;
      case "thread":
        return `/app/p/${c.project_id}?thread=${c.conversation_id}`;
      case "channel":
        return `/app/p/${c.project_id}/c/${c.conversation_id}`;
      default:
        return `/app/p/${c.project_id}`;
    }
  };

  const whereFor = (c: UnreadConversation, key: string): string => {
    switch (c.kind) {
      case "issue":
        return `${key}-${c.issue_number ?? "?"} ${c.issue_title ?? ""}`.trim();
      case "brief":
        return c.brief_title || "Review";
      case "thread":
        return messagePreview(c.title ?? "") || "A thread";
      default:
        return c.title || "Chat";
    }
  };

  const rows = (): Row[] => {
    const k = props.f.kind();
    const pid = props.f.project();
    const q = props.f.q().toLowerCase();
    const keep = (r: Row): boolean => {
      if (pid !== "all" && r.project.id !== pid) return false;
      if (k !== "all" && k !== "unread") {
        // Generic project rows have no sub-kind; only conv rows match.
        if (!r.conv || r.conv.kind !== k) return false;
      }
      if (q) {
        const hay =
          `${r.project.name} ${r.project.key} ${r.where ?? ""} ${r.conv?.snippet ?? ""} ${r.conv?.author_name ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    };
    const convs = unreadConversations();
    if (convs.length > 0) {
      return convs
        .map((c): Row | null => {
          const p = projectOf(c.project_id);
          if (!p || c.unread <= 0) return null;
          return {
            count: c.unread,
            project: p,
            where: whereFor(c, p.key),
            href: hrefFor(c),
            conv: c,
          };
        })
        .filter((r): r is Row => r !== null && keep(r))
        .sort((a, b) => b.count - a.count);
    }
    return Object.entries(unread())
      .map(([projectId, count]): Row | null => {
        const p = projectOf(projectId);
        if (!p || count <= 0) return null;
        return {
          count,
          project: p,
          where: null,
          href: `/app/p/${projectId}`,
          conv: null,
        };
      })
      .filter((r): r is Row => r !== null && keep(r));
  };
  createEffect(() => props.onCount(rows().length));

  return (
    <Show when={rows().length > 0}>
      <section class="mb-9">
        <div class="mb-2 flex items-baseline gap-2.5">
          <h2 class="text-lg font-semibold">Unread</h2>
          <span class="text-base tabular-nums text-muted">{rows().reduce((s, r) => s + r.count, 0)}</span>
          <Show when={unreadConversations().length > 0}>
            <button type="button" onClick={() => void markAllRead()} class="link ml-auto text-base font-semibold">
              Mark all as read
            </button>
          </Show>
        </div>
        <ul class={listClass}>
          <For each={rows()}>
            {(r) => (
              <li class="flex items-center transition-colors hover:bg-hover">
                <A href={r.href} class="flex min-w-0 flex-1 items-center gap-3.5 px-4 py-3">
                  <ProjectTile project={r.project} size={34} />
                  <span class="min-w-0 flex-1">
                    <span class="flex items-baseline gap-2 text-md">
                      <span class="min-w-0 truncate font-semibold">{r.where ?? r.project.name}</span>
                      <Show when={r.where}>
                        <span class="shrink-0 text-sm text-muted">{r.project.name}</span>
                      </Show>
                    </span>
                    <Show when={r.conv?.snippet}>
                      {(s) => (
                        <span class="block truncate text-base text-muted">
                          {r.conv?.author_name ? `${r.conv.author_name}: ` : ""}
                          {messagePreview(s())}
                        </span>
                      )}
                    </Show>
                  </span>
                  <Show when={r.conv?.first_unread_at}>
                    {(t) => <span class="shrink-0 text-sm text-muted max-sm:hidden">{timeAgo(t())}</span>}
                  </Show>
                  <span class="grid h-6 min-w-6 shrink-0 place-items-center rounded-full bg-fg px-1.5 text-sm font-semibold tabular-nums text-bg">
                    {r.count > 99 ? "99+" : r.count}
                  </span>
                </A>
                <Show when={r.conv}>
                  {(c) => (
                    <button
                      type="button"
                      aria-label={`Mark ${r.where ?? r.project.name} as read`}
                      title="Mark as read"
                      onClick={() => void markConversationRead(c())}
                      class="mr-2 grid h-9 w-9 shrink-0 place-items-center rounded-md text-faint transition-colors hover:bg-hover hover:text-fg"
                    >
                      <CheckIcon class="h-4 w-4" />
                    </button>
                  )}
                </Show>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  );
}

export default function Inbox() {
  const [mentions, { refetch }] = createResource(() =>
    api.mentions().then((r) => r.mentions),
  );
  const projects = useProjects();

  const [query, setQuery] = createSignal("");
  const [kind, setKind] = createSignal<Kind>("all");
  const [projectId, setProjectId] = createSignal("all");
  const f: Filters = { q: query, kind, project: projectId };
  const hasFilters = () =>
    query().trim() !== "" || kind() !== "all" || projectId() !== "all";
  const clearFilters = () => {
    setQuery("");
    setKind("all");
    setProjectId("all");
  };

  const [unreadN, setUnreadN] = createSignal(0);
  const [reviewN, setReviewN] = createSignal(0);
  const projectName = (id: string) =>
    projects.projects()?.find((p) => p.id === id)?.name ?? "";

  const shownMentions = createMemo(() => {
    const q = query().toLowerCase();
    const k = kind();
    const pid = projectId();
    return (mentions() ?? []).filter((m) => {
      switch (k) {
        case "all":
          break;
        case "unread":
          if (m.is_read) return false;
          break;
        case "mention":
          break;
        case "thread":
          if (m.conversation_kind !== "thread") return false;
          break;
        case "issue":
          if (!m.issue_id) return false;
          break;
        case "channel":
          if (m.conversation_kind !== "channel" || m.issue_id) return false;
          break;
        default:
          return false;
      }
      if (pid !== "all" && m.project_id !== pid) return false;
      if (
        q &&
        !`${m.body} ${m.author.name} ${projectName(m.project_id)}`
          .toLowerCase()
          .includes(q)
      )
        return false;
      return true;
    });
  });

  const nothingFound = () =>
    hasFilters() &&
    mentions.state === "ready" &&
    unreadN() === 0 &&
    reviewN() === 0 &&
    shownMentions().length === 0;

  const unsub = subscribe((e) => {
    if (
      e.type.startsWith("message.") ||
      e.type === "conversation.cleared" ||
      e.type === "stream.resync"
    ) {
      void refetch();
      void refreshUnread();
    }
  });
  const onPull = () => {
    void refetch();
    void refreshUnread();
  };
  window.addEventListener("relay:refresh", onPull);
  onCleanup(() => {
    unsub();
    window.removeEventListener("relay:refresh", onPull);
  });

  const quiet = () =>
    !hasFilters() &&
    mentions.state === "ready" &&
    unreadN() === 0 &&
    reviewN() === 0 &&
    shownMentions().length === 0;

  return (
    <div class={pageClass}>
      <PageHead title="Inbox" note="Everything that was said while you were elsewhere. What needs an answer is on Your turn." />
      <div class="mb-7 flex flex-wrap items-center gap-2.5">
        <SearchField label="Search the inbox" value={query()} onInput={setQuery} class="w-full sm:w-60" />
        <Segmented label="What to show" value={kind()} onChange={setKind} options={KIND_CHIPS} />
        <Select
          value={projectId()}
          onChange={setProjectId}
          ariaLabel="Filter by project"
          options={[
            { value: "all", label: "All projects" },
            ...(projects.projects() ?? []).map((p) => ({ value: p.id, label: p.name })),
          ]}
        />
        <Show when={hasFilters()}>
          <button type="button" onClick={clearFilters} class="link px-1 text-base font-semibold">
            Clear
          </button>
        </Show>
      </div>
      <PendingReviews f={f} onCount={setReviewN} />
      <UnreadChannels f={f} onCount={setUnreadN} />
      <Show
        when={mentions.state === "ready"}
        fallback={
          <div class="flex justify-center py-10">
            <Show when={mentions.state === "errored"} fallback={<Spinner />}>
              <p class="text-md text-muted">Could not load your mentions. Pull to refresh or try again in a moment.</p>
            </Show>
          </div>
        }
      >
        <Show when={shownMentions().length > 0}>
          <section>
            <div class="mb-2 flex items-baseline gap-2.5">
              <h2 class="text-lg font-semibold">Mentions</h2>
              <Show when={(mentions() ?? []).some((m) => !m.is_read)}>
                <button
                  type="button"
                  onClick={() => {
                    const unread = (mentions() ?? []).filter((m) => !m.is_read);
                    void Promise.allSettled(unread.map((m) => api.markMessageRead(m.id))).then(refetch);
                  }}
                  class="link ml-auto text-base font-semibold"
                >
                  Mark all as read
                </button>
              </Show>
            </div>
            <ul class={listClass}>
              <For each={shownMentions()}>
                {(m) => (
                  <li>
                    <A
                      href={messageHref(m)}
                      onClick={() => {
                        if (!m.is_read) void api.markMessageRead(m.id).then(refetch);
                      }}
                      class="flex items-start gap-3.5 px-4 py-3 transition-colors hover:bg-hover"
                    >
                      <Face name={m.author.name} agent={m.author.kind === "agent"} avatar={m.author.avatar} size={34} />
                      <span class="min-w-0 flex-1">
                        <span class="flex items-baseline gap-2 text-md">
                          <span class={m.is_read ? "font-medium" : "font-semibold"}>{m.author.name}</span>
                          <span class="min-w-0 truncate text-sm text-muted">{projectName(m.project_id)}</span>
                        </span>
                        <span class={`line-clamp-2 text-base ${m.is_read ? "text-muted" : ""}`}>
                          {messagePreview(m.body)}
                        </span>
                      </span>
                      <span class="shrink-0 pt-0.5 text-sm text-muted">{timeAgo(m.created_at)}</span>
                      <Show when={!m.is_read}>
                        <span class="mt-2 h-2 w-2 shrink-0 rounded-full bg-fg">
                          <span class="sr-only">Unread</span>
                        </span>
                      </Show>
                    </A>
                  </li>
                )}
              </For>
            </ul>
          </section>
        </Show>
      </Show>
      <Show when={quiet()}>
        <Empty title="All read" note="New messages and mentions from your projects land here." />
      </Show>
      <Show when={nothingFound()}>
        <Empty title="Nothing matches">
          <button type="button" onClick={clearFilters} class={secondaryButtonClass}>
            Clear filters
          </button>
        </Empty>
      </Show>
    </div>
  );
}
