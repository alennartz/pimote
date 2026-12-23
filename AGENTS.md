# Pimote

## Vision

To build the IDE of the future.

## Project References

- **Codemap**: [codemap.md](codemap.md) — module map, responsibilities, dependencies, file ownership
- **Glossary**: [glossary.md](glossary.md) — the project's domain language — use its terms in code, docs, and conversation
- **Deployment**: [Deployment.md](Deployment.md) — local hosting setup, systemd service, make targets (gitignored)

## GitHub workflow

Follow [CONTRIBUTING.md](CONTRIBUTING.md). Work on a task branch, never directly on `main`. Commit locally; when asked to land or close out the work, open or update its PR, resolve failures and squash-merge through GitHub. No second reviewer is required. Do not bypass the rules or publish as part of a merge.

## Maintenance Instructions

If `codemap.md` is missing or feels stale relative to what you find, say so — don't silently work around it.

## Product manager

A product manager persona exists in `../product-manager` if the user asks about pulling features or the backlog or the pm, spin up a long lived subagent in that cwd and interact with it. Dont tell it who it is or how to act, it already knows.
