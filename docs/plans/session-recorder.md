# Plan: Session change history

## Context

[Brainstorm](../brainstorms/session-recorder.md). Review the net change in a Git-backed session, seek through individual changes, or compare two recorded endpoints. The review describes observed working trees. It does not attribute edits to particular writers.

## Architecture

### Impacted Modules

- **Agent Extensions:** a Pi extension supplied by Pimote awaits baseline capture at the first root `turn_start` and capture at each `turn_end`, after tool effects and message persistence. This is a Pi extension, not a new global Pimote extension. Return no continuation, messages, or instructions. Do not use `agent_settled`, polling, or a browser observer to drive capture.
- **SDK and my-pi:** add optional awaited child turn-start and turn-end subscriptions to the subagent provider. The root provider forwards trusted runtime identity and cwd for managed descendants, including unwatched and held children. Implement the provider in the sibling source checkout `../my-pi`, not its installed copy. No Git logic belongs in my-pi. A standalone provider without a listener does no recording. Follow my-pi’s `docs/local-pimote-sdk.md` for local SDK integration. No publish or deployment is part of the feature.
- **Server:** own checkout discovery, capture ordering, retention and review queries. Use the folder model’s hub membership, the Git process adapter’s isolated environment, and the existing session record resolution and deletion paths. Client attachment is not required. Archive remains a closed state (DR-068). Distinguish fork from tree navigation (DR-084).
- **Protocol:** add session-scoped history reads and a lightweight change notification. Use typed commands and responses over the existing WebSocket. Android does not consume them. History reads must not require creating a live slot.
- **Web Client:** make root and child Git branch info actionable in the PWA on desktop and mobile, with a fallback label for detached Git checkouts. Show compact baseline-to-latest session change stats for the viewed checkout and open the dedicated review experience. Make root and outside-checkout histories accessible from saved/archived session actions without implicitly reopening. Preserve existing entry anchors, transcript rendering and branch behavior (DR-082/089). No checkout, restore, automated review or Android changes.

### New Modules

- **Session change recorder** in the Server: a small interface for baseline, boundary capture, read and deletion hides private staging, reachability, log persistence and queues. Its Git adapter works on real checkout state, not patch text from tools.
- **Change-history review** in the Web Client: project capture records into the summary, filtered stops, selected endpoints and file patches. Use the same comparison semantics for summary, seek and clip. Keep selection local to each observer.

### Interfaces

**Boundary seam.** `ensureBaseline(rootSessionId, cwd)` is idempotent across reopen, rename and duplicate callbacks. `capture(rootSessionId, source)` resolves after recording or reporting unavailability; failures do not interrupt Pi. A child start source carries `{sessionId, cwd, sessionFile?, childPath?}` from the runtime. A child end source also carries the persisted `messageEntryId`; `cwd` is optional for compatibility with older providers. Trust runtime identity, cwd and file locators only; do not accept arbitrary paths from a client. Do not guess an anchor from text. A child provider exposes optional awaited `subscribeTurnStart` and `subscribeTurnEnd` subscriptions. Bind both through root provider discovery before dispatch, including startup and resurrection; do not acquire a view lease. Await a child’s first-turn baseline before its model request and tool effects. Preserve root association through nested children. Retain subscriptions for actual boundaries during the existing child drain, without synthesizing turns or adding a recording-specific wait. A fork gets its own baseline at its first turn, not a copy of the old log. Label the first observed capture as the recording baseline, not fabricated prior history.

**Scope and ordering.** The root baseline identifies the root checkout and direct Git hub members, including symlink members and the actual detached member checkout in worktree hubs. Do not recurse into further hubs, external symlinks or submodule contents when capturing a parent checkout. A child’s trusted cwd can identify its own containing Git checkout, including a nested repository or submodule, without crawling unrelated repositories. Use stable checkout IDs and display member-relative paths. Distinguish separate checkouts of one repository. Keep the root baseline scope fixed; do not add outside children to its scope or filter. A child in the root checkout uses root history. A child in a root hub member uses root history with that member initially selected. Children in the same outside Git checkout share a separate timeline keyed by root and actual checkout, including symlink aliases but excluding distinct linked worktrees. Capture its baseline at the first observed child turn start before tool effects. Each child turn end still captures the root scope and also captures its outside timeline when applicable. A child outside any Git checkout gets no separate history but still triggers root capture. A non-Git root can retain outside child histories; if it later becomes Git-backed, establish its root baseline at the first eligible observation. If a checkout disappears, report it unavailable, not as wholesale file deletion. Queue requests in receipt order per root and serialize each repository’s private staging plus tree creation across sessions by resolved common Git directory. Never hold a queue across an agent turn or while acquiring another repository’s queue. Capture can include concurrent human or agent writes; a multi-repository point is an observation, not a filesystem transaction.

**Git capture.** The real index determines tracked eligibility, not content. Include working-tree versions of tracked paths plus untracked, non-ignored paths; include additions, removals, executable bits and symlinks as links. Do not follow a link into another directory. Respect checkout-specific indexes, ignore/exclude rules and unborn HEAD. Newly ignored untracked files drop from subsequent captures only. Never clear or stage into the real index, create commits, move a branch or check out a tree. Use a recorder-owned `GIT_INDEX_FILE` for writing a tree. Compare Git trees, not HEAD or the current worktree. All Git paths must survive whitespace, Unicode and leading dashes. Invoke Git without a shell. No external diff drivers or textconv for review.

