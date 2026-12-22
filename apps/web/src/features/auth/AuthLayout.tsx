import type { JSX, ParentProps } from "solid-js";
import { For, Show } from "solid-js";
import { Baton, RelayMark, type BatonState } from "../../components/glyphs";
import { inputClass, primaryButtonClass } from "../../components/ui";
import { RequireAnon } from "./guards";

/**
 * First-run fork for shells that can run without a server (desktop, mobile,
 * cross-origin SPA): work locally, connect to a server, try the free hosted
 * instance, or self-host one. Without it the login form assumes a server
 * exists and the local path hides as a footnote - newcomers registered
 * accounts they never needed.
 */
export function AuthChoice(props: {
  onLocal: () => void;
  onServer: () => void;
  onFree: () => void;
}) {
  const choices = [
    {
      title: "On this device only",
      note: "Chats, issues and boards stay here and work offline. No account. You can move to a server later.",
      go: () => props.onLocal(),
    },
    {
      title: "With a Relay server",
      note: "You or your team already run one. Sign in and everything syncs between your devices.",
      go: () => props.onServer(),
    },
    {
      title: "On the free shared server",
      note: "Nothing to set up. Messages sync, but it does not keep file attachments.",
      go: () => props.onFree(),
    },
  ];
  return (
    <div>
      <ul class="flex flex-col gap-3">
        <For each={choices}>
          {(c) => (
            <li>
              <button
                type="button"
                onClick={() => c.go()}
                class="w-full rounded-xl bg-surface px-5 py-4 text-left shadow-sm ring-1 ring-border transition-shadow hover:shadow-md hover:ring-fg"
              >
                <span class="block font-display text-lg font-semibold">{c.title}</span>
                <span class="mt-0.5 block text-base text-muted">{c.note}</span>
              </button>
            </li>
          )}
        </For>
      </ul>
      <p class="mt-5 text-base text-muted">
        No server yet?{" "}
        <a
          href="https://github.com/Dvorinka/relay#quick-start"
          target="_blank"
          rel="noreferrer"
          class="link font-semibold"
        >
          Host your own
        </a>{" "}
        with one command.
      </p>
    </div>
  );
}

export const authInputClass = `${inputClass} h-12`;
export const authButtonClass = `${primaryButtonClass} h-12 w-full`;
export const authQuietClass =
  "h-12 w-full rounded-lg border border-border-hi bg-surface px-4 text-md font-semibold transition-colors hover:bg-surface-2";

export function AuthField(props: ParentProps<{ label: string }>) {
  return (
    <label class="block">
      <span class="mb-1.5 block text-base font-semibold">{props.label}</span>
      {props.children}
    </label>
  );
}

// The mark is also the app's status sign, so the door is where to learn it.
const LEGEND: { state: BatonState; title: string; note: string }[] = [
  { state: "working", title: "Dot inside", note: "An agent is working on it. Leave it alone." },
  { state: "yours", title: "Dot in the gap", note: "It stopped to ask you something. Your turn." },
  { state: "done", title: "Frame closed", note: "You answered, it finished. Nothing waits." },
];

/** The same frame as the app, before you are in it. */
export function AuthFrame(
  props: ParentProps<{ title: JSX.Element; note?: JSX.Element; footer?: JSX.Element }>,
) {
  return (
    <div class="frame">
      <div class="frame-body">
        <main class="canvas auth-canvas">
          <div class="mx-auto grid min-h-full max-w-[1180px] items-center gap-x-20 px-5 py-10 sm:px-12 lg:grid-cols-[minmax(0,1fr)_400px]">
            <section class="hidden lg:block" aria-labelledby="auth-legend">
              <h2 id="auth-legend" class="max-w-[13ch] font-display text-[clamp(42px,4.6vw,64px)] font-semibold leading-[1.02] tracking-[-0.025em]">
                Agents work until they need you
              </h2>
              <ul class="mt-12 flex flex-col gap-6">
                <For each={LEGEND}>
                  {(l) => (
                    <li class="flex items-center gap-5">
                      <Baton state={l.state} decorative class="h-14 w-14" />
                      <span>
                        <span class="block font-display text-lg font-semibold leading-snug">{l.title}</span>
                        <span class="block text-md text-muted">{l.note}</span>
                      </span>
                    </li>
                  )}
                </For>
              </ul>
            </section>
            <section class="mx-auto w-full max-w-[400px] self-center">
              <p class="mb-9 flex items-center gap-3 font-display text-xl font-semibold">
                <RelayMark class="h-9 w-9" />
                Relay
              </p>
              <h1 class="font-display text-2xl font-semibold leading-tight tracking-[-0.015em]">{props.title}</h1>
              <Show when={props.note}>
                <p class="mt-2 text-md text-muted">{props.note}</p>
              </Show>
              <div class="mt-7">{props.children}</div>
              <Show when={props.footer}>
                <p class="mt-7 text-md text-muted">{props.footer}</p>
              </Show>
            </section>
          </div>
        </main>
        <div class="gap" aria-hidden="true">
          <span class="gap-dot" />
        </div>
      </div>
    </div>
  );
}

/**
 * Layout for unauthenticated pages (login/register/forgot/reset). Includes
 * the anon guard so signed-in users never see these forms.
 */
export function AuthLayout(
  props: ParentProps<{ title: string; subtitle?: string; footer?: JSX.Element }>,
) {
  return (
    <RequireAnon>
      <AuthFrame title={props.title} note={props.subtitle} footer={props.footer}>
        {props.children}
      </AuthFrame>
    </RequireAnon>
  );
}
