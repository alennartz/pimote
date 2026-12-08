# Review: Session recorder

**Plan:** `docs/plans/session-recorder.md`  
**Pimote diff range:** `296de7338702c3b54740d9766ea1f057f018cfc8..7d2f0ac9dd2947bbd8441cda6aa27274ff44672a`  
**my-pi diff range:** `2d7faaec7d201626f3e6b04044d120ceb446c9c0..886f98997293765cffedb108b69d51b74aced448`  
**Date:** 2026-12-08

## Summary

The implementation follows the main capture, retention, and review architecture, but several failure paths and review interactions do not meet the plan. Unreadable ignore rules can expose ignored files, and detached transcripts omit tool results. The codemap also omits the new recorder and review modules.

The review excluded the concurrent my-pi quota changes and unrelated staged and worktree edits. The plan skipped upfront test writing, so it has no immutable-test baseline. The reviewers used isolated Git and runtime probes but did not run application tests or a browser journey.

## Findings

### 1. Detached transcripts omit tool results

- **Category:** plan deviation
- **Severity:** critical
- **Location:** `client/src/lib/change-history/Transcript.svelte:55-62`, `client/src/lib/components/Message.svelte:200-202,382-398`, `server/src/session-change-history/transcript.ts:130-135`
- **Status:** resolved
- **Fix:** Include the anchored turn's persisted results and populate the normal tool-execution projection for detached transcripts.

The detached transcript passes an empty tool-execution map to `MessageList`, while the renderer suppresses standalone tool-result rows. Tool output and errors therefore disappear. The server can also stop at an assistant anchor before that turn's persisted results. The read-only transcript does not preserve the conversation context required by Step 11.

### 2. Git enumeration warnings can expose ignored files

- **Category:** code correctness
- **Severity:** critical
- **Location:** `server/src/session-change-history/git.ts:218-222`, `server/src/git-process.ts:103-109`
- **Status:** resolved
- **Fix:** Treat enumeration and ignore-file read failures as an unavailable capture, even when Git exits successfully.

`git ls-files` can exit successfully after warning that it cannot read a directory or `.gitignore`. The adapter discards stderr on success. An unreadable directory can make files appear deleted, and an unreadable ignore file can put previously ignored secrets into retained trees and review results.

### 3. Timeline mode hides unavailable captures

- **Category:** plan deviation
- **Severity:** warning
- **Location:** `client/src/lib/change-history/review.svelte.ts:364-372`, `client/src/lib/change-history/ChangeTimeline.svelte:196-197,247-249`
- **Status:** resolved
- **Fix:** Keep capture-gap notices visible and allow access to the latest raw endpoint when there are no visible stops.

If the baseline is available and the next capture is unavailable, entering the timeline compares the baseline to itself and reports no recorded changes. Range mode is disabled, so the unavailable endpoint is inaccessible. A trailing unavailable capture also has no notice in seek mode.

### 4. Seeking after a failed baseline uses the wrong endpoint

- **Category:** plan deviation
- **Severity:** warning
- **Location:** `client/src/lib/change-history/projection.ts:49-71`, `server/src/session-change-history/review.ts:326-335`
- **Status:** resolved
- **Fix:** Use the preceding available visible observation as the start of the seek comparison.

For an unavailable baseline followed by available point A and changed point B, the server computes B's delta from A. The client instead seeks from the unavailable baseline to B. It reports the change as unavailable even though both observations needed for A to B exist.

### 5. Unavailable repositories contribute zero to totals

- **Category:** plan deviation
- **Severity:** warning
- **Location:** `client/src/lib/change-history/ChangeHistoryReview.svelte:238-251,326-331`, `client/src/lib/change-history/ChangeTimeline.svelte:237-249`
- **Status:** resolved
- **Fix:** Mark totals and timeline annotations as unknown or partial when selected repositories are unavailable.

A comparison containing only an unavailable checkout displays `0 changed files`, `+0`, and `−0`. Mixed selections display partial counts as complete, and timeline annotations omit unknown deltas. These values equate missing observations with zero changes.