**Omitted contents.** For regular files **over 10 MiB (10 × 1024 × 1024 bytes)**, check size before ingesting content; keep the path out of the private tree and record `{path, size, mtime}` separately. The threshold is inclusive for captured contents. Do not import an oversized existing index blob as a substitute. A path with omitted contents still exists. Crossing the limit produces one changed-file entry with known sizes and no patch, not a spurious deletion. For two omitted endpoints, report observed metadata differences and unknown content, never claim equal bytes from equal sizes. Stable observations alone do not manufacture timeline steps. For captured binary changes show status, path, and no text patch or line counts.

**Retention seam.** Keep `session-change-history/<rootSessionId>.jsonl` beneath Pimote’s state directory, with distinct root and outside-checkout timelines owned by that root. Append versioned records with timeline identity, monotonic point ID, timestamp, source anchor (null at baseline), and per-checkout observations: retained tree ID and oversize metadata, or unavailable. Include each baseline scope, child-to-timeline associations, and trusted Git storage locators. Persist each unique captured tree via a tree ref under `refs/pimote/session-history/<rootSessionId>/` in its repository; reuse identical objects, no synthetic commits. A persisted successful entry refers to retained trees. Restart reuses baselines; child removal, close, archive and rename preserve all root-owned timelines. Root deletion releases only that root’s refs and log, including its outside timelines. Handle orphaned session records through conservative lifecycle cleanup, never release live refs following an incomplete session scan. Unreachable objects follow Git’s normal GC; no age or count eviction. Reads of missing repositories report unavailable. Do not rebuild missing captures from a later tree.

**Review reads.** All read inputs use root session identity and server-issued history, point and checkout IDs, not Git arguments or filesystem paths supplied as revision names. Validate root ownership, history and point membership, repo selection and path membership. List root-owned histories without opening a live slot, including outside histories when the root has no Git scope. Resolve a viewed child’s recorded checkout to a history and initial filter on the server; never silently fall back to root history. Proposed operations:

- `get_change_history(rootSessionId, historyId)` returns ordered points, baseline ID, scope and anchor availability. Include per-checkout adjacent-delta summaries for fast filter projection (changed-file count, known added/removed lines, content limitations). Derive and cache from adjacent observations; the capture hook does not render patches. A recorded capture invalidates open review data. Reopening gets current history without replaying notifications.
- `compare_change_history(rootSessionId, historyId, from, to, repoIds)` returns grouped file statuses and counts for the selected endpoints, including add, modify, delete, rename (old/new paths), binary and omitted states. Preserve comparison direction, including a range ending before its pin. Return unavailable scopes explicitly. Raw metadata-only capture gaps are not empty diffs. Do not present a delta across a gap as precisely attributable to one turn.
- `get_change_patch(rootSessionId, historyId, from, to, repoId, fileKey)` returns the selected file’s unified patch, `binary`, `omitted`, `unavailable`, or a clearly marked bounded preview. Cap the rendered patch at 256 KiB per file; do not silently truncate content or totals. Request patches on demand, not the whole session’s patch history. Ignore stale responses after selection changes.
- `show in transcript` resolves the source session and entry ID. Scroll the active transcript when the exact entry is present. Otherwise use a read-only transcript route for the recorded branch or child, reusing persisted session entries and transcript rendering. Never call `navigate_tree`, resume, resurrect, or unarchive to inspect it. Offer the action only for a resolvable anchor. Baseline has none. For a range diff the action targets the end capture, not a presumed author of the selected lines.

**Review interaction.** Open the whole-session baseline→latest comparison first. Render the changed-file tree with per-file line counts and selectable patch. The compact timeline sits below the diff. Default to one playhead, previous/next change, equal spacing by nonempty delta, with time and Git-derived counts as annotations. No assistant summaries. Keep a revert as a stop even when it returns to a prior tree. Swiping seeks on mobile; vertical gestures scroll, long-press opens the secondary context menu and cancels on movement. Desktop supports pointer and keyboard. **Start range here** pins a tree. Seeking moves only the end. **Start at baseline** and **End at latest** move just the named endpoint. A right-click or deliberate long-press opens **Show in transcript**. Review mode changes do not mutate session state. Keep the rail and controls inside the mobile viewport; the tree or patch scrolls in its remaining space.

**Hub filter.** One filter defaults to all repositories and allows any combination; no saved groups. When entering from a child in a recorded hub member, initially select that member. Apply the filter to the tree, patch, counts and stop projection. A point affecting two selected repos remains one stop. Compare the preceding distinct visible observation when seeking a change. Filtering a pinned range never moves its underlying endpoints. A valid comparison yielding no files shows an empty state. Separate unknown file contents from zero changed lines.

### Interaction Mocks

- `docs/mocks/session-recorder/review/range.html` — accepted summary, tree, patch, seek, pinned comparison, transcript action and mobile sizing. The hub filter follows the contract above and is not depicted.

### Technology Choices

