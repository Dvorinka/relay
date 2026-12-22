import { useNavigate } from "@solidjs/router";
import {
  createMemo,
  createResource,
  createSignal,
  For,
  Index,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
  type JSX,
} from "solid-js";
import type { Issue } from "@relay/api-client";
import { api } from "../../lib/api";
import { subscribe } from "../../lib/events";
import { isClosed, statusDefs, StatusDot, statusLabel } from "../issues/meta";
import type { Project } from "@relay/api-client";

// Native whiteboard — the idea record's `scene.relay_board` payload:
//   { v: 1, nodes: BoardNode[] }
// SVG-based: pan (drag empty space / space-drag), zoom (wheel), drag nodes,
// draw shapes, place issue/PR mention cards, autosave on change. The JSON
// lives inside idea.scene so agents read/revise the same document over MCP.

export interface BoardNode {
  id: string;
  kind: "note" | "rect" | "ellipse" | "text" | "arrow" | "issue";
  x: number;
  y: number;
  w?: number;
  h?: number;
  x2?: number; // arrow end
  y2?: number;
  text?: string;
  color?: string;
  issue_id?: string;
}

export interface BoardDoc {
  v: 1;
  nodes: BoardNode[];
}

type Tool = "select" | "note" | "rect" | "ellipse" | "text" | "arrow" | "issue";

const NOTE_COLORS = ["#f59e0b", "#10b981", "#8b5cf6", "#ef4444", "#3b82f6"];
const NOTE_NAMES = ["Yellow", "Green", "Violet", "Red", "Blue"];
const paper = (color?: string) =>
  `color-mix(in oklab, ${color ?? NOTE_COLORS[0]} 30%, var(--surface))`;

