# Task workspaces

On mobile Home or in the desktop left pane, choose **+ → New task** and pick a repository or [hub](hubs.md) for a separate checkout. Choose **… → New task** on a primary workspace to skip the picker. The **+** beside a workspace starts a new session there: the original files in a primary or the existing checkout in a task.

For example, if a refactor is underway and you need a separate bug fix, start a new task from the default branch. It won't copy your uncommitted refactor. If you want a second opinion on those uncommitted edits, start a new session in the same checkout instead.

Each task belongs to one primary, never to its members. Agent homes and legacy worktree hubs cannot have tasks. Sources must be discoverable and repositories need an initial commit.

## Start a task

From any view, press **Mod+K** and search by name. The first match is selected. Press **↓** for the next match. **Enter** starts a session in that workspace. Choose **Actions** or press **→** for **New task** on a primary or **Stack task** on an existing task. Use **←** to return to the matches. The **New…** shortcut on the session rail or phone shows workspace results only, with the same **Actions** menu.

Name the task, choose **Start from**, optionally enter a **Task goal**, then choose **Create & start session**. Pimote creates a detached Git worktree for the root, even if every hub member is shared. Task records and worktrees live under `tasks/` in the Pimote state directory, outside discovery.

- **Default branches** follows `origin/HEAD` when known, otherwise `main`, `master`, or the current branch in each repository. Pimote does not fetch.
- **Stack task** uses the committed `HEAD` of each dedicated checkout in another active task under this primary, even if detached. New or previously shared members use their defaults. **Based on** records the relationship; later changes do not sync.
- **Choose branch** or **Customize members** overrides individual starting points. For a managed hub, the chosen root commit determines its instructions and member list.

Starting a task does not copy uncommitted edits, stash, create or delete branches, merge, or open pull requests. Standalone Pi’s `/worktree` is separate.

## Task goal

Describe the outcome you want across sessions. For example, the goal might be “Migrate the database without downtime” while the first request is just “Compare cutover strategies.” Every session in the task sees the goal as context. The agent still completes only what you ask for in that session.

Expand a task in the workspace tree to read its goal. Use **… → Add task goal** or **Edit task goal** at any time. Clear the text to remove it. Open sessions see the change on their next turn. Changing the goal resets the assessment, not the sessions’ Done status. Assessments of a previous goal don’t count, even if the agent finishes after the edit. Stacked tasks start with their own goal.

## Shared or isolated members

Repository members get their own worktrees by default. **Shared** links directly to the primary checkout: edits affect everyone using it. Agent homes are always shared, even when they contain a Git repository. Sharing a directory does not invite an Agent to a chat. To isolate a repository later, close the task’s sessions, choose **Isolate** for that member in the task’s **…** menu and pick a branch. Only this task switches; edits stay in the shared checkout.

## Sessions and manager tools

Start or resume sessions without choosing branches again. Pi reads global instructions, instructions above the primary, and the task’s own files, not the primary’s local copy or ancestors of the task storage directory.

```text
pimote_task_choices { primary: "/srv/repos/platform" }
pimote_create_task { primary: "/srv/repos/platform", name: "Saved searches", goal: "Save and reopen search filters", overrides: [{ name: "web", mode: "shared" }] }
pimote_find_tasks { primary: "/srv/repos/platform" }
```

Use checkout names from `pimote_task_choices`. Skip overrides for members with `agent: true`; their checkout mode is always `agent`. Pass `basedOn` with a task ID to preview or create a stack. If the first session fails to open, the task remains available. Pass its `path` as `workspacePath` to `pimote_start_session`, or a saved `sessionId` to `pimote_resume_session`.

Use `pimote_search_tasks` across primaries. Filter with `query`, `primary`, or `tab` (`active` includes ready tasks, `ready` shows cleanup candidates, `archived` shows retired tasks). Set `includeArchived: true` to include archived results in a general search. If `truncated` is true, pass `nextOffset` as `offset` for the next page.

For checkout details and session IDs, pass `primary` and an optional `taskId` to `pimote_find_tasks`. Read a conversation with `pimote_task_transcript { taskId, sessionId }` without reopening it, even after cleanup.

## Ready, archive, and restore

