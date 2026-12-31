# DR-062: Small manager toolset for workspaces and conversations

## Status

Accepted. [DR-074](DR-074-manager-find-tools-filtered-first-no-fresh-no-limit.md) records the read-tool revision. [DR-065](DR-065-docs-ship-as-package-files-with-injected-section.md) records how documentation ships. [DR-085](DR-085-disband-closes-idle-conversations-before-removal.md) records worktree-hub disband.

## Context

The manager could not perform several workspace operations available in the dashboard. Building a team required hand-rolled symlinks and three attempts. The manager also needed workspace-model concepts and topology recipes where agents could find them.

## Decision

**Capability symmetry on a small surface.** Give manager conversations tool counterparts for dashboard workspace mutations. Provide one search for workspaces and another for conversations. The wire carries client-sync concerns such as windows, pins, and epochs. Mirroring every wire command would add tools without adding manager capabilities.

**One creation tool for directories.** Under [DR-103](DR-103-share-agent-memory-not-conversation-context.md), `pimote_create_workspace` creates repositories, Agent homes and hubs under an existing parent inside a scan root. Teams have no directory. Canonical containment checks reject symlink escapes. The dashboard limits the choices to plain scan roots and scanned folders.

**Batch membership changes.** `pimote_update_hub_members` removes members before adding them and reports each outcome. [DR-061](DR-061-separate-hub-member-add-remove-commands.md) keeps the wire commands separate because the dashboard dialog changes one member at a time. The manager can restructure a hub in one call.

**Ship agent-facing documentation.** The workspace model and topology recipes need a portable home that upgrades with Pimote. [DR-065](DR-065-docs-ship-as-package-files-with-injected-section.md) defines that home and its discovery mechanism.

**No move tool.** DR-053 keys curation on canonical paths and records the move revisit point. A move tool would need curation migration to be worth its surface. Defer it until moves recur.

## Consequences

- The full workspace-management toolset is for the Manager Agent. The Voice Interpreter shares a bounded orchestration subset, including workspace and conversation search, but not workspace creation or hub management. See [DR-103](DR-103-share-agent-memory-not-conversation-context.md).
- Manager reads do not expose the discovery walk's structure. If discovery diagnosis becomes a recurring need, add a read rather than infer the structure from rows.
