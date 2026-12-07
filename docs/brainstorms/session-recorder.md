# Session change history

## Idea

After a long coding session, a reviewer wants to see what changed overall, then narrow the interval and reread the conversation that explains an edit. A file list cannot distinguish two edits to the same file. A final diff cannot explain an edit that was later undone.

## Context

The branch info describes the checkout now. The branch explorer helps find conversation messages. Neither tells a reviewer which lines differed between two uncommitted points in a session. Pi already provides an awaited `turn_end` extension hook after each response and its tools, with the persisted assistant `messageEntryId`.

## Key decisions

- Open a dedicated change-history view from the session’s Git branch info. First show the net diff from session start to the latest recorded snapshot. This excludes pre-existing dirty work from the delta and includes work committed during the session. Below the diff, a scrollable timeline lets the reviewer seek one change at a time. The default playhead shows the diff from the preceding distinct tree. Clip mode compares a selected range. On mobile, swiping is the only gesture on the timeline, including when adjusting a clip endpoint. Message navigation remains a secondary action.
- Space stops by change number, not elapsed time. Each nonempty delta takes one equal step, so idle time adds no travel. Annotate changes with recorded time, changed files, and lines added or removed. Do not invent change titles.
- Record the starting working tree, then snapshots at assistant-message boundaries after associated tool effects. Do not wait until the entire run settles. Record the snapshots, but omit unchanged steps from both timeline modes. Only collapse consecutive identical trees. A revert to an earlier tree is a new change. Do not split a message into individual tool calls.
- Compare the actual Git trees at the endpoints. Show file changes and line-level diffs, not a concatenation of intermediate patches. A change undone between endpoints disappears from that diff but remains available at its intermediate snapshot. The comparison includes concurrent edits in that checkout and makes no authorship claim.
- Keep a single chronological timeline per session identity. Tree navigation changes the conversation path, not the checkout. Keep abandoned-branch points selectable and mark them. From either endpoint, show its transcript context without changing the active branch.
- Recording is read-only with respect to the user’s index, checkout, commits and branch. An unsuccessful capture is not an empty diff. Do not build a recovery workflow. A folder without Git still works normally. Retain history for archived and resumed sessions without unbounded storage.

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
