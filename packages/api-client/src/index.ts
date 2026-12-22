import type { components, operations, paths } from "./generated/schema";

export type { components, paths };

export type ApiError = components["schemas"]["Error"];
export type User = components["schemas"]["User"];
export type AuthSession = components["schemas"]["AuthSession"];
export type Workspace = components["schemas"]["Workspace"];
export type WorkspaceRole = components["schemas"]["WorkspaceRole"];
export type WorkspaceWithRole = components["schemas"]["WorkspaceWithRole"];
export type WorkspaceMember = components["schemas"]["WorkspaceMember"];
export type LoginRequest = components["schemas"]["LoginRequest"];
export type RegisterRequest = components["schemas"]["RegisterRequest"];
export type Project = components["schemas"]["Project"];
export type CreateProjectRequest = components["schemas"]["CreateProjectRequest"];
export type ProjectOverview = components["schemas"]["ProjectOverview"];
export type JournalEntry = components["schemas"]["JournalEntry"];
export type Conversation = components["schemas"]["Conversation"];
export type Message = components["schemas"]["Message"];
export type OpsSummary =
  operations["opsSummary"]["responses"]["200"]["content"]["application/json"];
export type MessageAuthor = components["schemas"]["MessageAuthor"];
export type MessageParent = components["schemas"]["MessageParent"];
export type MentionRef = components["schemas"]["MentionRef"];
export interface Mentionables {
  users: { id: string; name: string; avatar_url?: string | null }[];
  agents: { id: string; name: string; slug: string; description?: string }[];
  issues: {
    id: string;
    key: string;
    title: string;
    status: string;
    kind: "issue" | "github_issue" | "pull_request";
    repo: string;
    github_number: number;
    url: string;
  }[];
  repos: string[];
}
export type Reaction = components["schemas"]["Reaction"];
export type ReadReceipt = components["schemas"]["ReadReceipt"];
export type SavedMessage = components["schemas"]["SavedMessage"];
export type Reminder = components["schemas"]["Reminder"];
export type ScheduledMessage = components["schemas"]["ScheduledMessage"];
export type MessageEdit = {
  body: string;
  edited_by: string;
  editor_name?: string;
  edited_at: string;
};
export interface UnfurlResult {
  found: boolean;
  url: string;
  title?: string;
  description?: string;
  image_url?: string;
  site_name?: string;
}
// Workspace SMTP setup — powers channel email alerts. source=env means the
// server fell back to SMTP_* variables; in-app settings override them.
export interface SmtpSettings {
  configured: boolean;
  source?: "db" | "env";
  host?: string;
  port?: string;
  username?: string;
  from_address?: string;
  from_name?: string;
  has_password?: boolean;
}
export interface SmtpSettingsInput {
  host: string;
  port: number;
  username?: string;
  /** Empty keeps the stored password. */
  password?: string;
  from_address: string;
  from_name?: string;
  enabled?: boolean;
}
// One unread conversation: which channel/issue/brief/thread holds unread
// messages, with the ids needed to deep-link straight to them.
export interface UnreadConversation {
  conversation_id: string;
  project_id: string;
  kind: "project" | "channel" | "issue" | "brief" | "thread";
  unread: number;
  first_unread_id?: string;
  issue_id?: string;
  issue_number?: number;
  issue_title?: string;
  brief_id?: string;
  brief_title?: string;
  parent_message_id?: string;
  title?: string;
  snippet?: string;
  author_name?: string;
  first_unread_at?: string;
}
export type ActivityIssue = components["schemas"]["ActivityIssue"];
export type ActivityMessage = components["schemas"]["ActivityMessage"];
export type Thread = components["schemas"]["Thread"];
export type ThreadSummary = components["schemas"]["ThreadSummary"];
export type Channel = components["schemas"]["Channel"];
export type Attachment = components["schemas"]["Attachment"];
export type Issue = components["schemas"]["Issue"];
export type IssueStatus = components["schemas"]["IssueStatus"];
export type IssuePriority = components["schemas"]["IssuePriority"];
export type IssueActivity = components["schemas"]["IssueActivity"];
export type Label = components["schemas"]["Label"];
export type Agent = components["schemas"]["Agent"];
export type AgentScope = components["schemas"]["AgentScope"];
export type AgentGrant = components["schemas"]["AgentGrant"];
export type McpTokenMeta = components["schemas"]["McpTokenMeta"];
export type MintedToken = components["schemas"]["MintedToken"];
export type AgentInvite = components["schemas"]["AgentInvite"];
export type AgentRedeemResult = components["schemas"]["AgentRedeemResult"];
export type AgentReview = components["schemas"]["AgentReview"];
export type ReviewStatus = NonNullable<AgentReview["status"]>;
export type PendingReviewItem = NonNullable<
  paths["/api/me/reviews"]["get"]["responses"]["200"]["content"]["application/json"]["reviews"]
>[number];
export type WebhookSubscription = components["schemas"]["WebhookSubscription"];
export type InboundHook = components["schemas"]["InboundHook"];
export type InboundPayloadMap = components["schemas"]["InboundPayloadMap"];
export type ProjectPresence = components["schemas"]["ProjectPresence"];
export type StatusDef = components["schemas"]["StatusDef"];
export type SavedFilter = components["schemas"]["SavedFilter"];
export type Brief = components["schemas"]["Brief"];
export type BriefPolicy = components["schemas"]["BriefPolicy"];
export type Idea = components["schemas"]["Idea"];
export type Board = components["schemas"]["Board"];
export type FileEntry = components["schemas"]["FileEntry"];
export type WebhookDelivery = components["schemas"]["WebhookDelivery"];

export type GitProvider = components["schemas"]["GitProvider"];
export type GitProviderSetting = components["schemas"]["GitProviderSetting"];
export type GitProviderUpdateRequest = components["schemas"]["GitProviderUpdateRequest"];

export interface LinkedRepo {
  id: string;
  owner: string;
  name: string;
  full_name: string;
  default_branch: string;
  installation_id: number;
  provider?: GitProvider;
  url: string;
}

