import { Avatar } from "@ark-ui/solid";
import { createSignal, Show } from "solid-js";
import { mediaURL } from "../lib/net";
import { nameColorFor } from "../lib/namecolors";
import { initials } from "../lib/text";

// The two states of the mark (assets/brand/relay-mark.svg): a frame with a
// gap for the dot, and the same frame closed.
const OPEN =
  "M196 96V82a30 30 0 0 0-30-30H82a30 30 0 0 0-30 30v84a30 30 0 0 0 30 30h84a30 30 0 0 0 30-30v-6";
const CLOSED =
  "M166 52H82a30 30 0 0 0-30 30v84a30 30 0 0 0 30 30h84a30 30 0 0 0 30-30V82a30 30 0 0 0-30-30z";

/** The brand mark. `closed` when nothing is waiting on you. */
export function RelayMark(props: { class?: string; closed?: boolean }) {
  return (
    <svg
      viewBox="32 32 192 192"
      class={props.class}
      fill="none"
      stroke="currentColor"
      stroke-width="22"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <path d={props.closed ? CLOSED : OPEN} />
      <Show when={!props.closed}>
        <circle cx="196" cy="128" r="19" class="fill-turn" stroke="none" />
      </Show>
    </svg>
  );
}

export type BatonState = "yours" | "person" | "working" | "open" | "done";

const BATON_LABEL: Record<BatonState, string> = {
  yours: "Your turn",
  person: "With a teammate",
  working: "Being worked on",
  open: "Not started",
  done: "Done",
};

/** The mark as a status: where the dot sits says who holds the work.
 *  In the gap = handed over, inside = being worked on, closed = done. */
export function Baton(props: { state: BatonState; class?: string; decorative?: boolean }) {
  return (
    <svg
      viewBox="32 32 192 192"
      class={`shrink-0 ${props.class ?? "h-4.5 w-4.5"} ${
        props.state === "done" ? "text-good" : props.state === "open" ? "opacity-55" : ""
      }`}
      role={props.decorative ? undefined : "img"}
      aria-hidden={props.decorative ? "true" : undefined}
      aria-label={props.decorative ? undefined : BATON_LABEL[props.state]}
    >
      <path
        d={props.state === "done" ? CLOSED : OPEN}
        fill={props.state === "done" ? "currentColor" : "none"}
        stroke="currentColor"
        stroke-width="24"
        stroke-linecap="round"
      />
      <Show when={props.state === "done"}>
        <path
          d="M94 126l22 22 40-46"
          fill="none"
          stroke="var(--surface)"
          stroke-width="22"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </Show>
      <Show when={props.state === "yours" || props.state === "person"}>
        <circle
          cx="196"
          cy="128"
          r="25"
          class={props.state === "yours" ? "fill-turn" : "fill-current"}
        />
      </Show>
      <Show when={props.state === "working"}>
        <circle cx="124" cy="124" r="25" class="baton-pace fill-current" />
      </Show>
    </svg>
  );
}

// Dark enough for white initials in both themes.
const HUES = [
  "#0b7268", "#2f63d6", "#7445dd", "#b8245f",
  "#8f5b06", "#157a3c", "#c02f45", "#0f6a94",
] as const;

/** Stable colour for a name; a colour the person picked wins. */
export function hueFor(name: string): string {
  const custom = nameColorFor(name);
  if (custom) return custom;
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return HUES[h % HUES.length] ?? HUES[0];
}

/** People are circles. Agents are the open frame, so you can tell who wrote
 *  something without reading a badge. `waiting` puts the dot in the gap. */
export function Face(props: {
  name: string;
  agent?: boolean;
  avatar?: string | null;
  /** px */
  size?: number;
  waiting?: boolean;
  class?: string;
}) {
  const s = () => props.size ?? 32;
  const [broken, setBroken] = createSignal(false);
  const img = () => (broken() ? undefined : mediaURL(props.avatar ?? undefined));
  return (
    <Show
      when={props.agent}
      fallback={
        <Avatar.Root
          class={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full text-white ${props.class ?? ""}`}
          style={{
            width: `${s()}px`,
            height: `${s()}px`,
            "font-size": `${Math.max(7, Math.round(s() * 0.37))}px`,
            "background-color": hueFor(props.name),
          }}
        >
          <Avatar.Fallback class="font-semibold leading-none">
            {initials(props.name)}
          </Avatar.Fallback>
          <Avatar.Image src={mediaURL(props.avatar ?? undefined)} alt="" class="h-full w-full object-cover" />
        </Avatar.Root>
      }
    >
      <svg
        viewBox="36 36 184 176"
        width={s()}
        height={s()}
        class={`shrink-0 ${props.class ?? ""}`}
        aria-hidden="true"
      >
        <path d={CLOSED} fill="var(--surface)" />
        <Show
          when={img()}
          fallback={
            <text
              x="122"
              y="126"
              text-anchor="middle"
              dominant-baseline="central"
              fill="var(--fg)"
              style={{ "font-size": "64px", "font-weight": "650", "letter-spacing": "-.03em" }}
            >
              {initials(props.name)}
            </text>
          }
        >
          {(url) => (
            <foreignObject x="52" y="52" width="144" height="144">
              <img
                src={url()}
                alt=""
                onError={() => setBroken(true)}
                style={{ width: "144px", height: "144px", "object-fit": "cover", "border-radius": "30px" }}
              />
            </foreignObject>
          )}
        </Show>
        <path d={OPEN} fill="none" stroke="var(--fg)" stroke-width="16" stroke-linecap="round" />
        <Show when={props.waiting}>
          <circle cx="196" cy="128" r="21" class="fill-turn" />
        </Show>
      </svg>
    </Show>
  );
}

/** A project: its icon, or its first letter on its own colour. */
export function ProjectTile(props: {
  project: { name: string; color?: string | null; icon_url?: string | null };
  size?: number;
  class?: string;
}) {
  const s = () => props.size ?? 22;
  const box = () => ({
    width: `${s()}px`,
    height: `${s()}px`,
    "border-radius": `${Math.round(s() * 0.3)}px`,
  });
  return (
    <Show
      when={props.project.icon_url}
      fallback={
        <span
          aria-hidden="true"
          class={`inline-flex shrink-0 items-center justify-center font-display font-bold leading-none text-white ${props.class ?? ""}`}
          style={{
            ...box(),
            "font-size": `${Math.round(s() * 0.54)}px`,
            "background-color": tileColor(props.project),
          }}
        >
          {(props.project.name.trim()[0] ?? "?").toUpperCase()}
        </span>
      }
    >
      {(url) => (
        <img
          src={mediaURL(url())}
          alt=""
          class={`shrink-0 object-cover ${props.class ?? ""}`}
          style={box()}
        />
      )}
    </Show>
  );
}

/** Project colours are free picks; pull light ones down so the white letter
 *  stays readable. */
export function tileColor(p: { name: string; color?: string | null }): string {
  return `color-mix(in oklab, ${p.color || hueFor(p.name)} 78%, #101318)`;
}
