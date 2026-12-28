# DR-102: Reconcile alerts by pending ID, not by replaying events

## Status

Accepted

## Context

Web Push (DR-002) can reach a sleeping device that cannot reach its Pimote server. A question might be answered elsewhere before its push arrives. Sending a second push that just cancels the first requires both messages to arrive in order, and a browser subscription requires user-visible pushes. The verified phone channel (DR-101) only exists while the browser is running.

## Decision

A push may present a new alert. A profile snapshot may only remove alerts, never recreate them: a swipe is local, while reading a reply or resolving a question changes the server’s pending set. A snapshot covers all IDs through its version and cannot invalidate a newer push. Include the complete ID set on ordinary pushes when it fits, never a truncated set. Live clients use the same rule over the existing WebSocket and phone channel.

Only subscribers that explicitly support silent updates receive coalesced invalidations. Keep browser and native subscriptions independent. Requiring a server round trip before displaying every alert would lose notifications outside the server’s network; a permanent Android socket would cost battery without guaranteeing delivery.

## Consequences

If the last update is lost, Android can check again while alerts are visible. A closed browser may not catch up until the next push or reconnect. Bound delivery and display lifetimes even if that hides an unanswered question: the work queue, not a notification, owns the outstanding work.
