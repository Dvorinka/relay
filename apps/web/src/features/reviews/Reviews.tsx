// Reviews renders structured agent work reports ("whiteboard" reviews).
// Design inspired by devdotfast/whiteboard (MIT): a fixed-schema review
// card - summary, per-file changes, autonomous decisions, required human
// actions - that a user approves or sends back with a note.
import type { AgentReview, Project } from "@relay/api-client";
import { A, useSearchParams } from "@solidjs/router";
import {
  createResource,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
  type JSX,
} from "solid-js";
import { Baton, Face, type BatonState } from "../../components/glyphs";
import { ChevronDownIcon, ExternalLinkIcon } from "../../components/icons";
import {
  inputClass,
  PageHead,
  secondaryButtonClass,
  Segmented,
  Spinner,
  turnButtonClass,
} from "../../components/ui";
import { api } from "../../lib/api";
import { subscribe } from "../../lib/events";
import { Markdown } from "../../lib/markdown";
import { timeAgo } from "../../lib/time";
import { respondReview, useTurn } from "../../stores/turn";
import { SceneView } from "../briefs/SceneView";

type ReviewFile = {
  path: string;
  status?: string;
  additions?: number;
  deletions?: number;
  note?: string;
  patch?: string;
};
type ReviewDecision = { decision: string; rationale?: string };
type ReviewAction = { kind?: string; label: string; detail?: string };
type ReviewLink = { label: string; url: string };
// Scenes are Excalidraw-compatible: {title, scene:{elements:[...]}} — the
// same shape briefs carry, rendered by the shared SceneView.
type ReviewScene = {
  title?: string;
  scene?: Record<string, unknown>;
};

const FILE_FALLBACK = { letter: "M", cls: "text-warn" };

const STATUS: Record<string, { label: string; baton: BatonState; cls: string }> = {
  pending: { label: "Waiting for a verdict", baton: "person", cls: "text-fg" },
  approved: { label: "Approved", baton: "done", cls: "text-good" },
  changes_requested: { label: "Changes requested", baton: "working", cls: "text-bad" },
  superseded: { label: "Replaced by a newer one", baton: "open", cls: "text-muted" },
};

const ACTION_KIND: Record<string, string> = {
  env: "Environment",
  secret: "Secret",
  ci: "CI",
  deploy: "Deploy",
  migration: "Migration",
  config: "Config",
};

const FILE_STATUS: Record<string, { letter: string; cls: string }> = {
  added: { letter: "A", cls: "text-good" },
  modified: { letter: "M", cls: "text-warn" },
  deleted: { letter: "D", cls: "text-bad" },
  renamed: { letter: "R", cls: "text-info" },
};

/** Review status as the mark plus words - also used on the issue page. */
export function ReviewStatus(props: { status?: string | null; yours?: boolean }) {
  const st = () => STATUS[props.status ?? "pending"] ?? STATUS.pending!;
  return (
    <span class={`inline-flex items-center gap-1.5 text-base font-medium ${st().cls}`}>
      <Baton state={props.yours ? "yours" : st().baton} decorative class="h-4.5 w-4.5" />
      {props.yours ? "Waiting on you" : st().label}
    </span>
  );
}

function Section(props: { title: JSX.Element; children: JSX.Element }) {
  return (
    <section class="mt-7">
      <h3 class="mb-2 text-md font-semibold">{props.title}</h3>
      {props.children}
    </section>
  );
}

function DiffBar(props: { add: number; del: number }) {
  const total = () => Math.max(props.add + props.del, 1);
  return (
    <span class="inline-flex h-2 w-16 overflow-hidden rounded-full bg-hover">
      <span
        class="bg-good"
        style={{ width: `${(props.add / total()) * 100}%` }}
      />
      <span
        class="bg-bad"
        style={{ width: `${(props.del / total()) * 100}%` }}
      />
    </span>
  );
}

function SceneCard(props: { scene: ReviewScene }) {
  return (
    <figure class="overflow-hidden rounded-md border border-border bg-bg">
      <Show when={props.scene.title}>
        <figcaption class="border-b border-border px-3 py-1.5 text-sm font-medium text-muted">
          {props.scene.title}
        </figcaption>
      </Show>
      <SceneView scene={props.scene.scene ?? {}} />
    </figure>
  );
}

