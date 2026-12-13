# Task workspaces

For a separate checkout, choose **Tasks → New task** on a repository or [hub](hubs.md) row. To work in the original files, choose **New session** under **Primary workspace** instead.

Each task belongs to one primary, never to its members. Personas, teams, and legacy worktree hubs cannot have tasks. Sources must be discoverable and repositories need an initial commit.

## Start a task

From the session view, use **New…** on mobile or **Mod+K** on desktop. Search primary workspaces and select a repository or hub to open task setup. Choose **New session in primary workspace** to skip isolation. Turn on **Include task workspaces** to start a session in an existing task instead. Session search stays available in Mod+K.

Name the task, choose **Start from**, then **Create & start session**. Pimote creates a detached Git worktree for the root, even if every hub member is shared. Task records and worktrees live under `tasks/` in the Pimote state directory, outside discovery.

- **Default branches** follows `origin/HEAD` when known, otherwise `main`, `master`, or the current branch in each repository. Pimote does not fetch.
- **Stack task** uses the committed `HEAD` of each dedicated checkout in another active task under this primary, even if detached. New or previously shared members use their defaults. **Based on** records the relationship; later changes do not sync.
- **Choose branch** or **Customize members** overrides individual starting points. For a managed hub, the chosen root commit determines its instructions and member list.

Pimote does not copy uncommitted edits, stash, create or delete branches, merge, or open pull requests. Standalone Pi’s `/worktree` is separate.

## Shared or isolated members

Repository members get their own worktrees by default. **Shared** links directly to the primary checkout: edits affect everyone using it. Persona members are always shared. To isolate a repository later, close the task’s sessions, choose **Create worktree** on the member, and pick a branch. Only this task switches; edits stay in the shared checkout.

## Sessions and manager tools

Start or resume sessions without choosing branches again. Pi reads global instructions, instructions above the primary, and the task’s own files, not the primary’s local copy or ancestors of the task storage directory.

```text
pimote_task_choices { primary: "/srv/repos/platform" }
pimote_create_task { primary: "/srv/repos/platform", name: "Saved searches", overrides: [{ name: "web", mode: "shared" }] }
pimote_find_tasks { primary: "/srv/repos/platform" }
```

Use checkout names from `pimote_task_choices`. Pass `basedOn` with a task ID to preview or create a stack. If the first session fails to open, the task remains available. Pass its `path` as `workspacePath` to `pimote_start_session`, or a saved `sessionId` to `pimote_resume_session`.

## Ready, archive, and restore

In the [session rotation](sessions.md#session-rotation), **Archive session** accepts one result. If every unarchived session in the task is Done, **Archive entire task** accepts all of them and removes the dedicated checkouts. For the last Done session this is the only completion action. A swipe reveals the task button but never activates it. Closed, unarchived sessions still count.

Each root agent declares only its own completion with `pimote_session_done`. For squash merges, include `landed` entries of `{ name, commit }` (checkout basename and full target commit ID). A declaration is not proof of a merge.

For manual cleanup from Workspaces, **Mark ready to archive** leaves the task active. **Undo ready** clears the mark.

Choose **Ready → Archive all ready** and review before confirming. Pimote never forces removal. It skips unsafe tasks and reports why:

- Close active sessions and observers. Replaced links or checkouts, uncommitted changes, and non-ignored untracked files block removal. Archiving deletes Git-ignored files in dedicated checkouts. Back up any you need first.
- Each dedicated checkout’s tip must be reachable from a local or remote-tracking branch. Alternatively, supply a landed commit reachable from such a branch that contains the tip or matches its Git tree, as after a squash merge. Protect unpublished commits left only in a worktree’s reflog too.

Archiving removes dedicated checkouts and links, keeping shared files, task records, final and landed commit IDs, and sessions. Read conversation text under **Archived** without restoring files. Preview supports up to 64 MiB of session data, 100,000 lines, and 8 MiB of visible text. Larger files stay on disk. Manual cleanup from Workspaces does not change session archive flags.

**Restore workspace** recreates detached checkouts at the same paths from their final commits. If Git no longer has one, choose a replacement branch or full commit ID, such as the landed commit. Shared members link to today’s primary files. Restore before resuming a session.
