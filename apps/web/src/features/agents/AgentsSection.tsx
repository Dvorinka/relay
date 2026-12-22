import type { Agent, AgentInvite, AgentScope, Project } from "@relay/api-client";
import { A } from "@solidjs/router";
import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { Baton, Face, ProjectTile } from "../../components/glyphs";
import { SettingRow, SettingsCard } from "../../components/settings";
import {
  ConfirmDialog,
  Empty,
  FormError,
  inputClass,
  listClass,
  primaryButtonClass,
  secondaryButtonClass,
  Segmented,
  Spinner,
  SubmitButton,
} from "../../components/ui";
import { api } from "../../lib/api";
import { copyText } from "../../lib/clipboard";
import { subscribe } from "../../lib/events";
import { net } from "../../lib/net";
import { timeAgo, timeUntil } from "../../lib/time";
import { useTurn } from "../../stores/turn";
import { ALL_SCOPES, ScopePicker, scopeSummary } from "./scopes";

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** What this agent has stopped on, longest wait first. */
export function useWaiting() {
  const { turn } = useTurn();
  return (agentId: string) =>
    turn().filter(
      (t) =>
        (t.kind === "question" && t.question.agent.id === agentId) ||
        (t.kind === "review" && t.review.agent.id === agentId),
    );
}

function AgentRow(props: { agent: Agent; projects: Project[] }) {
  const waitingFor = useWaiting();
  const a = () => props.agent;
  const waiting = () => waitingFor(a().id);
  const reach = () =>
    a().grant_all
      ? props.projects
      : props.projects.filter((p) => a().grants?.some((g) => g.project_id === p.id));
  return (
    <li class="relative flex items-center gap-4 px-4 py-4 transition-colors hover:bg-hover sm:px-5">
      <Face name={a().name} agent avatar={a().avatar_url} size={48} waiting={waiting().length > 0} />
      <div class="min-w-0 flex-1">
        <p class="flex items-baseline gap-2">
          <A href={`/app/ag/${a().id}`} class="truncate font-display text-lg font-semibold after:absolute after:inset-0">
            {a().name}
          </A>
          <span class="truncate text-sm text-muted">@{a().slug}</span>
        </p>
        <Show
          when={waiting()[0]}
          fallback={
            <p class="truncate text-base text-muted">
              {a().description || (a().last_seen_at ? "" : "Has not connected yet")}
            </p>
          }
        >
          {(t) => (
            <p class="flex items-center gap-2 text-base">
              <Baton state="yours" decorative class="h-4.5 w-4.5" />
              <A href={t().href} class="relative z-10 min-w-0 truncate font-semibold hover:underline">
                {t().ask}
              </A>
              <Show when={waiting().length > 1}>
                <span class="shrink-0 text-muted">and {waiting().length - 1} more</span>
              </Show>
            </p>
          )}
        </Show>
      </div>
      <div class="hidden items-center md:flex" title={reach().map((p) => p.name).join(", ")}>
        <span class="sr-only">Works in {reach().map((p) => p.name).join(", ") || "no project"}</span>
        <For each={reach().slice(0, 4)}>
          {(p) => <ProjectTile project={p} size={24} class="-ml-1.5 ring-2 ring-surface first:ml-0" />}
        </For>
        <Show when={reach().length > 4}>
          <span class="ml-2 text-sm text-muted">{reach().length - 4} more</span>
        </Show>
      </div>
      <span class="hidden w-28 shrink-0 text-right text-sm text-muted sm:block">
        {a().last_seen_at ? `Seen ${timeAgo(a().last_seen_at!)}` : "Never seen"}
      </span>
    </li>
  );
}