### 6. Timeline file rows omit checkout and change identity

- **Category:** plan deviation
- **Severity:** warning
- **Location:** `client/src/lib/change-history/ChangeHistoryReview.svelte:339-358`, `client/src/lib/change-history/PatchContent.svelte:19-20`
- **Status:** resolved
- **Fix:** Show the checkout, change status, and old path for renamed files in timeline comparisons.

Seek and range views render paths without checkout headings. Two hub members that change `README.md` therefore have indistinguishable rows. Binary additions and deletions also lack a visible status, and binary renames omit their old path.

### 7. A filtered-out pin is labeled as latest

- **Category:** plan deviation
- **Severity:** warning
- **Location:** `client/src/lib/change-history/ChangeTimeline.svelte:49-59,189-190`
- **Status:** resolved
- **Fix:** Label a filtered-out pin by its actual capture and reserve `latest` for the latest raw point.

Pin a change in one hub member, then filter to another member that did not change at that point. The pinned endpoint stays correct, but the readout calls it `latest` even when later captures exist. The displayed endpoint no longer describes the selected comparison.

### 8. Child branch labels ignore an available live leaf

- **Category:** plan deviation
- **Severity:** warning
- **Location:** `server/src/session-change-history/transcript.ts:64-71`, `server/src/ws-handler.ts:2082-2088`
- **Status:** resolved
- **Fix:** Use the live branch from an existing matching child view when available, without acquiring a view lease.

Navigating an open child to an earlier entry can change its live leaf without appending a transcript entry. History reads use the persisted leaf for children, so a capture on the abandoned branch remains labeled current until another entry is written.

### 9. An optional child end locator can discard a known anchor

- **Category:** plan deviation
- **Severity:** warning
- **Location:** `server/src/session-change-history/recorder.ts:122-134,184-187,232-237`, `server/src/session-change-history/transcript.ts:81-89`
- **Status:** resolved
- **Fix:** Fill a missing end-time session file from the same child's trusted start association.

A provider can supply a trusted session file at child start and omit that optional field at turn end. The recorder keeps the locator in the association but appends the unmodified end source to both histories. Transcript lookup reads only the point's locator and cannot resolve the otherwise valid anchor.

### 10. An unreadable oversized file makes the checkout unavailable

- **Category:** plan deviation
- **Severity:** warning
- **Location:** `server/src/session-change-history/git.ts:311-319,343-367,397-410`
- **Status:** resolved
- **Fix:** Record omission metadata from `lstat` before opening a regular file already known to exceed the limit.

The recorder opens a file before checking its size. A regular file over 10 MiB with unreadable contents has usable size and modification-time metadata, but its failed open marks the whole checkout unavailable. The plan requires the file to be recorded as omitted instead.

### 11. Recorder Git operations invoke checkout hooks

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/git.ts:388-392`, `server/src/session-change-history/recorder.ts:388-394,413-421`
- **Status:** resolved
- **Fix:** Isolate recorder-owned index and ref writes from checkout hooks without changing hooks for user Git commands.

Private-index updates invoke `post-index-change`, and retained-tree ref updates invoke `reference-transaction`. Those hooks can modify the user's checkout or index, trigger external automation, or reject capture. The private index alone does not make the operation read-only from the user's perspective.

### 12. An interrupted initial log cannot recover

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/log.ts:165-168,216-225,257-268`, `server/src/session-change-history/recorder.ts:319-333`
- **Status:** resolved
- **Fix:** Atomically publish a complete initial scope without replacing an existing log.

A crash after exclusive file creation but before the first complete line leaves an empty or incomplete log. Reads and appends reject it, while creating the scope again fails because the file exists. That root cannot record again, and its malformed log also aborts conservative orphan cleanup for other roots.

