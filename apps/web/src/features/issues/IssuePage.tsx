import type {
  AgentReview,
  Issue,
  IssueActivity,
  UpdateIssueRequest,
} from "@relay/api-client";
import { A, useParams } from "@solidjs/router";
import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { Baton, Face } from "../../components/glyphs";
import { FormError, secondaryButtonClass, Spinner } from "../../components/ui";
import { useTurn } from "../../stores/turn";
import { ProjectHead, useBaton } from "../projects/ProjectHead";
import { Select } from "../../components/Select";
import { api } from "../../lib/api";
import { subscribe } from "../../lib/events";
import { Markdown } from "../../lib/markdown";
import { timeAgo } from "../../lib/time";
import { Conversation } from "../conversations/Conversation";
import { ReviewStatus } from "../reviews/Reviews";
import { statusDefs } from "./meta";
import { AssigneeSelect, LabelsPicker, PrioritySelect, StatusSelect } from "./fields";
import { GitHubBadge, LabelChip, statusLabel } from "./meta";

function activityText(a: IssueActivity): string {
  const payload = a.payload ?? {};
  const from = typeof payload["from"] === "string" ? payload["from"] : null;
  const to = typeof payload["to"] === "string" ? payload["to"] : null;
  const field =
    typeof payload["field"] === "string" ? payload["field"] : null;
  switch (a.kind) {
    case "created":
      return "created this";
    case "status_changed":
      return from && to
        ? `moved it from ${statusLabel(from)} to ${statusLabel(to)}`
        : "changed status";
    case "field_changed":
      if (field && (from !== null || to !== null)) {
        return `changed ${field} from ${from ?? "none"} to ${to ?? "none"}`;
      }
      return field ? `changed ${field}` : "updated fields";
    case "commented":
      return "commented";
    case "from_message":
      return "made this from a message";
    default:
      return a.kind.replaceAll("_", " ");
  }
}

// Compact list of agent work reviews linked to this issue; clicking through
// lands on the project's Reviews tab.
function IssueReviews(props: { issueId: string; projectId: string }) {
  const { turn } = useTurn();
  const [data] = createResource(
    () => props.issueId,
    (id) => api.issueReviews(id).then((r) => r.reviews),
  );
  return (
    <Show when={(data() ?? []).length > 0}>
      <h2 class="mb-2 text-lg font-semibold lg:mt-9">Reviews</h2>
      <ul class="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface shadow-sm">
        <For each={data() ?? []}>
          {(r: AgentReview) => (
            <li>
              <A
                href={`/app/p/${props.projectId}?view=reviews&review=${r.id}`}
                class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 transition-colors hover:bg-hover"
              >
                <Face name={r.agent?.name ?? "?"} agent avatar={r.agent?.avatar_url} size={28} />
                <span class="min-w-0 flex-1 basis-48">
                  <span class="block truncate text-md font-medium">{r.title}</span>
                  <span class="block text-sm text-muted">
                    {r.agent?.name} {timeAgo(r.created_at)}
                  </span>
                </span>
                <ReviewStatus status={r.status} yours={turn().some((t) => t.id === r.id)} />
              </A>
            </li>
          )}
        </For>
      </ul>
    </Show>
  );
}

function ActivityFeed(props: { activity: IssueActivity[] }) {
  return (
    <ul class="flex flex-col gap-3">
      <For
        each={props.activity}
        fallback={<li class="text-base text-muted">Nothing has happened yet</li>}
      >
        {(a) => (
          <li class="flex gap-2.5 text-base">
            <Face name={a.actor?.name ?? "?"} agent={a.actor?.kind === "agent"} size={22} />
            <p class="min-w-0 text-muted">
              <span class="font-medium text-fg">{a.actor?.name ?? "Someone"}</span> {activityText(a)}{" "}
              <span class="text-sm" title={new Date(a.created_at).toLocaleString()}>
                {timeAgo(a.created_at)}
              </span>
            </p>
          </li>
        )}
      </For>
    </ul>
  );
}

