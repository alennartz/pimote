# Review: Session recorder fixes

**Plan:** `docs/plans/session-recorder.md`  
**Prior review:** `d0a80347:docs/reviews/session-recorder.md`  
**Pimote diff range:** `d0a80347796d2cf836a3bf9a2a1598c15e0cc0ab..f0c75b18c7f9be259866d38fcecfe911f7b7cb50`  
**my-pi diff range:** `886f98997293765cffedb108b69d51b74aced448..d0c2e450a7fbdf222a1b6a5b502fe10425e36b85`  
**Date:** 2026-12-08

## Summary

The fixes resolve most prior reproductions, including detached tool results, unsafe enumeration warnings, and the reported timeline gaps. Two remaining defects can capture the wrong checkout or release another session's retained refs. The follow-up also found incomplete handling of some session identities, Git configurations, and long histories.

The verification covered all 30 prior findings and the feature-owned fix changes. It used isolated Git and runtime probes, not application test suites or a browser journey.

## Findings

### 1. A non-UTF-8 checkout locator can select another repository

- **Category:** code correctness
- **Severity:** critical
- **Location:** `server/src/session-change-history/git.ts:32-35,104-120,165-171`
- **Status:** resolved
- **Fix:** Resolve and decode checkout and Git storage paths losslessly, and reject paths that cannot be represented safely.

A valid symlink alias can point to a checkout whose canonical path contains invalid UTF-8. String decoding replaces the invalid byte with `�`. If another checkout exists at that replacement-character path, discovery captures its files instead. The later identity check validates the wrong checkout against itself.

### 2. Case-folding Git storage can merge different roots' refs

- **Category:** code correctness
- **Severity:** critical
- **Location:** `server/src/session-change-history/log.ts:147-159`, `server/src/session-change-history/recorder.ts:393-405,429-433`
- **Status:** resolved
- **Fix:** Use a case-independent, collision-safe ref namespace for new identities and preserve verified legacy lookup.

Imported IDs `Ā` and `Ũ` encode as `%AAE` and `%aAE`. On a case-folding Git volume, both ref directories alias even when their session logs are distinct. Releasing the first root enumerates and deletes both roots' refs. The second root then loses protection for its recorded trees, which can be removed by Git garbage collection.

### 3. Lexical symlink resolution can omit a hub member

- **Category:** plan deviation
- **Severity:** warning
- **Location:** `server/src/folder-registry.ts:413-440`, `server/src/session-change-history/git.ts:165-207`
- **Status:** resolved
- **Fix:** Probe live members with `stat` and `realpath` on the member link itself, and treat unresolved targets conservatively.

A symlink target can contain a symlink followed by `..`. Filesystem resolution follows the link before applying `..`, but lexical normalization does not. If the resulting lexical target is absent, discovery silently omits the actual Git member and freezes an incomplete baseline scope.

### 4. A resurrected child's live branch can be missed

- **Category:** plan deviation
- **Severity:** warning
- **Location:** `server/src/subagent-host.ts:685-704`, `server/src/session-change-history/transcript.ts:170-177`
- **Status:** resolved
- **Fix:** When the recorded path has no matching view, use a unique existing view with the same session ID and trusted file.

A child can be removed and resurrected under a new path while retaining its session ID and file. An older capture still names the original path. If the open child navigates backward without appending an entry, lookup misses its live leaf and can label the abandoned capture as current.

### 5. Recorder commands still execute a filesystem-monitor hook

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/git-process.ts:93-98`, `server/src/session-change-history/git.ts:239-242,402,427,460-465`
- **Status:** resolved
- **Fix:** Disable `core.fsmonitor` for recorder-owned index operations without changing user Git configuration.

`core.hooksPath` does not disable an executable named by `core.fsmonitor`. A capture can therefore run user automation despite the hook isolation. In an isolated probe, a configured monitor modified a tracked file during capture. Reporting the capture unavailable did not undo those writes.

### 6. Partial-clone captures can contact the remote for every new blob

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/git.ts:430-455`
- **Status:** resolved
- **Fix:** Disable lazy fetching for object-presence checks, or bypass the check for promisor repositories and write verified bytes locally.

In a partial clone, `git cat-file --batch-check` can fetch missing object IDs from the promisor remote. A probe with three new working-file hashes sent three fetch requests containing those hashes. This exposes unpublished content identifiers and puts remote latency on the awaited turn boundary.

### 7. Storage key limits reject usable imported identities

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/log.ts:137-159,279-284`
- **Status:** resolved
- **Fix:** Separate legacy log lookup from ref-creation limits and use a compact, owner-verified mapping for long new identities.

An imported ID of 94 ASCII characters can exceed the encoded storage-name limit and cannot record a baseline. The new ref-length check also rejects an existing legacy log whose filename is valid but whose escaped ref component would be too long. That log can no longer be read or deleted through the recorder.

### 8. A published temporary log can survive session deletion

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/log.ts:364-380,400-403,439-451`
- **Status:** resolved
- **Fix:** On deletion, remove recorder-owned temporary names verified to share the canonical log's inode.

A crash between linking the complete initial log and unlinking its temporary name leaves two hard links to the same file. Later appends update both names. Deleting the root removes the canonical log but leaves the hidden temporary copy and its later records on disk.

### 9. Damaged blob contents can still appear available

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/review.ts:186-203,393-400,473-480`
- **Status:** resolved
- **Fix:** Verify that retained blob contents can be read, while deduplicating checks for the same object.

`cat-file --batch-check` can identify a loose blob from its intact header even when the body is truncated. A warm history read then reports an available delta, while a cold read and direct comparison report it unavailable. Availability remains inconsistent for damaged retained content.

### 10. Range comparisons walk every intermediate tree separately

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/review.ts:352-362,497-503`
- **Status:** resolved
- **Fix:** Batch verification of distinct intermediate trees while retaining the incomplete-range indication.

