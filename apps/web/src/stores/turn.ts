// "Your turn": everything that has stopped and is waiting on this person.
// Three real sources, one list - agent questions (request_input), agent
// reviews without a verdict, and unread mentions. The gap in the frame, the
// rail, the phone dock and the home page all read from here.
import type { Mention, OpenQuestion, PendingReviewItem } from "@relay/api-client";
import { createMemo, createRoot, createSignal } from "solid-js";
import { api } from "../lib/api";
import { subscribe } from "../lib/events";
import { messagePreview } from "../lib/text";

export type TurnItem = {
  id: string;
  projectId: string;
  since: string;
  who: { name: string; agent: boolean; avatar?: string | null };
  /** One line: what they need. */
  ask: string;
  href: string;
} & (
  | { kind: "question"; question: OpenQuestion }
  | { kind: "review"; review: PendingReviewItem }
  | { kind: "mention"; mention: Mention }
);

const [questions, setQuestions] = createSignal<OpenQuestion[]>([]);
const [reviews, setReviews] = createSignal<PendingReviewItem[]>([]);
const [mentions, setMentions] = createSignal<Mention[]>([]);
const [loaded, setLoaded] = createSignal(false);

const [me, setMe] = createSignal("");

/** The question without the leading @name that addressed it. */
export function questionText(body: string): string {
  const own = `@${me()}`.toLowerCase();
  if (me() && body.toLowerCase().startsWith(own)) return body.slice(own.length).trim();
  return body.replace(/^@\S+\s+/, "").trim();
}

type Place = {
  id: string;
  project_id: string;
  conversation_id: string;
  conversation_kind: string;
  issue_id?: string;
};

/** Where a message lives in the app. */
export function messageHref(m: Place): string {
  const base = `/app/p/${m.project_id}`;
  if (m.conversation_kind === "issue" && m.issue_id) return `${base}/i/${m.issue_id}`;
  if (m.conversation_kind === "thread") return `${base}?thread=${m.conversation_id}`;
  if (m.conversation_kind === "channel") return `${base}/c/${m.conversation_id}?msg=${m.id}`;
  return `${base}?msg=${m.id}`;
}

const items = createRoot(() =>
  createMemo<TurnItem[]>(() => {
    const open = new Set(questions().map((q) => q.id));
    const blocked: TurnItem[] = [
      ...questions().map((q) => ({
        kind: "question" as const,
        id: q.id,
        projectId: q.project_id,
        since: q.created_at,
        who: { name: q.agent.name, agent: true, avatar: q.agent.avatar_url },
        ask: messagePreview(questionText(q.body)),
        href: messageHref(q),
        question: q,
      })),
      ...reviews().map((r) => ({
        kind: "review" as const,
        id: r.id,
        projectId: r.project_id,
        since: r.created_at,
        who: { name: r.agent?.name ?? "Agent", agent: true, avatar: r.agent?.avatar_url },
        ask: r.title,
        href: `/app/p/${r.project_id}?view=reviews&review=${r.id}`,
        review: r,
      })),
    ];
    // Someone is stopped on the first two, longest wait first. Mentions
    // follow: they want an eye, not a decision.
    blocked.sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
    return [
      ...blocked,
      ...mentions()
        .filter((m) => !m.is_read && !open.has(m.id))
        .map((m) => ({
          kind: "mention" as const,
          id: m.id,
          projectId: m.project_id,
          since: m.created_at,
          who: { name: m.author.name, agent: m.author.kind === "agent", avatar: m.author.avatar },
          ask: messagePreview(m.body),
          href: messageHref(m),
          mention: m,
        })),
    ];
  }),
);

export function useTurn() {
  return { turn: items, turnLoaded: loaded };
}

export async function refreshTurn() {
  const [q, r, m] = await Promise.allSettled([api.myQuestions(), api.myReviews(), api.mentions()]);
  // A failed source keeps its last known rows; it must not close the gap.
  if (q.status === "fulfilled") setQuestions(q.value.questions);
  if (r.status === "fulfilled") setReviews(r.value.reviews);
  if (m.status === "fulfilled") setMentions(m.value.mentions);
  setLoaded(true);
}

/** Post the answer into the question's thread. The server clears the
 *  question and wakes the agent. */
export async function answerQuestion(q: OpenQuestion, body: string) {
  await api.postMessage(q.conversation_id, body, undefined, q.id);
  setQuestions((rows) => rows.filter((x) => x.id !== q.id));
}

export async function respondReview(
  id: string,
  status: "approved" | "changes_requested",
  note?: string,
) {
  await api.respondToReview(id, status, note);
  setReviews((rows) => rows.filter((x) => x.id !== id));
}

export async function dismissMention(m: Mention) {
  await api.markMessageRead(m.id);
  setMentions((rows) => rows.map((x) => (x.id === m.id ? { ...x, is_read: true } : x)));
}

let started = false;
/** Called once by the signed-in shell. */
export function initTurn(name: string) {
  setMe(name);
  void refreshTurn();
  if (started) return;
  started = true;
  let t: ReturnType<typeof setTimeout> | undefined;
  subscribe((e) => {
    if (
      e.type.startsWith("message.") ||
      e.type.startsWith("review.") ||
      e.type === "conversation.cleared" ||
      e.type === "stream.resync"
    ) {
      clearTimeout(t);
      t = setTimeout(() => void refreshTurn(), 400);
    }
  });
}
