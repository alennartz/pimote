# Session change history

## Idea

After a long coding session, a reviewer wants to see what changed overall, then narrow the interval and reread the conversation that explains an edit. A file list cannot distinguish two edits to the same file. A final diff cannot explain an edit that was later undone.

## Key decisions

- Open a dedicated change-history view from the session’s Git branch info. First show the net diff from session start to the latest recorded snapshot. This excludes pre-existing dirty work from the delta and includes work committed during the session. The second level exposes the timeline and the same diff for any selected endpoints.
- Record the starting working tree, then snapshots at assistant-message boundaries after associated tool effects. Do not wait until the entire run settles. Preserve the message points even when they share an unchanged tree. Do not split a message into individual tool calls.
- Compare the actual Git trees at the endpoints. Show file changes and line-level diffs, not a concatenation of intermediate patches. A change undone between endpoints disappears from that diff but remains available at its intermediate snapshot. The comparison includes concurrent edits in that checkout and makes no authorship claim.
- Keep a single chronological timeline per session identity. Tree navigation changes the conversation path, not the checkout. Keep abandoned-branch points selectable and mark them. From either endpoint, show its transcript context without changing the active branch.
- Recording is read-only with respect to the user’s index, checkout, commits and branch. Capture failures leave visible gaps, not invented empty diffs. A folder without Git still works normally. Retain history for archived and resumed sessions without unbounded storage.

## Direction

Ship human review in the PWA. Use a private index for working-tree snapshots. Keep separate subagent timelines, Android changes, restore, and automated review out of this increment.

## Open questions

### Sharp questions for architecture

- What event pairs a persisted assistant message anchor with the completion of its tool effects, before later edits can obscure the boundary?
- How can capture preserve order, avoid blocking session completion, and make skipped captures explicit under load?
- How will retained snapshots survive Git garbage collection and session archive while bounding cost? Which objects or files must never enter a snapshot?
- How will the view present historical off-branch context without switching the live session? What stable limits and fallbacks apply to large or binary diffs?

### Fog

How much timeline density becomes distracting in a long session is not yet known. Retaining a point does not require giving every unchanged point equal visual weight.
