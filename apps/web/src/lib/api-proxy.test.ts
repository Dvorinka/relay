import { describe, expect, it, vi } from "vitest";

// The proxy reads local mode at module load; Node has no DOM storage.
vi.stubGlobal("localStorage", {
  getItem: (key: string) => (key === "relay.local" ? "1" : null),
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
});
const { api } = await import("./api");

describe("api local-mode fallback", () => {
  it("rejects unsupported server-only calls instead of throwing synchronously", async () => {
    const recovered = await api.workspacePulls("w1").catch(() => null);
    expect(recovered).toBeNull();
    await expect(api.workspacePulls("w1")).rejects.toThrow(
      /needs a server/,
    );
  });
});
