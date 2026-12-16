// Outbound webhook management for a project. Agents point their listener
// here; Relay POSTs a signed event envelope for each matching domain event.
import type {
  InboundHook,
  InboundPayloadMap,
  WebhookDelivery,
  WebhookSubscription,
} from "@relay/api-client";
import {
  createEffect,
  createResource,
  createSignal,
  For,
  Show,
} from "solid-js";
import {
  ConfirmDialog,
  FormError,
  inputClass,
  Spinner,
  Tip,
} from "../../components/ui";
import { Select } from "../../components/Select";
import { api } from "../../lib/api";
import { net } from "../../lib/net";
import { timeAgo } from "../../lib/time";

function Deliveries(props: { webhookId: string }) {
  const [rows] = createResource(
    () => props.webhookId,
    (id) => api.webhookDeliveries(id).then((r) => r.deliveries),
  );
  return (
    <ul class="mt-2 divide-y divide-border rounded-md border border-border text-[12px]">
      <For
        each={rows()}
        fallback={
          <li class="px-3 py-2.5 text-muted">
            {rows.loading ? "Loading…" : "No deliveries yet"}
          </li>
        }
      >
        {(d: WebhookDelivery) => (
          <li class="flex items-center gap-3 px-3 py-2">
            <span
              class={`h-1.5 w-1.5 shrink-0 rounded-full ${
                d.success ? "bg-emerald-500" : "bg-red-500"
              }`}
            />
            <span class="font-mono text-[11px]">{d.event_type}</span>
            <span class="text-muted">
              {d.status_code ?? "—"} · {d.attempts}{" "}
              {d.attempts === 1 ? "attempt" : "attempts"} · {d.duration_ms}ms
            </span>
            <span class="ml-auto shrink-0 text-[11px] text-muted">
              {timeAgo(d.created_at)}
            </span>
          </li>
        )}
      </For>
    </ul>
  );
}

function WebhookRow(props: {
  w: WebhookSubscription;
  onChanged: () => void;
}) {
  const [showDeliveries, setShowDeliveries] = createSignal(false);
  const [confirmDelete, setConfirmDelete] = createSignal(false);
  const [err, setErr] = createSignal("");
  const w = () => props.w;

  const toggle = async () => {
    try {
      await api.updateWebhook(w().id!, { active: !w().active });
      props.onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "update failed");
    }
  };
  const remove = async () => {
    setConfirmDelete(false);
    try {
      await api.deleteWebhook(w().id!);
      props.onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "delete failed");
    }
  };
  const test = async () => {
    try {
      await api.testWebhook(w().id!);
      setShowDeliveries(true);
      setTimeout(() => props.onChanged(), 800);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "test failed");
    }
  };

  return (
    <li class="rounded-md border border-border px-3 py-2.5">
      <div class="flex items-center gap-2.5">
        <span
          class={`h-1.5 w-1.5 shrink-0 rounded-full ${
            w().active ? "bg-emerald-500" : "bg-muted/40"
          }`}
        />
        <span class="min-w-0 flex-1 truncate font-mono text-[12px]">
          {w().url}
        </span>
        <span class="shrink-0 font-mono text-[10px] text-muted">
          {w().secret_hint}
        </span>
      </div>
      <div class="mt-1.5 flex flex-wrap items-center gap-1.5">
        <For each={w().events}>
          {(e) => (
            <span class="rounded border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted">
              {e}
            </span>
          )}
        </For>
        <span class="ml-auto" />
        <button
          type="button"
          onClick={test}
          class="text-[11.5px] text-muted transition-colors hover:text-fg"
        >
          Send test
        </button>
        <button
          type="button"
          onClick={() => setShowDeliveries(!showDeliveries())}
          class="text-[11.5px] text-muted transition-colors hover:text-fg"
        >
          {showDeliveries() ? "Hide deliveries" : "Deliveries"}
        </button>
        <button
          type="button"
          onClick={toggle}
          class="text-[11.5px] text-muted transition-colors hover:text-fg"
        >
          {w().active ? "Disable" : "Enable"}
        </button>
        <button
          type="button"
          onClick={() => setConfirmDelete(true)}
          class="text-[11.5px] text-red-500/80 transition-colors hover:text-red-500"
        >
          Delete
        </button>
      </div>
      <FormError message={err()} />
      <Show when={showDeliveries()}>
        <Deliveries webhookId={w().id!} />
      </Show>
      <ConfirmDialog
        open={confirmDelete()}
        onOpenChange={setConfirmDelete}
        title="Delete webhook"
        body={`Delete the webhook for ${w().url}? Deliveries stop immediately; history stays.`}
        confirmLabel="Delete"
        onConfirm={() => void remove()}
      />
    </li>
  );
}

