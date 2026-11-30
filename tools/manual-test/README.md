# Manual-test tools

Index of automated drivers used by the manual-test skill. Each entry:
purpose, invocation, inputs, outputs, prerequisites. New tools must be
registered here.

See `PLAN.md` in this directory for the list of primary user journeys
and which tool (if any) drives each.

## UX screenshots

Run `npm run shot` for a desktop conversation, or `npm run shot -- dialog --mobile` for a mobile extension dialog. The runner drives the real PWA with `agent-browser` and scripts `mock/mock` without a model service. PNGs persist under `.artifacts/ux-shots/`.

See [UX screenshots](ux-shots/README.md) for setup, custom scenes, and interactive capture.

## Global Settings acceptance

The home Settings control opens a server-resolved tabbed manifest. Verify the
original desktop bottom-left gear, the mobile header button, and the app name
sitting to its right. Verify the control is absent on conversations, lazy reads,
independent drafts, missing-file creation, dirty-close confirmation, Markdown
capability snippets, and responsive action placement. Exercise native-config
validation and symlink writes from two clients. Reload Pimote extensions with
valid, broken, user-package, project-package, and Pi-only entries. Confirm
dynamic model, idle, and buffer policies apply only to new consumers and
folder-row AGENTS.md editing remains available.

## Shared helpers

### lib/report.mjs

Shared ✓/✗/⊝ reporter: `makeReporter(prefix)` returns `{ assert, soft,
section, log, stats, softFailures }`. `assert` counts hard failures (they
drive the exit code); `soft` records environment-bounded items that never
fail a run. Every tool builds on this instead of its own counters.

### lib/sandbox.mjs

Shared sandbox/server boot for tools that run a real pimote: `freePort()`,
`gitInit(dir, branch, { dirty, commit })`, `writePersona(dir, name,
description)`, `seedSession(sessionsRoot, projectDir, userText,
assistantText, { at })` (fabricated pi session jsonl under the SDK-exact
session-dir encoding; `at` fixes entry timestamps for recency fixtures),
`startPimote({ port, sandboxHome, agentDir, configPath, logPath })`,
`stopPimote(child)`, `waitForListening(child, port, logPath)`. Each tool
spawns its own child and kills only that PID.

### lib/ws-probe.mjs

Second protocol client for two-client assertions: `WsProbe(port,
clientId)` with `open()`, `send(payload)`, `listFolders({ includeArchived,
repin, query, limit })` (accumulates a complete listing while adopting each
response's pin; returns `windowPaths`/`windowCount` for duplicate and stream
checks), `eventsSince(since, type)`, `waitForEvent(type, predicate,
timeoutMs)`, `close()`.

### lib/browser.mjs

agent-browser CLI wrapper factory: `makeBrowserHelpers({ session, log })`
returns `browser()` (raw CLI passthrough with transient-failure retries),
`evalBrowser`, `fillSelector` (Svelte-safe input filling), `typeBurst`
(sub-debounce rapid typing), `wait`, virtualized-folder-list helpers
(`revealFolder`, `rowText`, `rowBlockText`, `rowIcon`, `rowRenderedNow`,
`starOnRow`, `openRowMenu`, `clickMenuItem`, `clickDialogButton`,
`folderScrollTop`, `folderScrollStep`), and a page-side WebSocket
instrumentation probe (`installSocketProbe`, `sentLog`, `markSent`,
`sentSince`, `loadedSessionPaths`, `resetSent`, `closeLatestSocket`,
`socketCount`, `pageConsole`) for request-count assertions and forced
reconnects. The probe wraps `WebSocket.prototype.send` after page load —
count only request deltas taken after `markSent`. Transient agent-browser
failures (daemon busy, page navigation) are retried.

### lib/session-dir.mjs

Single source of truth for the pi session-dir encoding used when smokes
fabricate session jsonl fixtures. The SDK (verified against 0.87.1,
`dist/core/session-manager.js` `getDefaultSessionDirPath`) encodes a
cwd as `--${resolve(cwd)…}--` under `<agentDir>/sessions/` — resolve
first, then strip the leading slash and replace every `/` `\` `:` with
`-`. Smokes must seed with that exact encoding or `SessionManager.list()`
(which reads only the one encoded dir) will not find the fixture.

- `seedSessionDir(sessionsRoot, cwd)` — canonical dir for writing fixtures
  (always SDK-exact). Use this in every `seedSession`-style helper
  (`lib/sandbox.mjs` `seedSession` wraps it).
- `sessionDirCandidates(sessionsRoot, cwd)` / `existingSessionDirs(…)` —
  both-era-aware lookups (SDK-exact first, then the pre-0.76 raw-string
  encoding) for reading or cleaning pre-existing fixtures seeded under
  either encoding.

## Tools

### client-themes-smoke

**Purpose:** Exercise the approved web Appearance flow against an isolated real server and PWA: desktop and mobile theme previews, Cancel/Close, Save propagation across two same-user browser connections, Follow server default, and the optional static-report theme bridge. It also compares static-host report bytes before and after serving to verify verbatim bundles.

**Location:** `tools/manual-test/client-themes-smoke/client-themes-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/client-themes-smoke/client-themes-smoke.mjs
# Keep coherence screenshots outside the disposable sandbox:
CT_SHOTS=/tmp/client-themes-shots node tools/manual-test/client-themes-smoke/client-themes-smoke.mjs
```

**Inputs:** none. The tool creates an isolated HOME, XDG directories, project, seeded session, and static report bundles. `CT_SHOTS` optionally chooses a persistent screenshot directory. `CT_KEEP=1` preserves the sandbox on a passing run.

**Outputs:** per-check `✓/✗` lines, desktop/mobile/report screenshots, and a non-zero exit on hard assertion failure. On failure, the sandbox and server log remain available from the tool output.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser` on `PATH`, writable `os.tmpdir()`. No live LLM, persistent user theme/config, or live session is used.

