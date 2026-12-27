# DR-101: Pin one native durable conversation per Agent home

## Status

Accepted

## Context

A new Pi session could read notes left by a persona, but it could not continue the same conversation after the user dismissed it. Manager accumulated unrelated Pi sessions for requests that were all addressed to the same identity. The prompt for a visiting coding agent also doubled as the resident persona's instructions.

> Supersedes DR-059 (The manager is a persona workspace with ordinary persisted sessions), deleted at commit `e3ffac4c33a206d670d67fe670b476e6721ea4d8`.

## Decision

A regular `SOUL.md` identifies a persistent Agent, including a team or Manager. Its contents supply the resident instructions verbatim. Git remains the baseline for new workspaces, not a reason to classify an Agent as a coding workspace. `AGENTS.md` remains available to visiting coding agents. This amends the marker and memory rules of DR-053; canonical discovery and the Manager exclusion still apply.

Pimote pins one pi-durable conversation per canonical Agent home, shared by everyone who can use it. This is a host decision: p-agents can run other conversations against the same brain. A new connection observes existing work. Closing a view does not cancel execution. The private state travels with the directory so local moves preserve history, symlinks cannot accidentally fork it and a full copy can diverge without consulting a central identity registry. Keeping it out of Git makes repository clones start fresh.

We use the native harness, transcript and task primitives. A general harness negotiation layer would obscure the few differences we already know: which conversations can be created, reset, forked or reopened, and which work persists beyond a turn. A second authoritative Pi transcript would introduce competing recovery and ordering rules. Only the bounded display projection and rotation facts are Pimote-specific. Manager follows the same lifecycle; privileged tools depend on canonical Manager location, not a name or prompt.

## Consequences

An Agent is a shared trust boundary, not a private channel per username. A Manager request can be read later by another user. Private queue subscriptions do not belong in that transcript. Full backups and copies must protect ignored files and use a stopped runtime. Addresses derived from a path can change on move even though the data survives.

Agents require configured memory services. An unavailable runtime must not silently start a competing Pi identity. Ordinary coding sessions remain usable. Pimote ships the runtime and embedded memory with the app; making CPU inference an on-demand installation avoids imposing ONNX on hosts already running an embedding service. This trades first-use setup and offline constraints for a smaller standard install.