// PullDetail is the in-app PR view payload: the pull plus its changed files,
// commits and CI checks.
export interface PullDetail {
  pull: {
    number: number;
    title: string;
    state: string;
    draft: boolean;
    merged: boolean;
    merged_at?: string | null;
    mergeable: string; // "clean" | "conflicting" | ""
    mergeable_state: string;
    body: string;
    url: string;
    author: string;
    avatar_url?: string;
    author_type?: string;
    head: string;
    base: string;
    additions: number;
    deletions: number;
    changed_files: number;
    commit_count: number;
    labels: { name: string; color?: string }[];
    assignees: { login: string; avatar_url?: string }[];
    reviewers: { login: string; avatar_url?: string }[];
    teams?: { slug: string; name: string }[];
    merged_by?: { login: string; avatar_url?: string } | null;
    created_at: string;
    updated_at: string;
    repo: LinkedRepo;
  };
  files: {
    filename: string;
    status: string;
    additions: number;
    deletions: number;
  }[];
  commits: RepoCommit[];
  checks: {
    name: string;
    status: string;
    conclusion: string;
    url: string;
  }[];
  // Latest submitted review state per reviewer + the reduced decision.
  reviews: {
    login: string;
    avatar_url?: string;
    state: string; // APPROVED | CHANGES_REQUESTED | COMMENTED | …
    submitted_at: string;
  }[];
  review_decision: string; // "approved" | "changes_requested" | "pending" | ""
}

// WorkflowRun is one row of a repo's GitHub Actions list.
export interface WorkflowRun {
  id: number;
  name: string;
  status: string; // queued | in_progress | completed | …
  conclusion: string; // success | failure | cancelled | skipped | …
  event: string;
  head_branch: string;
  head_sha: string;
  run_number: number;
  run_attempt: number;
  url: string;
  actor: string;
  created_at: string;
  updated_at: string;
}

// WorkspacePulls groups every linked repo's open PRs by project — the
// workspace-wide "all open PRs" view.
export interface WorkspacePulls {
  groups: {
    project_id: string;
    project_name: string;
    project_key: string;
    repo: LinkedRepo;
    pulls: {
      number: number;
      title: string;
      state: string;
      draft: boolean;
      url: string;
      author: string;
      avatar_url?: string;
      merged_at?: string | null;
      head: string;
      base: string;
      labels: { name: string; color?: string }[];
      assignees: { login: string; avatar_url?: string }[];
      reviewers: { login: string; avatar_url?: string }[];
      teams?: { slug: string; name: string }[];
      comments?: number;
      author_type?: string; // "User" | "Bot"
      created_at: string;
      updated_at: string;
    }[];
  }[];
  // Repos whose GitHub call failed — their groups are omitted, this is how
  // the page can still say so.
  failed?: string[];
  fetched_at?: string;
}

// WorkspaceIssues groups every linked repo's open GitHub issues by project —
// sibling of WorkspacePulls. issue_id links the mirrored Relay issue when
// one exists, so rows can deep-link in-app.
export interface WorkspaceIssues {
  groups: {
    project_id: string;
    project_name: string;
    project_key: string;
    repo: LinkedRepo;
    issues: {
      number: number;
      title: string;
      state: string;
      url: string;
      author: string;
      avatar_url?: string;
      labels: { name: string; color?: string }[];
      assignees: { login: string; avatar_url?: string }[];
      comments: number;
      author_type?: string; // "User" | "Bot"
      milestone?: string;
      issue_id?: string;
      created_at: string;
      updated_at: string;
    }[];
  }[];
  failed?: string[]; // repos whose GitHub call failed
  fetched_at: string;
}

// IssueDetail is the in-app GitHub issue view: the issue plus its comment
// thread — sibling of PullDetail.
export interface IssueDetail {
  issue: {
    number: number;
    title: string;
    state: string;
    body: string;
    url: string;
    author: string;
    avatar_url?: string;
    author_type?: string;
    labels: { name: string; color?: string }[];
    assignees: { login: string; avatar_url?: string }[];
    comment_count: number;
    milestone?: string;
    created_at: string;
    updated_at: string;
  };
  comments: {
    body: string;
    url: string;
    author: string;
    avatar_url?: string;
    author_type?: string;
    created_at: string;
  }[];
  repo: LinkedRepo;
}

export interface RepoCommit {
  sha: string;
  message: string;
  url: string;
  author: string;
  date: string;
}

// CommitDetail is the in-app commit modal payload: full message, line stats,
// touched files and CI checks on that SHA.
export interface CommitDetail {
  commit: {
    sha: string;
    message: string;
    url: string;
    author: string;
    date: string;
    additions: number;
    deletions: number;
    repo?: { full_name?: string };
  };
  files: {
    filename: string;
    status: string;
    additions: number;
    deletions: number;
  }[];
  checks: {
    name: string;
    status: string;
    conclusion: string;
    url: string;
  }[];
}

// An installable repository offered by the GitHub App / PAT — carries enough
// metadata for the picker (search, recent-first sort, project prefill).
export interface AvailableRepo {
  installation_id: number;
  provider?: GitProvider;
  full_name: string;
  owner: string;
  name: string;
  default_branch: string;
  private: boolean;
  description?: string;
  owner_avatar?: string;
  pushed_at?: string;
}

export interface DevRepoPanel {
  repo: LinkedRepo;
  issues: {
    number: number;
    title: string;
    state: string;
    url: string;
    author: string;
    avatar_url?: string;
    author_type?: string;
    comments?: number;
    updated_at: string;
  }[];
  prs: {
    number: number;
    title: string;
    state: string;
    draft: boolean;
    url: string;
    author: string;
    avatar_url?: string;
    author_type?: string;
    head: string;
    base: string;
    updated_at?: string;
  }[];
  commits: {
    sha: string;
    message: string;
    url: string;
    author: string;
    date: string;
  }[];
  error?: string;
}

export interface SearchResults {
  projects: { id: string; key: string; name: string }[];
  issues: {
    id: string;
    key: string;
    title: string;
    status: string;
    priority: string;
    project_id: string;
  }[];
  messages: {
    id: string;
    body: string;
    project_id: string;
    author: string;
    created_at: string;
  }[];
  todos: { id: string; content: string; done: boolean; project_id: string }[];
}

export interface Mention {
  id: string;
  body: string;
  created_at: string;
  project_id: string;
  conversation_id: string;
  conversation_kind: string;
  parent_message_id?: string;
  parent_conversation_id?: string;
  issue_id?: string;
  is_read: boolean;
  author: { name: string; avatar: string | null; kind: string };
}

/** An agent's request_input that is still waiting on the caller. */
export interface OpenQuestion {
  id: string;
  body: string;
  /** Ready-made answers; empty when the question is open-ended. */
  options: string[];
  created_at: string;
  project_id: string;
  conversation_id: string;
  conversation_kind: string;
  parent_message_id?: string;
  parent_conversation_id?: string;
  issue_id?: string;
  agent: { id: string; name: string; avatar_url: string | null };
  /** The message the question was asked about. */
  context?: { author: string; body: string };
}

