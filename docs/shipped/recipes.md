# Creation recipes

`pimote_create_workspace` creates a repository, an Agent home or a [hub](hubs.md) and returns `workspacePath`. For an isolated checkout of an existing repository or hub, [create a task](tasks.md) instead.

## Select the parent

In the dashboard, **Create in** lists plain scan roots and [scanned folders](workspaces.md#choosing-a-creation-location). For the manager tool, supply an existing `parentPath` inside a scan root, or the root itself. Stay outside existing workspaces and pruned directories: a path can pass the containment check but never appear in discovery.

For hubs, use `pimote_find_workspaces` to select canonical member paths. See [Hubs](hubs.md#create-a-hub) for naming and membership rules. For a group of people and Agents, use **Agents → New team** in Pimote. [Teams](agents.md) have no workspace to create.

## Repository

```text
pimote_create_workspace { kind: "repository", name: "app", parentPath: "/srv/repos", body: "What this repo is for." }
```

Seeds `app/AGENTS.md` and runs `git init`. Make an initial commit before starting a task.

## Agent

```text
pimote_create_workspace { kind: "agent", name: "ada", parentPath: "/srv/repos", description: "debugging specialist", prompt: "You are Ada." }
```

Initializes Git and writes the optional `prompt` verbatim to `SOUL.md`. `description` is required by the Manager tool. The display name and description live in `.pimote/agent.json`; private history and memory are ignored by Git.

WebSocket clients send `create_agent_workspace` with `root`, `name`, `description` and `prompt`. Use the selected parent directory as `root`.

## Hub

```text
pimote_create_workspace { kind: "hub", name: "platform", parentPath: "/srv/repos", memberPaths: ["/srv/repos/api", "/srv/repos/web"] }
```

Creates a Git repository with shared member links. Pimote commits the generated instructions, ignore rules, and membership manifest, not the linked files.