Use Git CLI plumbing and Git’s shared immutable objects instead of duplicate content storage. Use append-only JSONL rather than rewriting a growing per-session JSON document. Keep the recorder log independent of Pi’s transcript and provider transcripts. Use the optional awaited child hook rather than observing only open views. Preserve full history for the session record’s lifetime; bound individual ingestion and patch presentation rather than silently evicting old points.

## Tests

> **Skipped.** No tests were written upfront. Follow red-green TDD as you implement —
> write a focused failing test, make it pass, move on. Aim for component-boundary
> behavioral tests (inputs, outputs, observable effects), not exhaustive coverage.

## Workspace

| repo   | path                      | shape | test-base | impl-base                                  |
| ------ | ------------------------- | ----- | --------- | ------------------------------------------ |
| pimote | /home/alenna/repos/pimote | local |           | `296de7338702c3b54740d9766ea1f057f018cfc8` |
| my-pi  | /home/alenna/repos/my-pi  | local |           | `2d7faaec7d201626f3e6b04044d120ceb446c9c0` |

## Steps

**Pre-implementation commit:** `296de7338702c3b54740d9766ea1f057f018cfc8`

### Step 1: Isolate validation and record baselines

**Repositories and verify directories:** Pimote and my-pi, from their respective workspace paths. Run baseline and integration checks in disposable adjacent checkouts named `pimote` and `my-pi`.

Before the first implementation edit, record each repository’s own `git rev-parse HEAD` in its `impl-base` cell. Leave `test-base` empty because test writing was skipped. Record unrelated index and worktree changes separately. Exclude them from implementation diffs and commits. Review each repository from its own `impl-base`.

Install from each lockfile in the disposable checkouts. For runtime checks, use temporary HOME, XDG directories, Pi agent directory, Pimote state, and real Git fixtures. Use a scripted model and a loopback server. For linked-SDK checks, also isolate the npm global prefix. Build SDK declarations and shared protocol here before running tests that import `dist`. Keep baseline results keyed by repository, commit, command, and SDK mode: registry dependency or local SDK link. Run the existing tests named in later steps at the matching baseline if an implementation check fails. Do not classify a failure as pre-existing unless the same check fails there. Run each new test red before its implementation and green after it.

**Verify:** Both base hashes resolve in their own repositories. Validation uses neither repository’s unrelated edits, installed Pi package, user settings, nor live sessions.

**Unrelated index changes at baseline:** `docs/mocks/bottom-origin/{demo.js,index.html,style.css}`, `docs/mocks/session-recorder/{index.html,review/index.html,review/range.html,seek/index.html,swipe/index.html}`. The same files also have unrelated worktree changes. The my-pi index and worktree are clean.

**Baseline validation:** Both base commits resolve. Adjacent disposable checkout pairs have isolated state and lockfile installs. Pimote SDK and shared builds passed. The SDK provider slice passed at the Pimote base. The my-pi provider slice and typecheck passed at the my-pi base in registry and linked-SDK modes. The initial isolated my-pi typecheck lacked `tsc`; the retry used the compiler from the isolated Pimote install. Commands, commits, modes and logs are recorded in `/tmp/pimote-recorder-validation.gjRoH9RX/README.md`.

**Concurrent my-pi commits:** `058734e` and `0c1d607` landed after the baseline. They change quota-provider code and documentation, not the recorder. my-pi later moved to `main` at `c104a06`. The recorder commit `1b06a0a` remained on another branch and was replayed on `main` as `c04a5a3`; both have patch ID `4f80ea9b94bc6808666a87a3ef21f0a85c5782db`. Keep unrelated commits outside implementation diffs.

**Status:** done

### Step 2: Export the child-turn subscription

**Repository and verify directory:** Pimote, `/home/alenna/repos/pimote`.

Add and export `SubagentTurnStartSource` and `SubagentTurnSource` from the SDK subagent entry points. The start source carries `sessionId`, trusted runtime `cwd`, optional `sessionFile`, and optional root-relative `childPath: AgentPath`. The end source carries those fields, except `cwd` is optional for compatibility, plus the persisted `messageEntryId`. Add these optional methods to `SubagentPresentationProvider` in `packages/sdk/src/subagents/presentation.ts`:

```ts
subscribeTurnStart?(listener: (source: SubagentTurnStartSource) => Promise<void>): () => void;
subscribeTurnEnd?(listener: (source: SubagentTurnSource) => Promise<void>): () => void;
```

Keep `registerProvider` and `discoverProvider` in `packages/sdk/src/subagents/provider.ts` compatible with providers that lack either method. Unsubscribe stops future delivery. An end listener receives the persisted Pi message entry ID, not a settlement or a view event.

**Verify:** Run `npm run build --workspace=@pimote/sdk` and `npm run test --workspace=@pimote/sdk -- --run src/subagents/provider.test.ts`. A provider without either method still registers and resolves through discovery. Compile a consumer contract for the start and end payloads and both subscriptions.

**Validation result:** The start subscription consumer contract ran red before implementation and passed afterward. The SDK build and provider slice passed. Logs: `/tmp/pimote-recorder-validation.gjRoH9RX/logs/20261208T010318.700226699-pimote.log` and `logs/20261208T010451.238136510-pimote.log`.

**Status:** done

### Step 3: Forward managed child turns from my-pi

**Repository and verify directory:** my-pi, `/home/alenna/repos/my-pi`.

