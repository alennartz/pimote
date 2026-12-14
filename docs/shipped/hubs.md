# Hubs and teams

A **hub** is a code [workspace](workspaces.md) with members. You can work in the hub itself as well as in each member. A **team** combines members with a persona's prompt and `memory.md`. A team has no task workspaces.

For a change spanning an API and its web client, put both repositories in a hub so one session can work across them. If you also want standing instructions and shared notes for that group, choose a team instead. Choose a hub if you'll need isolated [tasks](tasks.md).

## Create a hub

Use `pimote_create_workspace` with `kind: "hub"` or `kind: "team"`. Choose member paths from `pimote_find_workspaces`. They must have unique basenames, must not collide with generated files, and must neither contain nor live inside the hub. See [Creation recipes](recipes.md).

The default layout (`hub.representation: "symlink"`) shares all members. Editing a file through a link edits the original. For isolated work, create a [task workspace](tasks.md) under a hub instead.

```text
/srv/repos/
├── platform/
│   ├── AGENTS.md
│   ├── .gitignore
│   ├── .pimote-hub.json
│   ├── api -> /srv/repos/api
│   └── web -> /srv/repos/web
├── api/
└── web/
```

Pimote initializes Git in a new primary hub and commits only the generated `AGENTS.md`, `.gitignore`, and `.pimote-hub.json`. The manifest records member names and source paths relative to the primary hub. Git ignores the member links and checkouts. Tasks use the manifest at the chosen hub commit, resolving sources relative to the primary, not the task directory. Older symlink hubs without a tracked manifest use their current links.

A workspace source can list a hub before its directory exists. On first open Pimote creates the symlink layout. Its initial `AGENTS.md` lists members as prose; adding a member appends a managed block alongside that prose.

## Change membership

Use `pimote_update_hub_members` rather than editing links by hand. Removals run before additions. Check each result: one error does not stop the batch.

```text
pimote_update_hub_members { hubPath: "/srv/repos/platform", remove: ["/srv/repos/old-api"], add: ["/srv/repos/api"] }
```

Removing a symlink never deletes its target. In a hub with a tracked manifest, each membership change commits just the managed changes on the hub's current branch. Commit or discard edits to the three managed files first. Pimote refuses unsafe changes, including a detached hub `HEAD` or a link that no longer matches the member being removed. Existing tasks keep their own member layouts.

### Managed member block

Pimote owns only the exact lines it seeded inside this block in `AGENTS.md`:

```text
<!-- pimote:members (managed block) -->
- api (code): read nested AGENTS.md for context.
<!-- /pimote:members -->
```

Removal leaves edited lines alone. If the markers are gone, adding a member appends a new block. Keep your own instructions outside the block.

## Legacy worktree hubs

`memberRepresentation: "worktree"` on hub or team creation selects the older layout. It is not a task workspace, and cannot be used as a task source. Each repository member is a nested detached worktree starting at its source `HEAD`; personas remain symlinks. The hub's `.gitignore` excludes the member names and the untracked `.pimote-hub.json` marker, `{"memberRepresentation":"worktree"}`. This marker keeps the layout even when the last worktree leaves. A verified nested Git worktree also identifies the layout, but does not by itself authorize disbanding.

A member's `path` identifies its source; `worktreePath` is the nested checkout. Git facts describe that checkout. Membership and inherited tags use the source identity.

Adding a repository detaches it at its source `HEAD`. Removing it requires a clean checkout and runs `git worktree remove` without `--force`. **Ordinary member removal does not check detached commit reachability or protect ignored files.** Create a branch for any detached commits and back up ignored files first. If creation or a membership change fails, inspect the hub and source worktree registrations before retrying; cleanup can be partial.

## Disband a worktree hub

`pimote_disband_hub` removes every nested worktree through Git and **deletes the hub directory, including its Git history**. Back up hub-level history and ignored files first. Use this tool instead of deleting a worktree hub by hand, which can leave stale registrations. It does not merge, commit, stash, or delete source branches.

```text
pimote_disband_hub { hubPath: "/srv/repos/platform" }
```

Only a listed legacy worktree hub with the valid untracked marker qualifies. This command does not disband symlink hubs or retire task workspaces.

Before removal, Pimote checks:

1. **Use.** It closes idle sessions without observers in the hub and its checkouts. A remaining active session or external Pi process blocks disband.
2. **Content.** Every child must be generated content, a member symlink, or a verified checkout.
3. **Generated files.** `AGENTS.md`, `.gitignore`, `memory.md`, `.pimote-hub.json`, and `.git` must keep their expected types and contents, including a seeded line for each member. Pimote checks generated content even when Git ignores it.
4. **Git state.** The hub and all checkouts must be clean. Every detached `HEAD` must be reachable from a local or remote-tracking branch.

A failed check leaves the hub on disk but can close idle sessions. A later removal failure can leave some worktrees already removed. Inspect the hub before retrying. Success returns `removedWorktreePaths`; persona targets survive.
