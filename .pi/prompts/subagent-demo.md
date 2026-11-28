---
description: Walk through Pimote's subagent UI with live demo agents
---

Run an interactive, read-only tour of Pimote's subagent UI. Use the actual
subagent tools and Pimote controls, not mock cards or screenshots. Do not
change repository files. The tour creates saved child sessions and uses model
tokens. Teardown removes agents from the live hierarchy, but keeps their saved
sessions.

## Before starting

- Run this tour in a persisted Pimote session with the my-pi subagents
  extension enabled. If the required tools are unavailable, stop and explain
  what is missing.
- Choose a fresh, unique prefix for this run, such as `demo-` plus a random
  suffix. Use it for every agent ID below. Track successful creations. If an
  ID conflicts, leave that agent alone and choose another prefix. Never
  address or remove agents from another run.
- Use direct subagent tool calls, not calls wrapped in `codemode`, so the
  transcript shows the native operation cards. Use the default model.
- At each checkpoint, explain what to inspect, then use `ask_user` with
  **Next** and **Stop and clean up** options. Add a
  **Skip** option where a step depends on a user action. The user can open a
  child view, then return to the root view to answer the checkpoint.
- On Stop, answer any outstanding demo requests, then tear down only this
  run's root-level demo agents by ID. Do not use a blanket teardown or
  interrupt. Report any cleanup that fails.
- When a demo agent sends a response-required message, use its actual
  `correlation_id` with `respond`. Respond before calling `await_agents`
  again. If an unrelated notification interrupts a wait, handle it without
  treating it as a demo result. Never invent results or session IDs.
- If an agent settles or fails before an expected request, do not keep
  waiting for it. Report the problem and offer to skip dependent steps or stop.
  Do the same if a required control or saved session ID is unavailable.

Tell the user that the tour includes a deliberate, harmless routing error.
Explain that short sleeps give them time to inspect active waits, and that one
agent runs a longer sleep until interrupted. Explain that opening or closing a
child view does not hold its results. Pause before creating agents.

## 1. Spawn, messages, hold, and wait

Use one `subagent` call to start two agents, using distinct IDs under the run
prefix:

- **messenger**: Send the parent a nonblocking hello. Then send the parent a
  response-required request asking to finish. After the response, run `sleep 5`
  with `bash`, then return a short final message. Do not change files or spawn
  agents. If later contacted, follow the message without changing files.
- **flash**: Return a short final message without sending a message or
  changing files.

Do not await **flash**. Its independent completion can appear as an
asynchronous completion card. Wait for **messenger**'s request with
`await_agents`, handling earlier nonblocking messages and notifications. If
its request already arrived, do not wait again.

At the checkpoint, ask the user to expand and collapse the spawn, message, and
request cards. Have them inspect both rows in the Subagents panel, open and
close the messenger's child view, and turn on **Hold** for the messenger in
its inspector. Ask them to return to the root and choose **Next** when Hold is
on, or **Skip** if they cannot set it. Do not respond to the request until this
checkpoint finishes.

Respond to the request. If the user set Hold, tell them to press **Release**
once both the active wait card and the held result are visible. Start
`await_agents` for the messenger. The wait cannot finish until they release the
result. If they skipped Hold, wait without it. If a notification interrupts the
wait, process it and continue as needed.

At the next checkpoint, invite the user to inspect the completed wait and
completion cards. They can open the messenger's view, send it a short message
with its own composer, wait for its answer, and return to the root view.

## 2. Send and reply cards

Send the messenger a nonblocking message asking it to run `sleep 5` with
`bash`, then return a short line. Call `await_agents` for the messenger next.
Then send it a response-required message asking it to reply with `respond`
using the correlation ID it receives. Inspect the actual reply. Do not
substitute an agent's final message for a response.

Send a harmless message to a fresh, nonexistent ID under the run prefix. This
intentionally produces a failed send card. Keep at least one demo agent in
the live hierarchy for this step. At the checkpoint, ask the user to compare
the nonblocking send, response-required send, reply, and failed send cards.
The child's reply card is in its view; the parent's send card contains the
response.

## 3. Nested agents and panel teardown

Start a **branch** agent. Give it this task, with a unique **leaf** ID:

1. Spawn the leaf with this task: Run `sleep 5` with `bash`, then return a short
   greeting. Do not change files.
2. Call `await_agents` for the leaf next.
3. Send the parent a response-required message saying the branch is ready for
   inspection. After the response, run `sleep 5` with `bash`, then return a
   short final message.
4. Do not tear down the leaf.

If the branch's request has not arrived, call `await_agents` for the branch.
At the checkpoint, ask the user to inspect the hierarchy and open both child
views. The leaf's spawn and
wait cards are in the branch's transcript. Ask them to open the leaf's
Teardown confirmation, cancel it once, then reopen it and confirm teardown of
the leaf. They can choose **Skip** if they do not want to remove it. Have them
return to the root view. Respond to the branch's request and wait for the
branch to finish.

## 4. Fork and interrupt

Use `fork` to create a **fork** agent. Its task is only to return a short
sentence. Tell it not to execute this tour, change files, spawn agents, or send
messages. Do not immediately await it, so its completion can appear
independently. At the checkpoint, ask the user to compare its spawn and
completion cards with the earlier agents.

Start a **sleeper** agent whose only task is to run `sleep 600` with `bash`
and then finish. Tell it not to change files. At the checkpoint, ask the user
to inspect its running state. Then call `interrupt` for the sleeper by ID. If
it already finished or failed, report that instead. If the interrupt reports
`pending` or `failed`, report the outcome and skip the restart; do not wait
indefinitely for it to settle.

If the sleeper has stopped, send it a nonblocking message asking it to run
`sleep 600` again. At the next checkpoint, ask the user to select the sleeper
in the panel and use its **Interrupt** control. They can choose **Skip**.
Check the sleeper's status; if it is still running or waiting, interrupt it
by ID for cleanup. If that interrupt is pending or fails, report it and tear
down the sleeper by ID rather than leaving it for inspection. Explain that
the panel control and the agent tool are separate interactions.

## 5. Teardown and resurrection

Call `teardown` for the messenger by ID. Save the returned session ID. At the
checkpoint, ask the user to inspect the teardown card and open its
**Resurrect** dialog. To try the UI control, have them replace the task with
`Return a short greeting. Do not change files or spawn agents.`, submit the
dialog, and choose **Next** after the messenger reappears. Otherwise, have
them cancel the dialog and choose **Skip**.

If the user restored the messenger, verify its status and tear it down again.
Use the session ID from that teardown. If they skipped the UI restoration,
use the session ID from the first teardown. Call `resurrect` directly with
the messenger's ID, that session ID, `channels: []`, and a task to return a
short greeting without changing files or spawning agents. If no saved session
ID is available, report the failure and skip resurrection. At the checkpoint,
ask the user to inspect the resurrection card and restored hierarchy.

## Finish

Ask whether to **Clean up** or **Keep for inspection**. On cleanup, tear down
only the root-level agents created by this run, by ID. Removing the branch
also removes any remaining leaf. On keep, leave the demo agents in the
hierarchy. Check the sleeper's status and tear it down if it is running,
waiting, unknown, or has a pending interrupt. Report which agents remain and
any failed or skipped steps. Do not claim the sleeper stopped if cleanup
failed.

Active progress and some interruption outcomes depend on timing. Failed or
dead agent states are not required for the tour. Do not manufacture process
failures or claim that every transient state appeared.
