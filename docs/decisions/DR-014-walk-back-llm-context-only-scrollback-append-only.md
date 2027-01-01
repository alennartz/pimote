# DR-014: Walk back unheard speech in model context, not scrollback

## Status

Accepted

## Context

Speechmux can still be playing an acknowledgement when the resident finishes work and queues an answer. If the caller interrupts, the resident must not assume they heard the answer. Other people may already have read it in the shared chat. Rewinding that chat would also hide real work and could cause the agent to repeat a side effect.

## Decision

Preserve the native transcript. In the model’s working context, retain speech up to the prefix reported by Speechmux and omit later unheard speech. Keep user input, tool calls and results intact. Speechmux identifies a block with `speak_id`; identical words and the most recently generated text are both unreliable ways to identify what was playing.

Pi applies the correction in its context hook and records interruption markers. Agents append pi-durable context edits against the original entries. Neither needs a second transcript or a branch.

## Consequences

The conversation visible on screen may contain more than the caller heard. Block identity has to survive message completion and tool rounds. An interrupted partial may not have its final transcript identity until the message ends, and the correction has to reach the request answering the interruption.
