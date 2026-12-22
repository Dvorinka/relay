import { createSignal, onMount, Show } from "solid-js";
import { net } from "../lib/net";
import { XIcon } from "./icons";
import { bannerButton, bannerClass } from "./ServerBanner";

// Slim notice shown when the connected server is a limited hosted tier
// (RELAY_LIMITED): file attachments aren't stored there at all. Dismiss
// persists per host — the point is awareness once, not a permanent nag.
export function LimitedBanner() {
  const [limited, setLimited] = createSignal(false);
  const dismissKey = () => `relay.limitedDismissed.${net.serverUrl() || location.host}`;
  const [dismissed, setDismissed] = createSignal(
    localStorage.getItem(dismissKey()) === "1",
  );

  onMount(async () => {
    if (net.isLocal() || dismissed()) return;
    try {
      const r = await fetch(
        (net.serverUrl() || "") + "/api/health",
        { cache: "no-store" },
      );
      if (!r.ok) return;
      const body = (await r.json()) as {
        limited?: boolean;
        limits?: { uploads?: boolean };
      };
      setLimited(!!body.limited);
    } catch {
      /* unreachable — ServerBanner owns that case */
    }
  });

  function dismiss() {
    localStorage.setItem(dismissKey(), "1");
    setDismissed(true);
  }

  return (
    <Show when={limited() && !dismissed()}>
      <div class={bannerClass}>
        <span class="min-w-0 flex-1 text-muted">
          This free server does not store file attachments.{" "}
          <a
            href="https://github.com/Dvorinka/relay#quick-start"
            target="_blank"
            rel="noreferrer"
            class="text-fg underline underline-offset-4"
          >
            Run your own to send files
          </a>
        </span>
        <button type="button" aria-label="Dismiss" class={bannerButton} onClick={dismiss}>
          <XIcon class="h-3.5 w-3.5" />
        </button>
      </div>
    </Show>
  );
}
