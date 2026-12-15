# Codemap

## Overview

Pimote combines a Node.js or Bun server, an Electrobun desktop host, a SvelteKit PWA and native Kotlin clients for working with remote pi sessions. Each session runs on its origin server, where multiple observers can share one `AgentSession` with independent replay cursors. The server embeds pi directly and exposes HTTP and WebSocket APIs; optional federation brings other origins into the same client view.

```mermaid
graph LR
  Tools[Development Tooling] --> Web[Web Client]
  Tools --> Android[Android Client]
  Tools --> Server
  Desktop --> Web
  Desktop --> Server
  Web --> Server
  Android --> Server
  Android <-->|verified browser and phone controls| Web
  Web --> Protocol
  Android -. mirrors .-> Protocol
  Server --> Federation
  Server --> Sessions
  Server --> Workspaces
  Server --> Protocol
  Server --> SDK
  Federation --> Workspaces
  Federation --> Sessions
  Sessions --> Federation
  Workspaces --> Federation
  Sessions --> Workspaces
  Server --> Delivery[Voice and Delivery]
  Sessions --> Delivery
  Sessions --> Protocol
  Sessions --> SDK
  Delivery --> Protocol
  Workspaces --> Protocol
  Workspaces --> SDK
  Protocol --> SDK
```

### Key Flows

**Open a session and reconnect.** The user's open-session set persists across devices. The observer and its replay position belong to one connection.

```mermaid
sequenceDiagram
  participant C as Web Client
  participant S as Server
  participant W as Workspaces
  participant R as Sessions
  C->>S: list_workspaces
  S->>W: Search or page a pinned order
  W-->>S: Rows, order token and wire epoch
  S-->>C: Listing window
  C->>S: open_session with session ID
  S->>R: Reuse live slot or reopen saved session
  S->>R: Attach observer and synchronize
  R-->>C: Snapshot, then live events
  S-->>C: Open response and profile updates
  C->>S: prompt
  S->>R: Dispatch to the session surface
  R-->>C: Stream events to each observer
  C->>S: open_session with lastCursor and lastReplayId
  S->>R: Check position against the live event buffer
  R-->>C: Replay missing events or resynchronize
```

**Record and review session changes.** A history records working trees, not who edited each file. Review compares recorded trees. For a quoted diff, the composer checks the latest recording and the quoted paths on disk before sending.

```mermaid
sequenceDiagram
  participant R as Sessions
  participant W as Workspaces
  participant S as Server
  participant C as Web Client
  R->>W: Resolve root checkout and direct Git members
  W-->>R: Workspace or task checkout scope
  R->>R: Establish baseline on first turn_start
  R->>R: Capture on root turn_end and awaited child boundaries
  R-->>S: History changed
  S-->>C: change_history_changed
  C->>S: get_change_history with selected checkouts
  S->>R: Read timeline, anchors and initial comparison
  R-->>S: Recorded points and changed files
  S-->>C: Review data and revision
  C->>S: get_change_patch for one file and range
  S->>R: Compare recorded file versions
  R-->>S: Patch
  S-->>C: Selected diff
  C->>S: get_change_history with known revision
  S->>R: Verify the recorded timeline prefix
  R-->>S: Appended points or replacement timeline
  S-->>C: Refresh review
```

## Modules

### Desktop

`desktop/launch.mjs` dispatches portable CLI invocations to bundled Bun or Electrobun. `main.ts` elects a primary desktop via `server/src/registry.ts`; `host.ts` serializes window and shutdown decisions, `native.ts` binds Electrobun, and `supervisor.ts` discovers a standalone server or supervises a local Bun subprocess over private IPC. The WebView uses the Web Client. `update.mjs` verifies signed release archives and selects staged releases when idle. `scripts/release.mjs` and `.github/workflows/publish-pimote.yml` publish the verified native archives and npm package; see `docs/releasing.md`.

**Files:** `desktop/**`, `.github/workflows/desktop.yml`, `.github/workflows/electrobun-preview.yml`
**Dependencies:** Server, Web Client

### Server

Starts Pimote and routes client requests to local services or a federation gateway.

**Responsibilities:** `bin/pimote.js` → `server/src/cli.ts` → `index.ts` startup and service wiring, HTTP and WebSocket upgrades (`server.ts`), command dispatch (`ws-handler.ts`), session-scoped `agent-browser` shells and separate `/ws/browser` streams (`browser/`), opt-in WebAuthn forwarding from the bundled Chromium extension to a dedicated approval origin (`browser/security-key/`), images, temporary composer uploads (`server-attachments.ts`) and file editing, live configuration and the global settings catalog (`global-settings.ts`, built-in file identities and local model choices), process-wide Pimote extension loading and reload (`pimote-extensions/`), theme resolution, watching and preferences (`theme-*.ts`), Web Push delivery and native invalidations (`push-notification.ts`, `push-infrastructure.ts`) and updates

