import type { AvailableRepo } from "@relay/api-client";
import { createSignal, For, onCleanup, Show } from "solid-js";
import { timeAgo } from "../lib/time";
import { providerLabel, ProviderMark } from "../features/github/GitHub";
import { ChevronDownIcon } from "./icons";
import { inputClass } from "./ui";

// RepoPicker: searchable dropdown for choosing a GitHub/GitLab/Bitbucket
// repository - sorted most-recent-push first.
export function RepoPicker(props: {
  repos: AvailableRepo[];
  value: string; // "" or a repo's full_name
  onPick: (repo: AvailableRepo | null) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = createSignal(false);
  const [q, setQ] = createSignal("");
  let rootEl: HTMLDivElement | undefined;

  const multiProvider = () => new Set(props.repos.map((r) => r.provider ?? "github")).size > 1;
  const repoKey = (r: AvailableRepo) => `${r.provider ?? "github"}:${r.full_name}`;
  const selected = () =>
    props.repos.find((r) => repoKey(r) === props.value || r.full_name === props.value);
  const filtered = () => {
    const needle = q().trim().toLowerCase();
    const list = [...props.repos].sort((a, b) =>
      (b.pushed_at ?? "").localeCompare(a.pushed_at ?? ""),
    );
    if (!needle) return list;
    return list.filter(
      (r) =>
        r.full_name.toLowerCase().includes(needle) ||
        (r.provider ?? "github").toLowerCase().includes(needle) ||
        (r.description ?? "").toLowerCase().includes(needle),
    );
  };

  const onDocClick = (e: MouseEvent) => {
    if (rootEl && !rootEl.contains(e.target as Node)) setOpen(false);
  };
  const onDocKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") setOpen(false);
  };
  const watch = (on: boolean) => {
    if (on) {
      document.addEventListener("mousedown", onDocClick);
      document.addEventListener("keydown", onDocKey);
    } else {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onDocKey);
    }
  };
  onCleanup(() => watch(false));

  return (
    <div
      ref={(el) => {
        rootEl = el;
      }}
      class="relative"
    >
      <button
        type="button"
        disabled={props.disabled}
        onClick={() => {
          const next = !open();
          setOpen(next);
          setQ("");
          watch(next);
        }}
        aria-haspopup="listbox"
        aria-expanded={open()}
        class={`${inputClass} flex items-center gap-2 text-left disabled:opacity-60`}
      >
        <Show
          when={selected()}
          fallback={
            <span class="flex-1 truncate text-muted/70">
              {props.placeholder ?? "Pick a repository"}
            </span>
          }
        >
          {(r) => (
            <>
              <RepoAvatar repo={r()} class="h-4 w-4" />
              <span class="min-w-0 flex-1 truncate text-md">
                {r().full_name}
              </span>
              <Show when={multiProvider()}>
                <span class="flex shrink-0 items-center gap-1 text-xs text-muted">
                  <ProviderMark provider={r().provider} class="h-3.5 w-3.5" />
                  {providerLabel(r().provider)}
                </span>
              </Show>
              <Show when={r().private}>
                <span class="text-base text-muted">
                  Private
                </span>
              </Show>
            </>
          )}
        </Show>
        <ChevronDownIcon class="h-3.5 w-3.5 shrink-0 text-faint" />
      </button>
      <Show when={open()}>
        <div class="absolute z-30 mt-1 w-full min-w-72 overflow-hidden rounded-lg border border-border bg-surface shadow-xl">
          <div class="border-b border-border p-1.5">
            <input
              ref={(el) => el.focus()}
              type="text"
              value={q()}
              onInput={(e) => setQ(e.currentTarget.value)}
              placeholder="Find a repository"
              aria-label="Search repositories"
              class={`${inputClass} !py-1 text-sm`}
            />
          </div>
          <div class="max-h-64 overflow-y-auto py-1" role="listbox">
            <Show
              when={filtered().length > 0}
              fallback={
                <p class="px-3 py-2 text-sm text-muted">
                  Nothing matches
                </p>
              }
            >
              <For each={filtered()}>
                {(r) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={repoKey(r) === props.value || r.full_name === props.value}
                    onClick={() => {
                      props.onPick(r);
                      setOpen(false);
                      watch(false);
                    }}
                    class="flex w-full items-start gap-2 px-3 py-2 text-left transition-colors hover:bg-hover"
                  >
                    <RepoAvatar repo={r} class="mt-0.5 h-4 w-4" />
                    <span class="min-w-0 flex-1">
                      <span class="flex items-center gap-1.5">
                        <span class="truncate text-md font-medium text-fg">
                          {r.full_name}
                        </span>
                        <Show when={multiProvider()}>
                          <span class="inline-flex shrink-0 items-center gap-1 rounded border border-border px-1 text-xs text-muted">
                            <ProviderMark provider={r.provider} class="h-3 w-3" />
                            {providerLabel(r.provider)}
                          </span>
                        </Show>
                        <Show when={r.private}>
                          <span class="shrink-0 text-base text-muted">
                            Private
                          </span>
                        </Show>
                      </span>
                      <Show when={r.description}>
                        <span class="block truncate text-base text-muted">
                          {r.description}
                        </span>
                      </Show>
                    </span>
                    <Show when={r.pushed_at}>
                      {(t) => (
                        <span class="shrink-0 pt-0.5 text-base text-muted">
                          {timeAgo(t())}
                        </span>
                      )}
                    </Show>
                  </button>
                )}
              </For>
            </Show>
          </div>
        </div>
      </Show>
    </div>
  );
}

function RepoAvatar(props: { repo: AvailableRepo; class?: string }) {
  return (
    <Show
      when={props.repo.owner_avatar}
      fallback={
        <span
          class={`${props.class ?? "h-4 w-4"} flex shrink-0 items-center justify-center rounded bg-hover text-xs font-semibold text-muted`}
        >
          {props.repo.owner.slice(0, 2)}
        </span>
      }
    >
      {(url) => (
        <img
          src={url()}
          alt=""
          class={`${props.class ?? "h-4 w-4"} shrink-0 rounded`}
          loading="lazy"
        />
      )}
    </Show>
  );
}
