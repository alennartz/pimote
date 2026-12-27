# Pimote Glossary

Pimote provides remote access to pi through a Node.js server, a PWA, and native Android phone and Wear OS clients. Workspaces group coding sessions. People and Agents collaborate in chats and Teams.

## Language

**Folder**:
A directory shown for navigation in the sparse tree. It leads to workspaces or represents an empty scan root; it is not itself a session destination.
_Avoid_: branch, group

**Workspace**:
A directory or declared destination for work. Repositories, hubs and Agent homes have workspace identities; a Team does not.
_Avoid_: folder, project, worktree

**Repository**:
A code workspace for a single Git checkout. An Agent home with Git is still an Agent home.
_Avoid_: code folder, repo folder

**Agent**:
A persistent participant with one long-term memory and a separate working context for each conversation. Its **Agent home** is the directory containing its `SOUL.md` instructions.
_Avoid_: persona, subagent

**Resident**:
The default recipient of an unaddressed human message: Pi in a coding session or the Agent in its own direct chat. A Team has no resident.

**Guest**:
An Agent participating outside its own direct chat. It replies in the conversation where it was addressed.
_Avoid_: subagent

**Team**:
A persistent group of humans and Agents with an explicit roster and a shared board of attributed posts.
_Avoid_: hub, persona, subagent tree

**Workspace affinity**:
An association between an Agent or Team and a set of primary workspaces. It informs suggestions and which Agents can invite one another, not who has access.

**Mention**:
An `@handle` in conversation text that addresses a participant. A mention asks an agent to respond or brings the conversation to a human’s attention in their queue.
_Avoid_: private message

**Scan root**:
A directory in the Pimote server config where sparse discovery starts; discovery runs nowhere else.
_Avoid_: root (ambiguous)

**Manager root**:
The Agent home configured by `managerRoot` (default `~/.local/state/pimote/manager`). Boot seeds `SOUL.md` without overwriting user files. Discovery excludes its entry from listings and trees. It must not be or contain the home directory.
_Avoid_: manager working directory

**Manager session**:
The shared direct chat at the Manager root. Manager’s management tools belong to that chat, not to its guest appearances.
_Avoid_: ephemeral manager session

**Conversation**:
The durable Pimote tree of work tied to a workspace, spanning one or more harness-backed **Sessions** across restarts, compactions, and **Harness switches**. Multiple connected clients can observe and send commands in the same live conversation.
_Avoid_: session owner

**Session**:
One backend harness context handle — a Pi `.jsonl` file, Claude UUID, or ACP session ID — backing a branch or era of a **Conversation**. Legacy wire identifiers and UI labels still use `sessionId` for the Conversation ID.
_Avoid_: conversation (when referring to a single harness backend handle)

**Runtime**:
The ephemeral live process or connection serving the active **Session**. Closing or reaping a runtime leaves the **Conversation** and its persisted **Sessions** intact.
_Avoid_: session (when referring to the live process)

**Harness switch**:
Switching to a model on another harness inside the same **Conversation**. Pimote compacts context into a fresh **Session** on the target harness while keeping earlier branches intact.
_Avoid_: handoff (handoff creates a new conversation)

**Handoff**:
A background transfer of work from one **Conversation** to another. Pimote distills the source into the first message of a new **Conversation** and archives the source once the new turn starts.
_Avoid_: harness switch, fork (fork replays history rather than distilling from a prompt), review handoff (that is **Done**)

**Session rotation**:
A user's open root sessions, with three queues for action: **Done**, then **Waiting**, then **Drafts**, oldest first in each. Working sessions, **Active** Team boards and parked sessions stay outside those queues.

**Queue focus**:
The one session a Manager subscription or Voice Interpreter call follows in a user’s rotation. Each subscription has its own focus, independent of browser selection; locks and parking belong to the user.

**Done**:
The root agent declared its assignment complete and its run settled. This is a turn settlement for review, not permission to remove a checkout.

**Park**:
Leave a session open but out of one user's rotation until that user returns it, a deadline passes, or all selected sessions or tasks are archived.

