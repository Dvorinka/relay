import { For, Show, type JSX } from "solid-js";

// Structured intake/ops payloads — inbound-hook posts can carry
// service/state/level/… (stored on messages.meta) and render as cards
// instead of plain text. The shapes are intentionally open: Relay knows a
// few well-known keys and passes the rest through `fields` untouched.

export type OpsMeta = {
  kind?: string;
  service?: string;
  state?: string;
  latency_ms?: number;
  level?: string;
  env?: string;
  release?: string;
  url?: string;
  at?: string;
  fields?: Record<string, string>;
};

export function opsMetaOf(msg: { meta?: unknown }): OpsMeta | null {
  const m = msg.meta;
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  const meta = m as Record<string, unknown>;
  // a lone kind tag isn't a card, and `options` belongs to a question
  const keys = Object.keys(meta).filter((k) => k !== "kind" && k !== "options" && meta[k] != null);
  if (keys.length === 0) return null;
  return meta as OpsMeta;
}

type Tone = "ok" | "warn" | "bad" | "idle" | "neutral";

export function stateTone(state?: string): Tone {
  switch ((state ?? "").toLowerCase()) {
    case "up":
    case "ok":
    case "operational":
    case "healthy":
    case "resolved":
      return "ok";
    case "degraded":
    case "warn":
    case "warning":
      return "warn";
    case "down":
    case "outage":
    case "critical":
    case "crit":
    case "fatal":
      return "bad";
    case "maintenance":
      return "idle";
    default:
      return "neutral";
  }
}

export function levelTone(level?: string): Tone {
  switch ((level ?? "").toLowerCase()) {
    case "debug":
    case "trace":
      return "idle";
    case "info":
    case "notice":
      return "neutral";
    case "warn":
    case "warning":
      return "warn";
    case "error":
    case "fatal":
    case "crit":
      return "bad";
    default:
      return "neutral";
  }
}

// kind drives the card accent when no explicit state/level exists
function kindTone(kind?: string): Tone {
  switch ((kind ?? "").toLowerCase()) {
    case "status":
    case "uptime":
    case "metric":
      return "ok";
    case "error":
    case "incident":
    case "outage":
    case "alert":
    case "bug":
      return "bad";
    case "deploy":
    case "ci":
    case "release":
      return "idle";
    case "log":
      return "idle";
    default:
      return "neutral";
  }
}

export function opsTone(meta: OpsMeta): Tone {
  if (meta.state) return stateTone(meta.state);
  if (meta.level) return levelTone(meta.level);
  return kindTone(meta.kind);
}

const toneClasses: Record<Tone, { dot: string; pill: string }> = {
  ok: { dot: "bg-good", pill: "bg-good/15 text-good" },
  warn: { dot: "bg-warn", pill: "bg-warn/15 text-warn" },
  bad: { dot: "bg-bad", pill: "bg-bad/15 text-bad" },
  idle: { dot: "bg-info", pill: "bg-info/15 text-info" },
  neutral: { dot: "bg-faint", pill: "bg-surface-2 text-muted" },
};

export function opsDotCls(tone: Tone): string {
  return toneClasses[tone].dot;
}
// OpsBanner - the head of a report from other software: what it is about,
// what state it is in, then the details. The message body renders under it.
export function OpsBanner(props: { meta: OpsMeta }): JSX.Element {
  const tone = () => opsTone(props.meta);
  const fieldEntries = () =>
    Object.entries(props.meta.fields ?? {}).slice(0, 8);
  const state = () => props.meta.state ?? props.meta.level;
  const details = () =>
    [
      props.meta.latency_ms != null ? `${props.meta.latency_ms} ms` : "",
      props.meta.env ?? "",
      props.meta.release ?? "",
    ].filter(Boolean);
  return (
    <div>
      <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-base">
        <span class={`h-2.5 w-2.5 shrink-0 rounded-full ${toneClasses[tone()].dot}`} />
        <Show when={props.meta.service ?? props.meta.kind}>
          {(name) => <span class="text-md font-semibold">{name()}</span>}
        </Show>
        <Show when={state()}>
          {(s) => <span class={`rounded-full px-2 py-px font-medium ${toneClasses[tone()].pill}`}>{s()}</span>}
        </Show>
        <Show when={props.meta.service && props.meta.kind}>
          <span class="text-muted">{props.meta.kind}</span>
        </Show>
        <Show when={details().length > 0}>
          <span class="text-muted">{details().join(", ")}</span>
        </Show>
        <Show when={props.meta.url}>
          {(u) => (
            <a href={u()} target="_blank" rel="noopener noreferrer" class="link font-medium">
              Open the source
            </a>
          )}
        </Show>
      </div>
      <Show when={fieldEntries().length > 0}>
        <dl class="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-0.5 text-base">
          <For each={fieldEntries()}>
            {([k, v]) => (
              <>
                <dt class="text-muted">{k}</dt>
                <dd class="[overflow-wrap:anywhere]">{v}</dd>
              </>
            )}
          </For>
        </dl>
      </Show>
    </div>
  );
}
