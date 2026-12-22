import { useNavigate, useSearchParams } from "@solidjs/router";
import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { Modal } from "../../components/Modal";
import type { Idea, Project } from "@relay/api-client";
import { api } from "../../lib/api";
import { timeAgo } from "../../lib/time";
import { confirmDestructive } from "../../components/Confirm";
import { ProjectTile, tileColor } from "../../components/glyphs";
import { ChevronLeftIcon } from "../../components/icons";
import { Menu, MenuItem } from "../../components/Menu";
import {
  Empty,
  Field,
  FormError,
  inputClass,
  PageHead,
  pageClass,
  primaryButtonClass,
  secondaryButtonClass,
  Segmented,
  Spinner,
  SubmitButton,
} from "../../components/ui";
import { Select } from "../../components/Select";
import { SceneEditor } from "../briefs/SceneEditor";
import { SceneView } from "../briefs/SceneView";
import { BoardCanvas, BoardThumb, parseDoc, type BoardDoc } from "./BoardCanvas";
import { Markdown } from "../../lib/markdown";
import { useProjects } from "../../stores/projects";
import { useSession } from "../../stores/session";
import { activeWorkspace } from "../../stores/workspace";

type Shelf = "open" | "converted" | "archived";

// An idea can carry two pictures: Relay's own board, and an Excalidraw
// drawing (which is what agents send).
const drawing = (i: Idea) => {
  const els = (i.scene as { elements?: unknown[] } | undefined)?.elements;
  return Array.isArray(els) && els.length > 0 ? (i.scene as Record<string, unknown>) : null;
};
const board = (i: Idea) => parseDoc(i.scene as Record<string, unknown> | undefined).nodes;

// The workspace's brainstorm shelf. Ideas belong to the workspace, optionally
// to one project in it. One that turns into real work becomes an issue or a
// project; the idea itself is kept.
export default function IdeasPage() {
  const session = useSession();
  const projects = useProjects();
  const active = activeWorkspace(session.workspaces);
  const [params, setParams] = useSearchParams<{ project?: string; idea?: string }>();

  const wsProjects = () =>
    projects.sorted().filter((p) => !active() || p.workspace_id === active()!.id);

  // "" = all, "none" = in no project, else a project id.
  const filter = () => params.project ?? "";
  const [shelf, setShelf] = createSignal<Shelf>("open");

  const [ideas, { refetch }] = createResource(
    () => active()?.id,
    async (wsId) => (await api.listWorkspaceIdeas(wsId)).ideas,
  );
  const [creating, setCreating] = createSignal(false);
  const open = createMemo(() => (ideas.latest ?? []).find((i) => i.id === params.idea));

  const inFilter = () => {
    const f = filter();
    return (ideas.latest ?? []).filter((i) => (f === "none" ? !i.project_id : !f || i.project_id === f));
  };
  const count = (s: Shelf) => inFilter().filter((i) => i.status === s).length;
  const shown = () => inFilter().filter((i) => i.status === shelf());

  const close = () => {
    setParams({ idea: undefined });
    void refetch();
  };

  return (
    <Show
      when={open()?.id}
      keyed
      fallback={
        <div class={pageClass}>
          <PageHead title="Ideas" note="Sketch it before it is work. When it holds up, turn it into an issue or a project.">
            <button type="button" onClick={() => setCreating(true)} class={primaryButtonClass}>
              New idea
            </button>
          </PageHead>
          <div class="mb-5 flex flex-wrap items-center gap-2.5">
            <Segmented
              label="Which ideas"
              value={shelf()}
              onChange={setShelf}
              options={[
                { value: "open", label: "Open", count: count("open") },
                { value: "converted", label: "Became work", count: count("converted") },
                { value: "archived", label: "Put away", count: count("archived") },
              ]}
            />
            <Select
              value={filter()}
              onChange={(v) => setParams({ project: v || undefined })}
              options={[
                { value: "", label: "All projects" },
                { value: "none", label: "In no project" },
                ...wsProjects().map((p) => ({ value: p.id, label: p.name })),
              ]}
              ariaLabel="Filter by project"
            />
          </div>
          <Show
            when={ideas.latest}
            fallback={
              <div class="flex justify-center py-16">
                <Show when={ideas.state === "errored"} fallback={<Spinner />}>
                  <p class="text-md text-muted">The ideas did not load. Reload the page to try again.</p>
                </Show>
              </div>
            }
          >
            <Show
              when={shown().length > 0}
              fallback={
                <Empty
                  title={shelf() === "open" ? "No open ideas" : shelf() === "converted" ? "None became work yet" : "Nothing put away"}
                  note={shelf() === "open" ? "Start a board, or ask an agent to sketch one for you." : undefined}
                />
              }
            >
              <ul class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <For each={shown()}>
                  {(i) => (
                    <IdeaCard
                      idea={i}
                      project={wsProjects().find((p) => p.id === i.project_id)}
                      onOpen={() => setParams({ idea: i.id })}
                    />
                  )}
                </For>
              </ul>
            </Show>
          </Show>
          <NewIdea
            open={creating()}
            workspaceId={active()?.id ?? ""}
            projects={wsProjects()}
            initialProject={filter() === "none" ? "" : filter()}
            onClose={() => setCreating(false)}
            onCreated={async (i) => {
              setCreating(false);
              await refetch();
              setParams({ idea: i.id });
            }}
          />
        </div>
      }
    >
      {(id) => (
        <IdeaView idea={(ideas.latest ?? []).find((i) => i.id === id)!} onClose={close} />
      )}
    </Show>
  );
}

