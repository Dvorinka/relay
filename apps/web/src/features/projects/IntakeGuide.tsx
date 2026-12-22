// IntakeGuide - the setup steps for a support-intake channel. Shows the
// channel's inbound hook (create/rotate inline), the payload contract,
// copy-paste snippets per language, and a ready-made prompt to hand to an
// AI coding agent so it can wire the integration itself.
import type { Channel, InboundHook } from "@relay/api-client";
import { createResource, createSignal, For, Show, type ParentProps } from "solid-js";
import { copyText } from "../../lib/clipboard";
import { api } from "../../lib/api";
import { net } from "../../lib/net";
import { Modal } from "../../components/Modal";
import { CopyValue } from "../../components/settings";
import { FormError, primaryButtonClass, secondaryButtonClass, Segmented, Spinner } from "../../components/ui";

const langTabs = [
  { value: "curl", label: "curl" },
  { value: "javascript", label: "JavaScript" },
  { value: "python", label: "Python" },
  { value: "go", label: "Go" },
  { value: "ai prompt", label: "Prompt for an agent" },
] as const;
type LangTab = (typeof langTabs)[number]["value"];

// snippet builders — each returns the example for its language, with the
// hook URL inlined so the result is paste-ready.
function snippets(url: string): Record<LangTab, string> {
  return {
    curl: `HOOK_URL="${url}"

curl -X POST "$HOOK_URL" \\
  -H "Content-Type: application/json" \\
  -d '{
    "from":    "user-4821",
    "kind":    "bug",
    "subject": "Invoice totals look wrong",
    "key":     "ticket-4821",
    "message": "The sum on invoice #221 is twice the line items."
  }'`,
    javascript: `const res = await fetch("${url}", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    from: user.id,                 // external sender attribution
    kind: report.type,             // "bug" | "feature" | … your own types
    subject: report.title,         // bold heading in Relay
    key: \`ticket-\${report.id}\`, // follow-ups with the same key thread here
    message: report.body,          // markdown rendered
    // attachments: up to 5 — { name, content_type, data: "<base64>" }
  }),
});
// res.json() -> { posted, message_id, threaded, attachments }`,
    python: `import requests

requests.post("${url}", json={
    "from":    user.email,                    # external sender
    "kind":    report.type,                   # "bug" | "feature" | any type
    "subject": report.title,                  # bold heading in Relay
    "key":     f"ticket-{report.id}",         # same key -> same thread
    "message": report.body,
    # attachments: [{"name": "app.log",
    #                "content_type": "text/plain",
    #                "data": base64_bytes}]   # max 5
})`,
    go: `payload, _ := json.Marshal(map[string]any{
    "from":    user.Email,
    "kind":    report.Type, // "bug" | "feature" | your own types
    "subject": report.Title,
    "key":     fmt.Sprintf("ticket-%d", report.ID), // threads follow-ups
    "message": report.Body,
})
req, _ := http.NewRequest(http.MethodPost,
    "${url}", bytes.NewReader(payload))
req.Header.Set("Content-Type", "application/json")
resp, err := http.DefaultClient.Do(req)`,
    "ai prompt": `You are wiring live customer support into our product. Relay
exposes a token-secured intake endpoint; POST JSON to it whenever a user
submits a report, a support message, or a background job hits an error
worth flagging.

Endpoint: POST ${url}
Content-Type: application/json — no auth header; the path token IS the
credential. Keep it in server-side config only (RELAY_INTAKE_URL env var),
never ship it to browsers or mobile clients — proxy through our backend.

Payload fields:
  message | text | body  required — the report text (markdown rendered)
  from                  sender attribution, e.g. "Alice <alice@acme.com>"
  kind                  report type — free-form, you name your own types
                        ("bug", "feature", "incident"). Renders as a
                        colored chip + a kind label. If the hook has a
                        default kind set, omit to inherit it.
  subject               optional bold heading shown above the body —
                        becomes the sub-chat's title
  key                   stable ticket key (your ticket/conversation id).
                        IMPORTANT: the first post with a key opens a
                        dedicated SUB-CHAT under the channel — its own
                        conversation the support team talks inside.
                        Every later post with the same key lands in that
                        sub-chat, not the channel.
  attachments           up to 5: { name, content_type, data } — base64.
                        Use for stack-trace logs and screenshots.

Responses:
  202 { posted, message_id, conversation_id, thread_id, parent_id,
        threaded, attachments }
      thread_id   the ticket's sub-chat (present whenever key was sent)
      threaded    true when this post joined an existing sub-chat
      202 means durable — do not retry; retry only on network error or 5xx
  400 bad_request    malformed JSON, empty body, >5 attachments, oversized
  404 not_found      wrong token or the hook was disabled
  429 rate_limited   back off — budget is 30 posts/minute per token
  503 storage_disabled  attachments sent but the server has no object
                        storage configured — resend without files

Replies back to the customer — pick one or both:
  a) Pull (live chat): GET ${url}/messages?key=<ticket>&after=<last-id>
     returns { messages: [{ id, body, author_name, author_kind
     ("user"|"agent"), from, key, kind, tags, via_hook, parent_id,
     attachments, created_at }] }, oldest first, up to 200.
     Poll each open ticket every few seconds; pass the last seen
     message id as ?after= for deltas. Budget: 120 reads/minute.
     Messages your platform sent come back tagged with via_hook=true —
     skip them; via_hook=false rows are the support team's replies to
     show the customer. Works only while the channel is in live-chat
     mode; receive-only channels answer 403 intake_read_disabled.
  b) Push: create an outbound webhook subscription for "message.created"
     on the project. Relay POSTs { id, type, project_id, occurred_at,
     data: { conversation_id, message } } to your URL, HMAC-SHA256-signed
     via the X-Relay-Signature-256 header — verify it with the
     subscription secret before trusting the body.

IMPORTANT — echo-loop guard: never forward a message back into the
intake endpoint when its tags contain "webhook" (pull mode:
via_hook=true). Those posts already came from our platform and
re-posting them loops forever.

Visibility: everything posted inside a ticket's sub-chat ships to the
customer in chat mode. Keep internal triage notes in the channel or a
separate thread — only customer-facing answers go in the sub-chat.

Multiple report types or products: either send different "kind" values
to this one endpoint, or create a second inbound hook (each has its own
default kind and header template) pointed at the same or a different
channel — e.g. one channel per customer, kinds per report type.

If the emitting system cannot change its JSON shape (Alertmanager,
Grafana, Uptime Kuma), do not build a shim. Edit the hook in project →
Webhooks and set payload_map, e.g.
  {"message":"alerts.*.annotations.description",
   "subject":"alerts.*.labels.alertname",
   "key":"alerts.*.fingerprint",
   "fields":{"host":"host.name"}}
Paths are dot-separated object keys, numeric array indexes, or "*" array
wildcards. Missing paths fall back to the standard fields above.`,
  };
}

