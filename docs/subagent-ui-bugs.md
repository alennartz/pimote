# Subagent UI bugs

## BUG-011: Live children without parent spawn entries

**Status:** Partially fixed.

Subagents appeared in the sidepane without a corresponding spawning entry in the parent transcript.

UI-initiated resurrection and manual teardown send a custom `subagents` message for the next turn without triggering one. Typed details let the provider render cards from the saved message on every load (DR-094). Model-issued root spawns retain their existing entries.

Nested spawns and resurrections remain visible only in the spawning child's transcript. The root transcript still lacks an entry for those descendants. A root entry needs explicit child attribution and durable cross-session provenance to avoid attributing the operation to the root.
