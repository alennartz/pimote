# Codemap

## Overview

Pimote combines a Node.js server, a SvelteKit PWA and native Kotlin clients. Each conversation runs on its origin server, where participants share a coding conversation, an Agent’s direct chat or a Team board. The server embeds Pi, loads external harness adapters through the SDK and exposes HTTP and WebSocket APIs; federation brings other origins into the same client view.

```mermaid
graph LR
  Tools[Development Tooling] --> Web[Web Client]
  Tools --> Android[Android Client]
  Tools --> Server
  Web --> Server
  Android --> Server
  Android <-->|verified browser and phone controls| Web
  Web --> Protocol
  Android -. mirrors .-> Protocol
  Server --> Federation
  Server --> Conversations
  Server --> Queue[Work Queue]
  Queue --> SDK
  Queue --> Conversations
  Queue --> Protocol
  Queue --> Workspaces
  Federation --> Queue
  Workspaces --> Queue
  Server --> Workspaces
  Server --> Protocol
  Server --> SDK
  Federation --> Workspaces
  Federation --> Conversations
  Conversations --> Federation
  Workspaces --> Federation
  Conversations --> Workspaces
  Server --> Delivery[Voice and Delivery]
  Conversations --> Delivery
  Conversations --> Protocol
  Conversations --> SDK
  Delivery --> Protocol
  Workspaces --> Protocol
  Workspaces --> SDK
  Protocol --> SDK
  Adapters[External Harness Adapters] --> SDK
```

### Key Flows

**Open a conversation and reconnect.** The user's open-conversation set persists across devices. The observer and its replay position belong to one connection.

```mermaid
sequenceDiagram
  participant C as Web Client
  participant S as Server
  participant W as Workspaces
  participant R as Conversations
  C->>S: list_workspaces
  S->>W: Search or page a pinned order
  W-->>S: Rows, order token and wire epoch
  S-->>C: Listing window
  C->>S: open_conversation with conversation ID
  S->>R: Reuse live slot or reopen saved conversation
  S->>R: Attach observer and synchronize
  R-->>C: Snapshot, then live events
  S-->>C: Open response and profile updates
  C->>S: prompt
  S->>R: Dispatch to the conversation surface
  R-->>C: Stream events to each observer
  C->>S: open_conversation with lastCursor and lastReplayId
  S->>R: Check position against the live event buffer
  R-->>C: Replay missing events or resynchronize
```

**Record and review conversation changes.** A history records working trees, not who edited each file. Review compares recorded trees. For a quoted diff, the composer checks the latest recording and the quoted paths on disk before sending.