### 13. Session replacement can record under a provisional identity

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-manager.ts:650-653,1339,1485-1488,1697-1699`, `server/src/session-change-history/extension.ts:37-41,101-107`
- **Status:** resolved
- **Fix:** Freeze the final session identity after replacement setup and before startup dispatch.

Pi creates the runtime before running `newSession({ setup })`. If setup selects a different session file, the slot adopts the final identity, but the recorder retains the provisional ID and file. Root and child points then belong to a record the user did not open.

### 14. Trusted imported session IDs can fail storage validation

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/log.ts:133-136,150-152`, `server/src/session-change-history/recorder.ts:28-31,100-106`
- **Status:** resolved
- **Fix:** Encode trusted session IDs collision-free for storage while retaining the original ID for ownership checks.

Pi can open an imported session whose header ID is `import:42`, but the recorder rejects that ID instead of encoding it for the log and refs. The session runs without a baseline or history. Generated UUID identities are not affected.

### 15. Non-Git roots at mount boundaries lose child histories

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/git.ts:67-81,144-153`, `server/src/session-change-history/recorder.ts:115-118,197-199`
- **Status:** resolved
- **Fix:** Recognize Git's mount-boundary diagnostic as non-Git after checking the ancestry Git actually searched.

Git reports `not a git repository (or any parent up to mount point ...)` when discovery reaches a filesystem boundary. The recorder treats that confirmed non-Git root as unavailable. An outside Git child then gets no baseline or history, although non-Git roots must retain outside histories.

### 16. A symlink loop makes an entire hub unavailable

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/folder-registry.ts:414-422`
- **Status:** resolved
- **Fix:** Treat `ELOOP` and `ENOTDIR` from a member probe as confirmed non-members.

A top-level symlink that points to itself produces `ELOOP`. Strict membership discovery treats the error as incomplete and rejects the entire hub scope. Git can capture the symlink itself without following it, so the link need not prevent other checkouts from recording.

### 17. Newlines in worktree paths break hub discovery

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/hub-worktrees.ts:105-117,273-277`, `server/src/folder-registry.ts:536-541`
- **Status:** resolved
- **Fix:** Parse `git worktree list --porcelain -z` as NUL-delimited fields.

The shared worktree parser splits porcelain output on newlines. A checkout path containing a newline splits one record into several fields. The new strict recorder probe then fails to recognize the member and marks the entire hub scope incomplete.

### 18. Invalid UTF-8 filenames can collapse into one path

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/git.ts:218-239`
- **Status:** resolved
- **Fix:** Reject lossy path decoding and mark the observation unavailable.

Unix permits filenames that are not valid UTF-8. The decoder replaces invalid bytes with `�`, so such a name and a distinct valid filename containing that character can map to the same key. The recorder silently drops one path or reads the other path's contents.

### 19. A selected patch can include a different file

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/review.ts:355-383`
- **Status:** resolved
- **Fix:** Render only the validated raw change's exact old and new file pair before applying the preview limit.

Replace file `d` with directory `d` containing `d/f`, then select the deletion of `d`. Git treats the literal pathspec `d` as a directory prefix and returns patches for both `d` and `d/f`. The selected file's patch can therefore contain another file and use its preview budget.

### 20. Global Git attributes change historical comparisons

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/review.ts:145-151`, `server/src/git-process.ts:61-72`
- **Status:** resolved
- **Fix:** Disable the global attributes file for isolated review commands.

The temporary review repository still reads `$XDG_CONFIG_HOME/git/attributes`. Adding `*.txt -diff` there changes the same retained endpoints from a text diff with line counts to a binary change. A later user configuration change therefore changes historical review results.

