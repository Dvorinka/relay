import { A, useParams } from "@solidjs/router";
import { createResource, For, Show, type JSX } from "solid-js";
import { Face, ProjectTile } from "../components/glyphs";
import { SettingsSection } from "../components/settings";
import { Empty, FullPageSpinner, listClass, pageClass } from "../components/ui";
import { statusDefs, StatusDot, statusLabel } from "../features/issues/meta";
import { api } from "../lib/api";
import { messagePreview } from "../lib/text";
import { timeAgo } from "../lib/time";
import { useProjects } from "../stores/projects";

// A person's page: everything the viewer may see of them inside shared
// workspaces. Reached from any author name in chat.
export default function UserProfile() {
  const params = useParams<{ userId: string }>();
  const projects = useProjects();
  const [profile] = createResource(
    () => params.userId,
    (id) => api.userProfile(id),
  );
  const project = (id: string) => projects.projects()?.find((p) => p.id === id);
  const rowClass = "flex items-center gap-3.5 px-4 py-3 transition-colors hover:bg-hover";

  function List<T>(props: { each: T[]; empty: string; children: (item: T) => JSX.Element }) {
    return (
      <Show when={props.each.length > 0} fallback={<p class="text-md text-muted">{props.empty}</p>}>
        <ul class={listClass}>
          <For each={props.each}>{(i) => <li>{props.children(i)}</li>}</For>
        </ul>
      </Show>
    );
  }

  return (
    <Show
      when={profile.latest}
      fallback={
        <Show when={profile.error} fallback={<FullPageSpinner />}>
          <Empty title="This person is not here" note="They left, or you share no workspace with them." />
        </Show>
      }
    >
      {(p) => (
        <div class={pageClass}>
          <header class="mb-8 flex flex-wrap items-center gap-x-5 gap-y-4">
            <Face
              name={p().user.name}
              avatar={p().user.avatar_key ? `/api/files/${p().user.avatar_key}` : null}
              size={84}
            />
            <div class="min-w-0 flex-1">
              <h1 class="truncate text-2xl font-semibold leading-tight tracking-[-0.025em]">{p().user.name}</h1>
              <p class="text-md text-muted">
                {p()
                  .workspaces.map((w) => (w.role === "member" ? w.name : `${w.name} (${w.role})`))
                  .join(", ")}
              </p>
              <p class="text-md text-muted">
                {p().stats.messages} messages, {p().stats.issues} issues, joined {timeAgo(p().user.created_at)}
              </p>
            </div>
          </header>

          <SettingsSection title="Working on">
            <List each={p().issues} empty="No issues assigned.">
              {(i) => (
                <A href={`/app/p/${i.project_id}/i/${i.id}`} class={rowClass}>
                  <ProjectTile project={project(i.project_id) ?? { name: i.project }} size={24} />
                  <span class="min-w-0 flex-1 truncate text-md font-medium">{i.title}</span>
                  <span class="flex shrink-0 items-center gap-1.5 text-sm text-muted">
                    <StatusDot status={i.status} defs={statusDefs(project(i.project_id))} />
                    {statusLabel(i.status, statusDefs(project(i.project_id)))}
                  </span>
                </A>
              )}
            </List>
          </SettingsSection>

          <SettingsSection title="Said lately">
            <List each={p().recent_messages} empty="Nothing yet.">
              {(m) => (
                <A href={`/app/p/${m.project_id}?msg=${m.id}`} class={rowClass}>
                  <ProjectTile project={project(m.project_id) ?? { name: m.project }} size={24} />
                  <span class="min-w-0 flex-1 truncate text-md">{messagePreview(m.body)}</span>
                  <span class="shrink-0 text-sm text-muted">{timeAgo(m.created_at)}</span>
                </A>
              )}
            </List>
          </SettingsSection>

          <SettingsSection title="Mentioned by">
            <List each={p().mentions} empty="Nobody lately.">
              {(m) => (
                <A href={`/app/p/${m.project_id}?msg=${m.id}`} class={rowClass}>
                  <Face name={m.author.name} agent={m.author.kind === "agent"} size={28} />
                  <span class="min-w-0 flex-1 truncate text-md">
                    <span class="font-semibold">{m.author.name}</span> {messagePreview(m.body)}
                  </span>
                  <span class="shrink-0 text-sm text-muted">{timeAgo(m.created_at)}</span>
                </A>
              )}
            </List>
          </SettingsSection>
        </div>
      )}
    </Show>
  );
}
