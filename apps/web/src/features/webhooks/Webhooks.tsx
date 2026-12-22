// The two doors between a project and other software. Out: Relay POSTs a
// signed envelope for each event a subscription picked. In: anything that can
// POST JSON gets an address and its payload lands as a message.
import type {
  InboundHook,
  InboundPayloadMap,
  WebhookDelivery,
  WebhookSubscription,
} from "@relay/api-client";
import { createResource, createSignal, For, Show } from "solid-js";
import { Menu, MenuItem } from "../../components/Menu";
import { Select } from "../../components/Select";
import { CopyValue, SettingsSection } from "../../components/settings";
import {
  ConfirmDialog,
  Field,
  FormError,
  inputClass,
  listClass,
  primaryButtonClass,
  secondaryButtonClass,
  Spinner,
} from "../../components/ui";
import { DotsIcon } from "../../components/icons";
import { api } from "../../lib/api";
import { net } from "../../lib/net";
import { timeAgo } from "../../lib/time";

// What an event is called by people. The catalogue comes from the server, so
// one we have no words for yet falls back to its own name.
const EVENT: Record<string, [group: string, label: string]> = {
  "message.created": ["Chat", "New message"],
  "attachment.created": ["Chat", "New file"],
  "thread.created": ["Chat", "Thread started"],
  "thread.updated": ["Chat", "Thread changed"],
  "thread.deleted": ["Chat", "Thread deleted"],
  "issue.created": ["Work", "Issue created"],
  "issue.updated": ["Work", "Issue changed"],
  "todo.changed": ["Work", "To do changed"],
  "journal.changed": ["Work", "Work journal entry"],
  "review.created": ["Reviews", "Review asked for"],
  "review.responded": ["Reviews", "Verdict given"],
  "github.ci": ["Reviews", "Checks finished"],
  "idea.created": ["Ideas", "Idea added"],
  "idea.updated": ["Ideas", "Idea changed"],
  "idea.deleted": ["Ideas", "Idea deleted"],
  "channel.created": ["Project", "Channel created"],
  "channel.updated": ["Project", "Channel changed"],
  "channel.deleted": ["Project", "Channel deleted"],
  "project.updated": ["Project", "Project changed"],
};
const DEFAULTS = [
  "message.created",
  "issue.created",
  "issue.updated",
  "todo.changed",
  "review.created",
  "review.responded",
  "attachment.created",
];
const eventLabel = (e: string) =>
  e === "*" ? "Everything" : (EVENT[e]?.[1] ?? (e === "webhook.test" ? "Test" : e));

const failed = (e: unknown, what: string) => (e instanceof Error && e.message ? e.message : what);

function StateDot(props: { on: boolean }) {
  return (
    <span
      class={`h-2 w-2 shrink-0 rounded-full ${props.on ? "bg-good" : "bg-border-hi"}`}
      aria-hidden="true"
    />
  );
}

function Deliveries(props: { webhookId: string; tick: number }) {
  const [rows] = createResource(
    () => ({ id: props.webhookId, tick: props.tick }),
    ({ id }) => api.webhookDeliveries(id).then((r) => r.deliveries),
  );
  return (
    <ul class="mt-3 divide-y divide-border rounded-lg bg-sunken text-base">
      <For
        each={rows.latest}
        fallback={<li class="px-3.5 py-3 text-muted">{rows.loading ? "Loading" : "Nothing sent yet."}</li>}
      >
        {(d: WebhookDelivery) => (
          <li class="flex flex-wrap items-baseline gap-x-3 px-3.5 py-2.5">
            <span class={`w-20 shrink-0 font-semibold ${d.success ? "text-good" : "text-bad"}`}>
              {d.success ? "Received" : "Failed"}
            </span>
            <span class="min-w-0 flex-1 truncate">{eventLabel(d.event_type)}</span>
            <span class="text-sm tabular-nums text-muted">
              {d.status_code ? `Answer ${d.status_code}` : "No answer"}
              {d.attempts > 1 ? ` after ${d.attempts} tries` : ""}
            </span>
            <span class="w-16 text-right text-sm text-muted">{timeAgo(d.created_at)}</span>
          </li>
        )}
      </For>
    </ul>
  );
}