### 21. Missing retained blobs produce inconsistent availability

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/review.ts:226-237,401-410,435-438`
- **Status:** resolved
- **Fix:** Apply one endpoint availability check to cached summaries, uncached summaries, and direct comparisons.

If an unchanged blob shared by two endpoints disappears, Git can still compute another file's delta. A warm history read reports the endpoint unavailable, while a cold read and a direct comparison report it available. The same damaged retained history therefore has conflicting results.

### 22. Remote session changes redirect an active review

- **Category:** code correctness
- **Severity:** warning
- **Location:** `client/src/lib/nav.ts:15-20`, `client/src/lib/stores/session-registry.svelte.ts:2466-2475,2517-2521,3637-3653`
- **Status:** resolved
- **Fix:** Suppress passive close and replacement navigation while a history route is active.

The review route blocks session-selection following, but remote close and fork events still navigate away from it. When another observer closes or replaces the live session, the first observer loses the active review and its local selection.

### 23. Repeated capture notifications can starve review loading

- **Category:** code correctness
- **Severity:** warning
- **Location:** `client/src/lib/change-history/review.svelte.ts:229-233,310-339`, `client/src/lib/change-history/ChangeHistoryReview.svelte:303-308`
- **Status:** resolved
- **Fix:** Coalesce notifications into one active history read and one pending refresh, while retaining the last successful view.

Each matching notification invalidates an in-flight response. If captures arrive faster than history reads finish, every successful response is discarded and the review stays loading until recording stops.

### 24. Scrubbing within one stop repeats the same comparison

- **Category:** code correctness
- **Severity:** warning
- **Location:** `client/src/lib/change-history/ChangeTimeline.svelte:74-78,115-136`, `client/src/lib/change-history/review.svelte.ts:384-402,552-569`
- **Status:** resolved
- **Fix:** Skip unchanged endpoint selections or share the in-flight comparison for the same key.

Pointer movement calls `seek` even when it still resolves to the same stop. Before the first comparison returns, repeated movements send duplicate requests and invalidate earlier replies. A short drag can queue many identical Git comparisons.

### 25. Every captured file starts a serial Git process

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/git.ts:374-386`, `server/src/session-change-history/recorder.ts:397-401,411-414`
- **Status:** resolved
- **Fix:** Hash the verified buffers, batch-check object presence, and write only missing blobs.

An unchanged checkout with 10,000 eligible regular files starts 10,000 awaited `git hash-object` processes on every capture. The turn waits for all of them, and other sessions sharing the Git storage wait for the same queue. This cost grows with the full checkout, not the changed files.

### 26. Cached history reads repeat Git setup and object walks

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/review.ts:129-153,162-181,327-335,401-409`
- **Status:** resolved
- **Fix:** Reuse one Git context per checkout and verify each distinct tree once per history read.

Cached adjacent summaries still initialize a temporary repository and verify endpoint objects for each pair. A warm read of five points with only two distinct trees launched 17 Git processes. Longer histories and multiple observers multiply this work on every refresh.

### 27. Anchor availability scans ancestry for every point

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/ws-handler.ts:2137-2144`, `server/src/session-change-history/transcript.ts:77-103,112-120`
- **Status:** resolved
- **Fix:** Index point IDs and memoize ancestry validity, then construct a branch only for a transcript request.

A history read walks the session ancestry again for each anchor. In a linear transcript, 100 anchors caused 5,250 entry lookups and 200 caused 20,500. This quadratic work delays opening and refreshing long histories even when no transcript is opened.

### 28. Every capture replays the full history log

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/log.ts:155-177`, `server/src/session-change-history/recorder.ts:125-151,174-193,357-359`
- **Status:** resolved
- **Fix:** Stream log recovery and maintain the recovered scope, associations, point IDs, and release state after durable appends.

Even an established baseline requires parsing the entire JSONL log on the turn gate. Total parsing work grows quadratically with session length. A log beyond Node's maximum string length also cannot be read for recording or ref cleanup.

### 29. Archived patch reads repeatedly parse the full transcript

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/ws-handler.ts:2082-2098,2108-2109`, `server/src/session-change-history/transcript.ts:156-160`
- **Status:** resolved
- **Fix:** Read only the session header for identity validation on archived history requests.

Every archived comparison and patch request reads and parses the whole session file to check its header. Selecting files in a long session repeatedly parses unrelated tool outputs and images before serving each patch.

### 30. Group execute permission creates a false Git change

- **Category:** code correctness
- **Severity:** nit
- **Location:** `server/src/session-change-history/git.ts:337`
- **Status:** resolved
- **Fix:** Use the owner-execute bit, `0o100`, for Git's regular-file tree mode.

The recorder treats any execute bit as executable. A mode change from `0644` to `0654` therefore creates a history change, although Git records both files as `100644`.
