# DR-100: Share host factories, not parent runtimes

## Status

Accepted

## Context

A Pimote subagent runs in its own workspace and may have a narrower tool policy. Normal Pi discovery finds user and workspace extensions but does not discover server-supplied factories or know which root owns a subagent. Reusing the root's loader would also reuse live registrations and substitute the wrong workspace context when a child works elsewhere.

## Decision

Pass host contributions as ordinary Pi extension factories through the root's subagent provider, before each child loads its own resources. Pimote chooses what the tree can receive, while Pi and the provider still apply the child's tool policy. The root's live task goal is separate from the extension that declares completion. A Manager's explicit-target operations can run as its children; subscriptions, previews and remote dispatch stay with the Manager conversation because they depend on the caller's identity or delivery surface, not because the children are less trusted.

## Consequences

Platforms without provider support keep ordinary Pi discovery. A tool that only needs its caller's context and a shared host service can be shared without adding a child UI; tools that deliver results through a root slot still require a child delivery path. Browser Bash stays on its post-discovery hook because it must detect extension-provided shells before supplying a replacement.
