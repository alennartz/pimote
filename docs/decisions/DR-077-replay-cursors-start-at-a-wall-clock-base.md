# DR-077: Scope replay cursors to a buffer identity

## Status

Accepted. The original wall-clock-only check was superseded by the replay ID in `f4b5de16`.

## Context

A conversation ID outlives its live `EventBuffer`. An idle slot can be reaped, a restart drops the old slots, and a voice call can reopen a dormant conversation. Another observer may already have advanced the new buffer by the time a prior observer returns. A cursor from the retired buffer can fall within the new buffer’s numeric range. Replaying from that position can silently apply unrelated events, or falsely report that the client is caught up.

The original wall-clock base reduced collisions but could not rule them out, for example after a backward clock adjustment. A process counter resets on restart, and persisting cursors with the conversation would add writes to solve a reconnect-only problem.

## Decision

Pair each replay cursor with the buffer’s UUID. A reconnect sends `lastCursor` and `lastReplayId`. Replay requires a matching ID and a safe integer cursor in the retained range. A missing or mismatched ID or an unusable cursor takes the snapshot path. Full resyncs carry a new replay position and identity so the next reconnect can resume from that snapshot. The numeric cursor still advances within a buffer; its wall-clock starting value is not proof of identity.

## Consequences

Every client that supports replay needs to carry both values. Older clients without an ID get a snapshot rather than risking a replay against a different buffer. No cursor state needs to be persisted with the session file.
