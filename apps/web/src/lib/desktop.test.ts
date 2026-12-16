import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopWindowMode, isDesktop } from "./desktop";

describe("desktopWindowMode", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads the shell window mode as JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ fullscreen: true, always_on_top: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(desktopWindowMode()).resolves.toEqual({
      fullscreen: true,
      always_on_top: false,
    });
  });

  it("fails soft on shells predating the endpoint", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<!doctype html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      ),
    );
    await expect(desktopWindowMode()).resolves.toBeNull();
  });
});

describe("isDesktop", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("detects the Linux/macOS wails:// shell before bindings inject", () => {
    vi.stubGlobal("window", {
      location: { hostname: "wails", protocol: "wails:" },
    });
    expect(isDesktop()).toBe(true);
  });
});