/** What the nodes cover, for fitting them on screen or in a thumbnail. */
function extent(nodes: BoardNode[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodes) {
    const ex = n.kind === "arrow" ? (n.x2 ?? n.x) : n.x + (n.w ?? 160);
    const ey = n.kind === "arrow" ? (n.y2 ?? n.y) : n.y + (n.h ?? 24);
    x0 = Math.min(x0, n.x, ex);
    y0 = Math.min(y0, n.y, ey);
    x1 = Math.max(x1, n.x, ex);
    y1 = Math.max(y1, n.y, ey);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function newId() {
  return Math.random().toString(36).slice(2, 10);
}

export function parseDoc(scene: Record<string, unknown> | undefined): BoardDoc {
  const raw = scene?.relay_board as { v?: number; nodes?: unknown } | undefined;
  if (raw && Array.isArray(raw.nodes)) {
    return { v: 1, nodes: raw.nodes as BoardNode[] };
  }
  return { v: 1, nodes: [] };
}

export function BoardCanvas(props: {
  project: Project;
  scene: Record<string, unknown> | undefined;
  onSave: (board: BoardDoc) => Promise<void>;
}) {
  const navigate = useNavigate();
  const [nodes, setNodes] = createSignal<BoardNode[]>(
    parseDoc(props.scene).nodes,
  );
  const [tool, setTool] = createSignal<Tool>("select");
  const [sel, setSel] = createSignal<string | null>(null);
  const [pan, setPan] = createSignal({ x: 40, y: 40 });
  const [zoom, setZoom] = createSignal(1);
  const [picking, setPicking] = createSignal<BoardNode | null>(null);
  const [editingId, setEditingId] = createSignal<string | null>(null);
  const [saving, setSaving] = createSignal<
    "idle" | "dirty" | "saving" | "failed"
  >("idle");
  let svg: SVGSVGElement | undefined;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;

  const [issues, { refetch: refetchIssues }] = createResourceIssues(
    () => props.project.id,
  );
  const issueById = createMemo(() => {
    const m = new Map<string, Issue>();
    for (const i of issues.latest ?? []) m.set(i.id, i);
    return m;
  });

  const unsub = subscribe((e) => {
    if (e.project_id === props.project.id && e.type.startsWith("issue.")) {
      refetchIssues();
    }
  });
  onCleanup(() => {
    unsub();
    if (saveTimer) clearTimeout(saveTimer);
    // Leaving within the debounce window must not lose the last edit.
    if (saving() === "dirty") void props.onSave({ v: 1, nodes: nodes() }).catch(() => {});
  });

  // --- coordinate plumbing ------------------------------------------------
  // world = (screen - pan) / zoom
  function toWorld(e: { clientX: number; clientY: number }) {
    const r = svg!.getBoundingClientRect();
    return {
      x: (e.clientX - r.left - pan().x) / zoom(),
      y: (e.clientY - r.top - pan().y) / zoom(),
    };
  }

  function commit(up: (n: BoardNode[]) => BoardNode[]) {
    setNodes(up);
    setSaving("dirty");
    scheduleSave();
  }

  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      setSaving("saving");
      try {
        await props.onSave({ v: 1, nodes: nodes() });
        setSaving((s) => (s === "saving" ? "idle" : s));
      } catch {
        setSaving("failed");
      }
    }, 800);
  }

  // --- interactions ---------------------------------------------------------
  let drag:
    | { mode: "pan"; sx: number; sy: number; px: number; py: number }
    | { mode: "move"; id: string; dx: number; dy: number }
    | { mode: "draw"; id: string; x0: number; y0: number }
    | null = null;

  function onBgDown(e: PointerEvent) {
    if (e.button === 1 || tool() === "select") {
      drag = { mode: "pan", sx: e.clientX, sy: e.clientY, px: pan().x, py: pan().y };
    } else {
      const p = toWorld(e);
      const n = spawnNode(tool(), p.x, p.y);
      if (!n) return;
      commit((ns) => [...ns, n]);
      if (n.kind === "arrow" || n.kind === "rect" || n.kind === "ellipse") {
        drag = { mode: "draw", id: n.id, x0: p.x, y0: p.y };
      } else {
        setSel(n.id);
        if (n.kind === "text" || n.kind === "note") setEditingId(n.id);
        if (n.kind === "issue") setPicking(n);
        setTool("select");
      }
    }
    svg!.setPointerCapture(e.pointerId);
  }

  function onNodeDown(e: PointerEvent, n: BoardNode) {
    if (tool() !== "select" || e.button === 1) return;
    e.stopPropagation();
    setSel(n.id);
    const p = toWorld(e);
    drag = { mode: "move", id: n.id, dx: p.x - n.x, dy: p.y - n.y };
    svg!.setPointerCapture(e.pointerId);
  }

  function onMove(e: PointerEvent) {
    if (!drag) return;
    if (drag.mode === "pan") {
      setPan({ x: drag.px + (e.clientX - drag.sx), y: drag.py + (e.clientY - drag.sy) });
      return;
    }
    const p = toWorld(e);
    if (drag.mode === "move") {
      const d = drag;
      setNodes((ns) =>
        ns.map((n) =>
          n.id === d.id
            ? n.kind === "arrow"
              ? {
                  ...n,
                  x: p.x - d.dx,
                  y: p.y - d.dy,
                  x2: (n.x2 ?? n.x) + (p.x - d.dx) - n.x,
                  y2: (n.y2 ?? n.y) + (p.y - d.dy) - n.y,
                }
              : { ...n, x: p.x - d.dx, y: p.y - d.dy }
            : n,
        ),
      );
      setSaving("dirty");
      scheduleSave();
      return;
    }
    // draw: stretch the shape to the cursor
    const d = drag;
    setNodes((ns) =>
      ns.map((n) => {
        if (n.id !== d.id) return n;
        if (n.kind === "arrow") return { ...n, x2: p.x, y2: p.y };
        return {
          ...n,
          x: Math.min(d.x0, p.x),
          y: Math.min(d.y0, p.y),
          w: Math.max(12, Math.abs(p.x - d.x0)),
          h: Math.max(12, Math.abs(p.y - d.y0)),
        };
      }),
    );
  }

  function onUp() {
    const d = drag;
    drag = null;
    if (d?.mode === "draw") {
      // drop degenerate shapes — a click shouldn't leave a sliver
      setNodes((ns) =>
        ns.filter((n) => {
          if (n.id !== d.id) return true;
          const w = n.kind === "arrow" ? Math.abs((n.x2 ?? n.x) - n.x) : n.w ?? 0;
          const h = n.kind === "arrow" ? Math.abs((n.y2 ?? n.y) - n.y) : n.h ?? 0;
          return w + h >= 8;
        }),
      );
      setTool("select");
      commit((ns) => ns);
    }
  }

  function onWheel(e: WheelEvent) {
    e.preventDefault();
    const r = svg!.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    const z = zoom();
    const nz = Math.min(3, Math.max(0.25, z * (e.deltaY > 0 ? 0.9 : 1.1)));
    // keep the cursor's world point fixed on screen
    setPan({
      x: mx - ((mx - pan().x) / z) * nz,
      y: my - ((my - pan().y) / z) * nz,
    });
    setZoom(nz);
  }

  function zoomBy(f: number) {
    const r = svg!.getBoundingClientRect();
    const z = zoom();
    const nz = Math.min(3, Math.max(0.25, z * f));
    setPan({
      x: r.width / 2 - ((r.width / 2 - pan().x) / z) * nz,
      y: r.height / 2 - ((r.height / 2 - pan().y) / z) * nz,
    });
    setZoom(nz);
  }

  function fit() {
    if (nodes().length === 0) {
      setZoom(1);
      return setPan({ x: 40, y: 40 });
    }
    const r = svg!.getBoundingClientRect();
    const e = extent(nodes());
    const z = Math.min(1.25, Math.max(0.25, Math.min((r.width - 120) / e.w, (r.height - 200) / e.h)));
    setZoom(z);
    setPan({ x: (r.width - e.w * z) / 2 - e.x * z, y: (r.height - e.h * z) / 2 - e.y * z });
  }

  onMount(() => {
    svg!.addEventListener("wheel", onWheel, { passive: false });
    if (nodes().length > 0) fit();
  });

  function spawnNode(t: Tool, x: number, y: number): BoardNode | null {
    switch (t) {
      case "note":
        return { id: newId(), kind: "note", x, y, w: 170, h: 110, text: "", color: NOTE_COLORS[0] };
      case "rect":
        return { id: newId(), kind: "rect", x, y, w: 120, h: 80 };
      case "ellipse":
        return { id: newId(), kind: "ellipse", x, y, w: 120, h: 80 };
      case "text":
        return { id: newId(), kind: "text", x, y, w: 160, h: 24, text: "" };
      case "arrow":
        return { id: newId(), kind: "arrow", x, y, x2: x, y2: y };
      case "issue":
        return { id: newId(), kind: "issue", x, y, w: 230, h: 72 };
      default:
        return null;
    }
  }

  function onKey(e: KeyboardEvent) {
    if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) return;
    if (e.target instanceof HTMLButtonElement || document.querySelector("[role=dialog][data-state=open]")) return;
    const id = sel();
    const step = e.shiftKey ? 40 : 8;
    const by = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (by && id) {
      e.preventDefault();
      const [dx = 0, dy = 0] = by;
      commit((ns) =>
        ns.map((n) =>
          n.id === id
            ? { ...n, x: n.x + dx, y: n.y + dy, ...(n.kind === "arrow" ? { x2: (n.x2 ?? n.x) + dx, y2: (n.y2 ?? n.y) + dy } : {}) }
            : n,
        ),
      );
    }
    if (e.key === "Enter" && id) startEdit(id);
    if ((e.key === "Delete" || e.key === "Backspace") && id) {
      commit((ns) => ns.filter((n) => n.id !== id));
      setSel(null);
    }
    if (e.key === "Escape") {
      setSel(null);
      setPicking(null);
      setEditingId(null);
      setTool("select");
    }
  }
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));

  // Paper grows with what is written on it; it never cuts a line off.
  function setText(id: string, text: string, height = 0) {
    commit((ns) => ns.map((n) => (n.id === id ? { ...n, text, h: Math.max(n.h ?? 24, height) } : n)));
  }

  const patch = (id: string, p: Partial<BoardNode>) =>
    commit((ns) => ns.map((n) => (n.id === id ? { ...n, ...p } : n)));
  const remove = (id: string) => {
    commit((ns) => ns.filter((n) => n.id !== id));
    setSel(null);
  };
  const writable = (n?: BoardNode) => !!n && n.kind !== "arrow" && n.kind !== "issue";
  function startEdit(id: string) {
    if (writable(nodes().find((n) => n.id === id))) setEditingId(id);
  }

  // A note that turned out to be work: the card takes its place on the board.
  const [making, setMaking] = createSignal(false);
  const [error, setError] = createSignal("");
  async function makeIssue(n: BoardNode) {
    const [title = "", ...rest] = (n.text ?? "").trim().split("\n");
    if (!title || making()) return;
    setMaking(true);
    setError("");
    try {
      const issue = await api.createIssue(props.project.id, {
        title: title.slice(0, 200),
        ...(rest.join("\n").trim() ? { description: rest.join("\n").trim() } : {}),
      });
      await refetchIssues();
      patch(n.id, { kind: "issue", issue_id: issue.id, w: 230, h: 72, text: undefined });
    } catch {
      setError("The issue was not created. Try again.");
    } finally {
      setMaking(false);
    }
  }

  const selected = createMemo(() => nodes().find((n) => n.id === sel()));
  const barPos = () => {
    const n = selected()!;
    const e = extent([n]);
    const left = pan().x + (e.x + e.w / 2) * zoom();
    const top = pan().y + e.y * zoom();
    const w = svg?.clientWidth ?? 800;
    const half = Math.min(245, w / 2);
    return {
      left: `${Math.min(w - half, Math.max(half, left))}px`,
      top: `${top < 74 ? pan().y + (e.y + e.h) * zoom() + 14 : top - 54}px`,
    };
  };

  const editingNode = createMemo(() => {
    const id = editingId();
    return id ? nodes().find((n) => n.id === id) : undefined;
  });

  return (
    <div class="relative h-full w-full overflow-hidden bg-[radial-gradient(circle,var(--color-border-hi)_1px,transparent_1px)] [background-size:22px_22px]">
      <svg
        ref={(el) => (svg = el)}
        class={`h-full w-full touch-none select-none text-fg ${tool() === "select" ? "cursor-grab" : "cursor-crosshair"}`}
        onPointerDown={onBgDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
      >
        <defs>
          <ArrowHead id="board-arrow" />
        </defs>
        <g transform={`translate(${pan().x} ${pan().y}) scale(${zoom()})`}>
          {/* Index, not For: a dragged node is a new object on every move, and
              must keep its element (and its focus). */}
          <Index each={nodes()}>
            {(n) => (
              <BoardNodeView
                node={n()}
                project={props.project}
                issue={n().issue_id ? issueById().get(n().issue_id!) : undefined}
                loading={issues.loading && !issues.latest}
                selected={sel() === n().id}
                onDown={onNodeDown}
                onSelect={() => setSel(n().id)}
                onDblClick={() =>
                  n().kind === "issue" && n().issue_id
                    ? navigate(`/app/p/${props.project.id}/i/${n().issue_id}`)
                    : startEdit(n().id)
                }
                onResize={(e) => {
                  e.stopPropagation();
                  drag = { mode: "draw", id: n().id, x0: n().x, y0: n().y };
                  svg!.setPointerCapture(e.pointerId);
                }}
                editing={editingId() === n().id}
              />
            )}
          </Index>
        </g>
      </svg>

      <Show when={nodes().length === 0 && tool() === "select"}>
        <div class="pointer-events-none absolute inset-0 grid place-items-center px-6 text-center">
          <div>
            <p class="font-display text-xl font-semibold">Put the first thought down</p>
            <p class="mt-1 text-md text-muted">
              Pick a tool below. A note that turns out to be work can become an issue in place.
            </p>
          </div>
        </div>
      </Show>

      {/* What you can do with the thing you picked, next to it. */}
      <Show when={selected() && !editingId() && !picking()}>
        <div
          class="absolute z-20 flex max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto rounded-lg border border-border bg-surface p-1 shadow-lg"
          style={barPos()}
          role="toolbar"
          aria-label="Selected item"
        >
          <Show when={selected()!.kind === "note"}>
            <For each={NOTE_COLORS}>
              {(c, i) => (
                <button
                  type="button"
                  aria-label={`${NOTE_NAMES[i()]} paper`}
                  aria-pressed={(selected()!.color ?? NOTE_COLORS[0]) === c}
                  onClick={() => patch(sel()!, { color: c })}
                  class="grid h-8 w-7 place-items-center rounded-md hover:bg-hover"
                >
                  <span
                    class={`h-4.5 w-4.5 rounded-full ring-1 ring-inset ring-black/15 ${
                      (selected()!.color ?? NOTE_COLORS[0]) === c ? "outline-2 outline-offset-1 outline-fg" : ""
                    }`}
                    style={{ "background-color": c }}
                  />
                </button>
              )}
            </For>
          </Show>
          <Show when={writable(selected())}>
            <button type="button" class={barButton} onClick={() => setEditingId(sel())}>
              Write
            </button>
          </Show>
          <Show when={writable(selected()) && selected()!.text?.trim()}>
            <button type="button" class={barButton} disabled={making()} onClick={() => void makeIssue(selected()!)}>
              {making() ? "Creating" : "Make it an issue"}
            </button>
          </Show>
          <Show when={selected()!.kind === "issue" && selected()!.issue_id}>
            <button
              type="button"
              class={barButton}
              onClick={() => navigate(`/app/p/${props.project.id}/i/${selected()!.issue_id}`)}
            >
              Open issue
            </button>
          </Show>
          <button type="button" class={`${barButton} text-bad`} onClick={() => remove(sel()!)}>
            Remove
          </button>
        </div>
      </Show>

      {/* The tools: ink, like everything you act with. */}
      <div class="on-frame absolute bottom-4 left-1/2 z-20 flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto rounded-xl bg-frame p-1.5 text-fg shadow-xl [scrollbar-width:none]">
        <For each={TOOLS}>
          {(t) => (
            <button
              type="button"
              aria-pressed={tool() === t.id}
              onClick={() => setTool(t.id)}
              class={`flex h-13 w-12 shrink-0 flex-col items-center justify-center gap-0.5 rounded-lg sm:w-15 text-xs font-medium transition-colors ${
                tool() === t.id ? "bg-frame-fg text-frame" : "text-frame-muted hover:bg-hover hover:text-frame-fg"
              }`}
            >
              <svg
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
                class="h-5 w-5"
                aria-hidden="true"
              >
                {t.icon()}
              </svg>
              {t.label}
            </button>
          )}
        </For>
      </div>

      <div class="absolute bottom-4 left-4 z-10 hidden items-center rounded-lg border border-border bg-surface p-0.5 text-sm shadow-sm lg:flex">
        <button type="button" aria-label="Zoom out" class={barButton} onClick={() => zoomBy(0.8)}>
          <span aria-hidden="true">-</span>
        </button>
        <button type="button" title="Show everything" class={`${barButton} w-14 tabular-nums`} onClick={fit}>
          {Math.round(zoom() * 100)}%
        </button>
        <button type="button" aria-label="Zoom in" class={barButton} onClick={() => zoomBy(1.25)}>
          <span aria-hidden="true">+</span>
        </button>
      </div>
      <p
        role="status"
        class={`absolute right-6 top-3 z-10 text-sm ${saving() === "failed" || error() ? "font-semibold text-bad" : "text-muted"}`}
      >
        {error() ||
          (saving() === "failed"
            ? "Not saved. It tries again on the next change."
            : saving() === "idle"
              ? ""
              : "Saving")}
      </p>

      {/* The writing happens on the paper itself, in screen space. */}
      <Show when={editingNode()}>
        {(n) => (
          <textarea
            ref={(el) => requestAnimationFrame(() => el.focus())}
            aria-label="Text"
            class="absolute z-30 resize-none overflow-hidden rounded-md p-3 leading-snug text-fg outline-2 outline-fg"
            style={{
              left: `${pan().x + n().x * zoom()}px`,
              top: `${pan().y + n().y * zoom()}px`,
              width: `${(n().w ?? 160) * zoom()}px`,
              height: `${Math.max(40, n().h ?? 24) * zoom()}px`,
              "font-size": `${(n().kind === "text" ? 18 : 15) * zoom()}px`,
              "background-color": n().kind === "note" ? paper(n().color) : "var(--surface)",
            }}
            value={n().text ?? ""}
            onInput={(e) => setText(n().id, e.currentTarget.value, e.currentTarget.scrollHeight / zoom())}
            onBlur={() => setEditingId(null)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setEditingId(null);
              e.stopPropagation();
            }}
          />
        )}
      </Show>

      {/* issue/PR picker: placed when a mention card lands */}
      <Show when={picking()}>
        {(n) => (
          <IssuePicker
            project={props.project}
            issues={issues.latest ?? []}
            node={n()}
            pan={pan()}
            zoom={zoom()}
            onPick={(issue) => {
              patch(n().id, { issue_id: issue.id });
              setPicking(null);
            }}
            onCancel={() => {
              remove(n().id);
              setPicking(null);
            }}
          />
        )}
      </Show>
    </div>
  );
}