Add the listener sets and awaited start/end publication to the root provider in `extensions/subagents/provider.ts`. Clear listeners after the existing child drain on shutdown, without adding a recording-specific wait. Pass publication through `SubagentTreeServices` in `extensions/subagents/tree-services.ts`, which root and nested child owners already share. In `extensions/subagents/session-owner.ts`, connect the root service to its provider before registering the provider and restoring children. Keep this delivery separate from `handleBoundary`, settlements, topology publication, and holds.

In the `scopedExtension` factory of `extensions/subagents/managed-child-session.ts`, install awaited Pi `turn_start` and `turn_end` handlers before extension binding for each child runtime, including replacements. Forward the runtime cwd, native session manager’s ID and optional file, and the managed child’s full root-relative path. At turn end also forward `event.messageEntryId`. Do not return a continuation or append messages. Run publication for unwatched, held, restored, and resurrected children without consulting a lease or waiting for topology readiness. Keep listener errors out of Pi’s turn result. Do no recording work when no listener is present. Keep all Git and capture logic out of my-pi.

Use the source checkout and the local link from `docs/local-pimote-sdk.md` in a disposable adjacent checkout pair. Commit the provider change and its tests in my-pi. Leave the SDK registry pin, lockfile, and installed my-pi package unchanged. Do not publish or deploy.

**Verify:** Run `npm run link:pimote-sdk`, `npm run typecheck`, and `npx vitest run extensions/subagents/provider.test.ts extensions/subagents/managed-child-session.integration.test.ts extensions/subagents/agent-session-registry.test.ts`. A gated nested child start prevents its first edit without an open view. Its end delivers the exact persisted anchor and runtime cwd. Hold, resurrection, replacement, and normal shutdown preserve boundary delivery. Unsubscribe and standalone operation leave orchestration intact.

**Validation result:** Linked typecheck and the prescribed 40-test slice passed for start and end delivery. Seven focused follow-up cases ran red before implementation and passed afterward. See `/tmp/pimote-recorder-validation.gjRoH9RX/logs/20261208T012245.240581052-my-pi.log`. The original turn-end commit `1b06a0a4b0f0541b41e2fe217c92095d860d3221` was replayed onto `main` as `c04a5a36e8d5f874f2c5e9aa554c4eb22f17a98b` with identical patch ID and hooks enabled. The start follow-up is `886f98997293765cffedb108b69d51b74aced448`. An additional earlier three-file suite failed 10 tests; the matching base failed the same 10. See `logs/step3-record.md`.

**Status:** done

### Step 4: Resolve scope and capture private Git trees

**Repository and verify directory:** Pimote, `/home/alenna/repos/pimote`.

Create `server/src/session-change-history/git.ts` for trusted checkout discovery and tree capture. Take direct hub membership from the folder registry’s existing membership discovery. Add the smallest completeness-aware membership read alongside `FolderRegistry.listLazy()` in `server/src/folder-registry.ts`; keep the existing UI contract and behavior unchanged. Use `FolderInfo.members`, not its cached Git status. Use `worktreePath` for detached worktree members and the verified target for symlink members. Include the root checkout when present. Keep stable IDs per checkout and labels relative to the hub. Distinguish linked checkouts with separate indexes even when they share a common Git directory. Do not descend into other hubs, external links, or submodule contents. Resolve and keep trusted checkout and common Git locators for the baseline scope. Also resolve a trusted child cwd to its single actual checkout without expanding into child hubs. Distinguish confirmed non-Git scope from unavailable or incomplete discovery; never classify an unknown root member as an outside checkout. Match canonical aliases to the recorded checkout while distinguishing linked worktrees and replaced checkouts. Missing baseline checkouts later yield unavailable observations.

Extend the environment isolation in `server/src/git-process.ts` for recorder commands. Clear inherited Git selectors before applying the recorder’s private index or trusted object-store locator. Use argument arrays and NUL-delimited path data. Read tracked eligibility from the real checkout index. Read contents only from the working tree, including untracked paths allowed by Git’s ignore and exclude rules. Respect unborn HEAD, removals, file modes, and link targets without following links. Keep tracked gitlinks using the checked-out submodule HEAD, or the index gitlink when uninitialized. A removed submodule path is a deletion. Do not capture submodule contents or untracked nested repositories as part of a parent checkout. A child explicitly running in such a checkout can record it separately. Use portable trusted-checkout traversal and skip detectable unsafe or changing paths. The recorder does not defend against hostile concurrent local writers. Check regular-file size before ingestion. Omit files larger than 10 MiB from the private tree and store their path, size, and mtime. Never use indexed bytes for an omitted file. Never modify the real index, checkout, HEAD, or branch refs.

**Verify:** Run `npm run test --workspace=@pimote/server -- --run src/session-change-history/git.test.ts src/git-readers.test.ts src/folder-registry-membership.test.ts src/folder-registry-worktree.test.ts`. Real Git fixtures distinguish staged bytes from working bytes and preserve user staging. Cover unusual names, unborn HEAD, ignored and newly ignored paths, root and direct hub members, trusted child cwd lookup, linked checkouts, symlink aliases, executable bits, and both sides of the size limit.

