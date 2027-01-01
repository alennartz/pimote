# DR-068: Archive is a closed conversation state

## Status

Accepted

## Context

Opening a conversation used to clear its archive flag. A stale browser tab that restored a conversation from local storage could therefore unarchive it on boot, creating archive ping-pong across clients. The observer redesign also makes an archive operation span several live clients, so metadata alone cannot describe the resulting state.

## Decision

Archiving a live conversation closes every observer through the normal close path, resolves pending extension UI, disposes the runtime, and emits `conversation_closed` with reason `archived` before publishing the archived metadata. An unarchive operation clears only the archive flag; it does not reopen or recreate the runtime. Any soft open of an archived conversation rejects with `conversation_archived` before hooks, attachment, or restore work and never clears the flag. Resuming requires an explicit unarchive, including the one triggered by sending a message.

We rejected implicit unarchive because stale local restores would keep resurrecting archived conversations. We rejected changing only the metadata because a working runtime and connected observers would survive an operation that users understand as closure. We rejected silently dropping an archived open because clients need a stable error to remove the conversation from their restore set while retaining any local transcript.

**Archived reading.** Closed here means closed to execution, not hidden from navigation. Reading a saved transcript does not attach an observer or require a task checkout. A browser-local preview would break the shared selection in DR-088. Instead the profile distinguishes archive views from runtime links, and a reconnect can only restore an archive view still held by the user. Reading never supplies work for automatic advancement.

## Consequences

- Archiving closes every connected observer, including observers on other devices. Aborting active work requires explicit confirmation.
- Unarchive is a metadata operation, so the next open starts a fresh live slot while persisted conversation data remains available.
- Clients must handle `conversation_archived` and stop restoring the live conversation. An explicit archive view has its own lifetime, protected by active readers and unsent drafts.
- Archive and open are serialized so an open cannot attach during runtime disposal.

## References

- Conversation ownership plan (final artifact at commit `95003b461e61e30783253a5e442b0b9b3e451353`) — Archive, open, and archived restore decisions
- Shared observer brainstorm (artifact at commit `659388db604377ea8d6bd21de5ddb25b4ec66df4`) — Archive ping-pong problem and explicit unarchive direction
