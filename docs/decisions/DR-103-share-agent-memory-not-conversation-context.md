# DR-103: Share Agent memory, not conversation context

## Status

Accepted

## Context

A persona that left notes in a directory lost the conversation at every handoff. Pinning a direct chat solved that, especially for Manager, but forwarding every request there would interleave unrelated work and send replies to the wrong audience. Creating a new Agent per request would lose the expertise we wanted to bring into the chat.

> Supersedes DR-101 (Pin one native durable conversation per Agent home), deleted at commit `54f008ab8e3f1c307e5eebd2a33cc77475627b67`. That record superseded DR-059 (The manager is a persona workspace with ordinary persisted conversations), deleted at commit `e3ffac4c33a206d670d67fe670b476e6721ea4d8`.

## Decision

Keep one p-agents brain per canonical Agent home. A regular `SOUL.md` supplies its instructions, leaving `AGENTS.md` for visiting coding agents. Keep the shared direct chat and give each conversation the Agent joins its own durable execution context. Use the native transcript and memory rather than maintaining a second Pi history. A guest gets recent context on demand, down to individual tool results, instead of continuously consuming every participant’s work. Long-term knowledge can outlive any one context.

Use the chat itself for collaboration. A second conversation board would split the sequence of requests, decisions and replies. A standing group instead gets a **Team**: a Pimote-owned board with explicit human and Agent membership. Filesystem links describe shared checkouts, not consent to participate or read posts. Keep those links for code hubs only. Don’t infer rosters from old directories or couple them to my-pi’s parent/child boards, whose lifetime follows delegation.

A plain human message goes to the resident; a Team has none. Otherwise only mentions call participants, so joining never implies monitoring. Direct chats stay with one resident Agent and local humans. Only coding conversations accept Agent invitations by mention. Humans can type any known Agent’s handle there. An agent can address participants or invite an Agent with matching primary-workspace affinity in a coding conversation. This keeps unsolicited invitations relevant without making globs an access policy. Human mentions open the conversation in the recipient’s work queue. [DR-106](DR-106-share-work-not-queue-membership.md) governs shared work state and queue membership.

## Consequences

Context separation is not privacy. Memory is shared, as is the direct chat. Management authority comes from Manager’s own chat and can pass to its delegated subagents, never to a guest by name or invitation. Queue monitoring stays with the resident. Protect the ignored Agent state when backing it up: symlinks share it, a full copy can diverge, and a Git clone starts fresh. Path-derived addresses can change on a move. Memory services are required; falling back to Pi on failure would silently create a competing identity.

The same Agent can work in multiple places without merging their transcripts. Pimote must retain participation and delivery progress for each conversation. A guest may need to request details it missed. Adding members to a Team is a deliberate extra step even when they already work in the same repository.
