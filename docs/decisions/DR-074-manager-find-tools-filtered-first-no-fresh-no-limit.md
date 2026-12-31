# DR-074: Manager find tools — filtered-first reads, no freshness flag, no limit

## Status

Accepted. DR-075 revises two-tier search; [DR-103](DR-103-share-agent-memory-not-conversation-context.md) retires filesystem teams. The `hub` filter identifies code hubs only.

## Context

DR-062 pinned the manager toolset: a workspace listing with a `fresh` flag and a conversation listing with a default limit. Three forces drove a revision.

First, the descriptions listed filters as "optional", so broad unfiltered listings were the model's default stance. Targeted exploration should be the natural one, and the dashboard already proves the semantics: the homepage search (`workspace-listing.ts` `matchRow`) matches workspace text (persona name, name, path, tags) two-tier — a workspace also matches when any of its conversations' names or first messages match — with an archived gate. The tool exposed none of this.

Second, `fresh` gave the model a discovery-cache bypass it needs only after manual `mv`/`ln` — a once-per-install need permanently costing a parameter, its description weight, and a documented mental model. Staleness is bounded (30s TTL, stale-while-revalidate) and self-heals; mutations invalidate and broadcast immediately.

Third, `limit` duplicated truncation the spill guard already handles: the inline budget bounds context, the JSONL spill file keeps every remaining row reachable with jq/grep, and reads cost the same regardless.

## Decision

Rename the reads `pimote_find_workspaces` and `pimote_find_conversations` — the verb states the stance: filter first. Fold the dashboard's search semantics into `pimote_find_workspaces` (`query` with two-tier matching, `nature`, `hub`, `includeArchived`) and add `includeArchived` to `pimote_find_conversations`. Drop `fresh` and `limit`. Encode the stance as `promptGuidelines`, so the system prompt's rules section carries "filter instead of scanning" whenever the tools are active.

Rejected: placing hubs and teams in the `nature` union — a single-select nature cannot ask for "all personas regardless of hub", and an array param overlaps the hub axis with combinations the model must reason about. Membership is a separate row attribute (`hub`), so the orthogonal `hub` boolean composes: `nature: 'persona'` alone returns all personas including teams; `hub: false` excludes teams. Rejected: keeping `limit` as a cheap cap — two truncation mechanisms for one job.

## Consequences

The model has no cache bypass: after manual filesystem changes it waits out one TTL. The workspace tool hides archived workspaces by default; the conversation tool filters on each conversation’s own archive flag. Use `includeArchived` to include hidden results. Tool names changed, so anything scripted against the old names breaks. DR-062's freshness-flag decision is revised here; its toolset-shape rationale — one read per space, tool twins for dashboard mutations — stands.