`installation.ts` identifies distribution and runtime; `onboarding.ts` tracks first desktop setup and reads Manager model availability. `pimote-docs/` supplies Manager-only setup and update guidance. `index.ts` owns server lifetime and supervised IPC, `registry.ts` handles state leases and verified discovery, and `server-access.ts` guards HTTP and WebSocket upgrades for the embedded server.

**Dependencies:** Protocol for wire validation, SDK for global registrations, Workspaces and Sessions for local operations, Voice and Delivery for call control and HTTP routes, Federation for remote routing. User authentication belongs to the deployment.

**Files:**

- `bin/**`
- `server/src/{browser,pimote-extensions}/**`
- `server/browser-extension/**`
- `server/src/{cli,config,index,paths,server,version,ws-}*.ts`
- `server/src/{branding,builtin-themes,global-settings,theme-,update-check}*.ts`
- `server/src/{concurrency,file-edit,image-,push-,svg-script-policy}*.ts`
- `server/test-utils/**`

### Sessions

Manages persisted conversations, live pi runtimes and each user's session rotation.

**Responsibilities:** runtime lifecycle and observers (`session-manager.ts`, `session-slot.ts`), root and child commands (`session-surface.ts`), message delivery and background resume for local and federated roots (`session-message.ts`), replay, full resync and opt-in transcript windows (`session-resync.ts`, `transcript-*.ts`), shared chat kickoff and queue ownership, tree navigation and forks, usage and private recaps, provider login, extension UI and panels, subagent views, holds and independent team board subscriptions (`subagent-host.ts`), host extension contributions to independently loaded child runtimes (`session-manager.ts`, SDK subagent provider), presentation patches, session records and archive, Git capture and review (`session-change-history/`), shared work facts (`rotation-facts.ts`), per-user scheduling (`rotation.ts`, `user-profiles.ts`), per-subscription queue focus, automatic advancement and answering pending questions (`rotation-subscriptions.ts`)

**Dependencies:** Protocol for commands and events, SDK for activity guards and subagent providers, Workspaces for task admission and checkout scope, Federation for session addresses and Manager discovery, Voice and Delivery for built-in tools, Server for configuration, image storage and push. `session-change-history/extension.ts` connects root and child turn hooks to `recorder.ts`; children outside the root scope get separate checkout histories.

**Files:**

- `server/src/session-change-history/**`
- `server/src/{session-,rotation,user-profiles,subagent-,transcript-}*.ts`
- `server/src/{codemode-,event-buffer,message-,presentation-,queue-,recap-}*.ts`
- `server/src/{extension-ui-,file-references,login-,panel-,shared-,takeover}*.ts`
- `server/src/{pi-,sdk-}*.test.ts`
- `server/scripts/**`

### Workspaces

Discovers and curates primary workspaces, manages task checkouts and exposes them to the workspace tree and the Manager.

**Responsibilities:** sparse tree of folders and occurrences (`workspace-model/`), contributed sources and open hooks (`workspace-sources/`), cached discovery (`repo-index.ts`), canonical entries and curation (`workspace-registry.ts`), pinned listing windows, search and task history (`workspace-listing.ts`, `workspace-search.ts`, `task-index.ts`), repository, persona, hub and team creation, member manifests, Git identity checks, task isolation, archive and restore (`task-workspaces.ts`), completion declarations (`task-runtime.ts`), Manager persona seeding and orchestration tools shared with the Voice Interpreter (`manager/`), local requests and remote Manager delegation (`manager/ask-manager.ts`)

**Dependencies:** SDK for workspace sources, Protocol for workspace and task contracts, Sessions for summaries, delivery, holders and lifecycle checks, Federation for session addresses and shared Managers, Server for Manager service bindings. Manager sessions are ordinary persisted sessions at the manager root, excluded from discovery.

**Files:**

- `server/src/{manager,workspace-model,workspace-sources}/**`
- `server/src/{git-,hub-,repo-index,task-,workspace-}*.ts`

### Federation

Combines trusted origin servers into one effective context without copying sessions.

