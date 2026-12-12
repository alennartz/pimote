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

### 1. Connect and open a session

**What:** PWA connects to the pimote server; the **dashboard** (the landing
surface since the `project-management` topic removed the sidebar) lists
discovered workspaces (`list_workspaces` windows over a connection-owned pinned
order, with code and persona rows over the sparse workspace model), the user starts a new session from a workspace row (or
creates/resumes one), session metadata appears in the active-session bar, and
closing the viewed session returns to the dashboard. Sessions may also open
and list in cwds outside the scanned workspaces: the server serves a synthetic
classified workspace row for them (the `classifyWorkspace` fallback) without
listing or curating the cwd.

**Why:** Entry point for every other journey. If this breaks, everything
breaks.

**Driver:** `tools/manual-test/project-management-smoke/` drives the dashboard
half end-to-end (render, new session, resume of a fabricated session, back
navigation, active-session dot); the prompt/streaming half remains
manual-browser plus journey 2's drivers.

### 2. Prompt → streamed assistant response

**What:** User types a prompt in a session; the server routes to pi;
assistant message streams back live (markdown renders progressively,
with fenced code highlighting WHILE it streams; tool calls render with
their args/results). Tool-call visualization is specialized: `edit`
calls render as live per-edit diffs, and `write` calls render via
`CodeBlock` — syntax-highlighted code for code paths, live
rendered markdown for `.md`/`.markdown` paths, each with a raw-source
copy button and a show-more/collapse wrapper. `agent_end` leaves the
session idle. Prompt _composition_ includes TUI-style `@`-file-path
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

### 4. Shared session observers

**What:** Two clients open the same session. Both receive the live
transcript and live bash output, and either client can send a prompt.
Each sender's optimistic entry settles exactly once: its stamped echo
replaces it, and a `queued` or `handled` outcome (a `/`-command, a
steer into an active run) removes it, so later turns append at the
bottom on every client (DR-076). Disconnecting one client leaves the
other attached. A client that returns after the slot was reaped and
reopened by the other client (or after a server restart) gets a full
resync, not an empty replay (DR-077). A dialog the other client answered
while one was offline is gone after reconnect. Archiving closes all
observers with `session_closed { reason: 'archived' }`; unarchiving
leaves the session closed until an explicit open.

**Why:** Shared observers let several devices watch and control one live
session without takeover races.

**Driver:** `tools/manual-test/session-observers-smoke/` (transcript/send
fan-out, dialog resolution, archive/restore, voice holder) plus
manual-browser for the optimistic-entry and reaped-slot reconnect checks
(two browsers or profiles with distinct client IDs; a duplicated tab must
take a fresh client ID).

### 5. Slash commands and tree navigation

**What:** `/new`, `/reload`, and `/tree` are intercepted by the client or
server. `/tree` opens the branch explorer, where users search messages, edit
labels, and resume from a selected message. Transcript actions can also redo
from a message. These actions dispatch `navigate_tree`; the session resyncs to
the selected branch while retaining abandoned continuations.

**Why:** Tree navigation is the user's handle on pi's branch model.

**Driver:** manual-browser. Exercise summary dispatch, cancellation, error
retention, and wire options. Use a reachable model to verify a successful
generated summary.

### 6. Panel cards from extensions

**What:** An extension pushes cards via `@pimote/sdk` detect. The PWA
renders them in the desktop side panel or the mobile Session pane's
**Files & panels** section. Extension updates re-render the cards, and
session switches swap the contents.

**Why:** Panels are how extensions surface structured state.

**Driver:** manual-browser (with a panel-emitting test extension).

### 7. Push notifications

**What:** User opts in to notifications; server sends Web Push on
interaction events (extension dialog prompts); the browser fires the
notification; clicking it focuses the relevant session.

**Why:** Off-screen notifications are the primary mechanism that makes
pimote usable as a phone client.

**Driver:** manual-browser (PWA + real browser-side push).

### 8. Voice call — bind, in-call, hangup

**What:** On a session, the user starts a call (mobile: via the
`Voice call` row in the session-details dialog; desktop: via the
inline `Start voice call` button in the status bar); `call_bind` round-
trips; a full-screen **calling-mode** surface replaces the chat with
three regions — header (project label + duration + mic state +
listening / thinking / speaking pulse), read-only transcript, and a
bottom gesture zone with three gestures: **swipe up = hang up**, **tap
= mute toggle (with audio cue)**, **swipe down = abort current run
(with audio cue, call stays connected)**. On call end (hangup,
server-side end, displacement, or network drop) calling mode auto-
returns to the normal chat surface for the same session. While a call
is active, extension UI bridge dialogs reject with
`ui_bridge_disabled_in_voice_mode`. Displacement of the voice call
holder surfaces `call_ended { reason: 'displaced' }` to the old client. There
is no `CallBanner` strip and no inline phone button in the mobile
header — calling mode is the only in-call UI.

