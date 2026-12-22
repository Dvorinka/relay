import { createSignal, For, Show } from "solid-js";
import type { BriefPolicy, Project, StatusDef } from "@relay/api-client";
import { api } from "../../lib/api";
import { ApiClientError } from "@relay/api-client";
import { statusDefs } from "./meta";
import { PlusIcon, XIcon } from "../../components/icons";
import { SettingsSection } from "../../components/settings";
import {
  ColorField,
  Field,
  FormError,
  inputClass,
  listClass,
  primaryButtonClass,
  secondaryButtonClass,
  Segmented,
} from "../../components/ui";

// Project-level customization: issue lanes (custom statuses), the linked
// local folder and the visual-brief policy. Rendered inside the project's
// Settings tab.
export function ProjectConfigSections(props: {
  project: Project;
  onSaved: () => void;
}) {
  const [defs, setDefs] = createSignal<StatusDef[]>(
    statusDefs(props.project).map((d) => ({ ...d })),
  );
  const [folder, setFolder] = createSignal(props.project.local_path ?? "");
  const [policy, setPolicy] = createSignal<BriefPolicy>(
    (props.project.brief_policy as BriefPolicy) || "on_request",
  );
  const [saving, setSaving] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const patch = (idx: number, p: Partial<StatusDef>) =>
    setDefs((cur) => cur.map((d, i) => (i === idx ? { ...d, ...p } : d)));

  const remove = (idx: number) =>
    setDefs((cur) => cur.filter((_, i) => i !== idx));

  const add = () =>
    setDefs((cur) => [
      ...cur,
      {
        id: `lane_${cur.length + 1}`,
        label: "New lane",
        color: "#2563eb",
      },
    ]);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const next = defs();
      const isDefault =
        next.length === 6 &&
        next.every((d, i) => d.id === statusDefs(undefined)[i]?.id);
      await api.setProjectStatuses(
        props.project.id,
        isDefault ? null : next,
      );
      const path = folder().trim();
      if ((path || null) !== (props.project.local_path ?? null)) {
        await api.setProjectLocalPath(props.project.id, path || null);
      }
      if (policy() !== props.project.brief_policy) {
        await api.setBriefPolicy(props.project.id, policy());
      }
      props.onSaved();
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      setError(
        e instanceof ApiClientError ? e.message : "That did not save. Try again.",
      );
    } finally {
      setSaving(false);
    }
  };

  // One button per section, and each saves the lot: they are one record.
  const saveRow = () => (
    <div class="flex items-center gap-3">
      <button type="button" onClick={() => void save()} disabled={saving()} class={primaryButtonClass}>
        {saving() ? "Saving" : "Save"}
      </button>
      <Show when={saved()}>
        <span class="text-base text-good" role="status">Saved</span>
      </Show>
      <FormError message={error()} />
    </div>
  );

  return (
    <>
      <SettingsSection
        title="Board lanes"
        note="The steps an issue goes through, in board order. Move the issues out of a lane before you remove it."
      >
        <ul class={listClass.replace("overflow-hidden ", "")}>
          <For each={defs()}>
            {(d, i) => (
              <li class="flex items-center gap-3 px-3 py-2.5">
                <ColorField
                  value={d.color}
                  label={`Colour of ${d.label}`}
                  onPick={(hex) => patch(i(), { color: hex })}
                />
                <input
                  value={d.label}
                  aria-label="Lane name"
                  onInput={(e) => {
                    const label = e.currentTarget.value;
                    patch(i(), {
                      label,
                      // id follows the label until it diverges; keeps new
                      // lanes sane without an extra field
                      id: d.id.startsWith("lane_")
                        ? label
                            .toLowerCase()
                            .replace(/[^a-z0-9]+/g, "_")
                            .replace(/^_+|_+$/g, "") || d.id
                        : d.id,
                    });
                  }}
                  class={`${inputClass} min-w-0 flex-1`}
                />
                <label class="flex shrink-0 items-center gap-2 text-base text-muted">
                  <input
                    type="checkbox"
                    checked={d.closed === true}
                    onChange={(e) => patch(i(), { closed: e.currentTarget.checked })}
                    class="h-4 w-4 accent-fg"
                  />
                  Finished
                </label>
                <button
                  type="button"
                  aria-label={`Remove ${d.label}`}
                  title="Remove lane"
                  onClick={() => remove(i())}
                  disabled={defs().length <= 1}
                  class="grid h-9 w-9 shrink-0 place-items-center rounded-md text-faint transition-colors hover:bg-hover hover:text-bad disabled:opacity-30"
                >
                  <XIcon class="h-4 w-4" />
                </button>
              </li>
            )}
          </For>
        </ul>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" onClick={add} disabled={defs().length >= 24} class={secondaryButtonClass}>
            <PlusIcon class="h-4 w-4" />
            Add a lane
          </button>
          {saveRow()}
        </div>
      </SettingsSection>

      <SettingsSection title="Agents" note="What agents may read here, and when they should draw.">
        <Field label="Folder with the code">
          <input
            value={folder()}
            onInput={(e) => setFolder(e.currentTarget.value)}
            placeholder="/srv/code/carrier"
            class={inputClass}
          />
          <span class="mt-1.5 block text-base text-muted">
            A path on the machine that runs the Relay server. Agents can then read its files, and you can mention one
            in chat with @file:
          </span>
        </Field>
        <div>
          <p class="mb-1.5 text-base font-medium">Diagrams of their work</p>
          <Segmented
            label="Diagrams of their work"
            value={policy()}
            onChange={setPolicy}
            options={[
              { value: "on_request", label: "When asked" },
              { value: "pre_merge", label: "Before every approval" },
              { value: "never", label: "Never" },
            ]}
          />
        </div>
        {saveRow()}
      </SettingsSection>
    </>
  );
}
