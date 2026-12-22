import type { PullDetail } from "@relay/api-client";
import {
  createResource,
  createSignal,
  For,
  onCleanup,
  Show,
  type ParentProps,
} from "solid-js";
import { api } from "../../lib/api";
import { subscribe } from "../../lib/events";
import { Markdown } from "../../lib/markdown";
import { timeAgo } from "../../lib/time";
import {
  Empty,
  FormError,
  inputClass,
  listClass,
  primaryButtonClass,
  secondaryButtonClass,
  Spinner,
  turnButtonClass,
} from "../../components/ui";
import { Select } from "../../components/Select";
import { confirmDestructive } from "../../components/Confirm";
import { ChangedFile, checkState, DiffStat, GhAuthor, GhIssueMeta, GhSection, GhState, OnGitHub, shaClass } from "./GitHub";
import { openCommit } from "./CommitModal";
import { ArrowLeftIcon } from "../../components/icons";

// PullRequestDetail: the in-app PR view — body, CI checks, commits and the
// changed-file list, fetched live through the linked repo's installation.
// Reached by clicking a row in PullRequestList; "Open on GitHub" links out.
export function PullRequestDetail(props: {
  projectId: string;
  repo: string; // owner/name
  number: number;
  onBack: () => void;
}) {
  const [detail, { refetch }] = createResource(
    () => `${props.repo}#${props.number}`,
    () => api.pullDetail(props.projectId, props.repo, props.number),
  );
  // check-run webhooks repaint the Checks section while the page is open
  const unsub = subscribe((e) => {
    if (e.type === "stream.resync") {
      void refetch();
      return;
    }
    if (e.type === "github.ci" && e.data?.repo === props.repo) void refetch();
  });
  onCleanup(unsub);

  return (
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-[1060px] px-4 pb-16 pt-5 sm:px-6">
        <button
          type="button"
          onClick={props.onBack}
          class="-ml-1.5 mb-4 flex h-8 items-center gap-1.5 rounded-md px-1.5 text-base text-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <ArrowLeftIcon class="h-3.5 w-3.5" />
          All pull requests
        </button>
        <Show
          when={detail.latest}
          fallback={
            <Show
              when={detail.error}
              fallback={
                <div class="flex justify-center py-16">
                  <Spinner />
                </div>
              }
            >
              <Empty
                title={`Could not load ${props.repo}#${props.number}`}
                note={detail.error instanceof Error ? detail.error.message : "GitHub did not answer."}
              >
                <button type="button" onClick={() => void refetch()} class={secondaryButtonClass}>
                  Try again
                </button>
              </Empty>
            </Show>
          }
        >
          {(d) => (
            <PRBody
              detail={d()}
              projectId={props.projectId}
              repo={props.repo}
              onMerged={() => void refetch()}
            />
          )}
        </Show>
      </div>
    </div>
  );
}

