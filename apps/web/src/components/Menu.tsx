import { createEffect, createSignal, onCleanup, Show, type JSX } from "solid-js";
import { ChevronDownIcon } from "./icons";
import { secondaryButtonClass } from "./ui";

/** A labelled button with a list of labelled actions under it. Clicking a
 *  MenuItem closes it; anything else inside stays open. */
export function Menu(props: {
  label: JSX.Element;
  ariaLabel?: string;
  align?: "left" | "right";
  buttonClass?: string;
  width?: string;
  bare?: boolean;
  children: JSX.Element;
}) {
  const [open, setOpen] = createSignal(false);
  let el: HTMLDivElement | undefined;
  createEffect(() => {
    if (!open()) return;
    const down = (e: PointerEvent) => {
      if (el && !el.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
      el?.querySelector("button")?.focus();
    };
    window.addEventListener("pointerdown", down);
    window.addEventListener("keydown", key, true);
    onCleanup(() => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("keydown", key, true);
    });
  });
  return (
    <div class="relative shrink-0" ref={(node) => (el = node)}>
      <button
        type="button"
        aria-label={props.ariaLabel}
        aria-expanded={open()}
        onClick={() => setOpen((v) => !v)}
        class={props.buttonClass ?? `${secondaryButtonClass} gap-1.5`}
      >
        {props.label}
        <Show when={!props.bare}>
          <ChevronDownIcon class="h-3.5 w-3.5 text-faint" />
        </Show>
      </button>
      <Show when={open()}>
        <div
          onClick={(e) => {
            if ((e.target as HTMLElement).closest("[data-menu-item]")) setOpen(false);
          }}
          class={`absolute top-full z-50 mt-1.5 rounded-lg border border-border bg-surface p-1 shadow-xl ${
            props.align === "left" ? "left-0" : "right-0"
          } ${props.width ?? "w-60"}`}
        >
          {props.children}
        </div>
      </Show>
    </div>
  );
}

export function MenuItem(props: {
  icon?: (p: { class?: string }) => JSX.Element;
  onClick: () => void;
  danger?: boolean;
  /** Keep the menu open, e.g. for an on/off row. */
  stay?: boolean;
  pressed?: boolean;
  note?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <button
      type="button"
      data-menu-item={props.stay ? undefined : ""}
      aria-pressed={props.pressed}
      onClick={() => props.onClick()}
      class={`flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left text-base transition-colors hover:bg-hover ${
        props.danger ? "text-bad" : "text-fg"
      }`}
    >
      <Show when={props.icon}>
        {(I) => {
          const Icon = I();
          return <Icon class={`mt-0.5 h-4 w-4 shrink-0 ${props.danger ? "" : "text-faint"}`} />;
        }}
      </Show>
      <span class="min-w-0 flex-1">
        {props.children}
        <Show when={props.note}>
          <span class="block text-sm text-muted">{props.note}</span>
        </Show>
      </span>
      <Show when={props.pressed !== undefined}>
        <Toggle on={props.pressed!} />
      </Show>
    </button>
  );
}

/** The look of a switch; the button around it carries the state. */
export function Toggle(props: { on: boolean }) {
  return (
    <span
      aria-hidden="true"
      class={`mt-0.5 flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${props.on ? "bg-fg" : "bg-border-hi"}`}
    >
      <span class={`h-4 w-4 rounded-full bg-surface transition-transform ${props.on ? "translate-x-4" : ""}`} />
    </span>
  );
}
