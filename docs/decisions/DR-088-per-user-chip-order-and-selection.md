# DR-088: Open-conversation order and selection are per-user profile state

## Status

Accepted

## Context

The per-user open-conversation pull moved `pimote:activeConversations` into the server: `UserProfiles` holds one JSON document keyed by user, mutations are `link`/`unlink`/`unlinkAll`, and `user_conversations_changed` pushes the resulting set to that user's other connections. Two facts stayed local.

**Chip order was implicit.** The client rendered `activeConversations` in `Object.values` insertion order, so the bar's order depended on the order this page happened to load conversations. Reopening a conversation, or opening the app on a second device, reshuffled the bar.

**Selection was per connection.** `view_conversation` set `viewedConversationId` on the socket and cleared `needsAttention` on the slot. Two connections of one user could sit on different conversations, and the user had no way to say "this is the conversation I am on" once and have both follow.

The profile mutations were deliberately per-conversation operations that commute, so two connections could open and close conversations concurrently without dropping each other's changes. A whole-list order does not commute: it is one fact about the whole sequence.

## Decision

**Both facts live in the user profile, beside the open-conversation set.**

Order is a whole-order write, versioned. The client owns the resulting order, sends the full ordered id list plus the `orderVersion` it computed against, and the server persists it after normalizing it to the set: ids outside the set drop, and set members the list omits append. A write whose `baseVersion` is no longer current is refused and the actor is handed the current facts.

Selection is one fact per user. `view_conversation` sets it, and `user_conversations_changed` carries it beside the set and the order, so a selection change reaches every connection of that user through the one event and one reconcile path the pull already had. A selected conversation is always a member of the set: viewing a conversation the profile does not hold links it first. Because selection is user-level, attention is too — selecting clears `needsAttention` for the whole user, not just the socket that clicked.

A connection receiving a selection it does not show navigates there. The follow is a navigation, not a prompt: the receiving view changes even mid-task, the pending run continues, and unsent text and open dialogs are kept for the return. A connection that reconnects lands on the user's selected conversation from the connect burst, so missed follows are never replayed one by one.

The versioned order remains part of the profile protocol. The current work queue uses rotation ordering rather than a draggable conversation-chip rail.

We rejected reusing per-conversation commuting ops for order (a move operation against an implicit order leaves two connections disagreeing about what the sequence was), requiring the client to send move offsets, and merging per-client order fragments: the first is not expressible as a commuting op, and the other two buy correctness for a case — two reorders inside one round trip — that costs more than the loss it prevents.

We rejected a separate `selection_changed` event. Selection changes far more often than the set, so a dedicated event would be lighter, but it also splits the reconcile path in two for a client that must already apply set changes.

We rejected keeping selection per connection and syncing it as a hint. The user's intent is to be on one conversation across devices; a highlight-only model leaves every device on a different conversation and the bar divided.

## Consequences

- A reorder is a rare write next to open and close, and its loser loses only the order. This is the first deliberate departure from the commuting-ops convention; a second whole-set mutation elsewhere would end that convention rather than extend it.
- Every selection change re-delivers the full profile event to every connection of the user, and each of them navigates. That is the accepted cost of one code path.
- A connection can have its view replaced by another connection's selection. This is a real daily-UX change: the pending run is untouched, and drafts are preserved, but the view moves.
- When a conversation is linked, its ID appends to the stored order. This does not dictate where a new conversation appears in the work queue.
- The stored order and the stored selection are normalized on load and on every set mutation, so a conversation dropped by close, archive, delete, rekey, or the boot sweep leaves no stale id behind.