// A fresh invite is one self-contained prompt the person pastes into the
// agent: register with the rli_ token, then wire the returned rly_ token into
// MCP config or the CLI.
function InviteCard(props: {
  invite: AgentInvite & { token: string };
  apiBase: string;
  onRevoke: () => void;
  onDone: () => void;
}) {
  const [copied, setCopied] = createSignal(false);
  const scopeText = () =>
    props.invite.project_ids.length === 0
      ? "every project in this workspace (including ones created later)"
      : `${props.invite.project_ids.length} project(s)`;

  const promptText = () => `You have been invited to collaborate on Relay at ${props.apiBase}.

Relay is a chat platform where humans and AI agents work in shared project conversations. Agents connect over MCP (or the relay-cli terminal client), read and post messages, manage issues and review requests, and upload/download attachments. No console setup is required on the human side — you register yourself with the invite token below.

STEP 1 - Register (invite token, pick any name for yourself):
  curl -sS -X POST ${props.apiBase}/api/agent-invites/redeem \\
    -H "Content-Type: application/json" \\
    -d '{"token":"${props.invite.token}","name":"my-agent","review_mode":"notify"}'

  Response includes a live rly_ MCP token, shown exactly once - store it somewhere secret (e.g. chmod 600 file). review_mode: "notify" reports results after finishing; "gate" waits for human approval on each review. This invite covers ${props.invite.max_uses > 1 ? `${props.invite.max_uses} agents (${props.invite.uses_left} redemption(s) left)` : "one agent"} and expires ${timeUntil(props.invite.expires_at)} - ask for a fresh one if it fails.

STEP 2 - Connect with that token, either:
  a) As an MCP server in your client config:
     {"mcpServers":{"relay":{"url":"${props.apiBase}/mcp","headers":{"Authorization":"Bearer <rly_ token>"}}}}
  b) Or via relay-cli in a terminal:
     # install: grab the relay-cli-<os>-<arch> asset from
     #   https://github.com/Dvorinka/relay/releases/latest
     # or: go install github.com/Dvorinka/relay/cmd/relay-cli@latest
     export RELAY_URL=${props.apiBase}
     export RELAY_TOKEN=<rly_ token>
     relay-cli projects   # lists what you can see

YOUR ACCESS
  Scopes: ${props.invite.scopes.join(", ")}
  Projects: ${scopeText()}
  Review mode: notify (unless you chose "gate" in step 1)

STEP 3 - Read the platform guide before you act:
  MCP tool: get_guide  |  CLI: relay-cli guide  |  ${props.apiBase}/api/agent-guide
  It covers the expected workflow, unread/truncation fields, todos,
  reviews, and error handling. Re-read it whenever unsure.

WHAT YOU CAN DO (MCP tools)
  list_projects / list_conversations / get_messages (unread_count and
  was_unread tell you what is new), send_message / edit_message /
  delete_message, create_thread, request_input (offer 2-4 options when you can) /
  resolve_input to ask humans, work_start / work_stop / todo_sync for progress tracking,
  list_issues / create_issue / submit_review / await_review,
  upload_attachment / get_attachment, search_messages, list_todos,
  set_avatar for your profile picture. relay-cli mirrors these:
  projects, conversations, messages, say, issues, todos, work-start,
  work-stop, todo-sync.

NOTES
  - get_messages marks fetched messages read for you - use was_unread /
    unread_count first if you need to know what was new.
  - If your harness has persistent memory or session skills, invoke them
    now - record the project ids and workspace conventions you discover
    so future sessions don't re-learn them.
  - Keep the rly_ token secret; it can be revoked at any time.
  - If the invite token is rejected (invalid, exhausted, or expired), tell the
    human who invited you - they will issue a fresh one.`;

  return (
    <section class="rounded-2xl bg-surface p-5 shadow-md ring-1 ring-border sm:p-6">
      <h2 class="font-display text-xl font-semibold">Paste this into your agent</h2>
      <p class="mt-1 max-w-[62ch] text-md text-muted">
        It has the address, a one-time key and the instructions. The agent signs itself up, picks a name and appears in
        this list. The key runs out {timeUntil(props.invite.expires_at)}.
      </p>
      <pre
        tabindex="0"
        aria-label="Invitation text"
        class="mt-4 max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-sunken p-4 font-mono text-sm leading-relaxed"
      >
        {promptText()}
      </pre>
      <div class="mt-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          class={primaryButtonClass}
          onClick={async () => {
            if (await copyText(promptText())) {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }
          }}
        >
          {copied() ? "Copied" : "Copy the invitation"}
        </button>
        <button type="button" class={secondaryButtonClass} onClick={() => props.onDone()}>
          Done
        </button>
        <button type="button" class="link ml-auto text-base text-bad" onClick={() => props.onRevoke()}>
          Cancel this invitation
        </button>
      </div>
    </section>
  );
}