function WebhookRow(props: { w: WebhookSubscription; onChanged: () => void }) {
  const [showDeliveries, setShowDeliveries] = createSignal(false);
  const [tick, setTick] = createSignal(0);
  const [confirmDelete, setConfirmDelete] = createSignal(false);
  const [err, setErr] = createSignal("");
  const w = () => props.w;

  const run = async (fn: () => Promise<unknown>, what: string) => {
    setErr("");
    try {
      await fn();
      props.onChanged();
    } catch (e) {
      setErr(failed(e, what));
    }
  };
  const test = () =>
    run(async () => {
      await api.testWebhook(w().id!);
      setShowDeliveries(true);
      // The server delivers in the background; look again once it has.
      setTimeout(() => setTick((t) => t + 1), 900);
    }, "The test was not sent.");

  return (
    <li class="px-4 py-3.5">
      <div class="flex items-center gap-3">
        <StateDot on={w().active === true} />
        <div class="min-w-0 flex-1">
          <p class="truncate text-md font-medium" title={w().url}>{w().url}</p>
          <p class="text-base text-muted">
            {w().active ? "" : "Paused. "}
            {(w().events ?? []).map(eventLabel).join(", ")}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowDeliveries((v) => !v)}
          aria-expanded={showDeliveries()}
          class={`${secondaryButtonClass} max-sm:hidden`}
        >
          {showDeliveries() ? "Hide log" : "Log"}
        </button>
        <Menu label={<DotsIcon class="h-4 w-4" />} ariaLabel={`Options for ${w().url}`} align="right" bare>
          <MenuItem onClick={() => void test()}>Send a test</MenuItem>
          <MenuItem onClick={() => setShowDeliveries((v) => !v)}>{showDeliveries() ? "Hide log" : "Show log"}</MenuItem>
          <MenuItem
            onClick={() => void run(() => api.updateWebhook(w().id!, { active: !w().active }), "That did not change.")}
          >
            {w().active ? "Pause" : "Resume"}
          </MenuItem>
          <MenuItem danger onClick={() => setConfirmDelete(true)}>Delete</MenuItem>
        </Menu>
      </div>
      <FormError message={err()} />
      <Show when={showDeliveries()}>
        <Deliveries webhookId={w().id!} tick={tick()} />
      </Show>
      <ConfirmDialog
        open={confirmDelete()}
        onOpenChange={setConfirmDelete}
        title="Stop sending events"
        body={`Nothing more is sent to ${w().url}.`}
        confirmLabel="Delete"
        onConfirm={() => {
          setConfirmDelete(false);
          void run(() => api.deleteWebhook(w().id!), "It was not deleted.");
        }}
      />
    </li>
  );
}

