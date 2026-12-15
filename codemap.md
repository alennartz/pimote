# Codemap

## Overview

Pimote is a Node/Bun server and SvelteKit PWA for Pi sessions, with an Electrobun desktop host and a Kotlin Android client for voice-first use. The server embeds pi `AgentSession`s, serves both clients over WebSocket, and records Git snapshots at root and managed-child turn boundaries. `shared/` defines the TypeScript wire protocol; `@pimote/sdk` lets extensions such as `my-pi` supply optional capabilities, while voice calls use an externally managed `speechmux` service.

```mermaid
graph LR
  Server --> Protocol
  Server --> SDK
  Server --> Agent_Extensions[Agent Extensions]
  Web_Client[Web Client] --> Server
  Desktop --> Web_Client
  Desktop --> Server
  Web_Client --> Protocol
  Android_Client[Android Client] --> Server
  Android_Client -.mirrors.-> Protocol
  Agent_Extensions --> Server
  Agent_Extensions --> Protocol
  Protocol --> SDK
  Development_Tooling[Development Tooling] --> Server
  Development_Tooling --> Web_Client
  Development_Tooling --> Agent_Extensions
  Development_Tooling --> SDK
  Development_Tooling --> Android_Client
```

### Key Flows

```mermaid
sequenceDiagram
  participant C1 as Web Client 1
  participant C2 as Web Client 2
  participant S as Server
  participant P as pi AgentSession

  C1->>S: open_session
  S-->>C1: replay and live events
  C2->>S: open_session
  S-->>C2: replay and live events
  C1->>S: prompt or UI response
  S->>P: command
  P-->>S: streamed events and UI requests
  S-->>C1: fan out events
  S-->>C2: fan out events
```

```mermaid
sequenceDiagram
  participant P as Root Pi session
  participant M as my-pi child provider
  participant S as Server
  participant G as Git checkout
  participant C as Web Client

  P->>S: first turn_start establishes root baseline
  P->>S: turn_end captures root scope after effects
  M->>S: awaited child boundary through SDK subscription
  S->>G: capture root, member or outside-child trees
  C->>S: open Git branch info
  S-->>C: recorded file counts and review target
  C->>S: open review with selected checkouts
  S-->>C: timeline, transcript anchors and baseline-to-latest file list
  C->>S: fetch selected patch or compare another range
  C->>S: refresh from known revision
  S-->>C: appended points, or full timeline if older points changed
```

## Modules

### Protocol

Defines the TypeScript wire contract for the server and web client, including the PWA theme catalog and selection protocol, plus session change history.

**Responsibilities:** commands, validation and typed responses, session and workspace contracts, codemode call summaries, Apps, private recaps, lifecycle and live events, replay and resync envelopes, chat delivery and presence, transcript, usage and image data, session-history listings, reads, comparisons, patches and transcript responses, history-change events, subagent cards and presentation patches, subagent views, topology, holds, team board directories, history pages and post events, extension UI, panels and downloads, voice, login, push, settings and update vocabulary, theme definitions, the design token fallback graph and resolved catalogs, catalog revision events and profile selection

**Dependencies:** SDK for canonical subagent, panel, question and workspace types. Android mirrors its consumed wire subset by hand and skips unknown event types.

**Files:**

- `shared/**`

### Desktop

`desktop/launch.mjs` dispatches portable CLI invocations to bundled Bun or Electrobun. `main.ts` elects a primary desktop via `server/src/registry.ts`; `host.ts` serializes window and shutdown decisions, `native.ts` binds Electrobun, and `supervisor.ts` discovers a standalone server or supervises a local Bun subprocess over private IPC. The WebView uses the Web Client. `update.mjs` verifies signed release archives and selects staged releases when idle. `scripts/release.mjs` and `.github/workflows/publish-pimote.yml` publish the verified native archives and npm package; see `docs/releasing.md`.

**Files:** `desktop/**`, `.github/workflows/desktop.yml`, `.github/workflows/electrobun-preview.yml`
**Dependencies:** Server, Web Client

### Server

Hosts pi `AgentSession` instances and exposes the HTTP and WebSocket API, including theme catalog and preference services.

