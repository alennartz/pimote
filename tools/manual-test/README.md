# Manual-test tools

Index of automated drivers used by the manual-test skill. Each entry gives
its purpose and includes or links to its invocation, inputs, outputs, and
prerequisites. New tools must be registered here.

See `PLAN.md` for primary user journeys and their drivers. See
`featuremap.md` for user-facing features and their proof.

## UX screenshots

Run `npm run shot` for a desktop conversation, or `npm run shot -- dialog --mobile` for a mobile extension dialog. The runner drives the real PWA with `agent-browser` and scripts `mock/mock` without a model service. PNGs persist under `.artifacts/ux-shots/`.

See [UX screenshots](ux-shots/README.md) for setup, custom scenes, and interactive capture.

## Global Settings acceptance

See [journey 13](PLAN.md#13-global-settings-and-workspace-instructions) for the
acceptance checks.

## Shared helpers

Shared reporting, sandbox, WebSocket, browser, and session-fixture helpers
live in [`lib/`](lib/). Read each module for its API.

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

Exercises Pimote’s server-side voice lifecycle with fake speechmux and Pi ports. See [Journey 8](PLAN.md#8-voice-call--bind-in-call-hangup) for browser and live audio checks.

```bash
npm run build
node scripts/voice-mock-smoke.mjs
```

Requires built `server/dist` and `shared/dist` artifacts. No real speechmux, browser, or network is needed. The script prints assertions and exits non-zero on failure.

### static-host-smoke

Tests server-side static-host registration, serving, replay, and cleanup.
See the [driver instructions](static-host-smoke/README.md).

### static-host-pwa-smoke

Tests static-host links, service-worker pass-through, and back navigation in
the PWA. See the [driver instructions](static-host-pwa-smoke/README.md).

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

Tests settled `write` tool rendering in the PWA. See the
[driver instructions](streaming-code-highlight-smoke/README.md) for coverage
and streaming limitations.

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

### project-management-smoke

Browser and WebSocket driver for [Journey 12](PLAN.md#12-dashboard-workspaces-hubs-and-manager).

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

### workspace-paging-smoke

**Purpose:** Exercise server-side workspace listing (the
`server-workspace-list-paging` topic) end-to-end against a real sandboxed
pimote + real PWA over a ~250-row fixture (so the browser walks ≥3
continuation windows at the default 100-row window). Wire tier (WS probes):
window continuity over the full set through tiny windows (no duplicate or
skipped rows), pin contract (token adoption, omitted-token reuse,
cross-owner rejection, limit clamping, fresh-token repin, favorites-first),
curation edits resolving at query time without pin reordering, two-tier
search semantics (workspace name/tag/persona-display-name tiers,
session name/firstMessage tier with exact `matchedSessionIds`, full-set
filtering, `includeArchived` × rows and totals), `file_put` → AGENTS.md
delta targeting (nested → deepest owning row; global instructions → no
delta), and discovery-added workspaces surfacing through `workspaces_changed`.
Browser tier (virtualized `WorkspaceList` + socket instrumentation): bounded
rendered rows and lazy session loading (rendered rows only), deep-scroll
window continuity, curation edits mid-scroll (favorite/tag/archive) with no
silent skips, mid-scroll query-match shrink (archive + session delete),
server-authoritative search incl. debounced typing bursts and
`matchedSessionIds` session-list narrowing, explicit refresh (`repin`) and
reconnect cache-replace (no phantom rows, lost deltas heal), delta-arrived
rows findable by search, and the archive toggle reloading only
loaded/rendered session lists.

**Location:** `tools/manual-test/workspace-paging-smoke/workspace-paging-smoke.mjs`
(shared boot/probe/browser helpers from `tools/manual-test/lib/`).

**Invocation:**

```bash
npm run build
node tools/manual-test/workspace-paging-smoke/workspace-paging-smoke.mjs
# Coherence screenshots outside the sandbox + keep the sandbox:
FP_SHOTS=/tmp/fp-shots FP_KEEP=1 node tools/manual-test/workspace-paging-smoke/workspace-paging-smoke.mjs
# Smaller fixture for quick runs:
FP_WORKSPACES=60 node tools/manual-test/workspace-paging-smoke/workspace-paging-smoke.mjs
```

**Inputs:** none by default (fresh `os.tmpdir()` sandbox). `FP_WORKSPACES`
sets the filler workspace count (clamped ≥ 30, default 245); `FP_SHOTS=<dir>`
redirects coherence screenshots; `FP_KEEP=1` preserves the sandbox on a
passing run.

**Outputs:** per-check ✓/✗/⊝ lines + coherence screenshots
(`01-dashboard.png`, `02-search.png`, `03-deep-scroll.png`,
`04-archived.png`, `05-reconnect.png`); non-zero exit on hard failure. On
failure the sandbox and server log are preserved.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser` on
`PATH`, writable `os.tmpdir()`. Tracks and kills only the child PID it
spawns. No real LLM, network, or push subscription required.

### manager-tools-smoke

Deterministic manager-tool driver for [Journey 12](PLAN.md#12-dashboard-workspaces-hubs-and-manager), without relying on a model to choose the tools.

**Location:** `tools/manual-test/manager-tools-smoke/manager-tools-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/manager-tools-smoke/manager-tools-smoke.mjs
```

**Inputs:** none by default (fresh `os.tmpdir()` sandbox; `MTMS_ROOT=<dir>`
reuses an existing fixture tree containing `<root>/alpha`, `<root>/beta` git
repos and an `<root>/omega` persona instead of fabricating one; the
`pimote_create_workspace` execution is then skipped — it would mutate the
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
`list_workspaces` rows while the response carries the canonical `managerRoot`
fact), and persisted manager sessions (list, ID-only open with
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
opens the server-resolved manifest and loads the effective Pi `AGENTS.md`.
The smoke checks the resolved path and content, exact save round-trip, manual
tag wrapping, and the close-discard flow (Cancel, Keep editing, Escape, and
Discard). Workspace-row `AGENTS.md` editing remains a separate path-based flow.

**Location:** `tools/manual-test/agents-md-editor-smoke/agents-md-editor-smoke.mjs`

**Invocation:**

```bash
npm run build
node tools/manual-test/agents-md-editor-smoke/agents-md-editor-smoke.mjs
# Keep the coherence screenshot outside the (auto-removed) sandbox:
AM_SHOT=/tmp/global-settings.png node tools/manual-test/agents-md-editor-smoke/agents-md-editor-smoke.mjs
```

**Inputs:** none (fresh `os.tmpdir()` sandbox with its own HOME + XDG dirs,
and a seeded `AGENTS.md`; `AM_SHOT=<path>`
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
dead entries. The rekey phase asserts that a disconnected holder follows the
shared session to its new ID and can reopen it.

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
and a non-zero exit on hard failure.

**Prerequisites:** workspaces built (`npm run build`), `agent-browser` on
`PATH`, `git` on `PATH`, writable `os.tmpdir()`. Tracks and kills only the
child PID it spawns. No real LLM, network, or push subscription required.

### subagents

Tests subagent cards across Pimote and my-pi with a scripted model. See the
[driver instructions](subagents/README.md) for setup and journeys.

### agent-browser

Install the `agent-browser` CLI on `PATH` to drive the browser journeys. Run `agent-browser --help` for commands to inspect controls, record screenshots, and check console output.

For the browser half of [Journey 8](PLAN.md#8-voice-call--bind-in-call-hangup), use a [voice-enabled server](../../docs/shipped/settings.md#native-config) and a browser that has permission to use a microphone. Run the desktop and mobile direct-call checks separately; the desktop call bar and the mobile gesture zone do not use the same controls.