// A GitHub PR link in a review points at a pull we can render in-app —
// route it into the project's pulls view instead of bouncing to github.com.
const GITHUB_PR_URL = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/;

function ReviewCard(props: {
  review: AgentReview;
  onResponded: () => void;
  projectId: string;
  /** Opened from a link to this one review. */
  marked?: boolean;
}) {
  const { turn } = useTurn();
  const yours = () => r().status === "pending" && turn().some((t) => t.id === r().id);
  const [expanded, setExpanded] = createSignal(
    props.review.status === "pending" || !!props.marked,
  );
  onMount(() => {
    if (props.marked) document.getElementById(`review-${props.review.id}`)?.scrollIntoView({ block: "start" });
  });
  const r = () => props.review;
  const files = () => (r().files ?? []) as ReviewFile[];
  const decisions = () => (r().decisions ?? []) as ReviewDecision[];
  const actions = () => (r().actions ?? []) as ReviewAction[];
  const links = () => (r().links ?? []) as ReviewLink[];
  const scenes = () => ((r() as { scenes?: ReviewScene[] }).scenes ?? []);
  const [open, setOpen] = createSignal<string | null>(null);
  const [note, setNote] = createSignal("");
  const [busy, setBusy] = createSignal<"" | "approved" | "changes_requested">("");
  const [err, setErr] = createSignal("");

  const totals = () =>
    files().reduce(
      (t, f) => ({
        add: t.add + (f.additions ?? 0),
        del: t.del + (f.deletions ?? 0),
      }),
      { add: 0, del: 0 },
    );

  const respond = async (status: "approved" | "changes_requested") => {
    if (busy() || (status === "changes_requested" && !note().trim())) return;
    setBusy(status);
    setErr("");
    try {
      await respondReview(r().id, status, note().trim() || undefined);
      props.onResponded();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "That did not go through. Try again.");
    } finally {
      setBusy("");
    }
  };

  return (
    <article
      id={`review-${r().id}`}
      class={`scroll-mt-4 rounded-2xl bg-surface shadow-sm ring-1 ${props.marked ? "ring-2 ring-turn" : "ring-border"}`}
    >
      <button
        type="button"
        aria-expanded={expanded()}
        onClick={() => setExpanded((v) => !v)}
        class="flex w-full flex-wrap items-center gap-x-3.5 gap-y-2 rounded-2xl px-5 py-4 text-left sm:px-6"
      >
        <Face name={r().agent?.name ?? "?"} agent avatar={r().agent?.avatar_url} size={38} waiting={yours()} />
        <span class="min-w-0 flex-1 basis-56">
          <span class="block font-display text-lg font-semibold leading-snug tracking-[-0.01em]">{r().title}</span>
          <span class="block text-sm text-muted">
            {r().agent?.name} finished {timeAgo(r().created_at)}
            {r().issue?.key ? `, for ${r().issue!.key}` : ""}
          </span>
        </span>
        <ReviewStatus status={r().status} yours={yours()} />
      </button>

      <Show when={expanded()}>
        <div class="grid gap-x-9 gap-y-6 border-t border-border px-5 pb-6 pt-5 sm:px-6 xl:grid-cols-[minmax(0,1fr)_300px]">
          <div class="min-w-0">
            <Markdown body={r().summary} class="max-w-[72ch]" />

            <Show when={scenes().length > 0}>
              <Section title={scenes().length === 1 ? "Diagram" : "Diagrams"}>
                <div class="space-y-3">
                  <For each={scenes()}>{(s) => <SceneCard scene={s} />}</For>
                </div>
              </Section>
            </Show>

            <Show when={files().length > 0}>
              <Section
                title={
                  <>
                    {files().length} {files().length === 1 ? "file" : "files"}{" "}
                    <span class="ml-1.5 font-sans text-base font-normal tabular-nums">
                      <span class="text-good">+{totals().add}</span>{" "}
                      <span class="text-bad">-{totals().del}</span>
                    </span>
                  </>
                }
              >
                <ul class="divide-y divide-border overflow-hidden rounded-lg border border-border">
                  <For each={files()}>
                    {(f) => {
                      const fs = () => FILE_STATUS[f.status ?? "modified"] ?? FILE_FALLBACK;
                      const shown = () => open() === f.path;
                      const head = (
                        <>
                          <span class={`w-3.5 shrink-0 text-center font-mono text-sm font-semibold ${fs().cls}`} title={f.status}>
                            {fs().letter}
                          </span>
                          <span class="min-w-0 flex-1">
                            <span class="block truncate font-mono text-sm">{f.path}</span>
                            <Show when={f.note}>
                              <span class="block text-sm text-muted">{f.note}</span>
                            </Show>
                          </span>
                          <span class="shrink-0 text-sm tabular-nums">
                            <span class="text-good">+{f.additions ?? 0}</span>{" "}
                            <span class="text-bad">-{f.deletions ?? 0}</span>
                          </span>
                          <span class="max-sm:hidden">
                            <DiffBar add={f.additions ?? 0} del={f.deletions ?? 0} />
                          </span>
                          <ChevronDownIcon
                            class={`h-3.5 w-3.5 shrink-0 text-faint transition-transform ${f.patch ? "" : "invisible"} ${shown() ? "" : "-rotate-90"}`}
                          />
                        </>
                      );
                      return (
                        <li>
                          <Show when={f.patch} fallback={<div class="flex items-center gap-3 px-3.5 py-2.5">{head}</div>}>
                            <button
                              type="button"
                              aria-expanded={shown()}
                              aria-label={`${shown() ? "Hide" : "Show"} the changes in ${f.path}`}
                              onClick={() => setOpen(shown() ? null : f.path)}
                              class="flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-hover"
                            >
                              {head}
                            </button>
                            <Show when={shown()}>
                              <Patch text={f.patch!} />
                            </Show>
                          </Show>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Section>
            </Show>

            <Show when={decisions().length > 0}>
              <Section title="Decided without asking">
                <ul class="space-y-3">
                  <For each={decisions()}>
                    {(d) => (
                      <li class="text-md">
                        <p class="font-medium">{d.decision}</p>
                        <Show when={d.rationale}>
                          <p class="text-muted">{d.rationale}</p>
                        </Show>
                      </li>
                    )}
                  </For>
                </ul>
              </Section>
            </Show>

            <Show when={r().verify}>
              <Section title="How to check it">
                <Markdown body={r().verify} class="max-w-[72ch]" />
              </Section>
            </Show>

            <Show when={links().length > 0}>
              <Section title="Links">
                <div class="flex flex-wrap gap-2">
                  <For each={links()}>
                    {(l) => {
                      const pr = GITHUB_PR_URL.exec(l.url);
                      return pr ? (
                        <A href={`/app/p/${props.projectId}?view=pulls&pr=${pr[1]}:${pr[2]}`} class={secondaryButtonClass}>
                          {l.label} {pr[1]}#{pr[2]}
                        </A>
                      ) : (
                        <a href={l.url} target="_blank" rel="noreferrer" class={`${secondaryButtonClass} gap-1.5`}>
                          {l.label}
                          <ExternalLinkIcon class="h-3.5 w-3.5 text-faint" />
                        </a>
                      );
                    }}
                  </For>
                </div>
              </Section>
            </Show>
          </div>

          <div class="flex flex-col gap-5 self-start max-xl:row-start-1 xl:sticky xl:top-4">
            <Show when={actions().length > 0}>
              <section class="rounded-lg bg-surface-2 px-4 py-3.5">
                <h3 class="text-md font-semibold">You also need to</h3>
                <ul class="mt-1.5 space-y-2.5">
                  <For each={actions()}>
                    {(a) => (
                      <li class="text-base">
                        <p class="font-medium">{a.label}</p>
                        <p class="text-muted">
                          {ACTION_KIND[a.kind ?? ""] ? `${ACTION_KIND[a.kind!]}. ` : ""}
                          {a.detail}
                        </p>
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            </Show>
            <Switch>
              <Match when={r().status === "pending"}>
                <form
                  class="rounded-lg bg-turn-soft p-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void respond("changes_requested");
                  }}
                >
                  <h3 class="text-md font-semibold">Your verdict</h3>
                  <button
                    type="button"
                    disabled={busy() !== ""}
                    onClick={() => void respond("approved")}
                    class={`${turnButtonClass} mt-3 !h-10 w-full`}
                  >
                    {busy() === "approved" ? "Approving" : "Approve"}
                  </button>
                  <label class="mt-4 block text-base font-medium" for={`note-${r().id}`}>
                    Or say what should change
                  </label>
                  <textarea
                    id={`note-${r().id}`}
                    value={note()}
                    onInput={(e) => setNote(e.currentTarget.value)}
                    rows={3}
                    class={`${inputClass} mt-1.5 resize-y`}
                  />
                  <button
                    type="submit"
                    disabled={busy() !== "" || !note().trim()}
                    class={`${secondaryButtonClass} mt-2 !h-10 w-full`}
                  >
                    {busy() === "changes_requested" ? "Sending" : "Request changes"}
                  </button>
                  <Show when={err()}>
                    <p role="alert" class="mt-2 text-sm font-medium text-bad">{err()}</p>
                  </Show>
                </form>
              </Match>
              <Match when={r().responder}>
                {(res) => (
                  <section class="flex items-start gap-2.5">
                    <Face name={res().name ?? "?"} avatar={res().avatar_url} size={28} />
                    <div class="min-w-0 text-base">
                      <p>
                        <span class="font-semibold">{res().name}</span>{" "}
                        <span class="text-muted">
                          {r().status === "approved" ? "approved" : "asked for changes"}{" "}
                          {r().responded_at ? timeAgo(r().responded_at as string) : ""}
                        </span>
                      </p>
                      <Show when={r().response}>
                        <p class="mt-1 whitespace-pre-wrap text-muted">{r().response}</p>
                      </Show>
                    </div>
                  </section>
                )}
              </Match>
            </Switch>
            <Show when={r().issue}>
              {(i) => (
                <A href={`/app/p/${r().project_id}/i/${i().id}`} class="link self-start text-base font-semibold">
                  Open {i().key}
                </A>
              )}
            </Show>
          </div>
        </div>
      </Show>
    </article>
  );
}

/** A unified diff, coloured by line. */
function Patch(props: { text: string }) {
  return (
    <pre class="max-h-96 overflow-auto border-t border-border bg-bg py-2 font-mono text-sm leading-relaxed">
      <For each={props.text.split("\n")}>
        {(l) => (
          <div
            class={`w-max min-w-full px-3.5 ${
              l.startsWith("+")
                ? "bg-good/10 text-good"
                : l.startsWith("-")
                  ? "bg-bad/10 text-bad"
                  : l.startsWith("@@")
                    ? "text-faint"
                    : ""
            }`}
          >
            {l || " "}
          </div>
        )}
      </For>
    </pre>
  );
}

const FILTERS = [
  { value: "", label: "All" },
  { value: "pending", label: "Waiting" },
  { value: "approved", label: "Approved" },
  { value: "changes_requested", label: "Sent back" },
  { value: "superseded", label: "Replaced" },
];

export function Reviews(props: { project: Project }) {
  const [search] = useSearchParams();
  const [filter, setFilter] = createSignal("");
  const [data, { refetch }] = createResource(
    () => [props.project.id, filter()] as const,
    async ([id, status]) => api.listReviews(id, status || undefined),
  );

  const unsub = subscribe((e) => {
    if (e.type === "stream.resync") {
      refetch();
      return;
    }
    if (e.project_id !== props.project.id) return;
    if (e.type === "review.created" || e.type === "review.responded") refetch();
  });
  onCleanup(unsub);

  return (
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-5xl px-4 py-7 sm:px-6">
        <Show when={data()} fallback={<div class="flex justify-center py-16"><Spinner /></div>}>
          {(d) => (
            <>
              <PageHead
                title="Reviews"
                note="Agents hand their finished work in here. Approve it, or send it back with a note."
              >
                <Segmented label="Which reviews" value={filter()} onChange={setFilter} options={FILTERS} />
              </PageHead>
              <div class="space-y-4">
                <For
                  each={[...d().reviews].sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"))}
                  fallback={
                    <div class="grid justify-items-center gap-2 px-6 py-14 text-center">
                      <Baton state="done" decorative class="mb-2 h-14 w-14 !text-border-hi" />
                      <h3 class="text-lg font-semibold">{filter() ? "None of these" : "No reviews yet"}</h3>
                      <Show when={!filter()}>
                        <p class="max-w-[52ch] text-md text-muted">
                          When an agent finishes, it reports what changed, what it decided on its own, and what you
                          need to do before the change ships.
                        </p>
                      </Show>
                    </div>
                  }
                >
                  {(r) => (
                    <ReviewCard
                      review={r}
                      onResponded={refetch}
                      projectId={props.project.id}
                      marked={search.review === r.id}
                    />
                  )}
                </For>
              </div>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}
