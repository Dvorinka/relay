import { useNavigate, useSearchParams } from "@solidjs/router";
import { createSignal, Show } from "solid-js";
import { FormError, Spinner, turnButtonClass } from "../components/ui";
import { AuthFrame, authButtonClass } from "../features/auth/AuthLayout";
import { api } from "../lib/api";
import { ApiClientError } from "@relay/api-client";
import { useSession } from "../stores/session";

// Desktop-connect approval surface. The desktop shell starts a browser-auth
// code, opens the system browser here, the signed-in user approves it, and
// the desktop picks the resulting session up by polling. Codes are
// short-lived and single-use, enforced server-side.
export default function Connect() {
  const [params] = useSearchParams<{ code?: string }>();
  const session = useSession();
  const nav = useNavigate();
  const [done, setDone] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);

  const code = () => params.code ?? null;
  const shortCode = () => {
    const c = code();
    return c ? `${c.slice(0, 4)}…${c.slice(-4)}` : null;
  };

  async function approve() {
    const c = code();
    if (!c || pending()) return;
    setPending(true);
    setError(null);
    try {
      await api.browserAuthApprove(c);
      setDone(true);
    } catch (e) {
      if (e instanceof ApiClientError && e.status === 409) {
        setError("That code was already used or approved elsewhere.");
      } else if (
        e instanceof ApiClientError &&
        (e.status === 400 || e.status === 404)
      ) {
        setError("This code has expired. Start again from the app.");
      } else {
        setError(e instanceof Error ? e.message : "That did not go through. Try again.");
      }
    }
    setPending(false);
  }

  return (
    <AuthFrame
      title={done() ? "The app is signed in" : "Sign the desktop app in?"}
      note={
        done()
          ? "You can close this tab and go back to it."
          : "Only approve this if you just started it from the Relay app. It works once and runs out after 10 minutes."
      }
    >
      <Show when={!done()}>
        <Show when={shortCode()}>
          <p class="mb-5 flex items-baseline justify-between gap-4 rounded-lg bg-sunken px-4 py-3.5 text-md">
            Code
            <span class="font-mono text-base">{shortCode()}</span>
          </p>
        </Show>
        <FormError message={code() ? error() : "This link has no code in it. Start again from the app."} />
        <Show
          when={session.user()}
          fallback={
            <button
              type="button"
              class={`${authButtonClass} mt-3`}
              onClick={() => nav(`/login?next=${encodeURIComponent(`/connect?code=${code()}`)}`)}
            >
              Sign in to approve
            </button>
          }
        >
          <button
            type="button"
            class={`${turnButtonClass} mt-3 h-12 w-full`}
            disabled={pending() || !code()}
            onClick={() => void approve()}
          >
            <Show when={pending()}>
              <Spinner class="h-3.5 w-3.5" />
            </Show>
            Approve as {session.user()?.name}
          </button>
        </Show>
      </Show>
    </AuthFrame>
  );
}
