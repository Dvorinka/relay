import { createSignal, Show, type JSX, type ParentProps } from "solid-js";
import { copyText } from "../lib/clipboard";
import { Toggle } from "./Menu";
import { mediaURL } from "../lib/net";
import { DownloadIcon } from "./icons";
import { ImageURLField, listClass, secondaryButtonClass } from "./ui";

// The kit both settings screens are made of: what a setting is on the left,
// the setting itself on the right.

export function SettingsSection(props: ParentProps<{ title: string; note?: JSX.Element }>) {
  return (
    <section class="grid gap-x-12 gap-y-4 border-t border-border py-9 first:border-t-0 first:pt-2 lg:grid-cols-[230px_minmax(0,1fr)]">
      <div>
        <h2 class="text-lg font-semibold">{props.title}</h2>
        <Show when={props.note}>
          <p class="mt-1 max-w-[60ch] text-base text-muted">{props.note}</p>
        </Show>
      </div>
      <div class="flex min-w-0 flex-col gap-5">{props.children}</div>
    </section>
  );
}

/** Rows of settings that belong together. */
export function SettingsCard(props: ParentProps) {
  return <div class={listClass.replace("overflow-hidden ", "")}>{props.children}</div>;
}

export function SettingRow(props: ParentProps<{ title: JSX.Element; note?: JSX.Element }>) {
  return (
    <div class="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3.5">
      <div class="min-w-[min(100%,15rem)] flex-1">
        <p class="text-md font-medium">{props.title}</p>
        <Show when={props.note}>
          <p class="text-base text-muted">{props.note}</p>
        </Show>
      </div>
      <Show when={props.children}>
        <div class="flex max-w-full flex-wrap items-center gap-2">{props.children}</div>
      </Show>
    </div>
  );
}

export function SwitchRow(props: {
  title: string;
  note?: JSX.Element;
  on: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.on}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.on)}
      class="flex w-full items-center gap-6 px-4 py-3.5 text-left transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-hover disabled:opacity-50"
    >
      <span class="min-w-0 flex-1">
        <span class="block text-md font-medium">{props.title}</span>
        <Show when={props.note}>
          <span class="block text-base text-muted">{props.note}</span>
        </Show>
      </span>
      <Toggle on={props.on} />
    </button>
  );
}

/** A value to take elsewhere. `once` marks one that is never shown again. */
export function CopyValue(props: { value: string; label: string; once?: boolean }) {
  const [copied, setCopied] = createSignal(false);
  return (
    <div class={props.once ? "rounded-xl bg-sunken px-4 py-3.5" : ""}>
      <Show when={props.once}>
        <p class="mb-2 text-md font-semibold">
          {props.label}
          <span class="block text-base font-normal text-muted">You will not see it again, so store it now.</span>
        </p>
      </Show>
      <div class="flex items-center gap-2">
        <code class="min-w-0 flex-1 select-all break-all rounded-md bg-surface-2 px-3 py-2 font-mono text-sm">
          {props.value}
        </code>
        <button
          type="button"
          aria-label={`Copy ${props.label.toLowerCase()}`}
          onClick={async () => {
            if (await copyText(props.value)) {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }
          }}
          class={secondaryButtonClass}
        >
          {copied() ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

export const iconButtonClass =
  "grid h-9 w-9 shrink-0 place-items-center rounded-md text-faint transition-colors hover:bg-hover hover:text-fg";

const IMAGE_TYPES =
  "image/png,image/jpeg,image/gif,image/webp,image/avif,image/bmp,image/x-icon";

// One picture, three ways: from a file, from a link, and back out again.
export function PictureRow(props: {
  /** More buttons, before the usual ones. */
  children?: JSX.Element;
  title: string;
  note?: string;
  tile: JSX.Element;
  url?: string | null;
  file: string;
  canEdit: boolean;
  onFile: (f: File) => Promise<unknown>;
  onUrl?: (url: string) => Promise<unknown>;
}) {
  const [error, setError] = createSignal<string | null>(null);
  const [linking, setLinking] = createSignal(false);
  return (
    <div>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3.5">
        {props.tile}
        <div class="min-w-[min(100%,9rem)] flex-1">
          <p class="truncate text-md font-medium">{props.title}</p>
          <p class="truncate text-base text-muted">{props.note}</p>
        </div>
        <Show when={props.url}>
          {(url) => (
            <a
              href={url().startsWith("blob:") ? url() : mediaURL(`${url()}?download=1`)}
              download={props.file}
              aria-label="Download picture"
              title="Download picture"
              class={iconButtonClass}
            >
              <DownloadIcon class="h-4 w-4" />
            </a>
          )}
        </Show>
        {props.children}
        <Show when={props.canEdit}>
          <Show when={props.onUrl}>
            <button type="button" class={secondaryButtonClass} aria-expanded={linking()} onClick={() => setLinking((v) => !v)}>
              From a link
            </button>
          </Show>
          <label class={`${secondaryButtonClass} relative cursor-pointer focus-within:outline-2`}>
            <input
              type="file"
              accept={IMAGE_TYPES}
              class="sr-only"
              onChange={async (e) => {
                const input = e.currentTarget;
                const f = input.files?.[0];
                if (!f) return;
                setError(null);
                try {
                  await props.onFile(f);
                } catch (err) {
                  setError(err instanceof Error && err.message ? err.message : "The picture did not upload. Try again.");
                }
                input.value = "";
              }}
            />
            Upload a picture
          </label>
        </Show>
      </div>
      <Show when={linking() && props.onUrl}>
        {(send) => (
          <div class="px-4 pb-4">
            <ImageURLField
              placeholder="https://example.com/picture.png"
              onSubmit={async (u) => {
                await send()(u);
                setLinking(false);
              }}
            />
          </div>
        )}
      </Show>
      <Show when={error()}>
        <p class="px-4 pb-3 text-base text-bad">{error()}</p>
      </Show>
    </div>
  );
}