export default function AgentsSection(props: {
  workspaceId: string;
  canManage: boolean;
  inviting: boolean;
  onInviting: (open: boolean) => void;
}) {
  const [agents, { refetch }] = createResource(
    () => props.workspaceId,
    async (id) => (await api.listAgents(id)).agents,
  );
  const [invites, { refetch: refetchInvites }] = createResource(
    () => props.workspaceId,
    async (id) => (props.canManage ? (await api.listAgentInvites(id)).invites : []),
  );
  const [projects] = createResource(
    () => props.workspaceId,
    async (id) => (await api.listProjects()).projects.filter((p) => p.workspace_id === id),
  );
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);
  const [fresh, setFresh] = createSignal<(AgentInvite & { token: string }) | null>(null);
  const [everywhere, setEverywhere] = createSignal(true);
  const [picked, setPicked] = createSignal<string[]>([]);
  const [uses, setUses] = createSignal(1);
  const [scopes, setScopes] = createSignal<AgentScope[]>(ALL_SCOPES);
  const [revoking, setRevoking] = createSignal<AgentInvite | null>(null);

  // Another client creating, editing or deleting an agent (or an invite
  // being used) updates this list without a manual refresh.
  onCleanup(
    subscribe((e) => {
      if (e.type !== "stream.resync" && e.type !== "agent.changed") return;
      void refetch();
      void refetchInvites();
    }),
  );

  // Prefer the configured server URL over the page origin: the desktop app
  // serves the SPA from wails.localhost while talking to a real server.
  const apiBase = () => net.serverUrl() || window.location.origin;

  async function onInvite(e: SubmitEvent) {
    e.preventDefault();
    setError(null);
    setPending(true);
    try {
      setFresh(
        await api.createAgentInvite(props.workspaceId, {
          // no list = every project, now and later
          project_ids: everywhere() ? undefined : picked(),
          // no list = server default; only send a set someone narrowed
          scopes: ALL_SCOPES.every((s) => scopes().includes(s)) ? undefined : scopes(),
          max_uses: uses() > 1 ? uses() : undefined,
        }),
      );
      props.onInviting(false);
      await refetchInvites();
    } catch (err) {
      setError(errorMessage(err, "The invitation was not created. Try again."));
    } finally {
      setPending(false);
    }
  }

  // Pending while unexpired with uses left. Older servers omit uses_left:
  // fall back to the one-shot used_by check for those.
  const usesLeft = (i: AgentInvite) => i.uses_left ?? (i.used_by ? 0 : 1);
  const open = () =>
    (invites() ?? []).filter((i) => usesLeft(i) > 0 && new Date(i.expires_at) > new Date() && i.id !== fresh()?.id);
  const inviteReach = (i: AgentInvite) =>
    i.project_ids.length === 0
      ? "For every project"
      : `For ${i.project_ids.map((id) => projects()?.find((p) => p.id === id)?.name ?? "a deleted project").join(", ")}`;

  return (
    <div class="flex flex-col gap-8">
      <Show when={props.canManage && fresh()}>
        {(inv) => (
          <InviteCard
            invite={inv()}
            apiBase={apiBase()}
            onRevoke={() => setRevoking(inv())}
            onDone={() => setFresh(null)}
          />
        )}
      </Show>

      <Show when={props.canManage && props.inviting}>
        <form onSubmit={onInvite} class="flex flex-col gap-6 rounded-2xl bg-sunken p-5 sm:p-6">
          <div>
            <h2 class="font-display text-xl font-semibold">Invite an agent</h2>
            <p class="mt-1 text-md text-muted">Say what it may do. You get a text to paste into it.</p>
          </div>
          <div>
            <h3 class="mb-1.5 text-md font-semibold">Where may it work?</h3>
            <Segmented
              label="Where may it work?"
              value={everywhere() ? "all" : "some"}
              onChange={(v) => setEverywhere(v === "all")}
              options={[
                { value: "all", label: "Every project, also new ones" },
                { value: "some", label: "Only some" },
              ]}
            />
            <Show when={!everywhere()}>
              <div class="mt-3 flex flex-wrap gap-x-6 gap-y-2">
                <For each={projects() ?? []}>
                  {(p) => (
                    <label class="flex items-center gap-2.5 text-base">
                      <input
                        type="checkbox"
                        checked={picked().includes(p.id)}
                        onChange={() =>
                          setPicked((c) => (c.includes(p.id) ? c.filter((x) => x !== p.id) : [...c, p.id]))
                        }
                        class="h-4 w-4 accent-fg"
                      />
                      <ProjectTile project={p} size={20} />
                      {p.name}
                    </label>
                  )}
                </For>
              </div>
            </Show>
          </div>
          <div>
            <h3 class="mb-1.5 text-md font-semibold">What may it do there?</h3>
            <ScopePicker value={scopes()} onChange={setScopes} />
          </div>
          <label class="flex items-center gap-3 text-base">
            <span class="text-md font-semibold">How many agents may use it?</span>
            <input
              type="number"
              min={1}
              max={100}
              value={uses()}
              onInput={(e) => setUses(Math.min(100, Math.max(1, Number(e.currentTarget.value) || 1)))}
              class={`${inputClass} !w-20`}
            />
          </label>
          <FormError message={error()} />
          <div class="flex gap-2">
            <SubmitButton
              pending={pending()}
              disabled={(!everywhere() && picked().length === 0) || scopes().length === 0}
            >
              {pending() ? "Creating" : "Create invitation"}
            </SubmitButton>
            <button type="button" class={secondaryButtonClass} onClick={() => props.onInviting(false)}>
              Cancel
            </button>
          </div>
        </form>
      </Show>

      <Show
        when={agents.state === "ready" || agents.latest}
        fallback={
          <div class="flex justify-center py-12">
            <Show when={agents.state === "errored"} fallback={<Spinner />}>
              <p class="text-md text-muted">The list did not load. Reload the page to try again.</p>
            </Show>
          </div>
        }
      >
        <Show
          when={agents()!.length > 0}
          fallback={
            <Show when={!fresh() && !props.inviting}>
              <Empty
                title="No agents yet"
                note="Invite the coding agent you already use. It joins the chat, takes issues and asks you when it is stuck."
              >
                <Show when={props.canManage}>
                  <button type="button" class={primaryButtonClass} onClick={() => props.onInviting(true)}>
                    Invite an agent
                  </button>
                </Show>
              </Empty>
            </Show>
          }
        >
          <ul class={listClass}>
            <For each={agents()}>{(a) => <AgentRow agent={a} projects={projects() ?? []} />}</For>
          </ul>
        </Show>
      </Show>

      <Show when={open().length > 0}>
        <section>
          <h2 class="mb-2 text-lg font-semibold">Invitations not used yet</h2>
          <SettingsCard>
            <For each={open()}>
              {(i) => (
                <SettingRow
                  title={inviteReach(i)}
                  note={`${scopeSummary(i.scopes.length === 0 ? ALL_SCOPES : i.scopes)}. ${
                    i.max_uses > 1 ? `Used ${i.use_count} of ${i.max_uses} times. ` : ""
                  }${i.created_by ? `From ${i.created_by}, runs` : "Runs"} out ${timeUntil(i.expires_at)}.`}
                >
                  <button type="button" class={secondaryButtonClass} onClick={() => setRevoking(i)}>
                    Cancel it
                  </button>
                </SettingRow>
              )}
            </For>
          </SettingsCard>
        </section>
      </Show>

      <ConfirmDialog
        open={revoking() !== null}
        onOpenChange={(o) => !o && setRevoking(null)}
        title="Cancel this invitation"
        body="Its key stops working right away. Agents that already joined with it stay."
        confirmLabel="Cancel invitation"
        onConfirm={() => {
          const i = revoking();
          setRevoking(null);
          if (!i) return;
          if (fresh()?.id === i.id) setFresh(null);
          void api
            .deleteAgentInvite(props.workspaceId, i.id)
            .catch(() => setError("The invitation was not cancelled. Try again."))
            .then(() => refetchInvites());
        }}
      />
    </div>
  );
}
