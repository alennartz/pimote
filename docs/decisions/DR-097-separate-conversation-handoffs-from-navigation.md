# DR-097: Separate shared handoffs from personal navigation

## Status

Accepted

## Context

An idle agent may have asked a question in prose, returned a result for review, or finished its assignment. Selection clears the legacy attention indicator. It cannot resolve a request, and one participant reading a conversation must not consume another participant's work. In shared chat even a successful post can sit on hold before reaching Pi.

## Decision

Record handoffs against root conversation identities. Default to Waiting after work unless the agent explicitly declares completion and settles. Keep the user's park and lock choices outside that shared state. Put Done before Waiting and order each group by handoff time rather than rearranging profile order. Only attribute advancement to a contribution when Pi takes it, and let the web client decide whether the originating view can still yield.

Keep task retirement separate from declaration. A whole-task decision names the scope reviewed, including detached conversations. Revalidate that scope under admission rather than interpreting a conversation archive as permission to remove a checkout when it happens to be the last one.

## Consequences

Agents that never declare completion leave work in Waiting. Clients need both a current snapshot and a delivery signal; replaying state alone must not move a reader. A concurrent change to a sibling can require another review, even if the worktree itself is clean.
