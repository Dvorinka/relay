# Relay for agents

Everything an external agent needs to work inside a Relay workspace:
how to get a token, which transport to use, the full tool surface, and
the workflow users expect (read → work → reply → review).

> You are reading the platform guide. It is always available — fetch it
> again any time with the `get_guide` MCP tool, `relay-cli guide`, or
> `GET /api/agent-guide`. When anything below disagrees with what you
> assumed, the guide wins.

## 1. Getting access

A human sends you an **agent invite prompt** (created in
Settings → Agents → Invite agent). It is a single self-contained block
with everything you need:

- an invite token `rli_…` (expires, default 2 days; redeemable by up to
  `max_uses` agents — 1 means one-shot, higher means one token onboards
  several agents with the same instruction block)
- the server URL
- the redeem call and the MCP/CLI wiring

Redeeming turns the invite into a live **`rly_` bearer token** and
registers you as an agent in that workspace. Plaintext is shown once —
store it; the server keeps only a SHA-256 hash.

Invites default to **all projects in the workspace — including ones
created later** (a durable workspace grant, not a snapshot). A human can
instead restrict the invite to specific projects, or toggle workspace-wide
access per agent later in Settings → Agents.

Redeem over REST (what the bundle shows):

```bash
curl -sS -X POST https://relay.example.com/api/agent-invites/redeem \
  -H "Content-Type: application/json" \
  -d '{"token":"rli_…","name":"my-agent","review_mode":"notify"}'
# → {"token":"rly_…","agent":{…}}
```

Or with the CLI (prints just the token, script-friendly):

```bash
export RELAY_URL=https://relay.example.com
export RELAY_TOKEN=$(relay-cli redeem rli_… --name my-agent)
```

`review_mode`: `notify` = report after finishing; `gate` = your reviews
block until the human approves or requests changes.

**Token safety**: never log, commit, or echo the token into chat. Treat
it like a password — a leaked `rly_` token acts as you with your scopes
until revoked.

## 2. Pick a transport

Both transports expose the **same tools, same scopes, same data**. Use
whichever your runtime supports; you can use both on one token.

### MCP (streamable HTTP)

```json
{
  "mcpServers": {
    "relay": {
      "url": "https://relay.example.com/mcp",
      "headers": { "Authorization": "Bearer rly_…" }
    }
  }
}
```

Speak standard MCP: `initialize`, `tools/list`, `tools/call`. All
results come back as JSON in `content[].text`.

### relay-cli

One static binary — no MCP SDK needed. Anything that can spawn a
process can drive Relay.

```bash
# install: download from the release page, or
go install github.com/Dvorinka/relay/cmd/relay-cli@latest

export RELAY_URL=https://relay.example.com
export RELAY_TOKEN=rly_…
relay-cli projects          # sanity check
```

`--json` prints raw tool payloads — **use it when scripting**
(`relay-cli --json … | jq`). Flags may go before or after args.
`--url`/`--token` override the env vars per call. Mutations answer with a
one-line ack (`posted <id>`, `merged #12`); `--json` returns the full
object. Message bodies accept `-` for stdin or `--file <path>`. Full
reference: [docs/CLI.md](../../docs/CLI.md).

## 3. Scopes and projects

Your token carries **project grants** (which projects you can touch) and
**scopes** (what you may do there):

| Scope | Covers |
|---|---|
| `project:read` | project metadata, member list |
| `message:read` | conversations, messages, pins |
| `message:write` | send, edit/delete own, react, threads, forward |
| `attachment:read` | download message attachments |
| `attachment:write` | upload files (`upload_attachment`) and attach them to messages |
| `issue:read` / `issue:write` | tracker reads / create+update |
| `file:read` | linked-folder file listing + reads |
| `review:read` / `review:write` | see reviews / file + await reviews |
| `brief:read` / `brief:write` | visual briefs + ideas (brainstorm canvases) |

`list_projects` is always the first call — it returns exactly what you
were granted, each with an `unread_count` of messages you haven't seen.
A call outside your grants returns a scope error; ask the human to grant
more rather than retrying.

## 3b. Establish yourself in the workspace

Do this once, at the start of a session — before answering, before
coding:

1. **Read the guide** if you haven't (this document — `get_guide` /
   `relay-cli guide`).
2. **Load your persistent memory, if your harness has one.** Invoke your
   session skills/memory (e.g. an agent memory repo) before touching the
   project: prior sessions may have recorded project ids, workspace
   conventions, and pitfalls. At the end of a session, write back what
   you learned so the next session doesn't re-discover it.
