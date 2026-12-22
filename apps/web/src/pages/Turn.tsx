import type { ActivityIssue, ActivityMessage } from "@relay/api-client";
import { A } from "@solidjs/router";
import {
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { turnPhrase, turnVerb } from "../components/Frame";
import { Face, ProjectTile, RelayMark, tileColor } from "../components/glyphs";
import { StatusDot } from "../features/issues/meta";
import {
  FullPageSpinner,
  inputClass,
  primaryButtonClass,
  secondaryButtonClass,
  turnButtonClass,
} from "../components/ui";
import { api } from "../lib/api";
import { subscribe } from "../lib/events";
import { Markdown } from "../lib/markdown";
import { messagePreview } from "../lib/text";
import { timeAgo } from "../lib/time";
import { startNewProject } from "../stores/nav";
import { useProjects } from "../stores/projects";
import { useSession } from "../stores/session";
import {
  answerQuestion,
  dismissMention,
  questionText,
  respondReview,
  useTurn,
  type TurnItem,
} from "../stores/turn";

// Home. One thing at a time: what is waiting on you, with the answer right
// under it, and the rest of the queue beside it.
export default function Turn() {
  const { turn, turnLoaded } = useTurn();
  const projects = useProjects();
  const [picked, setPicked] = createSignal("");
  const [leaving, setLeaving] = createSignal(false);

  // Hold the card on the item being answered while the queue moves under it.
  const focusId = createMemo(() => {
    const list = turn();
    return list.some((i) => i.id === picked()) ? picked() : (list[0]?.id ?? "");
  });
  const focus = () => turn().find((i) => i.id === focusId());
  const rest = () => turn().filter((i) => i.id !== focusId());
  const project = (id: string) => projects.projects()?.find((p) => p.id === id);

  // Play the hand-off, then let the store drop the row.
  async function handOff(run: () => Promise<unknown>) {
    setLeaving(true);
    try {
      await Promise.all([run(), new Promise((r) => setTimeout(r, 260))]);
    } finally {
      setLeaving(false);
    }
  }

  const longest = () => {
    const i = turn().find((x) => x.kind !== "mention");
    if (!i) return "Someone wants your eye on something.";
    const min = Math.floor((Date.now() - new Date(i.since).getTime()) / 60_000);
    const spell = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
    if (min < 1) return `${i.who.name} asked just now.`;
    const waited = min < 60 ? spell(min, "minute") : min < 1440 ? spell(Math.floor(min / 60), "hour") : spell(Math.floor(min / 1440), "day");
    return turn().length > 1 ? `${i.who.name} has waited longest: ${waited}.` : `${i.who.name} has waited ${waited}.`;
  };

  return (
    <Show when={turnLoaded() && !projects.loading()} fallback={<FullPageSpinner />}>
      <div class="mx-auto w-full max-w-[1240px] px-4 pb-16 pt-7 sm:px-11 sm:pt-11">
        <Show when={(projects.projects() ?? []).length > 0} fallback={<FirstRun />}>
          <Show when={focus()} fallback={<AllClear />}>
            <header class="mb-7">
              <h1 class="text-3xl font-[550] leading-[1.1] tracking-[-0.035em] max-sm:text-[31px]">
                {turnPhrase(turn().length)}
              </h1>
              <p class="mt-2 text-md text-muted sm:text-[17px]">{longest()}</p>
            </header>
            <div class="grid items-start gap-x-9 gap-y-6 lg:grid-cols-[minmax(0,1.9fr)_minmax(264px,1fr)]">
              <div
                class="turn-stack"
                classList={{ "lg:col-span-2": rest().length === 0 }}
                data-depth={Math.min(rest().length, 2)}
              >
                <Show when={focusId()} keyed>
                  {(id) => (
                    <article class="turn-card" classList={{ "is-leaving": leaving() }}>
                      <FocusCard item={turn().find((i) => i.id === id)!} project={project} handOff={handOff} />
                    </article>
                  )}
                </Show>
              </div>
              <Show when={rest().length > 0}>
                <section aria-label="Also waiting">
                  <h2 class="px-3 pb-1.5 text-lg font-semibold">Then</h2>
                  <ul>
                    <For each={rest()}>
                      {(i) => (
                        <li>
                          <button
                            type="button"
                            onClick={() => setPicked(i.id)}
                            class="flex w-full gap-3 rounded-lg p-3 text-left transition-colors hover:bg-surface-2"
                          >
                            <Face name={i.who.name} agent={i.who.agent} avatar={i.who.avatar} size={34} waiting />
                            <span class="min-w-0">
                              <span class="line-clamp-2 text-md font-semibold leading-snug">{i.ask}</span>
                              <span class="mt-1 flex items-center gap-1.5 text-sm text-muted">
                                <Show when={project(i.projectId)}>
                                  {(p) => <ProjectTile project={p()} size={15} />}
                                </Show>
                                <span class="truncate">
                                  {i.who.name} {turnVerb(i)} {timeAgo(i.since)}
                                </span>
                              </span>
                            </span>
                          </button>
                        </li>
                      )}
                    </For>
                  </ul>
                </section>
              </Show>
            </div>
          </Show>
          <Meanwhile />
        </Show>
      </div>
    </Show>
  );
}

function FocusCard(props: {
  item: TurnItem;
  project: (id: string) => { name: string; color?: string | null; icon_url?: string | null } | undefined;
  handOff: (run: () => Promise<unknown>) => Promise<void>;
}) {
  // The row leaves the store before the card does; keep the last one.
  const item = createMemo<TurnItem>((prev) => props.item ?? prev, props.item);
  const p = () => props.project(item().projectId);
  const [error, setError] = createSignal("");
  const act = (run: () => Promise<unknown>) => {
    setError("");
    void props.handOff(run).catch((e) => setError(e instanceof Error ? e.message : "That did not go through. Try again."));
  };
  const question = () => { const i = item(); return i.kind === "question" ? i : null; };
  const review = () => { const i = item(); return i.kind === "review" ? i : null; };
  const mention = () => { const i = item(); return i.kind === "mention" ? i : null; };
  return (
    <>
      <div
        class="flex items-center gap-2.5 py-3 pl-4 pr-5"
        style={{
          "background-color": `color-mix(in oklab, ${tileColor(p() ?? { name: "?" })} 13%, var(--surface))`,
        }}
      >
        <Show when={p()}>
          {(x) => (
            <>
              <ProjectTile project={x()} />
              <span class="min-w-0 flex-1 truncate text-base font-semibold">{x().name}</span>
            </>
          )}
        </Show>
        <A href={item().href} class="link ml-auto shrink-0 text-base font-semibold">
          {item().kind === "review" ? "Read the review" : "Open the chat"}
        </A>
      </div>
      <div class="px-5 pb-6 pt-5 sm:px-8 sm:pb-7 sm:pt-6">
        <p class="flex items-center gap-3 text-md text-muted">
          <Face name={item().who.name} agent={item().who.agent} avatar={item().who.avatar} size={42} waiting />
          <span>
            <b class="font-semibold text-fg">{item().who.name}</b> {turnVerb(item())} {timeAgo(item().since)}
          </span>
        </p>
        <Switch>
          <Match when={question()}>{(q) => <QuestionBody item={q()} act={act} />}</Match>
          <Match when={review()}>{(r) => <ReviewBody item={r()} act={act} />}</Match>
          <Match when={mention()}>{(m) => <MentionBody item={m()} act={act} />}</Match>
        </Switch>
        <Show when={error()}>
          <p role="alert" class="mt-3 text-base font-medium text-bad">{error()}</p>
        </Show>
      </div>
    </>
  );
}

type Act = (run: () => Promise<unknown>) => void;
const headline = "mt-4 font-display text-[22px] font-semibold leading-snug tracking-[-0.02em] sm:text-[27px]";

/** A short ask is a headline; a long one is text to read. */
function Ask(props: { body: string }) {
  return (
    <Show when={props.body.length > 180 || props.body.includes("\n")} fallback={<h2 class={headline}>{messagePreview(props.body)}</h2>}>
      <div class="mt-4 max-w-[68ch]">
        <Markdown body={props.body} class="!text-[17px]" />
      </div>
    </Show>
  );
}

function Reply(props: { placeholder: string; label: string; onSend: (text: string) => void }) {
  const [text, setText] = createSignal("");
  const send = () => {
    const t = text().trim();
    if (t) props.onSend(t);
  };
  return (
    <form
      class="mt-4 flex items-end gap-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <textarea
        rows={1}
        value={text()}
        onInput={(e) => {
          setText(e.currentTarget.value);
          e.currentTarget.style.height = "auto";
          e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight + 2, 200)}px`;
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            send();
          }
        }}
        placeholder={props.placeholder}
        aria-label={props.placeholder}
        class={`${inputClass} min-h-10 resize-none !text-md`}
      />
      <button type="submit" disabled={!text().trim()} class={`${turnButtonClass} !h-10`}>
        {props.label}
      </button>
    </form>
  );
}

function QuestionBody(props: { item: TurnItem & { kind: "question" }; act: Act }) {
  const q = () => props.item.question;
  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const idx = Number(e.key) - 1;
      const opts = q().options;
      if (/^[1-5]$/.test(e.key) && idx >= 0 && idx < opts.length) {
        e.preventDefault();
        props.act(() => answerQuestion(q(), opts[idx]!));
      }
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });
  return (
    <>
      <Ask body={questionText(q().body)} />
      <Show when={q().context}>
        {(c) => (
          <p class="mt-2 line-clamp-3 max-w-[66ch] text-md text-muted">
            About {c().author ? `${c().author}'s message` : "a message"}: {messagePreview(c().body)}
          </p>
        )}
      </Show>
      <Show when={q().options.length > 0}>
        <div class="mt-5 grid gap-2">
          <For each={q().options}>
            {(o, i) => (
              <button
                type="button"
                onClick={() => props.act(() => answerQuestion(q(), o))}
                class="group flex items-center justify-between gap-3 rounded-lg border border-turn/35 bg-turn-soft px-4 py-3 text-left text-md font-semibold transition-colors hover:bg-turn hover:text-turn-on focus-visible:bg-turn focus-visible:text-turn-on"
              >
                <span>{o}</span>
                <kbd class="hidden h-6 min-w-6 shrink-0 place-items-center rounded border border-border-hi/70 bg-surface px-1.5 font-sans text-xs font-semibold tabular-nums text-muted group-hover:border-turn-on/30 group-hover:bg-transparent group-hover:text-turn-on sm:grid">
                  {i() + 1}
                </kbd>
              </button>
            )}
          </For>
        </div>
      </Show>
      <Reply
        placeholder={q().options.length ? "Or write your own answer" : `Answer ${q().agent.name}`}
        label="Send answer"
        onSend={(t) => props.act(() => answerQuestion(q(), t))}
      />
    </>
  );
}

