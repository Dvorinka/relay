import type { AgentScope } from "@relay/api-client";
import { For, Show } from "solid-js";

// Permissions in the words of what an agent does with them. The wire names
// (message:read, ...) stay in the invite prompt, where the agent reads them.
const AREAS: { label: string; see?: AgentScope; change?: AgentScope }[] = [
  { label: "Project name and members", see: "project:read" },
  { label: "Chat", see: "message:read", change: "message:write" },
  { label: "Channels", change: "channel:write" },
  { label: "Files shared in chat", see: "attachment:read", change: "attachment:write" },
  { label: "Issues and to dos", see: "issue:read", change: "issue:write" },
  { label: "Reviews", see: "review:read", change: "review:write" },
  { label: "Diagrams", see: "brief:read", change: "brief:write" },
  { label: "Code in the linked folder", see: "file:read" },
];

export const ALL_SCOPES: AgentScope[] = AREAS.flatMap((a) =>
  [a.see, a.change].filter((s): s is AgentScope => !!s),
);

/** One line for a set of permissions. */
export function scopeSummary(scopes: readonly string[]): string {
  if (ALL_SCOPES.every((s) => scopes.includes(s))) return "Can see and change everything";
  const change = AREAS.filter((a) => a.change && scopes.includes(a.change)).map((a) => a.label.toLowerCase());
  const see = AREAS.filter((a) => a.see && scopes.includes(a.see)).map((a) => a.label.toLowerCase());
  if (change.length === 0) return see.length ? `Can only look at ${see.join(", ")}` : "Can do nothing here";
  return `Can change ${change.join(", ")}`;
}

export function ScopePicker(props: { value: AgentScope[]; onChange: (s: AgentScope[]) => void }) {
  const toggle = (s: AgentScope) =>
    props.onChange(props.value.includes(s) ? props.value.filter((x) => x !== s) : [...props.value, s]);
  const box = (s: AgentScope | undefined, label: string) => (
    <td class="w-20 py-1.5 text-center">
      <Show when={s}>
        {(scope) => (
          <input
            type="checkbox"
            aria-label={label}
            checked={props.value.includes(scope())}
            onChange={() => toggle(scope())}
            class="h-4 w-4 align-middle accent-fg"
          />
        )}
      </Show>
    </td>
  );
  return (
    <table class="w-full max-w-md text-base">
      <thead>
        <tr class="text-sm text-muted">
          <th class="pb-1 text-left font-medium">Permission</th>
          <th class="pb-1 font-medium">See</th>
          <th class="pb-1 font-medium">Change</th>
        </tr>
      </thead>
      <tbody class="divide-y divide-border">
        <For each={AREAS}>
          {(a) => (
            <tr>
              <th class="py-1.5 text-left font-normal">{a.label}</th>
              {box(a.see, `See ${a.label.toLowerCase()}`)}
              {box(a.change, `Change ${a.label.toLowerCase()}`)}
            </tr>
          )}
        </For>
      </tbody>
    </table>
  );
}