**Responsibilities:** authenticated peer links (`transport.ts`) and bidirectional streams (`streams.ts`), directed sharing, independent message routes and failover (`topology.ts`), origin names and observer-local aliases (`config.ts`, `names.ts`), agent dispatch (`control.ts`), call-scoped work queue watches, actions and history reads (`queue*.ts`, `../manager/queue-actions.ts`), Manager access filtering (`manager-privacy.ts`), origin-side user projection, per-tab watches and observer recovery, local and remote command routing (`gateway.ts`), merged workspace windows and rotation, stable public session IDs (`identity.ts`, `frames.ts`, `client-socket.ts`) and transcript projection before chunking, browser and content forwarding (`surfaces.ts`), route diagnostics for Settings

**Dependencies:** Server for native handlers and HTTP upgrades, Workspaces and Sessions for local contributions, Protocol for client envelopes. Apps, voice audio, global settings and provider login stay local. See [federation](docs/shipped/federation.md).

**Files:**

- `server/src/federation/**`

### Voice and Delivery

Adds voice, publishing and content delivery to pi sessions through built-in Pi extensions and their backing services.

**Responsibilities:** one voice call holder per session (`voice-orchestrator.ts`), private per-profile Voice Interpreter runtimes (`voice/interpreter.ts`), direct and hands-free calls (`voice/call-prompt.ts`), utterance steering and speech state machine (`voice/fsm/`), session-scoped static reports, one-shot downloads, durable Apps and Caddy reconciliation, tool schemas and results, shipped documentation index

**Dependencies:** Sessions for lifecycle, EventBus and JSON storage, Server for HTTP routes and configuration, Protocol for payloads. Clients negotiate WebRTC directly with speechmux via `speechmuxSignalUrl`; the Voice Interpreter uses Workspaces for orchestration tools, Sessions for live queue subscriptions and messaging, and Federation for remote queue entries. `voice/speechmux-client.ts` uses the separate `speechmuxLlmWsUrl`.

**Files:**

- `server/src/{apps,file-download,pimote-docs,static-host,voice}/**`
- `server/src/{tool-,voice-}*.ts`
- `docs/shipped/**`

### Protocol

Defines the TypeScript contract shared by the server and PWA, built separately from the published SDK.

**Responsibilities:** command, response and event types (`protocol.ts`), envelope and task validation, replay and transcript formats, rotation and task data, assistant-row usage, codemode call summaries, inline visuals, paired web themes and design token fallback graph

**Dependencies:** SDK for canonical workspace, panel, question and subagent types.

**Files:**

- `shared/**`
- `server/src/{design-tokens,protocol-validation}.test.ts`

### SDK

Publishes `@pimote/sdk` for process-wide Pimote extensions and session-scoped Pi extensions.

**Responsibilities:** global workspace source, settings and theme registrations, additional Pi extension path queries, archive and shutdown notifications, panel handles, activity polling, question contracts, subagent discovery, presenters, topology, leases, holds, optional team boards and child turn boundaries

**Dependencies:** pi coding-agent types only. The external `my-pi` provider implements the subagent contracts.

**Files:**

- `packages/sdk/**`

### Web Client

Provides the SvelteKit client for browsers, installed PWAs and Trusted Web Activities.

**Responsibilities:** shell and navigation (`routes/+layout.svelte`, `routes/AppShell.svelte`), standalone response reader (`routes/response/`, `lib/rich/response-window.ts`), reconnect and streamed state (`lib/stores/connection.svelte.ts`, `session-registry.svelte.ts`), resizable navigation and team pane (`desktop-panes.svelte.ts`, `DesktopSidePane.svelte`, `DesktopTeamPane.svelte`), session actions and mobile navigation (`SessionControls.svelte`, `SessionActions.svelte`, `mobile-session-navigation.ts`), desktop and mobile work queue (`ActiveSessionBar.svelte`, `DesktopQueue.svelte`, `RotationGroups.svelte`, `RotationPanel.svelte`), workspace tree (`RotationRail.svelte`, `WorkspacePane.svelte`), first-launch setup (`FirstLaunch.svelte`, `manager-request.ts`), client-only Manager draft (`ManagerDraft.svelte`, `lib/home/`), launcher and remote Manager destinations (`lib/launcher/`), tasks (`lib/workspaces/`), rotation and session routes, composer and transcript (`lib/components/InputBar.svelte`, `Message.svelte`), file staging and large pastes (`lib/draft-files.svelte.ts`, `lib/components/FileTray.svelte`), streaming Markdown and fenced visuals (`smd-renderer.ts`, `lib/rich/`), interactive recipes and local answer state (`lib/rich/interactive/`), extension editors and cards, inline reports (`InlineReport.svelte`), team boards and mentions (`TeamPane.svelte`, `team-boards.svelte.ts`), session subagent tree and controls (`AgentTree.svelte`, `SessionRotationControls.svelte`, `subagent-view-state.ts`, `SubagentDialogs.svelte`), Live overview (`RotationIdle.svelte`, `AgentTile.svelte`), timeline, patch and transcript review, diff quotes and freshness (`lib/change-history/`, `lib/rich/interactive/replies.ts`), shared browser input, security key requests and feedback (`lib/browser/`), browser and Android Voice Interpreter and direct session calls (`lib/stores/voice-call-controls.svelte.ts`, `voice-call.svelte.ts`), verified phone channel (`lib/phone.svelte.ts`), Apps, downloads, global settings (`GlobalSettingsDialog.svelte`, `lib/settings/` for the shared Pimote and Pi Configuration form, JSON editors, federation diagnostics, theme previews and profile preferences, `lib/stores/global-settings.svelte.ts` for per-file drafts), theme bootstrap and report bridge, service worker and notification reconciliation (`sw.ts`, `lib/notification-tray.ts`)