function ReviewBody(props: { item: TurnItem & { kind: "review" }; act: Act }) {
  const [detail] = createResource(
    () => props.item.review.id,
    (id) => api.getReview(id).then((r) => r.review),
  );
  const [sendBack, setSendBack] = createSignal(false);
  const [note, setNote] = createSignal("");
  const files = () => detail()?.files ?? [];
  const sum = (k: "additions" | "deletions") => files().reduce((n, f) => n + (f[k] ?? 0), 0);
  const steps = () => detail()?.actions ?? [];
  const id = () => props.item.review.id;
  return (
    <>
      <h2 class={headline}>{props.item.review.title}</h2>
      <Show when={detail()?.summary}>
        {(s) => (
          <div class="mt-2 line-clamp-4 max-w-[68ch] text-muted">
            <Markdown body={s()} class="!text-md" />
          </div>
        )}
      </Show>
      <Show when={steps().length > 0}>
        <div class="mt-4 rounded-lg bg-surface-2 px-4 py-3">
          <h3 class="text-base font-semibold">You also need to</h3>
          <ul class="mt-1 list-disc pl-5 text-md text-muted">
            <For each={steps()}>{(s) => <li>{s.label}</li>}</For>
          </ul>
        </div>
      </Show>
      <Show
        when={!sendBack()}
        fallback={
          <form
            class="mt-5"
            onSubmit={(e) => {
              e.preventDefault();
              const t = note().trim();
              if (t) props.act(() => respondReview(id(), "changes_requested", t));
            }}
          >
            <label class="text-base font-semibold" for="send-back">
              What should {props.item.who.name} change?
            </label>
            <textarea
              id="send-back"
              ref={(el) => queueMicrotask(() => el.focus())}
              rows={3}
              value={note()}
              onInput={(e) => setNote(e.currentTarget.value)}
              class={`${inputClass} mt-1.5 !text-md`}
            />
            <div class="mt-3 flex flex-wrap gap-2.5">
              <button type="submit" disabled={!note().trim()} class={`${turnButtonClass} !h-10`}>
                Request changes
              </button>
              <button type="button" onClick={() => setSendBack(false)} class={`${secondaryButtonClass} !h-10`}>
                Cancel
              </button>
            </div>
          </form>
        }
      >
        <div class="mt-6 flex flex-wrap items-center gap-2.5">
          <button type="button" onClick={() => props.act(() => respondReview(id(), "approved"))} class={`${turnButtonClass} !h-10 !px-5`}>
            Approve
          </button>
          <button type="button" onClick={() => setSendBack(true)} class={`${secondaryButtonClass} !h-10`}>
            Request changes
          </button>
          <Show when={files().length > 0}>
            <span class="ml-1.5 text-base tabular-nums text-muted">
              {files().length} {files().length === 1 ? "file" : "files"}{" "}
              <span class="text-good">+{sum("additions")}</span> <span class="text-bad">-{sum("deletions")}</span>
            </span>
          </Show>
        </div>
      </Show>
    </>
  );
}