### voice-mock-smoke

**Purpose:** Exercise the pimote-side voice-mode pipeline end-to-end
without a real speechmux binary. Covers the `VoiceOrchestrator`
lifecycle, `bindCall` / `endCall` wire round-trip, displacement with
`force: true`, UI-bridge `isVoiceModeActive` predicate behaviour, and
the pure extension-runtime reducers' handling of synthetic speechmux
frames (user / abort / rollback). Drives journey 8 in `PLAN.md`.

**Location:** `scripts/voice-mock-smoke.mjs`

> Location note: this script predates the `tools/manual-test/`
> convention. Future voice-specific manual-test tooling should live
> under `tools/manual-test/<tool>/`; the existing script is left
> in-place to keep the plan-step deliverable references stable.

**Invocation:**

```bash
# Build the workspaces first so dist/ artifacts exist.
npm run build
node scripts/voice-mock-smoke.mjs
```

**Inputs:** none (all seams injected as fakes).

**Outputs:** stdout assertions; non-zero exit code on any failure.

**Prerequisites:** workspaces built (`server/dist`, `packages/voice/dist`,
`shared/dist`). No real speechmux, browser, or network required.

### static-host-smoke

**Purpose:** Exercise the server-side static-host pipeline end-to-end
without booting the full pimote server or requiring an LLM. Covers the
shipped `InMemoryStaticHostRegistry`, `FileStaticHostStore`,
`gcStaticHostStore`, `serveStaticHostRoute`, `executeRegisterTool`,
`executeRemoveTool`, slug validation + collision resolution,
persistence + replay across session evict/rehydrate, and boot-time GC
of orphan store files.

**Location:** `tools/manual-test/static-host-smoke/static-host-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/static-host-smoke/static-host-smoke.mjs
```

**Inputs:** none (uses `fs.mkdtemp` for an isolated bundle + store dir).

**Outputs:** per-test ✓/✗ lines on stdout; non-zero exit on any failure.

**Prerequisites:** workspaces built (`server/dist`, `shared/dist`). No
real network, browser, or LLM required.

### static-host-pwa-smoke

**Purpose:** Verify client-side behavior for static-host bundles:
`Panel.svelte` rendering `Card.href` as a clickable `<a>`, the service
worker passing `/s/*` through to the network unmodified, and browser-back
returning to the session view after viewing a hosted bundle.

**Location:** `tools/manual-test/static-host-pwa-smoke/static-host-pwa-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/static-host-pwa-smoke/static-host-pwa-smoke.mjs
```

**Inputs:** none. The script builds a fresh sandbox under `os.tmpdir()`
(its own `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`), fabricates a
pi session jsonl on disk, seeds the static-host persistence file,
boots `bin/pimote.js` on a free local port, and drives the PWA via
`agent-browser` against that sandboxed instance.

**Outputs:** per-test ✓/✗ lines on stdout; non-zero exit on any failure.
On failure the sandbox directory is preserved and its path printed for
inspection.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser`
on `PATH`, writable `os.tmpdir()`. The script tracks the child PID it
spawns and only kills that PID on teardown — it never uses
pattern-based `pkill` against shared binary paths.

### cost-accumulation-smoke

**Purpose:** Verify per-assistant and complete-session cost disclosures.
Covers the full server + client path without a live LLM: fabricates pi
session JSONLs with assistant, matching tool-result, compaction,
branch-summary, and usage entries, then asserts:
(1) `get_session_meta` preserves Pi's authoritative `lifetimeCostUsd`
and exposes input, output, cache-read, and cache-write categories; (2)
the PWA renders separate assistant-row and session cost buttons with
nested tool correlation, positive Unknown remainder, and no synthetic
Tools category; (3) partial snapshots replace each other, terminal
fallbacks appear only in the active view, and full resync/reload retain
persisted usage while dropping transient fallback; (4) zero-spend
sessions render no cost button. Exercises the status bar and transcript
cost disclosures within the connect-and-open primary journey.

**Location:** `tools/manual-test/cost-accumulation-smoke/cost-accumulation-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/cost-accumulation-smoke/cost-accumulation-smoke.mjs
```

**Inputs:** none. Builds a fresh sandbox under `os.tmpdir()` (its own
`HOME` + XDG dirs), fabricates two pi session JSONLs (priced +
zero-spend), boots `bin/pimote.js` on a free local port, checks
`get_session_meta` directly over the WebSocket, and drives the PWA via
`agent-browser` to assert the transcript and session disclosures.

**Outputs:** per-test ✓/✗ lines + priced, reloaded, and zero-spend cost
screenshots in the sandbox; non-zero exit on any failure. On failure the
sandbox is preserved and its path printed.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser`
on `PATH`, writable `os.tmpdir()`. Tracks and kills only the child PID
it spawns — no pattern-based `pkill`. No real LLM, speechmux, or
network required.