function IdeaCard(props: { idea: Idea; project?: Project; onOpen: () => void }) {
  const i = () => props.idea;
  return (
    <li>
      <button
        type="button"
        onClick={() => props.onOpen()}
        class="flex h-full w-full flex-col overflow-hidden rounded-2xl bg-surface text-left shadow-sm ring-1 ring-border transition-shadow hover:shadow-md"
      >
        <span class="block h-40 w-full bg-sunken bg-[radial-gradient(circle,var(--color-border-hi)_1px,transparent_1px)] p-2 [background-size:18px_18px]">
          <Show
            when={board(i()).length > 0}
            fallback={
              <Show when={drawing(i())}>
                {(scene) => (
                  <span class="pointer-events-none flex h-full items-center overflow-hidden *:w-full">
                    <SceneView bare scene={scene()} />
                  </span>
                )}
              </Show>
            }
          >
            <BoardThumb id={i().id} nodes={board(i())} />
          </Show>
        </span>
        <span class="flex flex-1 flex-col border-t border-border px-4 pb-3.5 pt-3">
          <span class="text-md font-semibold leading-snug">{i().title}</span>
          <Show when={i().summary}>
            <span class="mt-0.5 line-clamp-2 text-base text-muted">{i().summary}</span>
          </Show>
          <span class="mt-auto flex items-center gap-2 pt-3 text-sm text-muted">
            <Show when={props.project} fallback="In no project">
              {(p) => (
                <>
                  <ProjectTile project={p()} size={18} />
                  <span class="truncate">{p().name}</span>
                </>
              )}
            </Show>
            <Show when={i().updated_at}>{(t) => <span class="ml-auto shrink-0">{timeAgo(t())}</span>}</Show>
          </span>
        </span>
      </button>
    </li>
  );
}