function MentionBody(props: { item: TurnItem & { kind: "mention" }; act: Act }) {
  const m = () => props.item.mention;
  return (
    <>
      <Ask body={m().body} />
      <Reply
        placeholder={`Reply to ${m().author.name}`}
        label="Reply"
        onSend={(t) =>
          props.act(async () => {
            await api.postMessage(m().conversation_id, t, undefined, m().id);
            await dismissMention(m());
          })
        }
      />
      <button type="button" onClick={() => props.act(() => dismissMention(m()))} class={`${secondaryButtonClass} mt-3`}>
        Mark as read
      </button>
    </>
  );
}

function AllClear() {
  return (
    <div class="grid justify-items-center gap-3 pb-14 pt-12 text-center">
      <RelayMark closed class="turn-settle mb-3 h-24 w-24" />
      <h1 class="text-2xl font-semibold leading-tight tracking-[-0.025em]">Nothing is waiting on you</h1>
      <p class="max-w-[46ch] text-md text-muted">
        The frame is closed. It opens again when an agent asks you something, a review needs a verdict, or someone
        mentions you.
      </p>
    </div>
  );
}

function FirstRun() {
  return (
    <div class="grid justify-items-center gap-3 py-16 text-center">
      <RelayMark class="mb-3 h-24 w-24" />
      <h1 class="text-2xl font-semibold leading-tight tracking-[-0.025em]">Start with a project</h1>
      <p class="mb-3 max-w-[48ch] text-md text-muted">
        A project holds the chat, the board and the agents that work in it. When one of them needs you, it shows up on
        this page.
      </p>
      <button type="button" onClick={startNewProject} class={`${primaryButtonClass} !h-10 !px-5`}>
        New project
      </button>
    </div>
  );
}