**Validation result:** Child-checkout lookup and incomplete-discovery cases ran red before implementation and green afterward. The prescribed four-file slice passed 101 tests, and server typecheck passed after recorder integration. Logs: `/tmp/pimote-recorder-validation.gjRoH9RX/logs/20261208T021114.962673973-pimote.log` and `logs/20261208T021241.539593658-pimote.log`.

**Status:** done

### Step 5: Persist observations and tie retention to sessions

**Repository and verify directory:** Pimote, `/home/alenna/repos/pimote`.

Create `server/src/session-change-history/recorder.ts` and `log.ts`. Keep queues, the log format, and Git ref ownership private to the recorder. Expose root baseline, child-start baseline, boundary capture, root-owned history listing and reads, and root deletion. Pass trusted root session-record location and child runtime cwd from the runtime for lifecycle checks and checkout matching. Own one recorder at server startup in `server/src/index.ts`. Supply the folder-registry lookup when assembling the server so the session manager and WebSocket handlers share the recorder.

Persist root and outside-checkout timelines under `PIMOTE_STATE_DIR/session-change-history/<rootSessionId>.jsonl`. Use a collision-free storage encoding for identities that are unsafe as paths or Git ref components. Leave normal UUIDs unchanged and preserve the original identity for session lookup and user-facing data. Keep the trusted record location, Git storage locators, timeline and child-to-checkout associations, monotonically increasing point IDs, timestamps and anchor data. Each baseline has no anchor. Append versioned records after protecting each successful tree with a tree ref under `refs/pimote/session-history/<rootSessionId>/`. Reuse retained tree IDs without synthetic commits. Keep unavailable observations and raw endpoint order. If a child starts before the first root turn, establish the root baseline when eligible and the outside baseline when needed. A later root start reuses the baseline. Never infer a pre-recording delta.

Queue requests in receipt order per root. On every child end, capture the root scope and, when applicable, its shared outside-checkout timeline. A failure in one does not suppress the other. Serialize private staging and tree creation by resolved common Git directory across roots. Do not hold a Git queue while acquiring another queue or across a Pi turn. Treat failures as unavailable observations or diagnostics, not Pi errors or wholesale deletions. Retire private staging after use. Do not age out an observation.

In `server/src/ws-handler.ts`, connect the existing successful deletion path to recorder deletion after runtime close and record removal. Release only the deleted root’s refs and log, including all outside-checkout timelines. Child removal and resurrection, close, archive, rename, reset in place, and restart preserve the existing histories. Do not use absence from `index.ts`’s `enumerateValidSessionIds` allow-list to release references. Reuse strict `SessionRecords` checks at the recorder’s trusted record location to verify absence. Skip orphan cleanup if the record’s absence cannot be verified or any relevant scan is incomplete. Keep failed ref cleanup retryable with its trusted locators.

**Verify:** Run `npm run test --workspace=@pimote/server -- --run src/session-change-history/recorder.test.ts src/session-records.test.ts src/index.test.ts`. Reopen from the same log and retained trees after restart. Prove idempotence and queued receipt order with gated requests and real linked checkouts. Verify a first-turn outside baseline, shared outside histories, root/member matching, non-Git roots and children, no outside scope in root history, and persistence after child removal. One root’s deletion must not release another root’s history. Incomplete scans and unlisted live records must not release refs.

**Validation result:** Expanded outside-history and failure cases ran red before implementation and green afterward. The prescribed three-file slice passed 61 tests. Log: `/tmp/pimote-recorder-validation.gjRoH9RX/logs/20261208T021235.689493050-pimote.log`.

**Status:** done

### Step 6: Bind the root Pi recorder extension

**Repository and verify directory:** Pimote, `/home/alenna/repos/pimote`.

Create `server/src/session-change-history/extension.ts`. Add its factory to `doOpenSessionWithModelRuntimeStartup` in `server/src/session-manager.ts`. Use the per-runtime Pi session manager for identity, cwd, and file location. Await `ensureBaseline` on the first `turn_start` and `capture` on each `turn_end`. Use the boundary’s `messageEntryId` after persistence and tool effects. An extension callback returns no instructions, messages, or continuation. A fork gets a distinct baseline at its first observed boundary. Tree navigation does not change the record identity or invalidate earlier points.

Bind `subscribeTurnStart` and `subscribeTurnEnd` in `prepareSubagentDiscovery` as soon as it receives a provider. Do not wait for `applySubagentProvider`’s asynchronous host transition or provider readiness. Capture the root identity and cwd for that registration across nested child delivery. Await an outside checkout’s baseline at child turn start, before tool effects. On child turn end, capture both the root scope and the applicable outside timeline. Unbind stale providers on replacement and reset. During shutdown, retain recording listeners for actual child boundaries until the existing child drain completes, without adding a recording-specific wait. Do not acquire a lease or use `subagent-host.ts` or `session-surface.ts` event delivery to drive capture. Keep failures out of the root and child turn outcomes.

**Verify:** Run `npm run test --workspace=@pimote/server -- --run src/session-change-history/extension.test.ts src/session-manager-real-bindings.test.ts src/session-manager-nav-reset.test.ts`. A gated root or outside-child turn cannot execute its edit before baseline capture completes. Its end capture sees the tool effect and persisted entry. Verify child-first baseline, root/member/outside routing, shared outside timelines, normal shutdown, and provider replacement with no observers. A fork starts separate histories. A tree navigation keeps the original history.

