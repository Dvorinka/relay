import { A, useSearchParams } from "@solidjs/router";
import { ApiClientError } from "@relay/api-client";
import { createSignal, Show } from "solid-js";
import { FormError } from "../../components/ui";
import { api } from "../../lib/api";
import {
  AuthField,
  AuthLayout,
  authButtonClass,
  authInputClass,
} from "./AuthLayout";

export default function ResetPassword() {
  const [params] = useSearchParams<{ token?: string }>();
  const token = () =>
    typeof params.token === "string" ? params.token : undefined;

  const [error, setError] = createSignal<string | null>(null);
  const [done, setDone] = createSignal(false);
  const [pending, setPending] = createSignal(false);

  async function onSubmit(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    const password = String(data.get("password") ?? "");
    const confirm = String(data.get("confirm") ?? "");
    if (password !== confirm) {
      setError("The two passwords are different.");
      return;
    }
    setError(null);
    setPending(true);
    try {
      await api.resetPassword(token() ?? "", password);
      setDone(true);
    } catch (err) {
      setError(
        err instanceof ApiClientError && err.status === 400
          ? "This link has expired or was already used. Ask for a new one."
          : err instanceof Error
            ? err.message
            : "Reset failed",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <AuthLayout
      title="Choose a new password"
    >
      <Show
        when={token()}
        fallback={
          <p class="rounded-lg bg-sunken px-4 py-3.5 text-md">
            This link is incomplete. Ask for a{" "}
            <A href="/forgot" class="link font-semibold">
              new one
            </A>
            .
          </p>
        }
      >
        <Show
          when={!done()}
          fallback={
            <p class="rounded-lg bg-sunken px-4 py-3.5 text-md">
              Password saved.{" "}
              <A
                href="/login"
                class="link font-semibold"
              >
                Sign in
              </A>{" "}
              with your new password.
            </p>
          }
        >
          <form onSubmit={onSubmit} class="flex flex-col gap-5">
            <AuthField label="New password">
              <input
                type="password"
                name="password"
                required
                autocomplete="new-password"
                class={authInputClass}
              />
            </AuthField>
            <AuthField label="The same password again">
              <input
                type="password"
                name="confirm"
                required
                autocomplete="new-password"
                class={authInputClass}
              />
            </AuthField>
            <FormError message={error()} />
            <button type="submit" disabled={pending()} class={authButtonClass}>
              {pending() ? "Saving" : "Save password"}
            </button>
          </form>
        </Show>
      </Show>
    </AuthLayout>
  );
}
