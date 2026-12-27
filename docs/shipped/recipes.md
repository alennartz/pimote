# Creation recipes

`pimote_create_workspace` creates four kinds of primary [workspace](workspaces.md) and returns `workspacePath`. For an isolated checkout of an existing repository or hub, [create a task](tasks.md) instead.

## Select the parent

In the dashboard, **Create in** lists plain scan roots and [scanned folders](workspaces.md#choosing-a-creation-location). For the manager tool, supply an existing `parentPath` inside a scan root, or the root itself. Stay outside existing workspaces and pruned directories: a path can pass the containment check but never appear in discovery.

For hubs and teams, use `pimote_find_workspaces` to select canonical member paths. See [Hubs and teams](hubs.md#create-a-hub) for naming and membership rules.

## Repository

```text
pimote_create_workspace { kind: "repository", name: "app", parentPath: "/srv/repos", body: "What this repo is for." }
```

Seeds `app/AGENTS.md` and runs `git init`. Make an initial commit before starting a task.

## Agent

```text
pimote_create_workspace { kind: "agent", name: "ada", parentPath: "/srv/repos", description: "debugging specialist", prompt: "You are Ada." }
```

Initializes Git and writes the optional `prompt` verbatim to `SOUL.md`. `description` is required. The display name and description live in `.pimote/agent.json`; private history and memory are ignored by Git.

## Hub

```text
pimote_create_workspace { kind: "hub", name: "platform", parentPath: "/srv/repos", memberPaths: ["/srv/repos/api", "/srv/repos/web"] }
```

Creates a Git repository with shared member links. Pimote commits the generated instructions, ignore rules, and membership manifest, not the linked files.

## Team

```text
pimote_create_workspace { kind: "team", name: "danny", parentPath: "/srv/repos", description: "crew lead", prompt: "You are Danny Ocean.", memberPaths: ["/srv/repos/rusty", "/srv/repos/livingston"] }
```

Creates an Agent with member links. The managed membership block lives in `AGENTS.md`, separate from `SOUL.md`. As for an Agent, `description` is required.
