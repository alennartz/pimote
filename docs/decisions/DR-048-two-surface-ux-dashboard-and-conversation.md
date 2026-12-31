# DR-048: Keep workspace browsing and conversation in one shell

## Status

Accepted. Desktop navigation now stays visible alongside the conversation; mobile still presents Home and chat separately.

## Context

The workspace navigation redesign needed to retain search, creation, archive controls and conversation selection. Dedicated workspace pages would add a level of navigation to operations that already fit in the workspace tree.

## Decision

Keep workspace details, conversation lists and management actions in expandable rows and dialogs rather than requiring a separate workspace page. Desktop shows the workspace pane beside the conversation and keeps the work queue independently accessible. Mobile keeps a full-screen Home with the workspace tree and opens a conversation from there.

## Consequences

The tree must support common workspace operations without a detour to another page. A feature that genuinely needs a dedicated workspace page would have to justify that extra navigation.
