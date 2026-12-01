# Sessions

A session is one conversation with pi. Pimote stores records per folder, holds open sessions in server slots, and lets several browsers observe the same slot. Read this page before you start, resume, or archive a session.

## Records and slots

A session record is pi's JSONL session file for the folder, plus Pimote metadata that holds the display name, the archive flag, and cost. Records survive a restart and stay in their folder.

A **slot** is one running session. It holds the pi runtime, a replay buffer, and its observers. A second browser that opens the same session attaches an observer to the existing slot. It does not start a second runtime.

## Folders that accept sessions

A new session starts only in a known folder row: a code folder, a persona, a hub, or a source-listed folder.

These places accept none:

- The manager root. It never appears as a row.
- A folder nested inside an included folder. The walk treats included folders as leaves, so the folder is invisible.
- A row with `missing: true`.

An archived folder still holds its sessions, and those sessions still appear in `pimote_find_sessions`.

A persona folder runs the session rooted in itself. Its `AGENTS.md` is the prompt.

## Mobile Session pane

Open the **Session** icon in the chat header to switch conversations, inspect subagents, or reach files and settings. Tap a subagent row to see its activity and controls without switching chats. Tap **Open** to open its chat.

Each subagent row shows its context percentage and dollar cost when known. It lists the model only when it differs from the direct parent’s model. A child view still shows the root session’s files and panels.

## Live state

`pimote_find_sessions` reports `status` and `needsAttention` for open sessions.

| Field            | Meaning                                                                      |
| ---------------- | ---------------------------------------------------------------------------- |
| `status`         | `working` while a turn runs, `idle` between turns.                           |
| `needsAttention` | A decision waits: a permission prompt, a dialog, or an extension UI request. |

## Codemode calls

The transcript shows the script as Pi writes it. When the script runs, each tool call appears on one line. Open a live call to inspect its arguments and output in the tool's usual view. The script's final output appears below the call list.

After a session reopens from its file, the call summaries remain. The individual calls no longer expand.

## Start, resume, archive

`pimote_start_session` opens a new session and dispatches an optional first message in the background. Pimote reports that the dispatch was requested, not that the turn completed.

`pimote_resume_session` reopens the original record and clears its archive flag. It returns `resumed`, `already_open`, or `not_found`, and it never creates a replacement session.

`pimote_archive_sessions` hides records without deleting them. It closes the live runtime and its observers first, which stops a running turn. Outcomes are `archived`, `open_slot_evicted`, and `not_found`.

## Idle reaping

Pimote closes idle session runtimes but keeps their records for later reopening. Extensions can veto reaping while they manage background work the root session cannot see. See the [activity guide](../../packages/sdk/docs/activity.md) for the reaper interval, timeout, busy conditions, and responder contract.

## Interrupted runs

A session that lost its process mid-turn continues on its next load. Pimote appends a hidden `session-idle` marker when a turn finishes on its own terms, and gives a session without that marker one continuation turn at load.

Pimote records no marker when it tears a runtime down mid-turn, as at server shutdown, so those sessions also continue when they load next.
