# DR-105: Distinguish taking the floor from interrupting speech

## Status

Accepted

## Context

A caller joins the [resident conversation](DR-104-voice-on-the-resident-conversation.md), which may already be running a long task. Making the caller wait for that task to finish can make a connected call sound dead. Once the conversation is underway, though, the caller might say “and check the other branch” while the resident is still reading out its plan. Stopping the work would discard the very task the caller wants to extend.

## Decision

A successful connection gives the caller the floor. Interrupt the resident’s foreground run and let it settle before greeting the caller. Wait for media connection and any required queue admission first: opening a microphone prompt or failing to join the queue is not a reason to cancel work.

During the call, talking over the resident stops playback, not execution. Speech detection alone cannot distinguish a correction from a request to stop, or even from background noise. Let the caller’s words steer the resident at the next safe boundary. Keep an explicit abort control for stopping work.

## Consequences

Calling a busy resident can interrupt work even if the caller only wants a status update. Conversely, silence after an interruption does not mean a tool stopped or its effects were undone. A long tool call can delay the response. [DR-014](DR-014-walk-back-llm-context-only-scrollback-append-only.md) governs how the resident accounts for what the caller actually heard.