**Lock**:
Keep one user on a session after sending. Explicitly unlocking releases a deferred advance only if that user's contribution reached the agent during the lock. Leaving the session clears the lock and discards any deferred advance.

**Session identity**:
The identifier Pimote uses for one **Conversation**, independent of its display name. Legacy wire fields still carry it as `sessionId`. A different conversation, such as a fork or **Handoff**, has a different identity.
_Avoid_: session name, workspace path

**External harness**:
A separate agent runtime that owns its session context. Pimote uses an adapter to control it. Pi remains the built-in default.

**External conversation ID**:
The opaque identifier a harness issues for one backend **Session**. The adapter uses it to reopen that session. Pimote does not use it as the conversation's **Session identity**.

**Session change history**:
An ordered set of Git working-tree observations owned by one root session, not an attribution of edits. Its root history covers any root checkout and direct Git hub members, while managed children outside that scope get separate histories.

**Participation anchor**:
The saved entry ID for one user's progress in one session. Participation and **Mark caught up** advance it in append order. A private recap uses the starting anchor for that visit. If the anchor lies on an abandoned branch, the recap starts after the last shared entry.

**Subagent**:
A Pi conversation created and lifecycle-managed as another session's child by my-pi's subagents extension. It has its own transcript and live runtime but is not an independent root session.
_Avoid_: Agent, guest, independent session

**Subagent view**:
A full interactive Pimote chat attached to an existing live subagent session. Opening or closing the view does not create or dispose the runtime.
_Avoid_: observer-only view, promoted session

**Subagent board**:
A my-pi conversation for one parent and its immediate subagents. A subagent's **local board** belongs to its parent; its **downstream board** belongs to the group it leads.
_Avoid_: Team (a persistent group)

**Board post**:
An authored message visible to the board’s members. A mention addresses a recipient without making the post private.

**Session settings**:
The internal runtime state for one session's model, thinking level, and auto-compaction behavior.
_Avoid_: global settings

**Global settings**:
The application-wide settings experience and its manifest of user-level settings files. The web UI labels this experience **Settings**.
_Avoid_: session settings, agent instructions

**Settings file**:
A user-level file exposed in Global settings, built in, named in Pimote configuration, or contributed by an extension. The **Configuration** page edits two settings files together: Pimote’s `config.json` and Pi’s `settings.json`.
_Avoid_: settings document, settings tab

**Web theme**:
A named appearance preset for the Pimote PWA. It pairs Pimote UI color tokens with code-editor and terminal colors; selecting it applies both palettes. Agent-hosted static reports can opt into it through the theme helper.
_Avoid_: UI theme, editor theme (when referring to the complete preset)

**Design token**:
One color value a web theme resolves, named by namespace: `ui.card-surface`, `editor.surface.selection`, `editor.syntax.comment.documentation`, or `editor.terminal.bright-red`.
_Avoid_: design variable, color slot

**Fallback graph**:
The declared edges that let an omitted design token take another token's value. Each token is either mandatory or an alias of exactly one token, no chain repeats a token, and every chain ends at a mandatory token.
_Avoid_: inheritance tree, token cascade

**Mandatory token**:
A design token with no fallback edge. A standalone theme states every mandatory token; any other token it may omit.
_Avoid_: required role, base token

**Token depth**:
The number of fallback edges between a design token and its nearest mandatory token. A theme's level is the deepest token it states, reported per namespace.
_Avoid_: specificity, tier

**Pimote extension**:
A trusted module loaded by the global Pimote extension host from its XDG directory or a user-level Pi package's `pimote.extensions` entries. The host loads it at startup and server-wide reload; it does not receive Pi's `ExtensionAPI`.
_Avoid_: Pi extension, workspace-source module (when referring to the generic host)

**Pi extension**:
A module loaded by Pi for a session from Pi's extension locations. When running under Pimote, it reaches session-bound Pimote surfaces through the session bridge, such as the panels EventBus.
_Avoid_: Pimote extension