function EditableTitle(props: {
  issue: Issue;
  saving: boolean;
  onSave: (title: string) => Promise<void>;
}) {
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal("");

  function start() {
    setDraft(props.issue.title);
    setEditing(true);
  }

  async function commit() {
    const t = draft().trim();
    setEditing(false);
    if (t && t !== props.issue.title) {
      await props.onSave(t);
    }
  }

  return (
    <Show
      when={!editing()}
      fallback={
        <input
          ref={(el) => {
            el.focus();
            el.select();
          }}
          type="text"
          value={draft()}
          onInput={(e) => setDraft(e.currentTarget.value)}
          onBlur={() => void commit()}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              setEditing(false);
            }
          }}
          disabled={props.saving}
          aria-label="Issue title"
          maxlength={200}
          class="w-full rounded-md border border-border bg-surface px-2 py-1 font-display text-xl font-semibold outline-none focus:border-fg"
        />
      }
    >
      <h1
        class="-mx-2 cursor-text rounded-md px-2 py-1 text-xl font-semibold leading-snug tracking-[-0.02em] hover:bg-hover sm:text-[28px]"
        title="Click to edit"
        onClick={start}
      >
        {props.issue.title}
      </h1>
    </Show>
  );
}

function PushToGitHub(props: {
  projectId: string;
  issueId: string;
  onPushed: () => void;
}) {
  const [repos] = createResource(
    () => props.projectId,
    async (id) => (await api.listProjectRepos(id)).repos,
  );
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);
  const [repoId, setRepoId] = createSignal("");

  const push = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.pushIssueToGitHub(props.issueId, repoId() || undefined);
      props.onPushed();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Push failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Show when={repos() && repos()!.length > 0}>
      <div class="flex items-center gap-1.5">
        <Show when={repos()!.length > 1}>
          <Select
            ariaLabel="Repository"
            value={repoId()}
            onChange={setRepoId}
            triggerClass="h-8 rounded-md border border-border bg-surface px-2.5 text-base text-muted"
            options={[
              { value: "", label: "Pick a repository" },
              ...repos()!.map((r) => ({ value: r.id, label: r.full_name })),
            ]}
          />
        </Show>
        <button
          type="button"
          disabled={busy() || (repos()!.length > 1 && !repoId())}
          onClick={push}
          title={repos()!.length === 1 ? repos()!.at(0)?.full_name : undefined}
          class={`${secondaryButtonClass} !h-8 gap-1.5`}
        >
          <svg viewBox="0 0 16 16" fill="currentColor" class="h-3 w-3" aria-hidden="true">
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
          </svg>
          {busy() ? "Pushing" : "Push to GitHub"}
        </button>
        <Show when={err()}>
          <span class="text-xs text-bad">{err()}</span>
        </Show>
      </div>
    </Show>
  );
}

