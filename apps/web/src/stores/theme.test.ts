import { beforeEach, describe, expect, it, vi } from "vitest";

function installDomStubs(prefersLight: boolean) {
  const store = new Map<string, string>();
  const listeners = new Set<() => void>();
  const classes = new Set<string>();
  const metaAttrs = new Map<string, string>();

  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal("document", {
    documentElement: {
      dataset: {} as Record<string, string>,
      classList: {
        toggle: (cls: string, force?: boolean) => {
          if (force) classes.add(cls);
          else classes.delete(cls);
        },
        contains: (cls: string) => classes.has(cls),
      },
    },
    querySelector: () => ({
      setAttribute: (k: string, v: string) => void metaAttrs.set(k, v),
    }),
  });
  let isLight = prefersLight;
  vi.stubGlobal("window", {
    matchMedia: (q: string) => ({
      get matches() {
        return q.includes("light") ? isLight : !isLight;
      },
      addEventListener: (_: string, cb: () => void) => listeners.add(cb),
      removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
    }),
  });
  return {
    store,
    classes,
    metaAttrs,
    setSystemLight(v: boolean) {
      isLight = v;
      for (const cb of listeners) cb();
    },
  };
}

describe("theme and density preferences", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("defaults to system theme and tracks OS changes live", async () => {
    const env = installDomStubs(true);
    const mod = await import("./theme");
    expect(mod.useTheme().themePref()).toBe("system");
    expect(mod.useTheme().theme()).toBe("light");
    expect(env.classes.has("dark")).toBe(false);

    env.setSystemLight(false);
    expect(mod.useTheme().theme()).toBe("dark");
    expect(env.classes.has("dark")).toBe(true);
    expect(env.metaAttrs.get("content")).toBe("#2b2c31");
  });

  it("persists explicit theme preference and ignores OS changes", async () => {
    const env = installDomStubs(false);
    const mod = await import("./theme");
    mod.setThemePref("light");
    expect(env.store.get("relay.theme")).toBe("light");
    expect(mod.useTheme().theme()).toBe("light");

    env.setSystemLight(false);
    expect(mod.useTheme().theme()).toBe("light");
  });

  it("persists compact density on document root", async () => {
    const env = installDomStubs(true);
    const mod = await import("./theme");
    expect(mod.useDensity().density()).toBe("comfortable");
    mod.setDensity("compact");
    expect(env.store.get("relay.density")).toBe("compact");
    expect(document.documentElement.dataset.density).toBe("compact");
  });
});