**Validation result:** Real Pi boundary tests ran red before implementation and green afterward. The prescribed slice passed 9 tests, the additional lifecycle slice passed 27, and the server build passed. Log: `/tmp/pimote-recorder-validation.gjRoH9RX/logs/20261208T023039.240549770-pimote.log`.

**Status:** done

### Step 7: Compare recorded points and serve patches

**Repository and verify directory:** Pimote, `/home/alenna/repos/pimote`.

Create `server/src/session-change-history/review.ts`. Have the recorder expose ordered points, baseline, scope, anchor availability and per-checkout adjacent-delta summaries. Compute and cache summaries on reads, not during capture. Keep unavailable gaps visible. When a change follows a gap, mark the comparison across it as incomplete, not as a precise single-turn change. Never turn missing observations into zero counts.

Use one comparison for summary, seek, range, and compact session change stats. Resolve the root, server-issued history ID, `from`, `to`, and `repoIds` against the same recorded history. Count a detected rename once as renamed, not as modified or add/delete. Compare retained trees without consulting HEAD or the present working tree. Preserve direction and report adds, modifications, deletes, renames with both paths, and binary and omitted states. Combine oversize metadata with tracked tree entries. Crossing the threshold gives one changed file with known sizes, not a delete or add. Equal size does not prove equal bytes. Only meaningful observed differences add change stops. Report unavailable checkout or storage results explicitly.

Resolve patch `fileKey` against the selected comparison. Return the selected unified patch or an explicit `binary`, `omitted`, `unavailable`, or bounded-preview result. Limit rendered patch content to 256 KiB per file. Derive known line totals independently of the preview. Disable external diff drivers and textconv. Do not expose storage locators, raw revision expressions, or unvalidated path arguments.

**Verify:** Run `npm run test --workspace=@pimote/server -- --run src/session-change-history/review.test.ts`. Compare and reverse captures with pre-existing dirty work, an intermediate commit, a revert, rename, binary, omitted contents, a missing endpoint, and a gap. Verify path membership, exact totals for a bounded preview, and unchanged historical results after later worktree edits.

**Validation result:** Eight review tests ran red before implementation and green afterward. The prescribed suite passed, as did server typecheck and an additional 32-test Git and recorder slice. Log: `/tmp/pimote-recorder-validation.gjRoH9RX/logs/20261208T024913.441745570-pimote.log`.

**Status:** done

### Step 8: Serve read-only history and transcript requests

**Repository and verify directory:** Pimote, `/home/alenna/repos/pimote`.

Add typed history-listing, `get_change_history`, `compare_change_history`, `get_change_patch`, and `get_change_transcript` commands and response data in `shared/src/protocol.ts`. Use `sessionId` for the root identity, a server-issued history ID to select root or outside-checkout history, and a recorded `pointId` for transcript lookup. Resolve a viewed child to its recorded history and initial member filter on the server. Export the shapes through `shared/src/index.ts` and register the discriminators in `shared/src/protocol-validation.ts`. Distinguish no recording, valid empty comparison, and unavailable data. Keep Android unchanged.

In `server/src/ws-handler.ts`, dispatch these reads independently of session-surface dispatch. Use `findSessionRecord` and `resolveSessionAcrossFolders` with the live slot or trusted recorded location as applicable. Validate root ownership and the history’s IDs before accessing storage. Accept no client-supplied session or checkout paths. Return an explicit unavailable or unrecorded target rather than silently selecting root history. Archived, saved, and live roots use the same reads without open hooks, new slots, or profile changes. In `server/src/server.ts`, send a lightweight `change_history_changed` event identifying the root `sessionId` and affected history after each durable append. Deliver it outside the transcript replay buffer so a WebSocket can receive it without an attached slot. Keep the log as the read authority on reconnect.

Create `server/src/session-change-history/transcript.ts`. Resolve a point’s exact `messageEntryId` against its trusted persisted session header and entries. Use Pi’s `loadEntriesFromFile` and an in-memory `SessionManager` to resolve its branch and the current leaf without opening a writable manager. Prefer a non-mutating reader when available; otherwise load a private temporary copy if the loader would modify the source file. Use the live manager’s leaf when available, and otherwise use the persisted leaf. Project the real branch context through at least the exact anchor with `mapContextEntries` from `server/src/message-mapper.ts`. Retain entry IDs and native message blocks. Keep abandoned branches identifiable. Report anchor availability in the history read and return the typed, read-only transcript on demand. Missing or mismatched sources do not resolve. Do not call `navigate_tree`, resume, resurrect, acquire a child view, or unarchive.

**Verify:** Run `npm run build:shared` and `npm run test --workspace=@pimote/server -- --run src/session-change-history/transcript.test.ts src/ws-change-history.test.ts src/protocol-validation.test.ts`. A socket without a session attachment can list archived root and outside histories and read an exact child or abandoned-branch entry. These reads leave the file, active leaf, archive flag, and open-session set unchanged. Unknown or foreign history IDs cannot reach unrecorded storage.

**Validation result:** Eight new cases ran red before implementation and green afterward. The prescribed slice passed 12 tests, shared build and server typecheck passed, and an additional regression slice passed 228 tests. Log: `/tmp/pimote-recorder-validation.gjRoH9RX/logs/20261208T031139.477128151-pimote.log`.

