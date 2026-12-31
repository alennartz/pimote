# DR-095: Await Turn Boundaries for Conversation Observations

## Status

Accepted

## Context

A reviewer needs to inspect changes that were later undone. One observation when a run settles can miss those changes. Observing each tool call instead would split one assistant response into several review points. Managed children can also change files while no child view is open. A browser or view observer cannot guarantee those boundaries.

## Decision

Pimote awaits an attempt to establish a baseline at the first eligible root or managed-child turn start, then observes turn ends. Its Pi extension performs the root capture. Optional my-pi provider subscriptions forward managed child turn starts and ends to the Pimote recorder, including unwatched and held children. A child start attempts any needed baseline before its tool effects. The end carries a persisted message anchor.

## Consequences

The recorder observes the review unit without requiring a connected client or a child view. Capture adds latency at turn boundaries. A provider without the corresponding optional subscription cannot deliver that boundary, but continues to work. Capture failures do not fail the turn. Concurrent writers remain free to edit, so an observation is not an atomic workspace snapshot or a claim of authorship.
