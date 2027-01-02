# DR-106: Share work, not queue membership

## Status

Accepted

## Context

A mention could make a running assignment look idle to its recipient. An open Team board without a mention and an archived transcript needed a navigation-only phase, yet both occupied the same place in the queue as assignments. Importing an external issue exposed the opposite problem: the work can exist before anyone has a conversation, checkout or queue entry for it.

## Decision

The source identifies the work. Pimote owns its shared state (New, Active, Blocked or Done) and parking. Membership and locks belong to each user. Native sources map their own lifecycle to those states. An open conversation contributes one item, even when archived. A mention opens the conversation; it never changes the state for one observer. An idle Team board is Blocked for everyone who keeps it open.

An extension supplies metadata under a stable source and external ID. Pimote preserves local work independently of source availability. An import is neither an assignment nor a lifecycle transition. Extensions choose which changes to synchronize through explicit requests and source-scoped events. Replacing all work from each import would lose local activity whenever a source returned a partial list.

## Consequences

A board can compete for attention even if its latest post addressed someone else. Close it to leave just your own queue; parking it delays everyone. This keeps scheduling independent of mentions and avoids a second navigation system. A source can receive the same event more than once and must tolerate retries; an unavailable tracker cannot block a local change.
