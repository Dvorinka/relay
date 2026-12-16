// Presence: which users have an open /events stream right now, plus which
// conversations their live tabs are viewing. The server owns both states and
// broadcasts transitions; viewing is project-scoped because conversation ids
// must not leak across workspace boundaries. Local mode has no stream, so
// online state is unknown and the rail intentionally stays neutral.
import { createSignal } from "solid-js";
import { api } from "../lib/api";
import { net } from "../lib/net";
import { subscribe, type RelayEvent } from "../lib/events";

const [onlineIds, setOnlineIds] = createSignal<Set<string>>(new Set());
const [loaded, setLoaded] = createSignal(false);
// project id -> user id -> conversation ids. Arrays because one person can
// genuinely have two tabs on two conversations in the same project.
const [viewing, setViewing] = createSignal<Record<string, Record<string, string[]>>>({});
let inited = false;

function makeViewerId(): string {
  const fallback = `viewer-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    const key = "relay.presence.viewer";
    const existing = globalThis.sessionStorage?.getItem(key);
    if (existing) return existing;
    const id = globalThis.crypto?.randomUUID?.() ?? fallback;
    globalThis.sessionStorage?.setItem(key, id);
    return id;
  } catch {
    return fallback;
  }
}

// sessionStorage keeps identity across a reload in the same tab, so the next
// heartbeat overwrites that tab's stale target instead of orphaning it for
// the server TTL.
const viewerId = makeViewerId();
let target: { projectId: string; conversationId: string } | undefined;
let heartbeat: ReturnType<typeof setInterval> | undefined;
// Presence writes for one tab must not overtake each other: a clear landing
// after the next set would erase the new target until the next heartbeat.
// Snapshots carry no server version, so writeSeq also lets a stale GET that
// started before a write discard itself instead of rolling the rail back.
let writeChain: Promise<void> = Promise.resolve();
let writesPending = 0;
let writeSeq = 0;
let snapshotSeq = 0;

function queuePresenceWrite(
  projectId: string,
  conversationId: string | null,
): Promise<boolean> {
  writeSeq++;
  writesPending++;
  const run = writeChain
    .then(async () => {
      try {
        await api.setPresenceViewing(projectId, viewerId, conversationId);
        return true;
      } catch {
        return false;
      }
    })
    .finally(() => {
      writesPending--;
    });
  writeChain = run.then(() => undefined);
  return run;
}

function loadOnline() {
  if (net.isLocal()) {
    setLoaded(true);
    return;
  }
  api
    .presence()
    .then((r) => {
      setOnlineIds(new Set(r.online));
      setLoaded(true);
    })
    .catch(() => {
      // Unknown is not offline — keep rows neutral until a snapshot lands.
    });
}

export function initPresence() {
  if (inited) return;
  inited = true;
  loadOnline();
  subscribe((e: RelayEvent) => {
    if (e.type === "presence.update") {
      const userID = e.data?.user_id;
      const online = e.data?.online;
      if (typeof userID !== "string" || typeof online !== "boolean") return;
      setOnlineIds((s) => {
        const next = new Set(s);
        if (online) next.add(userID);
        else next.delete(userID);
        return next;
      });
      return;
    }
    if (e.type === "presence.viewing") {
      const userID = e.data?.user_id;
      if (typeof userID !== "string" || !e.project_id) return;
      const ids = Array.isArray(e.data?.conversation_ids)
        ? e.data.conversation_ids.filter((x): x is string => typeof x === "string")
        : [];
      const projectID = e.project_id;
      setViewing((state) => {
        const project = { ...state[projectID] };
        if (ids.length) project[userID] = ids;
        else delete project[userID];
        return { ...state, [projectID]: project };
      });
      return;
    }
    // A reconnect may have missed both presence frames and heartbeat POSTs.
    // Reconcile the project snapshot and reassert this tab's current target.
    if (e.type === "stream.resync") {
      if (target) postTarget(true, true);
    }
  });
}

export function presenceLoaded(): boolean {
  return loaded();
}

export function isOnline(userId: string | undefined): boolean {
  return !!userId && onlineIds().has(userId);
}

export function projectViewing(
  projectId: string | undefined,
): Record<string, string[]> {
  return (projectId && viewing()[projectId]) || {};
}

export function viewingForUser(
  projectId: string | undefined,
  userId: string | undefined,
): string[] {
  return (userId && projectViewing(projectId)[userId]) || [];
}

export async function refreshProjectPresence(projectId: string) {
  if (net.isLocal()) return;
  // The app shell subscribes before login, so the boot-time /me/presence
  // request can 401. Retrying when an authenticated project surface mounts
  // keeps offline state truthful without watching session internals here.
  loadOnline();
  const request = ++snapshotSeq;
  const writesAtStart = writeSeq;
  await writeChain;
  try {
    const r = await api.projectPresence(projectId);
    if (request !== snapshotSeq || writesAtStart !== writeSeq) return;
    setViewing((state) => ({
      ...state,
      [projectId]: r.viewing ?? {},
    }));
  } catch {
    // Presence is progressive enhancement; the rail works without it.
  }
}

function postTarget(force = false, refreshAfter = false) {
  if (!target || net.isLocal()) return;
  if (!force && writesPending > 0) return;
  const current = target;
  void queuePresenceWrite(current.projectId, current.conversationId).then(
    (ok) => {
      if (!ok || !refreshAfter || target !== current) return;
      void refreshProjectPresence(current.projectId);
    },
  );
}

// setPresenceTarget is called by the one conversation route currently on
// screen. The server expires state after 45s; 15s gives two lost heartbeats
// of slack without turning presence into meaningful traffic.
export function setPresenceTarget(projectId: string, conversationId: string) {
  target = { projectId, conversationId };
  if (!heartbeat) {
    heartbeat = setInterval(postTarget, 15_000);
  }
  postTarget(true, true);
}

export function clearPresenceTarget(projectId: string, conversationId: string) {
  // Route cleanup can run after the next route already asserted its target.
  // Only clear the exact target this caller owned.
  if (
    !target ||
    target.projectId !== projectId ||
    target.conversationId !== conversationId
  ) {
    return;
  }
  target = undefined;
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = undefined;
  }
  if (!net.isLocal()) {
    void queuePresenceWrite(projectId, null);
  }
}