### streaming-code-highlight-smoke

**Purpose:** Verify the FINALIZED render contracts of the `write` tool
visualization (the `streaming-code-highlight` topic) without a live LLM:
fabricates a pi session with completed `write` tool calls (code + markdown,
short + long), boots pimote, opens it in the PWA via `agent-browser`, and
asserts (1) mode routing by extension (`.ts`→highlighted `<pre><code>`,
`.md`→rendered markdown), (2) the copy button yields RAW source verbatim in
BOTH modes, (3) the show-more/collapse wrapper bounds long files in BOTH modes,
(4) real hljs span markup in code mode, and (5) rendered markdown + highlighted
inner fence in markdown mode. Exercises the settled half of journey 2's
tool-call visualization.

> Harness limitation: disk-fabricated sessions show the settled state only, so
> the streaming-only behaviors (auto-expand/collapse during a write stream,
> mid-stream highlight in the write view) are NOT exercised here — their logic
> is covered by client unit tests.

**Location:** `tools/manual-test/streaming-code-highlight-smoke/streaming-code-highlight-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/streaming-code-highlight-smoke/streaming-code-highlight-smoke.mjs
```

**Inputs:** none (fresh `os.tmpdir()` sandbox; `SCH_SHOT=<path>` optionally
redirects the coherence screenshot outside the sandbox).

**Outputs:** per-test ✓/✗ lines + a `write-blocks.png` screenshot; non-zero exit
on any failure. On failure the sandbox is preserved and its path printed.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser` on PATH,
writable `os.tmpdir()`. Tracks and kills only the child PID it spawns. No real
LLM, speechmux, or network required.

### provider-login-smoke

**Purpose:** Exercise the interactive `/login` OAuth provider flow (the
`provider-login` topic) end-to-end without real subscription credentials.
Boots a real pimote against a sandboxed, credential-free HOME and drives the
real PWA + real pi-SDK `AuthStorage.login` up to the auth-URL / device-code /
paste step. Asserts: (1) typing `/login` opens the LoginDialog and posts no
user message; (2) `getOAuthProviders` lists Anthropic / GitHub Copilot /
ChatGPT with no logged-in badge in a fresh sandbox; (3) HEADLINE — the
Anthropic (paste-back) flow renders the "Open auth page" link (real
`claude.ai/oauth/authorize` URL) AND a working paste field simultaneously,
with the link surviving pi's immediately-following manual-code prompt step
(the review #1 critical fix / `authInfo` latch); (4) the GitHub Copilot
device-code flow answers the enterprise prompt and renders the real device
user code + verification link; (5) cancel closes the dialog with no stale
"Login failed" screen; (6) a concurrent `login_begin` while a flow is
in-flight is rejected `{ ok:false, reason:'busy' }` by the server
single-flight guard.

> Environment bound: completing a real token exchange needs real subscription
> credentials, unreachable here. The harness stops at the auth-URL /
> device-code / paste step and never submits a real code. Anthropic/OpenAI
> auth-URL emission is fully local (PKCE + localhost callback); Copilot
> device-code uses real network to `github.com/login/device/code`
> (unauthenticated device-flow start) — if unavailable, test 4 reports
> environment-bounded instead of failing.

**Location:** `tools/manual-test/provider-login-smoke/provider-login-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/provider-login-smoke/provider-login-smoke.mjs
# Keep the coherence screenshots outside the (auto-removed) sandbox:
PL_SHOTS=/tmp/pl-shots node tools/manual-test/provider-login-smoke/provider-login-smoke.mjs
```

**Inputs:** none (fresh `os.tmpdir()` sandbox with its own HOME + XDG dirs;
`PL_SHOTS=<dir>` optionally redirects the screenshots outside the sandbox).

**Outputs:** per-test ✓/✗/⊝ lines + `01-picker.png` / `02-anthropic-auth.png` /
`02b-after-cancel.png` / `03-copilot-device.png` screenshots; non-zero exit on
any hard failure (environment-bounded items do not fail the run). On failure
the sandbox is preserved and its path printed.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser` on
PATH, writable `os.tmpdir()`. Tracks and kills only the child PID it spawns.
No real LLM, speechmux, or subscription credentials required; Copilot test 4
uses real network to github.com (degrades to environment-bounded if absent).

### at-file-syntax-smoke

