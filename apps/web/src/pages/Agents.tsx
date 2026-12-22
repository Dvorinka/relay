import { createSignal, Show } from "solid-js";
import { FullPageSpinner, PageHead, pageClass, primaryButtonClass } from "../components/ui";
import AgentsSection from "../features/agents/AgentsSection";
import { useSession } from "../stores/session";
import { activeWorkspace } from "../stores/workspace";

export default function Agents() {
  const session = useSession();
  const ws = activeWorkspace(session.workspaces);
  const canManage = () => ws()?.role === "owner" || ws()?.role === "admin";
  const [inviting, setInviting] = createSignal(false);
  return (
    <Show when={ws()} fallback={<FullPageSpinner />}>
      {(w) => (
        <div class={pageClass}>
          <PageHead title="Agents" note="Who works alongside you, where, and which of them is waiting on you.">
            <Show when={canManage() && !inviting()}>
              <button type="button" class={primaryButtonClass} onClick={() => setInviting(true)}>
                Invite an agent
              </button>
            </Show>
          </PageHead>
          <AgentsSection
            workspaceId={w().id}
            canManage={canManage()}
            inviting={inviting()}
            onInviting={setInviting}
          />
        </div>
      )}
    </Show>
  );
}
