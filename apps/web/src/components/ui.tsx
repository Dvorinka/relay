import { Dialog } from "@ark-ui/solid";
import {
  createEffect,
  createSignal,
  For,
  onCleanup,
  Show,
  type JSX,
  type ParentProps,
} from "solid-js";
import { Portal } from "solid-js/web";
import { SearchIcon } from "./icons";

export const inputClass =
  "w-full rounded-md border border-border-hi bg-surface px-3 py-2 text-base text-fg outline-none transition-colors placeholder:text-faint focus:border-fg";

const button =
  "inline-flex h-9 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md px-3.5 text-base font-semibold transition-[background-color,opacity,scale] active:scale-[.98] disabled:pointer-events-none disabled:opacity-45";

/** The main action of a screen: ink. */
export const primaryButtonClass = `${button} bg-fg text-bg hover:opacity-85`;
/** Everything next to it. */
export const secondaryButtonClass = `${button} border border-border-hi bg-surface hover:bg-surface-2`;
/** Cyan: this press hands the work back. Only for answers and approvals. */
export const turnButtonClass = `${button} bg-turn text-turn-on hover:opacity-85`;

/** Page title row. Every top-level page starts with one. */
export function PageHead(props: ParentProps<{ title: JSX.Element; note?: JSX.Element }>) {
  return (
    <header class="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div class="min-w-0">
        <h1 class="text-2xl font-semibold leading-tight tracking-[-0.025em] max-sm:text-[27px]">
          {props.title}
        </h1>
        <Show when={props.note}>
          <p class="mt-1.5 max-w-[68ch] text-md text-muted">{props.note}</p>
        </Show>
      </div>
      <Show when={props.children}>
        <div class="flex flex-wrap items-center gap-2">{props.children}</div>
      </Show>
    </header>
  );
}

/** The column every page sits in, clear of the gap on the right edge. */
export const pageClass = "mx-auto w-full max-w-[1120px] px-4 pb-16 pt-7 sm:px-11 sm:pt-10";
/** A list of rows. */
export const listClass =
  "divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface shadow-sm";

export function SearchField(props: {
  value: string;
  onInput: (v: string) => void;
  label: string;
  class?: string;
}) {
  return (
    <div class={`relative ${props.class ?? "w-full sm:w-64"}`}>
      <SearchIcon class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" />
      <input
        type="search"
        value={props.value}
        onInput={(e) => props.onInput(e.currentTarget.value)}
        placeholder={props.label}
        aria-label={props.label}
        class={`${inputClass} !pl-9`}
      />
    </div>
  );
}

/** Nothing here yet: say what will be, and offer the way there. */
export function Empty(props: ParentProps<{ title: string; note?: JSX.Element }>) {
  return (
    <div class="grid justify-items-center gap-2 px-6 py-16 text-center">
      <h2 class="text-lg font-semibold">{props.title}</h2>
      <Show when={props.note}>
        <p class="max-w-[52ch] text-md text-muted">{props.note}</p>
      </Show>
      <Show when={props.children}>
        <div class="mt-3 flex flex-wrap justify-center gap-2">{props.children}</div>
      </Show>
    </div>
  );
}

/** One choice out of a few, all visible. */
export function Segmented<T extends string>(props: {
  value: T;
  onChange: (v: T) => void;
  options: readonly { value: T; label: string; count?: number }[];
  label: string;
  class?: string;
}) {
  return (
    <div
      role="group"
      aria-label={props.label}
      class={`inline-flex max-w-full gap-0.5 overflow-x-auto rounded-lg bg-surface-2 p-[3px] [scrollbar-width:none] ${props.class ?? ""}`}
    >
      <For each={props.options}>
        {(o) => (
          <button
            type="button"
            aria-pressed={props.value === o.value}
            onClick={() => props.onChange(o.value)}
            class={`h-8 shrink-0 whitespace-nowrap rounded-[11px] px-3 text-base font-medium transition-colors ${
              props.value === o.value
                ? "bg-surface text-fg shadow-sm dark:bg-border-hi"
                : "text-muted hover:text-fg"
            }`}
          >
            {o.label}
            <Show when={o.count}>
              <span class="ml-1.5 text-sm tabular-nums text-faint">{o.count}</span>
            </Show>
          </button>
        )}
      </For>
    </div>
  );
}

export function Field(props: ParentProps<{ label: string }>) {
  return (
    <label class="block">
      <span class="mb-1.5 block text-base font-medium">{props.label}</span>
      {props.children}
    </label>
  );
}