**Purpose:** Exercise TUI-style `@`-file-path autocomplete in the web
InputBar (the `at-file-syntax-web` topic) end-to-end without a live LLM.
Boots a real pimote against a sandboxed HOME with a fabricated on-disk pi
session whose cwd is a known project tree (`src/`, `docs/`, a spaced
`my dir/`, `top.txt`). Three layers: (A) drives the `complete_file_refs`
WebSocket endpoint directly — `@` cwd listing, bare single-segment query,
last-slash scoping (`@src/`, `@src/ind`), quoted spaced token (`@"my d` →
`@"my dir/"`), and quoted-directory drill-in (`@"my dir/` →
`@"my dir/note.txt"`, the review-finding-#2 guard); (A2) boots a second
pimote with `fd`/`fdfind` stripped from `PATH` and asserts
`complete_file_refs` returns `items: []` plus exactly one (one-time)
`extension_ui_request` notify warning; (B) drives the real InputBar via
`agent-browser` — `@` opens the fd-backed dropdown, file selection inserts
`@path` and closes, directory selection inserts `@path/` and keeps the
menu open to drill in (including the quoted `@"my dir/` case), `@` fires
mid-line, `/` slash completion stays mutually exclusive, and the composed
`@path` token appears verbatim in the optimistic user message (no
server-side expansion). Drives the prompt-composition half of journey 2 in
`PLAN.md`.

> Harness limitation: no live LLM, so the _send_ path is verified via the
> optimistic user-message echo plus the structural fact that
> `prompt`/`steer`/`follow_up` forward `command.message` unchanged. `steer`
> / `follow_up` are not driven live (same forward-unchanged handler as
> `prompt`).

**Location:** `tools/manual-test/at-file-syntax-smoke/at-file-syntax-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/at-file-syntax-smoke/at-file-syntax-smoke.mjs
# Keep the coherence screenshot outside the (auto-removed) sandbox:
AT_SHOT=/tmp/at-file-syntax.png node tools/manual-test/at-file-syntax-smoke/at-file-syntax-smoke.mjs
```

**Inputs:** none (fresh `os.tmpdir()` sandbox with its own HOME + XDG
dirs; `AT_SHOT=<path>` optionally redirects the coherence screenshot
outside the sandbox).

**Outputs:** per-test ✓/✗ lines + an `at-file-syntax.png` screenshot;
non-zero exit on any failure. On failure the sandbox is preserved and its
path printed.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser` on
PATH, `fd` on PATH (Phase A/B need it; Phase A2 deliberately hides it),
writable `os.tmpdir()`. Tracks and kills only the child PIDs it spawns —
no pattern-based `pkill`. No real LLM, speechmux, or network required.

### file-downloads-smoke

**Purpose:** Exercise the PWA file-download journey against a real sandboxed
pimote server: an offered multi-item snapshot produces one exact-item toast,
dismissing it leaves a session-local inbox, the native link downloads live
bytes and consumes its opaque id once, sibling registrations survive, another
session cannot see the inbox, and a server restart/reopen silently restores the
pending item. The harness uses a tiny sandbox-only pi extension to emit the
same typed offer event a live `pimote_send_file` call would publish; the
manager, HTTP route, WebSocket reducer, and PWA are real.

**Location:** `tools/manual-test/file-downloads-smoke/file-downloads-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/file-downloads-smoke/file-downloads-smoke.mjs
# Optional coherence screenshot outside the auto-removed sandbox:
FD_SHOT=/tmp/file-downloads.png node tools/manual-test/file-downloads-smoke/file-downloads-smoke.mjs
```

**Inputs:** none (fresh `os.tmpdir()` sandbox; `FD_SHOT` optionally chooses a
screenshot path).

**Outputs:** per-check ✓/✗ lines, a coherence screenshot, and a non-zero exit
on hard failure. On failure the sandbox is preserved and its server log/path
are printed. The source fixture is never deleted by the route.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser` on
`PATH`, writable `os.tmpdir()`. No live LLM or OS push subscription is
required; focused/background push planning and notification-intent contracts
are covered by the client unit tests.

### update-notification-smoke

**Purpose:** Exercise the update-availability notification end-to-end with a deterministic npm-registry fixture. Boots the real server in an isolated HOME, injects controlled equal/older/newer registry responses, probes the `update_available` WebSocket event, and drives the real PWA via `agent-browser` to verify the banner, dismissal-to-ambient markers, persistence across reload/reconnect, newer-release reappearance, banner-slot coexistence, and the `updateCheck: false` no-network path.

**Location:** `tools/manual-test/update-notification-smoke/update-notification-smoke.mjs`

**Invocation:**

```bash
npm run build
UN_SHOTS=/tmp/update-notification-shots node tools/manual-test/update-notification-smoke/update-notification-smoke.mjs
```

**Inputs:** none by default. `UN_SHOTS` optionally keeps coherence screenshots outside the disposable sandbox; `UN_KEEP=1` preserves the sandbox on a passing run.

**Outputs:** per-check `✓/✗` lines, mobile/desktop screenshots, and a non-zero exit on hard failure. On failure the sandbox and server log are preserved for inspection.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser` on `PATH`, writable `os.tmpdir()`. No real npm registry, LLM, or push subscription is required; `fake-registry.mjs` intercepts only the npm latest-version URL in the child server process.

### session-observers-smoke

**Purpose:** Exercise the session-ownership redesign against a real sandboxed
pimote server and PWA. Two WebSocket observers and two agent-browser sessions
cover shared transcript/send fan-out, disconnect retention, live bash deltas
and late-join final replay, first-answer extension-dialog dismissal, archive
close/unarchive/soft-open semantics, stale archived restore cleanup, the
single-holder voice call transfer, external pi conflict detection, and the
absence of takeover UI.

**Location:** `tools/manual-test/session-observers-smoke/session-observers-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/session-observers-smoke/session-observers-smoke.mjs
# Keep the coherence screenshot outside the disposable sandbox:
SO_SHOTS=/tmp/session-observers-shots node tools/manual-test/session-observers-smoke/session-observers-smoke.mjs
```

**Inputs:** none. The tool creates an isolated HOME, project, session JSONL,
and deterministic user-bash dialog extension. `SO_SHOTS` optionally chooses a
persistent screenshot directory. The sandbox remains on disk for inspection.

**Outputs:** per-check `✓/✗/⊝` lines, a coherence screenshot, and a non-zero
exit code on hard assertion failure. On failure, the sandbox path and server
log remain available from the tool output.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser`, `git`,
and writable `os.tmpdir()`. The voice phase is environment-bounded when the
host lacks a local `jetson` model catalog. No live LLM or speechmux is needed.
Tracks and kills only the server and synthetic external process it starts.

**Purpose:** Exercise the folder-management dashboard end-to-end (the
`project-management` topic, folder-model vocabulary). Boots a real pimote
server in an isolated HOME against a fabricated two-root folder tree (nested
entries at arbitrary depth beneath a _skipped_ wrapper — never inside
included git repos, a dirty repo, named branches, two persona folders via
`AGENTS.md` marker front matter, a shortcut-linked external repo via a
top-level out-of-tree symlink, a fabricated pi session), plus a Pimote
extension fixture module (a folder source registered through the extension
host's `registerSource` seam: a missing repo entry provisioned by its
`onFolderOpen` hook and an unopened hub entry). Seeds a local model via
`PI_CODING_AGENT_DIR` for the manager LLM, and drives the real PWA via
`agent-browser` plus a second WebSocket probe client. Covers: sparse discovery shape (no depth bound,
skipped wrappers collapse into reach paths), FolderInfo defaults
(nature/persona/shortcutCount/missing/repo?/repos?/userTags?) and the four row icon
variants (code, code-hub, persona, persona-hub), `update_folder` /
epoch-stamped `folders_changed` delta sync (`changed` / `removedPaths`, both
directions), complete comparisons accumulated from small protocol windows
under each adopted token, explicit `includeArchived` probes and fresh-order
repins after discovery mutations, hub create round-trips in both layouts —
symlink mode (on-disk symlinks + `git init` + root-anchored `.gitignore` +
`AGENTS.md`) and worktree mode via `create_hub` with `memberRepresentation:
'worktree'` (the minimal `.pimote-hub.json` marker, detached code checkouts
at source HEAD, persona symlinks, member `representation`/`worktreePath` row
facts, nested-checkout repo facts under canonical source identity) — and hub
member management in both layouts ("Manage members…" add/remove round-trips:
the layout-appropriate member materialization and the exact seeded `AGENTS.md`
line appearing and disappearing; the member folder is never touched),
source-contributed tags and the `onFolderOpen`
provisioning hook, favorites (favorites-first ordering), archive/show-
archived, the four-kind creation wizard (code / persona / code-hub /
persona-hub flows: seeded `AGENTS.md` / `memory.md` / member materialization
per the chosen layout and nature-worded link lines, each ending in an opened
session; the code flow skips the text step and still seeds the `AGENTS.md`
stub; the code-hub flow offers the Symlinks/Detached worktrees choice and the
worktree choice detaches code members on disk), row-menu "Archive
project" / "Restore project" (folder curation only — session records stay
unarchived), wire probes for `create_persona_folder` / `add_hub_member` /
`remove_hub_member` (duplicate-name rejection, `folders_changed` carrying
`members`), resume of an existing session,
the active-session dot, virtualized row lookup through dashboard scrolling,
server-authoritative dashboard search and picker search (persona display names
included), the manager chat (streamed reply, `pimote_find_folders` calls including the
nature-filtered team view, abort, persisted transcript across reload
reconnect, disconnect-mid-run persistence, history reopening behind the
`Previous sessions` click, a persisted manager session record on disk, and
the folder tools `pimote_create_folder` (kind persona) → `folders_changed` →
dashboard row plus the `pimote_find_folders` nature-filtered team view), the
missing-member warning chip, the unscanned-cwd `classifyFolder` session
fallback (list/open in cwds outside the scan roots never lists or curates
them), legacy `multiRepo` registry read-compat (loads unchanged; the next
write persists curation only, not hub membership), and the mobile
manager affordance. Tool-call and
assistant-reply detection is role-scoped (`.tool-block .tool-name`,
`.assistant-message`) so user prompt text cannot false-positive it. Manager
folder-count comparisons include archived rows and accumulate all windows.
The manager tool itself stays complete and unwindowed. Dashboard DOM rows
remain bounded, and session lists load only for rendered rows. Open/bound chat
session restoration stays independent of window fetches.