**Status:** done

### Step 9: Project history in a review route

**Repository and verify directory:** Pimote, `/home/alenna/repos/pimote`.

Create `client/src/lib/change-history/projection.ts` and `review.svelte.ts` for pure stop and comparison selection plus observer-local requests. Mount the review outside the session page that calls `openExistingSession`. Route by root session ID and server-issued history ID, with an optional initial member filter. Preserve these identifiers on reload and reconnect. Use `connection.send` and `connection.onEvent` in `client/src/lib/stores/connection.svelte.ts`. Keep session-selection following from redirecting away from the review route on connection or reconnect. Reload history on mount, reconnect, and a matching `change_history_changed` event. Ignore outdated replies after session, history, filter, endpoint, or file changes. Fetch patch content only when a file is selected or expanded. Keep cached responses separate by history, endpoint direction, checkout, and file.

Default to all repositories and allow any combination. Use the filter for the tree, patch, totals, and visible stops. Project one stop per point with a nonempty selected delta. Keep reverts and count a point spanning several repositories only once. Seek from the preceding distinct visible observation. Preserve exact pinned endpoint IDs when the filter changes. Keep unavailable gaps distinct from unchanged captures. Default the summary to baseline → actual latest raw point. In range mode, **End at latest** uses that same recorded point, including its anchor and availability. If it shares a position with an unchanged visible stop, do not add another stop. **Start at baseline** changes only the start. A reverse or zero-length range stays valid. Refreshing the review must not change the selected pinned endpoints.

**Verify:** Run `npm run test --workspace=client -- --run src/lib/change-history/projection.test.ts src/lib/change-history/review.test.ts`. Check combined and empty filters, a child’s initial member filter, distinct outside histories, reverts, gaps, reversed ranges, unchanged latest captures with distinct anchors, delayed patch responses, reconnect, and independent selections in two observers.

**Validation result:** Focused projection and request cases ran red before implementation and green afterward. The prescribed slice passed 24 tests, the navigation regression slice passed 24 tests, and the client check passed. Log: `/tmp/pimote-recorder-validation.gjRoH9RX/logs/20261208T033103.452493519-pimote.log`.

**Status:** done

### Step 10: Build the summary, timeline, and entry points

**Repository and verify directory:** Pimote, `/home/alenna/repos/pimote`.

In `client/src/lib/change-history/`, add `GitBranchInfo.svelte`, `ChangeHistoryReview.svelte`, `ChangedFiles.svelte`, and `ChangeTimeline.svelte`. Use `docs/mocks/session-recorder/review/range.html` as the interaction reference. Make root and child branch labels actionable in `StatusBar.svelte` on desktop and `Panel.svelte` on mobile. Keep current branch names and child context. A compact product-styled entry shows **Session change stats** for the viewed checkout, grouped by member for a hub, and opens the dedicated branch-info/review experience. Show baseline-to-latest added, deleted and modified file counts; show renamed separately only when nonzero. Do not put a diff in the compact entry. In `server/src/git-branch.ts` and the session metadata path, distinguish confirmed Git scope from a non-Git folder without changing the meaning of `gitBranch`. Resolve child branch metadata from its trusted runtime. Reuse recorder scope lookup for hub members and outside histories. Use **Detached HEAD** for a confirmed detached checkout and **Git branch info** for a hub without a root branch. A hub with recorded members also has a review entry. Add **View session changes** to the saved and archived session context actions in `SessionItem.svelte`; expose root-owned outside histories there even when the root has no Git scope. Link to review by root and recorded history ID, not through the open action.

Open the whole-session summary first. Show baseline and latest times, repository filter, counts, the changed-file tree, and the selected patch. Group files by checkout and directory. On desktop, show tree and patch side by side. On mobile, open the patch from the tree and return through **Changed files** with selection and focus intact. Report no changes, unavailable captures, missing anchors, binary, omitted and preview limits without equating unknown lines with zero. Offer **Explore timeline** below the diff. Enter at the first change and show the seek or range diff with expandable file patches.

Keep the compact timeline below the diff. In seek mode show a single playhead and previous/next controls. Space stops equally and label them with time and Git-derived counts, not assistant summaries. Mark abandoned-branch points when known. Support pointer selection and scrubbing, Left/Right, Home/End, and focusable controls. On mobile, horizontal swipes seek. Vertical movement scrolls without seeking. Use **Start range here** to fix the marker and move only the end. Show the pin, endpoint readout and selected span. Add **Browse changes** to return to one-change seek. Keep the rail and controls in the mobile viewport, including short landscape and safe-area insets. Use the remaining height for scrolling the tree or patch.

**Verify:** Run `npm run test --workspace=client -- --run src/lib/change-history/ChangeHistoryReview.test.ts src/lib/components/SessionItem.test.ts src/lib/components/SessionPaneSettings.test.ts`. Exercise the approved mock’s summary → tree → patch → seek → range flow. Seek before the pin, jump each endpoint independently, and return to seek. Confirm root and child desktop/mobile entries, baseline-to-latest stats including renames, member filtering, outside histories, detached and archived entry points, and no overflow of controls at a short mobile viewport in Step 12.

