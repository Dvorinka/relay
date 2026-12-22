import { createEffect, createResource, createSignal, For, Show } from "solid-js";
import { A, useNavigate, useParams } from "@solidjs/router";
import type { Channel, Conversation as ApiConversation } from "@relay/api-client";
import { api } from "../../lib/api";
import { subscribe } from "../../lib/events";
import { onCleanup } from "solid-js";
import { copyText } from "../../lib/clipboard";
import { confirmDestructive } from "../../components/Confirm";
import { Menu, MenuItem } from "../../components/Menu";
import { secondaryButtonClass, Spinner } from "../../components/ui";
import { Select } from "../../components/Select";
import {
  CheckIcon,
  LinkIcon,
  LockIcon,
  MailIcon,
  PencilIcon,
  TrashIcon,
} from "../../components/icons";
import { Conversation } from "../conversations/Conversation";
import { useProjects } from "../../stores/projects";
import { ProjectHead } from "./ProjectHead";
import { IntakeGuide } from "./IntakeGuide";
import { EmailAlerts } from "./EmailAlerts";
import { OpsBar } from "../../components/OpsBar";
import { clearPresenceTarget, setPresenceTarget } from "../../stores/presence";

// ChannelPage renders one persistent side channel: the same message surface
// as the project chat, headed by channel controls (rename, agent access,
// delete).
export default function ChannelPage() {
  const params = useParams<{ projectId: string; channelId: string }>();
  const navigate = useNavigate();
  const [channels, { refetch }] = createResource(
    () => params.projectId,
    (id) => api.listChannels(id).then((r) => r.channels),
  );
  const [agents] = createResource(
    () => params.projectId,
    (id) => api.listProjectAgents(id).then((r) => r.agents),
  );
  const unsub = subscribe((e) => {
    if (e.type === "stream.resync") {
      refetch();
      return;
    }
    if (e.project_id === params.projectId && e.type.startsWith("channel.")) {
      refetch();
    }
  });
  onCleanup(unsub);

  const projects = useProjects();
  const project = () => projects.projects()?.find((p) => p.id === params.projectId);
  const channel = () => channels()?.find((c) => c.id === params.channelId);

  // Assert this channel as the tab's viewing target for project presence.
  // Params are reactive; because the viewer key is per tab, asserting the new
  // channel atomically replaces the old one server-side.
  let viewingTarget: { projectId: string; conversationId: string } | undefined;
  createEffect(() => {
    const next = {
      projectId: params.projectId,
      conversationId: params.channelId,
    };
    if (
      !viewingTarget ||
      viewingTarget.projectId !== next.projectId ||
      viewingTarget.conversationId !== next.conversationId
    ) {
      setPresenceTarget(next.projectId, next.conversationId);
    }
    viewingTarget = next;
  });
  onCleanup(() => {
    if (viewingTarget) {
      clearPresenceTarget(viewingTarget.projectId, viewingTarget.conversationId);
    }
  });

  const [renaming, setRenaming] = createSignal(false);
  const [draft, setDraft] = createSignal("");
  const [copied, setCopied] = createSignal(false);
  const [guideOpen, setGuideOpen] = createSignal(false);
  const [alertsOpen, setAlertsOpen] = createSignal(false);
  const alertCount = () => channel()?.email_alerts?.length ?? 0;

  async function rename() {
    const ch = channel();
    const name = draft().trim();
    if (!ch || !name || name === ch.name) {
      setRenaming(false);
      return;
    }
    await api.updateChannel(ch.id, { name }).catch(() => {});
    setRenaming(false);
    refetch();
  }

  async function toggleAgents() {
    const ch = channel();
    if (!ch) return;
    await api
      .updateChannel(ch.id, { agents_blocked: !ch.agents_blocked })
      .catch(() => {});
    refetch();
  }

  async function setDefaultAgent(agentId: string) {
    const ch = channel();
    if (!ch || (ch.default_agent_id ?? "") === agentId) return;
    await api
      .updateChannel(ch.id, { default_agent_id: agentId })
      .catch(() => {});
    refetch();
  }

  const defaultAgentOptions = () => [
    { value: "", label: "Nobody by default" },
    ...(agents() ?? []).map((a) => {
      const canRead = (a.grant_scopes ?? []).includes("message:read");
      return {
        value: a.id,
        label: a.name,
        hint: canRead ? a.slug : "Cannot read messages",
        disabled: !canRead,
      };
    }),
  ];

  async function setIntake(mode: "" | "receive" | "chat" | "ops") {
    const ch = channel();
    if (!ch) return;
    await api.updateChannel(ch.id, { intake_mode: mode }).catch(() => {});
    refetch();
    // Any activation opens the setup guide — the mode is pointless
    // without a hook wired to the channel.
    if (mode !== "") setGuideOpen(true);
  }

  async function remove() {
    const ch = channel();
    if (!ch) return;
    const ok = await confirmDestructive({
      title: `Delete ${ch.name ?? "this channel"}`,
      body: "All messages in this channel are deleted permanently. Threads and other channels are unaffected.",
      confirmLabel: "Delete channel",
    });
    if (!ok) return;
    await api.deleteChannel(ch.id).catch(() => {});
    navigate(`/app/p/${params.projectId}`);
  }

  const mode = () => channel()?.intake_mode ?? "";
  const MODES = [
    { value: "", label: "Nothing", note: "Only your team and agents post here" },
    { value: "receive", label: "Reports", note: "Products post reports, replies stay in Relay" },
    { value: "chat", label: "Live chat", note: "Reports, and your replies go back to the sender" },
    { value: "ops", label: "Alerts", note: "Monitors and CI post events with a status board" },
  ] as const;

  return (
    <div class="flex h-full min-h-0 flex-col">
      <ProjectHead
        projectId={params.projectId}
        project={project()}
        title={
          <Show
            when={!renaming()}
            fallback={
              <input
                ref={(el) => queueMicrotask(() => el.focus())}
                value={draft()}
                aria-label="Channel name"
                onInput={(e) => setDraft(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void rename();
                  if (e.key === "Escape") setRenaming(false);
                }}
                onBlur={() => void rename()}
                maxLength={60}
                class="h-8 rounded-md border border-border bg-surface px-2 text-md font-semibold text-fg outline-none focus:border-fg"
              />
            }
          >
            {channel()?.name ?? "Channel"}
          </Show>
        }
        note={
          <>
            Channel in{" "}
            <A href={`/app/p/${params.projectId}`} class="link">
              {project()?.name ?? "this project"}
            </A>
            <Show when={channel()?.agents_blocked}>. Agents cannot read it.</Show>
          </>
        }
      >
        <Show when={(agents()?.length ?? 0) > 0 && !channel()?.agents_blocked}>
          <span class="flex items-center gap-1.5 text-sm text-muted">
            Answered by
            <Select
              value={channel()?.default_agent_id ?? ""}
              options={defaultAgentOptions()}
              onChange={(v) => void setDefaultAgent(v)}
              ariaLabel="Agent that answers messages nobody else is mentioned in"
              align="right"
              triggerClass="h-9 rounded-md border border-border bg-surface px-2.5 text-base font-semibold text-fg outline-none transition-colors hover:border-border-hi"
            />
          </span>
        </Show>
        <Show when={mode()}>
          <button type="button" class={secondaryButtonClass} onClick={() => setGuideOpen(true)}>
            Setup guide
          </button>
        </Show>
        <Menu label="Channel" width="w-80 max-w-[calc(100vw-2rem)]">
          <MenuItem
            icon={PencilIcon}
            onClick={() => {
              setDraft(channel()?.name ?? "");
              setRenaming(true);
            }}
          >
            Rename
          </MenuItem>
          <MenuItem
            icon={MailIcon}
            onClick={() => setAlertsOpen(true)}
            note={alertCount() > 0 ? `${alertCount()} ${alertCount() === 1 ? "person gets" : "people get"} every message` : undefined}
          >
            Email alerts
          </MenuItem>
          <MenuItem
            stay
            icon={copied() ? CheckIcon : LinkIcon}
            onClick={async () => {
              if (await copyText(params.channelId)) {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }
            }}
            note="For an agent that should post here"
          >
            {copied() ? "Copied" : "Copy channel ID"}
          </MenuItem>
          <MenuItem
            stay
            icon={LockIcon}
            pressed={!channel()?.agents_blocked}
            onClick={() => void toggleAgents()}
            note="Off hides this channel from every agent"
          >
            Agents can read and post
          </MenuItem>
          <fieldset class="mt-1 border-t border-border px-2.5 pb-1 pt-2.5">
            <legend class="sr-only">What other software can send here</legend>
            <p class="text-sm font-semibold text-muted" aria-hidden="true">What other software can send here</p>
            <For each={MODES}>
              {(o) => (
                <label class="-mx-1 flex cursor-pointer items-start gap-2.5 rounded-md px-1 py-1.5 text-base hover:bg-hover">
                  <input
                    type="radio"
                    name="intake"
                    checked={mode() === o.value}
                    onChange={() => void setIntake(o.value)}
                    class="mt-1 accent-fg"
                  />
                  <span>
                    {o.label}
                    <span class="block text-sm text-muted">{o.note}</span>
                  </span>
                </label>
              )}
            </For>
          </fieldset>
          <div class="mt-1 border-t border-border pt-1">
            <MenuItem icon={TrashIcon} danger onClick={() => void remove()}>
              Delete channel
            </MenuItem>
          </div>
        </Menu>
      </ProjectHead>
      <div class="flex min-h-0 flex-1">
        <Show
          when={channel()}
          keyed
          fallback={
            <div class="flex flex-1 items-center justify-center">
              <Show when={channels.loading} fallback={<p class="text-base text-muted">Channel not found</p>}>
                <Spinner class="h-4 w-4" />
              </Show>
            </div>
          }
        >
          {(ch: Channel) => (
            <div class="flex min-h-0 flex-1 flex-col">
              <Show when={ch.intake_mode === "ops"}>
                <OpsBar
                  conversationId={ch.id}
                  projectId={params.projectId}
                  onSetup={() => setGuideOpen(true)}
                />
              </Show>
              <Conversation
                projectId={params.projectId}
                conversation={ch as ApiConversation}
                label={ch.name ?? undefined}
              />
            </div>
          )}
        </Show>
      </div>
      <IntakeGuide
        projectId={params.projectId}
        channel={channel}
        open={guideOpen()}
        onOpenChange={setGuideOpen}
        onMode={(m) => void setIntake(m)}
      />
      <EmailAlerts
        channel={channel}
        open={alertsOpen()}
        onOpenChange={setAlertsOpen}
        onSaved={refetch}
      />
    </div>
  );
}