In the [session rotation](sessions.md#session-rotation), **Archive session** accepts one result. If every unarchived session in the task is Done, **Archive entire task** accepts all of them and removes the dedicated checkouts. Even for the last Done session, **Archive session** leaves the task and its checkouts intact. Closed, unarchived sessions still count.

When all unarchived sessions are Done but the task goal hasn’t been marked complete, **Start new session** replaces the **Archive entire task** button. It opens another conversation in this task without archiving the current one. To reveal **Archive entire task**, use the arrow beside **Archive session** on desktop. On mobile, swipe up on **Archive** or hold it to open the menu. A tap archives only the session.

Each root agent declares its own completion with `pimote_session_done`. Only tasks with a goal offer the optional `taskGoalComplete` flag. The latest explicit assessment from a Done session, including an archived one, determines the suggestion. Only `true` promotes **Archive entire task** to a button; omitting the flag leaves any earlier assessment unchanged. This never overrides archive safety checks.

For squash merges, include `landed` entries of `{ name, commit }` (checkout basename and full target commit ID). A declaration is not proof of a merge.

For manual cleanup in the workspace tree, choose **… → Mark ready for cleanup** on a task. The task remains active and appears under **Cleanup**. **Undo ready** clears the mark.

In the **Cleanup** filter, use the trash icon for one task or **Clean up all** for a group under the same primary. Check the named worktrees before confirming. Pimote never forces removal. It skips unsafe tasks and reports why:

- Close active sessions and observers. Replaced links or checkouts, uncommitted changes, and non-ignored untracked files block removal. Archiving deletes Git-ignored files in dedicated checkouts. Back up any you need first.
- Pimote checks whether each dedicated checkout’s tip has landed on its repository’s default branch. For a squash merge, supply the **squash commit itself**, not the latest branch tip. Pimote checks that the default branch contains it and uses Git to simulate merging the task into that commit’s parent. The merge must be conflict-free and reproduce the squash commit’s tree exactly. Unrelated branch changes before or after the squash are fine.

If every final commit is on its default branch or has a verified squash there, **Archive entire task** and **Cleanup** proceed without adding Git refs. Earlier commits left behind by a rebase, amend or reset may become unrecoverable, even if they contained other work.

If any final commit hasn’t landed, review each repository’s Git status. **Refresh Git status** rechecks local branches and remote-tracking refs without fetching. You can cancel to keep working, or:

- **Fast-forward** updates the branch currently checked out in that repository’s primary and its files to the task commit. It requires a clean primary and a direct fast-forward. It does not push or archive. After the last commit lands, choose **Archive task**.
- **Archive without merging** leaves unmerged commits on their existing branches. This option is available when every unmerged tip is on a local or remote-tracking branch.
- **Add Git refs and archive** adds local Git references under `refs/pimote/archived/<task-id>/` in each affected repository to keep unpublished final commits and their abandoned history recoverable. It does not merge, push or create a branch.
- **Archive without new Git refs** requires confirmation. Unpublished commits may become unrecoverable after Git garbage collection.

Manager tools cannot confirm these choices. Archive checks run again before removal.

Archiving removes dedicated checkouts and links, keeping shared files, task records, final and landed commit IDs, and sessions. Manual cleanup in the tree does not change session archive flags.

**Restore task** recreates detached checkouts at the same paths from their final commits. If Git no longer has one, choose a replacement branch or full commit ID, such as the landed commit. Shared members link to today’s primary files. To resume a session in an archived task, choose **… → Archived tasks** beside **Collapse all**, expand the task and select the session. Confirm **Restore task** to recreate the checkouts and open the session.

### Manager actions

- `pimote_isolate_task_checkout { taskId, name, branch }` gives one shared repository its own checkout. Close the task’s sessions first.
- `pimote_mark_task_ready { taskId }` queues manual cleanup. Supply `landed: [{ name, commit }]` for squash merges. `pimote_reopen_task { taskId }` undoes readiness and clears recorded landed commits.
- `pimote_archive_tasks { primary, taskIds }` removes dedicated worktrees for the selected ready tasks. Review each result: a skipped task has a reason, and successful removals are not rolled back. To accept Done work and archive its sessions together, use [session completion](sessions.md#start-resume-archive) instead.
- `pimote_restore_task { taskId }` recreates an archived task without opening a session. For unavailable commits, supply `replacements: [{ name, ref }]` with a branch or full commit ID.
