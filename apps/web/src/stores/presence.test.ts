import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = {
  presence: vi.fn(),
  projectPresence: vi.fn(),
  setPresenceViewing: vi.fn(),
};
const subscribe = vi.fn();

vi.mock("../lib/api", () => ({ api }));
vi.mock("../lib/net", () => ({
  net: {
    isLocal: () => false,
  },
}));
vi.mock("../lib/events", () => ({
  subscribe,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(turns = 10) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

describe("presence store", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.clearAllMocks();
    api.presence.mockResolvedValue({ online: [] });
    subscribe.mockReturnValue(() => {});
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("serializes rapid viewing writes in route order", async () => {
    const writes: Array<ReturnType<typeof deferred<{ ok: boolean }>>> = [];
    api.setPresenceViewing.mockImplementation(() => {
      const d = deferred<{ ok: boolean }>();
      writes.push(d);
      return d.promise;
    });
    const presence = await import("./presence");

    presence.setPresenceTarget("p1", "c1");
    presence.clearPresenceTarget("p1", "c1");
    presence.setPresenceTarget("p1", "c2");
    await flush();

    expect(api.setPresenceViewing).toHaveBeenCalledTimes(1);
    expect(api.setPresenceViewing).toHaveBeenNthCalledWith(
      1,
      "p1",
      expect.any(String),
      "c1",
    );

    const first = writes[0];
    if (!first) throw new Error("first write was not queued");
    first.resolve({ ok: true });
    await flush();
    expect(api.setPresenceViewing).toHaveBeenCalledTimes(2);
    expect(api.setPresenceViewing).toHaveBeenNthCalledWith(
      2,
      "p1",
      expect.any(String),
      null,
    );

    const second = writes[1];
    if (!second) throw new Error("second write was not queued");
    second.resolve({ ok: true });
    await flush();
    expect(api.setPresenceViewing).toHaveBeenCalledTimes(3);
    expect(api.setPresenceViewing).toHaveBeenNthCalledWith(
      3,
      "p1",
      expect.any(String),
      "c2",
    );

    const third = writes[2];
    if (!third) throw new Error("third write was not queued");
    third.resolve({ ok: true });
    await flush();
    presence.clearPresenceTarget("p1", "c2");
  });

  it("discards a project snapshot made stale by a newer viewing write", async () => {
    let eventsHandler: ((e: {
      type: string;
      project_id: string;
      data?: Record<string, unknown>;
    }) => void) | undefined;
    subscribe.mockImplementation((h: typeof eventsHandler) => {
      eventsHandler = h;
      return () => {};
    });
    const snapshot = deferred<{ online: string[]; viewing: Record<string, string[]> }>();
    const write = deferred<{ ok: boolean }>();
    api.projectPresence.mockReturnValue(snapshot.promise);
    api.setPresenceViewing.mockReturnValue(write.promise);
    const presence = await import("./presence");

    presence.initPresence();
    eventsHandler?.({
      type: "presence.viewing",
      project_id: "p1",
      data: { user_id: "u1", conversation_ids: ["c-live"] },
    });
    expect(presence.viewingForUser("p1", "u1")).toEqual(["c-live"]);

    const refresh = presence.refreshProjectPresence("p1");
    await flush();
    expect(api.projectPresence).toHaveBeenCalledTimes(1);

    presence.setPresenceTarget("p1", "c-local");
    snapshot.resolve({ online: [], viewing: {} });
    await flush();
    await refresh;

    expect(presence.viewingForUser("p1", "u1")).toEqual(["c-live"]);
    write.resolve({ ok: true });
    await flush();
    presence.clearPresenceTarget("p1", "c-local");
  });
});