// opsSnippet — the structured payload ops channels aggregate. Same
// endpoint, richer shape: kind+service+state drive the status strip.
function opsSnippet(url: string): string {
  return `HOOK_URL="${url}"

# Uptime check, once a minute. state: up, degraded, down or maintenance
curl -X POST "$HOOK_URL" \\
  -H "Content-Type: application/json" \\
  -d '{
    "kind":       "status",
    "service":    "api",
    "state":      "up",
    "latency_ms": 84,
    "env":        "prod",
    "url":        "https://grafana.example.com/d/api",
    "fields":     { "region": "eu-central" }
  }'

# Error tracker. level: debug, info, warn, error or fatal
# The same key keeps one thread per bug
curl -X POST "$HOOK_URL" \\
  -H "Content-Type: application/json" \\
  -d '{
    "kind":    "error",
    "service": "web",
    "level":   "error",
    "release": "v0.9.11",
    "subject": "TypeError: n.items is undefined",
    "message": "stack trace or error detail here",
    "key":     "err-a91f"
  }'`;
}

// chatRepliesSnippet — the pull path shown when the channel is in
// live-chat mode.
function chatRepliesSnippet(url: string): string {
  return `// Ask for new replies on a ticket
const r = await fetch("${url}/messages?key=ticket-4821&after=" + lastId);
const { messages } = await r.json();
// via_hook=true: our own posts coming back, do not show them again
// via_hook=false: a reply from the team, show it to the customer
for (const m of messages) if (!m.via_hook) render(m);`;
}