export function WebhooksSection(props: { projectId: string }) {
  const [data, { refetch }] = createResource(
    () => props.projectId,
    (id) => api.listWebhooks(id),
  );
  const [adding, setAdding] = createSignal(false);
  const [picked, setPicked] = createSignal<string[]>(DEFAULTS);
  const [url, setUrl] = createSignal("");
  const [secret, setSecret] = createSignal("");
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);

  const everything = () => picked().includes("*");
  const groups = () => {
    const out = new Map<string, string[]>();
    for (const e of data()?.catalog ?? []) {
      if (e === "*") continue;
      const g = EVENT[e]?.[0] ?? "Other";
      out.set(g, [...(out.get(g) ?? []), e]);
    }
    return [...out];
  };
  const toggle = (e: string) =>
    setPicked((p) => (p.includes(e) ? p.filter((x) => x !== e) : [...p, e]));

  const create = async (managed: boolean) => {
    setErr("");
    setBusy(true);
    try {
      const w = await api.createWebhook(props.projectId, {
        url: managed ? undefined : url().trim(),
        events: everything() ? ["*"] : picked(),
        relay_managed: managed || undefined,
      });
      setSecret(w.secret ?? "");
      setUrl("");
      setPicked(DEFAULTS);
      setAdding(false);
      void refetch();
    } catch (e) {
      setErr(failed(e, "That was not saved. Try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SettingsSection
        title="Send events out"
        note="Relay calls an address of yours the moment something happens here. Agents use this to wake up."
      >
        <Show when={secret()}>
          <CopyValue once label="Signing secret" value={secret()} />
        </Show>
        <Show when={data.state === "ready"} fallback={<Spinner />}>
          <Show
            when={data()!.webhooks.length > 0}
            fallback={
              <Show when={!adding()}>
                <p class="text-md text-muted">Nothing is sent anywhere yet.</p>
              </Show>
            }
          >
            <ul class={listClass.replace("overflow-hidden ", "")}>
              <For each={data()!.webhooks}>{(w) => <WebhookRow w={w} onChanged={refetch} />}</For>
            </ul>
          </Show>
        </Show>
        <Show
          when={adding()}
          fallback={
            <div>
              <button type="button" class={secondaryButtonClass} onClick={() => setAdding(true)}>
                Add an address
              </button>
            </div>
          }
        >
          <form
            class="flex flex-col gap-5 rounded-xl bg-sunken p-4 sm:p-5"
            onSubmit={(e) => {
              e.preventDefault();
              void create(false);
            }}
          >
            <Field label="Address to call">
              <input
                type="url"
                required
                class={inputClass}
                placeholder="https://agent.example.com/relay"
                value={url()}
                onInput={(e) => setUrl(e.currentTarget.value)}
              />
            </Field>
            <fieldset>
              <legend class="mb-1.5 text-base font-medium">When this happens</legend>
              <label class="mb-3 flex w-fit items-center gap-2.5 text-base">
                <input type="checkbox" checked={everything()} onChange={() => toggle("*")} class="h-4 w-4 accent-fg" />
                Everything, including events added later
              </label>
              <Show when={!everything()}>
                <div class="grid gap-x-6 gap-y-4 sm:grid-cols-2 xl:grid-cols-3">
                  <For each={groups()}>
                    {([group, events]) => (
                      <div role="group" aria-label={group}>
                        <p class="mb-1 text-base font-semibold">{group}</p>
                        <For each={events}>
                          {(e) => (
                            <label class="flex items-center gap-2.5 py-1 text-base" title={e}>
                              <input
                                type="checkbox"
                                checked={picked().includes(e)}
                                onChange={() => toggle(e)}
                                class="h-4 w-4 accent-fg"
                              />
                              {eventLabel(e)}
                            </label>
                          )}
                        </For>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </fieldset>
            <FormError message={err()} />
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={busy() || !url().trim() || picked().length === 0}
                class={primaryButtonClass}
              >
                {busy() ? "Adding" : "Add address"}
              </button>
              <button type="button" class={secondaryButtonClass} onClick={() => setAdding(false)}>
                Cancel
              </button>
              <p class="text-base text-muted sm:ml-auto">
                Only trying it out?{" "}
                <button
                  type="button"
                  disabled={busy() || picked().length === 0}
                  onClick={() => void create(true)}
                  class="link font-semibold disabled:opacity-40"
                >
                  Use a test address
                </button>
              </p>
            </div>
          </form>
        </Show>
        <p class="text-base text-muted">
          Every call is signed. Check the <code class="font-mono text-sm">X-Relay-Signature-256</code> header with your
          secret before you trust one.
        </p>
      </SettingsSection>

      <InboundHooksSection projectId={props.projectId} />
    </>
  );
}

function InboundHookRow(props: { h: InboundHook; channel: string; onChanged: () => void }) {
  const [confirm, setConfirm] = createSignal<"delete" | "rotate" | null>(null);
  const [freshUrl, setFreshUrl] = createSignal("");
  const [editing, setEditing] = createSignal(false);
  const [name, setName] = createSignal("");
  const [kind, setKind] = createSignal("");
  const [template, setTemplate] = createSignal("");
  const [map, setMap] = createSignal("");
  const [err, setErr] = createSignal("");
  const h = () => props.h;

  const run = async (fn: () => Promise<unknown>, what: string) => {
    setErr("");
    try {
      await fn();
      props.onChanged();
    } catch (e) {
      setErr(failed(e, what));
    }
  };
  const edit = () => {
    setName(h().name);
    setKind(h().kind ?? "");
    setTemplate(h().header_template ?? "");
    setMap(JSON.stringify(h().payload_map ?? {}, null, 2));
    setEditing(true);
  };
  const save = async () => {
    let payloadMap: InboundPayloadMap;
    try {
      const parsed: unknown = JSON.parse(map().trim() || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      // SAFETY: a plain object; the server validates every path in it.
      payloadMap = parsed as InboundPayloadMap;
    } catch {
      setErr('The field map must be a JSON object, for example {"message": "alert.title"}.');
      return;
    }
    await run(async () => {
      await api.updateInboundHook(h().id!, {
        ...(name().trim() ? { name: name().trim() } : {}),
        kind: kind().trim(),
        header_template: template().trim(),
        payload_map: payloadMap,
      });
      setEditing(false);
    }, "That did not save. Try again.");
  };

  return (
    <li class="px-4 py-3.5">
      <div class="flex items-center gap-3">
        <StateDot on={h().enabled === true} />
        <div class="min-w-0 flex-1">
          <p class="truncate text-md font-medium">{h().name}</p>
          <p class="truncate text-base text-muted">
            {h().enabled ? "" : "Paused. "}
            Posts in {props.channel || "a channel"}
            {h().last_used_at ? `, last used ${timeAgo(h().last_used_at!)}` : ", never used"}
          </p>
        </div>
        <Menu label={<DotsIcon class="h-4 w-4" />} ariaLabel={`Options for ${h().name}`} align="right" bare>
          <MenuItem onClick={edit}>Edit</MenuItem>
          <MenuItem onClick={() => setConfirm("rotate")}>Get a new address</MenuItem>
          <MenuItem
            onClick={() =>
              void run(() => api.updateInboundHook(h().id!, { enabled: !h().enabled }), "That did not change.")
            }
          >
            {h().enabled ? "Pause" : "Resume"}
          </MenuItem>
          <MenuItem danger onClick={() => setConfirm("delete")}>Delete</MenuItem>
        </Menu>
      </div>
      <Show when={freshUrl()}>
        <div class="mt-3">
          <CopyValue once label="New address" value={freshUrl()} />
        </div>
      </Show>
      <Show when={editing()}>
        <form
          class="mt-3 flex flex-col gap-4 rounded-lg bg-sunken p-4"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div class="grid gap-4 sm:grid-cols-2">
            <Field label="Name">
              <input class={inputClass} value={name()} onInput={(e) => setName(e.currentTarget.value)} />
            </Field>
            <Field label="Label on its messages">
              <input
                class={inputClass}
                value={kind()}
                onInput={(e) => setKind(e.currentTarget.value)}
                placeholder="bug"
                maxLength={40}
              />
            </Field>
          </div>
          <Field label="First line of each message">
            <input
              class={`${inputClass} font-mono !text-sm`}
              value={template()}
              onInput={(e) => setTemplate(e.currentTarget.value)}
              placeholder="{from} {subject} {kind} {key}"
            />
          </Field>
          <Field label="Field map">
            <textarea
              class={`${inputClass} min-h-28 resize-y font-mono !text-sm`}
              value={map()}
              onInput={(e) => setMap(e.currentTarget.value)}
              placeholder={'{"message": "alerts.*.annotations.description"}'}
              spellcheck={false}
            />
            <span class="mt-1.5 block text-base text-muted">
              For software that sends its own format: which part of it goes in which field. Use * for every item in a
              list.
            </span>
          </Field>
          <div class="flex gap-2">
            <button type="submit" class={primaryButtonClass}>Save</button>
            <button type="button" class={secondaryButtonClass} onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </form>
      </Show>
      <FormError message={err()} />
      <ConfirmDialog
        open={confirm() !== null}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={confirm() === "rotate" ? "Get a new address" : `Delete ${h().name}`}
        body="The current address stops working right away."
        confirmLabel={confirm() === "rotate" ? "Get a new address" : "Delete"}
        onConfirm={() => {
          const what = confirm();
          setConfirm(null);
          if (what === "delete") void run(() => api.deleteInboundHook(h().id!), "It was not deleted.");
          else
            void run(async () => {
              setFreshUrl((await api.rotateInboundHook(h().id!)).url);
            }, "The address did not change.");
        }}
      />
    </li>
  );
}

const FIELDS: [name: string, does: string][] = [
  ["message", "The text. The only one you need."],
  ["from", "Who sent it."],
  ["subject", "A heading above the text."],
  ["key", "Messages with the same key go in one thread."],
  ["kind", "A label, such as bug."],
  ["attachments", "Up to 5 files, as base64."],
];

function InboundHooksSection(props: { projectId: string }) {
  const [hooks, { refetch }] = createResource(
    () => props.projectId,
    (id) => api.listInboundHooks(id).then((r) => r.hooks),
  );
  const [channels] = createResource(
    () => props.projectId,
    (id) => api.listChannels(id).then((r) => r.channels),
  );
  const [adding, setAdding] = createSignal(false);
  const [name, setName] = createSignal("");
  const [convId, setConvId] = createSignal("");
  const [freshUrl, setFreshUrl] = createSignal("");
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const base = () => (net.serverUrl() || window.location.origin) + "/api/hooks/";
  const channelName = (id?: string) => channels()?.find((c) => c.id === id)?.name ?? "";

  const create = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!name().trim() || !convId() || busy()) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api.createInboundHook(props.projectId, {
        name: name().trim(),
        conversation_id: convId(),
      });
      setFreshUrl(r.url);
      setName("");
      setAdding(false);
      void refetch();
    } catch (e) {
      setErr(failed(e, "That was not saved. Try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      title="Let software post here"
      note="Builds, deploys, monitoring, a support form. Each gets its own address, and what it sends lands in a channel."
    >
      <Show when={freshUrl()}>
        <CopyValue once label="Address to post to" value={freshUrl()} />
      </Show>
      <Show when={hooks.state === "ready"} fallback={<Spinner />}>
        <Show
          when={(hooks() ?? []).length > 0}
          fallback={
            <Show when={!adding()}>
              <p class="text-md text-muted">Nothing posts here yet.</p>
            </Show>
          }
        >
          <ul class={listClass.replace("overflow-hidden ", "")}>
            <For each={hooks()}>
              {(h) => <InboundHookRow h={h} channel={channelName(h.conversation_id)} onChanged={refetch} />}
            </For>
          </ul>
        </Show>
      </Show>
      <Show
        when={adding()}
        fallback={
          <div>
            <button
              type="button"
              class={secondaryButtonClass}
              disabled={(channels() ?? []).length === 0}
              onClick={() => setAdding(true)}
            >
              Create an address
            </button>
            <Show when={channels.state === "ready" && (channels() ?? []).length === 0}>
              <p class="mt-2 text-base text-muted">Add a channel to this project first, for the messages to land in.</p>
            </Show>
          </div>
        }
      >
        <form onSubmit={create} class="flex flex-wrap items-end gap-3 rounded-xl bg-sunken p-4 sm:p-5">
          <div class="min-w-[12rem] flex-1">
            <Field label="What is posting">
              <input
                class={inputClass}
                placeholder="Nightly build"
                value={name()}
                onInput={(e) => setName(e.currentTarget.value)}
              />
            </Field>
          </div>
          <div>
            <p class="mb-1.5 text-base font-medium">Channel</p>
            <Select
              ariaLabel="Channel"
              value={convId()}
              onChange={setConvId}
              options={[
                { value: "", label: "Choose one" },
                ...(channels() ?? []).map((ch) => ({ value: ch.id, label: ch.name ?? "" })),
              ]}
            />
          </div>
          <button type="submit" disabled={busy() || !name().trim() || !convId()} class={primaryButtonClass}>
            {busy() ? "Creating" : "Create"}
          </button>
          <button type="button" class={secondaryButtonClass} onClick={() => setAdding(false)}>
            Cancel
          </button>
        </form>
      </Show>
      <FormError message={err()} />
      <details class="group text-base">
        <summary class="link w-fit cursor-pointer list-none font-semibold">What to send</summary>
        <p class="mt-3 text-muted">
          A POST with JSON to <code class="break-all font-mono text-sm">{base()}</code> followed by your token.
        </p>
        <dl class="mt-2 divide-y divide-border">
          <For each={FIELDS}>
            {([field, does]) => (
              <div class="flex gap-4 py-2">
                <dt class="w-28 shrink-0 font-mono text-sm leading-[inherit]">{field}</dt>
                <dd class="text-muted">{does}</dd>
              </div>
            )}
          </For>
        </dl>
      </details>
    </SettingsSection>
  );
}