**Responsibilities:** CLI and startup, validated runtime configuration, Pimote extension host and Settings catalog, HTTP/PWA and WebSocket APIs, pi session lifecycle and wire projection, observer delivery and replay/resync, shared chat kickoff, typing timeouts, manual holds and durable attribution, subagent card annotation through provider presenters, subagent topology hosting, child views and holds, root-scoped team board discovery, paged reads, guarded human posts and live replay, workspace discovery/indexing/listing/curation, tracked hub manifests, guarded task worktrees, archive and restore, manager tools, session records and metadata, root, hub-member and outside-checkout history capture, retention and per-root cleanup, trusted child-to-history routing, recorded-tree comparisons, read-only transcript anchors and history notifications, image/file delivery, provider login, web push and update checks, built-in/extension/user theme catalog validation and resolution, token graph resolution, theme source watching and revision notifications, theme normalization tooling, live default configuration and per-user theme persistence

`bin/pimote.js` delegates to `server/src/cli.ts`. `installation.ts` identifies distribution and runtime; `onboarding.ts` tracks first desktop setup and reads Manager model availability. `pimote-docs/` supplies Manager-only setup and update guidance. `index.ts` owns server lifetime and supervised IPC, `registry.ts` handles state leases and verified discovery, `server-access.ts` guards HTTP and upgrades, `server.ts` handles HTTP and upgrades, `ws-handler.ts` dispatches commands, and `session-manager.ts` binds pi runtimes to session slots. `subagent-host.ts` discovers teams through the session's provider; board events do not require an open child view. `session-change-history/extension.ts` binds root hooks and awaited child boundaries to the recorder, which owns Git capture.

`server/src/rotation-facts.ts` tracks durable work state and completion evidence; `rotation.ts` combines it with profile scheduling, dispatch receipts and shared archive countdowns. `rotation-cleanup.ts` revalidates archive scope and coordinates session retirement with task cleanup.

`server/src/task-workspaces.ts` owns task records and lifecycle. `task-git.ts` verifies checkout identity and cleanup; `hub-manifest.ts` versions membership. `task-sessions.ts` controls session admission and instructions. `workspace-listing.ts` feeds cached session summaries to `task-index.ts` for paged cross-primary task history and `workspace-search.ts` ranks matches. `user-profiles.ts` supplies distinct open-session counts and holders per checkout.

`server/src/workspace-model/` retains navigation folders and workspace occurrences. `server/src/workspace-sources/tree.ts` validates nested source entries. `RepoIndex.tree()` caches both hierarchies. `list_workspace_parents` and creation commands use only the navigation folders.

`server/src/transcript-history.ts` selects native branch windows and resolves entry content and chat action targets. `transcript-light.ts` builds previews; `transcript-event.ts` adapts live and replayed events for windowed observers. `session-surface.ts` and `session-resync.ts` coordinate both attachment modes. See [windowed transcripts](docs/windowed-transcripts.md).

`server/src/recap-transcript.ts` selects conversation entries for private recaps. `server/src/session-recap.ts` tracks participation anchors, resolves recap progress on the active branch and requests a tool-free completion. User profiles store progress, not recap text.

`pimote-extensions/` loads process-global extensions separately from pi session extensions. The server owns the voice orchestrator and shared JSON store that connect session extensions to server lifecycle and persistence. Deployment supplies client access control.

**Dependencies:** Protocol for wire types, SDK for workspace and extension contracts, Agent Extensions for per-session features

**Files:**

- `bin/**`
- `server/src/*.ts`
- `server/scripts/*.ts`
- `server/test-utils/**`
- `server/src/workspace-model/**`
- `server/src/manager/**`
- `server/src/workspace-sources/**`
- `server/src/pimote-extensions/**`
- `server/src/session-change-history/**`

### Agent Extensions

Built-in pi session extensions for voice, publishing, one-shot downloads and documentation discovery.

**Responsibilities:** voice state machine, utterance queue and speech bridge, opt-in car interpreter prompts, spoken hangup and guarded call release, static-host publishing, durable global Apps catalog and Caddy reconciliation, file-download offers, extension prompts including the shipped Pimote and SDK documentation index, panel and EventBus integration

