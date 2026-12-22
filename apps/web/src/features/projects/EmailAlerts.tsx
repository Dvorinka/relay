// EmailAlerts - the channel's notify-by-email list. Every new message in
// the channel mails these addresses; needs SMTP configured (workspace
// settings, or SMTP_* env on the server).
import { createEffect, createSignal, untrack } from "solid-js";
import type { Channel } from "@relay/api-client";
import { api } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { Field, FormError, inputClass, secondaryButtonClass, SubmitButton } from "../../components/ui";

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export function EmailAlerts(props: {
  channel: () => Channel | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const [list, setList] = createSignal("");
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);

  async function save(e: SubmitEvent) {
    e.preventDefault();
    const ch = props.channel();
    if (!ch) return;
    const addrs = list()
      .split(/[\s,;]+/)
      .map((a) => a.trim())
      .filter(Boolean);
    setError(null);
    setPending(true);
    try {
      await api.updateChannel(ch.id, { email_alerts: addrs });
      props.onSaved();
      props.onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err, "Could not save email alerts"));
    } finally {
      setPending(false);
    }
  }

  createEffect(() => {
    if (!props.open) return;
    setList(untrack(() => (props.channel()?.email_alerts ?? []).join(", ")));
    setError(null);
  });

  return (
    <Modal
      open={props.open}
      onClose={() => props.onOpenChange(false)}
      title="Email alerts"
      note={`Every new message in ${props.channel()?.name ?? "this channel"} is also emailed to these people.`}
    >
      <form onSubmit={save} class="mt-4 flex flex-col gap-4">
        <Field label="Email addresses">
          <textarea
            value={list()}
            onInput={(e) => setList(e.currentTarget.value)}
            placeholder="support@example.com, oncall@example.com"
            rows={3}
            class={`${inputClass} resize-y`}
          />
        </Field>
        <p class="text-base text-muted">
          Separate them with commas, or empty the box to turn alerts off. Relay can only send mail once an owner has
          set up email in workspace settings.
        </p>
        <FormError message={error()} />
        <div class="flex justify-end gap-2">
          <button type="button" class={secondaryButtonClass} onClick={() => props.onOpenChange(false)}>
            Cancel
          </button>
          <SubmitButton pending={pending()}>{pending() ? "Saving" : "Save"}</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}