**Extension editor workspace**:
A pending editor request owned by one session identity, together with its in-memory editor state. It is keyed by the pair of session identity and request ID, hidden during navigation, and retired only by an explicit answer or terminal session lifecycle event.
_Avoid_: editor modal (which describes presentation, not ownership), editor draft (which contains text only)

**Session cost**:
Pi's authoritative whole-session dollar total. Pimote shows it separately from assistant-row costs, with an optional breakdown of input, output, cache-read, and cache-write costs from persisted usage.

**Session observer**:
A connected client attached to a live session. Each observer receives the shared event stream and keeps an independent replay position.
_Avoid_: session owner, session takeover

**Replay cursor**:
An observer's position in a live session's event buffer. A cursor belongs to one buffer: a cursor from an earlier buffer for the same session id (idle reap, server restart, voice reopen) requires a fresh synchronization of session state, not necessarily a history download.
_Avoid_: epoch (reserved for the workspace listing's **wire epoch**)

**User**:
A connection identity the client presents on the WebSocket URL (`?user=`) and keeps as the per-device `pimote:user` setting. All connections of one user share one open-session set. The name is honor-system; nothing is authenticated.
_Avoid_: account

**Origin server**:
The Pimote server that owns a workspace or runs a session, independent of the route used to reach it.

**Pimote session ID**:
The same address for a session on every deployment, combining the origin server’s stable ID with the local session identity. Knowing the address does not imply access to the conversation.

**Manager access**:
A sharing choice that lets a peer discover and open Manager sessions and lets its Manager delegate to the origin’s Manager.

**Blind messaging**:
Sending a message to a known root session without needing to discover or open it. The receiving deployment can disable messages from a peer independently of Manager access.

**Effective context**:
The local workspaces, sessions and rotation visible to a user together with those contributed by reachable origin servers. Each origin contributes through at most one route.

**Federation peer**:
A directly paired Pimote server. Either peer can open the connection, independently of which origins each shares or imports.

**Federation route**:
An ordered path from the server the user connected to through zero or more relays to an origin server. Sharing relationships can form cycles; an individual route never repeats a server.

**Projected user**:
The identity an origin server assigns to the original requesting server and username, independent of the route. An explicit mapping can make it the same identity the user has when connecting directly.

**User profile**:
The server-side open-session set, selection, session rotation preferences and other per-user state persisted in `user-profiles.json`. A user's connections reconcile against it; a user with no profile yet is fresh.

**Known user**:
A Pimote username with a persisted user-profile entry. Theme administration accepts only known users; a connection identity alone does not create one.
_Avoid_: account

**Optimistic entry**:
A user message the composer shows before the server echoes it, keyed by a `clientMessageId`. The echo stamped with that id replaces it; a prompt outcome other than `started` removes it.
_Avoid_: pending message (that is a **queued message**)

**Prompt outcome**:
How pi dispatched a prompt, steer, or follow-up: `started` (began a run), `queued` (joined the active run's queue), or `handled` (an extension command or input handler consumed it).

**Posted message**:
An authored chat message visible in the transcript. An idle post can be visible before pi receives it.

**Kickoff batch**:
The staged posts admitted together to the start of one fresh pi run. A post set to deliver with the next message can join a kickoff batch but cannot start one.

**Queued message**:
A steer or follow-up waiting in pi's queue for the active run. In shared chat, its author can recall it until pi takes it. A posted message waiting for a kickoff is not a queued message.
_Avoid_: pending steer

**Assistant message row**:
One assistant message as rendered in Pimote's transcript. Its text, thinking, and tool calls belong to one provider response; matching tool-result usage contributes to its cost breakdown, while a later assistant response has its own row.
_Avoid_: assistant turn (ambiguous with a complete agent run)

**Transcript entry**:
One native entry on a path through the session tree, identified by its session and entry ID. The parent and persisted content stay fixed. Visibility and presentation can change. Compaction changes model context, not this history.

**Transcript window**:
A read of a path around a native entry or contribution. The count measures visible rows; intervening hidden entries and the separate results of tool calls preserve their native identities. A window has no identity of its own.

**Conversation text**:
User-authored or model-authored text in the active session branch. It excludes tool calls and results, thinking, system entries, and custom display messages.
_Avoid_: full transcript (which includes non-conversational entries)

**Branch point**:
A user or assistant message shared by the active path and one or more alternate continuations. The anchor for tree navigation.
_Avoid_: fork point (fork creates a new session file rather than marking a branch in this one)

**Tree navigation**:
Moving the active leaf to another message in the same session file. Transcript **Redo from here** and branch-explorer **Resume** use this operation. Optional compaction uses pi's default summarizer or custom instructions. pi's `navigateTree`; the wire command is `navigate_tree`.
_Avoid_: fork

**Fork from message**:
Continuing from a chosen user or assistant message in a new session file without changing the original history. A user message goes back to the composer (Replace, Append, Prepend, or Ignore on draft conflict). The new session keeps a selected assistant message. The transcript **Fork from this message** action opens a separate runtime in the same or a different workspace. It leaves the original session open and adds the fork only to the requesting user's open sessions. The wire command is `fork`.
_Avoid_: redo (redo re-branches in place), branch (reserved for tree navigation)

**Abandoned branch**:
A retained session continuation that is not the currently selected branch.
_Avoid_: old branch

**Collapsed branch segment**:
A linear run in the branch explorer represented by its first and last meaningful messages with its middle hidden.
_Avoid_: intermediate nodes

**Archived session**:
A persisted session marked as archived. Archiving closes its live runtime and observers; unarchiving clears the archive flag but requires an explicit open.
_Avoid_: deleted session

**Voice Interpreter**:
The persistent switchboard that coordinates root sessions for a caller. Each username has a separate conversation outside session rotation, subscribed to the caller’s work queue across connected servers during a call.
_Avoid_: voice mode, Manager

**Direct call**:
A voice call to an existing or newly opened session in its own role, rather than a call to the Voice Interpreter.

**Voice call holder**:
The client bound to the single active voice call for a session. A forced bind transfers the call, not the session.
_Avoid_: session owner, call owner

**Sparse tree**:
The hierarchy of folders and workspace occurrences reached from scan roots or supplied by workspace sources.

**Skipped directory**:
A directory with neither a Git marker nor a regular `SOUL.md` file. Discovery descends through it, retaining it as a folder only when needed for navigation.

**Workspace entry**:
A discovered workspace keyed by its canonical path. One entry can appear at multiple occurrences.
_Avoid_: folder entry, project entry

**Occurrence**:
One appearance of a workspace entry in the sparse tree — its reach path and how discovery got there. Occurrences share the entry's identity.
_Avoid_: node, copy

**Shortcut**:
An occurrence reached through a top-level symlink in a code workspace that points outside that workspace; discovery restarts at the target.
_Avoid_: reference, link

**Primary workspace**:
A stable workspace where work can happen directly. Only repositories and hubs can have task workspaces.
_Avoid_: home, template

**Task workspace**:
A workspace for one unit of work, belonging to exactly one primary workspace. Its active root is a managed Git worktree of that primary workspace, whether a repository or a hub.
_Avoid_: worktree hub (excludes single repositories)

**Task goal**:
The optional outcome a **Task workspace** is meant to achieve across sessions. A session can be **Done** without achieving the task goal.

**Shared member**:
A member linked to its source workspace, so changes there are visible through the link.

**Isolated member**:
A repository member with a dedicated Git worktree in a task hub instead of a link to the primary checkout.

**Archived task workspace**:
A task workspace whose dedicated checkouts have been retired. Its sessions and checkout history remain discoverable under its primary workspace.

**Hub**:
A code workspace composed of member workspaces named in its `AGENTS.md`. A primary hub shares all members. A task hub has its own root checkout and may isolate any number of repository members, including none.
_Avoid_: multi-repo project

**Workspace registry**:
Pimote’s persisted user curation of discovered workspaces — favorite/archive state and tags — keyed by canonical path.
_Avoid_: project registry

**Workspace source**:
A Pimote extension registration that contributes workspace entries and optional navigation folders to the sparse tree.
_Avoid_: project source

**Hub member**:
A workspace joined to a hub. Its source identity remains distinct from any dedicated checkout in a task hub.
_Avoid_: repo-only member

**Managed member block**:
The exact-string region in a hub’s `AGENTS.md` that Pimote owns for member link lines. Pimote adds or removes only its seeded lines within the marked block.
_Avoid_: generated AGENTS.md content

**Pinned order**:
The fixed workspace order one connection's workspace listing pages over: favorite first, then most recent activity, then name, then path. It holds order only. Each window resolves its rows fresh. A connection pins one.
_Avoid_: sort snapshot, page order

**Order token**:
The wire handle that names a pinned order. Window requests carry it, so one request stream covers one stable order. Only the owning connection may use it.
_Avoid_: pin id

**Repin**:
An explicit refresh that replaces a connection's pinned order with a fresh one and returns the new order token.
_Avoid_: reorder, rescan

**Listing window**:
One offset/limit slice of a pinned order. It is the unit `list_workspaces` serves (default 100 rows, clamped to 1–200).
_Avoid_: page

**Two-tier search**:
The workspace listing's server-side search over the whole set, fetched or not. A row matches its workspace tier (display name, name, path, tags) or its session tier (session name, first message).
_Avoid_: filter, full-text search

**Matched sessions**:
The session ids that a session-tier match hit, carried on the row as `matchedSessionIds`. They narrow the row's lazy session list. Workspace-tier matches carry none.
_Avoid_: session hits

**Workspaces-changed delta**:
The `workspaces_changed` event: changed rows, removed paths, and a bumped wire epoch. It never carries the full list.
_Avoid_: workspaces_changed broadcast

**Wire epoch**:
The monotonic counter that every workspaces-changed delta bumps. A listing response carries the epoch it was computed under. Clients drop responses older than the newest delta they have seen.
_Avoid_: version, revision

**Fetched frontier**:
The client-side boundary between listing windows already fetched and rows still only on the server. Continuation windows resume at the frontier, not at the display position.
_Avoid_: display subset

**Agent instructions file**:
The `AGENTS.md` file in Pi's effective user-level agent directory. It supplies instructions to Pi agents.
_Avoid_: project instructions (ambiguous with a repository's `AGENTS.md`)

**File-edit command**:
A server-level WebSocket command for reading or atomically writing a file by path, independent of any session.
_Avoid_: session file command

**App**:
A durable, process-global web application registered in Pimote (`apps.json`) and routed on its own origin by an external Caddy sidecar. Unlike a session-scoped static host (`/s/<slug>/`), an App outlives the creating session and appears in Apps.
_Avoid_: static host (reserved for session-scoped HTML reports)

**Subagent card**:
The typed card data a provider presenter derives for one subagent operation. It rides on the native block it describes: `presentation` on a `tool_call` block, `presentations` on a `subagents` custom row. Without a card the client renders the native block.
_Avoid_: subagent content block (no such block exists), semantic block (too broad), replacement message (nothing is replaced).

**Subagent operation**:
One typed subagent action represented in a transcript, such as `delegation`, `await`, `completion`, `interrupt`, `teardown`, or `resurrect`. Older transcripts can also contain `send` and `respond`.
_Avoid_: stream (ambiguous with transport), semantic operation (too broad).

**Presenter**:
A pure provider function that maps native pi data (tool arguments, `onUpdate` progress, result details, custom-message details) to subagent cards. Live rendering and reload call the same presenters.
_Avoid_: adapter, projector.

**Presentation annotator**:
The server module, one per session surface, that calls presenters, adds cards to native blocks in place, and streams `presentation_update` patches for calls in flight.
_Avoid_: transcript projector (it neither removes nor inserts rows or blocks).

**Hold**:
A per-child flag the user sets. While a child is held, its settlements reach no one; releasing the hold delivers the latest one. Views and leases never hold a child.
_Avoid_: view hold, idle hold (the hold no longer depends on open views).

## Relationships

- Starting a **task workspace** from another task’s commits does not change its **primary workspace**. A task started from a hub belongs to that hub, not to its member repositories.

- A **scan root** anchors discovery. **Folders** organize **workspaces** by path; a **primary workspace** groups its **task workspaces** by ownership, independent of path.
- An **Agent** has one shared direct chat and can be a **guest** in many chats and **Teams**. Membership alone does not wake a guest.
- A **shortcut** adds **occurrences** of an entry, never new entries; identity is the canonical path
- **Primary hubs** have only **shared members**. In a **task hub**, member isolation is independent of root isolation.
- The **workspace registry** curates discovered workspaces by canonical path; **workspace sources** can contribute additional entries
- Each **Agent** stores its transcripts and memory under `.pimote/agent/`. Symlinks share state; full directory copies diverge.
- The **manager root** is distinct from scan roots; when nested inside one, its entry is excluded from the sparse tree
- A **manager session** is the shared pinned conversation rooted at the **manager root**
- A **Pimote user** uses its saved **web theme** across devices; the server's default theme applies when no choice is saved
- A **Conversation** spans one or more harness-backed **Sessions** across restarts, compactions, and **Harness switches**; a **Runtime** is the ephemeral live process or connection serving the active **Session**
- A **Harness switch** compacts context into a fresh **Session** inside the same **Conversation**, preserving earlier branches. A **Handoff** starts a new **Conversation** instead
- A **session** can have multiple **session observers**, but at most one **voice call holder**
- Each **session observer** keeps its own **replay cursor** into the session's shared event buffer
- A **session observer** can read and post to nested **subagent boards** without opening any **subagent view**. A **board post** stays on its board unless someone relays it explicitly.
- A **presentation annotator** calls one provider's **presenters**; each **subagent card** sits on the native block it describes
- One **assistant message row** renders one assistant message; matching tool results contribute to that row's cost, while the later assistant response has its own row
- Only a `started` **prompt outcome** echoes a stamped user message that settles an **optimistic entry**; a `queued` outcome yields a **queued message** instead
- An **archived session** has no live runtime; dashboard unarchiving does not open it, while the explicit manager resume action clears the flag and opens the original record
- A connection owns one **pinned order**: **listing windows** slice it, and the **order token** names it on the wire
- A **repin** replaces a pinned order. Rows merge by canonical path, so windows across pins never duplicate
- **Two-tier search** filters the whole set. **Matched sessions** narrow only the session lists of session-tier rows
- Every **workspaces-changed delta** bumps the **wire epoch**. Clients drop listing responses older than the newest delta they have seen
- Continuation **listing windows** resume at the **fetched frontier**

## Flagged ambiguities

- A **Team board** belongs to a persistent **Team**. A **subagent board** belongs to a parent and its immediate children in a coding session.
- "root" was used for both the scan root and the manager working directory — resolved: distinct config settings as **scan root** and **manager root**; the manager root is never scanned.
- "epoch" named both timestamp values ("ms since epoch") and the workspace listing's monotonic counter — resolved: the counter is the **wire epoch**; "epoch ms" stays reserved for timestamps.
- **Chip order** is the profile's saved manual order, not the web session rotation. Workspace-row indicators are qualified (repo chips, tag chips, warning chip).
- "user" also names pi's conversation message role — resolved: the role stays in message-content contracts, the identity sense stays in connection/profile contracts; they never share a wire type.
- `session` / `sessionId` vs. **Conversation** / **Session** / **Runtime** — resolved: in the domain model, **Conversation** is the durable Pimote tree of work, **Session** is one backend harness context handle, and **Runtime** is the live process or connection. Legacy wire contracts still use `sessionId` for the Conversation ID.
- "handoff" was used informally for **Done** review settlement — resolved: **Handoff** unambiguously refers to cross-conversation distillation (`/handoff`); **Done** marks turn settlement for review in **Session rotation**.
