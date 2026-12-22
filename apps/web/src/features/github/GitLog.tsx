import { A } from "@solidjs/router";
import { createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { api } from "../../lib/api";
import { Empty, inputClass, primaryButtonClass, Spinner } from "../../components/ui";
import { Select } from "../../components/Select";
import { CommitRow, GhSection } from "./GitHub";
import { dayLabel } from "../../lib/time";

// GitLog: commit history for a linked repository — repo switcher when several
// are linked, branch picker, then the commit list with GitHub links. This is
// the "git log" surface; the file tree lives under Code.
export function GitLog(props: { projectId: string }) {
  const [repos] = createResource(
    () => props.projectId,
    async (id) => {
      try {
        return (await api.listProjectRepos(id)).repos;
      } catch {
        return [];
      }
    },
  );
  const [repo, setRepo] = createSignal<string | null>(null);
  const [branch, setBranch] = createSignal<string | null>(null);

  const activeRepo = () => repo() ?? repos()?.[0]?.full_name ?? null;

  const [branches] = createResource(
    () => activeRepo(),
    async (r) => {
      if (!r) return null;
      return api.repoBranches(props.projectId, r).catch(() => null);
    },
  );
  const activeBranch = () =>
    branch() ?? branches()?.default_branch ?? null;

  const [log] = createResource(
    () =>
      activeRepo() && activeBranch()
        ? `${activeRepo()}@${activeBranch()}`
        : null,
    async () => {
      const r = activeRepo();
      if (!r) return null;
      return api.repoCommits(props.projectId, r, activeBranch() ?? undefined);
    },
  );

  // Commits under the day they were made, like the rest of the app's history.
  const days = () => {
    const out: { day: string; commits: NonNullable<typeof log.latest>["commits"] }[] = [];
    for (const c of log.latest?.commits ?? []) {
      const day = dayLabel(c.date);
      if (out.at(-1)?.day === day) out.at(-1)!.commits.push(c);
      else out.push({ day, commits: [c] });
    }
    return out;
  };

  return (
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-[1060px] px-4 py-7 sm:px-6">
        <Show
          when={(repos()?.length ?? 0) > 0}
          fallback={
            <Show
              when={repos()}
              fallback={
                <div class="flex justify-center py-16">
                  <Spinner />
                </div>
              }
            >
              <Empty title="No repository linked yet" note="Link one and its history shows up here.">
                <A href={`/app/p/${props.projectId}?view=development`} class={primaryButtonClass}>
                  Link a repository
                </A>
              </Empty>
            </Show>
          }
        >
          <div class="mb-6 flex flex-wrap items-center gap-2">
            <Show when={(repos()?.length ?? 0) > 1}>
              <Select
                ariaLabel="Repository"
                value={activeRepo() ?? ""}
                onChange={(v) => {
                  setRepo(v);
                  setBranch(null);
                }}
                class="max-w-full"
                triggerClass={`${inputClass} !w-auto max-w-full`}
                options={(repos() ?? []).map((r) => ({ value: r.full_name, label: r.full_name }))}
              />
            </Show>
            <Show when={(branches()?.branches.length ?? 0) > 0}>
              <Select
                ariaLabel="Branch"
                value={activeBranch() ?? ""}
                onChange={setBranch}
                class="max-w-full"
                triggerClass={`${inputClass} !w-auto max-w-full font-mono`}
                options={(branches()?.branches ?? []).map((b) => ({ value: b.name, label: b.name }))}
              />
            </Show>
          </div>
          <Switch
            fallback={
              <div class="flex justify-center py-16">
                <Spinner />
              </div>
            }
          >
            <Match when={log.error || branches() === null}>
              <Empty title="Could not load the commits" note="GitHub did not answer. Pick another branch, or try again in a moment." />
            </Match>
            <Match when={log.latest && log.latest.commits.length === 0}>
              <Empty title="No commits on this branch" />
            </Match>
            <Match when={log.latest}>
              <For each={days()}>
                {(d) => (
                  <GhSection title={d.day}>
                    <For each={d.commits}>
                      {(cm) => <CommitRow {...cm} repo={activeRepo() ?? ""} projectId={props.projectId} />}
                    </For>
                  </GhSection>
                )}
              </For>
            </Match>
          </Switch>
        </Show>
      </div>
    </div>
  );
}
