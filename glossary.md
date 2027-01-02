# Pimote Glossary

Pimote lets people work with coding agents and persistent Agents from the web, Android and Wear OS. Workspaces group coding conversations. People and Agents collaborate in direct chats and on Team boards.

## Language

**Folder**:
A directory shown for navigation in the sparse tree. It leads to workspaces or represents an empty scan root; it is not itself a conversation destination.
_Avoid_: branch, group

**Workspace**:
A directory or declared destination for work. Repositories, hubs and Agent homes have workspace identities; a Team does not.
_Avoid_: folder, project, worktree

**Repository**:
A code workspace for a single Git checkout. An Agent home with Git is still an Agent home.
_Avoid_: code folder, repo folder

**Agent**:
A persistent participant with one identity, memory and commitments shared across conversations, and a separate working context in each. Its direct chat is always accessible from the Agents directory.
_Avoid_: persona, subagent, coding agent

**Agent home**:
The directory containing an Agent’s `SOUL.md` instructions and private state.

**Coding agent**:
The resident that carries out an assignment in a workspace using the conversation’s active harness.
_Avoid_: Agent (the persistent participant)

**Resident**:
The default recipient of an unaddressed human message: the coding agent in a coding conversation or the Agent in its own direct chat. A Team has no resident.

**Guest**:
An Agent participating outside its own direct chat. It replies in the conversation where it was addressed. Its working context follows Team membership or participation in a coding conversation, not whether a human has the chat open.
_Avoid_: subagent

**Team**:
A persistent group of humans and Agents with an explicit roster and a shared board of attributed posts.
_Avoid_: hub, persona, subagent tree

**Team board**:
A Team’s persistent conversation. It stays accessible to members while the Team exists and can only be archived as part of disbanding the Team.
_Avoid_: subagent board

**Workspace affinity**:
An association between an Agent or Team and a set of primary workspaces. It informs suggestions and which Agents can invite one another, not who has access.

**Mention**:
An `@handle` in conversation text that addresses a participant. A mention asks an agent to respond or opens the conversation for an addressed human. It does not change the work item’s state.
_Avoid_: private message

**Scan root**:
A directory in the Pimote server config where sparse discovery starts; discovery runs nowhere else.
_Avoid_: root (ambiguous)

**Manager root**:
The Agent home configured by `managerRoot` (default `~/.local/state/pimote/manager`). Boot seeds `SOUL.md` without overwriting user files. Discovery excludes its entry from listings and trees. It must not be or contain the home directory.
_Avoid_: manager working directory

**Manager conversation**:
The shared direct chat at the Manager root, where Manager can delegate management work to subagents but only the resident controls queue monitoring. Manager has no management authority as a guest.
_Avoid_: ephemeral Manager chat

**Conversation**:
A transcript shared by the participants and clients that open it. It can be a coding conversation, an Agent’s direct chat or a Team board.
_Avoid_: session (except for a specific backend)

**Root conversation**:
An independently accessible conversation, distinct from a child view opened through its parent. Each Agent has one shared root conversation, its direct chat, which can be closed but not archived.
_Avoid_: parent conversation (a child can also be a parent)

**Backend session**:
One harness-specific context backing a coding conversation, such as a Pi session file, a Claude session or an ACP session.
_Avoid_: conversation (for a single backend context)

**Runtime**:
The live process or connection serving a conversation. Closing or reaping it leaves saved history intact.
_Avoid_: session (for the live process)

**Harness switch**:
A change of harness within a coding conversation. Pimote compacts context into a fresh backend session while preserving the conversation ID and earlier branches.
_Avoid_: handoff

**Handoff**:
A transfer of work to a new coding conversation with a new ID. Pimote distills the source into the first message and archives the source once the new turn starts.
_Avoid_: harness switch, fork (which copies history), Done

**Backlog**:
The shared collection of work items created locally or imported from external sources. Pulling an item adds it to a user’s queue without removing it from the backlog or reserving it.