// A board is what makes an idea, so this asks for a name and gets out of the
// way: the board opens right after.
function NewIdea(props: {
  open: boolean;
  workspaceId: string;
  projects: Project[];
  initialProject: string;
  onClose: () => void;
  onCreated: (i: Idea) => void;
}) {
  const [picked, setPicked] = createSignal<string | null>(null);
  const projectId = () => picked() ?? props.initialProject;
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    if (busy() || !props.workspaceId) return;
    setBusy(true);
    setErr("");
    try {
      props.onCreated(
        await api.createWorkspaceIdea(props.workspaceId, {
          title: String(data.get("title") ?? "").trim(),
          summary: String(data.get("summary") ?? ""),
          scene: {},
          project_id: projectId() || undefined,
        }),
      );
      setPicked(null);
    } catch (ex) {
      setErr(ex instanceof Error && ex.message ? ex.message : "The idea was not created. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={props.open} title="New idea" onClose={props.onClose}>
      <form class="mt-5 flex flex-col gap-4" onSubmit={submit}>
        <Field label="What is the idea?">
          <input name="title" required maxlength={200} class={inputClass} />
        </Field>
        <Field label="Why does it matter? (optional)">
          <textarea name="summary" rows={3} class={`${inputClass} resize-none`} />
        </Field>
        <div>
          <p class="mb-1.5 text-base font-medium">Project</p>
          <Select
            value={projectId()}
            onChange={setPicked}
            options={[
              { value: "", label: "In no project" },
              ...props.projects.map((p) => ({ value: p.id, label: p.name })),
            ]}
            ariaLabel="Project"
          />
        </div>
        <FormError message={err()} />
        <div class="flex justify-end gap-2">
          <button type="button" onClick={() => props.onClose()} class={secondaryButtonClass}>
            Cancel
          </button>
          <SubmitButton pending={busy()}>{busy() ? "Creating" : "Create and open"}</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}

// One idea, full size: its board is the document and saves itself into
// idea.scene.relay_board. An Excalidraw drawing sits next to it when there is
// one, and opens first when it is all there is.
function IdeaView(props: { idea: Idea; onClose: () => void }) {
  const navigate = useNavigate();
  const projects = useProjects();
  const [idea, setIdea] = createSignal(props.idea);
  const wsProjects = () =>
    (projects.projects() ?? []).filter((p) => p.workspace_id === idea().workspace_id);
  const own = () => wsProjects().find((p) => p.id === idea().project_id);
  // Issue cards and markdown need some project; any in the workspace will do.
  const project = () => own() ?? wsProjects()[0];
  const [view, setView] = createSignal<"board" | "drawing">(
    drawing(props.idea) && board(props.idea).length === 0 ? "drawing" : "board",
  );
  const [editing, setEditing] = createSignal(false);
  const [converting, setConverting] = createSignal(false);
  const [reading, setReading] = createSignal(false);
  const [err, setErr] = createSignal("");

  const saveBoard = async (doc: BoardDoc) => {
    const scene = { ...idea().scene, relay_board: doc };
    setIdea(await api.updateIdea(idea().id, { scene }));
  };
  const update = async (patch: Parameters<typeof api.updateIdea>[1]) => {
    setErr("");
    try {
      setIdea(await api.updateIdea(idea().id, patch));
    } catch {
      setErr("That did not save. Try again.");
    }
  };
  const remove = async () => {
    if (!(await confirmDestructive({ title: "Delete this idea", body: `"${idea().title}" and its board are gone for good.` })))
      return;
    try {
      await api.deleteIdea(idea().id);
      props.onClose();
    } catch {
      setErr("It was not deleted. Try again.");
    }
  };

  return (
    <div class="flex h-full flex-col">
      <header
        class="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2.5 px-3 py-3 sm:px-4 sm:pr-6"
        style={{
          "background-color": own()
            ? `color-mix(in oklab, ${tileColor(own()!)} 11%, var(--bg))`
            : "var(--sunken)",
        }}
      >
        <div class="flex min-w-0 flex-1 items-center gap-2 max-sm:basis-full">
          <button
            type="button"
            onClick={() => props.onClose()}
            aria-label="Back to all ideas"
            class="grid h-9 w-9 shrink-0 place-items-center rounded-md transition-colors hover:bg-hover"
          >
            <ChevronLeftIcon class="h-5 w-5" />
          </button>
          <div class="min-w-0">
            <h1 class="truncate text-lg font-semibold leading-tight tracking-[-0.015em]">{idea().title}</h1>
            <p class="truncate text-sm text-muted">
              {err() ? (
                <span class="text-bad">{err()}</span>
              ) : (
                <>
                  {idea().author_name ? `By ${idea().author_name}` : "Idea"}
                  {own() ? ` in ${own()!.name}` : ""}
                  {idea().status === "converted" ? ", became work" : idea().status === "archived" ? ", put away" : ""}
                </>
              )}
            </p>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <Show when={drawing(idea())}>
            <Segmented
              label="Which picture"
              value={view()}
              onChange={setView}
              options={[
                { value: "board", label: "Board" },
                { value: "drawing", label: "Drawing" },
              ]}
            />
          </Show>
          <Show when={idea().summary}>
            <button type="button" aria-expanded={reading()} onClick={() => setReading((v) => !v)} class={secondaryButtonClass}>
              {reading() ? "Hide the why" : "Read the why"}
            </button>
          </Show>
          <Show when={idea().status !== "converted"}>
            <button type="button" onClick={() => setConverting(true)} class={primaryButtonClass}>
              Turn into work
            </button>
          </Show>
          <Menu label="Idea" ariaLabel="Idea options" align="right">
            <Show when={!idea().project_id}>
              <p class="px-2.5 pb-1 pt-1.5 text-sm text-muted">Move into a project</p>
              <For each={wsProjects()}>
                {(p) => (
                  <MenuItem onClick={() => void update({ project_id: p.id })}>
                    <span class="flex items-center gap-2">
                      <ProjectTile project={p} size={18} />
                      {p.name}
                    </span>
                  </MenuItem>
                )}
              </For>
              <hr class="my-1 border-border" />
            </Show>
            <Show when={idea().status === "open"}>
              <MenuItem onClick={() => void update({ status: "archived" })}>Put away</MenuItem>
            </Show>
            <Show when={idea().status === "archived"}>
              <MenuItem onClick={() => void update({ status: "open" })}>Bring back</MenuItem>
            </Show>
            <MenuItem danger onClick={() => void remove()}>Delete</MenuItem>
          </Menu>
        </div>
      </header>

      <Show when={reading()}>
        <div class="max-h-56 shrink-0 overflow-y-auto border-b border-border bg-surface px-5 py-4 text-md sm:px-15">
          <div class="max-w-[70ch]">
            <Markdown body={idea().summary} projectId={project()?.id} />
          </div>
        </div>
      </Show>

      <div class="relative min-h-0 flex-1">
        <Show
          when={view() === "board"}
          fallback={
            <div class="h-full overflow-auto p-5 sm:p-10">
              <div class="mx-auto max-w-5xl">
                <SceneView bare scene={drawing(idea()) ?? {}} />
                <div class="mt-5 text-center">
                  <button type="button" onClick={() => setEditing(true)} class={secondaryButtonClass}>
                    Edit the drawing
                  </button>
                </div>
              </div>
            </div>
          }
        >
          <Show
            when={project()?.id}
            keyed
            fallback={
              <Empty title="Boards need a project" note="Create a project first. Issue cards on the board come from there." />
            }
          >
            <BoardCanvas
              project={project()!}
              scene={idea().scene as Record<string, unknown> | undefined}
              onSave={saveBoard}
            />
          </Show>
        </Show>
      </div>

      <TurnIntoWork
        open={converting()}
        idea={idea()}
        projects={wsProjects()}
        onClose={() => setConverting(false)}
        onConverted={(href) => navigate(href)}
      />

      <Show when={editing()}>
        <SceneEditor
          title={idea().title}
          scene={idea().scene}
          onSave={async (scene) => {
            // Excalidraw owns `elements`, the board owns `relay_board`.
            const merged = {
              ...scene,
              relay_board: (idea().scene as Record<string, unknown>)?.relay_board,
            };
            setIdea(await api.updateIdea(idea().id, { scene: merged }));
            setEditing(false);
          }}
          onClose={() => setEditing(false)}
        />
      </Show>
    </div>
  );
}

function TurnIntoWork(props: {
  open: boolean;
  idea: Idea;
  projects: Project[];
  onClose: () => void;
  onConverted: (href: string) => void;
}) {
  const [kind, setKind] = createSignal<"issue" | "project">("issue");
  const [key, setKey] = createSignal("");
  const [picked, setPicked] = createSignal<string | null>(null);
  const target = () => picked() ?? props.idea.project_id ?? props.projects[0]?.id ?? "";
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");

  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (busy()) return;
    const data = new FormData(e.currentTarget as HTMLFormElement);
    setBusy(true);
    setErr("");
    try {
      const r = await api.convertIdea(props.idea.id, {
        kind: kind(),
        title: String(data.get("title") ?? "").trim() || undefined,
        description: String(data.get("description") ?? "").trim() || undefined,
        key: kind() === "project" ? key().trim() || undefined : undefined,
        project_id: kind() === "issue" ? target() : undefined,
      });
      props.onClose();
      if (r.issue) props.onConverted(`/app/p/${target()}/i/${r.issue.id}`);
      else if (r.project) props.onConverted(`/app/p/${r.project.id}`);
    } catch (ex) {
      setErr(ex instanceof Error && ex.message ? ex.message : "That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={props.open}
      title="Turn into work"
      note="The idea and its board stay, marked as having become work."
      onClose={props.onClose}
    >
      <form onSubmit={submit} class="mt-5 flex flex-col gap-4">
        <Segmented
          class="self-start"
          label="Turn into"
          value={kind()}
          onChange={setKind}
          options={[
            { value: "issue", label: "An issue" },
            { value: "project", label: "A new project" },
          ]}
        />
        <Field label={kind() === "issue" ? "Title" : "Project name"}>
          <input name="title" required value={props.idea.title} class={inputClass} />
        </Field>
        <Field label="Description">
          <textarea name="description" rows={3} value={props.idea.summary} class={`${inputClass} resize-none`} />
        </Field>
        <Show
          when={kind() === "issue"}
          fallback={
            <Field label="Short key for its issues, such as REL">
              <input
                value={key()}
                onInput={(e) => setKey(e.currentTarget.value.toUpperCase().slice(0, 6))}
                class={`${inputClass} !w-32`}
              />
            </Field>
          }
        >
          <div>
            <p class="mb-1.5 text-base font-medium">Project</p>
            <Select
              value={target()}
              onChange={setPicked}
              options={props.projects.map((p) => ({ value: p.id, label: p.name }))}
              ariaLabel="Project"
            />
          </div>
        </Show>
        <FormError message={err()} />
        <div class="flex justify-end gap-2">
          <button type="button" onClick={() => props.onClose()} class={secondaryButtonClass}>
            Cancel
          </button>
          <SubmitButton pending={busy()} disabled={kind() === "issue" && !target()}>
            {busy() ? "Creating" : kind() === "issue" ? "Create issue" : "Create project"}
          </SubmitButton>
        </div>
      </form>
    </Modal>
  );
}