Guarded worktree-hub disband coverage, wire and dashboard: `disband_hub`
closes idle, observerless sessions in the hub subtree first, then rejects a
dirty checkout (uncommitted changes), a session still working or observed
(in use), and a detached HEAD no local or remote-tracking branch ref
reaches; each rejection keeps the hub on disk. Naming the detached commit
with a user-created branch (branch creation stays user-owned) lets disband
succeed: the response lists the removed checkout path, `folders_changed`
drops the hub via `removedPaths`, the hub directory disappears, and the
source repository stays on its branch, clean, with no stale worktree
registration and the user branch preserved. The dashboard dialog journey
repeats the dirty and observed-session rejections with the blocking state
kept visible, then disbands after the hub session closes; symlink hub rows
offer no disband item.

**Location:** `tools/manual-test/project-management-smoke/project-management-smoke.mjs`
(shared boot/probe/browser helpers from `tools/manual-test/lib/`).

**Invocation:**

```bash
npm run build
node tools/manual-test/project-management-smoke/project-management-smoke.mjs
# Keep coherence screenshots outside the (auto-removed) sandbox:
PM_SHOTS=/tmp/pm-shots node tools/manual-test/project-management-smoke/project-management-smoke.mjs
```

**Inputs:** none (fresh `os.tmpdir()` sandbox; `PM_SHOTS=<dir>` optionally
redirects screenshots; `PM_KEEP=1` preserves the sandbox on a passing run).
Expects the host's `~/.pi/agent/models.json` to contain the local `jetson`
provider for the manager-LLM phase; without it those tests report
environment-bounded instead of failing.

