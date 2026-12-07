# Session change history

## Idea

After a long coding session, a reviewer wants to see what changed overall, then narrow the interval and reread the conversation that explains an edit. A file list cannot distinguish two edits to the same file. A final diff cannot explain an edit that was later undone.

## Context

The branch info describes the checkout now. The branch explorer helps find conversation messages. Neither tells a reviewer which lines differed between two uncommitted points in a session. Pi already provides an awaited `turn_end` extension hook after each response and its tools, with the persisted assistant `messageEntryId`.

## Key decisions

- Open a dedicated change-history view from the session’s Git branch info. First show the net diff from session start to the latest recorded snapshot. This excludes pre-existing dirty work from the delta and includes work committed during the session. Below the diff, a scrollable timeline lets the reviewer seek one change at a time. The default playhead shows the diff from the preceding distinct tree. To compare a range, seek to a change, choose **Start range here**, then seek to the other endpoint. The start stays pinned. **End at latest** moves only the end to the latest recorded change. **Start at baseline** moves only the start to the session baseline. A mobile swipe moves the playhead without first choosing a handle.
- In the overview, group changed files under their repository directories. Show each file’s added and removed line counts for the session-wide comparison. Selecting a file shows its patch, so a reviewer can start with a familiar path instead of scrolling through unrelated diffs.
- Space stops by change number, not elapsed time. Each nonempty delta takes one equal step, so idle time adds no travel. Use one compact rail, not a second row of change numbers. Annotate changes with recorded time, changed files, and lines added or removed. Do not invent change titles or use assistant prose as a description.
- Record the starting working tree, then snapshots at assistant-message boundaries after associated tool effects. Do not wait until the entire run settles. Record the snapshots, but omit unchanged steps from both timeline modes. Only collapse consecutive identical trees. A revert to an earlier tree is a new change. Do not split a message into individual tool calls.
- Compare the actual Git trees at the endpoints. Show file changes and line-level diffs, not a concatenation of intermediate patches. A change undone between endpoints disappears from that diff but remains available at its intermediate snapshot. The comparison includes concurrent edits in that checkout and makes no authorship claim.
- Keep a single chronological timeline per session identity. Tree navigation changes the conversation path, not the checkout. Keep abandoned-branch points selectable and mark them. Right-click or long-press a diff to open its context menu. **Show in transcript** leaves the review and scrolls to the recorded message. Use the saved message ID, never a text match. Do not show a message preview or resume a branch to inspect it.
- Recording is read-only with respect to the user’s index, checkout, commits and branch. An unsuccessful capture is not an empty diff. Do not build a recovery workflow. A folder without Git still works normally. Retain history for archived and resumed sessions without unbounded storage.

## Hub review

One repository filter applies to the overview and timeline. Default to all repositories. Select one repository or any combination without creating named groups. The filter changes the review, not capture. Group file paths by repository and compute counts for the selected repositories only.

Keep one chronological timeline. A capture that changed two selected repositories contributes one stop. Omit a stop if none of the selected repositories changed. Changing the filter does not move pinned range endpoints. If those endpoints match across the selected repositories, show an empty diff.

## Capture scope

A hub session includes its own checkout and its direct Git members. Paths in member diffs appear under the member directory. Parent and subagent turn boundaries request snapshots for one root timeline. A child working outside the root checkout and its direct Git members still triggers capture, but its checkout does not enter the review. A point identifies the turn that requested capture, not the author of every change. Serialize captures in the same Git repository. Do not lock out editors or other agents. A capture can observe concurrent edits at different times across files or checkouts.

Record working-tree contents for tracked paths and non-ignored untracked paths. Stage them only in the recorder’s private index. Retain the resulting trees in the checkout’s Git database with Pimote refs, not commits. At each capture, use the real index and Git’s ignore rules to determine eligibility. A previous entry in the private index does not make a path tracked for this purpose.

If an untracked file later becomes ignored, omit it from the next snapshot. Earlier snapshots and comparisons do not change. The timeline can show both its addition and its later removal from the snapshot even if the file remains on disk. Defer any retrospective hiding until actual use shows a need.

## Storage and lifecycle

Keep one append-only JSONL log per root session in Pimote’s state directory, outside the checkout and separate from Pi’s transcript. Append one record per capture. Store the triggering session and message IDs, capture time, and tree IDs by checkout. The log does not contain file contents or patches. A growing timeline does not fit Pimote’s whole-document JSON store, which rewrites all prior entries on each update.

Retain the log and its Git trees for the lifetime of the root session record. Rename, archive, resume, and idle reap do not expire captures. Session deletion releases the session’s refs. Git shares identical objects across sessions. Distinct intermediate versions remain reachable while any session still retains them. There is no separate age or count limit.

The my-pi subagent provider delivers an awaited child-turn notification to Pimote without requiring an open child view. Pimote owns capture for both root and child triggers. Standalone my-pi sessions without a Pimote recorder do not record snapshots.

## Alternatives and tensions

A per-run snapshot loses edits made and undone before settlement. A per-tool snapshot splits one response into multiple review points. An awaited Pi extension at `turn_end` matches the reviewer’s unit of work and prevents this session’s next turn racing the snapshot. The cost is one capture between turns. A background observer avoids the wait but cannot guarantee that boundary.

A diff against HEAD answers a different question: a commit during the session would erase work from the summary. Comparing the baseline tree to the latest tree keeps that work visible. Neither endpoint attributes edits to a particular writer.

## Success and edges

Start with an already dirty checkout. Take the baseline at the first `turn_start`. Add a line at B, remove it at C, and commit an unrelated edit. Start→C shows only the net new edit. B→C still shows the deletion. Both endpoints link to the corresponding conversation context where available. After Redo, B remains inspectable without changing the active conversation. Reopening the session preserves these comparisons. No capture changes staged files or creates a commit.

## Direction

Ship human review in the PWA. Use a private index for working-tree snapshots. Keep separate subagent timelines, Android changes, restore, and automated review out of this increment.

## Open questions

### Sharp questions for architecture

- How does the Pi extension retain trees and message anchors across a session reload without duplicating the baseline?
- How will retained snapshots survive Git garbage collection and session archive while bounding cost? Which objects or files must never enter a snapshot?
- How will the view present historical off-branch context without switching the live session? What stable limits and fallbacks apply to large or binary diffs?

### Fog

How tightly a long run of distinct changes can fit on the timeline before scrolling becomes cumbersome remains open.
