import { A } from "@solidjs/router";
import { createResource, createSignal, onCleanup, Show } from "solid-js";
import { useWaiting } from "../features/agents/AgentsSection";
import { api } from "../lib/api";
import { timeAgo } from "../lib/time";
import { Baton, Face } from "./glyphs";
import { XIcon } from "./icons";
import { secondaryButtonClass, Spinner } from "./ui";

// A small profile card: opens instead of navigating to the profile
// page when a mention chip or a member row is clicked. The full profile page
// stays reachable through the "Open profile" link.

type Target = { id: string; kind: string } | null;

const [target, setTarget] = createSignal<Target>(null);

export function openProfile(id: string, kind: string) {
  setTarget({ id, kind });
}

export function ProfileModalHost() {
  const onOpen = (e: Event) => {
    const d = (e as CustomEvent).detail as { id?: string; kind?: string };
    if (d?.id && d.kind) setTarget({ id: d.id, kind: d.kind });
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") setTarget(null);
  };
  window.addEventListener("relay:open-profile", onOpen);
  window.addEventListener("keydown", onKey);
  onCleanup(() => {
    window.removeEventListener("relay:open-profile", onOpen);
    window.removeEventListener("keydown", onKey);
  });
  return (
    <Show when={target()} keyed>
      {(t) => <ProfileModal id={t.id} kind={t.kind} onClose={() => setTarget(null)} />}
    </Show>
  );
}

function ProfileModal(props: { id: string; kind: string; onClose: () => void }) {
  const [user] = createResource(
    () => (props.kind === "agent" ? null : props.id),
    (id) => api.userProfile(id),
  );
  const [agent] = createResource(
    () => (props.kind === "agent" ? props.id : null),
    (id) => api.getAgent(id),
  );
  const loading = () =>
    props.kind === "agent" ? !agent.latest : !user.latest;
  const href = () =>
    props.kind === "agent" ? `/app/ag/${props.id}` : `/app/u/${props.id}`;

  const waitingFor = useWaiting();
  const waiting = () => (props.kind === "agent" ? waitingFor(props.id) : []);
  const name = () => (props.kind === "agent" ? agent.latest?.agent.name : user.latest?.user.name) ?? "";
  const failed = () => !!(props.kind === "agent" ? agent.error : user.error);

  return (
    <div class="fixed inset-0 z-50 grid place-items-center p-4">
      <button type="button" aria-label="Close" class="absolute inset-0 bg-black/50" onClick={props.onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={name() || "Profile"}
        class="relative w-[min(380px,94vw)] rounded-2xl bg-surface p-6 shadow-2xl ring-1 ring-border"
      >
        <button
          type="button"
          ref={(el) => requestAnimationFrame(() => el.focus())}
          onClick={props.onClose}
          aria-label="Close"
          class="absolute right-3 top-3 grid h-9 w-9 place-items-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <XIcon class="h-4 w-4" />
        </button>
        <Show
          when={!failed()}
          fallback={<p class="py-6 text-center text-md text-muted">This profile did not load.</p>}
        >
          <Show when={!loading()} fallback={<div class="flex justify-center py-10"><Spinner /></div>}>
            <Face
              name={name()}
              agent={props.kind === "agent"}
              avatar={
                props.kind === "agent"
                  ? agent.latest?.agent.avatar_url
                  : user.latest?.user.avatar_key
                    ? `/api/files/${user.latest!.user.avatar_key}`
                    : null
              }
              size={72}
              waiting={waiting().length > 0}
            />
            <h2 class="mt-4 truncate font-display text-xl font-semibold leading-tight">{name()}</h2>
            <Show
              when={agent.latest?.agent}
              fallback={
                <p class="mt-1 text-md text-muted">
                  {user.latest?.workspaces
                    ?.map((w) => (w.role === "member" ? w.name : `${w.name} (${w.role})`))
                    .join(", ")}
                </p>
              }
            >
              {(a) => (
                <>
                  <p class="text-md text-muted">
                    @{a().slug}, {a().last_seen_at ? `seen ${timeAgo(a().last_seen_at!)}` : "has not connected yet"}
                  </p>
                  <Show when={a().description}>
                    <p class="mt-2 text-md">{a().description}</p>
                  </Show>
                </>
              )}
            </Show>
            <Show when={waiting()[0]}>
              {(t) => (
                <A
                  href={t().href}
                  onClick={props.onClose}
                  class="mt-4 flex items-center gap-3 rounded-lg px-3.5 py-3 ring-2 ring-turn transition-colors hover:bg-hover"
                >
                  <Baton state="yours" decorative class="h-6 w-6" />
                  <span class="line-clamp-2 min-w-0 text-md font-semibold">{t().ask}</span>
                </A>
              )}
            </Show>
          </Show>
        </Show>
        <A href={href()} onClick={props.onClose} class={`${secondaryButtonClass} mt-5 w-full`}>
          Open profile
        </A>
      </div>
    </div>
  );
}

// Re-export the event helper for surfaces that can't use markdown chips
// (member rows, author names): same card, direct call.
export { openProfile as openProfileCard };
