import { A, useLocation } from "@solidjs/router";
import {
  createEffect,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  type ParentProps,
} from "solid-js";
import { attachPullToRefresh } from "../lib/pullrefresh";
import { timeAgo } from "../lib/time";
import { useNav } from "../stores/nav";
import { useProjects } from "../stores/projects";
import { useSession } from "../stores/session";
import { initTurn, refreshTurn, useTurn, type TurnItem } from "../stores/turn";
import { useUnread } from "../stores/unread";
import { openPalette } from "./CommandPalette";
import { Face } from "./glyphs";
import { CheckIcon, InboxIcon, MenuIcon, MessageIcon, SearchIcon } from "./icons";
import { LimitedBanner } from "./LimitedBanner";
import { NewProjectDialog, Rail } from "./Rail";
import { ServerBanner } from "./ServerBanner";

export function turnPhrase(n: number): string {
  if (n === 0) return "Nothing is waiting on you";
  return n === 1 ? "1 thing is waiting on you" : `${n} things are waiting on you`;
}

/** What the person did, for a line like "Forge asked, 3h ago". */
export function turnVerb(i: TurnItem): string {
  if (i.kind === "question") return "asked";
  if (i.kind === "review") return "wants a review";
  return "mentioned you";
}

export function Frame(props: ParentProps) {
  const session = useSession();
  const location = useLocation();
  const { closeNav } = useNav();
  const { turn } = useTurn();
  const [tray, setTray] = createSignal(false);
  let canvas: HTMLElement | undefined;
  const n = () => turn().length;
  const label = () => (n() > 99 ? "99+" : String(n()));

  createEffect(() => {
    const name = session.user()?.name;
    if (name) initTurn(name);
  });
  createEffect(() => n() === 0 && setTray(false));
  createEffect(
    on(
      () => location.pathname,
      () => {
        setTray(false);
        closeNav();
        canvas?.scrollTo(0, 0);
      },
      { defer: true },
    ),
  );
  onMount(() => {
    const detach = attachPullToRefresh(canvas!);
    const onPull = () => void refreshTurn();
    window.addEventListener("relay:refresh", onPull);
    onCleanup(() => {
      detach();
      window.removeEventListener("relay:refresh", onPull);
    });
  });

  return (
    <div class="frame" classList={{ "is-clear": n() === 0 }}>
      <a
        href="#canvas"
        onClick={(e) => {
          e.preventDefault();
          canvas?.focus();
        }}
        class="fixed -top-16 left-3 z-[90] rounded-md bg-turn px-4 py-2.5 text-turn-on focus:top-3"
      >
        Skip to content
      </a>
      <div class="on-frame">
        <ServerBanner />
        <LimitedBanner />
      </div>
      <div class="frame-body">
        <Rail />
        <main id="canvas" ref={(node) => (canvas = node)} tabindex="-1" class="canvas">
          {props.children}
        </main>
        <div class="gap">
          <button
            type="button"
            class="gap-dot"
            disabled={n() === 0}
            aria-expanded={tray()}
            aria-label={turnPhrase(n())}
            title={turnPhrase(n())}
            onClick={() => setTray((v) => !v)}
          >
            {n() > 0 ? label() : ""}
          </button>
        </div>
        <Show when={tray()}>
          <Tray items={turn()} onClose={() => setTray(false)} />
        </Show>
      </div>
      <NewProjectDialog />
      <Dock label={label()} count={n()} />
    </div>
  );
}

function Tray(props: { items: TurnItem[]; onClose: () => void }) {
  const projects = useProjects();
  let el: HTMLDivElement | undefined;
  onMount(() => {
    el?.querySelector("a")?.focus();
    const away = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (!el?.contains(t) && !t.closest(".gap-dot")) props.onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      props.onClose();
      document.querySelector<HTMLElement>(".gap-dot")?.focus();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    onCleanup(() => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    });
  });
  const name = (id: string) => projects.projects()?.find((p) => p.id === id)?.name;
  return (
    <div class="tray" ref={(node) => (el = node)} role="dialog" aria-label="Waiting on you">
      <For each={props.items.slice(0, 8)}>
        {(i) => (
          <A
            href={i.href}
            onClick={props.onClose}
            class="flex items-start gap-3 rounded-lg p-3 transition-colors hover:bg-surface-2"
          >
            <Face name={i.who.name} agent={i.who.agent} avatar={i.who.avatar} size={34} waiting />
            <span class="min-w-0">
              <span class="line-clamp-2 text-md font-semibold leading-snug">{i.ask}</span>
              <span class="mt-0.5 block text-sm text-muted">
                {i.who.name} {turnVerb(i)}
                {name(i.projectId) ? ` in ${name(i.projectId)}` : ""}, {timeAgo(i.since)}
              </span>
            </span>
          </A>
        )}
      </For>
      <Show when={props.items.length > 8}>
        <A href="/app" onClick={props.onClose} class="block rounded-lg p-3 text-base font-semibold hover:bg-surface-2">
          See all {props.items.length}
        </A>
      </Show>
    </div>
  );
}

const LAST_CHAT = "relay.lastChat";

function Dock(props: { label: string; count: number }) {
  const { openNav } = useNav();
  const { unread } = useUnread();
  const projects = useProjects();
  const location = useLocation();
  const [last, setLast] = createSignal(localStorage.getItem(LAST_CHAT) ?? "");
  createEffect(() => {
    const id = /^\/app\/p\/([^/]+)/.exec(location.pathname)?.[1];
    if (!id) return;
    setLast(id);
    localStorage.setItem(LAST_CHAT, id);
  });
  // Chat goes back to the project you were last in.
  const chat = () => {
    const list = projects.sorted();
    const p = list.find((x) => x.id === last()) ?? list[0];
    return p ? `/app/p/${p.id}` : "/app/projects";
  };
  const unreadTotal = () => Object.values(unread()).reduce((s, n) => s + n, 0);
  return (
    <nav class="dock" aria-label="Main">
      <div class="dock-side">
        <A href={chat()} classList={{ active: location.pathname.startsWith("/app/p") }}>
          <MessageIcon class="h-5 w-5" />
          Chat
        </A>
        <A href="/app/inbox">
          <InboxIcon class="h-5 w-5" />
          Inbox
          <Show when={unreadTotal() > 0}>
            <span class="absolute right-[calc(50%-20px)] top-2.5 h-2 w-2 rounded-full bg-frame-fg ring-2 ring-frame">
              <span class="sr-only">{unreadTotal()} unread</span>
            </span>
          </Show>
        </A>
      </div>
      <A href="/app" end class="dock-dot" aria-label={turnPhrase(props.count)}>
        {props.count > 0 ? props.label : <CheckIcon class="h-5 w-5" />}
      </A>
      <div class="dock-side">
        <button type="button" onClick={openPalette}>
          <SearchIcon class="h-5 w-5" />
          Find
        </button>
        <button type="button" onClick={openNav}>
          <MenuIcon class="h-5 w-5" />
          Menu
        </button>
      </div>
    </nav>
  );
}
