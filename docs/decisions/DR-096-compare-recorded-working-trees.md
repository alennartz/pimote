# DR-096: Compare Recorded Working Trees

## Status

Accepted

## Context

A conversation can start with uncommitted work, commit changes during the conversation, and later undo an edit. A diff against HEAD includes pre-existing dirt and can lose committed conversation work. Concatenating tool patches cannot reliably represent external edits or the net difference between arbitrary endpoints.

## Decision

Capture working-tree contents as Git trees through a recorder-owned private index. The real index determines tracked-path eligibility, and Git ignore rules determine eligible untracked paths. The recorder reads working-tree content rather than staged blobs and leaves the real index unchanged. Compare the selected recorded trees to produce a net diff, rather than comparing against HEAD or replaying tool patches.

## Consequences

Endpoint comparisons can preserve committed conversation changes and exclude unchanged work already present at the baseline. Intermediate observations retain changes later undone. Historical contents enter Git's object database, including eligible uncommitted files, and distinct snapshots consume storage. Files over the capture size limit have metadata but no captured contents. Concurrent edits can be observed at different times, and later ignore-rule changes affect later captures rather than rewriting earlier ones.
