# Codemap

## Overview

Pimote is a Node.js server and SvelteKit PWA for remote pi sessions, with Kotlin clients for phone calls, Android Auto and Wear OS. The server embeds pi `AgentSession`s, serves the clients over WebSocket, and records Git snapshots at root and managed-child turn boundaries. `shared/` defines the TypeScript wire protocol; `@pimote/sdk` lets extensions such as `my-pi` supply optional capabilities, while voice calls use an externally managed `speechmux` service.

```mermaid
graph LR
  Tools[Development Tooling] --> Web[Web Client]
  Tools --> Android[Android Client]
  Tools --> Server
  Web --> Server
  Android --> Server
  Web --> Protocol
  Android -. mirrors .-> Protocol
  Server --> Federation
  Server --> Sessions
  Server --> Workspaces
  Server --> Protocol
  Server --> SDK
  Federation --> Workspaces
  Federation --> Sessions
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

### Server

Starts Pimote and routes client requests to local services or a federation gateway.

**Responsibilities:** `bin/pimote.js` → `server/src/cli.ts` → `index.ts` startup and service wiring, HTTP and WebSocket upgrades (`server.ts`), command dispatch (`ws-handler.ts`), session-scoped `agent-browser` shells and separate `/ws/browser` streams (`browser/`), images and file editing, live configuration and the global settings catalog (`global-settings.ts`, built-in file identities and local model choices), process-wide Pimote extension loading and reload (`pimote-extensions/`), theme resolution, watching and preferences (`theme-*.ts`), web push and updates

**Dependencies:** Protocol for wire validation, SDK for global registrations, Workspaces and Sessions for local operations, Voice and Delivery for call control and HTTP routes, Federation for remote routing. Authentication belongs to the deployment.

**Files:**

- `bin/**`
- `server/src/{browser,pimote-extensions}/**`
- `server/src/{cli,config,index,paths,server,version,ws-}*.ts`
- `server/src/{branding,builtin-themes,global-settings,theme-,update-check}*.ts`
- `server/src/{concurrency,file-edit,image-,push-,svg-script-policy}*.ts`
- `server/test-utils/**`

### Sessions

Manages persisted conversations, live pi runtimes and each user's session rotation.

**Responsibilities:** runtime lifecycle and observers (`session-manager.ts`, `session-slot.ts`), root and child commands (`session-surface.ts`), messages between open roots (`session-message.ts`), replay, full resync and opt-in transcript windows (`session-resync.ts`, `transcript-*.ts`), shared chat kickoff and queue ownership, tree navigation and forks, usage and private recaps, provider login, extension UI and panels, subagent views, holds and independent team board subscriptions (`subagent-host.ts`), presentation patches, session records and archive, Git capture and review (`session-change-history/`), shared work facts (`rotation-facts.ts`) and per-user scheduling (`rotation.ts`, `user-profiles.ts`)

**Dependencies:** Protocol for commands and events, SDK for activity guards and subagent providers, Workspaces for task admission and checkout scope, Voice and Delivery for built-in tools, Server for configuration, image storage and push. `session-change-history/extension.ts` connects root and child turn hooks to `recorder.ts`; children outside the root scope get separate checkout histories.

**Files:**

- `server/src/session-change-history/**`
- `server/src/{session-,rotation,user-profiles,subagent-,transcript-}*.ts`
- `server/src/{codemode-,event-buffer,message-,presentation-,queue-,recap-}*.ts`
- `server/src/{extension-ui-,file-references,login-,panel-,shared-,takeover}*.ts`
- `server/src/{pi-,sdk-}*.test.ts`
- `server/scripts/**`

### Workspaces

Discovers and curates primary workspaces, manages task checkouts and exposes them to the workspace tree and the Manager.

**Responsibilities:** sparse tree of folders and occurrences (`workspace-model/`), contributed sources and open hooks (`workspace-sources/`), cached discovery (`repo-index.ts`), canonical entries and curation (`workspace-registry.ts`), pinned listing windows, search and task history (`workspace-listing.ts`, `workspace-search.ts`, `task-index.ts`), repository, persona, hub and team creation, member manifests, Git identity checks, task isolation, archive and restore (`task-workspaces.ts`), completion declarations (`task-runtime.ts`), Manager persona seeding and tools (`manager/`)

**Dependencies:** SDK for workspace sources, Protocol for workspace and task contracts, Sessions for summaries, holders and lifecycle checks, Server for Manager service bindings. Manager sessions are ordinary persisted sessions at the manager root, excluded from discovery.

**Files:**

- `server/src/{manager,workspace-model,workspace-sources}/**`
- `server/src/{git-,hub-,repo-index,task-,workspace-}*.ts`

### Federation

Combines trusted origin servers into one effective context without copying sessions.

**Responsibilities:** one route per origin (`topology.ts`), proxy headers and projected users, shared control links and per-tab watches, dedicated sockets on direct interaction (`observer.ts`), local and remote command routing (`gateway.ts`), merged workspace windows and rotation, ID and transcript projection before chunking, browser and content forwarding (`surfaces.ts`)

**Dependencies:** Server for native handlers and HTTP upgrades, Workspaces and Sessions for local contributions, Protocol for client envelopes. Apps, voice, global settings and provider login stay local. See [federation](docs/shipped/federation.md).

**Files:**

- `server/src/federation/**`

### Voice and Delivery

Adds voice, publishing and content delivery to pi sessions through built-in Pi extensions and their backing services.

**Responsibilities:** one voice call holder per session (`voice-orchestrator.ts`), utterance queue, car interpreter and speech state machine (`voice/fsm/`), session-scoped static reports, one-shot downloads, durable Apps and Caddy reconciliation, inline visual snapshots, tool schemas and results, shipped documentation index

**Dependencies:** Sessions for lifecycle, EventBus and JSON storage, Server for HTTP routes and configuration, Protocol for payloads. Clients negotiate WebRTC directly with speechmux via `speechmuxSignalUrl`; `voice/speechmux-client.ts` uses the separate `speechmuxLlmWsUrl`.

**Files:**

- `server/src/{apps,file-download,pimote-docs,static-host,voice}/**`
- `server/src/{inline-visual,tool-,voice-}*.ts`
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

Provides the installable SvelteKit PWA for desktop and mobile.

**Responsibilities:** shell and navigation (`routes/+layout.svelte`), reconnect and streamed state (`lib/stores/connection.svelte.ts`, `session-registry.svelte.ts`), resizable navigation and team pane (`desktop-panes.svelte.ts`, `DesktopSidePane.svelte`, `DesktopTeamPane.svelte`), session actions and mobile navigation (`SessionControls.svelte`, `SessionActions.svelte`, `mobile-session-navigation.ts`), desktop and mobile work queue (`ActiveSessionBar.svelte`, `DesktopQueue.svelte`, `RotationGroups.svelte`, `RotationPanel.svelte`), workspace tree (`RotationRail.svelte`, `WorkspacePane.svelte`), client-only Manager draft (`ManagerDraft.svelte`, `lib/home/`), launcher (`lib/launcher/`), tasks (`lib/workspaces/`), rotation and session routes, composer and transcript (`lib/components/InputBar.svelte`, `Message.svelte`), streaming Markdown and fenced visuals (`smd-renderer.ts`, `lib/rich/`), interactive recipes and local answer state (`lib/rich/interactive/`), extension editors and cards, inline reports (`InlineReport.svelte`), team boards and mentions (`TeamPane.svelte`, `team-boards.svelte.ts`), shared chat and Live overview subagent tree (`AgentTree.svelte`, `SubagentDialogs.svelte`, `RotationIdle.svelte`), timeline, patch and transcript review, diff quotes and freshness (`lib/change-history/`, `lib/rich/interactive/replies.ts`), shared browser input and feedback (`lib/browser/`), voice, Apps, downloads, global settings (`GlobalSettingsDialog.svelte`, `lib/settings/` for the shared Pimote and Pi Configuration form, JSON editors, theme previews and profile preferences, `lib/stores/global-settings.svelte.ts` for per-file drafts), theme bootstrap and report bridge, service worker and push

**Dependencies:** Protocol for shared types and guards, Server for WebSocket and HTTP APIs. `client/src/roundtrip/` exercises Sessions directly against the client stores with a scripted pi model.

**Files:**

- `client/**`

### Android Client

Native Kotlin phone and Wear OS applications. `mobile/android/protocol/` holds shared Kotlin wire types and profile normalization. `client/` provides WebSocket transport, reconnect utilities and Keystore encryption.

**Phone:** WebSocket sync of the user's open-session set and workspace listing, Android Auto voice search and redial, explicit phone Drive destination picker and optional launcher, Jetpack Telecom and WebRTC calls, Assistant App Actions, server and user settings, optional network credentials

Under `mobile/android/app/src/main/kotlin/com/pimote/android/`, `car/VoiceDirectory.kt` resolves spoken commands and builds suggestions. `car/CallPickerScreen.kt` renders the projected search template. `car/DriveSheet.kt` reviews a named session or workspace with identity checked by `session/DriveDestinations.kt`. `telephony/CallDialer.kt` and `telephony/PimoteConnection.kt` own call admission and remote controls across all entry points. `call/CallController.kt` binds voice mode and owns the media lifetime independently of the car screen. See [Android Auto](mobile/android/README.md#android-auto) for installation constraints and testing.

**Watch:** `mobile/android/wear/` owns [Wear OS](mobile/android/README.md#wear-os) sign-in, the Tile and queue-count complication. `WatchModel.kt` scopes the connection to foreground use. `Queue.kt` advances through Waiting and Done. `PrimaryAction.kt` and `WatchList.kt` bind Wear OS gestures to the edge button and scrolling. `Sessions.kt` maps windowed attachments, session metadata, referenced charts and actions over the ordered WebSocket stream in `Wire.kt`. `SessionDetails.kt` shows workspace, Git, cost and context. `Markdown.kt` parses replies into reading blocks for `WatchMessage.kt`; `WatchVisuals.kt` draws native charts and cards, and `WatchImage.kt` loads bounded image previews from the signed-in server.

**Dependencies:** Server's WebSocket API and the consumed Protocol subset mirrored by hand, Wear Compose, CommonMark, Tiles, RemoteAuthClient, Jetpack Core-Telecom, Car App, App Actions and WebRTC APIs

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
