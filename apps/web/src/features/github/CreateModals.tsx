import { createResource, createSignal, Show } from "solid-js";
import { api } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { Field, FormError, inputClass, primaryButtonClass, secondaryButtonClass } from "../../components/ui";
import { Select } from "../../components/Select";

// In-app "file a GitHub issue" / "open a pull request" modals — the created
// item is mirrored back as a Relay issue server-side, so it appears on the
// board immediately. Same module-signal + host pattern as CommitModal.

type Target = { projectId: string; repo: string } | null;

const [issueTarget, setIssueTarget] = createSignal<Target>(null);
const [prTarget, setPrTarget] = createSignal<Target>(null);

export function openCreateIssue(projectId: string, repo: string) {
  setIssueTarget({ projectId, repo });
}

export function openCreatePull(projectId: string, repo: string) {
  setPrTarget({ projectId, repo });
}

export function GitHubCreateModalHost() {
  return (
    <>
      <Modal
        open={issueTarget() !== null}
        onClose={() => setIssueTarget(null)}
        title="New GitHub issue"
        note={`Goes to ${issueTarget()?.repo ?? ""} and shows up in this project.`}
      >
        <Show when={issueTarget()} keyed>
          {(t) => <CreateIssueModal {...t} onClose={() => setIssueTarget(null)} />}
        </Show>
      </Modal>
      <Modal
        open={prTarget() !== null}
        onClose={() => setPrTarget(null)}
        title="New pull request"
        note={`In ${prTarget()?.repo ?? ""}.`}
      >
        <Show when={prTarget()} keyed>
          {(t) => <CreatePullModal {...t} onClose={() => setPrTarget(null)} />}
        </Show>
      </Modal>
    </>
  );
}

function Buttons(props: { busy: boolean; ready: boolean; label: string; busyLabel: string; onClose: () => void }) {
  return (
    <div class="flex justify-end gap-2">
      <button type="button" class={secondaryButtonClass} onClick={props.onClose}>
        Cancel
      </button>
      <button type="submit" class={primaryButtonClass} disabled={!props.ready || props.busy}>
        {props.busy ? props.busyLabel : props.label}
      </button>
    </div>
  );
}

function CreateIssueModal(props: {
  projectId: string;
  repo: string;
  onClose: () => void;
}) {
  const [title, setTitle] = createSignal("");
  const [body, setBody] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");

  const submit = async () => {
    if (!title().trim() || busy()) return;
    setBusy(true);
    setError("");
    try {
      await api.createGitHubIssue(props.projectId, props.repo, {
        title: title().trim(),
        body: body(),
      });
      props.onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "GitHub did not take the issue. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      class="mt-4 flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Field label="Title">
        <input
          class={inputClass}
          placeholder="What is wrong, or what is missing"
          value={title()}
          onInput={(e) => setTitle(e.currentTarget.value)}
          maxlength={256}
        />
      </Field>
      <Field label="Description">
        <textarea
          class={`${inputClass} resize-y`}
          rows={6}
          placeholder="Markdown works here"
          value={body()}
          onInput={(e) => setBody(e.currentTarget.value)}
        />
      </Field>
      <FormError message={error()} />
      <Buttons
        busy={busy()}
        ready={!!title().trim()}
        label="Create on GitHub"
        busyLabel="Creating"
        onClose={props.onClose}
      />
    </form>
  );
}

function CreatePullModal(props: {
  projectId: string;
  repo: string;
  onClose: () => void;
}) {
  const [title, setTitle] = createSignal("");
  const [body, setBody] = createSignal("");
  const [head, setHead] = createSignal("");
  const [base, setBase] = createSignal("");
  const [draft, setDraft] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");

  const [branches] = createResource(
    () => `${props.projectId}:${props.repo}`,
    () => api.repoBranches(props.projectId, props.repo),
  );

  const submit = async () => {
    if (!title().trim() || !head() || busy()) return;
    setBusy(true);
    setError("");
    try {
      await api.createPullRequest(props.projectId, props.repo, {
        head: head(),
        base: base() || undefined,
        title: title().trim(),
        body: body(),
        draft: draft(),
      });
      props.onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "GitHub did not take the pull request. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const names = () => (branches.error ? [] : (branches()?.branches ?? []).map((b) => b.name));
  const main = () => (branches.error ? "main" : (branches()?.default_branch ?? "main"));

  return (
    <form
      class="mt-4 flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div class="grid gap-4 sm:grid-cols-2">
        <Field label="Bring in">
          <Select
            ariaLabel="Branch to bring in"
            triggerClass={inputClass}
            value={head()}
            onChange={setHead}
            options={[
              { value: "", label: branches.loading ? "Loading branches" : "Pick a branch" },
              ...names()
                .filter((n) => n !== (base() || main()))
                .map((n) => ({ value: n, label: n })),
            ]}
          />
        </Field>
        <Field label="Into">
          <Select
            ariaLabel="Branch to merge into"
            triggerClass={inputClass}
            value={base() || main()}
            onChange={setBase}
            options={[main(), ...names().filter((n) => n !== main())].map((n) => ({ value: n, label: n }))}
          />
        </Field>
      </div>
      <Show when={branches.error}>
        <FormError message="Could not load the branches. Close this and try again." />
      </Show>
      <Field label="Title">
        <input
          class={inputClass}
          placeholder="What this change does"
          value={title()}
          onInput={(e) => setTitle(e.currentTarget.value)}
        />
      </Field>
      <Field label="Description">
        <textarea
          class={`${inputClass} resize-y`}
          rows={5}
          placeholder="Why, and what to look at. Markdown works here"
          value={body()}
          onInput={(e) => setBody(e.currentTarget.value)}
        />
      </Field>
      <label class="flex cursor-pointer items-center gap-2.5 text-base">
        <input
          type="checkbox"
          class="accent-fg"
          checked={draft()}
          onChange={(e) => setDraft(e.currentTarget.checked)}
        />
        Open as a draft, not ready to merge
      </label>
      <FormError message={error()} />
      <Buttons
        busy={busy()}
        ready={!!title().trim() && !!head()}
        label="Open pull request"
        busyLabel="Opening"
        onClose={props.onClose}
      />
    </form>
  );
}
