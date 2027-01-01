# Workspaces

Folders organize workspaces. A **workspace** is where you start or resume a [coding conversation](conversations.md); a **folder** is only for navigation. On mobile, Home shows the workspace tree. On desktop, the tree is in the left pane. If you see only the icon rail, choose **Expand navigation** to show the tree. Expand folders in the tree to find a primary workspace. Expand the primary to see its [task workspaces](tasks.md) followed by conversations started directly in the primary. Expand a task to see its own conversations. The **Tasks** filter keeps only branches with active tasks. Use **All** to return to your previous view.

Repositories and [hubs](hubs.md) can have [task workspaces](tasks.md). Switch to **[Agents](agents.md)** for direct chats and Teams.

Choose **… → Hide missing workspaces** to hide rows marked **Missing** from the tree and its search results. This browser remembers your choice. Choose **… → Show missing workspaces** to bring them back.

## Find work in the tree

With focus in the tree, use **↑** and **↓** to move between rows, **→** to expand or enter a branch, and **←** to collapse or move to its parent. **Enter** toggles a branch or opens a conversation. Choose **+ → Create workspace** above the tree to add a workspace.

Press **/** to open **Workspaces** and focus search, or **Mod+/** while typing in a composer. Search filters tasks, workspaces, conversations and apps. On desktop, your conversation stays visible. **↑** and **↓** select a result; **Enter** opens the selection. **Esc** clears the selection, then the search. Search for “Manager” to reopen its conversation.

## Open Manager

Manager is a shared [Agent](agents.md). Everyone with access to Manager on this server uses the same conversation. Dashboard requests and messages from other conversations also appear there. Don’t send secrets or private notes. On mobile choose **Ask Manager**. On desktop, type on Home or use the launcher to return to Manager.

**Ask Manager** uses the server you're connected to. If another server [shares its Manager](federation.md#share-manager-access), search for **Manager** in the launcher or the mobile conversation picker. Choose **Manager on Laptop** (or the [origin’s display name](federation.md#server-names-and-local-aliases)) to open that Manager’s shared conversation.

For an upgrade, ask Manager to [check and run migrations](migrations.md) before restarting on the new release.

If you're not sure where to start, try asking Manager “How do I get my project to show up here?” or “Can I have two agents work on different fixes without sharing edits?” If you already know the project, select it in the results to work there directly.

**Open** counts distinct conversations in this checkout across all users, including parked conversations. The names indicate who has them open, not who is currently online. Expanding a workspace also shows closed, non-archived conversations. Primary counts exclude task checkouts. Your work queue is personal.

Choose **Archived** to browse conversations and tasks across workspaces, newest archive first. **Mine** includes work you started, contributed to or archived. Switch to **All** for everyone’s work, including older records without attribution. Search covers the full selected archive, regardless of **… → Show archived** in the tree. Expand a task to see its conversations.

Opening an archived conversation lets you read and copy the transcript without unarchiving it. Send a message to resume, or choose **Unarchive conversation** from its menu. If the [task is archived](tasks.md#archive-and-restore), confirm restoration before sending.

**Mod+K** opens the launcher with the first suggestion selected. From a conversation, your current workspace comes first, followed by its primary if you’re in a task. With the search empty, all available primary and task workspaces appear before conversations. Favorites and your work queue affect the order. Each conversation boosts its workspace based on when it was last modified. Its weight halves every six hours. Archived conversations carry half the weight of unarchived conversations of the same age and don’t appear in the count beside a workspace. Parked work gets a smaller boost than work in progress. In the conversation list, Done comes before Waiting, and both come before recent history.

Press **Enter** to start a coding conversation in a code workspace or resume a selected conversation. Use **Actions** or **→** on a workspace to [start a task](tasks.md#start-a-task) instead. Type **#** for workspaces only, **@** to jump straight to conversations, or **>** for commands. Typing a name prioritizes matches over suggestions.

## Discovery

Pimote combines a scan of the `roots` in [Settings](settings.md) with entries from [workspace sources](../../packages/sdk/docs/workspaces.md). The scanner classifies each directory it reaches:

- A regular `SOUL.md` identifies an [Agent home](agents.md#create-an-agent), even in a repository listed by a workspace source. `AGENTS.md` does not affect discovery.
- Otherwise, a `.git` file or directory makes it a repository.
- With neither marker, the scanner keeps looking inside. It retains the directory as a folder only if it leads to a workspace or is itself a scan root.

Only a code workspace with members is a **hub**. The manager root is excluded from the workspace tree. Use workspace search or the global launcher (**Mod+K**) to open Manager’s shared conversation.

When looking inside unmarked directories, the scanner skips these names before classification:

```text
node_modules  .git  dist  build  target  .venv  .cache  __pycache__
.next  .turbo  .gradle  coverage  .pnpm-store  .pimote-deleted-agents
```

The scan has no depth limit. Unresolvable roots and dangling or looping links produce warnings and are skipped. After 50,000 visits a scan returns a partial tree and logs a warning.

## Choosing a creation location

When creating a workspace, use **Create in** to choose a plain scan root or a scanned folder. The dialog shows the full destination. It excludes workspaces, their shortcuts, and aliases that leave the scan root. A source declaration alone cannot add a creation location.

For example, if `/srv/repos` contains `team/tools/api/.git` and an empty `scratch` directory, the choices are `/srv/repos`, `/srv/repos/team`, and `/srv/repos/team/tools`. Only `api` appears in the workspace listing. See [Creation recipes](recipes.md) for manager commands.

## Identity and shortcuts

The scan stops at a workspace. It does not discover repositories in real subdirectories, including nested worktrees. A top-level symlink to a directory outside a code workspace is a **shortcut**: discovery restarts at its target, regardless of the link's name. Pimote does not follow links from Agent homes. A shortcut counts as a hub member only when the target is a known workspace.

Each path to a workspace is an **occurrence**. All scanned occurrences share one entry identified by its canonical real `path`. A row's `name` is its basename. For an Agent, `agent.name` and `agent.description` carry the optional display name and description from `.pimote/agent.json`.

Sources supply their own `path`. Use canonical paths: a source that lists a symlink path gives it a separate identity. A source-listed workspace can appear with `missing: true` before its directory exists. [Opening a conversation](conversations.md#workspaces-that-accept-conversations) may create it.

To prepare a virtual workspace without starting a conversation, ask Manager to touch it. `pimote_touch_workspace` takes the primary workspace’s canonical `path` from `pimote_find_workspaces` as `workspacePath`. Pimote creates a missing promised hub and runs the same [open hooks](../../packages/sdk/docs/workspaces.md#open-hooks) as opening a conversation. Success means the hooks finished, not that a directory was created.

## Finding and curating workspaces

`pimote_find_workspaces` searches names, Agent display names, paths, and tags. Use `nature: "agent"` for Agent homes, `nature: "code"` for repositories and hubs, or `hub: true` for hubs only. Use `pimote_find_agents` for Agent IDs, memberships and affinity, or `pimote_find_teams` for Teams. The workspace tree also searches conversation names and first messages. In the manager, use `pimote_find_conversations` for those, `pimote_search_tasks` to search across primaries, and `pimote_find_tasks` for detailed tasks under a primary.

Favorites, archive state, and user tags attach to the primary workspace's `path` in `projects/registry.json` under the Pimote state directory. Moving a workspace on disk leaves this state at the old path. Set it again at the new path with `pimote_update_workspace`.

- Favorites sort first among workspaces in the same folder. Archived rows are hidden unless you include archived workspaces.
- Archiving a primary only hides its row. It does not move files, retire task checkouts, or archive conversations. To show it again, pass `workspacePath` and `archived: false` to `pimote_update_workspace`.
- `tags` combines source, inherited member, and user tags. `userTags` contains only tags set on this path. `removeTags` cannot remove inherited tags.

## Freshness

Discovery and conversation metadata cache results for 30 seconds and can serve cached data while refreshing. Pimote invalidates discovery on workspace creation, hub changes, saves of a workspace’s `SOUL.md` or `.pimote/agent.json`, and extension reloads. Curation updates the row without a rescan. After a manual `mv`, `rm`, or `ln`, allow time for expiry and background refresh before searching again.

Manager reads return cached Git facts without waiting for a probe. A row can show `branch: null`, `dirty: false`, and zero `ahead` and `behind` until the probe finishes. Pimote sends changes via `workspaces_changed`; check again before treating a checkout as clean.
