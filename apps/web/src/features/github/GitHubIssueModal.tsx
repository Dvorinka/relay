import { createResource, createSignal, For, Show } from "solid-js";
import { api } from "../../lib/api";
import { Markdown } from "../../lib/markdown";
import { timeAgo } from "../../lib/time";
import { Modal } from "../../components/Modal";
import { Field, FormError, inputClass, primaryButtonClass, secondaryButtonClass, Spinner } from "../../components/ui";
import { GhAuthor, GhIssueMeta, GhState, OnGitHub } from "./GitHub";

// In-app GitHub issue view — workspace Issues rows that are not mirrored
// open this instead of dead-ending on the project's issues view.
// Same host pattern as CommitModal.

type Target = { projectId: string; repo: string; number: number } | null;

const [target, setTarget] = createSignal<Target>(null);

export function openGhIssue(projectId: string, repo: string, number: number) {
  setTarget({ projectId, repo, number });
}

export function GitHubIssueModalHost() {
  return (
    <Show when={target()} keyed>
      {(t) => (
        <GitHubIssueModal
          projectId={t.projectId}
          repo={t.repo}
          number={t.number}
          onClose={() => setTarget(null)}
        />
      )}
    </Show>
  );
}

function GitHubIssueModal(props: {
  projectId: string;
  repo: string;
  number: number;
  onClose: () => void;
}) {
  const [detail, { refetch, mutate }] = createResource(
    () => `${props.repo}#${props.number}`,
    () => api.issueDetail(props.projectId, props.repo, props.number),
  );
  const [body, setBody] = createSignal("");
  const [busy, setBusy] = createSignal<"comment" | "state" | null>(null);
  const [error, setError] = createSignal("");
  const issue = () => (detail.error ? undefined : detail()?.issue);

  // Inline title/body editor — PATCH issues/{n} upstream.
  const [editing, setEditing] = createSignal(false);
  const [editBusy, setEditBusy] = createSignal(false);
  const [draftTitle, setDraftTitle] = createSignal("");
  const [draftBody, setDraftBody] = createSignal("");
  const startEdit = () => {
    const iss = issue();
    if (!iss) return;
    setDraftTitle(iss.title);
    setDraftBody(iss.body);
    setEditing(true);
  };
  const saveEdit = async () => {
    const iss = issue();
    if (!iss || editBusy() || !draftTitle().trim()) return;
    setEditBusy(true);
    setError("");
    try {
      const r = await api.updateGitHubIssue(props.projectId, props.repo, {
        number: iss.number,
        title: draftTitle().trim(),
        body: draftBody(),
      });
      mutate((d) =>
        d
          ? { ...d, issue: { ...d.issue, title: r.title, body: r.body } }
          : d,
      );
      setEditing(false);
    } catch {
      setError("Could not save the issue");
    } finally {
      setEditBusy(false);
    }
  };

  const postComment = async () => {
    const text = body().trim();
    if (!text || busy()) return;
    setBusy("comment");
    setError("");
    try {
      await api.commentOnIssue(props.projectId, props.repo, props.number, text);
      setBody("");
      refetch();
    } catch {
      setError("Could not post the comment");
    } finally {
      setBusy(null);
    }
  };

  const toggleState = async () => {
    const iss = issue();
    if (!iss || busy()) return;
    const next = iss.state === "open" ? "closed" : "open";
    setBusy("state");
    setError("");
    try {
      await api.setIssueState(props.projectId, props.repo, props.number, next);
      mutate((d) =>
        d ? { ...d, issue: { ...d.issue, state: next } } : d,
      );
    } catch {
      setError(`Could not ${next === "closed" ? "close" : "reopen"} the issue`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal
      wide
      open
      onClose={props.onClose}
      title={issue()?.title ?? `Issue #${props.number}`}
      note={
        <>
          #{props.number} in {props.repo}
        </>
      }
      actions={<Show when={issue()?.url}>{(url) => <OnGitHub href={url()} label="Open on GitHub" />}</Show>}
      footer={
        <Show when={issue()}>
          {(iss) => (
            <>
              <textarea
                value={body()}
                onInput={(e) => setBody(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void postComment();
                }}
                rows={2}
                aria-label="Comment"
                placeholder="Comment on GitHub"
                class={`${inputClass} resize-y`}
              />
              <div class="mt-2 flex flex-wrap items-center justify-end gap-2">
                <span class="mr-auto">
                  <FormError message={error()} />
                </span>
                <button type="button" disabled={busy() !== null} onClick={toggleState} class={secondaryButtonClass}>
                  {busy() === "state" ? "Saving" : iss().state === "open" ? "Close issue" : "Reopen issue"}
                </button>
                <button
                  type="button"
                  disabled={busy() !== null || !body().trim()}
                  onClick={postComment}
                  class={primaryButtonClass}
                >
                  {busy() === "comment" ? "Posting" : "Comment"}
                </button>
              </div>
            </>
          )}
        </Show>
      }
    >
      <Show
        when={issue()}
        fallback={
          <div class="flex justify-center py-10">
            <Show when={detail.error} fallback={<Spinner />}>
              <p class="text-md text-muted">Could not load this issue. Close this and try again in a moment.</p>
            </Show>
          </div>
        }
      >
        {(iss) => (
          <>
            <div class="mt-3 flex flex-wrap items-center gap-2 text-md text-muted">
              <GhState state={iss().state} />
              Opened by
              <GhAuthor author={iss().author} url={iss().avatar_url} type={iss().author_type} />
              <span>
                {timeAgo(iss().created_at)}
                <Show when={iss().milestone}>{(m) => <>, for {m()}</>}</Show>
              </span>
              <Show when={!editing()}>
                <button
                  type="button"
                  onClick={startEdit}
                  class="ml-auto text-base underline decoration-border-hi underline-offset-4 hover:text-fg"
                >
                  Edit
                </button>
              </Show>
            </div>
            <div class="mt-3">
              <GhIssueMeta
                projectId={props.projectId}
                repo={props.repo}
                number={iss().number}
                labels={iss().labels ?? []}
                assignees={iss().assignees ?? []}
                onApplied={(r) =>
                  mutate((d) =>
                    d ? { ...d, issue: { ...d.issue, labels: r.labels, assignees: r.assignees } } : d,
                  )
                }
              />
            </div>

            <Show
              when={editing()}
              fallback={
                <Show when={iss().body?.trim()}>
                  <div class="markdown mt-5 text-md">
                    <Markdown body={iss().body} />
                  </div>
                </Show>
              }
            >
              <div class="mt-5 flex flex-col gap-4">
                <Field label="Title">
                  <input
                    value={draftTitle()}
                    onInput={(e) => setDraftTitle(e.currentTarget.value)}
                    class={inputClass}
                  />
                </Field>
                <Field label="Description">
                  <textarea
                    value={draftBody()}
                    onInput={(e) => setDraftBody(e.currentTarget.value)}
                    rows={8}
                    class={`${inputClass} resize-y`}
                  />
                </Field>
                <div class="flex gap-2">
                  <button
                    type="button"
                    disabled={editBusy() || !draftTitle().trim()}
                    onClick={() => void saveEdit()}
                    class={primaryButtonClass}
                  >
                    {editBusy() ? "Saving" : "Save"}
                  </button>
                  <button
                    type="button"
                    disabled={editBusy()}
                    onClick={() => setEditing(false)}
                    class={secondaryButtonClass}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </Show>

            <Show when={(detail()?.comments.length ?? 0) > 0}>
              <h3 class="mt-8 text-lg font-semibold">
                {detail()!.comments.length === 1 ? "1 comment" : `${detail()!.comments.length} comments`}
              </h3>
              <ul class="divide-y divide-border">
                <For each={detail()!.comments}>
                  {(cm) => (
                    <li class="py-4">
                      <p class="flex items-center gap-2 text-base text-muted">
                        <GhAuthor author={cm.author} url={cm.avatar_url} type={cm.author_type} />
                        {timeAgo(cm.created_at)}
                      </p>
                      <div class="markdown mt-1.5 text-md">
                        <Markdown body={cm.body} />
                      </div>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </>
        )}
      </Show>
    </Modal>
  );
}