const barButton =
  "h-8 shrink-0 whitespace-nowrap rounded-md px-2.5 text-base font-semibold transition-colors hover:bg-hover disabled:opacity-50";

const TOOLS: { id: Tool; label: string; icon: () => JSX.Element }[] = [
  { id: "select", label: "Move", icon: () => <path d="M4 2l7 6.5-3 .8L6 13z" /> },
  { id: "note", label: "Note", icon: () => <path d="M3 3h10v6.5L9.5 13H3zM9.5 13V9.5H13" /> },
  { id: "text", label: "Text", icon: () => <path d="M3 4h10M8 4v9" /> },
  { id: "rect", label: "Box", icon: () => <rect x="2" y="4" width="12" height="8" rx="1.5" /> },
  { id: "ellipse", label: "Oval", icon: () => <ellipse cx="8" cy="8" rx="6" ry="4.5" /> },
  { id: "arrow", label: "Arrow", icon: () => <path d="M3 13L13 3M8.5 3H13v4.5" /> },
  { id: "issue", label: "Issue", icon: () => <path d="M2.5 4.5h11v7h-11zM5 7h6M5 9.2h3.5" /> },
];

function ArrowHead(props: { id: string }) {
  return (
    <marker
      id={props.id}
      viewBox="0 0 10 10"
      refX="8"
      refY="5"
      markerWidth="7"
      markerHeight="7"
      orient="auto-start-reverse"
    >
      <path d="M1 1L9 5L1 9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
    </marker>
  );
}

