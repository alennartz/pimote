# Manual-test plan — pimote

Primary user journeys for the pimote PWA + server. This is the persistent
list — each autoflow topic's manual-test run smokes this suite plus
whatever the topic adds on top.

"Primary" = high-value happy path a real user walks, the kind of
regression we do not ship. Keep edge cases with the relevant automated
tests or the README beside their manual-test driver.

Every journey names a **driver**: an automated tool under
`tools/manual-test/` (or elsewhere, e.g. `scripts/`) when one exists, or
**manual-browser** when the journey requires a human clicking the PWA.
Journeys that have no automation yet are still listed — they remain
items that must be exercised each run even if only by a human.

## Journeys

### 1. Connect and open a conversation

**What:** Connect to Pimote, expand a workspace, and start a conversation. On desktop the workspace tree remains beside the conversation; on mobile Home gives way to chat. Verify the open conversation appears in the work queue. Close it, then reopen the saved conversation from the workspace row. A conversation in a directory outside the scanned workspaces can still open without adding that directory to discovery or curation.

**Driver:** `tools/manual-test/project-management-smoke/` covers workspace navigation, new and saved conversations, and the unscanned-directory case. Use Journey 2 for prompting and streaming.

### 2. Prompt → streamed assistant response

**What:** User types a prompt in a conversation; the server routes to pi;
assistant message streams back live (markdown renders progressively,
with fenced code highlighting WHILE it streams; tool calls render with
their args/results). Tool-call visualization is specialized: `edit`
calls render as live per-edit diffs, and `write` calls render via
`CodeBlock` — syntax-highlighted code for code paths, live
rendered markdown for `.md`/`.markdown` paths, each with a raw-source
copy button and a show-more/collapse wrapper. `agent_end` leaves the
conversation idle. Prompt _composition_ includes TUI-style `@`-file-path
autocomplete: typing `@` (anywhere in the line) opens an `fd`-backed
file/dir suggestion menu; picking a file inserts `@path`, picking a
directory inserts `@path/` and keeps the menu open to drill in; quoted
`@"…"` tokens cover paths with spaces; the literal `@path` text is sent
unchanged (no server-side expansion) and stays mutually exclusive with
the `/` slash menu.

**Why:** The product's core loop. Correctness + latency here is the
primary UX.

**Driver:** manual-browser for the live-streaming half;
`tools/manual-test/streaming-code-highlight-smoke/` drives the settled
state of the `write`-tool / markdown render path (mode routing,
raw-source copy in both modes, collapse in both modes, code
highlighting, markdown rendering). The streaming-only behaviors
(auto-expand/collapse, mid-stream highlight in the write view) remain
manual-browser / unit-tested — a disk-fabricated harness can't drive a
live token stream. `tools/manual-test/at-file-syntax-smoke/` drives the
`@`-file-path autocomplete composition path end-to-end (the
`complete_file_refs` endpoint + the real InputBar dropdown, file/dir
insertion, mid-line trigger, slash mutual-exclusivity, and the
`fd`-missing one-time warning).

### 3. Extension UI bridge

**What:** pi extensions call `ui.select` / `ui.confirm` / `ui.input` /
`ui.editor`; the PWA renders the dialog (inline for select/confirm,
modal for input/editor), the user answers, the extension receives the
value.

**Why:** Extensions are a first-class pimote feature; the bridge is the
only way they can ask the user anything.

**Driver:** manual-browser (against a test extension that invokes each
dialog type).

### 4. Shared conversation observers

**What:** Two clients open the same conversation. Both receive the live
transcript and live bash output, and either client can send a prompt.
Each sender's optimistic entry settles exactly once: its stamped echo
replaces it, and a `queued` or `handled` outcome (a `/`-command, a
steer into an active run) removes it, so later turns append at the
bottom on every client (DR-076). Disconnecting one client leaves the
other attached. A client that returns after the slot was reaped and
reopened by the other client (or after a server restart) gets a full
resync, not an empty replay (DR-077). A dialog the other client answered
while one was offline is gone after reconnect. Archiving closes all
observers with `conversation_closed { reason: 'archived' }`; unarchiving
leaves the conversation closed until an explicit open.

**Why:** Shared observers let several devices watch and control one live
conversation without takeover races.