**Outputs:** per-check ✓/✗/⊝ lines, coherence screenshots, and a non-zero
exit on hard failure. On failure the sandbox and server log are preserved.
The wizard session-surface waits also log their mount latency and, on
timeout, dump the client state (URL, open dialog, page head).

**Prerequisites:** workspaces built (`npm run build`), `agent-browser` on
`PATH`, `git` on `PATH`, writable `os.tmpdir()`. Tracks and kills only the
child PID it spawns. Requires network reachability to the model endpoint
named in `models.json` for the manager phase only.

### folder-paging-smoke

**Purpose:** Exercise server-side folder listing (the
`server-folder-list-paging` topic) end-to-end against a real sandboxed
pimote + real PWA over a ~250-row fixture (so the browser walks ≥3
continuation windows at the default 100-row window). Wire tier (WS probes):
window continuity over the full set through tiny windows (no duplicate or
skipped rows), pin contract (token adoption, omitted-token reuse,
cross-owner rejection, limit clamping, fresh-token repin, favorites-first),
curation edits resolving at query time without pin reordering, two-tier
search semantics (folder name/tag/persona-display-name tiers,
session name/firstMessage tier with exact `matchedSessionIds`, full-set
filtering, `includeArchived` × rows and totals), `file_put` → AGENTS.md
delta targeting (nested → deepest owning row; global instructions → no
delta), and discovery-added folders surfacing through `folders_changed`.
Browser tier (virtualized `FolderList` + socket instrumentation): bounded
rendered rows and lazy session loading (rendered rows only), deep-scroll
window continuity, curation edits mid-scroll (favorite/tag/archive) with no
silent skips, mid-scroll query-match shrink (archive + session delete),
server-authoritative search incl. debounced typing bursts and
`matchedSessionIds` session-list narrowing, explicit refresh (`repin`) and
reconnect cache-replace (no phantom rows, lost deltas heal), delta-arrived
rows findable by search, and the archive toggle reloading only
loaded/rendered session lists.

**Location:** `tools/manual-test/folder-paging-smoke/folder-paging-smoke.mjs`
(shared boot/probe/browser helpers from `tools/manual-test/lib/`).

**Invocation:**

```bash
npm run build
node tools/manual-test/folder-paging-smoke/folder-paging-smoke.mjs
# Coherence screenshots outside the sandbox + keep the sandbox:
FP_SHOTS=/tmp/fp-shots FP_KEEP=1 node tools/manual-test/folder-paging-smoke/folder-paging-smoke.mjs
# Smaller fixture for quick runs:
FP_FOLDERS=60 node tools/manual-test/folder-paging-smoke/folder-paging-smoke.mjs
```

**Inputs:** none by default (fresh `os.tmpdir()` sandbox). `FP_FOLDERS`
sets the filler folder count (clamped ≥ 30, default 245); `FP_SHOTS=<dir>`
redirects coherence screenshots; `FP_KEEP=1` preserves the sandbox on a
passing run.

