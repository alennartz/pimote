# Workspaces

Folders organize workspaces. A **workspace** is where you start or resume a [session](sessions.md); a **folder** is only for navigation. On mobile, Home shows the workspace tree. On desktop, the tree is in the left pane. If it’s collapsed, hover over the rail to preview the tree or choose **Expand navigation** to keep it open. Expand folders in the tree to find a primary workspace. Expand the primary to see its [task workspaces](tasks.md) followed by sessions started directly in the primary. Expand a task to see its own sessions. The **Tasks** filter keeps only branches with active tasks. Use **All** to return to your previous view.

Repositories and [hubs](hubs.md) can also have [task workspaces](tasks.md). Personas and teams are primary only.

Choose **… → Hide missing workspaces** to hide rows marked **Missing** from the tree and its search results. This browser remembers your choice. Choose **… → Show missing workspaces** to bring them back.

## Find work in the tree

With focus in the tree, use **↑** and **↓** to move between rows, **→** to expand or enter a branch, and **←** to collapse or move to its parent. **Enter** toggles a branch or opens a session. Choose **+ → Create workspace** above the tree to add a workspace.

Press **/** to open **Workspaces** and focus search, or **Mod+/** while typing in a composer. Search filters tasks, workspaces, sessions and apps. On desktop, your conversation stays visible. **↑** and **↓** select a result; **Enter** opens the selection. **Esc** clears the selection, then the search. Search for “Manager” to find previous conversations.

## Start a Manager conversation

On mobile, tap **Ask Manager** on Home. On desktop, you can type directly to Manager when you open Pimote without a session selected. Use **Shift+Enter** for a newline and **Enter** or **Send** to start a conversation. Until you send, the text and attached images stay in this tab and nothing is added to your queue. Other new sessions still open immediately. To return to this composer, choose **Ask Manager** in the launcher or, on desktop, the Pimote logo in the left pane.

**Ask Manager** uses the server you're connected to. If another server [shares its Manager](federation.md#share-manager-access), search for **Manager** in the launcher or the mobile session picker. Choose **Manager on Laptop** (or the [origin’s display name](federation.md#server-names-and-local-aliases)) to start a conversation there.

If you're not sure where to start, try asking Manager “How do I get my project to show up here?” or “Can I have two agents work on different fixes without sharing edits?” If you already know the project, select it in the results to work there directly.

**Open** counts distinct sessions in this checkout across all users, including parked sessions. The names indicate who has them open, not who is currently online. Expanding a workspace also shows closed, non-archived conversations. Choose **… → Show archived** and select an archived session to unarchive and open it. If the whole [task was archived](tasks.md#ready-archive-and-restore), confirm the checkout restore first. Primary counts exclude task checkouts. The queue shows only your open sessions.

**Mod+K** opens the launcher with the first suggestion selected. From a session, your current workspace comes first, followed by its primary if you’re in a task. With the search empty, all available primary and task workspaces appear before sessions. Favorites and your rotation affect the order. Each session boosts its workspace based on when it was last modified. Its weight halves every six hours. Archived sessions carry half the weight of unarchived sessions of the same age and don’t appear in the count beside a workspace. Parked work gets a smaller boost than work in progress. In the sessions list, Done comes before Waiting, and both come before recent history.

Press **Enter** to start a new session in the selected workspace or resume a selected session. Use **Actions** or **→** on a workspace to [start a task](tasks.md#start-a-task) instead. Type **#** for workspaces only, **@** to jump straight to sessions, or **>** for commands. Typing a name prioritizes matches over suggestions.

## Discovery

Pimote combines a scan of the `roots` in [Settings](settings.md) with entries from [workspace sources](../../packages/sdk/docs/workspaces.md). The scanner classifies each directory it reaches:

- A **persona marker** in `AGENTS.md` makes it a persona, even if it also has `.git`.
- Otherwise, a `.git` file or directory makes it a repository.
- With neither marker, the scanner keeps looking inside. It retains the directory as a folder only if it leads to a workspace or is itself a scan root.

A repository with members is a **hub**; a persona with members is a **team**. The manager root is excluded from the primary directory. Use workspace search or the global launcher (**Mod+K**) to find Manager sessions.

When looking inside unmarked directories, the scanner skips these names before classification:

```text
node_modules  .git  dist  build  target  .venv  .cache  __pycache__
.next  .turbo  .gradle  coverage  .pnpm-store
```

The scan has no depth limit. Unresolvable roots and dangling or looping links produce warnings and are skipped. After 50,000 visits a scan returns a partial tree and logs a warning.

## Choosing a creation location

When creating a workspace, use **Create in** to choose a plain scan root or a scanned folder. The dialog shows the full destination. It excludes workspaces, their shortcuts, and aliases that leave the scan root. A source declaration alone cannot add a creation location.

For example, if `/srv/repos` contains `team/tools/api/.git` and an empty `scratch` directory, the choices are `/srv/repos`, `/srv/repos/team`, and `/srv/repos/team/tools`. Only `api` appears in the workspace listing. See [Creation recipes](recipes.md) for manager commands.

## Persona marker

A persona's `AGENTS.md` starts with YAML front matter:

```markdown
---
kind: persona
name: ada
description: debugging specialist
---

You are Ada. Read `memory.md` first.
```

The first line must trim to `---`, the closing `---` must start at column 0, and the block must parse as a mapping with `kind: persona`. `name` and `description` are optional strings. The body is the persona prompt. An unreadable file produces a warning; a missing or invalid marker falls back to the `.git` check.

## Identity and shortcuts

The scan stops at a workspace. It does not discover repositories in real subdirectories, including nested worktrees. A top-level symlink to a directory outside the workspace is a **shortcut**: discovery restarts at its target, regardless of the link's name. A shortcut counts as a hub member only when the target is a known workspace.

Each path to a workspace is an **occurrence**. All scanned occurrences share one entry identified by its canonical real `path`. A row's `name` is its basename; a persona's display name is in `persona.name`.

Sources supply their own `path`. Use canonical paths: a source that lists a symlink path gives it a separate identity. A source-listed workspace can appear with `missing: true` before its directory exists. [Opening a session](sessions.md#workspaces-that-accept-sessions) may create it.

To prepare a virtual workspace without starting a session, ask Manager to touch it. `pimote_touch_workspace` takes the primary workspace’s canonical `path` from `pimote_find_workspaces` as `workspacePath`. Pimote creates a missing promised hub and runs the same [open hooks](../../packages/sdk/docs/workspaces.md#open-hooks) as a session open. Success means the hooks finished, not that a directory was created.

## Finding and curating workspaces

`pimote_find_workspaces` searches names, persona display names, paths, and tags. Filter by `nature` (`code` or `persona`) and `hub` independently: `nature: "persona", hub: true` selects teams. The workspace tree also searches session names and first messages. In the manager, use `pimote_find_sessions` for those, `pimote_search_tasks` to search across primaries, and `pimote_find_tasks` for detailed tasks under a primary.

Favorites, archive state, and user tags attach to the primary workspace's `path` in `projects/registry.json` under the Pimote state directory. Moving a workspace on disk leaves this state at the old path. Set it again at the new path with `pimote_update_workspace`.

- Favorites sort first among workspaces in the same folder. Archived rows are hidden unless you include archived workspaces.
- Archiving a primary only hides its row. It does not move files, retire task checkouts, or archive sessions. To show it again, pass `workspacePath` and `archived: false` to `pimote_update_workspace`.
- `tags` combines source, inherited member, and user tags. `userTags` contains only tags set on this path. `removeTags` cannot remove inherited tags.

## Freshness

Discovery and session metadata cache results for 30 seconds and can serve cached data while refreshing. Pimote invalidates discovery on workspace creation, hub changes, Settings saves of `AGENTS.md`, and extension reloads. Curation updates the row without a rescan. After a manual `mv`, `rm`, or `ln`, allow time for expiry and background refresh before searching again.

Manager reads return cached Git facts without waiting for a probe. A row can show `branch: null`, `dirty: false`, and zero `ahead` and `behind` until the probe finishes. Pimote sends changes via `workspaces_changed`; check again before treating a checkout as clean.
