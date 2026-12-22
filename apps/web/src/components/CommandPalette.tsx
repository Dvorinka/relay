import { useNavigate } from "@solidjs/router";
import {
  createEffect,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import { api } from "../lib/api";
import { messagePreview } from "../lib/text";
import { statusLabel } from "../features/issues/meta";
import { useProjects } from "../stores/projects";
import { useTurn } from "../stores/turn";
import { Baton, ProjectTile } from "./glyphs";
import { SearchIcon } from "./icons";

interface Results {
  projects: { id: string; key: string; name: string }[];
  issues: {
    id: string;
    key: string;
    title: string;
    status: string;
    project_id: string;
    github?: {
      kind: string;
      state: string;
      number: number;
      repo: string;
      url: string;
    };
  }[];
  messages: {
    id: string;
    body: string;
    project_id: string;
    author: string;
  }[];
  todos: { id: string; content: string; done: boolean; project_id: string }[];
  conversations?: {
    id: string;
    title: string;
    kind: string;
    project_id: string;
    project_key: string;
    project_name: string;
  }[];
}

type Entry = { label: string; sub?: string; href: string; group: string; mark?: () => JSX.Element };

const [open, setOpen] = createSignal(false);
export function openPalette() {
  setOpen(true);
}

const PLACES: [string, string][] = [
  ["Your turn", "/app"],
  ["Inbox", "/app/inbox"],
  ["Work", "/app/overview"],
  ["Agents", "/app/agents"],
  ["Ideas", "/app/ideas"],
  ["Saved", "/app/saved"],
  ["Settings", "/app/settings"],
];

export function CommandPalette() {
  const navigate = useNavigate();
  const [q, setQ] = createSignal("");
  const [results, setResults] = createSignal<Results | null>(null);
  const [sel, setSel] = createSignal(0);

  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    document.addEventListener("keydown", onKey);
    onCleanup(() => document.removeEventListener("keydown", onKey));
  });

  let debounce: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    const query = q().trim();
    clearTimeout(debounce);
    if (query.length < 2) {
      setResults(null);
      return;
    }
    debounce = setTimeout(async () => {
      try {
        setResults(await api.search(query));
      } catch {
        setResults(null);
      }
      setSel(0);
    }, 180);
  });

  const projects = useProjects();
  const { turn } = useTurn();
  const projectOf = (id: string) => projects.projects()?.find((p) => p.id === id);
  const tile = (id: string) => () => {
    const p = projectOf(id);
    return p ? <ProjectTile project={p} size={20} /> : <span class="w-5" />;
  };

  // Before you type: what waits on you, then the places you go.
  const start = (): Entry[] => [
    ...turn()
      .slice(0, 3)
      .map((t) => ({
        label: t.ask,
        sub: t.who.name,
        href: t.href,
        group: "Waiting on you",
        mark: () => <Baton state="yours" decorative class="h-5 w-5" />,
      })),
    ...(projects.sorted() ?? []).slice(0, 6).map((p) => ({
      label: p.name,
      href: `/app/p/${p.id}`,
      group: "Projects",
      mark: tile(p.id),
    })),
    ...PLACES.map(([label, href]) => ({ label, href, group: "Go to" })),
  ];

  const entries = (): Entry[] => {
    if (q().trim().length < 2) return start();
    const r = results();
    if (!r) return [];
    return [
      ...r.projects.map((p) => ({
        label: p.name,
        mark: tile(p.id),
        href: `/app/p/${p.id}`,
        group: "Projects",
      })),
      ...r.issues.map((i) => ({
        label: i.title,
        mark: tile(i.project_id),
        sub: i.github ? `${i.github.repo} #${i.github.number}` : `${i.key}, ${statusLabel(i.status).toLowerCase()}`,
        // Mirrored PRs open the in-app PR view, not the issue card.
        href:
          i.github?.kind === "pr"
            ? `/app/p/${i.project_id}?view=pulls&pr=${i.github.repo}:${i.github.number}`
            : `/app/p/${i.project_id}/i/${i.id}`,
        group: i.github?.kind === "pr" ? "Pull requests" : "Issues",
      })),
      ...(r.conversations ?? []).map((c) => ({
        label: messagePreview(c.title),
        mark: tile(c.project_id),
        sub: `${c.kind === "channel" ? "Channel" : "Thread"} in ${c.project_name}`,
        href:
          c.kind === "channel"
            ? `/app/p/${c.project_id}/c/${c.id}`
            : `/app/p/${c.project_id}?thread=${c.id}`,
        group: "Channels and threads",
      })),
      ...r.todos.map((t) => ({
        label: t.content,
        mark: tile(t.project_id),
        sub: t.done ? "Done" : "Open",
        href: `/app/p/${t.project_id}`,
        group: "To do",
      })),
      ...r.messages.map((m) => ({
        label: messagePreview(m.body),
        mark: tile(m.project_id),
        sub: m.author,
        href: `/app/p/${m.project_id}?msg=${m.id}`,
        group: "Messages",
      })),
    ];
  };

  const go = (href: string) => {
    setOpen(false);
    setQ("");
    navigate(href);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const list = entries();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((i) => Math.min(i + 1, list.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      const entry = list[sel()];
      if (entry) go(entry.href);
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };

  return (
    <Show when={open()}>
      <Portal>
        <div
          class="fixed inset-0 z-50 flex items-start justify-center bg-black/50 px-3 pt-[12vh]"
          onClick={() => setOpen(false)}
        >
          <div
            class="w-full max-w-xl overflow-hidden rounded-2xl bg-surface shadow-2xl ring-1 ring-border"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Find anything"
          >
            <div class="flex items-center gap-3 border-b border-border px-5">
              <SearchIcon class="h-5 w-5 shrink-0 text-faint" />
              <input
                ref={(el) => setTimeout(() => el.focus())}
                value={q()}
                onInput={(e) => {
                  setQ(e.currentTarget.value);
                  setSel(0);
                }}
                onKeyDown={onKeyDown}
                role="combobox"
                aria-expanded="true"
                aria-controls="palette-list"
                aria-activedescendant={`palette-${sel()}`}
                aria-label="Find anything"
                placeholder="Find a project, issue, message or to do"
                class="h-14 w-full bg-transparent text-lg outline-none placeholder:text-faint"
              />
            </div>
            <div id="palette-list" role="listbox" class="max-h-[56vh] overflow-y-auto p-2">
              <Show
                when={entries().length > 0}
                fallback={
                  <p class="px-3 py-8 text-center text-md text-muted">
                    {results() ? `Nothing matches "${q().trim()}".` : "Looking"}
                  </p>
                }
              >
                <For each={entries()}>
                  {(entry, idx) => (
                    <>
                      <Show when={entry.group !== entries()[idx() - 1]?.group}>
                        <div class="px-3 pb-1 pt-3 text-sm font-semibold text-muted first:pt-1">{entry.group}</div>
                      </Show>
                      <button
                        type="button"
                        id={`palette-${idx()}`}
                        role="option"
                        aria-selected={idx() === sel()}
                        tabindex="-1"
                        ref={(el) =>
                          createEffect(() => {
                            if (idx() === sel()) el.scrollIntoView({ block: "nearest" });
                          })
                        }
                        class={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left ${
                          idx() === sel() ? "bg-hover" : ""
                        }`}
                        onMouseMove={() => setSel(idx())}
                        onClick={() => go(entry.href)}
                      >
                        {entry.mark?.()}
                        <span class="min-w-0 flex-1 truncate text-md font-medium">{entry.label}</span>
                        <Show when={entry.sub}>
                          <span class="max-w-[40%] shrink-0 truncate text-sm text-muted">{entry.sub}</span>
                        </Show>
                      </button>
                    </>
                  )}
                </For>
              </Show>
            </div>
          </div>
        </div>
      </Portal>
    </Show>
  );
}
