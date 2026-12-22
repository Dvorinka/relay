import type { Issue, Project } from "@relay/api-client";
import { A } from "@solidjs/router";
import { createEffect, For, Show, type JSX } from "solid-js";
import { ProjectTile, tileColor, type BatonState } from "../../components/glyphs";
import { net } from "../../lib/net";
import { useTurn } from "../../stores/turn";
import { isClosed, statusDefs } from "../issues/meta";

export type ProjectTab =
  | "chat"
  | "board"
  | "issues"
  | "pulls"
  | "reviews"
  | "development"
  | "commits"
  | "settings";

/** The band at the top of everything that belongs to a project: its tile, its
 *  colour, its name, and every place you can go inside it - in words. */
export function ProjectHead(props: {
  projectId: string;
  project?: Project;
  at?: ProjectTab;
  /** Replaces the project name, e.g. a channel inside it. */
  title?: JSX.Element;
  note?: JSX.Element;
  /** Replaces the tabs. */
  children?: JSX.Element;
}) {
  const { turn } = useTurn();
  const base = () => `/app/p/${props.projectId}`;
  const waiting = () =>
    turn().filter((i) => i.kind === "review" && i.projectId === props.projectId).length;
  const tabs = () => [
    { id: "chat", label: "Chat", href: base() },
    { id: "board", label: "Board", href: `${base()}/board` },
    { id: "issues", label: "Issues", href: `${base()}?view=issues` },
    { id: "reviews", label: "Reviews", href: `${base()}?view=reviews`, count: waiting() },
    ...(net.isLocal()
      ? []
      : [
          { id: "pulls", label: "Pull requests", href: `${base()}?view=pulls` },
          { id: "development", label: "Code", href: `${base()}?view=development` },
        ]),
    { id: "ideas", label: "Ideas", href: `/app/ideas?project=${props.projectId}` },
    { id: "settings", label: "Settings", href: `${base()}?view=settings` },
  ];
  const at = () => (props.at === "commits" ? "development" : props.at);
  return (
    <header
      class="flex shrink-0 flex-wrap items-center gap-x-6 gap-y-2.5 px-4 pb-2.5 pt-3 sm:px-5 lg:py-3.5"
      style={{
        "background-color": `color-mix(in oklab, ${tileColor(props.project ?? { name: "?" })} 11%, var(--bg))`,
      }}
    >
      <div class="flex min-w-0 flex-1 items-center gap-3 max-lg:basis-full">
        <Show when={props.project} fallback={<span class="h-9 w-9 shrink-0" />}>
          {(p) => <ProjectTile project={p()} size={36} />}
        </Show>
        <div class="min-w-0">
          <h1 class="truncate text-lg font-semibold leading-tight tracking-[-0.015em]">
            {props.title ?? props.project?.name}
          </h1>
          <Show when={props.note ?? props.project?.description}>
            <p class="truncate text-sm text-muted">{props.note ?? props.project?.description}</p>
          </Show>
        </div>
      </div>
      <Show
        when={!props.children}
        fallback={<div class="flex min-w-0 flex-wrap items-center gap-2">{props.children}</div>}
      >
        <nav
          aria-label={`${props.project?.name ?? "Project"} views`}
          class="-mx-4 flex min-w-0 gap-0.5 overflow-x-auto px-4 [scrollbar-width:none] sm:-mx-5 sm:px-5 lg:mx-0 lg:px-0"
        >
          <For each={tabs()}>
            {(t) => {
              const on = () => at() === t.id;
              let el: HTMLAnchorElement | undefined;
              // On a phone the row scrolls; keep the current tab in sight.
              createEffect(() => {
                if (on()) el?.scrollIntoView({ block: "nearest", inline: "center" });
              });
              return (
                <A
                  ref={(x) => (el = x)}
                  href={t.href}
                  activeClass=""
                  inactiveClass=""
                  aria-current={on() ? "page" : undefined}
                  class={`flex h-9 shrink-0 items-center gap-1.5 rounded-md px-3 text-base font-semibold transition-colors ${
                    on() ? "bg-surface text-fg shadow-sm" : "text-muted hover:bg-hover hover:text-fg"
                  }`}
                >
                  {t.label}
                  <Show when={t.count}>
                    <span class="grid h-5 min-w-5 place-items-center rounded-full bg-turn px-1.5 text-xs font-bold tabular-nums text-turn-on">
                      {t.count}
                      <span class="sr-only"> waiting on you</span>
                    </span>
                  </Show>
                </A>
              );
            }}
          </For>
        </nav>
      </Show>
    </header>
  );
}

/** Who holds an issue right now, as the mark. */
export function useBaton() {
  const { turn } = useTurn();
  return (issue: Issue, project?: Project): BatonState => {
    if (isClosed(issue.status, statusDefs(project))) return "done";
    if (turn().some((t) => t.kind === "question" && t.question.issue_id === issue.id)) return "yours";
    if (!issue.assignee) return "open";
    return issue.assignee.kind === "agent" ? "working" : "person";
  };
}