Voice requires both `voice.speechmuxSignalUrl` and `voice.speechmuxLlmWsUrl`. Web and Android clients negotiate WebRTC directly with speechmux via the signal endpoint; `server/src/voice/speechmux-client.ts` exchanges utterances and speech commands over the separate LLM WebSocket. The interpreter prompt directs coding work to `my-pi`'s `subagent` tool.

**Dependencies:** Server for session lifecycle, EventBus and HTTP integration, Protocol for wire payloads, pi SDK extension APIs

**Files:**

- `server/src/voice/**`
- `server/src/static-host/**`
- `server/src/apps/**`
- `server/src/pimote-docs/**`
- `server/src/file-download/**`
- `docs/shipped/**`

### Web Client

Installable SvelteKit PWA for browsing, controlling and rendering remote pi sessions.

**Responsibilities:** WebSocket connection and session registry, transcript streaming and resync, root and child views, subagent cards and presentation patches, desktop side pane and mobile Session pane, subagent inspection and holds, team board selection, live posts, history, unread counts and mentions, mobile conversations, files and run settings, root, member and outside-checkout history review, repository filters, branch-info and saved/archived entry points, compact stats, timelines, patches and detached transcripts, composer delivery modes, typing presence and shared countdown, dashboard, Apps catalog, private recaps and manager workflows, workspace creation with scanned parent selection, global launcher and keyboard shortcuts, settings and file editors, conversation and tree navigation, cost and usage views, extension UI and panels, voice calls, downloads and push, provider login, PWA updates and offline behavior, paired UI/editor/terminal palettes, Appearance preview/save/cancel and user-scoped theme cache, early theme bootstrap and static-report bridge

`client/src/routes/+layout.svelte` hosts the shared shell and dialogs. `FirstLaunch.svelte` connects the global provider login flow to the shared `manager-request.ts` action. `client/src/lib/stores/connection.svelte.ts` manages the socket; `session-registry.svelte.ts` reconciles streamed state. `rotation.svelte.ts` drives personal navigation across the session routes and the caught-up view. `RotationRail` and `ActiveSessionBar` expose the queue on Home as well as session routes. Home is passive; Live overview shows working agents. `voice-call.svelte.ts` coordinates call state with browser media and signalling adapters in `voice-call-seams.ts`.

`client/src/routes/sessions/[sessionId]/+page.svelte` centers the desktop draft composer and docks it below the conversation once work starts. `StatusBar.svelte` hosts session identity, rotation controls, cost and Git preview; `InputBar.svelte` owns message delivery and the desktop model, thinking and usage controls. `ComposerTools.svelte` opens attachment, file and command pickers. `RotationParking.svelte` selects session and task dependencies on both desktop and mobile.

`Message.svelte` routes transcript blocks. `ToolCall.svelte` and `CodemodeCallList.svelte` share `ToolCallBody.svelte` for top-level and nested previews, with shared preview limits owned by `CollapsibleText.svelte`. `SubagentContent.svelte` presents delegation, usage and board activity. `InlineSelect.svelte` handles live questions and `QuestionResult.svelte` displays their outcomes.

`client/src/lib/components/Dashboard.svelte` combines inline Home search, Manager submission, Apps and the virtualized primary directory. `client/src/lib/workspaces/` owns the task list, cleanup, creation and checkout pickers. `client/src/lib/launcher/` and `GlobalLauncher.svelte` own Mod+K search, selection and scoped actions. `client/src/lib/home/` shares the menu, activity summary and navigation targets.

`client/src/lib/components/Panel.svelte` renders the desktop panels and mobile Session pane content. In the same directory, `MobileSessionPane.svelte` presents the mobile view, `SessionPaneSettings.svelte` renders its run settings and details, and `DesktopSidePane.svelte` provides the resizable desktop container. `client/src/lib/mobile-session-navigation.ts` owns the mobile pane's URL and history transitions. `mobile-session-router.ts` connects them to SvelteKit and the panel store.

`client/src/lib/stores/team-boards.svelte.ts` reconciles each root's board directory, read positions and active history with live and replayed posts. `BoardPane.svelte` and `BoardThread.svelte` in `client/src/lib/components/` share the team picker, history and composer between desktop and mobile.