A range read checks each intermediate tree with separate recursive `ls-tree` and `cat-file` processes. In an isolated 100-point history, a two-point comparison took 68 ms and the full range took 2,491 ms, although both changed one file. Each wider range repeats the intermediate walks.

### 11. Rotating through 65 roots evicts the write cursor

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/log.ts:264-271,405-415,451-458`, `server/src/session-change-history/recorder.ts:120-130`
- **Status:** resolved
- **Fix:** Retain compact active-writer state separately from the bounded cache of full review histories.

The 64-entry cache evicts both the history and its write cursor. With 65 roots receiving turns in round-robin order, every next access reloads that root's full log. The turn gate again accumulates quadratic parsing work as those histories grow, without any review reads.

### 12. New child paths repeatedly load the same transcript

- **Category:** code correctness
- **Severity:** warning
- **Location:** `server/src/session-change-history/transcript.ts:151-177`, `server/src/ws-handler.ts:2142-2147`
- **Status:** resolved
- **Fix:** Cache parsed sessions and ancestry indexes by trusted file and session ID, then resolve each live child path separately.

The snapshot cache key includes the recorded child path. Repeatedly resurrecting one child under new paths therefore loads the same session file and builds the same indexes once per path. Twenty paths for a 10 MiB transcript require about 200 MiB of transcript reads for one history request.

## Prior Finding Verification

| Prior finding                      | Result  | Evidence                                                                                                                                      |
| ---------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Detached tool results           | Fixed   | The recorded turn end includes persisted results, and the detached renderer builds tool executions. Ambiguous legacy chains remain unguessed. |
| 2. Enumeration warnings            | Fixed   | Both eligibility queries reject diagnostics instead of accepting an incomplete file list.                                                     |
| 3. Hidden capture gaps             | Fixed   | Timeline mode exposes the latest raw endpoint and displays unavailable gaps.                                                                  |
| 4. Seek after failed baseline      | Fixed   | The reported single-checkout case uses the preceding available observation and marks the gap.                                                 |
| 5. Unknown totals                  | Fixed   | Unavailable totals and partial timeline annotations are marked as unknown.                                                                    |
| 6. Timeline file identity          | Fixed   | Timeline rows show checkout, status, and the old rename path.                                                                                 |
| 7. Filtered pin label              | Fixed   | A filtered-out pin is identified by its capture and time.                                                                                     |
| 8. Live child branch               | Partial | Matching paths use the live leaf, but a new resurrection path can hide it. See finding 4.                                                     |
| 9. Missing child end locator       | Fixed   | The recorder fills the locator from the trusted child association.                                                                            |
| 10. Unreadable oversized file      | Fixed   | Size and modification time are recorded before opening an already-oversized file.                                                             |
| 11. Recorder Git hooks             | Partial | The reported index and ref hooks are isolated, but a filesystem-monitor hook still runs. See finding 5.                                       |
| 12. Interrupted initial log        | Fixed   | A complete scope is published without replacing an existing partial legacy log. A separate temporary-link cleanup issue remains in finding 8. |
| 13. Provisional session identity   | Fixed   | The final replacement identity is frozen before startup dispatch.                                                                             |
| 14. Imported session IDs           | Partial | Short unsafe IDs work, but length limits and case-folding storage remain problematic. See findings 2 and 7.                                   |
| 15. Non-Git mount boundary         | Fixed   | Discovery recognizes the mount-boundary result and checks the searched ancestry.                                                              |
| 16. Symlink loop                   | Fixed   | Direct `ELOOP` and `ENOTDIR` probes no longer invalidate the hub. Finding 3 covers a separate resolution error.                               |
| 17. Newline worktree paths         | Fixed   | Worktree discovery parses NUL-delimited porcelain output.                                                                                     |
| 18. Invalid UTF-8 filenames        | Fixed   | File entries use strict decoding. Finding 1 covers checkout and storage locators.                                                             |
| 19. Patch membership               | Fixed   | Patches are generated from temporary trees containing only the selected file pair.                                                            |
| 20. Global Git attributes          | Fixed   | Isolated review commands no longer use the user's global attributes file.                                                                     |
| 21. Missing retained blobs         | Fixed   | Warm and cold history, comparison, and patch reads agree when an object is missing. Finding 9 covers damaged object bodies.                   |
| 22. Remote review redirect         | Fixed   | Passive close and replacement navigation respects the review route.                                                                           |
| 23. Notification starvation        | Fixed   | History reads are coalesced and completed views remain available.                                                                             |
| 24. Repeated same-stop comparisons | Fixed   | An unchanged pending or completed selection does not issue another comparison.                                                                |
| 25. Per-file Git processes         | Fixed   | Ordinary local captures hash verified buffers and batch object-presence checks. Finding 6 covers promisor fetches.                            |
| 26. Warm history Git walks         | Fixed   | One checkout context and distinct-tree checks replace per-pair setup. Finding 10 covers direct range reads.                                   |
| 27. Anchor ancestry scans          | Partial | Per-point ancestry checks are cached, but distinct child paths reload the same session. See finding 12.                                       |
| 28. Full log replay                | Partial | Resident roots use incremental state, but rotating through 65 roots evicts the cursor. See finding 11.                                        |
| 29. Archived transcript parsing    | Fixed   | Identity checks read through the session header rather than parsing the full transcript.                                                      |
| 30. Execute-bit handling           | Fixed   | Tree mode uses the owner-execute bit.                                                                                                         |