**Outputs:** per-check ✓/✗/⊝ lines + coherence screenshots
(`01-dashboard.png`, `02-search.png`, `03-deep-scroll.png`,
`04-archived.png`, `05-reconnect.png`); non-zero exit on hard failure. On
failure the sandbox and server log are preserved.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser` on
`PATH`, writable `os.tmpdir()`. Tracks and kills only the child PID it
spawns. No real LLM, network, or push subscription required.

**Purpose:** Deterministic probe for the manager's pimote toolset (the
`folder-model-foundation` topic, extended by `hub-member-representation`).
Registers the shipped `createManagerExtension` toolset against a capture-only
stub pi `ExtensionAPI`, then executes the tools through a real
`ManagerToolContext`: real `scanFolderModel` over a fixture tree, a real
`FolderRegistry` over a temp store with the production Git worktree adapter
and activity guard, and hubs built by the real `createHub` (symlink hub:
mkdir + absolute member symlinks + `git init` + root-anchored `.gitignore` +
generated `AGENTS.md`). Asserts, without any LLM: the registered names include
the nine direct tools and two deferred theme tools, including `pimote_disband_hub`
(no `*_projects`, no retired
persona/search/repo/tree names), `pimote_find_folders` returns complete
FolderInfo rows with schema defaults (hub rows carry their member repos and
hub facts), `pimote_find_folders` nature-filtered rows serve the persona team
view, and `pimote_create_folder` (kind persona) materializes the persona
folder (parseable front matter, caller prompt folded in, memory stub, leaf-rule
hint on collisions) and publishes it exactly on success (discovery
invalidation + `folders_changed` pairing — failed creations publish nothing
and leave no disk effects). The worktree-hub lifecycle runs through the
manager seams: `pimote_create_folder` (kind code-hub with `memberRepresentation: 'worktree'`)
materializes detached code checkouts at source HEAD plus the minimal
`.pimote-hub.json` marker and the worktree row facts; `pimote_update_hub_members`
adds persona members as symlinks and code members as detached worktrees and
rejects dirty worktree removal; `pimote_disband_hub` rejects a symlink hub,
a working or observed session in the hub subtree, a dirty checkout, and a
detached HEAD unreachable from any branch ref (each rejection keeps the hub
on disk); an idle observerless session closes during the guard, so disband
proceeds to the worktree checks, then succeeds once the user names the
detached commit with a branch: the response lists the removed checkout, the
hub directory disappears, and the source repository keeps its branches with
no stale worktree registration. The final direct-registry phase also edits
ignored generated hub files and adds an unrelated child, verifying that both
are rejected without following persona links or deleting source user files.
A wrapper injects one removal failure after an earlier checkout is removed,
then retries through the same registry seam and verifies the remaining shape
and Git metadata. Complements the LLM-driven manager-chat phase of
`project-management-smoke`, which cannot force tool choice.

**Location:** `tools/manual-test/manager-tools-smoke/manager-tools-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/manager-tools-smoke/manager-tools-smoke.mjs
```

**Inputs:** none by default (fresh `os.tmpdir()` sandbox; `MTMS_ROOT=<dir>`
reuses an existing fixture tree containing `<root>/alpha`, `<root>/beta` git
repos and an `<root>/omega` persona folder instead of fabricating one; the
`pimote_create_folder` execution is then skipped — it would mutate the
user-supplied tree). The destructive worktree and disband flows always run
against an isolated fixture inside the sandbox, so a user-supplied `MTMS_ROOT`
tree stays intact.

**Outputs:** per-check ✓/✗ lines on stdout; non-zero exit on any failure.

**Prerequisites:** workspaces built (`npm run build`), `git` on `PATH` (the
real hub materializer runs `git init`). No server, browser, network, or LLM
required.

### manager-lifecycle-smoke

**Purpose:** Exercise the manager persona root's boot/lifecycle surfaces
(the `manager-lifecycle` topic) against a real sandboxed pimote, driven
over the wire (WsProbe) — no browser, no LLM: fresh-boot seeding of the
default manager root (`~/.local/state/pimote/manager` with a persona-marker
`AGENTS.md` and `memory.md`), seeding idempotency and user-file preservation
across restarts (byte-identical, no merge/overwrite), the placement guard
(a manager root that is or contains home fails boot with the guidance
message), nested manager roots (boot OK; the entry is excluded from
`list_folders` rows while the response carries the canonical `managerRoot`
fact), and persisted manager sessions (list, folderless open with
`disk_full_resync` transcript replay, a run in flight across a disconnect
keeps processing server-side, reconnect replays from the client's cursor
with `incremental_replay`, and records stay resumable after a full server
restart).

**Location:** `tools/manual-test/manager-lifecycle-smoke/manager-lifecycle-smoke.mjs`
(shared helpers from `tools/manual-test/lib/`).

**Invocation:**

```bash
npm run build
node tools/manual-test/manager-lifecycle-smoke/manager-lifecycle-smoke.mjs
```

**Inputs:** none (fresh `os.tmpdir()` sandbox; `MLS_KEEP=1` preserves the
sandbox on a passing run).

**Outputs:** per-check ✓/✗/⊝ lines on stdout; non-zero exit on hard
failure. On failure the sandbox and boot logs are preserved.

**Prerequisites:** workspaces built (`npm run build`). No browser, network,
or LLM required. Tracks and kills only the child PID it spawns.

### agents-md-editor-smoke (Global Settings)

**Purpose:** Exercise the Global Settings journey (journey 13 in `PLAN.md`)
end-to-end against a sandboxed Pimote and real PWA. The home-only Settings button
opens the server-resolved manifest, with effective Pi `AGENTS.md` as the first
tab. The smoke checks the resolved path and content, Markdown capability
snippets, exact save round-trip, freeform and snippet tag wrapping, and the
close-discard flow (Cancel, Keep editing, Escape, and Discard). Folder-row
`AGENTS.md` editing remains a separate path-based flow.

**Location:** `tools/manual-test/agents-md-editor-smoke/agents-md-editor-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/agents-md-editor-smoke/agents-md-editor-smoke.mjs
# Keep the coherence screenshot outside the (auto-removed) sandbox:
AM_SHOT=/tmp/global-settings.png node tools/manual-test/agents-md-editor-smoke/agents-md-editor-smoke.mjs
```

**Inputs:** none (fresh `os.tmpdir()` sandbox with its own HOME + XDG dirs,
a seeded AGENTS.md, and `tagSnippets` in the pimote config; `AM_SHOT=<path>`
optionally redirects the coherence screenshot; `AM_KEEP=1` preserves the
sandbox on a passing run).

**Outputs:** per-check ✓/✗ lines + a Global Settings coherence screenshot;
non-zero exit on failure. On failure the sandbox and server log are preserved.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser` on
`PATH`, writable `os.tmpdir()`. Tracks and kills only the child PID it
spawns. No real LLM or network required.

### user-profiles-smoke

