import type { Project } from "@relay/api-client";
import { createMemo, For, Show } from "solid-js";
import { Empty, Spinner } from "../../components/ui";
import { EntryRow, feedClass, useFeed, type CalEntry } from "./Calendar";

// The calendar's feed as a list, newest day first. One project on its board
// page, all of them on Work.
export function TimelineFeed(props: { project?: Project; projects?: Project[] }) {
  const feed = useFeed(() => props.projects ?? (props.project ? [props.project] : []));

  const days = createMemo(() => {
    const m = new Map<string, CalEntry[]>();
    for (const e of feed.entries()) m.set(e.day, [...(m.get(e.day) ?? []), e]);
    return [...m.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  });

  const todayKey = new Date().toISOString().slice(0, 10);
  const yesterdayKey = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  const dayName = (d: string) =>
    d === todayKey
      ? "Today"
      : d === yesterdayKey
        ? "Yesterday"
        : new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: "long" });
  const date = (d: string) =>
    new Date(`${d}T12:00:00`).toLocaleDateString(undefined, {
      month: "long",
      day: "numeric",
      year: d.slice(0, 4) === todayKey.slice(0, 4) ? undefined : "numeric",
    });

  return (
    <div class={feedClass}>
      <div class="mb-6 flex flex-wrap items-center gap-x-3 gap-y-2.5">{feed.filters()}</div>
      <Show when={feed.ready()} fallback={<div class="flex justify-center py-16"><Spinner /></div>}>
        <Show when={days().length > 0} fallback={<Empty title="Nothing here" note="New issues, reviews and commits show up day by day." />}>
          <For each={days()}>
            {([day, list]) => (
              <section class="grid gap-x-8 gap-y-2 border-t border-border py-5 first:border-t-0 first:pt-0 md:grid-cols-[150px_minmax(0,1fr)]">
                <h2 class="px-3 md:px-0 md:pt-1.5">
                  <span class="block font-display text-lg font-semibold leading-tight">{dayName(day)}</span>
                  <span class="block text-base font-normal text-muted">{date(day)}</span>
                </h2>
                <ul>
                  <For each={list}>
                    {(e) => (
                      <li>
                        <EntryRow entry={e} showProject={props.projects !== undefined} />
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            )}
          </For>
        </Show>
      </Show>
    </div>
  );
}
