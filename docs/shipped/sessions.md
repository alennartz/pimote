# Sessions

A session is one conversation with pi. Pimote groups records by working folder, holds open sessions in server slots, and lets several browsers observe the same slot. Read this page before you start, resume, or archive a session.

## Records and slots

A saved session has a pi JSONL file containing its history, display name, and usage. Pi stores the file under its agent directory, grouped by the encoded working-folder path. The default location is `~/.pi/agent/sessions/`. Pimote stores the archive flag separately. Saved records survive a restart.

Pi creates a new session file after the first user or assistant message. A new session closed without such a message leaves no file.

A **slot** is one running session. It holds the pi runtime, a replay buffer, and its observers. A second browser that opens the same session attaches an observer to the existing slot. It does not start a second runtime.

## Folders that accept sessions

`pimote_start_session` requires the `path` of a known folder row. This can be a code folder, persona, hub, or source-listed folder. The tool rejects paths absent from the listing.

`pimote_start_session` can attempt to open a row marked `missing: true`. Pimote attempts to create a missing source-listed hub before opening it. Folder-source open hooks can create other missing folders. A hook error aborts the open, and a folder that remains absent cannot open.

To create a session, the WebSocket `open_session` command opens by path without requiring a listed row. The path can name a folder nested under an included folder. The command also runs folder-source open hooks. The dashboard uses this path to open manager sessions in the manager root.

Archiving a folder does not archive its sessions. Its non-archived saved sessions still appear in `pimote_find_sessions`.

A persona session runs in the persona folder. Its `AGENTS.md` supplies persona instructions.

## Mobile Session pane

Open the **Session** icon in the chat header to switch conversations, inspect subagents, or reach files and settings. Tap a subagent row to see its activity and controls without switching chats. Tap **Open** to open its chat.

Each subagent row shows its context percentage and dollar cost when known. It lists the model only when it differs from the direct parent’s model. A child view still shows the root session’s files and panels.

## Live state

Session cost updates as Pi records usage, even while the conversation is idle. It includes subagent usage that the provider records in that session. Subagent rows get their totals from the provider and can update without an open child chat. Do not add these totals together: a parent can already include its children’s usage.

`pimote_find_sessions` searches saved records in known folders. For open sessions in the results, it reports `status` and `needsAttention`. An open session without a saved record does not appear.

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

`pimote_archive_sessions` marks records archived without deleting them, then closes any live runtimes and their observers. Archiving stops a running turn. Outcomes are `archived`, `open_slot_evicted`, and `not_found`.

## Idle reaping

Pimote closes idle session runtimes but keeps their records for later reopening. Extensions can veto reaping while they manage background work the root session cannot see. See the [activity guide](../../packages/sdk/docs/activity.md) for the reaper interval, timeout, busy conditions, and responder contract.

## Interrupted runs

A session that lost its process mid-turn continues on its next load. Pimote appends a hidden `session-idle` marker when a turn finishes on its own terms, and gives a session without that marker one continuation turn at load.

Pimote records no marker when it tears a runtime down mid-turn, as at server shutdown, so those sessions also continue when they load next.