**Purpose:** Exercise the per-user open-session state (the
`per-user-open-session-state` topic) end-to-end against a real sandboxed
pimote. User-aware WsProbes cover the wire contract (connect burst with
`fresh`, no-echo broadcast, user-level detach isolation, socket-death
stickiness, `list_users` counts); three agent-browser sessions cover the
PWA surface: two browsers on one user share one set, detach from one
device drops it from the user's other devices (and exits a viewing
device) while other users keep their links, the settings User pane
(chip counts, click-to-adopt, dirty state, footer Save, brand-new-user
rename starts empty, mobile header Save), migration adopt-once and the
stale-second-browser reconcile-down, restart survival, and boot GC of
dead entries. Exercises the residual no-observer rekey edge once and
reports its user-visibility without fixing it.

**Location:** `tools/manual-test/user-profiles-smoke/user-profiles-smoke.mjs`
(shared boot/probe/browser helpers from `tools/manual-test/lib/`;
`lib/ws-probe.mjs` gained an optional `user` constructor argument for
`?user=` connections).

**Invocation:**

```bash
npm run build
node tools/manual-test/user-profiles-smoke/user-profiles-smoke.mjs
# Coherence screenshots outside the sandbox, or keep the sandbox on pass:
UP_SHOTS=/tmp/up-shots UP_KEEP=1 node tools/manual-test/user-profiles-smoke/user-profiles-smoke.mjs
```

**Inputs:** none (fresh `os.tmpdir()` sandbox; `UP_SHOTS=<dir>` redirects
screenshots; `UP_KEEP=1` preserves the sandbox on a passing run).

**Outputs:** per-check ✓/✗/⊝ lines, mobile/desktop coherence screenshots,
and a non-zero exit on hard failure. The rekey-edge phase logs its
observation instead of asserting.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser` on
`PATH`, `git` on `PATH`, writable `os.tmpdir()`. Tracks and kills only the
child PID it spawns. No real LLM, network, or push subscription required.

### subagents

**Purpose:** Cross-repository smoke of subagent cards: real my-pi in a real
sandboxed Pimote with a scripted faux model. Journeys: a blocking `send` and
response, `await_agents` after settlement, a completion batch, a reconnect
during progress, and reopening saved sessions after a server restart. At each
settled point, cards built from live events and `presentation_update` patches
must equal the cards of a fresh `full_resync` or a freshly opened child view.

**Location:** `tools/manual-test/subagents/run.mjs` (faux model extension in
`faux-model.js`; details in `README.md` beside it).

**Invocation:**

```bash
npm run build:shared && npm run build --workspace=@pimote/sdk && npm run build --workspace=@pimote/server
MY_PI_PATH=$HOME/repos/my-pi node tools/manual-test/subagents/run.mjs
```

**Inputs:** `MY_PI_PATH` (required, the my-pi checkout); `KEEP_SANDBOX=1`
keeps the temp sandbox.

**Outputs:** one PASS or FAIL line per journey with the card kinds at each
checkpoint, the server log tail on failure, and a non-zero exit on failure.

**Prerequisites:** built shared, SDK and server; a my-pi checkout whose
subagents extension implements the current `@pimote/sdk/subagents` contract.
Not part of CI.

### agent-browser (cross-repo skill)

**Purpose:** Drive PWA user journeys end-to-end via a headless-Chromium
CLI — `open`, `snapshot -i`, `click @ref`, `fill`, `eval`, `console`,
`screenshot`. The manual-testing skill's mandatory-reuse table lists it
as the default driver for browser / PWA journeys; this repo uses it to
drive journey 8's PWA half (Call button, full-screen calling-mode
surface, gesture-driven mute/hangup/abort).

**Location:** external skill at `~/.agents/skills/agent-browser/` — not
vendored into this repo. Installed globally as the `agent-browser` CLI.

**Invocation (journey 8 PWA half):**

```bash
# 1. Build + start pimote with a sandboxed XDG_CONFIG_HOME and a stub
#    voice block and the getUserMedia shim.
npm run build
XDG_CONFIG_HOME=... XDG_STATE_HOME=... node bin/pimote.js --port <free>

# 2. Drive the UI.
agent-browser open http://localhost:<free>/
agent-browser snapshot -i                     # find @refs
agent-browser click @<new-session-button>
agent-browser eval "$(cat patch-getusermedia.js)"  # real MediaStream shim
agent-browser click @<call-button>
agent-browser snapshot -i                     # expect calling-mode surface
                                              # (header + transcript + gesture zone)
# In-call interactions are gesture-driven: tap = mute toggle,
# swipe-up = hang up, swipe-down = abort. There is no inline
# `End call` button; drive hangup via a synthetic swipe-up
# pointer sequence on the gesture zone, or via
# `agent-browser eval 'window.__voiceCallStore?.endCall()'`
# when wired for tests.
agent-browser snapshot -i                     # calling mode gone, chat returns
```

**Inputs:** pimote server URL + session refs from each snapshot.

**Outputs:** snapshot diffs, screenshots (`agent-browser screenshot`),
console log (`agent-browser console`).

**Prerequisites:** `agent-browser` on PATH; pimote server running
locally; for voice-mode, a `getUserMedia` shim injected via
`agent-browser eval` because headless Chromium has no microphone and
`agent-browser` doesn't currently expose Chromium's
`--use-fake-device-for-media-stream` flag.