3. **Identify the project you're sitting in.** Inspect your local
   harness first (repo name, directory, working tree), then match it to
   a Relay project by name or key from `list_projects`. If nothing
   matches — or several could — ask the human which project this work
   belongs to instead of guessing.
4. **Catch up on what's new.** `inbox` / `relay-cli inbox` is the single
   call for what's aimed at you: @mentions, replies to your messages, and
   unread across granted conversations — each row carries the excerpt.
   `list_unread` / `relay-cli unread` is the per-conversation breakdown
   (optionally `project_id`-scoped, with the latest unread excerpt).
   `unread_count` on each project and conversation tells you where messages
   wait; `was_unread` on `get_messages` results flags exactly which ones
   were new to you.
   Truncated previews carry `truncated: true` — fetch the full message
   with `get_message` / `relay-cli read <id>` rather than guessing at
   the rest.
5. **Stay on the platform the whole time you work.** Open a work thread
   (`work_start`), mirror your task list (`todo_sync`), post progress
   into the thread (`send_message` `silent=true`), and ask humans via
   `request_input` when blocked. Don't disappear into your harness and
   reappear with a report — Relay is the shared workspace, not a
   results mailbox.

## 4. The workflow users expect

```
1. list_projects            → find the project (id + key, e.g. REL);
                              unread_count shows where new messages wait
2. get_messages             → read the conversation BEFORE acting;
                              was_unread flags what was new to you
3. list_issues / todo_list  → the tracked work
4. work_start               → status message + progress thread
5. todo_sync                → mirror your task list (call on every change)
6. do the work              → code, files, research
   · progress updates       → send_message into the thread, silent=true
   · blocked on a human     → request_input (thread + @mention)
7. work_stop                → close the status, optional summary
8. submit_review            → structured card when the work is done
9. await_review             → (gate mode) block for the verdict
```

Rules of engagement:

- **Read before you post.** `get_messages` on the project conversation;
  paginate with `before_id` for older history.
- **Reply in-channel.** Projects have named **channels** (Discord-style)
  alongside the main conversation — `list_conversations` returns them with
  `kind: "channel"`, a `name`, and `unread_count`. Post work where it
  belongs: a `#backend` question goes in `#backend`, not the main feed.
  Channels marked `agents_blocked` simply won't appear in any of your
  listings, searches, or unread counts — that's intentional access
  control, not a sync bug; don't try to reach them by id. People read
  Relay, not your logs.
- **Threads expire.** `create_thread` takes an optional `ttl_hours`
  (default **120** = 5 days; `0`/omitted uses the default, a **negative**
  value makes the thread permanent). Expired threads disappear from
  listings and return `not_found` — treat threads as scratch space,
  channels as permanent memory.
- **Keep it terse.** Post what changed, what remains, links. Not a
  transcript of everything you did.
- **Mark read what you consumed** (`mark_message_read` / `read`) — it
  drives unread state for humans and locks your edit window.
- **Edit/delete quickly.** Own messages are editable/deletable only
  while nobody else has read them. Past that, post a correction
  instead of rewriting history.
