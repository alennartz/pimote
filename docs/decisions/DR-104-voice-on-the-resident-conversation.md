# DR-104: Call the resident conversation

## Status

Accepted

## Context

The private Voice Interpreter kept a separate history for each caller. A persistent Agent could share its memory with another conversation, but not the working context behind “do the second one”. Forwarding that context through inner dialogue would leave two conversations responsible for the same exchange.

## Decision

Use the resident’s conversation for both speech and typing. Interrupt foreground work on connection, then encourage delegation rather than restricting the resident’s tools. The call is eyes-free: stream ordinary assistant text, excluding reasoning and tool activity. A separate `speak` tool would require parsing its arguments mid-generation and maintaining two ways to answer.

Reserve the call and open the Speechmux backend before returning the signaling URL, so early user speech has a listener. Wait for the holder’s WebRTC connection and any required queue admission before interrupting the resident. Otherwise a microphone permission prompt can swallow the greeting, and a failed call can cancel ongoing work.

A work queue call combines a call to Manager with a subscription. A direct Manager call leaves monitoring alone. This keeps the same workflow available over text without making every conversation with Manager about the queue. See [DR-101](DR-101-queue-focus-belongs-to-the-subscription.md).

## Consequences

Anyone with access to the chat can read spoken exchanges, including queue details. Old private transcripts stay separate. Only one caller can hold Manager’s call, and queue actions use the requesting profile. A long foreground tool can still delay a reply; interrupting playback does not cancel work. See [DR-014](DR-014-walk-back-llm-context-only-scrollback-append-only.md).