type Row = { at: string; href: string; projectId: string } & (
  | { kind: "issue"; issue: ActivityIssue }
  | { kind: "message"; message: ActivityMessage }
);

// What moved without you: newest first, one line each.
function Meanwhile() {
  const projects = useProjects();
  const [activity, { refetch }] = createResource(() => api.myActivity());
  let t: ReturnType<typeof setTimeout> | undefined;
  const bump = () => {
    clearTimeout(t);
    t = setTimeout(() => void refetch(), 800);
  };
  const unsub = subscribe((e) => {
    if (/^(message|issue|review)\./.test(e.type) || e.type === "stream.resync") bump();
  });
  window.addEventListener("relay:refresh", bump);
  onCleanup(() => {
    unsub();
    clearTimeout(t);
    window.removeEventListener("relay:refresh", bump);
  });
  const session = useSession();
  const mine = (m: ActivityMessage) => {
    const u = session.user();
    if (!u) return false;
    return m.author.id ? m.author.id === u.id : m.author.kind === "user" && m.author.name === u.name;
  };
  const rows = createMemo<Row[]>(() => {
    const a = activity.latest;
    if (!a) return [];
    return [
      ...[...a.open_issues, ...a.open_prs].map((i) => ({
        kind: "issue" as const,
        at: i.updated_at,
        href: `/app/p/${i.project_id}/i/${i.id}`,
        projectId: i.project_id,
        issue: i,
      })),
      ...a.recent_messages.filter((m) => !mine(m)).map((m) => ({
        kind: "message" as const,
        at: m.created_at,
        href: `/app/p/${m.project_id}?msg=${m.id}`,
        projectId: m.project_id,
        message: m,
      })),
    ]
      .sort((x, y) => Date.parse(y.at) - Date.parse(x.at))
      .slice(0, 10);
  });
  const project = (id: string) => projects.projects()?.find((p) => p.id === id);
  return (
    <Show when={rows().length > 0}>
      <section class="mt-12">
        <header class="mb-2 flex items-baseline justify-between gap-4">
          <h2 class="text-lg font-semibold">Meanwhile</h2>
          <A href="/app/overview" class="link text-base font-semibold">See all work</A>
        </header>
        <ul class="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface shadow-sm">
          <For each={rows()}>
            {(r) => (
              <li>
                <A
                  href={r.href}
                  class="grid min-h-13 grid-cols-[22px_minmax(0,1fr)_auto] items-center gap-3.5 px-4 py-2 transition-colors hover:bg-surface-2"
                >
                  <Show when={project(r.projectId)} fallback={<span />}>
                    {(p) => <ProjectTile project={p()} />}
                  </Show>
                  <Switch>
                    <Match when={r.kind === "issue" && r.issue}>
                      {(i) => (
                        <span class="flex min-w-0 items-center gap-2.5">
                          <StatusDot status={i().status} class="h-2 w-2 shrink-0" />
                          <span class="shrink-0 text-sm font-semibold tabular-nums text-muted">{i().key}</span>
                          <span class="truncate text-md font-medium">{i().title}</span>
                        </span>
                      )}
                    </Match>
                    <Match when={r.kind === "message" && r.message}>
                      {(m) => (
                        <span class="flex min-w-0 items-center gap-2.5">
                          <Face name={m().author.name} agent={m().author.kind === "agent"} size={22} />
                          <span class="shrink-0 text-md font-semibold">{m().author.name}</span>
                          <span class="truncate text-md text-muted">{messagePreview(m().body)}</span>
                        </span>
                      )}
                    </Match>
                  </Switch>
                  <span class="text-sm tabular-nums text-muted">{timeAgo(r.at)}</span>
                </A>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  );
}
