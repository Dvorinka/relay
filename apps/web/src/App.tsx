import type { ParentProps } from "solid-js";
import { createEffect } from "solid-js";
import { CommandPalette } from "./components/CommandPalette";
import { ConfirmHost } from "./components/Confirm";
import { ProfileModalHost } from "./components/ProfileModal";
import { CommitModalHost } from "./features/github/CommitModal";
import { GitHubCreateModalHost } from "./features/github/CreateModals";
import { GitHubIssueModalHost } from "./features/github/GitHubIssueModal";
import { Frame } from "./components/Frame";
import { RequireAuth } from "./features/auth/guards";
import { setFaviconBadge } from "./lib/favicon";
import { ProjectsProvider } from "./stores/projects";
import { useTurn } from "./stores/turn";

// "(N) Relay" in the tab and window title plus a badge on the favicon: how
// many things are waiting on you, the same number the gap shows.
function TitleBadge() {
  const { turn } = useTurn();
  createEffect(() => {
    const n = turn().length;
    document.title = n > 0 ? `(${n > 99 ? "99+" : n}) Relay` : "Relay";
    setFaviconBadge(n);
  });
  return null;
}

export default function App(props: ParentProps) {
  return (
    <RequireAuth>
      <ProjectsProvider>
        <TitleBadge />
        <Frame>{props.children}</Frame>
        <CommandPalette />
        <ProfileModalHost />
        <CommitModalHost />
        <GitHubCreateModalHost />
        <GitHubIssueModalHost />
        <ConfirmHost />
      </ProjectsProvider>
    </RequireAuth>
  );
}
