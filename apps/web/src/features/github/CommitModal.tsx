import { createResource, createSignal, For, Show } from "solid-js";
import { api } from "../../lib/api";
import { timeAgo } from "../../lib/time";
import { Modal } from "../../components/Modal";
import { Spinner } from "../../components/ui";
import { ChangedFile, checkState, DiffStat, GhSection, OnGitHub } from "./GitHub";

// In-app commit view - clicking a commit anywhere (rail strip, git log)
// opens this modal instead of sending the user out to github.com.
// Module-level target signal + a host mounted in App, same pattern as
// ProfileModal.

type Target = { projectId: string; repo: string; sha: string } | null;

const [target, setTarget] = createSignal<Target>(null);

export function openCommit(projectId: string, repo: string, sha: string) {
  setTarget({ projectId, repo, sha });
}

export function CommitModalHost() {
  const [detail] = createResource(target, (t) => api.repoCommit(t.projectId, t.repo, t.sha));
  // Reading an errored resource throws, so every read goes through here.
  const ready = () => (detail.state === "ready" ? detail() : undefined);
  const lines = () => (ready()?.commit.message ?? "").split("\n");
  return (
    <Modal
      wide
      open={target() !== null}
      onClose={() => setTarget(null)}
      title={lines()[0] || `Commit ${target()?.sha.slice(0, 7) ?? ""}`}
      note={
        <Show when={ready()?.commit}>
          {(c) => (
            <>
              {c().author}, {timeAgo(c().date)}, <span class="font-mono text-base">{c().sha.slice(0, 7)}</span> in{" "}
              {c().repo?.full_name ?? target()?.repo}
            </>
          )}
        </Show>
      }
      actions={<Show when={ready()?.commit.url}>{(url) => <OnGitHub href={url()} label="Open on GitHub" />}</Show>}
    >
      <Show
        when={ready()}
        fallback={
          <div class="flex justify-center py-10">
            <Show when={detail.error} fallback={<Spinner />}>
              <p class="text-md text-muted">Could not load this commit. Close this and try again in a moment.</p>
            </Show>
          </div>
        }
      >
        {(d) => (
          <>
            <Show when={lines().slice(1).join("\n").trim()}>
              {(rest) => <p class="mt-3 whitespace-pre-wrap text-md [overflow-wrap:anywhere]">{rest()}</p>}
            </Show>
            <div class="mt-6">
              <Show when={d().files.length > 0}>
                <GhSection
                  title="Changed files"
                  count={d().files.length}
                  action={<DiffStat add={d().commit.additions} del={d().commit.deletions} class="text-base" />}
                >
                  <For each={d().files}>{(f) => <ChangedFile {...f} />}</For>
                </GhSection>
              </Show>
              <Show when={d().checks.length > 0}>
                <GhSection title="Checks">
                  <For each={d().checks}>
                    {(ch) => {
                      const s = checkState(ch.status, ch.conclusion);
                      return (
                        <li class="flex items-center gap-3 px-4 py-2">
                          <span class={`h-2.5 w-2.5 shrink-0 rounded-full ${s.dot}`} />
                          <span class="min-w-0 flex-1 truncate text-md">{ch.name}</span>
                          <span class="shrink-0 text-base text-muted">{s.word}</span>
                        </li>
                      );
                    }}
                  </For>
                </GhSection>
              </Show>
            </div>
          </>
        )}
      </Show>
    </Modal>
  );
}
