# DR-094: Subagent cards come from pure presenters over native data

## Status

Accepted

## Context

DR-087 projected typed subagent content into the transcript on the server. my-pi streamed start, delta, and end operations over the provider feed, republished saved cards through `rehydrate`, and a per-surface projector removed native blocks and inserted `subagent` blocks by index. The 27 November audit traced most subagent UI defects to that design. Six writers fed each projection, each with its own dedupe key. The live feed was bounded, so a late child open, a tree navigation, or a compaction lost or misplaced cards. Rows had no stable address once blocks were removed, so content indexes, `message-N` row ids, and positional entry ids drifted between server and client.

pi already persists every tool call and result, including validation failures and truncated calls. pi-ai already parses partial tool arguments. Pimote already replays and resyncs native events. What was missing was a way to turn that native data into card data without a second transport.

> Supersedes DR-087 (Server-projected typed subagent transcripts), deleted at commit `88adcbde59a51aeb7a00a338138c4eef51c2b436`.

## Decision

Keep DR-087's ownership decisions: one provider per root, borrowed child leases, path and incarnation guards, independent root and child surfaces and cursors, and my-pi ownership of child lifecycle and persistence. Replace its transport and projection.

The provider exposes pure presenters. `presentToolCall` maps a tool call's arguments, completeness, and execution (pending, running with the latest `onUpdate` details, finished with result details and text, or aborted) to a typed card. `presentMessage` maps a custom message to an ordered list of cards. my-pi tools stream full-state progress through native `onUpdate` and write final data to native `details`. The provider feed carries topology only.

Each conversation surface owns one presentation annotator. It annotates in place: a `tool_call` block gains `presentation`, a `subagents` custom row gains `presentations`, and nothing is inserted or removed. Committed rows, the streaming message, `message_end`, and snapshots all run the same presenters over the same native data, so a live card and a reloaded card cannot differ. For calls still in flight the annotator keeps the last presentation it sent and streams `presentation_update` events: the full value first, then `append` and `set` patches diffed against that value, coalesced per call. Patches are live-only. An in-flight reconnect gets a snapshot with full values, even at the latest cursor. The native tool-result `message_end` carries the final card for live observers and replay. A missing, undefined, or throwing presenter leaves the native block, so no information disappears.

Pimote reads extension `details` only by passing them to the provider's presenters. DR-087 rejected Pimote parsing details because meaning would leak through a model-facing format. pi does not send `details` to the model, and the presenter keeps the schema private to my-pi.

We rejected keeping the feed and rebuilding hydration as a pull API, because it kept the streaming protocol, active-operation snapshots, and two persistence formats. We rejected server-minted row ids, because annotating in place leaves native indexes and entry ids aligned without a new identity. We rejected sending a full presentation on every change, because await and send cards grow with streamed text and the cost would grow quadratically.

## Consequences

- Every card is a function of saved entries. Late child opens, tree navigation, compaction, and reconnect need no hydration step.
- `agent_end.messageEntryIds` zips one to one with client rows again, so Fork, Redo, and tree navigation target the right entry.
- Presenters run on every snapshot and every coalesced change. A slow presenter slows snapshots; the 50 ms interval is a starting value to measure on a phone.
- Native `args` and `result` still cross the wire beside a presentation. Large await outputs travel twice.
- A call that ends between `tool_execution_end` and its result message keeps its live state until the result row commits, so a snapshot in that gap still shows the final card.
- Presenter output for nested codemode calls is not annotated. Those calls ride the codemode result.
- The SDK contract broke: every presentation-feed type, `replay`, `rehydrate`, and the manifest are gone, and every client mirror dropped the `subagent` content variant and `subagent_content_*` events.