`client/src/lib/smd-renderer.ts` streams Markdown into `TextBlock.svelte`. Assistant answers opt into `client/src/lib/rich/` for fenced visuals, diagrams and patch views. `shared/src/inline-visual.ts` validates charts and metric cards; `server/src/inline-visual*.ts` snapshots tool data for direct display or later chart references.

`client/src/lib/change-history/` owns the snapshot review workspace, searchable changed-file tree, compact mobile file picker and Diff/Files tabs, split/unified numbered patch rendering, timeline and transcript navigation. The desktop workspace shows the timeline with the full-session diff and wraps patch lines to fit each column. The review route owns its mobile header instead of the shared session header. `review.svelte.ts` reconciles the selected file and patch across interactive comparisons and atomic refreshes. `patch.ts` parses and aligns unified patch hunks.

`client/src/lib/components/ui/scroll-area/` owns visible horizontal scrollbars. Its Bits UI viewport keeps scrollbar visibility out of layout. Use `pan-x` for touch panning without a visible track.

**Dependencies:** Protocol for wire types, Server's HTTP and WebSocket API

**Files:**

- `client/src/**`
- `client/static/**`

### SDK

Published `@pimote/sdk` package for session and process-global extensions.

**Responsibilities:** panel card types and handles, background-activity polling, subagent provider and presenter, topology, lease, hold, optional team board and awaited child-turn boundary contracts with runtime identity and persisted anchors, workspace-source types for repos, hubs and navigation folders, question selection and transcript types, process-global Pimote extension context for workspace sources, settings and theme-file registration, extra Pi extension path query for a working directory, archive and shutdown notifications

**Dependencies:** pi coding-agent SDK types. The sibling `my-pi` provider implements the team board and child-turn contracts.

**Files:**

- `packages/sdk/**`

### Android Client

Native Kotlin client for voice-first access and Android Auto.

**Responsibilities:** WebSocket sync of the user's open-session set and workspace listing, Android Auto voice search and redial, explicit phone Drive destination picker and optional launcher, Jetpack Telecom and WebRTC calls, Assistant App Actions, server and user settings, optional network credentials

Under `mobile/android/app/src/main/kotlin/com/pimote/android/`, `car/VoiceDirectory.kt` resolves spoken commands and builds suggestions. `car/CallPickerScreen.kt` renders the projected search template. `car/DriveSheet.kt` reviews a named session or workspace with identity checked by `session/DriveDestinations.kt`. `telephony/CallDialer.kt` and `telephony/PimoteConnection.kt` own call admission and remote controls across all entry points. `call/CallController.kt` binds voice mode and owns the media lifetime independently of the car screen. See [Android Auto](mobile/android/README.md#android-auto) for installation constraints and testing.

**Dependencies:** Server's WebSocket API and the consumed Protocol subset mirrored by hand, Jetpack Core-Telecom, Car App, App Actions and WebRTC APIs

**Files:**

- `mobile/android/**`

### Development Tooling

Builds, packages, tests, installs and manually exercises Pimote's npm and Android workspaces.

**Responsibilities:** npm build/package/release and dependency-patch workflows, install and service scripts, test configuration, manual browser/API smoke drivers including the client-themes Appearance and static-report bridge smoke and the cross-repository subagents smoke, persistent user journeys and feature map, Docker-based Android builds and device tools

The [UX screenshot runner](tools/manual-test/ux-shots/README.md) drives the real PWA with `agent-browser` against an isolated loopback server. Built-in and custom `.mjs` scenes pass my-pi directives to `mock/mock` through `turn(prompt, directives)`. Scenes can seed fixtures, drive browser interactions, and capture PNGs at named checkpoints. The permanent [manual-test plan](tools/manual-test/PLAN.md) and [feature map](tools/manual-test/featuremap.md) track Journey 16, **Review session changes**.

**Dependencies:** Server, Web Client, Agent Extensions, SDK and Android Client

**Files:**

- `docs/{audits,mocks}/**`
- `scripts/**`
- `tools/**`
- `.pi/**`
- `.github/workflows/**`
- `.husky/**`
- `patches/**`
- `client/*.config.ts`
- `*lint.config.*`
- `Makefile`
- `package.json`
- `server/vitest.config.ts`
- `server/test-setup.ts`