export interface UserProfile {
  user: {
    id: string;
    name: string;
    name_color: string;
    avatar_key: string;
    created_at: string;
  };
  workspaces: { id: string; name: string; slug: string; role: string }[];
  stats: { messages: number; issues: number };
  issues: {
    id: string;
    project_id: string;
    key: string;
    title: string;
    status: string;
    priority: string;
    project: string;
    updated_at: string;
  }[];
  recent_messages: {
    id: string;
    body: string;
    project_id: string;
    project: string;
    created_at: string;
  }[];
  mentions: {
    id: string;
    body: string;
    project_id: string;
    created_at: string;
    author: { name: string; kind: string };
  }[];
}

export interface Todo {
  id: string;
  content: string;
  done: boolean;
  status?: "todo" | "in_progress" | "done";
  agent?: { id: string; name: string };
  issue?: { id: string; key: string };
  created_at?: string;
  updated_at?: string;
}

export interface DevelopmentPanel {
  repos: DevRepoPanel[];
  fetched_at: string;
}

export type CreateIssueRequest = NonNullable<
  paths["/api/projects/{projectId}/issues"]["post"]["requestBody"]
>["content"]["application/json"];
export type UpdateIssueRequest = NonNullable<
  paths["/api/issues/{issueId}"]["patch"]["requestBody"]
>["content"]["application/json"];
export type IssueFilters = NonNullable<
  paths["/api/projects/{projectId}/issues"]["get"]["parameters"]["query"]
>;

export type Health =
  paths["/api/health"]["get"]["responses"]["200"]["content"]["application/json"];

export class ApiClientError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
  }
}

