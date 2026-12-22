import { ApiClientError, type AgentScope, type MintedToken } from "@relay/api-client";
import { A, useNavigate, useParams } from "@solidjs/router";
import { createResource, createSignal, For, Show } from "solid-js";
import { confirmDestructive } from "../components/Confirm";
import { Baton, Face, ProjectTile } from "../components/glyphs";
import { Select } from "../components/Select";
import { CopyValue, PictureRow, SettingRow, SettingsCard, SettingsSection } from "../components/settings";
import {
  Empty,
  FormError,
  FullPageSpinner,
  inputClass,
  pageClass,
  secondaryButtonClass,
  Segmented,
  SubmitButton,
} from "../components/ui";
import { useWaiting } from "../features/agents/AgentsSection";
import { ScopePicker, scopeSummary } from "../features/agents/scopes";
import { api } from "../lib/api";
import { timeAgo } from "../lib/time";
import { useProjects } from "../stores/projects";
import { useSession } from "../stores/session";

// An agent's page: what it is stuck on, where it may work, and (for those who
// run the workspace) the controls. Reached from its name anywhere.
export default function AgentProfile() {
  const params = useParams<{ agentId: string }>();
  const navigate = useNavigate();
  const session = useSession();
  const projects = useProjects();
  const waitingFor = useWaiting();
  const [detail, { refetch }] = createResource(
    () => params.agentId,
    (id) => api.getAgent(id),
  );
  const [error, setError] = createSignal<string | null>(null);
  const [minted, setMinted] = createSignal<MintedToken | null>(null);
  const [adding, setAdding] = createSignal("");
  const [scopes, setScopes] = createSignal<AgentScope[]>(["project:read", "message:read"]);

  const agent = () => detail.latest?.agent;
  const role = () => session.workspaces().find((w) => w.id === agent()?.workspace_id)?.role;
  const canManage = () => role() === "owner" || role() === "admin";
  const project = (id: string) => projects.projects()?.find((p) => p.id === id);
  const waiting = () => waitingFor(params.agentId);
  const free = () =>
    (projects.projects() ?? []).filter(
      (p) => p.workspace_id === agent()?.workspace_id && !agent()?.grants?.some((g) => g.project_id === p.id),
    );

  async function run(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
      await refetch();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "That did not work. Try again.");
    }
  }

  async function remove() {
    const a = agent()!;
    if (
      !(await confirmDestructive({
        title: `Delete ${a.name}`,
        body: "It loses access right away. What it wrote stays.",
        confirmLabel: "Delete agent",
      }))
    )
      return;
    try {
      await api.deleteAgent(a.id);
    } catch (err) {
      // 404 means another client already removed it: the same end state.
      if (!(err instanceof ApiClientError && err.status === 404)) {
        setError("The agent was not deleted. Try again.");
        return;
      }
    }
    navigate("/app/agents");
  }

  return (
    <Show
      when={agent()}
      fallback={
        <Show when={detail.error} fallback={<FullPageSpinner />}>
          <Empty title="This agent is not here" note="It was deleted, or it works in a workspace you are not in.">
            <A href="/app/agents" class={secondaryButtonClass}>
              All agents
            </A>
          </Empty>
        </Show>
      }
    >
      {(a) => (
        <div class={pageClass}>
          <header class="mb-8 flex flex-wrap items-center gap-x-5 gap-y-4">
            <Face name={a().name} agent avatar={a().avatar_url} size={84} waiting={waiting().length > 0} />
            <div class="min-w-0 flex-1">
              <h1 class="truncate text-2xl font-semibold leading-tight tracking-[-0.025em]">{a().name}</h1>
              <p class="text-md text-muted">
                @{a().slug}, {a().last_seen_at ? `seen ${timeAgo(a().last_seen_at!)}` : "has not connected yet"}
              </p>
              <Show when={a().description}>
                <p class="mt-1 max-w-[68ch] text-md">{a().description}</p>
              </Show>
            </div>
          </header>
          <FormError message={error()} />

          <Show when={waiting().length > 0}>
            <SettingsSection title="Waiting on you" note="It stopped here and goes on when you answer.">
              <SettingsCard>
                <For each={waiting()}>
                  {(t) => (
                    <A
                      href={t.href}
                      class="flex items-center gap-3.5 px-4 py-3.5 transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-hover"
                    >
                      <Baton state="yours" decorative class="h-6 w-6" />
                      <span class="min-w-0 flex-1 truncate text-md font-semibold">{t.ask}</span>
                      <span class="shrink-0 text-sm text-muted">{timeAgo(t.since)}</span>
                    </A>
                  )}
                </For>
              </SettingsCard>
            </SettingsSection>
          </Show>

          <SettingsSection title="When it finishes" note="What it does with work that is ready.">
            <Show
              when={canManage()}
              fallback={
                <p class="text-md">
                  {a().review_mode === "gate" ? "Waits until someone approves." : "Reports it and goes on."}
                </p>
              }
            >
              <div>
                <Segmented
                  label="When it finishes"
                  value={a().review_mode === "gate" ? "gate" : "notify"}
                  onChange={(v) => void run(() => api.updateAgent(a().id, { review_mode: v }))}
                  options={[
                    { value: "gate", label: "Waits for approval" },
                    { value: "notify", label: "Reports and goes on" },
                  ]}
                />
              </div>
            </Show>
          </SettingsSection>

          <SettingsSection title="Where it works" note="It sees nothing outside these projects.">
            <Show
              when={a().grant_all || (a().grants?.length ?? 0) > 0}
              fallback={<p class="text-md text-muted">In no project yet, so it can not do anything.</p>}
            >
              <SettingsCard>
                <Show when={a().grant_all}>
                  <SettingRow title="Every project, also new ones" note={scopeSummary(a().grant_scopes ?? [])}>
                    <Show when={canManage()}>
                      <button
                        type="button"
                        class={secondaryButtonClass}
                        onClick={() => void run(() => api.updateAgent(a().id, { grant_all: false }))}
                      >
                        Only some projects
                      </button>
                    </Show>
                  </SettingRow>
                </Show>
                <For each={a().grants}>
                  {(g) => (
                    <SettingRow
                      title={
                        <A href={`/app/p/${g.project_id}`} class="flex w-fit items-center gap-2.5 hover:underline">
                          <ProjectTile project={project(g.project_id) ?? { name: g.project_name }} size={24} />
                          {g.project_name}
                        </A>
                      }
                      note={scopeSummary(g.scopes)}
                    >
                      <Show when={canManage()}>
                        <button
                          type="button"
                          class={secondaryButtonClass}
                          onClick={async () => {
                            if (
                              await confirmDestructive({
                                title: `Take ${a().name} off ${g.project_name}`,
                                body: "It stops seeing this project right away. Its other projects are not affected.",
                                confirmLabel: "Take off",
                              })
                            )
                              void run(() => api.revokeAgentProject(a().id, g.project_id));
                          }}
                        >
                          Take off
                        </button>
                      </Show>
                    </SettingRow>
                  )}
                </For>
              </SettingsCard>
            </Show>
            <Show when={canManage()}>
              <div class="flex flex-wrap items-center gap-2">
                <Show when={free().length > 0}>
                  <Select
                    value={adding()}
                    onChange={setAdding}
                    ariaLabel="Add a project"
                    options={[
                      { value: "", label: "Add a project" },
                      ...free().map((p) => ({ value: p.id, label: p.name })),
                    ]}
                  />
                </Show>
                <Show when={!a().grant_all}>
                  <button
                    type="button"
                    class={secondaryButtonClass}
                    onClick={() => void run(() => api.updateAgent(a().id, { grant_all: true }))}
                  >
                    Let it work everywhere
                  </button>
                </Show>
              </div>
              <Show when={adding()}>
                <form
                  class="flex flex-col gap-4 rounded-xl bg-sunken p-4 sm:p-5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run(async () => {
                      await api.grantAgentProject(a().id, adding(), scopes());
                      setAdding("");
                    });
                  }}
                >
                  <p class="text-md font-semibold">What may it do in {project(adding())?.name}?</p>
                  <ScopePicker value={scopes()} onChange={setScopes} />
                  <div class="flex gap-2">
                    <SubmitButton disabled={scopes().length === 0}>Add project</SubmitButton>
                    <button type="button" class={secondaryButtonClass} onClick={() => setAdding("")}>
                      Cancel
                    </button>
                  </div>
                </form>
              </Show>
            </Show>
          </SettingsSection>

          <SettingsSection title="Keys" note="Each place the agent runs from has its own, so you can cut one off.">
            <Show when={minted()}>{(t) => <CopyValue once label="New key" value={t().token} />}</Show>
            <Show
              when={(detail.latest?.tokens.length ?? 0) > 0}
              fallback={<p class="text-md text-muted">No keys, so it can not connect.</p>}
            >
              <SettingsCard>
                <For each={detail.latest?.tokens}>
                  {(t) => (
                    <SettingRow
                      title={t.name}
                      note={`${t.last_used_at ? `Used ${timeAgo(t.last_used_at)}` : "Never used"}, ${
                        t.expires_at ? `runs out ${new Date(t.expires_at).toLocaleDateString()}` : "does not run out"
                      }`}
                    >
                      <Show when={canManage()}>
                        <button
                          type="button"
                          class={secondaryButtonClass}
                          onClick={async () => {
                            if (
                              await confirmDestructive({
                                title: `Cut off ${t.name}`,
                                body: "Whatever uses this key loses access right away.",
                                confirmLabel: "Cut off",
                              })
                            )
                              void run(() => api.revokeAgentToken(a().id, t.id));
                          }}
                        >
                          Cut off
                        </button>
                      </Show>
                    </SettingRow>
                  )}
                </For>
              </SettingsCard>
            </Show>
            <Show when={canManage()}>
              <form
                class="flex max-w-md gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const name = String(new FormData(form).get("name") ?? "").trim();
                  void run(async () => {
                    setMinted(await api.mintAgentToken(a().id, { name }));
                    form.reset();
                  });
                }}
              >
                <input name="name" required aria-label="Name of the new key" placeholder="laptop" class={inputClass} />
                <SubmitButton>Create a key</SubmitButton>
              </form>
            </Show>
          </SettingsSection>

          <Show when={canManage()}>
            <SettingsSection title="Look">
              <SettingsCard>
                <PictureRow
                  title="Picture"
                  note="Sits inside its frame, instead of the letter"
                  tile={<Face name={a().name} agent avatar={a().avatar_url} size={44} />}
                  url={a().avatar_url}
                  file="agent"
                  canEdit
                  onFile={(f) => run(() => api.uploadAgentAvatar(a().id, f))}
                  onUrl={(u) => run(() => api.uploadImageURL(`/api/agents/${a().id}/avatar`, u))}
                />
              </SettingsCard>
              <div>
                <button type="button" class={`${secondaryButtonClass} text-bad`} onClick={() => void remove()}>
                  Delete agent
                </button>
              </div>
            </SettingsSection>
          </Show>
        </div>
      )}
    </Show>
  );
}
