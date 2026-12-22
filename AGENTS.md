# Pimote

## Vision

To build the IDE of the future.

## Project References

- **Codemap**: [codemap.md](codemap.md) — module map, responsibilities, dependencies, file ownership
- **Glossary**: [glossary.md](glossary.md) — the project's domain language — use its terms in code, docs, and conversation
- **Deployment**: [Deployment.md](Deployment.md) — local hosting setup, systemd service, make targets (gitignored)

## Maintenance Instructions

Before merging a large batch from `main` into a branch with external harness support, read the [external harness merge checklist](docs/notes/external-harness-merge.md).

## Product manager

A product manager persona exists in `../product-manager` if the user asks about pulling features or the backlog or the pm, spin up a long lived subagent in that cwd and interact with it. Dont tell it who it is or how to act, it already knows.

## other

If I ask you to land something and you're on the main Branch then I expect you to land everything that's on the main branch, not just the stuff you did this time