**Why:** The voice modality (v1) added in the `voice-mode` topic.
Covers the pimote-side seam — the real WebRTC / STT / TTS path lives
in speechmux and is exercised separately.

**Driver:**

- `scripts/voice-mock-smoke.mjs` (mock-speechmux, orchestrator +
  extension-runtime layer) for server-side behaviour.
- `agent-browser` skill for the PWA UI — Call button renders, click
  emits `call_bind`, full-screen calling-mode surface mounts (header +
  read-only transcript + bottom gesture zone), the three gestures
  (tap=mute, swipe-up=hangup, swipe-down=abort) drive their respective
  actions, and hangup tears down back to the chat surface. Real-speechmux end-to-end remains blocked on speechmux-repo work.

### 9. Android — Assistant-callable Pimote projects

**What:** Pimote projects are voice-callable via Google Assistant
("Hey Google, call <project>" or "Hey Google, call Pimote") and
tappable from the system contact card. Boot the Android app, ensure
`READ_CONTACTS` / `WRITE_CONTACTS` are granted, and wait ~2 s for
the contact + shortcut sync debounce.

1. From the system Contacts app, locate a Pimote project contact,
   open its card, confirm the call action button is present, tap it,
   and observe the call dispatching through `PimoteConnectionService`
   (the in-app `InCallActivity` opens).
2. Say `"Hey Google, call Pimote"`. Confirm the fallback shortcut
   resolves to the most-recently-active project and the call
   dispatches.
3. Say `"Hey Google, call <project name>"` for one of the top-N
   projects (within the system shortcut cap). Confirm direct
   resolution dispatches.
4. Say `"Hey Google, call <utterance close to a project name>"`
   (small mispronunciation / partial match). Confirm fuzzy-match
   resolution dispatches.
5. Confirm long-tail projects beyond the system shortcut cap are
   still callable from the contact-card surface (repeat step 1
   against an off-list project).

**Why:** This journey is the integration test for the
`android-assistant-callable-projects` topic. The unit tests cover
`ContactsSync` / `ShortcutsSync` purely; nothing on the JVM exercises
`TelecomManager`, `ShortcutManagerCompat`, or Assistant
fulfillment — those need a physical device.

**Driver:** manual on a physical Android device (no automation).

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

### 11. File offer → native download / session inbox

**What:** In a PWA session, an agent offers a file. The user sees one
actionable toast for the exact offered item, can dismiss it into the viewed
session's Downloads inbox, and clicks a native same-origin attachment link.
The browser receives the live file once; the source remains on the server,
and a second redemption is unavailable. Pending sibling files are scoped to
their owning session, survive reconnect/reopen, and restore silently without a
duplicate toast. A background notification opens/adopts the owning session's
overview/inbox intent without following the one-shot URL.

**Why:** This is the PWA's user-approved file-transfer path. The offer,
one-shot capability, session-local fallback, and recovery semantics are
load-bearing; a regression either loses the file or causes an unsolicited/
stale action.

**Driver:** `tools/manual-test/file-downloads-smoke/` drives the real server,
HTTP route, WebSocket state, and PWA via `agent-browser`. The harness uses a
sandbox-only pi extension to synthesize the typed offer event in lieu of a live
LLM/tool turn. Focused/background push planning and inbox-adoption contracts
are covered by the client unit tests; OS Web Push delivery remains
environment-bounded in headless Chromium.

## 12. Dashboard: workspaces, hubs, and manager