export function FormError(props: { message: string | null }) {
  return (
    <Show when={props.message}>
      {(msg) => <p class="text-base text-bad">{msg()}</p>}
    </Show>
  );
}

// Curated swatches for projects, lanes and names. The brand cyan is left out:
// in this app it means "waiting on you".
const COLOR_SWATCHES = [
  "#2563eb", "#0284c7", "#3b82f6", "#6366f1", "#8b5cf6", "#a855f7",
  "#d946ef", "#db2777", "#f43f5e", "#ef4444", "#f97316", "#ca8a04",
  "#eab308", "#84cc16", "#16a34a", "#0d9488", "#a16207", "#64748b",
] as const;

export const DEFAULT_COLOR = "#2563eb";

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

// ColorField replaces <input type="color"> - a themed swatch grid plus a hex
// field in a small popover. Fully custom; no native color widget anywhere.
export function ColorField(props: {
  value: string;
  onPick: (hex: string) => void;
  label?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = createSignal(false);
  const [hex, setHex] = createSignal(props.value || DEFAULT_COLOR);
  let rootEl: HTMLDivElement | undefined;

  createEffect(() => setHex(props.value || DEFAULT_COLOR));
  createEffect(() => {
    if (!open()) return;
    const onDown = (e: PointerEvent) => {
      if (rootEl && !rootEl.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    onCleanup(() => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    });
  });

  const pick = (v: string) => {
    props.onPick(v);
    setHex(v);
  };
  const commitHex = () => {
    const v = hex().trim().toLowerCase();
    if (HEX_RE.test(v)) {
      pick(v);
      setOpen(false);
    }
  };

  return (
    <div class="relative" ref={(el) => (rootEl = el)}>
      <button
        type="button"
        disabled={props.disabled}
        aria-label={props.label ?? "Pick a color"}
        title={props.label ?? "Pick a color"}
        onClick={() => setOpen((v) => !v)}
        class="h-8 w-9 shrink-0 cursor-pointer rounded-md border border-border p-0.5 transition-colors hover:border-border-hi disabled:opacity-50"
      >
        <span
          class="block h-full w-full rounded-[5px]"
          style={{ "background-color": props.value || DEFAULT_COLOR }}
        />
      </button>
      <Show when={open()}>
        <div class="absolute left-0 top-full z-40 mt-1.5 w-[196px] rounded-xl border border-border bg-surface p-2.5 shadow-xl">
          <div class="grid grid-cols-6 gap-1.5">
            <For each={COLOR_SWATCHES}>
              {(c) => (
                <button
                  type="button"
                  aria-label={c}
                  onClick={() => {
                    pick(c);
                    setOpen(false);
                  }}
                  class={`h-6 w-6 rounded-md border transition-transform hover:scale-110 ${
                    c === props.value
                      ? "border-fg ring-1 ring-fg"
                      : "border-transparent"
                  }`}
                  style={{ "background-color": c }}
                />
              )}
            </For>
          </div>
          <div class="mt-2 flex items-center gap-1.5">
            <input
              type="text"
              value={hex()}
              onInput={(e) => setHex(e.currentTarget.value)}
              onKeyDown={(e) => e.key === "Enter" && commitHex()}
              placeholder="#rrggbb"
              maxlength={7}
              aria-label="Hex color"
              class={`${inputClass} font-mono`}
            />
            <button
              type="button"
              onClick={commitHex}
              disabled={!HEX_RE.test(hex().trim())}
              class="inline-flex h-8 shrink-0 items-center rounded-md border border-border px-2 text-sm text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
            >
              Set
            </button>
          </div>
        </div>
      </Show>
    </div>
  );
}

// ConfirmDialog is the app's single confirmation surface - every destructive
// or irreversible click funnels here instead of window.confirm.
export function ConfirmDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  body?: JSX.Element | string;
  confirmLabel?: string;
  pending?: boolean;
  danger?: boolean;
  onConfirm: () => void;
}) {
  return (
    <Dialog.Root
      open={props.open}
      onOpenChange={(d) => props.onOpenChange(d.open)}
    >
      <Portal>
        <Dialog.Backdrop class="fixed inset-0 z-[75] bg-black/50" />
        <Dialog.Positioner class="fixed inset-0 z-[75] flex items-center justify-center p-4">
          <Dialog.Content class="w-full max-w-sm rounded-xl border border-border bg-surface p-5 shadow-xl">
            <Dialog.Title class="font-display text-lg font-semibold">
              {props.title}
            </Dialog.Title>
            <Show when={props.body !== undefined}>
              <Dialog.Description class="mt-1.5 text-base text-muted">
                {props.body}
              </Dialog.Description>
            </Show>
            <div class="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => props.onOpenChange(false)}
                class={secondaryButtonClass}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={props.pending}
                onClick={props.onConfirm}
                class={`${primaryButtonClass} ${
                  props.danger === false
                    ? ""
                    : "!bg-bad !text-bg"
                }`}
              >
                {props.confirmLabel ?? "Confirm"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

// Tip is the app's custom tooltip — themed card on hover/focus, never the
// browser's native title popup. Rendered in a portal so `overflow-hidden`
// rows can't clip it. Wrap a focusable element; it still needs aria-label.
export function Tip(props: {
  text: string;
  hint?: string;
  side?: "top" | "bottom";
  class?: string;
  children: JSX.Element;
}) {
  const [pos, setPos] = createSignal<{ x: number; y: number } | null>(null);
  let trigger: HTMLSpanElement | undefined;
  const above = () => props.side !== "bottom";
  const open = () => {
    if (!trigger) return;
    const r = trigger.getBoundingClientRect();
    setPos({
      x: r.left + r.width / 2,
      y: above() ? r.top : r.bottom,
    });
  };
  const close = () => setPos(null);
  return (
    <span
      ref={(el) => (trigger = el)}
      class={`inline-flex ${props.class ?? ""}`}
      onMouseEnter={open}
      onMouseLeave={close}
      onFocusIn={open}
      onFocusOut={close}
    >
      {props.children}
      <Show when={pos()}>
        {(p) => (
          <Portal>
            <span
              role="tooltip"
              style={{
                left: `${p().x}px`,
                top: `${p().y}px`,
                transform: above()
                  ? "translate(-50%, calc(-100% - 6px))"
                  : "translate(-50%, 6px)",
              }}
              class="pointer-events-none fixed z-[70] w-max max-w-60 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-left shadow-lg"
            >
              <span class="block whitespace-nowrap text-sm font-medium text-fg">
                {props.text}
              </span>
              <Show when={props.hint}>
                <span class="mt-0.5 block whitespace-normal text-xs leading-snug text-muted">
                  {props.hint}
                </span>
              </Show>
            </span>
          </Portal>
        )}
      </Show>
    </span>
  );
}

export function Spinner(props: { class?: string }) {
  return (
    <div
      class={`animate-spin rounded-full border-2 border-border-hi border-t-fg ${props.class ?? "h-5 w-5"}`}
      role="status"
      aria-label="Loading"
    />
  );
}

export function FullPageSpinner() {
  return (
    <div class="flex h-full min-h-0 flex-1 items-center justify-center">
      <Spinner />
    </div>
  );
}

export function SubmitButton(
  props: JSX.ButtonHTMLAttributes<HTMLButtonElement> & { pending?: boolean },
) {
  const { pending, class: className, ...rest } = props;
  return (
    <button
      type="submit"
      {...rest}
      disabled={props.disabled || pending}
      class={`${primaryButtonClass} ${className ?? ""}`}
    />
  );
}

// ImageURLField is the "paste a link, we fetch it" alternative to a file
// picker on every avatar/icon surface — the server downloads, validates and
// stores the image, so the user never touches a file manager.
export function ImageURLField(props: {
  onSubmit: (url: string) => Promise<unknown> | unknown;
  placeholder?: string;
}) {
  const [url, setUrl] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const submit = async () => {
    const u = url().trim();
    if (!u || busy()) return;
    setBusy(true);
    setErr("");
    try {
      await props.onSubmit(u);
      setUrl("");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "could not set image");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <div class="flex gap-1.5">
        <input
          type="url"
          value={url()}
          onInput={(e) => setUrl(e.currentTarget.value)}
          onKeyDown={(e) => e.key === "Enter" && void submit()}
          placeholder={props.placeholder ?? "https://example.com/icon.png"}
          aria-label="Image URL"
          class={`${inputClass} flex-1`}
        />
        <button
          type="button"
          onClick={() => void submit()}
          disabled={busy() || !url().trim()}
          class={primaryButtonClass}
        >
          Set
        </button>
      </div>
      <Show when={err()}>
        {(msg) => <p class="mt-1 text-sm text-bad">{msg()}</p>}
      </Show>
    </div>
  );
}