/** The board as a picture, for the list of ideas. */
export function BoardThumb(props: { nodes: BoardNode[]; id: string }) {
  const box = createMemo(() => {
    const e = extent(props.nodes);
    return `${e.x - 30} ${e.y - 30} ${e.w + 60} ${e.h + 60}`;
  });
  return (
    <svg viewBox={box()} class="h-full w-full text-fg" aria-hidden="true">
      <defs>
        <ArrowHead id={`thumb-${props.id}`} />
      </defs>
      <For each={props.nodes}>
        {(n) => <BoardNodeView node={n} marker={`thumb-${props.id}`} still />}
      </For>
    </svg>
  );
}

// createResource wrapper kept local so the canvas file stays self-contained.
function createResourceIssues(id: () => string) {
  return createResource(id, async (pid) => (await api.listIssues(pid)).issues);
}

const noop = () => {};

function BoardNodeView(props: {
  node: BoardNode;
  project?: Project;
  issue?: Issue;
  loading?: boolean;
  selected?: boolean;
  editing?: boolean;
  /** Only a picture of it: nothing to press, no hints. */
  still?: boolean;
  marker?: string;
  onDown?: (e: PointerEvent, n: BoardNode) => void;
  onSelect?: () => void;
  onDblClick?: () => void;
  onResize?: (e: PointerEvent) => void;
}) {
  const n = () => props.node;
  const box = () => ({ x: n().x, y: n().y, width: n().w ?? 160, height: n().h ?? 24 });
  const defs = () => statusDefs(props.project);
  const name = () =>
    n().kind === "issue"
      ? `Issue: ${props.issue?.title ?? "none"}`
      : n().kind === "arrow"
        ? "Arrow"
        : `${n().kind === "note" ? "Note" : n().kind === "text" ? "Text" : "Shape"}: ${n().text || "empty"}`;
  return (
    <g
      {...(props.still ? {} : { tabindex: 0, role: "button", "aria-label": name() })}
      onFocus={() => props.onSelect?.()}
      onPointerDown={(e) => (props.onDown ?? noop)(e, n())}
      onDblClick={(e) => {
        e.stopPropagation();
        props.onDblClick?.();
      }}
      class={props.still ? "" : "cursor-move outline-none"}
    >
      <Show
        when={n().kind === "arrow"}
        fallback={
          <>
            <Switch>
              <Match when={n().kind === "ellipse"}>
                <ellipse
                  cx={n().x + (n().w ?? 0) / 2}
                  cy={n().y + (n().h ?? 0) / 2}
                  rx={(n().w ?? 0) / 2}
                  ry={(n().h ?? 0) / 2}
                  class="fill-surface stroke-fg"
                  stroke-width="1.75"
                />
              </Match>
              <Match when={n().kind === "rect"}>
                <rect {...box()} rx={10} class="fill-surface stroke-fg" stroke-width="1.75" />
              </Match>
              <Match when={n().kind === "note"}>
                <rect
                  {...box()}
                  rx={4}
                  style={{ fill: paper(n().color), filter: "drop-shadow(0 5px 7px rgb(16 19 24 / 0.13))" }}
                />
              </Match>
              <Match when={n().kind === "issue"}>
                <rect
                  {...box()}
                  rx={12}
                  class="fill-surface stroke-border-hi"
                  style={{ filter: "drop-shadow(0 3px 5px rgb(16 19 24 / 0.08))" }}
                />
              </Match>
              <Match when={n().kind === "text"}>
                <rect {...box()} fill="transparent" />
              </Match>
            </Switch>
            <Show when={n().kind !== "issue" && !props.editing}>
              <foreignObject {...box()} pointer-events="none">
                <div
                  class={`h-full overflow-hidden whitespace-pre-wrap break-words leading-snug ${
                    n().kind === "text"
                      ? "font-display text-lg font-semibold"
                      : n().kind === "note"
                        ? "p-3 text-md"
                        : "grid place-content-center p-3 text-center text-md font-medium"
                  }`}
                >
                  {n().text || (props.still || n().kind === "rect" || n().kind === "ellipse" ? "" : (
                    <span class="text-muted">Double-click to write</span>
                  ))}
                </div>
              </foreignObject>
            </Show>
            <Show when={n().kind === "issue"}>
              <foreignObject {...box()} pointer-events="none">
                <Show
                  when={props.issue}
                  fallback={
                    <div class="flex h-full flex-col justify-center gap-2 px-4 text-base text-muted">
                      <Show
                        when={props.still || props.loading}
                        fallback={n().issue_id ? "This issue was deleted" : "Choose an issue"}
                      >
                        <span class="h-2 w-4/5 rounded-full bg-border-hi" />
                        <span class="h-2 w-2/5 rounded-full bg-border" />
                      </Show>
                    </div>
                  }
                >
                  {(i) => (
                    <div class="flex h-full flex-col justify-center px-4">
                      <span class="truncate text-md font-semibold">{i().title}</span>
                      <span class="mt-0.5 flex items-center gap-1.5 text-sm text-muted">
                        <StatusDot status={i().status} defs={defs()} class="h-2 w-2" />
                        {statusLabel(i().status, defs())}
                        <span class="ml-auto tabular-nums">
                          {props.project?.key}-{i().number}
                        </span>
                      </span>
                    </div>
                  )}
                </Show>
              </foreignObject>
              {/* foreignObject swallows nothing: this catches the pointer */}
              <rect {...box()} fill="transparent" />
            </Show>
            <Show when={props.selected}>
              <rect
                x={n().x - 5}
                y={n().y - 5}
                width={(n().w ?? 160) + 10}
                height={(n().h ?? 24) + 10}
                fill="none"
                rx={n().kind === "issue" ? 16 : 9}
                class="stroke-fg"
                stroke-width="2"
                pointer-events="none"
              />
              <Show when={n().kind !== "issue"}>
                <circle
                  cx={n().x + (n().w ?? 160) + 5}
                  cy={n().y + (n().h ?? 24) + 5}
                  r="6.5"
                  class="cursor-nwse-resize fill-surface stroke-fg"
                  stroke-width="2"
                  onPointerDown={(e) => props.onResize?.(e)}
                />
              </Show>
            </Show>
          </>
        }
      >
        <line
          x1={n().x}
          y1={n().y}
          x2={n().x2 ?? n().x}
          y2={n().y2 ?? n().y}
          marker-end={`url(#${props.marker ?? "board-arrow"})`}
          class="stroke-fg"
          stroke-width={props.selected ? 3.5 : 2}
          stroke-linecap="round"
        />
        {/* a finger-wide target around a thin line */}
        <line
          x1={n().x}
          y1={n().y}
          x2={n().x2 ?? n().x}
          y2={n().y2 ?? n().y}
          stroke="transparent"
          stroke-width="16"
        />
      </Show>
    </g>
  );
}