function Code(props: { text: string; label: string }) {
  const [done, setDone] = createSignal(false);
  return (
    <div class="relative">
      <pre
        aria-label={props.label}
        class="max-h-72 overflow-auto whitespace-pre rounded-xl bg-sunken px-4 py-3.5 pr-20 font-mono text-sm leading-relaxed"
      >
        {props.text}
      </pre>
      <button
        type="button"
        class={`${secondaryButtonClass} absolute right-2.5 top-2.5 !h-7 !px-2.5`}
        onClick={async () => {
          if (await copyText(props.text)) {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          }
        }}
      >
        {done() ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

// One hook row / create row — the token is only visible right after
// create or rotate, so the URL is shown in the amber "shown once" box.
function HookBlock(props: {
  projectId: string;
  channelId: string;
  hook: () => InboundHook | undefined;
  freshUrl: () => string;
  onChanged: () => void;
  onFresh: (url: string) => void;
}) {
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const base = () => (net.serverUrl() || window.location.origin) + "/api/hooks/";

  const create = async () => {
    if (busy()) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api.createInboundHook(props.projectId, {
        name: "support-intake",
        conversation_id: props.channelId,
      });
      props.onFresh(r.url);
      props.onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "create failed");
    } finally {
      setBusy(false);
    }
  };

  const rotate = async () => {
    const h = props.hook();
    if (!h || busy()) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api.rotateInboundHook(h.id!);
      props.onFresh(r.url);
      props.onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "rotate failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="flex flex-col gap-3">
      <Show
        when={props.freshUrl()}
        fallback={
          <div class="flex flex-wrap items-center gap-3">
            <code class="min-w-0 flex-1 truncate rounded-md bg-surface-2 px-3 py-2 font-mono text-sm text-muted">
              {base()}
              {props.hook() ? `${props.hook()!.token_hint}...` : "<token>"}
            </code>
            <button
              type="button"
              disabled={busy()}
              onClick={() => void (props.hook() ? rotate() : create())}
              class={props.hook() ? secondaryButtonClass : primaryButtonClass}
            >
              {busy() ? "One moment" : props.hook() ? "Make a new address" : "Make the address"}
            </button>
          </div>
        }
      >
        <CopyValue once label="The address" value={props.freshUrl()} />
      </Show>
      <Show when={props.hook() && !props.freshUrl()}>
        <p class="text-base text-muted">
          Only the start is kept here. If the full address is lost, make a new one: the old one stops working.
        </p>
      </Show>
      <FormError message={err()} />
    </div>
  );
}

/** What each field in a report is for. */
const FIELDS = [
  ["message", "The report itself. The only one that is required, and Markdown works"],
  ["subject", "A bold heading above it"],
  ["from", "Who it came from, such as a customer's id"],
  ["kind", "Your own word for the type, such as bug or billing"],
  ["key", "The same key keeps every message about one ticket in one thread"],
  ["attachments", "Up to 5 files, each with name, content_type and data in base64"],
] as const;
const OPS_FIELDS = [
  ["service, state", "What is being watched, and whether it is up, degraded, down or in maintenance"],
  ["latency_ms, level", "How long it took to answer, and how serious: debug, info, warn, error or fatal"],
  ["env, release, url, at", "Where it runs, which version, a link to the source and when it happened"],
  ["fields", "Anything else, as names and values"],
] as const;

function Step(props: ParentProps<{ n: number; title: string; note?: string }>) {
  return (
    <li class="grid gap-x-4 sm:grid-cols-[28px_minmax(0,1fr)]">
      <span
        aria-hidden="true"
        class="grid h-7 w-7 place-items-center rounded-full bg-fg text-base font-semibold text-bg max-sm:mb-2"
      >
        {props.n}
      </span>
      <div class="min-w-0">
        <h3 class="text-lg font-semibold leading-7">{props.title}</h3>
        <Show when={props.note}>
          <p class="text-base text-muted">{props.note}</p>
        </Show>
        <div class="mt-3">{props.children}</div>
      </div>
    </li>
  );
}

export function IntakeGuide(props: {
  projectId: string;
  channel: () => Channel | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMode: (mode: "" | "receive" | "chat" | "ops") => void;
}) {
  const [hooks, { refetch }] = createResource(
    () => (props.open ? props.projectId : null),
    (id) => api.listInboundHooks(id).then((r) => r.hooks),
  );
  const hook = () =>
    (hooks() ?? []).find((h) => h.conversation_id === props.channel()?.id);
  const [freshUrl, setFreshUrl] = createSignal("");
  const [tab, setTab] = createSignal<LangTab>("curl");

  const base = () => (net.serverUrl() || window.location.origin) + "/api/hooks/";
  const url = () => freshUrl() || base() + "<token>";
  const opsMode = () => props.channel()?.intake_mode === "ops";
  const body = () =>
    opsMode() && tab() === "curl" ? opsSnippet(url()) : snippets(url())[tab()];

  const chat = () => props.channel()?.intake_mode === "chat";
  const fields = () => (opsMode() ? [...FIELDS, ...OPS_FIELDS] : FIELDS);

  return (
    <Modal
      wide
      open={props.open}
      onClose={() => props.onOpenChange(false)}
      title={opsMode() ? "Connect your services" : "Take in reports from your product"}
      note={
        opsMode()
          ? `Uptime checks, errors and deploys land in ${props.channel()?.name ?? "this channel"} and drive its status strip.`
          : `Anything your product sends lands in ${props.channel()?.name ?? "this channel"}, one thread per ticket.`
      }
      footer={
        <div class="flex flex-wrap items-center gap-3">
          <p class="min-w-[min(100%,16rem)] flex-1 text-base text-muted">
            Agents can read what arrives. Block them in the channel's menu if this should stay between people.
          </p>
          <button
            type="button"
            class={`${secondaryButtonClass} !text-bad`}
            onClick={() => {
              props.onMode("");
              props.onOpenChange(false);
            }}
          >
            Stop taking reports
          </button>
        </div>
      }
    >
      <ol class="mt-6 flex flex-col gap-9">
        <Step
          n={1}
          title="Make the address"
          note="Anyone who has it can post here, so keep it on your server and out of browsers and apps."
        >
          <Show when={!hooks.loading || hooks.latest} fallback={<Spinner class="h-4 w-4" />}>
            <HookBlock
              projectId={props.projectId}
              channelId={props.channel()?.id ?? ""}
              hook={hook}
              freshUrl={freshUrl}
              onChanged={refetch}
              onFresh={setFreshUrl}
            />
          </Show>
        </Step>

        <Step n={2} title="Send something to it" note="A POST with JSON. The address above is already filled in.">
          <Segmented label="Example" value={tab()} onChange={setTab} options={langTabs} class="mb-2.5" />
          <Code text={body()} label="Example" />
          <details class="mt-3">
            <summary class="cursor-pointer text-md font-medium">Every field you can send</summary>
            <dl class="mt-3 grid gap-x-5 gap-y-2 text-base sm:grid-cols-[auto_minmax(0,1fr)]">
              <For each={fields()}>
                {([name, what]) => (
                  <>
                    <dt class="font-mono text-sm leading-6">{name}</dt>
                    <dd class="text-muted">{what}.</dd>
                  </>
                )}
              </For>
            </dl>
            <p class="mt-4 text-base text-muted">
              Does your tool send its own shape, as Grafana does? Open project settings, find this address under
              "Let software post here", and map its fields to these.
            </p>
          </details>
        </Step>

        <Show
          when={!opsMode()}
          fallback={
            <Step n={3} title="Watch the strip">
              <p class="text-md text-muted">
                It shows the latest state of each service and the worst state of each day for a month. Agents read the
                same thing with the <code class="font-mono text-sm">ops_summary</code> tool, and your own dashboards
                can fetch it from <code class="font-mono text-sm">/api/conversations/{props.channel()?.id}/ops</code>.
              </p>
            </Step>
          }
        >
          <Step n={3} title="Send replies back">
            <Show
              when={chat()}
              fallback={
                <p class="text-md text-muted">
                  Replies stay in Relay for now. To let your product fetch them, choose the live chat option in the
                  channel's menu. To have them sent to you instead, add "New message" under "Send events out" in
                  project settings.
                </p>
              }
            >
              <p class="mb-3 text-md text-muted">
                What the team writes in a ticket's thread is what the customer sees, so keep internal notes out of it.
                Your product asks for new replies at the same address, up to 120 times a minute.
              </p>
              <Code text={chatRepliesSnippet(url())} label="Fetching replies" />
              <p class="mt-3 text-base text-muted">
                Never send a message marked <code class="font-mono text-sm">via_hook</code> back here. It came from
                your product, and it would go round for ever.
              </p>
            </Show>
          </Step>
        </Show>
      </ol>
    </Modal>
  );
}