**Dependencies:** Protocol for shared types and guards, Server for WebSocket and HTTP APIs. `client/src/roundtrip/` exercises Sessions directly against the client stores with a scripted pi model.

**Files:**

- `client/**`

### Android Client

Opens the Web Client in a verified browser activity on Android, handles device notifications and calling, and syncs the selected server and profile to Android Auto and the Wear OS companion.

**Responsibilities:** shared profiles and wire types (`protocol/`), WebSocket reconnect, encrypted per-connection OAuth grants and cached profile palettes (`client/`), native phone and watch theme mapping (`ui/theme/`, `WatchTheme.kt`), bundled theme export (`tools/export-themes.mts`), phone navigation, Auth Tab callbacks and Wear selection sync (`app/`), scoped native HTTP and signaling clients (`net/`), shared phone selection (`settings/`, `ui/setup/`), browser verification, launch and origin-scoped phone controls (`app/TrustedBrowser.kt`, `PhoneBridge.kt`, `PhoneActionActivity.kt`, `PhoneCalls.kt`, `PhoneSettings.kt`), standalone origin probe (`twa-spike/`), native subscriptions, alert reconciliation, background recovery and watch actions (`notifications/`), Voice Interpreter calls, spoken search, rotation queue and redial (`car/`), on-demand accounts and Drive destination checks (`session/`), pinned call admission and remote controls (`telephony/`), screen-independent media lifetime (`call/CallController.kt`), watch selection and phone-backed access (`WatchSelection.kt`, `WatchAccess.kt`, `PhoneLink.kt`, `PhoneSelection.kt`), native watch alerts and phone handoff (`WatchAlerts.kt`), live notification validation (`SessionAlert.kt`), Tile and queue-count complication (`wear/`), foreground connection and Waiting/Done queue (`WatchModel.kt`, `Queue.kt`), windowed transcripts and session actions (`Sessions.kt`, `Wire.kt`), session details, Markdown, charts and image previews, Dockerized Gradle builds and device tools

**Dependencies:** Web Client served by Server, AndroidX Browser, UnifiedPush with embedded FCM, WorkManager, Wear Data Layer and Remote Interactions, hand-maintained Protocol subset, Jetpack Core-Telecom, Car App and speechmux WebRTC for calls, Wear Compose, Tiles and CommonMark for the watch. See [Android Auto](mobile/android/README.md#android-auto) and [Wear OS](mobile/android/README.md#wear-os).

**Files:**

- `mobile/android/**`

### Development Tooling

Builds, packages, installs and exercises Pimote across workspaces.

**Responsibilities:** npm builds and version synchronization, dependency patches, CI and releases, service installation, repository-local pi tools and prompts, manual smoke drivers and [journeys](tools/manual-test/PLAN.md), isolated [UX screenshot scenes](tools/manual-test/ux-shots/README.md), theme demos, audits and mockups

**Dependencies:** SDK, Protocol, Server and Web Client for the app build, Android Client for native targets, Voice and Delivery for smoke tests. Server uses the packaged `tools/theme-demo/index.html` as the Manager's demo template.

**Files:**

- `scripts/**`
- `tools/**`
- `patches/**`
- `docs/{audits,mocks}/**`
- `.pi/**`
- `.github/workflows/**`
- `.husky/**`
- `server/src/{packaging,test-ui-extension}.test.ts`
- `server/{vitest.config,test-setup}.ts`
- `*lint.config.*`
- `Makefile*`
- `package.json`
