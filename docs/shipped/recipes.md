# Creation recipes

`pimote_create_workspace` creates a repository, an Agent home or a [hub](hubs.md) and returns `workspacePath`. For an isolated checkout of an existing repository or hub, [create a task](tasks.md) instead.

## Select the parent

In the dashboard, **Create in** lists plain scan roots and [scanned folders](workspaces.md#choosing-a-creation-location). For the manager tool, supply an existing `parentPath` inside a scan root, or the root itself. Stay outside existing workspaces and pruned directories: a path can pass the containment check but never appear in discovery.

For hubs, use `pimote_find_workspaces` to select canonical member paths. See [Hubs](hubs.md#create-a-hub) for naming and membership rules. For a group of people and Agents, use `pimote_create_team` or **Agents → New team** in Pimote. [Teams](agents.md) have no workspace to create.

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

Use `pimote_find_agents` to resolve the Agent ID. Read `pimote_get_agent_settings` with that ID or `"defaults"` for All Agents. Use the returned revision for changes:

```text
pimote_update_agent_settings { agentId: "agent-…", revision: "…", set: { subagents: { maxDepth: 3 }, workspaces: ["/srv/repos/app"] }, reset: ["memory.enabled"] }
```

An omitted setting stays unchanged. Resetting an override follows the shared setting. Use `instructions` to replace `SOUL.md`. Edit a portrait separately with `portraitSvg` or `reset: ["portrait"]`. Review skills, extensions and MCP servers with the user before approving extras. MCP results list names only; use environment references rather than credentials in `set.mcpServersJson`.

## Team

```text
pimote_create_team { name: "Review", members: [{ kind: "agent", id: "agent-…" }], workspaces: ["/srv/repos/app"] }
```

The requester joins automatically. Look up usernames with `pimote_list_users`. Use `pimote_find_teams` for the current Team ID and revision, then `pimote_update_team` to change `name`, `addMembers`, `removeMembers` or replace `workspaces`. An empty array clears affinity.

## Hub

```text
pimote_create_workspace { kind: "hub", name: "platform", parentPath: "/srv/repos", memberPaths: ["/srv/repos/api", "/srv/repos/web"] }
```

Creates a Git repository with shared member links. Pimote commits the generated instructions, ignore rules, and membership manifest, not the linked files.
