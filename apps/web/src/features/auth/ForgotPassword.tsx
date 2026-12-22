import { A } from "@solidjs/router";
import { createSignal, Show } from "solid-js";
import { api } from "../../lib/api";
import {
  AuthField,
  AuthLayout,
  authButtonClass,
  authInputClass,
} from "./AuthLayout";

export default function ForgotPassword() {
  const [sent, setSent] = createSignal(false);
  const [pending, setPending] = createSignal(false);

  async function onSubmit(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    setPending(true);
    try {
      // Always 204 by design; never reveals whether the email exists.
      await api.forgotPassword(String(data.get("email") ?? ""));
    } catch {
      // Even a failure shows the same message — no account enumeration.
    } finally {
      setSent(true);
      setPending(false);
    }
  }

  return (
    <AuthLayout
      title="Reset your password"
      subtitle="We will email you a link to choose a new one."
      footer={
        <>
          <A href="/login" class="link font-semibold">
            Back to sign in
          </A>
        </>
      }
    >
      <Show
        when={!sent()}
        fallback={
          <p class="rounded-lg bg-sunken px-4 py-3.5 text-md" role="status">
            If there is an account for that email, the link is on its way. Check your spam folder too.
          </p>
        }
      >
        <form onSubmit={onSubmit} class="flex flex-col gap-5">
          <AuthField label="Email">
            <input
              type="email"
              name="email"
              required
              autocomplete="email"
              class={authInputClass}
            />
          </AuthField>
          <button type="submit" disabled={pending()} class={authButtonClass}>
            {pending() ? "Sending" : "Send reset link"}
          </button>
        </form>
      </Show>
    </AuthLayout>
  );
}
