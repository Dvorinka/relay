// SMTP setup — in-app alternative to SMTP_* env vars. Powers channel
// email alerts and any transactional mail (auth magic links included).
import { createResource, createSignal, Show, type JSX } from "solid-js";
import { Field, FormError, inputClass, secondaryButtonClass, SubmitButton } from "../../components/ui";
import { api } from "../../lib/api";

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export default function SmtpSection(props: { canManage: boolean }) {
  const [smtp, { refetch }] = createResource(() =>
    api.getSmtpSettings().catch(() => null),
  );
  const [error, setError] = createSignal<string | null>(null);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);
  const [testTo, setTestTo] = createSignal("");
  const [testing, setTesting] = createSignal(false);

  const envBacked = () => smtp()?.smtp.source === "env";

  async function save(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    setError(null);
    setNotice(null);
    setPending(true);
    try {
      await api.putSmtpSettings({
        host: String(data.get("host") ?? "").trim(),
        port: Number(data.get("port") ?? 587),
        username: String(data.get("username") ?? "").trim(),
        password: String(data.get("password") ?? ""),
        from_address: String(data.get("from_address") ?? "").trim(),
        from_name: String(data.get("from_name") ?? "").trim(),
      });
      setNotice("Saved.");
      refetch();
    } catch (err) {
      setError(errorMessage(err, "That did not save. Try again."));
    } finally {
      setPending(false);
    }
  }

  async function sendTest() {
    setError(null);
    setNotice(null);
    setTesting(true);
    try {
      await api.testSmtp(testTo());
      setNotice("Sent. Check that inbox.");
    } catch (err) {
      setError(errorMessage(err, "The test email was not sent."));
    } finally {
      setTesting(false);
    }
  }

  const field = (
    name: string,
    label: string,
    value: string | number,
    more: JSX.InputHTMLAttributes<HTMLInputElement> = {},
  ) => (
    <Field label={label}>
      <input name={name} value={value} class={inputClass} {...more} />
    </Field>
  );

  return (
    <>
      <Show when={envBacked()}>
        <p class="rounded-xl bg-sunken px-4 py-3.5 text-base">
          Mail goes through {smtp()?.smtp.host}, port {smtp()?.smtp.port}, as {smtp()?.smtp.from_address}. That comes
          from the server's environment. Saving here replaces it.
        </p>
      </Show>
      <Show
        when={props.canManage}
        fallback={
          <p class="text-md text-muted">
            {smtp()?.smtp.configured ? "Set up. " : "Not set up yet. "}Only the workspace owner can change it.
          </p>
        }
      >
        <form onSubmit={save} class="flex flex-col gap-4">
          <div class="grid gap-4 sm:grid-cols-2">
            {field("host", "Server", smtp()?.smtp.host ?? "", { required: true, placeholder: "smtp.example.com" })}
            {field("port", "Port", smtp()?.smtp.port ?? 587, { required: true, type: "number" })}
            {field("username", "Username", smtp()?.smtp.username ?? "", { autocomplete: "off" })}
            {field("password", "Password", "", {
              type: "password",
              autocomplete: "new-password",
              placeholder: smtp()?.smtp.has_password ? "Leave empty to keep the current one" : "",
            })}
            {field("from_address", "Send from", smtp()?.smtp.from_address ?? "", {
              required: true,
              type: "email",
              placeholder: "relay@example.com",
            })}
            {field("from_name", "Sender name", smtp()?.smtp.from_name ?? "", { placeholder: "Relay" })}
          </div>
          <div class="flex flex-wrap items-center gap-3">
            <SubmitButton pending={pending()}>{pending() ? "Saving" : "Save"}</SubmitButton>
            <FormError message={error()} />
            <Show when={notice()}>
              <span class="text-base text-good" role="status">{notice()}</span>
            </Show>
          </div>
        </form>
        <Show when={smtp()?.smtp.configured}>
          <div class="flex max-w-md items-end gap-2">
            <div class="flex-1">
              <Field label="Send a test email to">
                <input
                  type="email"
                  value={testTo()}
                  onInput={(e) => setTestTo(e.currentTarget.value)}
                  class={inputClass}
                />
              </Field>
            </div>
            <button
              type="button"
              disabled={testing() || !testTo().includes("@")}
              onClick={() => void sendTest()}
              class={secondaryButtonClass}
            >
              {testing() ? "Sending" : "Send test"}
            </button>
          </div>
        </Show>
      </Show>
    </>
  );
}