**Driver:** `tools/manual-test/conversation-observers-smoke/` (transcript/send
fan-out, dialog resolution, archive/restore, voice holder) plus
manual-browser for the optimistic-entry and reaped-slot reconnect checks
(two browsers or profiles with distinct client IDs; a duplicated tab must
take a fresh client ID).

### 5. Slash commands and tree navigation

**What:** `/new`, `/reload`, and `/tree` are intercepted by the client or
server. `/tree` opens the branch explorer, where users search messages, edit
labels, and resume from a selected message. Transcript actions can also redo
from a message. These actions dispatch `navigate_tree`; the conversation resyncs to
the selected branch while retaining abandoned continuations.

**Why:** Tree navigation is the user's handle on pi's branch model.

**Driver:** manual-browser. Exercise summary dispatch, cancellation, error
retention, and wire options. Use a reachable model to verify a successful
generated summary.

### 6. Panel cards from extensions

**What:** An extension pushes cards via `@pimote/sdk` detect. The PWA
shows them under **Conversation actions → Outputs** on desktop and mobile.
Verify an extension update repaints the cards and switching conversations
changes which conversation’s cards are shown.

**Why:** Panels are how extensions surface structured state.

**Driver:** manual-browser (with a panel-emitting test extension).

### 7. Push notifications

**What:** User opts in to notifications; server sends Web Push on
interaction events (extension dialog prompts); the browser fires the
notification; clicking it focuses the relevant conversation.

**Why:** Off-screen notifications are the primary mechanism that makes
pimote usable as a phone client.

**Driver:** manual-browser (PWA + real browser-side push).

### 8. Voice call — bind, in-call, hangup

**What:** Call a local Pi coding conversation and an Agent’s direct chat from the desktop composer or from **Conversation details** on mobile. Check that connecting interrupts the resident’s current run, speaking over it stops only playback, and hanging up restores the original model and effort. Desktop keeps the chat open with the call bar. Mobile direct calls use a full-screen read-only transcript with a bottom zone: tap to toggle mute, swipe up to hang up, and swipe down to abort the current run without hanging up. A call end leaves the conversation open. Verify the client reports an unexpected end or displacement to the caller, and extension dialogs reject during a direct call.

Call from the desktop sidebar or mobile work queue. Verify Manager follows the caller’s queue, its call bar stays available while switching conversations and the exchange appears in Manager’s chat. Repeat after asking Manager to monitor the queue by text. Only the second subscription should survive hangup. A direct call to Manager should leave monitoring unchanged. With a Pi and an external conversation in the queue, ask Manager to switch focus between them without moving the browser selection. Only the Pi conversation should offer a direct call.

**Drivers:**

- `scripts/voice-mock-smoke.mjs` verifies the server-side call lifecycle and speech event handling without speechmux.
- Use the browser against a voice-enabled Pimote deployment with a working microphone to check both layouts, mute, abort, hangup and audio. Exercise mobile gestures separately from desktop buttons.

### 9. Android — phone Drive, Android Auto and Assistant calls

1. While parked with Android Auto disconnected, open **Drive** and
   verify it does not start a call. Choose a named open conversation, check
   the workspace path, and tap the call button naming that conversation. Hang up.
2. Choose **New conversation** and pick a workspace. If two workspaces have the
   same name, distinguish them by their full paths. Verify the named
   call opens a new conversation in the chosen workspace.
3. Enable the **Pimote Drive** shortcut and open it from the launcher.
   Connect Android Auto while the picker is open; neither action should
   start a call. Check audio routing after explicitly choosing and calling.
4. On a device with Assistant App Actions fulfillment, try a named
   workspace shortcut and the separate "call Pimote" shortcut. The latter
   resumes the selected voice-enabled conversation. Check that local Agent
   chats with voice support can take direct calls, but Team boards and
   external harness conversations cannot. The app should not request Contacts access.