**What:** The dashboard is the product home (the `project-management`
topic): the workspaces list accumulates pinned windows and renders a bounded
virtualized range. Scroll fetches continuation windows under the adopted token.
Search matches workspaces and session text server-side, including unfetched rows.
Discovery is sparse with no depth bound (nested entries under skipped wrappers
surface at any depth; included workspaces stop descent). Rows carry a
code/persona nature icon in
four variants (code, hub, persona, team by nature and the `hub`
row fact), favorites, archive/show-archived, inline expansion of
per-workspace sessions loaded only for rendered rows, and repo status chips
(branch + dirty dot) from plain-row `repo` facts and hub-member `repos`; the New Session dialog hosts the four-kind creation
wizard (kind icon row above the workspace picker; identity → members? →
skippable text step; every flow ends in `open_session` in the new workspace; code
kinds seed `AGENTS.md`, persona kinds seed persona-marker `AGENTS.md` +
`memory.md`, hub kinds materialize members per the chosen layout and seed
nature-worded link lines in
the `AGENTS.md` managed block); hub rows manage members ("Manage members…":
add/remove per the hub layout — symlink members as hub-side symlinks, worktree
members as nested detached Git worktrees — plus exact seeded `AGENTS.md` lines;
Git updates the source repository's worktree registrations) and every row
archives/restores ("Archive project" / "Restore project": workspace curation only, session records never
archive); worktree hub rows add the guarded "Disband worktree hub…" action
(a valid worktree marker is required; the server closes idle, observerless
sessions in the hub subtree first, then rejects sessions still working or
observed, external pi processes, dirty checkout or hub content, edited
generated metadata, unexpected children, and detached HEADs unreachable from
a local or remote-tracking branch ref; it removes the worktrees and the hub
without merging, committing, stashing, or deleting branches); epoch-stamped `workspaces_changed` deltas merge `changed`
rows and drop `removedPaths` in both clients. Archived-row probes explicitly
set `includeArchived`. Fresh discovery comparisons explicitly repin. Workspace sources contribute repo/hub entries (missing ones
provision via `onWorkspaceOpen` at open time); the manager is a persisted
persona at `managerRoot` (default `~/.local/state/pimote/manager`,
boot-seeded with a persona-marker `AGENTS.md` + `memory.md`, user files
never overwritten; a manager root that is or contains home fails boot with
guidance). The dashboard text box opens or continues ordinary persisted
manager sessions: submission creates a session on the ordinary
conversation surface, old sessions resume behind the `Previous sessions`
click and across full server restarts, a disconnect keeps runs processing
server-side, and reconnect replays from the client's cursor. The
manager-exclusive pimote toolset (`pimote_find_workspaces`,
`pimote_create_workspace`, `pimote_update_workspace`, `pimote_update_hub_members`,
`pimote_disband_hub`, …)
answers over real server APIs; `pimote_create_workspace` publishes new persona
workspaces via `workspaces_changed`. Manager workspace listings remain complete,
unwindowed reads with curation, membership, and git facts on each row.

**Why:** This replaced the sidebar as the primary navigation surface; hubs
are the multi-repo model; the manager is the dashboard's second half.

**Driver:** `tools/manual-test/project-management-smoke/` (real sandboxed
server + `agent-browser` + a second WebSocket probe client, including the
four-kind creation wizard with the detached-worktree hub layout (wizard
representation choice, detached checkouts, marker, member representation and
checkout paths), hub member add/remove with `WorkspaceInfo.members` deltas in
both layouts, guarded worktree-hub disband at the wire (dirty,
observed-session, and detached-HEAD reachability rejections, then a
successful disband that closes the idle observerless hub session itself and
preserves branches) and through the dashboard dialog after closing the hub
session, workspace archive/restore, the
unscanned-cwd session fallback and legacy `multiRepo` registry read-compat
probes);
`tools/manual-test/manager-tools-smoke/` drives the manager toolset
deterministically (registration of the nine direct tools plus two deferred theme tools + execution against real
ports, no LLM; worktree creation, representation-aware membership edits, and
the guarded disband rejections and success run in an isolated fixture, so the
tree stays intact when `MTMS_ROOT` is set) to
backstop the LLM-dependent tool-choice assertions in the chat phase;
`tools/manual-test/manager-lifecycle-smoke/` drives the manager persona-root
boot lifecycle at the wire level (seeding and user-file preservation,
placement guard, nested-root listing exclusion, persisted manager sessions
across a full server restart, disconnect-mid-run with cursor replay — no
browser or LLM); `tools/manual-test/workspace-paging-smoke/` drives the windowed-listing
behaviors at scale over a ~250-row fixture — window continuity under deep
scroll (including curation edits mid-scroll), two-tier server search with
`matchedSessionIds` narrowing and debounced typing bursts, `workspaces_changed`
delta delivery (curation, hub create, file_put, discovery
additions), refresh/reconnect cache-replace, the archive toggle × session
lists interplay, and rendered-row-only session loading.

## 13. Global Settings and workspace instructions

The home page shows the desktop Settings gear at bottom-left and an in-flow Settings button at the left of the mobile header. The app name sits immediately to its right on mobile. The button exists only on the dashboard. Opening it requests one server-resolved manifest containing effective Pi files, native Pimote config, configured files, and Pimote extension registrations. Tabs load lazily and retain independent drafts, dirty markers, missing-file creation hints, and per-file saves. Markdown tabs show the validated capability tag palette. Desktop actions stay in the footer. Mobile actions stay in the header. Close with dirty tabs asks once to keep editing or discard.

Verify both breakpoints, server-resolved paths and labels, manifest stability until reopen, missing-file creation, and multi-client capability broadcasts. Verify invalid native-config rejection and symlink writes from two clients. Check dynamic consumer policies against the [settings reload rules](../../docs/shipped/settings.md#when-a-change-applies). Exercise extension reload diagnostics with valid, broken, user-package, project-package, and Pi-only entries. Verify workspace-row AGENTS.md editing remains available. Use the existing manual-test harness and browser driver. The User tab is the device's connection identity: name field, profile chips with session counts from `list_users`, click-to-adopt, deliberate-switch consequence copy, and Save (desktop footer / mobile header) that persists `pimote:user` and reconnects.

## 14. One user, many devices: the shared open-session set

**What:** Every connection presents a user (`pimote:user` device setting,
`default` when unset) and rides one server-side open-session profile.
Opening a session on one device makes it appear on the user's other
devices (`user_sessions_changed`, no echo to the acting connection);
closing (detach) on one device drops it from the others — including a
device that was viewing it — while other users' links to the same session
stay put. A fresh profile adopts the device's pre-existing local set once
(first connect); a stale second browser drops its extras instead of
resurrecting closed sessions. Profiles survive server restarts; boot GC
prunes entries whose session file left the disk. The Settings User pane
(driven by the same journey): chips with counts, adopt, rename to a
brand-new user starts that device's list empty, Save-and-reconnect on
desktop footer and mobile header.

**Why:** This replaced browser local storage as the source of truth for
the open-session list; a regression either forks the user's devices onto
different sets or resurrects closed sessions.

**Driver:** `tools/manual-test/user-profiles-smoke/` (two agent-browser
sessions + user-aware WsProbes over a real sandboxed server; covers the
wire contract, the two-browser journeys, migration, restart/GC, and the
settings User pane).

### 15. Inspect and chat with a live subagent view

**What:** The desktop Panels host shows the root-relative subagent
hierarchy with state, persona, context, cost, channels, and wait metadata.
Inspecting a row shows its details within the row without switching the
transcript or showing the initial task preview. On mobile, the Session pane
shows the hierarchy and opens subagent details in a separate view. An explicit
Open action borrows the live child session, shows its saved transcript, and
lets the user chat with identity-preserving controls. Users can switch among
open descendants, close a child view without stopping its runtime, and return
to the root. The mobile Session pane closes when a child or the root opens.
Teardown requires confirmation. Removal closes the view and leaves a notice
with the saved-session resurrection path. Generic SDK cards appear in the
desktop panel and in the mobile **Files & panels** section.

**Why:** This is the topic's headline path. A broken hierarchy, borrowed
transcript, or attachment lifecycle either hides active delegated work or
creates unsafe duplicate runtimes.

**Driver:** manual-browser against a live Pimote server with a configured
my-pi provider. A deterministic typed-provider fixture can stand in for a
live LLM when model streaming is unavailable; it must still exercise the real
provider discovery, host, wire, and client surfaces.

**Regression checks:**

- On a narrow screen, focus the composer and enter a draft. Open the Session
  pane in one activation. The keyboard closes, the pane stays open, and the
  draft remains.
- Open a child view, reopen the Session pane, and select the root row. Repeat
  with the composer focused. Root and child drafts survive. Browser logs
  contain no `state_unsafe_mutation` errors during view changes.
- On desktop, inspect each tree node. Keep descendants visible and show one
  details section in the selected row. Do not show the initial task preview.
  On mobile, inspect a row and return to the Session pane's hierarchy.
- Reload root and child conversations. Semantic blocks keep their native
  positions. Each assistant response keeps its bot icon. Successful waits use
  success styling. Sent headers show the destination and a reply-expectation
  icon. Inline actions appear below their text.

### 16. Review session changes

**What:** From a Git branch label or a saved session action, open the net
session diff. Select a file, inspect its patch, explore changes, pin a range,
and open its exact transcript anchor. Filter hub members without changing
pinned endpoints. A child opens its recorded checkout history. Archived
history remains read-only.

**Why:** This journey explains working-tree changes without changing the
checkout, index, or active conversation branch.

**Driver:** manual-browser with `tools/manual-test/ux-shots/` and
`tools/manual-test/subagents/` fixtures. Use disposable Git repositories,
configuration, and sessions. The [session-recorder run](../../docs/manual-tests/archive/session-recorder.md)
records the tested flows and harness limits.