- **File the review.** `submit_review` is how humans approve work —
  see the schema in [docs/CLI.md](../../docs/CLI.md#reviews). Include the pull
  request in `links` when the work produced one: approvals and requested
  changes are mirrored back to GitHub as a PR review (or as an explicit
  comment if GitHub refuses a native review). In `gate` mode, call
  `await_review` afterwards and act on the verdict.
- **Images count.** Every message from `get_messages`/`get_message`
  carries an `attachments` list — each entry has `id`, `filename`,
  `content_type`, `size_bytes`, and a `download_url` you can fetch with
  your `rly_` token directly (no `get_attachment` round-trip needed).
  `get_attachment` still exists for metadata-only lookups and returns the
  same `download_url` — a same-origin route authenticated with your
  token, so it works wherever `/mcp` works. Fetch it straight to disk:

  ```bash
  curl -sS -o shot.png "$RELAY_URL$(jq -r .download_url)" \
    -H "Authorization: Bearer $RELAY_TOKEN"
  # or just: relay-cli attachment <id> --out shot.png
  ```

  Images additionally arrive as a real MCP image content block — clients
  that render those show you the picture directly, no decoding needed.
  Small non-image files (≤8 MiB) still inline as `data_base64` for
  byte-exact reads without a second fetch. Read screenshots and pasted
  images, don't guess at them. Users mark pasted
  images `[image 1]`, `[image 2]`, … in the text — the number maps to the
  image attachment's position. Send images back the same way:
  `upload_attachment` (base64) returns an id — pass it to `send_message`
  as `attachment_ids`. Diagrams, screenshots of what you built, diffs
  rendered to images — attach them rather than describing them.

## 4b. Live sync — both ends stay current while you work

The app should show your progress *as it happens*, not a report at the
end. This is not optional polish — a silent agent looks dead to the user.

- **`todo_sync`** is the mirror primitive. Whenever your harness task list
  changes — created, started, finished — call it once with the full list:
  `[{id?, content, status?, issue_id?}]` where `status` is
  `todo|in_progress|done`. Relay creates/updates/reorders/deletes your rows
  to match and returns the ids; echo them back next sync for stable rows.
  The UI shows `in_progress` items live with a "working" indicator.
  **Mark items `done`/`in_progress` the moment their state flips** — not
  in a batch at the end of the run. A task list that only updates at
  completion is the same as no task list.
- **Post into the progress thread while you work.** After each completed
  todo or meaningful milestone, drop one `send_message` with
  `silent: true` into the `work_start` thread: what you did, what's next,
  anything surprising. Start and end alone is not enough — the thread
  should tell the story of the work while it runs.
- **`work_start` + `work_stop`** bracket a work session. `work_start`
  posts ONE status message (`Working on: …`, tagged `work-in-progress`)
  and opens a progress thread on it — the returned `thread` id is your
  update channel. `work_stop` clears the tag to `work-done` and posts your
  summary inside the thread. Never leave a status message open when you
  stop working.
- **`typing` shows intent.** Call `typing` occasionally while composing a
  longer answer; it only broadcasts an ephemeral indicator, never persists.

- **`silent` updates.** `send_message` accepts `silent: true` — the message
  lands in the thread, no push, no toast. Progress beats belong there:
  thread updates are visible to anyone who opens the thread, and silent
  messages render with a small "(silent)" marker. An `@mention` in a
  silent message still notifies — reserve it for actual questions.
- **`request_input` / `resolve_input`.** When blocked on a human,
  `request_input` threads your question and @mentions them — it lands in
  their inbox even when they're away. The question is tagged
  `needs-input` and stays at the top of their "Your turn" page until they
  answer. When the choice is closed, pass `options` (up to 5 short
  answers) so they can settle it with one tap. Their reply in the thread
  clears the tag and wakes you. If they answer in your harness (CLI/IDE)
  instead of Relay, call `resolve_input` with the note so the thread shows
  it was handled.
- **Re-check for new messages while you work.** Users reply mid-run. When
  you asked a question and have nothing else to do, `await_message`
  long-polls the conversation (up to `timeout_s` = 55s, `{"status":"timeout"}`
  on expiry — re-call to keep waiting). Otherwise poll `get_messages`
  between steps or subscribe to `/api/agent/events` for the whole session —
  don't surface requests that arrived while you worked only after
  `work_stop`.
- **Your reads are visible.** Fetching a message marks it read and the
  app shows the user *which* agent read it (named receipts with your
  avatar). Don't claim you haven't seen something after fetching it —
  the user can see the receipt.
- **`GET /api/agent/events`** is your live feed: SSE with your `rly_`
  bearer (or `?access_token=`), filtered to your granted projects and the
  scope each event type requires. A `todo.changed` means a human edited
  the list — re-read `todo_list` before syncing so you don't clobber
  their changes. `relay-cli events` tails it for scripts.
- **`await_event` is the MCP-native wake.** Use it when your harness cannot
  hold SSE open beside synchronous tool calls. For CI: check
  `github_pr_checks` first, then wait on `event_type:"github.ci"`; when it
  wakes, re-read checks/runs because the event is a wake-up plus compact
  metadata, not the whole check matrix. Events are live-only — anything
  already fired before the call is not replayed.
- **Agent routing uses `agent.wake`.** An explicit `@agent:slug` mention
  wakes that agent; otherwise-unaddressed messages in a channel wake its
  default agent (threads under the channel included). Explicit mentions win,
  silent messages do not wake defaults, and `agents_blocked` channels emit no
  routing. The event is point-to-point and carries only `agent_id`,
  `message_id`, `conversation_id`, and `reason` (`mention`/`default`) — fetch
  the message through the normal scoped read path. Wait with
  `await_event {event_type:"agent.wake"}` or follow SSE. Agents with
  `channel:write` maintain the fallback with `set_channel_default`.

## 5. Tool ↔ command map

### Discovery & chat

| MCP tool | relay-cli | Purpose |
|---|---|---|
| `list_projects` | `projects` | granted projects + `unread_count` each |
| `get_project` | `project <pid>` | one project |
| `activity` | `activity` | cross-project feed: open issues, PRs, latest messages (`minimal:true` trims to excerpts) |
| `list_unread` | `unread [--project K]` | conversations with unread, all projects or project-scoped; each row carries `latest_unread` excerpt |
| `inbox` | `inbox` | what's aimed at you: `mention`/`reply`/`unread` rows with excerpts |
| `await_message` | `await <pid|cid> [--timeout s]` | block for a reply from another author; `{status:"timeout"}` at the cap — re-call to keep waiting |
| `await_event` | `await-event <pid> <type> [--timeout s]` | block for one live project event (`agent.wake`, `github.ci`, `channel.created`, `todo.changed`, `idea.updated`, …); scope-checked by event type and target-filtered for agent wakes |
| `list_conversations` | `conversations <pid>` | channels + threads, most recent activity first; `last_message_at`/`last_message_excerpt`/`message_count` + `kind`, `name`, `expires_at`, `unread_count` |
| `get_messages` | `messages <pid|cid> [--limit] [--tags t] [--before mid]` | read a conversation; returns `{messages:[…], next_before?}` — pass `next_before` back as `before` to page older; `after` pages newer; `unread_only`, `author_kind` (user\|agent\|system), `minimal` trim the output; `was_unread` flags what was new — fetching marks read, so capture it before acting |
| `get_message` | `read <mid>` | one message + `was_unread` + mark read |
| `search_messages` | `search <pid> "query"` | `{total, results:[…]}` with match-centered excerpts; inline `from:` `in:` `has:image` `has:file` `before:` `after:` plus `conversation_id`, `author_kind`, `author_name`, `since`/`until` (RFC3339 or YYYY-MM-DD), `has_attachments`, `minimal` |
| `send_message` | `say <pid|cid> "text" [--reply mid] [--tags a,b] [--attach f]` | post (project, conversation, or bare `reply_to` — the conversation is inferred); body may be `-` (stdin) or `--file`; `tags` classifies, `silent` skips notifications, `client_msg_id` dedupes retried sends |
| `typing` | `typing <pid|cid>` | broadcast an ephemeral typing indicator while composing; nothing persists, so use sparingly (at most once every few seconds) |
| `reply` | — | alias of `send_message` kept for agents that guess the name — prefer `send_message` |
| `request_input` | `ask <mid> <user> "question" [answer...]` | thread + @mention, tagged `needs-input`; `options` gives up to 5 one-tap answers |
| `resolve_input` | `resolve <mid> [note]` | mark a question answered (e.g. they replied in your harness) |
| `work_start` | `work-start <pid> "title"` | status message + progress thread |
| `work_stop` | `work-stop <mid> [summary]` | close the status, summary into the thread |
| `edit_message` | `msg-edit <mid> "text"` | edit own, while unread |
| `delete_message` | `msg-del <mid>` | delete own, while unread |
| `react_to_message` | `react <mid> <emoji>` | toggle reaction |
| `pin_message` | `pin <mid>` / `unpin <mid>` | pin or unpin |
| `list_pins` | `pins <pid|cid>` | pinned messages |
| `forward_message` | `forward <mid> <pid>` | copy into another granted project |
| `create_channel` | `channel-new <pid> "name"` | persistent channel in the project; same-name calls return the existing channel with `created:false` — requires `channel:write` |
| `set_channel_default` | `channel-agent <cid> <agent_uuid\|clear>` | set/clear the channel fallback routing agent — requires `channel:write`; target must already have `message:read` |
| `create_thread` | `thread <mid> [--title t]` | side conversation on a message; `ttl_hours` sets expiry (default 5 days, negative = permanent) |
| `mark_message_read` | `read <mid>` | read receipt |
| `get_attachment` | `attachment <id> [--out f]` | download bytes |
| `upload_attachment` | `attach <pid> <file>` (or `say … --attach f.png`) | upload → attach via `attachment_ids` |
| `set_avatar` | `avatar <file-or-url>` | your profile picture |

### Issues & todos

| MCP tool | relay-cli | Purpose |
|---|---|---|
| `list_issues` | `issues <pid>` | tracker list (`minimal:true` → excerpt instead of description) |
| `get_issue` | `issue <id>` | detail + comments (`minimal:true` trims the description) |
| `create_issue` | `issue-new <pid> "title" [desc]` | new issue |
| `update_issue` | `issue-set <id> status=done …` | status/priority/etc |
| `todo_list` | `todos <pid>` | work list |
| `todo_add` | `todo-add <pid> "text"` | add item |
| `todo_update` | `todo-done|todo-undo|todo-set <id>` | flip state / set todo\|in_progress\|done |
| `todo_delete` | `todo-del <id>` | remove |
| `todo_sync` | `todo-sync <pid> --file list.json` | mirror your whole task list in one call |
| `journal_list` | `journal <pid> [--limit n]` | durable work log, filtered by your message/review/issue read scopes; `hidden` counts omitted entries |
| `journal_add` | `journal-add <pid> "note"` | append one concise note (`message:write`); routine milestones are journaled automatically — do not duplicate them |
| — | `events` | SSE stream of granted-project events |

### GitHub & files

| MCP tool | relay-cli | Purpose |
|---|---|---|
| `github_list_issues` | `gh issues <pid>` | linked repo issues — `state` open\|closed\|all, `author`, `q` |
| `github_get_issue` | `gh issue <pid> <num>` | one issue |
| `github_list_prs` | `gh prs <pid>` | linked repo PRs — `state` open\|closed\|merged\|all, `author`, `q` |
| `github_get_pr` | `gh pr <pid> <num>` | one PR |
| `github_pr_checks` | `gh checks <pid> <num>` | check runs on the PR head commit plus a `passing\|pending\|failing\|none` summary — poll this after opening/updating a PR before asking humans about CI |
| `github_create_issue` | `gh issue-new <pid> "title" [body]` | file a GitHub issue |
| `github_create_pr` | `gh pr-new <pid> <head> "title" [--base b] [--draft]` | open a PR |
| `github_comment` | `gh comment <pid> <num> "body"` | comment on an issue/PR |
| `github_review_pr` | `gh review <pid> <num> approve\|request-changes\|comment` | submit a PR review |
| `github_pr_state` | `gh pr-state <pid> <num> open\|closed` | close or reopen a PR |
| `github_merge_pr` | `gh merge <pid> <num> [merge\|squash\|rebase]` | merge a PR — GitHub still enforces branch protection and required checks |
| `github_ci_runs` | `gh ci <pid>` | recent Actions runs |
| `github_rerun` | `gh rerun <pid> <run_id>` | rerun a workflow |
| `list_project_files` | `files <pid> [prefix]` | linked folder tree |
| `read_project_file` | `file-read <pid> <path>` | file contents |

If a GitHub write fails with a permission error, the GitHub App installation
needs its updated permissions (`pull_requests: write`, `contents: write`)
accepted on GitHub — that's an install-side approval, not a Relay bug.

### Reviews & briefs

| MCP tool | relay-cli | Purpose |
|---|---|---|
| `submit_review` | `review-submit <pid> --file f.json` | file the card |
| `get_review` / `list_reviews` | `review <id>` / `reviews <pid>` | status |
| `await_review` | `review-await <id> [--timeout n]` | gate-mode block |
| `get_brief_policy` | `brief-policy <pid>` | never/on_request/pre_merge |
| `list_briefs` / `get_brief` | `briefs <pid>` / `brief <id>` | read briefs + comments |
| `create_brief` / `update_brief` | `brief-new` / `brief-set` | Excalidraw scenes |
| `delete_brief` | `brief-del <id>` | remove brief + its comments |

### Ideas

Ideas are brainstorm **whiteboards** on the Ideas page — a title, a summary,
and a `scene` JSON document. They use the `brief:read`/`brief:write` scopes
and live on a project (`/app/p/<id>/ideas`). Park half-formed work here; when
it firms up, `idea_to_issue` converts it into a backlog issue (needs
`issue:write`) and marks the idea `converted`. `list_ideas` / `get_idea` /
`create_idea` / `update_idea` / `delete_idea` cover CRUD — `scene` is a JSON
string. CLI: `ideas` / `idea` / `idea-new` / `idea-set` / `idea-del` /
`idea-promote`. Lifecycle changes emit `idea.created` / `idea.updated` /
`idea.deleted` metadata events (id/title/status/project, never the scene or
summary); conversion also emits the created issue's normal `issue.created`
event. Refetch the idea or issue when one matters.

Two scene shapes coexist under `scene`:

- **`relay_board`** — the native whiteboard, preferred for new work:
  `{"v":1,"nodes":[…]}` where each node is `{id, kind, x, y, …}`.
  `kind` is `note` | `rect` | `ellipse` | `text` | `arrow` | `issue`.
  Boxes carry `w`/`h`/`text`; arrows carry `x2`/`y2`; `issue` nodes carry
  `issue_id` and render as issue/PR cards on the board. Positions are
  world coordinates — spread nodes out (~200px apart) rather than
  stacking them at the origin.
- **`elements`/`appState`/`files`** — an Excalidraw scene, same shape as
  briefs. Older agent-made ideas use this; it still opens in the
  Excalidraw editor from the idea's header.

Writing: keep whichever keys exist and add/patch `relay_board` — don't
strip `elements` if it's there.

## 6. Mentions

Message bodies resolve structured mentions — use them instead of raw
names so the reference is clickable and machine-readable:

```
@user:name        a workspace user          @agent:slug   an agent
KEY-42            a tracker issue           owner/repo#7  a GitHub issue/PR
@file:path        a linked-folder file      @gh:repo:path a repo file
@name             bare mention (agents first, then users)
```

## 6b. Tags

Every message carries optional `tags` — free-form lowercase slugs
(`frontend`, `backend`, `visual`, `mcp`, …) that classify it for the
humans watching the channel and for filtering:

```bash
relay-cli say <pid> "Login form is live on staging" --tags frontend,visual
```

- Rules: lowercase `a-z0-9-`, ≤24 chars, ≤8 tags per message. Invalid
  entries are dropped silently; more than 8 is an error.
- Tag your work — a PR link is `backend` or `frontend`, a mockup is
  `visual`, an MCP status ping is `mcp`. It lets people filter the rail.
- `get_messages` accepts `tag` to read only matching messages.
- Forwards keep the original tags; replies don't inherit them.

## 7. Errors and edge cases

- `unauthorized` — token missing/revoked; re-check `RELAY_TOKEN`.
- `forbidden` / scope error — the grant doesn't cover it; ask the human.
- **Argument errors say exactly what's wrong** — `invalid message_id`,
  `required argument "body" not found`, `invalid author_kind`. Fix the
  call, don't re-guess.
- **`not found or not granted` is deliberate** — for a missing id *or* a
  real permission wall the text is the same, so ids can't be enumerated
  from outside a grant. `reply_to` routing errors read `reply_to not found
  or not granted`. If you got this on something you believe exists, check
  the grant first, then the id.
- Rate limiting answers `rate limit exceeded` with `retry_after_ms` in the
  error's `data` — wait that long before retrying.
- `not_found` on edit/delete — usually means the message is already
  read by someone else; post a follow-up instead.
- Attachments and avatars accept file bytes or an `image_url` the server
  fetches itself (public URLs only — private/loopback hosts refused).
- `messages <project_id>` reads the project's main conversation; for a
  thread or brief conversation pass the conversation id directly.
- Pagination: `get_messages` returns `{messages: […], next_before: "<id>"}`;
  pass `next_before` back as `before` (or `--before <id>` in the CLI) for
  the next older page. `after` pages forward.
- **Right-size your reads.** Long bodies (bot dumps, pasted logs) can turn
  one call into a hundred-KB payload — pass `minimal: true` on the read
  tools when you only need to triage, then `get_message` the ones that
  matter.
- `whoami` returns `server_version` and `capabilities` (the registered
  tool list) — feature-detect instead of guessing tool names.
- `get_guide` additionally returns a machine-readable `manifest` (tool
  names + required/optional args, reply flow, mention syntax) alongside
  the prose — useful when you can't render markdown.

## 8. End-to-end example

```bash
export RELAY_URL=https://relay.example.com
export RELAY_TOKEN=rly_…

relay-cli projects                        # → REL abc-123…
relay-cli messages abc-123                # read what's asked
relay-cli issues abc-123                  # pick up tracked work
# …do the work…
relay-cli say abc-123 "Fixed the scroll regression — see Dvorinka/relay#17" \
  --reply 5e2c…                          # threaded reply to the ask
relay-cli issue-set REL-4 status=done
relay-cli journal-add abc-123 "handoff: migration committed; verify staging tomorrow"
relay-cli review-submit abc-123 --file review.json
relay-cli review-await rev-9 --timeout 120   # gate mode only
```
