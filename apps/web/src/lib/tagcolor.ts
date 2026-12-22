// kind:<type> tags — the platform names its own report types, so colors
// can't be a fixed registry. Well-known kinds get semantic colors;
// anything else hashes stably into a palette.

const semantic: Record<string, string> = {
  bug: "border-bad/40 bg-bad/10 text-bad",
  problem: "border-bad/40 bg-bad/10 text-bad",
  error: "border-bad/40 bg-bad/10 text-bad",
  incident:
    "border-bad/40 bg-bad/10 text-bad",
  outage: "border-bad/40 bg-bad/10 text-bad",
  feature:
    "border-merged/40 bg-merged/10 text-merged",
  enhancement:
    "border-merged/40 bg-merged/10 text-merged",
  suggestion:
    "border-merged/40 bg-merged/10 text-merged",
  idea: "border-merged/40 bg-merged/10 text-merged",
  feedback:
    "border-info/40 bg-info/10 text-info",
  review: "border-info/40 bg-info/10 text-info",
  question:
    "border-warn/40 bg-warn/10 text-warn",
  help: "border-warn/40 bg-warn/10 text-warn",
  security:
    "border-warn/40 bg-warn/10 text-warn",
  praise:
    "border-good/40 bg-good/10 text-good",
};

const palette = [
  "border-info/40 bg-info/10 text-info",
  "border-good/40 bg-good/10 text-good",
  "border-warn/40 bg-warn/10 text-warn",
  "border-merged/40 bg-merged/10 text-merged",
  "border-bad/40 bg-bad/10 text-bad",
];

// tagChip returns the chip's color classes + display label. kind: tags
// render as just the type name — the color is the label.
export function tagChip(t: string): { cls: string; label: string } {
  if (t.startsWith("kind:")) {
    const kind = t.slice(5).toLowerCase();
    const cls = semantic[kind] ?? palette[hash(kind) % palette.length] ?? "";
    return { cls, label: t.slice(5) };
  }
  return {
    cls: "border-border bg-surface-2 text-fg hover:bg-hover",
    label: t,
  };
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}