**Validation result:** New UI and metadata tests ran red before implementation and green afterward. The prescribed client slice passed 36 tests, the mobile Panel slice passed 58, and the server metadata slice passed 65. The clean baseline reproduces a Bits UI `derived_inert` warning during popover teardown. Logs: `/tmp/pimote-recorder-validation.gjRoH9RX/logs/20261208T044556.273353274-pimote.log` and `baseline/logs/20261208T044018.221549237-pimote.log`.

**Status:** done

### Step 11: Jump to exact transcript anchors

**Repository and verify directory:** Pimote, `/home/alenna/repos/pimote`.

Use the mock’s secondary transcript actions in `ChangeHistoryReview.svelte` and `ChangeTimeline.svelte`. Show **Show in transcript** through the visible options menu, right-click, keyboard context action, or deliberate touch long-press on eligible content. Cancel a pending press on movement, scrolling or pointer cancellation. A long-press that opens the menu does not also seek. Offer the action only for an available anchor. Patch and range options target the exact comparison end, even if its marker shares a stop. A marker-specific menu acts on the marker’s own point. Nothing targets an inferred author or the unanchored baseline.

In `client/src/lib/components/MessageList.svelte`, reuse `messageEntryIds`, `mountEntryPage` and `scrollToEntry` for an exact anchor jump. Require the source session and entry ID to match the transcript already in view. Otherwise route to the read-only transcript for the selected root, history and point, and use `MessageList`’s detached read-only source. Render and focus the exact persisted entry without command or draft controls. If the anchor vanishes between reads, show unavailable rather than opening a session. Returning to review restores the prior mode, filter, file, endpoints, scroll and focus. Preserve the existing Redo, Fork, and subagent view behavior.

**Verify:** Run `npm run test --workspace=client -- --run src/lib/change-history/transcript.test.ts src/lib/components/MessageList.session-surfaces.test.ts src/lib/stores/session-registry.transcript.test.ts`. Verify active, abandoned, child, and missing anchors. Check menu dismissal, press cancellation, choosing a range ending before its pin, and return to review without changing the live branch or archive state.

**Validation result:** Twenty-four new tests ran red before implementation and green afterward. The prescribed slice passed 44 tests, the review and transcript regression slice passed 49, and the client check passed. The clean baseline reproduces the Bits UI `derived_inert` warning in the unchanged draft-dialog test. Logs: `/tmp/pimote-recorder-validation.gjRoH9RX/logs/20261208T052256.902868229-pimote.log` and `baseline/logs/20261208T052719.693501701-pimote.log`.

**Status:** done

### Step 12: Check the two repositories together

**Repositories and verify directories:** Pimote and my-pi, from their respective workspace paths. Run the loopback journey from the isolated Pimote checkout with `MY_PI_PATH` pointing to the isolated my-pi checkout.

Use the isolated setup in Step 1. Run the my-pi provider slice and type check against the linked SDK. Build Pimote and run the SDK, server, and client slices above. Reuse the scripted Pi model, temporary HOME, and loopback setup in `tools/manual-test/subagents/README.md`. Use the browser scene hooks in `tools/manual-test/ux-shots/README.md` for desktop, narrow mobile, and short landscape checks. Exercise a dirty baseline, a real root edit, a held nested child with no view, a revert, a commit, a direct hub-member filter, and a pinned reverse comparison. Verify root and child entries, a pre-edit outside-child baseline, two children sharing one outside checkout, no outside scope in root filters, retention after child removal, and no silent root fallback. Reconnect, restart, review an archived record, inspect an abandoned or child anchor, and fork. Compare real Git status and staged contents before and after. Delete one fixture session and confirm only its root and outside histories are released.

Record pass or fail for each repository and for the cross-repo journey separately. Separate verified baseline failures from regressions. Keep every commit scoped to its owning repository and owned paths. Keep hooks enabled. Leave the registry dependencies, installed package, unrelated staged changes and worktree changes untouched.

**Verify:** Both targeted test runs pass with compatible SDK types, or record the exact matching base failure and the affected check. The isolated browser journey matches the approved flows, keeps mobile controls in view, and never implicitly opens a saved or archived session. No publish or deployment occurs.

**Pimote validation:** At `7c85c4089a1f2748c0d38762d43b1f05366b5968`, the isolated build and prescribed SDK, server and client slices passed 300 tests. After the two-observer metadata fix, an affected server slice passed 74 tests.

**my-pi validation:** At `886f98997293765cffedb108b69d51b74aced448`, linked-SDK typecheck and the prescribed provider slice passed 40 tests. The disposable checkouts were restored to the registry SDK.

**Cross-repository validation:** The loopback journey passed with two observers, root, hub-member and shared outside-child histories, archive and restart, fork, exact transcript anchors, staging preservation and root-specific ref cleanup. Desktop, narrow mobile and coarse-pointer short-landscape browser checks passed. No physical device was tested.

**Baseline findings:** The stock UX prompt hook timed out on both implementation and matching baseline because of an existing author prefix. A disposable adapter handled it. The Bits UI `derived_inert` teardown warning also reproduced at baseline. The detailed commands, results and screenshots are in `/tmp/pimote-recorder-validation.gjRoH9RX/step12/RESULTS.md`.

**Status:** done