export function WebhooksSection(props: { projectId: string }) {
  const [data, { refetch }] = createResource(
    () => props.projectId,
    (id) => api.listWebhooks(id),
  );
  // Sensible defaults pre-picked — everything except wildcard; users toggle.
  const [picked, setPicked] = createSignal<string[]>([
    "message.created",
    "issue.created",
    "issue.updated",
    "todo.changed",
    "review.created",
    "review.responded",
    "attachment.created",
  ]);
  // Prefill with this server's base URL — most hooks land back on it. The
  // ?events= suffix tracks the picked scopes so the URL describes its own
  // subscription; it stops tracking once the user edits the field.
  const baseUrl = () => (net.serverUrl() || window.location.origin) + "/";
  const scopedUrl = () =>
    picked().length > 0
      ? `${baseUrl()}?events=${picked().join(",")}`
      : baseUrl();
  const [url, setUrl] = createSignal(baseUrl());
  const [urlTouched, setUrlTouched] = createSignal(false);
  createEffect(() => {
    picked(); // track
    if (!urlTouched()) setUrl(scopedUrl());
  });
  const [secret, setSecret] = createSignal("");
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);

  const toggleEvent = (e: string) =>
    setPicked((p) =>
      p.includes(e) ? p.filter((x) => x !== e) : [...p, e],
    );
  const groupEvents = () => {
    const cat = data()?.catalog ?? [];
    const groups: Record<string, string[]> = {};
    for (const e of cat) {
      const g = e.split(".")[0]!;
      (groups[g] ??= []).push(e);
    }
    return groups;
  };

  const create = async (managed: boolean) => {
    setErr("");
    setBusy(true);
    try {
      const w = await api.createWebhook(props.projectId, {
        url: managed ? undefined : url().trim(),
        events: picked(),
        relay_managed: managed || undefined,
      });
      setSecret(w.secret ?? "");
      if (!managed) {
        setUrlTouched(false);
        setUrl(scopedUrl());
      }
      refetch();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "create failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-2xl px-6 py-6">
        <h2 class="text-[13px] font-semibold">Outbound webhooks</h2>
        <p class="mt-1 text-[12px] text-muted">
          Agents and external services subscribe here. Relay POSTs a signed
          JSON envelope (<code class="font-mono">X-Relay-Signature-256</code>)
          for each matching event.
        </p>

        <Show when={secret()}>
          <div class="mt-3 rounded-md border border-amber-500/40 bg-amber-500/[0.06] px-3 py-2.5">
            <p class="text-[11px] font-medium uppercase tracking-wider text-amber-600 dark:text-amber-400">
              Signing secret — shown once, store it now
            </p>
            <p class="mt-1 select-all break-all font-mono text-[12px]">
              {secret()}
            </p>
          </div>
        </Show>

        <ul class="mt-4 flex flex-col gap-2">
          <Show when={data.state === "ready"} fallback={<Spinner />}>
            <For
              each={data()!.webhooks}
              fallback={
                <li class="rounded-md border border-dashed border-border px-4 py-6 text-center text-[12.5px] text-muted">
                  No subscriptions — add a URL and pick events below.
                </li>
              }
            >
              {(w) => <WebhookRow w={w} onChanged={refetch} />}
            </For>
          </Show>
        </ul>

        <h3 class="mb-2 mt-6 text-[12px] font-semibold uppercase tracking-wider text-muted">
          New subscription
        </h3>

        {/* Event scopes first — a managed listener needs nothing else. */}
        <Show when={data()?.catalog}>
          <div class="mt-1 flex flex-col gap-2">
            <For each={Object.entries(groupEvents())}>
              {([group, events]) => (
                <div class="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setPicked((p) =>
                        events.every((e) => p.includes(e))
                          ? p.filter((x) => !events.includes(x))
                          : [...new Set([...p, ...events])],
                      )
                    }
                    class="w-24 shrink-0 rounded-md border border-border px-2 py-1 text-left font-mono text-[11px] font-semibold text-muted transition-colors hover:text-fg"
                  >
                    {group}.*
                  </button>
                  <For each={events}>
                    {(e) => (
                      <label
                        class={`relative flex cursor-pointer items-center gap-1 rounded-md border px-2 py-1 font-mono text-[11px] transition-colors ${
                          picked().includes(e)
                            ? "border-accent/50 bg-accent/10 text-fg"
                            : "border-border text-muted hover:text-fg"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={picked().includes(e)}
                          onChange={() => toggleEvent(e)}
                          class="sr-only"
                        />
                        {e}
                      </label>
                    )}
                  </For>
                </div>
              )}
            </For>
            <Tip
              text="All events"
              hint="Subscribe to every current and future event type"
            >
              <label
                class={`relative flex w-fit cursor-pointer items-center gap-1 rounded-md border px-2 py-1 font-mono text-[11px] transition-colors ${
                  picked().includes("*")
                    ? "border-amber-500/50 bg-amber-500/10 text-fg"
                    : "border-border text-muted hover:text-fg"
                }`}
              >
                <input
                  type="checkbox"
                  checked={picked().includes("*")}
                  onChange={() => toggleEvent("*")}
                  class="sr-only"
                />
                * (all events)
              </label>
            </Tip>
          </div>
        </Show>

        <div class="mt-4 flex items-start gap-2">
          <input
            class={`${inputClass} flex-1`}
            placeholder="https://agent.example.com/relay/events"
            value={url()}
            onInput={(e) => {
              setUrlTouched(true);
              setUrl(e.currentTarget.value);
            }}
          />
          <button
            type="button"
            disabled={busy() || !url().trim() || picked().length === 0}
            onClick={() => void create(false)}
            class="h-[34px] shrink-0 rounded-md bg-accent px-3 text-[12.5px] font-medium text-white transition-opacity disabled:opacity-40"
          >
            {busy() ? "Creating…" : "Subscribe"}
          </button>
        </div>
        <p class="mt-1.5 text-[11.5px] text-muted">
          Or{" "}
          <button
            type="button"
            disabled={busy() || picked().length === 0}
            onClick={() => void create(true)}
            class="font-medium text-accent hover:underline disabled:opacity-40"
          >
            create a Relay-hosted test listener
          </button>{" "}
          — no URL needed; signed deliveries appear under Deliveries.
        </p>
        <FormError message={err()} />

        <InboundHooksSection projectId={props.projectId} />
      </div>
    </div>
  );
}

// Inbound hooks — the opposite direction: external services POST to a
// tokenized Relay URL and the payload lands as a message in a channel.

function InboundHookRow(props: {
  h: InboundHook;
  hookUrl: string;
  onChanged: () => void;
}) {
  const [confirmDelete, setConfirmDelete] = createSignal(false);
  const [freshToken, setFreshToken] = createSignal("");
  const [editing, setEditing] = createSignal(false);
  const [editName, setEditName] = createSignal("");
  const [editKind, setEditKind] = createSignal("");
  const [editTpl, setEditTpl] = createSignal("");
  const [editMap, setEditMap] = createSignal("");
  const [err, setErr] = createSignal("");
  const h = () => props.h;

  const toggle = async () => {
    try {
      await api.updateInboundHook(h().id!, { enabled: !h().enabled });
      props.onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "update failed");
    }
  };
  const rotate = async () => {
    try {
      const r = await api.rotateInboundHook(h().id!);
      setFreshToken(r.url);
      props.onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "rotate failed");
    }
  };
  const remove = async () => {
    setConfirmDelete(false);
    try {
      await api.deleteInboundHook(h().id!);
      props.onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "delete failed");
    }
  };
  const save = async () => {
    let payloadMap: InboundPayloadMap;
    try {
      const parsed: unknown = JSON.parse(editMap().trim() || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("payload map must be a JSON object");
      }
      payloadMap = parsed as InboundPayloadMap;
    } catch (e) {
      setErr(e instanceof Error ? e.message : "payload map is not valid JSON");
      return;
    }
    try {
      await api.updateInboundHook(h().id!, {
        ...(editName().trim() ? { name: editName().trim() } : {}),
        kind: editKind().trim(),
        header_template: editTpl().trim(),
        payload_map: payloadMap,
      });
      setEditing(false);
      props.onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "save failed");
    }
  };

  return (
    <li class="rounded-md border border-border px-3 py-2.5">
      <div class="flex items-center gap-2.5">
        <span
          class={`h-1.5 w-1.5 shrink-0 rounded-full ${
            h().enabled ? "bg-emerald-500" : "bg-muted/40"
          }`}
        />
        <span class="min-w-0 flex-1 truncate text-[12.5px] font-medium">
          {h().name}
        </span>
        <Show when={h().kind}>
          <span class="shrink-0 rounded-full border border-accent/40 bg-accent-soft/60 px-1.5 py-px font-mono text-[9.5px] font-medium lowercase tracking-wide text-accent-ink">
            {h().kind}
          </span>
        </Show>
        <span class="shrink-0 font-mono text-[10px] text-muted">
          {h().token_hint}
        </span>
        <span class="shrink-0 text-[11px] text-muted">
          {h().last_used_at
            ? `used ${timeAgo(h().last_used_at!)}`
            : "never used"}
        </span>
      </div>
      <Show when={freshToken()}>
        <div class="mt-2 rounded-md border border-amber-500/40 bg-amber-500/[0.06] px-2.5 py-2">
          <p class="text-[10.5px] font-medium uppercase tracking-wider text-amber-600 dark:text-amber-400">
            New URL — shown once
          </p>
          <p class="mt-0.5 select-all break-all font-mono text-[11.5px]">
            {freshToken()}
          </p>
        </div>
      </Show>
      <div class="mt-1.5 flex items-center gap-2">
        <code class="min-w-0 flex-1 truncate rounded border border-border/60 px-1.5 py-0.5 font-mono text-[10.5px] text-muted">
          POST {props.hookUrl}
        </code>
        <button
          type="button"
          onClick={() => void navigator.clipboard.writeText(props.hookUrl)}
          class="shrink-0 text-[11.5px] text-muted transition-colors hover:text-fg"
        >
          Copy URL
        </button>
        <button
          type="button"
          onClick={toggle}
          class="shrink-0 text-[11.5px] text-muted transition-colors hover:text-fg"
        >
          {h().enabled ? "Disable" : "Enable"}
        </button>
        <button
          type="button"
          onClick={rotate}
          class="shrink-0 text-[11.5px] text-muted transition-colors hover:text-fg"
        >
          Rotate
        </button>
        <button
          type="button"
          onClick={() => {
            setEditName(h().name);
            setEditKind(h().kind ?? "");
            setEditTpl(h().header_template ?? "");
            setEditMap(JSON.stringify(h().payload_map ?? {}, null, 2));
            setEditing(!editing());
          }}
          class="shrink-0 text-[11.5px] text-muted transition-colors hover:text-fg"
        >
          Edit
        </button>
        <button
          type="button"
          onClick={() => setConfirmDelete(true)}
          class="shrink-0 text-[11.5px] text-red-500/80 transition-colors hover:text-red-500"
        >
          Delete
        </button>
      </div>
      <Show when={editing()}>
        <div class="mt-2 flex flex-col gap-1.5 rounded-md border border-border bg-hover/40 px-2.5 py-2">
          <input
            class={`${inputClass} h-7 text-[11.5px]`}
            value={editName()}
            onInput={(e) => setEditName(e.currentTarget.value)}
            placeholder="Hook name"
            aria-label="Hook name"
          />
          <input
            class={`${inputClass} h-7 font-mono text-[11.5px]`}
            value={editKind()}
            onInput={(e) => setEditKind(e.currentTarget.value)}
            placeholder="Default kind — bug, feature, … (payload kind wins)"
            aria-label="Default report kind"
            maxLength={40}
          />
          <input
            class={`${inputClass} h-7 font-mono text-[11.5px]`}
            value={editTpl()}
            onInput={(e) => setEditTpl(e.currentTarget.value)}
            placeholder="Header template — {from} {subject} {kind} {key}"
            aria-label="Header template"
          />
          <textarea
            class={`${inputClass} min-h-28 resize-y py-1.5 font-mono text-[11px] leading-relaxed`}
            value={editMap()}
            onInput={(e) => setEditMap(e.currentTarget.value)}
            placeholder={'{"message":"alerts.*.annotations.description"}'}
            aria-label="Payload mapping JSON"
            spellcheck={false}
          />
          <p class="text-[10.5px] leading-snug text-muted">
            Payload map translates third-party JSON: target field → dot path.
            Numeric segments index arrays, <code>*</code> walks every array
            item, missing paths fall back to the standard fields. Send{" "}
            <code>{"{}"}</code> to clear.
          </p>
          <div class="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditing(false)}
              class="text-[11.5px] text-muted transition-colors hover:text-fg"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void save()}
              class="rounded bg-accent px-2.5 py-1 text-[11.5px] font-medium text-white"
            >
              Save
            </button>
          </div>
        </div>
      </Show>
      <FormError message={err()} />
      <ConfirmDialog
        open={confirmDelete()}
        onOpenChange={setConfirmDelete}
        title="Delete inbound hook"
        body={`Delete "${h().name}"? The token stops working immediately.`}
        confirmLabel="Delete"
        onConfirm={() => void remove()}
      />
    </li>
  );
}

function InboundHooksSection(props: { projectId: string }) {
  const [hooks, { refetch }] = createResource(
    () => props.projectId,
    (id) => api.listInboundHooks(id).then((r) => r.hooks),
  );
  const [channels] = createResource(
    () => props.projectId,
    (id) => api.listChannels(id).then((r) => r.channels),
  );
  const [name, setName] = createSignal("");
  const [convId, setConvId] = createSignal("");
  const [freshUrl, setFreshUrl] = createSignal("");
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const base = () => (net.serverUrl() || window.location.origin) + "/api/hooks/";

  const create = async () => {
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
      refetch();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "create failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h2 class="mt-10 text-[13px] font-semibold">Inbound hooks</h2>
      <p class="mt-1 text-[12px] text-muted">
        CI alerts, deploy bots, monitoring, support intake — anything that
        can POST JSON. <code class="font-mono">{"{message: \"...\"}"}</code>{" "}
        lands in the target channel, tagged with the hook name. Optional
        fields: <code class="font-mono">from</code> attributes an external
        sender, <code class="font-mono">subject</code> heads the message,{" "}
        <code class="font-mono">key</code> threads follow-ups under the first
        post, <code class="font-mono">kind</code> labels the report type
        (bug, feature — free-form, colored chip),{" "}
        <code class="font-mono">attachments</code> takes up to 5 base64
        files (logs, screenshots). Per-hook <em>Edit</em> sets a default
        kind, a custom header template, and a payload map so nested
        third-party shapes (Alertmanager, Grafana, Uptime Kuma) ingest
        without a shim.
      </p>

      <Show when={freshUrl()}>
        <div class="mt-3 rounded-md border border-amber-500/40 bg-amber-500/[0.06] px-3 py-2.5">
          <p class="text-[11px] font-medium uppercase tracking-wider text-amber-600 dark:text-amber-400">
            Hook URL — shown once, store it now
          </p>
          <p class="mt-1 select-all break-all font-mono text-[12px]">
            {freshUrl()}
          </p>
        </div>
      </Show>

      <ul class="mt-4 flex flex-col gap-2">
        <Show when={hooks.state === "ready"} fallback={<Spinner />}>
          <For
            each={hooks() ?? []}
            fallback={
              <li class="rounded-md border border-dashed border-border px-4 py-5 text-center text-[12.5px] text-muted">
                No inbound hooks — name one and pick a channel below.
              </li>
            }
          >
            {(h) => (
              <InboundHookRow
                h={h}
                hookUrl={base() + "<token>"}
                onChanged={refetch}
              />
            )}
          </For>
        </Show>
      </ul>

      <div class="mt-4 flex items-center gap-2">
        <input
          class={`${inputClass} flex-1`}
          placeholder="Hook name — e.g. ci-alerts"
          value={name()}
          onInput={(e) => setName(e.currentTarget.value)}
        />
        <Select
          ariaLabel="Channel"
          value={convId()}
          onChange={setConvId}
          options={[
            { value: "", label: "channel…" },
            ...(channels() ?? []).map((ch) => ({ value: ch.id, label: ch.name ?? "" })),
          ]}
        />
        <button
          type="button"
          disabled={busy() || !name().trim() || !convId()}
          onClick={() => void create()}
          class="h-[34px] shrink-0 rounded-md bg-accent px-3 text-[12.5px] font-medium text-white transition-opacity disabled:opacity-40"
        >
          {busy() ? "Creating…" : "Create hook"}
        </button>
      </div>
      <FormError message={err()} />
    </>
  );
}