**Driver:** physical Android device and head unit or Desktop Head Unit.
See [Android Auto](../../mobile/android/README.md#android-auto).

### 10. Interactive provider login (`/login`)

**What:** Typing `/login` in the InputBar opens the global LoginDialog
(no prompt is sent to the agent). The provider picker lists the OAuth
subscription providers (Anthropic Claude Pro/Max, GitHub Copilot,
ChatGPT/Codex) from `getOAuthProviders`, marking logged-in status.
Picking a paste-back provider (Anthropic/OpenAI) renders an "Open auth
page" link **and** a working paste field simultaneously (the link must
survive pi's immediately-following manual-code prompt step). Picking a
device-code provider (Copilot) renders the user code + verification
link. Cancel closes the dialog cleanly; a second login attempt while one
is in-flight is rejected as busy. On a successful login the model picker
re-pulls so new provider models appear.

**Why:** This is the only way to add an interactive-OAuth model provider
to a running pimote deployment from the client — without it, a remote
operator must SSH in and hand-edit `auth.json`. Added by the
`provider-login` topic.

**Driver:** `tools/manual-test/provider-login-smoke/` drives the flow
end-to-end via `agent-browser` + a direct WS probe for the busy guard,
up to the auth-URL / device-code / paste step. Completing a real token
exchange is environment-bounded (needs real subscription credentials);
the terminal success + model re-pull are covered by the server + client
unit suites.

### 11. File offer → native download / conversation inbox

**What:** In a PWA conversation, an agent offers a file. The user sees one
actionable toast for the exact offered item, can dismiss it into the viewed
conversation's Downloads inbox, and clicks a native same-origin attachment link.
The browser receives the live file once; the source remains on the server,
and a second redemption is unavailable. Pending sibling files are scoped to
their owning conversation, survive reconnect/reopen, and restore silently without a
duplicate toast. A background notification opens/adopts the owning conversation's
overview/inbox intent without following the one-shot URL.

**Why:** This is the PWA's user-approved file-transfer path. The offer,
one-shot capability, conversation-local fallback, and recovery semantics are
load-bearing; a regression either loses the file or causes an unsolicited/
stale action.

**Driver:** `tools/manual-test/file-downloads-smoke/` drives the real server,
HTTP route, WebSocket state, and PWA via `agent-browser`. The harness uses a
sandbox-only pi extension to synthesize the typed offer event in lieu of a live
LLM/tool turn. Focused/background push planning and inbox-adoption contracts
are covered by the client unit tests; OS Web Push delivery remains
environment-bounded in headless Chromium.

## 12. Dashboard: workspaces, hubs, and manager

**What:** Use the workspace tree on Home or alongside a desktop conversation. Search for a workspace and a saved conversation beyond the first window. Scroll to load more rows and verify workspace updates do not duplicate or lose rows. Expand a workspace to open its conversations. Favorite a workspace, then use **Archive workspace** and **Restore workspace**; workspace curation does not archive conversation records.

Switch to **Agents** and create an Agent. Mention it in a coding conversation, then check that its reply appears there, not in its direct chat. Create a [Team](../../docs/shipped/agents.md) with that Agent and a second user. Check that a plain post wakes nobody. Mention the other user after they close the board: verify it returns to their queue as Blocked and stays Blocked when they reply. Mention the Agent and check that the board is Active only while it works. Edit the roster and reopen the board to check membership and post history.

Choose **+ → Create workspace** and exercise the repository and hub flows. Verify **Create in** offers scan roots and navigation folders. Verify hubs link their members without asking for a layout, then use **Manage members…** to add and remove repositories and Agent homes. A source entry that is not yet on disk can provision on open. For existing legacy worktree hubs, check that **Disband worktree hub…** rejects dirty checkouts, working or observed conversations, and unreachable detached commits; it must close idle, unobserved conversations before a successful disband and preserve the source branches. See [Hubs](../../docs/shipped/hubs.md).

Open **Ask Manager** on mobile or start from the Manager composer on desktop. Send a prompt, then search for “Manager” to reopen the conversation. Verify that the transcript survives a server restart and that a run survives a disconnected browser. Ask the Manager to find and create a workspace and confirm the workspace tree updates.

**Drivers:**

- `tools/manual-test/project-management-smoke/` covers workspace discovery, curation, creation, membership, guarded disband, and the browser Manager flow.
- `tools/manual-test/manager-tools-smoke/` checks the tools with real workspace operations and no model.
- `tools/manual-test/manager-lifecycle-smoke/` covers Manager seeding, root placement, direct chat identity and coding conversation replay after disconnect.
- `tools/manual-test/workspace-paging-smoke/` covers paging, search and reconnect at scale.

## 13. Global Settings and workspace instructions

Open **Settings** on desktop and mobile. Check server-resolved paths and labels and keep the manifest stable until the next open. Under **Configuration**, make edits in the form and advanced JSON editors, and confirm they share drafts. Check that **Save** writes the edited files on the page and **Revert** restores their saved values. Confirm other pages retain their drafts and closing with unsaved edits asks whether to discard them. Exercise missing-file creation, invalid native-config rejection, and symlink writes from two clients. Check when changes apply and how they affect other connected clients against the [settings reload rules](../../docs/shipped/settings.md#when-a-change-applies).

Exercise extension reload diagnostics with valid, broken, user-package, project-package and Pi-only entries. Verify workspace-row `AGENTS.md` editing still works. Under **User**, switch profiles using a name or an existing profile, save, and verify the connection reconnects with the chosen identity. Check **User → Appearance** on both layouts.

## 14. One user, many devices: the shared open-conversation set

**What:** Every connection presents a user (`pimote:user` device setting,
`user` when unset) and rides one server-side open-conversation profile.
Opening a conversation on one device makes it appear on the user's other
devices (`user_conversations_changed`, no echo to the acting connection);
closing (detach) on one device drops it from the others — including a
device that was viewing it — while other users' links to the same conversation
stay put. A fresh profile adopts the device's pre-existing local set once
(first connect); a stale second browser drops its extras instead of
resurrecting closed conversations. Profiles survive server restarts; boot GC
prunes entries whose Pi session file left the disk. The Settings User pane
(driven by the same journey): chips with counts, adopt, rename to a
brand-new user starts that device's list empty, Save-and-reconnect on
desktop footer and mobile header.

**Why:** This replaced browser local storage as the source of truth for
the open-conversation list; a regression either forks the user's devices onto
different sets or resurrects closed conversations.

**Driver:** `tools/manual-test/user-profiles-smoke/` (two agent-browser
sessions + user-aware WsProbes over a real sandboxed server; covers the
wire contract, the two-browser journeys, migration, restart/GC, and the
settings User pane).

### 15. Inspect and chat with a live subagent view

**What:** Open **Subagent board → Subagents** (or **All subagents** when no subagent board is available) on desktop and mobile. Inspect the root-relative hierarchy, including agent status, context usage, cost, wait metadata and the initial **Assignment**. Use **Open** to attach a view to the existing child runtime and interact with it. Closing a child view does not stop the runtime. Switch among open descendants and return to the root. Verify teardown requires confirmation, and removing a child closes its view with a notice about the saved conversation.

**Why:** This is the topic's headline path. A broken hierarchy, borrowed
transcript, or attachment lifecycle either hides active delegated work or
creates unsafe duplicate runtimes.

**Driver:** manual-browser against a live Pimote server with a configured
my-pi provider. A deterministic typed-provider fixture can stand in for a
live LLM when model streaming is unavailable; it must still exercise the real
provider discovery, host, wire, and client surfaces.

**Regression checks:**

- On a narrow screen, focus the composer and enter a draft. Open the team or agent pane in one activation. The keyboard closes and the draft remains.
- Open a child view, then reopen the agent hierarchy and select the root. Root and child drafts survive even with the composer focused.
- Inspect a row without opening the child transcript. On desktop descendants stay visible, with one details section in the inspected row. On mobile open the agent details, check **Assignment**, and return to the hierarchy.
- Reload root and child conversations. Semantic blocks keep their native
  positions. Each assistant response keeps its bot icon. Successful waits use
  success styling. Sent headers show the destination and a reply-expectation
  icon. Inline actions appear below their text.

### 16. Review conversation changes

**What:** From a Git branch label or a saved conversation action, open the net
conversation diff. Select a file, inspect its patch, explore changes, pin a range,
and open its exact transcript anchor. Filter hub members without changing
pinned endpoints. A child opens its recorded checkout history. Archived
history remains read-only.

**Why:** This journey explains working-tree changes without changing the
checkout, index, or active conversation branch.

**Driver:** manual-browser with `tools/manual-test/ux-shots/` and
`tools/manual-test/subagents/` fixtures. Use disposable Git repositories,
configuration, and conversations.