function PRBody(props: {
  detail: PullDetail;
  projectId: string;
  repo: string;
  onMerged: () => void;
}) {
  const pr = () => props.detail.pull;
  const [method, setMethod] = createSignal<"merge" | "squash" | "rebase">(
    "merge",
  );
  const [merging, setMerging] = createSignal(false);
  const [mergeError, setMergeError] = createSignal("");
  const [reviewBody, setReviewBody] = createSignal("");
  const [reviewBusy, setReviewBusy] = createSignal("");
  const [reviewError, setReviewError] = createSignal("");
  const [stateBusy, setStateBusy] = createSignal(false);
  const [stateError, setStateError] = createSignal("");
  const canMerge = () =>
    state() === "open" && !pr().draft && !merging();
  const doMerge = async () => {
    setMerging(true);
    setMergeError("");
    try {
      await api.mergePullRequest(
        props.projectId,
        props.repo,
        pr().number,
        method(),
      );
      props.onMerged();
    } catch (e) {
      setMergeError(e instanceof Error ? e.message : "Merge failed");
    } finally {
      setMerging(false);
    }
  };
  const submitReview = async (
    event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT",
  ) => {
    setReviewBusy(event);
    setReviewError("");
    try {
      if (event === "COMMENT") {
        // plain conversation comment, not a review — matches what users
        // expect from a single text box
        await api.commentOnIssue(
          props.projectId,
          props.repo,
          pr().number,
          reviewBody().trim(),
        );
      } else {
        await api.reviewPullRequest(
          props.projectId,
          props.repo,
          pr().number,
          event,
          reviewBody().trim(),
        );
      }
      setReviewBody("");
      props.onMerged(); // generic "something changed" — refetch detail
    } catch (e) {
      setReviewError(e instanceof Error ? e.message : "Review failed");
    } finally {
      setReviewBusy("");
    }
  };
  const toggleState = async () => {
    const next = pr().state === "open" ? "closed" : "open";
    setStateBusy(true);
    setStateError("");
    try {
      await api.setPullState(props.projectId, props.repo, pr().number, next);
      props.onMerged();
    } catch (e) {
      setStateError(e instanceof Error ? e.message : "State change failed");
    } finally {
      setStateBusy(false);
    }
  };
  const state = () =>
    pr().merged ? "merged" : pr().draft ? "draft" : pr().state;
  const decision = () => {
    const names = (want: string) =>
      props.detail.reviews
        .filter((r) => r.state === want)
        .map((r) => r.login)
        .join(", ");
    switch (props.detail.review_decision) {
      case "approved":
        return { dot: "bg-good", text: `Approved by ${names("APPROVED") || "a reviewer"}` };
      case "changes_requested":
        return { dot: "bg-bad", text: `${names("CHANGES_REQUESTED") || "A reviewer"} asked for changes` };
      default: {
        const asked = [...pr().reviewers.map((r) => r.login), ...(pr().teams ?? []).map((t) => t.name)];
        return asked.length > 0
          ? { dot: "bg-warn", text: `Waiting for ${asked.join(", ")}` }
          : { dot: "bg-border-hi", text: "Nobody has reviewed it yet" };
      }
    }
  };
  const failing = () =>
    props.detail.checks.filter((c) => checkState(c.status, c.conclusion).dot === "bg-bad").length;
  const running = () => props.detail.checks.filter((c) => c.status !== "completed").length;

  return (
    <>
      <header>
        <h2 class="text-2xl font-semibold leading-tight tracking-[-0.02em] [overflow-wrap:anywhere]">
          {pr().title}
        </h2>
        <p class="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-md text-muted">
          <GhState state={state()} />
          <span class="tabular-nums">#{pr().number}</span> by
          <GhAuthor author={pr().author} url={pr().avatar_url} type={pr().author_type} />
          <span>
            <Show
              when={pr().merged_by}
              fallback={
                <>
                  wants to merge <span class="font-mono text-base text-fg">{pr().head}</span> into{" "}
                  <span class="font-mono text-base text-fg">{pr().base}</span>, opened {timeAgo(pr().created_at)}
                </>
              }
            >
              {(mb) => (
                <>
                  merged into <span class="font-mono text-base text-fg">{pr().base}</span> by {mb().login}
                  <Show when={pr().merged_at}>{(t) => <> {timeAgo(t())}</>}</Show>
                </>
              )}
            </Show>
          </span>
          <OnGitHub href={pr().url} label="Open on GitHub" />
        </p>
        <div class="mt-3">
          <GhIssueMeta
            projectId={props.projectId}
            repo={props.repo}
            number={pr().number}
            labels={pr().labels ?? []}
            assignees={pr().assignees ?? []}
            onApplied={() => props.onMerged()}
          />
        </div>
      </header>

      <div class="mt-8 grid gap-x-9 gap-y-8 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div class="min-w-0 max-lg:order-2">
          <Show
            when={pr().body.trim()}
            fallback={<p class="text-md text-muted">No description was written for this one.</p>}
          >
            <div class="markdown text-md">
              <Markdown body={pr().body} projectId={props.projectId} allowHtml />
            </div>
          </Show>
          <div class="mt-9">
            <PRFiles files={props.detail.files} add={pr().additions} del={pr().deletions} />
            <PRCommits commits={props.detail.commits} projectId={props.projectId} repo={props.repo} />
          </div>
        </div>

        <aside class="flex min-w-0 flex-col gap-6 max-lg:order-1">
          <div class={`${listClass} [&>*]:px-4 [&>*]:py-3.5`}>
            <Fact dot={decision().dot}>{decision().text}</Fact>
            <Show when={props.detail.checks.length > 0}>
              <Fact dot={failing() ? "bg-bad" : running() ? "bg-warn" : "bg-good"}>
                {failing()
                  ? `${failing()} of ${props.detail.checks.length} checks failed`
                  : running()
                    ? `${running()} checks still running`
                    : "All checks passed"}
              </Fact>
            </Show>
            <Show when={state() === "open" || state() === "draft"}>
              <Fact dot={pr().mergeable === "conflicting" ? "bg-bad" : pr().mergeable === "clean" ? "bg-good" : "bg-border-hi"}>
                {pr().mergeable === "conflicting"
                  ? `Conflicts with ${pr().base}`
                  : pr().mergeable === "clean"
                    ? `Merges cleanly into ${pr().base}`
                    : "GitHub is still checking for conflicts"}
              </Fact>
            </Show>
            <Show when={state() === "open"}>
              <div class="flex flex-col gap-2">
                <Select
                  value={method()}
                  onChange={(v) => setMethod(v as "merge" | "squash" | "rebase")}
                  ariaLabel="How to merge"
                  triggerClass={inputClass}
                  options={[
                    { value: "merge", label: "Merge commit" },
                    { value: "squash", label: "Squash into one commit" },
                    { value: "rebase", label: "Rebase" },
                  ]}
                />
                <button
                  type="button"
                  disabled={!canMerge()}
                  onClick={() => {
                    void confirmDestructive({
                      title: `Merge into ${pr().base}?`,
                      body: `"${pr().title}" lands on GitHub right away.`,
                      confirmLabel: "Merge",
                      danger: false,
                    }).then((ok) => {
                      if (ok) void doMerge();
                    });
                  }}
                  class={`${primaryButtonClass} w-full`}
                >
                  {merging() ? "Merging" : "Merge pull request"}
                </button>
                <FormError message={mergeError()} />
              </div>
            </Show>
            <Show when={state() === "draft"}>
              <p class="text-base text-muted">It is a draft. Mark it ready on GitHub before merging.</p>
            </Show>
            <Show when={state() === "closed"}>
              <div class="flex flex-col gap-2">
                <button type="button" disabled={stateBusy()} onClick={() => void toggleState()} class={secondaryButtonClass}>
                  {stateBusy() ? "Reopening" : "Reopen pull request"}
                </button>
                <FormError message={stateError()} />
              </div>
            </Show>
          </div>

          <Show when={state() === "open" || state() === "draft"}>
            <section>
              <h3 class="text-lg font-semibold">Your review</h3>
              <p class="mt-0.5 text-base text-muted">It is posted on GitHub under the Relay app's name.</p>
              <textarea
                value={reviewBody()}
                onInput={(e) => setReviewBody(e.currentTarget.value)}
                rows={4}
                aria-label="Your review"
                placeholder="What should change, or what looks good"
                class={`${inputClass} mt-3 resize-y`}
              />
              <div class="mt-2 grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={reviewBusy() !== ""}
                  onClick={() => void submitReview("APPROVE")}
                  class={`${turnButtonClass} col-span-2`}
                >
                  {reviewBusy() === "APPROVE" ? "Approving" : "Approve"}
                </button>
                <button
                  type="button"
                  disabled={reviewBusy() !== "" || !reviewBody().trim()}
                  onClick={() => void submitReview("REQUEST_CHANGES")}
                  class={`${secondaryButtonClass} !px-2`}
                >
                  {reviewBusy() === "REQUEST_CHANGES" ? "Sending" : "Ask for changes"}
                </button>
                <button
                  type="button"
                  disabled={reviewBusy() !== "" || !reviewBody().trim()}
                  onClick={() => void submitReview("COMMENT")}
                  class={`${secondaryButtonClass} !px-2`}
                >
                  {reviewBusy() === "COMMENT" ? "Sending" : "Just comment"}
                </button>
              </div>
              <Show when={!reviewBody().trim()}>
                <p class="mt-2 text-base text-muted">Write something first to ask for changes or comment.</p>
              </Show>
              <div class="mt-2">
                <FormError message={reviewError() || stateError()} />
              </div>
            </section>
          </Show>

          <PRChecks checks={props.detail.checks} />

          <Show when={state() === "open" || state() === "draft"}>
            <button
              type="button"
              disabled={stateBusy() || reviewBusy() !== ""}
              onClick={() => {
                void confirmDestructive({
                  title: `Close #${pr().number} without merging?`,
                  body: "It closes on GitHub too. You can reopen it later.",
                  confirmLabel: "Close pull request",
                }).then((ok) => {
                  if (ok) void toggleState();
                });
              }}
              class="self-start text-base text-muted underline decoration-border-hi underline-offset-4 hover:text-bad disabled:opacity-50"
            >
              {stateBusy() ? "Closing" : "Close without merging"}
            </button>
          </Show>
        </aside>
      </div>
    </>
  );
}