**Work queue**:
A user’s prioritized list of **work items**, independent of what produced them. The same item can appear in several users’ queues.
_Avoid_: rotation, inbox

**Work item**:
A server-side unit of work supplied by a source. Its identity, state and parking are shared across every queue it appears in.
_Avoid_: queue item, conversation (one possible source of work)

**Queue monitoring**:
Manager follows a user's work queue through a live subscription. The subscription can start from a request in chat or a work queue call.

**Queue focus**:
The one work item a work queue subscription follows, independently of browser selection.

**New**:
Work that has not started.

**Active**:
Work in progress, whether or not an agent is running.

**Blocked**:
Work that requires intervention to progress.

**Done**:
The work item state indicating that its source considers the work complete. **Done** does not mean the work has been accepted or removed from the queue.
_Avoid_: archived, accepted

**Park**:
Defer a work item in every queue it appears in until it is unparked, a deadline passes or all selected conversations or tasks are archived.

**Lock**:
Keep one user on a work item instead of advancing automatically. Unlocking releases a deferred advance only if that user contributed during the lock; leaving clears the lock and discards any deferred advance.

**Conversation ID**:
A stable, origin-local address for the transcript, independent of the participants, display name and backend sessions. A fork or handoff gets a new ID.
_Avoid_: conversation name, workspace path

**External harness**:
A separate coding harness that owns its backend session context. Pimote uses an adapter to control it. Pi remains the built-in default.

**External session ID**:
The opaque identifier a harness issues to reopen a specific backend session. It does not identify the Pimote conversation.

**Conversation change history**:
An ordered set of Git working-tree observations owned by one root conversation, not an attribution of edits. Its root history covers any root checkout and direct Git hub members, while managed children outside that scope get separate histories.

**Participation anchor**:
The saved entry ID for one user's progress in one conversation. Participation and **Mark caught up** advance it in append order. A private recap uses the starting anchor for that visit. If the anchor lies on an abandoned branch, the recap starts after the last shared entry.

**Subagent**:
A child conversation with its own transcript, delegated by a resident rather than opened as an independent root. Pi uses my-pi’s subagents extension; an Agent uses p-agents.
_Avoid_: Agent, guest, independent conversation

**Subagent view**:
A full interactive Pimote chat attached to an existing live subagent conversation. Opening or closing the view does not create or dispose the runtime.
_Avoid_: observer-only view, promoted conversation

**Subagent board**:
A my-pi conversation for one parent and its immediate subagents. A subagent's **local board** belongs to its parent; its **downstream board** belongs to the group it leads.
_Avoid_: Team (a persistent group)

**Board post**:
An authored message visible to the board’s members. A mention addresses a recipient without making the post private.

**Conversation settings**:
The internal runtime state for one conversation's model, thinking level, and auto-compaction behavior.
_Avoid_: global settings

**Global settings**:
The application-wide settings experience and its manifest of user-level settings files. The web UI labels this experience **Settings**.
_Avoid_: conversation settings, agent instructions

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
A module Pi loads for one backend session. Under Pimote, it can access conversation-scoped features such as panels through Pi’s EventBus.
_Avoid_: Pimote extension

**Extension editor workspace**:
A pending editor request owned by one conversation identity, together with its in-memory editor state. It is keyed by the pair of conversation identity and request ID, hidden during navigation, and retired only by an explicit answer or terminal conversation lifecycle event.
_Avoid_: editor modal (which describes presentation, not ownership), editor draft (which contains text only)

**Conversation cost**:
The total cost reported for a coding conversation, distinct from the cost of a single assistant response. A harness may also report input, output, cache-read and cache-write costs.

**Conversation observer**:
A connected client attached to a live conversation. Each observer receives the shared event stream and keeps an independent replay position.
_Avoid_: conversation owner, conversation takeover