// Filterable picker for issues + PRs placed on the board.
function IssuePicker(props: {
  project: Project;
  issues: Issue[];
  node: BoardNode;
  pan: { x: number; y: number };
  zoom: number;
  onPick: (i: Issue) => void;
  onCancel: () => void;
}) {
  const [q, setQ] = createSignal("");
  const list = createMemo(() => {
    const needle = q().toLowerCase();
    const defs = statusDefs(props.project);
    return props.issues
      .filter(
        (i) =>
          !needle ||
          i.title.toLowerCase().includes(needle) ||
          `${props.project.key}-${i.number}`.toLowerCase().includes(needle) ||
          i.status.includes(needle),
      )
      .sort((a, b) => Number(isClosed(a.status, defs)) - Number(isClosed(b.status, defs)))
      .slice(0, 30);
  });

  const pos = createMemo(() => ({
    left: `${Math.min(window.innerWidth - 320, props.pan.x + props.node.x * props.zoom)}px`,
    top: `${props.pan.y + props.node.y * props.zoom + (props.node.h ?? 64) * props.zoom + 8}px`,
  }));

  return (
    <div class="absolute z-40 w-80 overflow-hidden rounded-xl border border-border bg-surface shadow-xl" style={pos()}>
      <input
        ref={(el) => requestAnimationFrame(() => el.focus())}
        class="w-full border-b border-border bg-transparent px-4 py-3 text-base outline-none placeholder:text-faint"
        placeholder="Which issue or pull request?"
        aria-label="Find an issue or pull request"
        value={q()}
        onInput={(e) => setQ(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") props.onCancel();
          if (e.key === "Enter" && list()[0]) props.onPick(list()[0]!);
          e.stopPropagation();
        }}
      />
      <ul class="max-h-64 overflow-y-auto p-1.5">
        <For each={list()} fallback={<li class="px-2.5 py-3 text-base text-muted">Nothing matches.</li>}>
          {(i) => (
            <li>
              <button
                type="button"
                onClick={() => props.onPick(i)}
                class="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-base hover:bg-hover"
              >
                <StatusDot status={i.status} defs={statusDefs(props.project)} class="h-2 w-2 shrink-0" />
                <span class="min-w-0 flex-1 truncate">{i.title}</span>
                <span class="shrink-0 text-sm tabular-nums text-muted">
                  {props.project.key}-{i.number}
                </span>
              </button>
            </li>
          )}
        </For>
      </ul>
      <button
        type="button"
        onClick={props.onCancel}
        class="w-full border-t border-border px-4 py-2.5 text-left text-base font-semibold hover:bg-hover"
      >
        Cancel
      </button>
    </div>
  );
}