function Fact(props: ParentProps<{ dot: string }>) {
  return (
    <p class="flex items-start gap-3 text-md">
      <span class={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${props.dot}`} />
      <span class="min-w-0 [overflow-wrap:anywhere]">{props.children}</span>
    </p>
  );
}

function PRChecks(props: { checks: PullDetail["checks"] }) {
  return (
    <Show when={props.checks.length > 0}>
      <GhSection title="Checks">
        <For each={props.checks}>
          {(c) => {
            const s = checkState(c.status, c.conclusion);
            return (
              <li class="flex items-center gap-3 py-2 pl-4 pr-2">
                <span class={`h-2.5 w-2.5 shrink-0 rounded-full ${s.dot}`} />
                <span class="min-w-0 flex-1 truncate text-md">{c.name}</span>
                <span class="shrink-0 text-base text-muted">{s.word}</span>
                <Show when={c.url} fallback={<span class="w-2" />}>
                  {(url) => <OnGitHub href={url()} label={`Open ${c.name} on GitHub`} />}
                </Show>
              </li>
            );
          }}
        </For>
      </GhSection>
    </Show>
  );
}

function PRCommits(props: {
  commits: PullDetail["commits"];
  projectId: string;
  repo: string;
}) {
  return (
    <Show when={props.commits.length > 0}>
      <GhSection title="Commits" count={props.commits.length}>
        <For each={props.commits}>
          {(cm) => (
            <li>
              <button
                type="button"
                onClick={() => openCommit(props.projectId, props.repo, cm.sha)}
                class="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-hover"
              >
                <span class="min-w-0 flex-1">
                  <span class="block truncate text-md font-medium">{cm.message}</span>
                  <span class="block truncate text-base text-muted">
                    {cm.author}, {timeAgo(cm.date)}
                  </span>
                </span>
                <span class={shaClass}>{cm.sha.slice(0, 7)}</span>
              </button>
            </li>
          )}
        </For>
      </GhSection>
    </Show>
  );
}

function PRFiles(props: { files: PullDetail["files"]; add: number; del: number }) {
  return (
    <Show when={props.files.length > 0}>
      <GhSection
        title="Changed files"
        count={props.files.length}
        action={<DiffStat add={props.add} del={props.del} class="text-base" />}
      >
        <For each={props.files}>{(f) => <ChangedFile {...f} />}</For>
      </GhSection>
    </Show>
  );
}