export function createClient(
  baseUrl: string,
  token?: string,
  opts?: { fetch?: typeof fetch },
) {
  // Cross-origin and bearer-token clients carry no cookies: CORS '*' stays
  // valid and SameSite never bites. Same-origin keeps cookie sessions.
  const crossOrigin =
    baseUrl !== "" &&
    typeof window !== "undefined" &&
    new URL(baseUrl, window.location.href).origin !== window.location.origin;
  const credentials: RequestCredentials =
    token || crossOrigin ? "omit" : "include";
  const doFetch = opts?.fetch ?? fetch;

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    // Keep headers undefined when empty so FormData requests let the browser
    // set its own multipart boundary.
    const headers =
      token || init?.headers ? new Headers(init?.headers) : undefined;
    if (token) headers!.set("Authorization", `Bearer ${token}`);
    const res = await doFetch(`${baseUrl}${path}`, {
      ...init,
      credentials,
      ...(headers ? { headers } : {}),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as ApiError | null;
      throw new ApiClientError(
        res.status,
        body?.error?.message ?? `HTTP ${res.status}`,
      );
    }
    if (res.status === 204) {
      return undefined as T;
    }
    return (await res.json()) as T;
  }

  function send<T>(method: string, path: string, body?: unknown): Promise<T> {
    return request<T>(path, {
      method,
      headers:
        body === undefined
          ? undefined
          : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  function post<T>(path: string, body?: unknown): Promise<T> {
    return send<T>("POST", path, body);
  }

  function put<T>(path: string, body?: unknown): Promise<T> {
    return send<T>("PUT", path, body);
  }

  function patch<T>(path: string, body?: unknown): Promise<T> {
    return send<T>("PATCH", path, body);
  }

  return {
    health: (signal?: AbortSignal) =>
      request<Health>("/api/health", { signal }),

    // SMTP — workspace-admin settings for channel email alerts
    getSmtpSettings: () =>
      request<{ smtp: SmtpSettings }>("/api/settings/smtp"),
    putSmtpSettings: (input: SmtpSettingsInput) =>
      put<{ smtp: SmtpSettings }>("/api/settings/smtp", input),
    testSmtp: (to: string) =>
      post<{ sent: boolean }>("/api/settings/smtp/test", { to }),

    // Auth
    register: (input: RegisterRequest) =>
      post<AuthSession>("/api/auth/register", input),
    login: (input: LoginRequest) =>
      post<AuthSession>("/api/auth/login", input),
    logout: () => post<void>("/api/auth/logout"),
    session: (signal?: AbortSignal) =>
      request<AuthSession>("/api/auth/session", { signal }),
    forgotPassword: (email: string) =>
      post<void>("/api/auth/password/forgot", { email }),
    resetPassword: (token: string, password: string) =>
      post<void>("/api/auth/password/reset", { token, password }),
    changePassword: (currentPassword: string, newPassword: string) =>
      post<void>("/api/auth/password/change", {
        current_password: currentPassword,
        new_password: newPassword,
      }),
    updateMe: (input: { name_color?: string; github_login?: string }) =>
      patch<{ user: User }>("/api/auth/me", input),
    // Browser sign-in for the desktop shell: start, approve (signed-in),
    // poll until approved. The approve call rides the existing session.
    browserAuthStart: () =>
      post<{ code: string; expires_in: number }>("/api/auth/browser/start"),
    browserAuthApprove: (code: string) =>
      post<void>("/api/auth/browser/approve", { code }),
    browserAuthPoll: (code: string) =>
      request<{ status: "pending" | "approved"; token?: string }>(
        `/api/auth/browser/poll?code=${encodeURIComponent(code)}`,
      ),

    // Workspaces
    listWorkspaces: () =>
      request<{ workspaces: WorkspaceWithRole[] }>("/api/workspaces"),
    createWorkspace: (input: { name: string; slug?: string }) =>
      post<Workspace>("/api/workspaces", input),
    getWorkspace: (workspaceId: string) =>
      request<Workspace>(`/api/workspaces/${workspaceId}`),
    listWorkspaceMembers: (workspaceId: string) =>
      request<{ members: WorkspaceMember[] }>(
        `/api/workspaces/${workspaceId}/members`,
      ),
    inviteToWorkspace: (
      workspaceId: string,
      input: { email: string; role?: WorkspaceRole },
    ) =>
      post<WorkspaceMember>(`/api/workspaces/${workspaceId}/invite`, input),

    // Projects
    listProjects: () => request<{ projects: Project[] }>("/api/projects"),
    createProject: (input: CreateProjectRequest) =>
      post<Project>("/api/projects", input),
    getProject: (projectId: string) =>
      request<Project>(`/api/projects/${projectId}`),
    updateProject: (
      projectId: string,
      input: { name?: string; description?: string; icon?: string; color?: string },
    ) => patch<Project>(`/api/projects/${projectId}`, input),
    projectOverview: (projectId: string) =>
      request<ProjectOverview>(`/api/projects/${projectId}/overview`),
    projectConversation: (projectId: string) =>
      request<Conversation>(`/api/projects/${projectId}/conversation`),
    mentionables: (projectId: string) =>
      request<Mentionables>(`/api/projects/${projectId}/mentionables`),

    // Conversations
    listMessages: (
      conversationId: string,
      opts?: { limit?: number; before?: string; tag?: string },
    ) => {
      const query = new URLSearchParams();
      if (opts?.limit !== undefined) {
        query.set("limit", String(opts.limit));
      }
      if (opts?.before) {
        query.set("before", opts.before);
      }
      if (opts?.tag) {
        query.set("tag", opts.tag);
      }
      const qs = query.toString();
      return request<{
        messages: Message[];
        has_more: boolean;
        first_unread_id?: string;
      }>(
        `/api/conversations/${conversationId}/messages${qs ? `?${qs}` : ""}`,
      );
    },
    postMessage: (
      conversationId: string,
      body: string,
      attachmentIds?: string[],
      parentId?: string,
      tags?: string[],
      silent?: boolean,
      clientMsgId?: string,
    ) =>
      post<Message>(`/api/conversations/${conversationId}/messages`, {
        body,
        attachment_ids: attachmentIds,
        parent_id: parentId,
        ...(tags && tags.length ? { tags } : {}),
        ...(silent ? { silent } : {}),
        ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
      }),
    editMessage: (messageId: string, body: string, attachmentIds?: string[]) =>
      patch<Message>(`/api/messages/${messageId}`, {
        body,
        attachment_ids: attachmentIds,
      }),
    deleteMessage: (messageId: string) =>
      request<void>(`/api/messages/${messageId}`, { method: "DELETE" }),
    toggleReaction: (messageId: string, emoji: string) =>
      put<{ reactions: Reaction[] }>(`/api/messages/${messageId}/reactions`, {
        emoji,
      }),
    markMessageRead: (messageId: string) =>
      post<void>(`/api/messages/${messageId}/read`),
    markConversationRead: (conversationId: string) =>
      post<void>(`/api/conversations/${conversationId}/read`),
    sendTyping: (conversationId: string) =>
      post<void>(`/api/conversations/${conversationId}/typing`),
    clearConversation: (conversationId: string) =>
      request<{ cleared: number }>(
        `/api/conversations/${conversationId}/messages`,
        { method: "DELETE" },
      ),
    createThread: (messageId: string, title?: string, ttlHours?: number) =>
      post<{ thread: Thread }>(`/api/messages/${messageId}/thread`, {
        ...(title ? { title } : {}),
        ...(ttlHours !== undefined ? { ttl_hours: ttlHours } : {}),
      }),
    setThreadExpiry: (conversationId: string, expiresAt: string | null) =>
      patch<{ thread: Thread | null; deleted?: boolean }>(
        `/api/conversations/${conversationId}/expiry`,
        { expires_at: expiresAt },
      ),
    listThreads: (projectId: string) =>
      request<{ threads: Thread[] }>(`/api/projects/${projectId}/threads`),
    listChannels: (projectId: string) =>
      request<{ channels: Channel[] }>(`/api/projects/${projectId}/channels`),
    createChannel: (projectId: string, name: string) =>
      post<{ channel: Channel }>(`/api/projects/${projectId}/channels`, {
        name,
      }),
    updateChannel: (
      channelId: string,
      input: {
        name?: string;
        agents_blocked?: boolean;
        default_agent_id?: string;
        intake_mode?: "" | "receive" | "chat" | "ops";
        email_alerts?: string[];
      },
    ) => patch<{ channel: Channel }>(`/api/channels/${channelId}`, input),
    deleteChannel: (channelId: string) =>
      request<void>(`/api/channels/${channelId}`, { method: "DELETE" }),
    pinMessage: (messageId: string, pinned: boolean) =>
      request<Message>(`/api/messages/${messageId}/pin`, {
        method: pinned ? "PUT" : "DELETE",
      }),
    listPins: (conversationId: string) =>
      request<{ messages: Message[] }>(
        `/api/conversations/${conversationId}/pins`,
      ),
    opsSummary: (conversationId: string) =>
      request<OpsSummary>(`/api/conversations/${conversationId}/ops`),
    saveMessage: (messageId: string, saved: boolean) =>
      request<void>(`/api/messages/${messageId}/save`, {
        method: saved ? "PUT" : "DELETE",
      }),
    listSaved: () => request<{ messages: SavedMessage[] }>("/api/me/saved"),
    createReminder: (messageId: string, fireAt: string) =>
      post<{ id: string; fire_at: string }>("/api/reminders", {
        message_id: messageId,
        fire_at: fireAt,
      }),
    listReminders: () =>
      request<{ reminders: Reminder[] }>("/api/reminders"),
    deleteReminder: (reminderId: string) =>
      request<void>(`/api/reminders/${reminderId}`, { method: "DELETE" }),
    listMessageEdits: (messageId: string) =>
      request<{ edits: MessageEdit[] }>(`/api/messages/${messageId}/edits`),
    listScheduledMessages: (conversationId: string) =>
      request<{ scheduled: ScheduledMessage[] }>(
        `/api/conversations/${conversationId}/messages/scheduled`,
      ),
    createScheduledMessage: (
      conversationId: string,
      body: string,
      sendAt: string,
      parentId?: string,
    ) =>
      post<ScheduledMessage>(
        `/api/conversations/${conversationId}/messages/scheduled`,
        { body, send_at: sendAt, ...(parentId ? { parent_id: parentId } : {}) },
      ),
    cancelScheduledMessage: (scheduledId: string) =>
      request<void>(`/api/scheduled/${scheduledId}`, { method: "DELETE" }),
    getDigestMode: () =>
      request<{ digest_enabled: boolean }>("/api/me/digest"),
    setDigestMode: (enabled: boolean) =>
      put<{ digest_enabled: boolean }>("/api/me/digest", { enabled }),
    unfurl: (url: string) =>
      request<UnfurlResult>(`/api/unfurl?url=${encodeURIComponent(url)}`),
    presence: () => request<{ online: string[] }>("/api/me/presence"),
    projectPresence: (projectId: string) =>
      request<ProjectPresence>(`/api/projects/${projectId}/presence`),
    setPresenceViewing: (
      projectId: string,
      viewerId: string,
      conversationId: string | null,
    ) =>
      post<{ ok: boolean; expires_in: number }>(
        `/api/projects/${projectId}/presence/viewing`,
        { viewer_id: viewerId, conversation_id: conversationId },
      ),
    forwardMessage: (messageId: string, projectId: string) =>
      post<{ message: Message }>(`/api/messages/${messageId}/forward`, {
        project_id: projectId,
      }),

    // Issues
    listIssues: (projectId: string, filters?: IssueFilters) => {
      const query = new URLSearchParams();
      if (filters?.status !== undefined) {
        query.set("status", filters.status);
      }
      if (filters?.assignee) {
        query.set("assignee", filters.assignee);
      }
      if (filters?.label) {
        query.set("label", filters.label);
      }
      if (filters?.q) {
        query.set("q", filters.q);
      }
      const qs = query.toString();
      return request<{ issues: Issue[] }>(
        `/api/projects/${projectId}/issues${qs ? `?${qs}` : ""}`,
      );
    },
    createIssue: (projectId: string, input: CreateIssueRequest) =>
      post<Issue>(`/api/projects/${projectId}/issues`, input),
    getIssue: (issueId: string) =>
      request<{ issue: Issue; activity: IssueActivity[] }>(
        `/api/issues/${issueId}`,
      ),
    updateIssue: (issueId: string, patchBody: UpdateIssueRequest) =>
      patch<Issue>(`/api/issues/${issueId}`, patchBody),
    getIssueConversation: (issueId: string) =>
      request<Conversation>(`/api/issues/${issueId}/conversation`),
    createIssueFromMessage: (messageId: string, title?: string) =>
      post<Issue>(
        `/api/messages/${messageId}/issue`,
        title === undefined ? undefined : { title },
      ),

    // Labels
    listLabels: (projectId: string) =>
      request<{ labels: Label[] }>(`/api/projects/${projectId}/labels`),
    createLabel: (projectId: string, input: { name: string; color: string }) =>
      post<Label>(`/api/projects/${projectId}/labels`, input),

    // Agents
    listAgents: (workspaceId: string) =>
      request<{ agents: Agent[] }>(`/api/workspaces/${workspaceId}/agents`),
    listProjectAgents: (projectId: string) =>
      request<{ agents: Agent[] }>(`/api/projects/${projectId}/agents`),
    createAgent: (
      workspaceId: string,
      input: {
        name: string;
        slug?: string;
        description?: string;
        review_mode?: "notify" | "gate";
      },
    ) => post<Agent>(`/api/workspaces/${workspaceId}/agents`, input),
    getAgent: (agentId: string) =>
      request<{ agent: Agent; tokens: McpTokenMeta[] }>(
        `/api/agents/${agentId}`,
      ),
    updateAgent: (
      agentId: string,
      input: {
        name?: string;
        description?: string;
        review_mode?: "notify" | "gate";
        grant_all?: boolean;
        grant_scopes?: AgentScope[];
      },
    ) => patch<Agent>(`/api/agents/${agentId}`, input),
    deleteAgent: (agentId: string) =>
      request<void>(`/api/agents/${agentId}`, { method: "DELETE" }),
    grantAgentProject: (
      agentId: string,
      projectId: string,
      scopes: AgentScope[],
    ) =>
      put<AgentGrant>(`/api/agents/${agentId}/projects/${projectId}`, {
        scopes,
      }),
    revokeAgentProject: (agentId: string, projectId: string) =>
      request<void>(`/api/agents/${agentId}/projects/${projectId}`, {
        method: "DELETE",
      }),
    mintAgentToken: (
      agentId: string,
      input: { name: string; expires_in_days?: number },
    ) => post<MintedToken>(`/api/agents/${agentId}/tokens`, input),
    revokeAgentToken: (agentId: string, tokenId: string) =>
      request<void>(`/api/agents/${agentId}/tokens/${tokenId}`, {
        method: "DELETE",
      }),
    createAgentInvite: (
      workspaceId: string,
      input: {
        project_ids?: string[];
        scopes?: AgentScope[];
        expires_hours?: number;
        max_uses?: number;
      } = {},
    ) =>
      post<AgentInvite & { token: string }>(
        `/api/workspaces/${workspaceId}/agent-invites`,
        input,
      ),
    listAgentInvites: (workspaceId: string) =>
      request<{ invites: AgentInvite[] }>(
        `/api/workspaces/${workspaceId}/agent-invites`,
      ),
    deleteAgentInvite: (workspaceId: string, inviteId: string) =>
      request<void>(`/api/workspaces/${workspaceId}/agent-invites/${inviteId}`, {
        method: "DELETE",
      }),

    // GitHub
    getGitHubApp: () =>
      request<{
        registered: boolean;
        app_id?: number;
        slug?: string;
        name?: string;
        install_url?: string;
      }>("/api/github/app"),
    githubManifest: (workspaceId: string) =>
      post<{
        manifest: Record<string, unknown>;
        post_url: string;
        page_url?: string;
      }>(
        `/api/github/app/manifest?workspace=${encodeURIComponent(workspaceId)}`,
      ),
    deleteGitHubApp: () =>
      request<void>("/api/github/app", { method: "DELETE" }),
    listGitProviders: () =>
      request<{ providers: GitProviderSetting[] }>("/api/settings/providers"),
    saveGitProvider: (
      provider: "gitlab" | "bitbucket",
      input: GitProviderUpdateRequest,
    ) =>
      put<{ provider: GitProviderSetting }>(
        `/api/settings/providers/${provider}`,
        input,
      ),
    deleteGitProvider: (provider: "gitlab" | "bitbucket") =>
      request<void>(`/api/settings/providers/${provider}`, {
        method: "DELETE",
      }),
    testGitProvider: (
      provider: "gitlab" | "bitbucket",
      input?: { base_url?: string; token?: string },
    ) =>
      post<{ ok: boolean; repos: number }>(
        `/api/settings/providers/${provider}/test`,
        input ?? {},
      ),
    listGitHubInstallations: (workspaceId: string) =>
      request<{
        installations: {
          id: string;
          installation_id: number;
          account_login: string;
        }[];
        install_url?: string;
        unclaimed?: {
          installation_id: number;
          account_login: string;
          account_type: string;
        }[];
      }>(`/api/workspaces/${workspaceId}/github/installations`),
    claimGitHubInstallation: (workspaceId: string, installationId: number) =>
      request<void>(
        `/api/workspaces/${workspaceId}/github/installations/${installationId}/claim`,
        { method: "POST" },
      ),
    listAvailableRepos: (workspaceId: string, provider?: GitProvider | "all") =>
      request<{
        repos: AvailableRepo[];
      }>(
        `/api/workspaces/${workspaceId}/github/repos${provider ? `?provider=${encodeURIComponent(provider)}` : ""}`,
      ),
    listProjectRepos: (projectId: string) =>
      request<{ repos: LinkedRepo[] }>(
        `/api/projects/${projectId}/github/repos`,
      ),
    linkRepo: (
      projectId: string,
      input: {
        installation_id: number;
        provider?: GitProvider;
        owner: string;
        name: string;
        default_branch?: string;
      },
    ) =>
      put<LinkedRepo>(`/api/projects/${projectId}/github/repo`, input),
    unlinkRepo: (projectId: string, repoId: string) =>
      request<void>(`/api/projects/${projectId}/github/repo/${repoId}`, {
        method: "DELETE",
      }),
    projectDevelopment: (projectId: string) =>
      request<DevelopmentPanel>(`/api/projects/${projectId}/development`),
    pullDetail: (projectId: string, repo: string, number: number) =>
      request<PullDetail>(
        `/api/projects/${projectId}/github/pull?repo=${encodeURIComponent(repo)}&number=${number}`,
      ),
    issueDetail: (projectId: string, repo: string, number: number) =>
      request<IssueDetail>(
        `/api/projects/${projectId}/github/issue?repo=${encodeURIComponent(repo)}&number=${number}`,
      ),
    setIssueState: (
      projectId: string,
      repo: string,
      number: number,
      state: "open" | "closed",
    ) =>
      post<{ state: string }>(
        `/api/projects/${projectId}/github/issues/state?repo=${encodeURIComponent(repo)}`,
        { number, state },
      ),
    createPullRequest: (
      projectId: string,
      repo: string,
      input: { head: string; base?: string; title: string; body?: string; draft?: boolean },
    ) =>
      post<{ pull: { id: string; number: number; url: string; state: string; draft: boolean } }>(
        `/api/projects/${projectId}/github/pulls?repo=${encodeURIComponent(repo)}`,
        input,
      ),
    fileMessageOnGitHub: (
      messageId: string,
      input?: { repo_id?: string; title?: string },
    ) =>
      post<{ issue: { number: number; url: string; state: string } }>(
        `/api/messages/${messageId}/github`,
        input ?? {},
      ),
    createGitHubIssue: (projectId: string, repo: string, input: { title: string; body?: string }) =>
      post<{ issue: { id: string; number: number; url: string; state: string } }>(
        `/api/projects/${projectId}/github/issues?repo=${encodeURIComponent(repo)}`,
        input,
      ),
    createRepoLabel: (
      projectId: string,
      repo: string,
      input: { name: string; color?: string; description?: string },
    ) =>
      post<{ name: string; color?: string; description?: string }>(
        `/api/projects/${projectId}/github/labels?repo=${encodeURIComponent(repo)}`,
        input,
      ),
    repoLabels: (projectId: string, repo: string) =>
      request<{ labels: { name: string; color: string; description: string }[] }>(
        `/api/projects/${projectId}/github/labels?repo=${encodeURIComponent(repo)}`,
      ),
    repoAssignees: (projectId: string, repo: string) =>
      request<{ users: { login: string; avatar_url?: string; type?: string }[] }>(
        `/api/projects/${projectId}/github/assignees?repo=${encodeURIComponent(repo)}`,
      ),
    updateGitHubIssue: (
      projectId: string,
      repo: string,
      input: {
        number: number;
        labels?: string[];
        assignees?: string[];
        title?: string;
        body?: string;
      },
    ) =>
      post<{
        title: string;
        body: string;
        labels: { name: string; color?: string }[];
        assignees: { login: string; avatar_url?: string }[];
      }>(
        `/api/projects/${projectId}/github/issues/update?repo=${encodeURIComponent(repo)}`,
        input,
      ),
    commentOnIssue: (projectId: string, repo: string, number: number, body: string) =>
      post<{ commented: boolean }>(
        `/api/projects/${projectId}/github/issues/comments?repo=${encodeURIComponent(repo)}`,
        { number, body },
      ),
    mergePullRequest: (
      projectId: string,
      repo: string,
      number: number,
      method: "merge" | "squash" | "rebase" = "merge",
    ) =>
      post<{ merged: boolean; sha: string }>(
        `/api/projects/${projectId}/github/pull/merge?repo=${encodeURIComponent(repo)}`,
        { number, method },
      ),
    setPullState: (
      projectId: string,
      repo: string,
      number: number,
      state: "open" | "closed",
    ) =>
      post<{ state: string }>(
        `/api/projects/${projectId}/github/pull/state?repo=${encodeURIComponent(repo)}`,
        { number, state },
      ),
    reviewPullRequest: (
      projectId: string,
      repo: string,
      number: number,
      event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT",
      body: string,
    ) =>
      post<{ submitted: boolean }>(
        `/api/projects/${projectId}/github/pull/review?repo=${encodeURIComponent(repo)}`,
        { number, event, body },
      ),
    repoActions: (projectId: string, repo: string) =>
      request<{ runs: WorkflowRun[] }>(
        `/api/projects/${projectId}/github/actions?repo=${encodeURIComponent(repo)}`,
      ),
    rerunAction: (projectId: string, repo: string, runId: number) =>
      post<{ rerun: boolean }>(
        `/api/projects/${projectId}/github/actions/rerun?repo=${encodeURIComponent(repo)}`,
        { run_id: runId },
      ),
    workspacePulls: (workspaceId: string, state = "open") =>
      request<WorkspacePulls>(`/api/workspaces/${workspaceId}/github/pulls?state=${state}`),
    workspaceIssues: (workspaceId: string, state = "open") =>
      request<WorkspaceIssues>(`/api/workspaces/${workspaceId}/github/issues?state=${state}`),
    repoCommits: (projectId: string, repo: string, branch?: string) =>
      request<{ commits: RepoCommit[]; branch: string }>(
        `/api/projects/${projectId}/github/commits?repo=${encodeURIComponent(repo)}${branch ? `&branch=${encodeURIComponent(branch)}` : ""}`,
      ),
    repoCommit: (projectId: string, repo: string, sha: string) =>
      request<CommitDetail>(
        `/api/projects/${projectId}/github/commit?repo=${encodeURIComponent(repo)}&sha=${encodeURIComponent(sha)}`,
      ),
    repoBranches: (projectId: string, repo: string) =>
      request<{ branches: { name: string; protected: boolean }[]; default_branch: string }>(
        `/api/projects/${projectId}/github/branches?repo=${encodeURIComponent(repo)}`,
      ),
    importGitHub: (projectId: string, repoId?: string) =>
      post<{
        results: {
          repo: string;
          issues: { created: number; updated: number };
          prs: { created: number; updated: number };
          truncated?: boolean;
          error?: string;
        }[];
      }>(`/api/projects/${projectId}/github/import`, repoId ? { repo_id: repoId } : {}),

    // Todos
    listTodos: (projectId: string) =>
      request<{ todos: Todo[] }>(`/api/projects/${projectId}/todos`),
    listJournal: (projectId: string, limit = 50) =>
      request<{ entries: JournalEntry[] }>(
        `/api/projects/${projectId}/journal?limit=${encodeURIComponent(String(limit))}`,
      ),
    createTodo: (projectId: string, content: string, issueId?: string) =>
      post<Todo>(`/api/projects/${projectId}/todos`, {
        content,
        ...(issueId ? { issue_id: issueId } : {}),
      }),
    updateTodo: (
      todoId: string,
      body: {
        content?: string;
        done?: boolean;
        status?: "todo" | "in_progress" | "done";
        issue_id?: string;
      },
    ) =>
      patch<Todo>(`/api/todos/${todoId}`, body),
    deleteTodo: (todoId: string) =>
      request<void>(`/api/todos/${todoId}`, { method: "DELETE" }),
    deleteTodos: (projectId: string, ids: string[]) =>
      post<{ deleted: number }>(`/api/projects/${projectId}/todos/delete`, {
        ids,
      }),
    issueByKey: (projectId: string, key: string) =>
      request<{ id: string; key: string }>(
        `/api/projects/${projectId}/issues/key/${encodeURIComponent(key)}`,
      ),

    // Search
    search: (q: string) =>
      request<SearchResults>(`/api/search?q=${encodeURIComponent(q)}`),

    // Agent work reviews
    listReviews: (projectId: string, status?: string) =>
      request<{ reviews: AgentReview[]; pending: number }>(
        `/api/projects/${projectId}/reviews${status ? `?status=${status}` : ""}`,
      ),
    getReview: (reviewId: string) =>
      request<{ review: AgentReview }>(`/api/reviews/${reviewId}`),
    respondToReview: (
      reviewId: string,
      status: "approved" | "changes_requested",
      response?: string,
    ) =>
      post<{ review: AgentReview }>(`/api/reviews/${reviewId}/respond`, {
        status,
        ...(response ? { response } : {}),
      }),
    myReviews: () =>
      request<{ reviews: PendingReviewItem[] }>(`/api/me/reviews`),
    issueReviews: (issueId: string) =>
      request<{ reviews: AgentReview[] }>(`/api/issues/${issueId}/reviews`),
    pushIssueToGitHub: (issueId: string, repoId?: string) =>
      post<Issue>(`/api/issues/${issueId}/github`, repoId ? { repo_id: repoId } : {}),

    // Outbound webhooks — project event subscriptions for external agents
    listWebhooks: (projectId: string) =>
      request<{ webhooks: WebhookSubscription[]; catalog: string[] }>(
        `/api/projects/${projectId}/webhooks`,
      ),
    createWebhook: (
      projectId: string,
      body: {
        url?: string;
        events: string[];
        active?: boolean;
        relay_managed?: boolean;
      },
    ) =>
      post<WebhookSubscription>(`/api/projects/${projectId}/webhooks`, body),
    updateWebhook: (
      webhookId: string,
      body: { url?: string; events?: string[]; active?: boolean },
    ) =>
      request<{ webhook: WebhookSubscription }>(`/api/webhooks/${webhookId}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
    deleteWebhook: (webhookId: string) =>
      request<void>(`/api/webhooks/${webhookId}`, { method: "DELETE" }),
    webhookDeliveries: (webhookId: string) =>
      request<{ deliveries: WebhookDelivery[] }>(
        `/api/webhooks/${webhookId}/deliveries`,
      ),
    testWebhook: (webhookId: string) =>
      post<{ queued: boolean }>(`/api/webhooks/${webhookId}/test`, {}),

    // Inbound hooks — token-secured endpoints that post into a channel
    listInboundHooks: (projectId: string) =>
      request<{ hooks: InboundHook[] }>(`/api/projects/${projectId}/hooks`),
    createInboundHook: (
      projectId: string,
      body: {
        name: string;
        conversation_id: string;
        kind?: string;
        header_template?: string;
        payload_map?: InboundPayloadMap;
      },
    ) =>
      post<{ hook: InboundHook; url: string; token: string }>(
        `/api/projects/${projectId}/hooks`,
        body,
      ),
    updateInboundHook: (
      hookId: string,
      body: {
        name?: string;
        enabled?: boolean;
        kind?: string;
        header_template?: string;
        payload_map?: InboundPayloadMap;
      },
    ) =>
      request<{ hook: InboundHook }>(`/api/inbound-hooks/${hookId}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
    rotateInboundHook: (hookId: string) =>
      post<{ hook: InboundHook; url: string; token: string }>(
        `/api/inbound-hooks/${hookId}/rotate`,
        {},
      ),
    deleteInboundHook: (hookId: string) =>
      request<void>(`/api/inbound-hooks/${hookId}`, { method: "DELETE" }),

    // Avatars — same FormData trick as uploadAttachment
    uploadAvatar: (file: File) => {
      const form = new FormData();
      form.set("file", file);
      return request<{ avatar_url: string }>(`/api/me/avatar`, {
        method: "PUT",
        body: form,
      });
    },
    uploadAgentAvatar: (agentId: string, file: File) => {
      const form = new FormData();
      form.set("file", file);
      return request<{ id: string; avatar_url: string }>(
        `/api/agents/${agentId}/avatar`,
        { method: "PUT", body: form },
      );
    },
    uploadProjectIcon: (projectId: string, file: File) => {
      const form = new FormData();
      form.set("file", file);
      return request<{ id: string; icon_url: string }>(
        `/api/projects/${projectId}/icon`,
        { method: "PUT", body: form },
      );
    },
    adoptGithubIcon: (projectId: string) =>
      post<{ id: string; icon_url: string }>(
        `/api/projects/${projectId}/icon/github`,
      ),
    // Paste-a-link avatar/icon set: every PUT image endpoint also accepts
    // {"url"} and fetches the image server-side.
    uploadImageURL: (path: string, url: string) =>
      put<{ avatar_url?: string; icon_url?: string; id?: string }>(path, {
        url,
      }),
    uploadWorkspaceIcon: (workspaceId: string, file: File) => {
      const form = new FormData();
      form.set("file", file);
      return request<{ id: string; avatar_url: string }>(
        `/api/workspaces/${workspaceId}/icon`,
        { method: "PUT", body: form },
      );
    },

    // Realtime / notifications
    unread: () =>
      request<{
        unread: Record<string, number>;
        reviews?: Record<string, number>;
        conversations?: UnreadConversation[];
      }>(`/api/me/unread`),
    myQuestions: () =>
      request<{ questions: OpenQuestion[] }>(`/api/me/questions`),
    mentions: () =>
      request<{ mentions: Mention[] }>(`/api/me/mentions`),
    // Cross-project dashboard feed: open issues, GitHub PRs, latest messages.
    myActivity: () =>
      request<{
        open_issues: ActivityIssue[];
        open_prs: ActivityIssue[];
        recent_messages: ActivityMessage[];
      }>(`/api/me/activity`),
    userProfile: (userId: string) =>
      request<UserProfile>(`/api/users/${userId}/profile`),

    // Statuses / local folder / saved views / boards
    setProjectStatuses: (projectId: string, statuses: StatusDef[] | null) =>
      put<{ statuses: StatusDef[] }>(
        `/api/projects/${projectId}/statuses`,
        { statuses },
      ),
    setProjectLocalPath: (projectId: string, path: string | null) =>
      put<{ local_path: string | null }>(
        `/api/projects/${projectId}/local_path`,
        { path },
      ),
    listProjectFiles: (projectId: string, path = "", recursive = false) =>
      request<{ entries: FileEntry[]; truncated: boolean }>(
        `/api/projects/${projectId}/files?path=${encodeURIComponent(path)}${recursive ? "&recursive=1" : ""}`,
      ),
    readProjectFile: (projectId: string, path: string) =>
      request<{ path: string; content: string; size: number }>(
        `/api/projects/${projectId}/files/read?path=${encodeURIComponent(path)}`,
      ),
    listSavedFilters: (projectId: string) =>
      request<{ filters: SavedFilter[] }>(
        `/api/projects/${projectId}/filters`,
      ),
    createSavedFilter: (
      projectId: string,
      input: { name: string; filters: Record<string, unknown> },
    ) =>
      post<SavedFilter>(`/api/projects/${projectId}/filters`, input),
    deleteSavedFilter: (projectId: string, filterId: string) =>
      request<{ deleted: boolean }>(
        `/api/projects/${projectId}/filters/${filterId}`,
        { method: "DELETE" },
      ),
    listBoards: (projectId: string) =>
      request<{ boards: Board[] }>(`/api/projects/${projectId}/boards`),
    createBoard: (
      projectId: string,
      input: { name: string; filters: Record<string, unknown> },
    ) => post<Board>(`/api/projects/${projectId}/boards`, input),
    deleteBoard: (projectId: string, boardId: string) =>
      request<{ deleted: boolean }>(
        `/api/projects/${projectId}/boards/${boardId}`,
        { method: "DELETE" },
      ),

    // Visual briefs
    listBriefs: (projectId: string, issueId?: string) =>
      request<{ briefs: Brief[]; policy: BriefPolicy }>(
        `/api/projects/${projectId}/briefs${issueId ? `?issue_id=${issueId}` : ""}`,
      ),
    createBrief: (
      projectId: string,
      input: {
        title: string;
        summary?: string;
        issue_id?: string;
        scene?: Record<string, unknown>;
      },
    ) => post<Brief>(`/api/projects/${projectId}/briefs`, input),
    getBrief: (briefId: string) => request<Brief>(`/api/briefs/${briefId}`),
    updateBrief: (
      briefId: string,
      input: {
        title?: string;
        summary?: string;
        status?: "open" | "resolved" | "archived";
        scene?: Record<string, unknown>;
      },
    ) => patch<Brief>(`/api/briefs/${briefId}`, input),
    deleteBrief: (briefId: string) =>
      request<void>(`/api/briefs/${briefId}`, { method: "DELETE" }),
    briefConversation: (briefId: string) =>
      request<{ id: string }>(`/api/briefs/${briefId}/conversation`),
    setBriefPolicy: (projectId: string, policy: BriefPolicy) =>
      post<{ policy: BriefPolicy }>(
        `/api/projects/${projectId}/brief-policy`,
        { policy },
      ),

    // Ideas (brainstorm/mindmap docs, Excalidraw scenes)
    listIdeas: (projectId: string) =>
      request<{ ideas: Idea[] }>(`/api/projects/${projectId}/ideas`),
    listWorkspaceIdeas: (workspaceId: string) =>
      request<{ ideas: Idea[] }>(`/api/workspaces/${workspaceId}/ideas`),
    createIdea: (
      projectId: string,
      input: {
        title: string;
        summary?: string;
        scene?: Record<string, unknown>;
      },
    ) => post<Idea>(`/api/projects/${projectId}/ideas`, input),
    createWorkspaceIdea: (
      workspaceId: string,
      input: {
        title: string;
        summary?: string;
        scene?: Record<string, unknown>;
        project_id?: string;
      },
    ) => post<Idea>(`/api/workspaces/${workspaceId}/ideas`, input),
    getIdea: (ideaId: string) => request<Idea>(`/api/ideas/${ideaId}`),
    updateIdea: (
      ideaId: string,
      input: {
        title?: string;
        summary?: string;
        status?: "open" | "converted" | "archived";
        scene?: Record<string, unknown>;
        project_id?: string;
      },
    ) => patch<Idea>(`/api/ideas/${ideaId}`, input),
    deleteIdea: (ideaId: string) =>
      request<void>(`/api/ideas/${ideaId}`, { method: "DELETE" }),
    convertIdea: (
      ideaId: string,
      input: {
        kind: "issue" | "project";
        title?: string;
        description?: string;
        key?: string;
        project_id?: string;
      },
    ) =>
      post<{
        issue?: { id: string; number: number };
        project?: { id: string; key: string; name: string };
      }>(`/api/ideas/${ideaId}/convert`, input),

    // Linked-repo file browsing (file mentions)
    repoFileTree: (projectId: string, repo: string) =>
      request<{
        entries: { path: string; dir: boolean }[];
        truncated: boolean;
        repo: string;
        branch: string;
      }>(`/api/projects/${projectId}/github/files?repo=${encodeURIComponent(repo)}`),
    repoFileRead: (projectId: string, repo: string, path: string) =>
      request<{ path: string; content: string; size: number; repo: string }>(
        `/api/projects/${projectId}/github/files/read?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(path)}`,
      ),

    // Web push
    pushVapid: () =>
      request<{ enabled: boolean; public_key?: string; ephemeral?: boolean }>(
        `/api/push/vapid`,
      ),
    pushSubscribe: (endpoint: string, keys: { p256dh: string; auth: string }) =>
      put<{ subscribed: boolean }>(`/api/push/subscriptions`, {
        endpoint,
        keys,
      }),
    pushUnsubscribe: (endpoint: string) =>
      request<{ subscribed: boolean }>(`/api/push/subscriptions`, {
        method: "DELETE",
        body: JSON.stringify({ endpoint }),
        headers: { "Content-Type": "application/json" },
      }),

    // Attachments
    uploadAttachment: (projectId: string, file: File) => {
      const form = new FormData();
      form.set("file", file);
      // No Content-Type header: fetch sets the multipart boundary itself.
      return request<Attachment>(`/api/projects/${projectId}/attachments`, {
        method: "POST",
        body: form,
      });
    },
    // Redirect endpoint; use the returned path directly as img src / link
    // href — the session cookie rides along on the 302.
    attachmentURL: (projectId: string, attachmentId: string) =>
      `${baseUrl}/api/projects/${projectId}/attachments/${attachmentId}/download`,
  };
}

export type ApiClient = ReturnType<typeof createClient>;
