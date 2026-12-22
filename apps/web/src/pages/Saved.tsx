// Saved: the personal "for later" tray — saved messages plus pending
// reminders. Both lists deep-link back into the conversation via ?msg=.
import { A } from "@solidjs/router";
import { createResource, For, onCleanup, Show, type JSX } from "solid-js";
import type { Reminder } from "@relay/api-client";
import { api } from "../lib/api";
import { subscribe } from "../lib/events";
import { timeAgo, timeUntil } from "../lib/time";
import { net } from "../lib/net";
import { messagePreview } from "../lib/text";
import { useProjects } from "../stores/projects";
import { savedItems, seedSaved, toggleSaved } from "../stores/saved";
import { Face, ProjectTile } from "../components/glyphs";
import { ClockIcon } from "../components/icons";
import { Empty, listClass, PageHead, pageClass, Spinner } from "../components/ui";

function fireLabel(r: Reminder): string {
  if (r.fired_at) return `Reminded you ${timeAgo(r.fired_at)}`;
  return `Reminds you ${timeUntil(r.fire_at)}`;
}

export default function Saved(): JSX.Element {
  seedSaved();
  const projects = useProjects();
  const [reminders, { refetch }] = createResource(async () => {
    try {
      return (await api.listReminders()).reminders;
    } catch {
      return [] as Reminder[];
    }
  });

  const pending = () => (reminders() ?? []).filter((r) => !r.fired_at);
  const fired = () => (reminders() ?? []).filter((r) => r.fired_at);

  // A fired reminder moves pending→fired live; reconnects reconcile too.
  // (The toast comes from notify.ts — this repaints the lists.)
  const unsub = subscribe((e) => {
    if (e.type === "reminder.fired" || e.type === "stream.resync") refetch();
  });
  onCleanup(unsub);

  async function cancel(id: string) {
    try {
      await api.deleteReminder(id);
    } catch {
      /* gone already */
    }
    refetch();
  }

  const nothing = () =>
    savedItems() !== null && savedItems()!.length === 0 && (reminders() ?? []).length === 0;

  return (
    <div class={pageClass}>
      <PageHead title="Saved" note="Messages you kept for later, and the ones you asked to be reminded about." />

      <Show when={savedItems() !== null || net.isLocal()} fallback={<div class="flex justify-center py-16"><Spinner /></div>}>
        <Show
          when={!nothing() && !net.isLocal()}
          fallback={
            <Empty
              title="Nothing saved yet"
              note={
                net.isLocal()
                  ? "Saving needs a server. It works once you connect one."
                  : "Open the actions on any message and pick the bookmark to keep it here or get a reminder."
              }
            />
          }
        >
          <Show when={(reminders() ?? []).length > 0}>
            <section class="mb-9">
              <h2 class="mb-2 text-lg font-semibold">Reminders</h2>
              <ul class={listClass}>
                <For each={[...pending(), ...fired()]}>
                  {(r) => (
                    <li class="flex items-center gap-1 pr-3 transition-colors hover:bg-hover">
                      <A href={`/app/p/${r.project_id}?msg=${r.message_id}`} class="flex min-w-0 flex-1 items-start gap-3.5 px-4 py-3.5">
                        <span
                          class={`mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-md ${
                            r.fired_at ? "bg-surface-2 text-faint" : "bg-fg text-bg"
                          }`}
                        >
                          <ClockIcon class="h-4.5 w-4.5" />
                        </span>
                        <span class="min-w-0">
                          <span class="line-clamp-2 text-md">{messagePreview(r.snippet) || "An attachment"}</span>
                          <span class="mt-0.5 block text-sm text-muted">
                            {r.author_name}. {fireLabel(r)}
                          </span>
                        </span>
                      </A>
                      <button
                        type="button"
                        aria-label={`Cancel the reminder about ${r.author_name}'s message`}
                        onClick={() => void cancel(r.id)}
                        class="h-9 shrink-0 rounded-md px-2.5 text-base font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
                      >
                        {r.fired_at ? "Clear" : "Cancel"}
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </section>
          </Show>

          <Show when={(savedItems() ?? []).length > 0}>
            <section>
              <h2 class="mb-2 text-lg font-semibold">Messages</h2>
              <ul class="grid gap-3 md:grid-cols-2">
                <For each={savedItems()}>
                  {(m) => (
                    <li class="flex flex-col rounded-xl bg-surface shadow-sm ring-1 ring-border transition-shadow hover:shadow-md">
                      <A href={`/app/p/${m.project_id}?msg=${m.id}`} class="flex-1 rounded-t-xl px-5 pb-3 pt-4">
                        <span class="flex items-center gap-2.5">
                          <Face name={m.author.name} agent={m.author.kind === "agent"} avatar={m.author.avatar_url} size={28} />
                          <span class="truncate text-md font-semibold">{m.author.name}</span>
                          <span class="ml-auto shrink-0 text-sm text-muted">{timeAgo(m.created_at)}</span>
                        </span>
                        <span class="mt-2.5 line-clamp-4 text-md leading-relaxed">
                          {messagePreview(m.body) || "An attachment"}
                        </span>
                      </A>
                      <div class="flex items-center gap-2 px-5 pb-3 text-sm text-muted">
                        <Show when={projects.projects()?.find((p) => p.id === m.project_id)}>
                          {(p) => <ProjectTile project={p()} size={18} />}
                        </Show>
                        <span class="min-w-0 flex-1 truncate">{m.project_name}</span>
                        <button
                          type="button"
                          onClick={() => void toggleSaved(m.id)}
                          class="-mr-2 h-8 rounded-md px-2 font-medium transition-colors hover:bg-hover hover:text-fg"
                        >
                          Remove
                        </button>
                      </div>
                    </li>
                  )}
                </For>
              </ul>
            </section>
          </Show>
        </Show>
      </Show>
    </div>
  );
}