```mermaid
sequenceDiagram
  participant R as Conversations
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

**Responsibilities:** `bin/pimote.js` → `server/src/cli.ts` → `index.ts` startup and service wiring, HTTP and WebSocket upgrades (`server.ts`), command dispatch (`ws-handler.ts`), conversation-scoped `agent-browser` shells and separate `/ws/browser` streams (`browser/`), opt-in WebAuthn forwarding from the bundled Chromium extension to a dedicated approval origin (`browser/security-key/`), images, temporary composer uploads (`server-attachments.ts`) and file editing, live configuration and the global settings catalog (`global-settings.ts`, built-in file identities, hoisted `defaultModel` and local model choices), process-wide Pimote extension loading and reload (`pimote-extensions/`), theme resolution, watching and preferences (`theme-*.ts`), Web Push delivery and native invalidations (`push-notification.ts`, `push-infrastructure.ts`) and updates

**Dependencies:** Protocol for wire validation, SDK for global registrations, Workspaces, Conversations and Work Queue for local operations, Voice and Delivery for call control and HTTP routes, Federation for remote routing. User authentication belongs to the deployment.

**Files:**

- `bin/**`
- `server/src/{browser,pimote-extensions}/**`
- `server/browser-extension/**`
- `server/src/{cli,config,index,paths,server,version,ws-}*.ts`
- `server/src/{branding,builtin-themes,global-settings,theme-,update-check}*.ts`
- `server/src/{concurrency,file-edit,image-,push-,svg-script-policy}*.ts`
- `server/test-utils/**`

### Conversations

Manages persistent Agents, Team boards, coding conversations and their Pi or external harness runtimes.

`ConversationStore` (`conversation-store.ts`) persists multi-harness conversation trees across backend sessions, while `ConversationOrchestrator` (`conversation-orchestrator.ts`) coordinates harness switches, unified `/compact`, and `/handoff` distillation (`conversation-distill.ts`). `HarnessModelCatalog` (`harness-model-catalog.ts`) aggregates live Pi and cached external harness models. `conversation-catalog.ts` combines saved conversations and live drafts for Manager, tasks and WebSocket listings. `conversation-features.ts` describes the harness catalog. `external-conversations.ts` manages external runtimes and persisted display history, while `external-conversation-surface.ts` translates validated commands. Both paths share conversation synchronization, archive admission, workspace activity and search projections. External chat uses `external-chat-kickoff.ts`, `external-staged-context.ts` and `follow-up-queue.ts`.

**Responsibilities:** runtime lifecycle and observers (`conversation-manager.ts`, `conversation-slot.ts`), root and child commands (`conversation-surface.ts`), message delivery and background resume for local and federated roots (`conversation-message.ts`), replay, full resync and opt-in transcript windows (`conversation-resync.ts`, `transcript-*.ts`), shared chat kickoff and queued message ownership, participant and affinity lookup, mention routing and opening addressed conversations, Team membership and board history, tree navigation and forks, usage and private recaps, provider login, extension UI and panels, subagent views, holds and independent my-pi subagent board subscriptions (`subagent-host.ts`), host extension contributions to independently loaded child runtimes (`conversation-manager.ts`, SDK subagent provider), presentation patches, conversation records and runtime-free archive reads (`archived-conversation.ts`), Git capture and review (`conversation-change-history/`)

**Dependencies:** Protocol for commands and events, SDK for activity guards and subagent providers, Workspaces for task admission and checkout scope, Federation for conversation addresses and Manager discovery, Voice and Delivery for built-in tools, Server for configuration, image storage and push. `conversation-change-history/extension.ts` connects root and child turn hooks to `recorder.ts`; children outside the root scope get separate checkout histories.

**Files:**

- `server/src/agents/**` — optional memory per Agent home, direct and guest contexts, guest run tracking, SVG icon validation, shared defaults and per-Agent overrides (`settings.ts`, `config.ts`), persistent direct chat selections, request completion, native extensions, transcript paging, events and conversation activity
- `server/src/conversations/**` — mention dispatch and public Live exchanges (`router.ts`), directory, icon revisions and affinity (`directory.ts`), Team board views, SQLite rosters, posts, invitations and delivery cursors (`records.ts`), guest inspection
- `server/src/conversation-change-history/**`
- `server/src/{conversation-,archived-conversation,harness-model-}*.ts`
- `server/src/{session-file,subagent-,transcript-,external-,follow-up-}*.ts`
- `server/src/{codemode-,event-buffer,message-,presentation-,queue-,recap-}*.ts`
- `server/src/{extension-ui-,file-references,login-,panel-,shared-,takeover}*.ts`
- `server/src/{pi-,sdk-}*.test.ts`
- `server/scripts/**`

### Work Queue

Builds each user’s queue from open conversations and work pulled from the shared backlog.

**Responsibilities:** shared work item state and parking, backlog persistence and source event delivery (`work-queue/backlog.ts`), personal membership and locks, automatic advancement, scheduled follow-ups, subscription focus and pending question answers

**Dependencies:** Conversations for live activity and message delivery, Protocol for the shared queue contract, SDK for work item sources, Workspaces for task status and archive conditions.

**Files:**

- `server/src/work-queue/**`
- `server/src/{rotation,user-profiles}*.ts`
- `shared/src/work-queue.ts`

### Workspaces

Discovers and curates primary workspaces, manages task checkouts and exposes them to the workspace tree and the Manager.

**Responsibilities:** sparse tree of folders and occurrences (`workspace-model/`), contributed sources and open hooks (`workspace-sources/`), cached discovery (`repo-index.ts`), canonical entries and curation (`workspace-registry.ts`), pinned listing windows, search, task and archive history (`workspace-listing.ts`, `workspace-search.ts`, `task-index.ts`, `archive-index.ts`), repository, Agent home and code hub creation, member manifests, Git identity checks, task isolation, archive and restore (`task-workspaces.ts`), completion declarations (`task-runtime.ts`), Manager Agent seeding, orchestration tools and queue monitoring (`manager/`), local requests and remote Manager delegation (`manager/ask-manager.ts`)

**Dependencies:** SDK for workspace sources, Protocol for workspace and task contracts, Conversations for summaries, delivery, holders and lifecycle checks, Work Queue for Manager subscriptions, Federation for conversation addresses, remote queue entries and shared Managers, Server for Manager service bindings. Manager is a persistent Agent at the canonical manager root, excluded from discovery.

**Files:**

- `server/src/{manager,workspace-model,workspace-sources}/**`
- `server/src/{archive-index,git-,hub-,repo-index,task-,workspace-}*.ts`

### Federation

Combines trusted origin servers into one effective context without copying conversations.

**Responsibilities:** authenticated peer links (`transport.ts`) and bidirectional streams (`streams.ts`), directed sharing, independent message routes and failover (`topology.ts`), origin names and observer-local aliases (`config.ts`, `names.ts`), agent dispatch (`control.ts`), subscription-scoped work queue watches, actions and history reads (`queue*.ts`, `../manager/queue-actions.ts`), Manager access filtering (`manager-privacy.ts`), origin-side user projection, per-tab watches and observer recovery, local and remote command routing (`gateway.ts`), merged workspace windows and work queue, stable public conversation IDs (`identity.ts`, `frames.ts`, `client-socket.ts`) and transcript projection before chunking, browser and content forwarding (`surfaces.ts`), route diagnostics for Settings

**Dependencies:** Server for native handlers and HTTP upgrades, Workspaces, Conversations and Work Queue for local contributions, Protocol for client envelopes. Apps, voice audio, global settings and provider login stay local. See [federation](docs/shipped/federation.md).

**Files:**

- `server/src/federation/**`

### Voice and Delivery

Adds voice to Pi coding conversations and Agent chats. Pi extensions and conversation-scoped MCP grants for external harnesses expose the same Apps, report and download tools.

**Responsibilities:** one voice call holder per conversation (`voice-orchestrator.ts`), resident call control (`voice/index.ts`), Pi and Agent adapters (`voice/pi-resident.ts`, `agents/voice.ts`), streamed replies and interruption handling (`voice/speech-stream.ts`), conversation-scoped static reports, one-shot downloads, durable Apps and Caddy reconciliation, tool schemas and results, shipped documentation index

**Dependencies:** Conversations for lifecycle, EventBus and JSON storage, Server for HTTP routes and configuration, Protocol for payloads. Clients negotiate WebRTC directly with speechmux via `speechmuxSignalUrl`. `voice/speechmux-client.ts` uses the separate `speechmuxLlmWsUrl`.

**Files:**

- `server/src/{apps,file-download,pimote-docs,static-host,voice}/**`
- `server/src/{tool-,voice-,pimote-mcp,pimote-delivery-}*.ts`
- `docs/shipped/**`

### Protocol

Defines the TypeScript contract shared by the server and PWA, built separately from the published SDK.

**Responsibilities:** command, response and event types (`protocol.ts`), envelope and task validation, replay and transcript formats, work queue and task data, conversation membership and shared mention parsing (`conversations.ts`), assistant-row usage, codemode call summaries, inline visuals, paired web themes and design token fallback graph

**Dependencies:** SDK for canonical workspace, panel, question and subagent types.

**Files:**

- `shared/**`
- `server/src/{design-tokens,protocol-validation}.test.ts`

### SDK

Publishes `@pimote/sdk` for process-wide Pimote extensions and session-scoped Pi extensions.

**Responsibilities:** external harness registration, runtime events, settings, questions and permission requests, global workspace and work item sources, settings and theme registrations, additional Pi extension path queries, archive and shutdown notifications, panel handles, activity polling, question contracts, subagent discovery, presenters, topology, leases, holds, optional subagent boards and child turn boundaries

**Dependencies:** pi coding-agent types only. The external `my-pi` provider implements the subagent contracts.

**Files:**

- `packages/sdk/**`

### External Harness Adapters

Connect external runtimes to Pimote coding conversations. The harness owns the backend session context; Pimote owns display history, observation and MCP grants.

**Responsibilities:** launch and authentication, external session IDs and resume, prompt and event translation, settings discovery, native compaction and slash commands, harness icons and model catalogs, tool permissions and questions

**Dependencies:** SDK (`@pimote/sdk/pimote`) for registration and backend session contracts, ACP for Antigravity, Anthropic’s native Agent SDK and bundled CLI for Claude Agent

**Files:**

- `adapters/acp/**` (ACP v1 transport, prompt capabilities, slash-command discovery, model and thinking settings, context usage, and tool events)
- `adapters/antigravity/**` (Antigravity executable selection and sign-in policy)
- `adapters/claude/**` (Claude Agent extension, SDK worker using service-account Claude Code authentication and configuration by default or an isolated API key file and private home, conversation reservations, permissions, commands and skills, events, model and effort controls, offline CLI tests)

### Web Client

Provides the SvelteKit client for browsers, installed PWAs and Trusted Web Activities.

**Responsibilities:** shell and navigation (`routes/+layout.svelte`, `routes/AppShell.svelte`), standalone response reader (`routes/response/`, `lib/rich/response-window.ts`), reconnect and streamed state (`lib/stores/connection.svelte.ts`, `conversation-registry.svelte.ts`), resizable navigation and team pane (`desktop-panes.svelte.ts`, `DesktopSidePane.svelte`, `DesktopTeamPane.svelte`), conversation actions and mobile navigation (`ConversationControls.svelte`, `ConversationActions.svelte`, `mobile-conversation-navigation.ts`), desktop and mobile work queue (`work-queue.ts`, `BacklogDialog.svelte`, `ActiveConversationBar.svelte`, `DesktopQueue.svelte`, `RotationGroups.svelte`, `RotationPanel.svelte`), workspace tree (`RotationRail.svelte`, `WorkspacePane.svelte`), Agent settings, Team directory, roster and affinity editing (`lib/agents/`, `lib/stores/conversation-directory.svelte.ts`), client-only Manager draft (`ManagerDraft.svelte`, `lib/home/`), launcher and remote Manager destinations (`lib/launcher/`), tasks (`lib/workspaces/`), work queue and conversation routes (`routes/conversations/`), harness capabilities and composer policy (`lib/conversation-harness.ts`, `lib/composer-policy.ts`), flattened cross-harness model selection, harness switching and handoff dialogs (`UnifiedModelPicker.svelte`, `SwitchHarnessDialog.svelte`, `HandoffDialog.svelte`), composer and transcript (`lib/components/InputBar.svelte`, `Message.svelte`), file staging and large pastes (`lib/draft-files.svelte.ts`, `lib/components/FileTray.svelte`), streaming Markdown and fenced visuals (`smd-renderer.ts`, `lib/rich/`), interactive recipes and local answer state (`lib/rich/interactive/`), extension editors and cards, inline reports (`InlineReport.svelte`), my-pi subagent boards and mentions (`TeamPane.svelte`, `team-boards.svelte.ts`), conversation subagent tree and controls (`AgentTree.svelte`, `ConversationRotationControls.svelte`, `subagent-view-state.ts`, `SubagentDialogs.svelte`), Live overview and guest playback (`RotationIdle.svelte`, `AgentTile.svelte`, `RoamingGuests.svelte`, `live-visits.svelte.ts`), timeline, patch and transcript review, diff quotes and freshness (`lib/change-history/`, `lib/rich/interactive/replies.ts`), shared browser input, security key requests and feedback (`lib/browser/`), browser and Android work queue and direct calls (`lib/stores/voice-call-controls.svelte.ts`, `voice-call.svelte.ts`), verified phone channel (`lib/phone.svelte.ts`), Apps, downloads, global settings (`GlobalSettingsDialog.svelte`, `lib/settings/` for the shared Pimote and Pi Configuration form including hoisted `defaultModel`, JSON editors, federation diagnostics, theme previews and profile preferences, `lib/stores/global-settings.svelte.ts` for per-file drafts), theme bootstrap and report bridge, service worker and notification reconciliation (`sw.ts`, `lib/notification-tray.ts`)

**Dependencies:** Protocol for shared types and guards, Server for WebSocket and HTTP APIs. `client/src/roundtrip/` exercises Conversations directly against the client stores with a scripted pi model.

**Files:**

- `client/**`

### Android Client

Opens the Web Client in a verified browser activity on Android, handles device notifications and calling, and syncs the selected server and profile to Android Auto and the Wear OS companion.

**Responsibilities:** shared profiles and wire types (`protocol/`), WebSocket reconnect, encrypted per-connection OAuth grants and cached profile palettes (`client/`), native phone and watch theme mapping (`ui/theme/`, `WatchTheme.kt`), bundled theme export (`tools/export-themes.mts`), phone navigation, Auth Tab callbacks and Wear selection sync (`app/`), scoped native HTTP and signaling clients (`net/`), shared phone selection (`settings/`, `ui/setup/`), browser verification, launch and origin-scoped phone controls (`app/TrustedBrowser.kt`, `PhoneBridge.kt`, `PhoneActionActivity.kt`, `PhoneCalls.kt`, `PhoneSettings.kt`), standalone origin probe (`twa-spike/`), native subscriptions, alert reconciliation, background recovery and watch actions (`notifications/`), work queue and direct calls, spoken search and redial (`car/`), on-demand accounts and Drive destination checks (`conversation/`), pinned call admission and remote controls (`telephony/`), screen-independent media lifetime (`call/CallController.kt`), watch selection and phone-backed access (`WatchSelection.kt`, `WatchAccess.kt`, `PhoneLink.kt`, `PhoneSelection.kt`), native watch alerts and phone handoff (`WatchAlerts.kt`), live notification validation (`ConversationAlert.kt`), Tile and queue-count complication (`wear/`), foreground connection and Blocked/Done queue (`WatchModel.kt`, `Queue.kt`), windowed transcripts and conversation actions (`Conversations.kt`, `Wire.kt`), conversation details, Markdown, charts and image previews, Dockerized Gradle builds and device tools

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
