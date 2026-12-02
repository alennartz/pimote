# DR-062: Small manager toolset for folders and sessions

## Status

Accepted. [DR-074](DR-074-manager-find-tools-filtered-first-no-fresh-no-limit.md) records the read-tool revision. [DR-065](DR-065-docs-ship-as-package-files-with-injected-section.md) records how documentation ships. [DR-085](DR-085-disband-closes-idle-sessions-before-removal.md) records worktree-hub disband.

## Context

The manager could not perform several folder operations available in the dashboard. Building a persona hub required hand-rolled symlinks and three attempts. The manager also needed folder-model concepts and topology recipes where agents could find them.

## Decision

**Capability symmetry on a small surface.** Give manager sessions tool counterparts for dashboard folder mutations. Consolidate reads by folder space and session space. The wire carries client-sync concerns such as windows, pins, and epochs. Mirroring every wire command would add tools without adding manager capabilities.

**One creation tool, four kinds.** `pimote_create_folder` creates code folders, personas, code hubs, and persona hubs. It accepts an existing parent inside a scan root. Canonical containment checks reject symlink escapes. The dashboard's creation commands restrict the parent to configured roots.

**Batch membership changes.** `pimote_update_hub_members` removes members before adding them and reports each outcome. [DR-061](DR-061-separate-hub-member-add-remove-commands.md) keeps the wire commands separate because the dashboard dialog changes one member at a time. The manager can restructure a hub in one call.

**Ship agent-facing documentation.** The folder model and topology recipes need a portable home that upgrades with Pimote. [DR-065](DR-065-docs-ship-as-package-files-with-injected-section.md) defines that home and its discovery mechanism.

**No move tool.** DR-053 keys curation on canonical paths and records the move revisit point. A move tool would need curation migration to be worth its surface. Defer it until moves recur.

## Consequences

- The folder tools attach only to manager sessions, as specified in [DR-059](DR-059-manager-as-persona-folder-with-persisted-sessions.md).
- Manager reads do not expose the discovery walk's structure. If discovery diagnosis becomes a recurring need, add a read rather than infer the structure from rows.
