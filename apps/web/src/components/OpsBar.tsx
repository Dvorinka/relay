import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import type { OpsSummary } from "@relay/api-client";
import { api } from "../lib/api";
import { subscribe } from "../lib/events";
import { opsDotCls, stateTone } from "./OpsCard";
import { secondaryButtonClass } from "./ui";
import { timeAgo } from "../lib/time";

// OpsBar — the control-center strip atop an intake_mode="ops" channel:
// live service states (worst first) and a 30-day uptime strip. Refetches when a meta post lands in this channel.

type Day = { date?: string; worst?: string; events?: number };
type Service = {
  service?: string;
  state?: string;
  latency_ms?: number;
  env?: string;
  at?: string;
  message_id?: string;
};

function dayTone(d: Day): string {
  const w = (d.worst ?? "no_data").toLowerCase();
  if (w === "no_data") return "bg-border-hi/60";
  return opsDotCls(stateTone(w));
}

export function OpsBar(props: {
  conversationId: string;
  projectId: string;
  onSetup?: () => void;
}) {
  const [tick, setTick] = createSignal(0);
  const unsub = subscribe((e) => {
    if (
      e.type === "message.created" &&
      e.data?.conversation_id === props.conversationId
    ) {
      // meta posts shift the board; plain chatter doesn't
      const msg = e.data.message as { meta?: unknown } | undefined;
      if (msg?.meta) setTick((t) => t + 1);
    }
    if (e.type === "stream.resync") setTick((t) => t + 1);
  });
  onCleanup(unsub);
  const [summary] = createResource(
    () => [props.conversationId, tick()] as const,
    ([id]) => api.opsSummary(id).catch(() => null),
  );

  const data = () => (summary() ?? null) as OpsSummary | null;
  const services = () => (data()?.services ?? []) as Service[];
  const days = () => (data()?.days ?? []) as Day[];
  const empty = () =>
    summary.state === "ready" && services().length === 0 && days().every(
      (d) => (d.events ?? 0) === 0,
    );

  const troubled = () => services().filter((s) => ["bad", "warn"].includes(stateTone(s.state)));

  return (
    <section aria-label="Service status" class="border-b border-border px-4 py-4 sm:px-6">
      <Show
        when={!empty()}
        fallback={
          <div class="flex flex-wrap items-center gap-x-6 gap-y-3">
            <p class="min-w-[min(100%,18rem)] flex-1 text-md">
              <span class="block font-semibold">No service has reported in yet</span>
              <span class="text-base text-muted">
                Point an uptime checker, error tracker or deploy script here and its state shows up on this strip.
              </span>
            </p>
            <button type="button" class={secondaryButtonClass} onClick={() => props.onSetup?.()}>
              How to connect one
            </button>
          </div>
        }
      >
        <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 class="text-lg font-semibold">
            {services().length === 0
              ? "No services reporting"
              : troubled().length === 0
                ? "Everything is up"
                : `${troubled().length} of ${services().length} need${troubled().length === 1 ? "s" : ""} attention`}
          </h2>
          <Show when={data()?.last_event_at}>
            {(t) => <span class="text-base text-muted">Last word {timeAgo(t())}</span>}
          </Show>
        </div>
        <Show when={services().length > 0}>
          <ul class="mt-3 flex flex-wrap gap-2">
            <For each={services()}>
              {(s) => (
                <li
                  class="flex items-center gap-2.5 rounded-lg border border-border bg-surface py-1.5 pl-3 pr-3.5 text-base"
                  title={s.at ? `Reported ${new Date(s.at).toLocaleString()}` : undefined}
                >
                  <span class={`h-2.5 w-2.5 shrink-0 rounded-full ${opsDotCls(stateTone(s.state))}`} />
                  <span class="font-semibold">{s.service}</span>
                  <span class="text-muted">
                    {s.state}
                    <Show when={s.latency_ms}> in {s.latency_ms} ms</Show>
                    <Show when={s.env}>, {s.env}</Show>
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={days().length > 0}>
          <div class="mt-3.5 flex max-w-xl items-center gap-3 text-sm text-muted">
            <span class="shrink-0">{days().length} days ago</span>
            <div class="flex h-4 min-w-0 flex-1 items-stretch gap-[2px]">
              <For each={days()}>
                {(d) => (
                  <span
                    class={`min-w-0 flex-1 rounded-[2px] ${dayTone(d)}`}
                    title={`${d.date ?? ""}: ${(d.worst ?? "no_data") === "no_data" ? "nothing reported" : `worst was ${d.worst}`}${d.events ? `, ${d.events} events` : ""}`}
                  />
                )}
              </For>
            </div>
            <span class="shrink-0">Today</span>
          </div>
        </Show>
      </Show>
    </section>
  );
}