export default function IssuePage() {
  const params = useParams<{ projectId: string; issueId: string }>();
  const [saving, setSaving] = createSignal(false);
  const [saveError, setSaveError] = createSignal<string | null>(null);

  const [detail, { refetch }] = createResource(
    () => params.issueId,
    (id) => api.getIssue(id),
  );
  const [project] = createResource(
    () => params.projectId,
    (id) => api.getProject(id),
  );
  const [members] = createResource(
    () => project()?.workspace_id ?? null,
    async (id) => (await api.listWorkspaceMembers(id)).members,
  );
  const [labels, { mutate: mutateLabels }] = createResource(
    () => params.projectId,
    async (id) => (await api.listLabels(id)).labels,
  );
  const [thread, { refetch: refetchThread }] = createResource(
    () => params.issueId,
    (id) => api.getIssueConversation(id),
  );

  // Concurrent title/status/assignee/comment changes land live — the page
  // used to freeze at mount. Message frames are filtered to this issue's
  // own thread conversation; reviews repaint the linked block.
  const unsub = subscribe((e) => {
    if (e.type === "stream.resync") {
      void refetch();
      void refetchThread();
      return;
    }
    if (e.project_id !== params.projectId) return;
    if (e.type.startsWith("issue.") || e.type.startsWith("review.")) {
      void refetch();
    }
    if (
      e.type.startsWith("message.") &&
      thread() &&
      (e.data?.conversation_id as string | undefined) === thread()?.id
    ) {
      void refetchThread();
    }
  });
  onCleanup(unsub);

  const issue = () => detail()?.issue;
  const baton = useBaton();

  async function patch(body: UpdateIssueRequest) {
    if (saving()) {
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      await api.updateIssue(params.issueId, body);
      await refetch();
    } catch (err) {
      setSaveError(
        err instanceof Error ? err.message : "Could not update issue",
      );
    } finally {
      setSaving(false);
    }
  }

  const place = "mb-1.5 text-base font-medium text-muted";
  return (
    <div class="flex h-full min-h-0 flex-col">
      <ProjectHead projectId={params.projectId} project={project()} at="issues" />
      <div class="min-h-0 flex-1 overflow-y-auto">
        <Show
          when={project() && issue()}
          fallback={
            <div class="grid min-h-60 place-items-center p-6">
              <Show when={detail.state === "errored"} fallback={<Spinner />}>
                <p class="text-md text-muted">
                  This issue is not here.{" "}
                  <A href={`/app/p/${params.projectId}?view=issues`} class="link font-semibold">See all issues</A>
                </p>
              </Show>
            </div>
          }
        >
          {(i) => (
            <div class="mx-auto grid w-full max-w-6xl gap-x-10 gap-y-8 px-4 py-7 sm:px-6 lg:grid-cols-[minmax(0,1fr)_280px] lg:pr-10">
              {/* On a phone the title comes first, then the fields, then the rest. */}
              <div class="min-w-0 max-lg:contents max-lg:[&>*]:order-3">
                <div class="max-lg:!order-1">
                  <p class="flex flex-wrap items-center gap-x-3 gap-y-2 text-base text-muted">
                    <Baton state={baton(i(), project())} class="h-5 w-5" />
                    <span class="font-semibold tabular-nums">{i().key}</span>
                    <GitHubBadge issue={i()} />
                    <Show when={!i().github}>
                      <PushToGitHub projectId={params.projectId} issueId={params.issueId} onPushed={() => void refetch()} />
                    </Show>
                  </p>
                  <div class="mt-1.5">
                    <EditableTitle issue={i()} saving={saving()} onSave={(title) => patch({ title })} />
                  </div>
                </div>
                <div class="mt-3">
                  <Show
                    when={i().description.trim()}
                    fallback={<p class="text-md text-faint">No description</p>}
                  >
                    <Markdown
                      body={i().description}
                      class="max-w-[72ch]"
                      projectId={params.projectId}
                      allowHtml={i().github != null}
                    />
                  </Show>
                </div>

                <IssueReviews issueId={params.issueId} projectId={params.projectId} />

                <div class="min-w-0">
                  <h2 class="mb-2 text-lg font-semibold lg:mt-9">Discussion</h2>
                  <div class="flex h-[min(68vh,620px)] flex-col overflow-hidden rounded-xl border border-border">
                    <Show
                      when={thread()}
                      fallback={
                        <div class="flex flex-1 items-center justify-center py-8">
                          <Show when={thread.state === "errored"} fallback={<Spinner />}>
                            <p class="text-base text-muted">Could not load the discussion</p>
                          </Show>
                        </div>
                      }
                    >
                      {(c) => <Conversation projectId={params.projectId} conversation={c()} label="everyone on this issue" embedded />}
                    </Show>
                  </div>
                </div>
              </div>

              <aside class="max-lg:order-2">
                <div class="grid gap-4 rounded-xl bg-sunken p-4 max-lg:grid-cols-2">
                  <div>
                    <p class={place}>Status</p>
                    <StatusSelect
                      value={i().status}
                      onChange={(v) => void patch({ status: v })}
                      disabled={saving()}
                      defs={statusDefs(project())}
                    />
                  </div>
                  <div>
                    <p class={place}>Priority</p>
                    <PrioritySelect
                      value={i().priority}
                      onChange={(v) => void patch({ priority: v })}
                      disabled={saving()}
                    />
                  </div>
                  <div>
                    <p class={place}>Assignee</p>
                    <Show when={i().assignee}>
                      {(a) => (
                        <p class="mb-2 flex items-center gap-2 text-base font-medium">
                          <Face name={a().name} agent={a().kind === "agent"} avatar={a().avatar_url} size={24} />
                          {a().name}
                        </p>
                      )}
                    </Show>
                    <AssigneeSelect
                      members={members() ?? []}
                      value={i().assignee?.id ?? null}
                      onChange={(v) => void patch({ assignee_id: v })}
                      disabled={saving()}
                    />
                  </div>
                  <div class="max-lg:col-span-2">
                    <p class={place}>Labels</p>
                    <Show when={i().labels.length > 0}>
                      <div class="mb-2 flex flex-wrap gap-1.5">
                        <For each={i().labels}>{(l) => <LabelChip label={l} />}</For>
                      </div>
                    </Show>
                    <LabelsPicker
                      projectId={params.projectId}
                      labels={labels() ?? []}
                      value={i().labels.map((l) => l.id)}
                      onChange={(ids) => void patch({ label_ids: ids })}
                      onLabelCreated={(l) => mutateLabels((cur) => [...(cur ?? []), l])}
                      disabled={saving()}
                    />
                  </div>
                  <FormError message={saveError()} />
                </div>
                <div class="mt-7 px-1 max-lg:hidden">
                  <h2 class="mb-3 text-md font-semibold">Activity</h2>
                  <ActivityFeed activity={detail()?.activity ?? []} />
                </div>
              </aside>
            </div>
          )}
        </Show>
      </div>
    </div>
  );
}