**Replay cursor**:
An observer's position in a live conversation's event buffer. A cursor belongs to one buffer: a cursor from an earlier buffer for the same conversation ID (idle reap, server restart, voice reopen) requires a fresh synchronization of conversation state, not necessarily a history download.
_Avoid_: epoch (reserved for the workspace listing's **wire epoch**)

**User**:
A connection identity the client presents on the WebSocket URL (`?user=`) and keeps as the per-device `pimote:user` setting. All connections of one user share one open-conversation set. The name is honor-system; nothing is authenticated.
_Avoid_: account

**Origin server**:
The Pimote server that owns a workspace or runs a conversation, independent of the route used to reach it.

**Pimote conversation ID**:
The same address for a conversation on every deployment, combining the origin server’s stable ID with the local conversation identity. Knowing the address does not imply access to the conversation.

**Manager access**:
A sharing choice that lets a peer discover and open the shared Manager conversation and lets its Manager delegate to the origin’s Manager.

**Blind messaging**:
Sending a message to a known root conversation without needing to discover or open it. The receiving deployment can disable messages from a peer independently of Manager access.

**Effective context**:
The local workspaces, conversations and work queue visible to a user together with those contributed by reachable origin servers. Each origin contributes through at most one route.

**Federation peer**:
A directly paired Pimote server. Either peer can open the connection, independently of which origins each shares or imports.

**Federation route**:
An ordered path from the server the user connected to through zero or more relays to an origin server. Sharing relationships can form cycles; an individual route never repeats a server.

**Projected user**:
The identity an origin server assigns to the original requesting server and username, independent of the route. An explicit mapping can make it the same identity the user has when connecting directly.

**User profile**:
The server-side open-conversation set, selection, work queue preferences and other per-user state persisted in `user-profiles.json`. A user's connections reconcile against it; a user with no profile yet is fresh.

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
One native entry on a path through the conversation tree, identified by its conversation and entry ID. The parent and persisted content stay fixed. Visibility and presentation can change. Compaction changes model context, not this history.

**Transcript window**:
A read of a path around a native entry or contribution. The count measures visible rows; intervening hidden entries and the separate results of tool calls preserve their native identities. A window has no identity of its own.

**Conversation text**:
User-authored or model-authored text in the active conversation branch. It excludes tool calls and results, thinking, system entries, and custom display messages.
_Avoid_: full transcript (which includes non-conversational entries)

**Branch point**:
A user or assistant message shared by the active path and one or more alternate continuations. The anchor for tree navigation.
_Avoid_: fork point (fork creates a new conversation rather than marking a branch in this one)

**Tree navigation**:
Selecting another path in the same coding conversation. **Redo from here** and branch-explorer **Resume** move the active leaf without discarding the previous path.
_Avoid_: fork

**Fork from message**:
Continuing from a chosen message in a new coding conversation without changing the original history. A fork keeps a selected assistant reply or puts a selected user message back in the composer.
_Avoid_: redo (redo re-branches in place), branch (reserved for tree navigation)

**Abandoned branch**:
A retained conversation continuation that is not the currently selected branch.
_Avoid_: old branch

**Collapsed branch segment**:
A linear run in the branch explorer represented by its first and last meaningful messages with its middle hidden.
_Avoid_: intermediate nodes

**Archived conversation**:
A saved coding conversation with no live runtime or observers. Archiving removes it from everyone’s work queue. A user can then open its transcript without resuming it.
_Avoid_: deleted conversation

**Voice mode**:
A temporary interaction mode in which the resident receives the caller’s speech as messages and speaks its replies in the same conversation.

**Direct call**:
A call to a local Pi coding conversation or an Agent’s direct chat that leaves queue monitoring unchanged.

**Work queue call**:
A call to Manager that starts queue monitoring for the caller or uses their existing subscription.
_Avoid_: Voice Interpreter

**Voice call holder**:
The client bound to the single active voice call for a conversation. A forced bind transfers the call, not the conversation.
_Avoid_: conversation owner, call owner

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
The optional outcome a **Task workspace** is meant to achieve across conversations. A conversation can be **Done** without achieving the task goal.

**Shared member**:
A member linked to its source workspace, so changes there are visible through the link.

**Isolated member**:
A repository member with a dedicated Git worktree in a task hub instead of a link to the primary checkout.

**Archived task workspace**:
A task workspace whose dedicated checkouts have been retired. Its conversations and checkout history remain discoverable under its primary workspace.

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
The workspace listing's server-side search over the whole set, fetched or not. A row matches its workspace tier (display name, name, path, tags) or its conversation tier (conversation name, first message).
_Avoid_: filter, full-text search

**Matched conversations**:
The conversation IDs that a conversation-tier match hit, carried on the row as `matchedConversationIds`. They narrow the row's lazy conversation list. Workspace-tier matches carry none.
_Avoid_: conversation hits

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
A server-level WebSocket command for reading or atomically writing a file by path, independent of any conversation.
_Avoid_: conversation file command

**App**:
A durable, process-global web application registered in Pimote (`apps.json`) and routed on its own origin by an external Caddy sidecar. Unlike a conversation-scoped static host (`/s/<slug>/`), an App outlives the creating conversation and appears in Apps.
_Avoid_: static host (reserved for conversation-scoped HTML reports)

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
The server module, one per conversation surface, that calls presenters, adds cards to native blocks in place, and streams `presentation_update` patches for calls in flight.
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
- A **manager conversation** is the shared pinned conversation rooted at the **manager root**
- A **Pimote user** uses its saved **web theme** across devices; the server's default theme applies when no choice is saved
- A coding **conversation** can span multiple **backend sessions**. An **Agent** keeps its identity when it joins that conversation as a **guest**.
- Opening a **conversation** adds its **work item** to your **work queue**. Closing it removes only your membership. Archiving it closes it for everyone.
- A **Team board** is **Active** during Agent work and **Blocked** when idle, regardless of who was addressed.
- A **conversation** can have multiple **conversation observers**, but at most one **voice call holder**
- Each **conversation observer** keeps its own **replay cursor** into the conversation's shared event buffer
- A **conversation observer** can read and post to nested **subagent boards** without opening any **subagent view**. A **board post** stays on its board unless someone relays it explicitly.
- A **presentation annotator** calls one provider's **presenters**; each **subagent card** sits on the native block it describes
- One **assistant message row** renders one assistant message; matching tool results contribute to that row's cost, while the later assistant response has its own row
- Only a `started` **prompt outcome** echoes a stamped user message that settles an **optimistic entry**; a `queued` outcome yields a **queued message** instead
- Reading an **archived conversation** changes only the reader’s open set. Sending a message or explicitly resuming through Manager unarchives the original record.
- A connection owns one **pinned order**: **listing windows** slice it, and the **order token** names it on the wire
- A **repin** replaces a pinned order. Rows merge by canonical path, so windows across pins never duplicate
- **Two-tier search** filters the whole set. **Matched conversations** narrow only the conversation lists of conversation-tier rows
- Every **workspaces-changed delta** bumps the **wire epoch**. Clients drop listing responses older than the newest delta they have seen
- Continuation **listing windows** resume at the **fetched frontier**

## Flagged ambiguities

- A **Team board** belongs to a persistent **Team**. A **subagent board** belongs to a parent and its immediate children in a coding conversation.
- "root" was used for both the scan root and the manager working directory — resolved: distinct config settings as **scan root** and **manager root**; the manager root is never scanned.
- "epoch" named both timestamp values ("ms since epoch") and the workspace listing's monotonic counter — resolved: the counter is the **wire epoch**; "epoch ms" stays reserved for timestamps.
- **Chip order** is the profile's saved manual order, not the web work queue. Workspace-row indicators are qualified (repo chips, tag chips, warning chip).
- "user" also names pi's conversation message role — resolved: the role stays in message-content contracts, the identity sense stays in connection/profile contracts; they never share a wire type.
- Wire fields such as `conversationId` identify the Pimote **conversation**, not the harness’s **backend session** or a live **runtime**.
- **Handoff** starts a different conversation; **Done** requests review in the **work queue**.
