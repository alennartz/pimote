# Multi-user session chat

## Scope

People with a session open can coordinate a shared run without waiting for everyone to approve. Presence counts distinct connected usernames with the session open. Switching to another chat does not change presence. Two connections from the same username count once. Usernames come from the connection, are not authenticated, and do not change session access.

The delivery modes also serve solo chat. Shared voice is out of scope. Existing solo voice and legacy client commands remain compatible.

## Delivery

| Intent            | Server sees idle                                                                | Server sees running                                                                                        |
| ----------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Send / Steer      | Post and request a kickoff. Solo starts immediately. Shared uses the countdown. | Submit a steer to Pi immediately. Pi takes it after the current assistant turn and its tool calls.         |
| Follow up         | Treat a racing submission as an idle kickoff request.                           | Submit a follow-up to Pi immediately. Pi takes it when the current work would otherwise stop.              |
| With next message | Post without requesting a kickoff. Join the next fresh run.                     | Stage for the next fresh run. Never attach to a steer, a follow-up, a retry, or an automatic continuation. |

The web composer shows **With next message** only when idle and **Follow up** only when running. The server accepts the intent even if Pi's state changed before admission. Each action applies to one submission. Main-button and Enter behavior remains Send / Steer. The desktop split button exposes the alternate action and its direct shortcut. On phones, dragging up from Send reveals the alternate without taking focus from the draft. Moving far enough highlights it. Release while highlighted to send. Move back down or release early to cancel without losing the draft. A brief first-use nudge cues that gesture. The phone chat has no presence row. Names are in the Session pane.

Pi owns the running queues. It preserves arrival order within each mode and checks steers before follow-ups at the relevant delivery points. The default is one at a time. Taking all waiting messages at one delivery point does not merge their contents into one message. A steer cannot overtake a follow-up Pi already took. Pimote shows two timing groups in the normal running view and does not inject messages from its own tool-turn timer.

## Shared kickoff

Pimote owns staged contributions and the kickoff countdown. Idle posts appear to peers in submission order as ordinary authored chat rows, not as recallable pending rows. A post waiting for the next run does not start a countdown on its own. Once a shared countdown exists, each additional post admitted to that batch adds time, including **With next message** contributions.

The starting policy is a two-second base and 250 milliseconds per word. Add time for new text only, up to 20 seconds remaining. A new post after held zero starts the additional time from zero. The server owns the deadline. The client animates its remaining-time track from server state.

- **Hold** blocks automatic kickoff without stopping the clock.
- **Resume** lifts Hold without changing the deadline. At zero it starts the batch.
- **Run now** clears Hold and the remaining wait in one action. At held zero, one control is enough.

Any open user can operate these controls. On phones, icon controls float at Abort's anchor and replace Abort before kickoff. The thin track is the only countdown element that uses transcript height. The shared/solo decision is made when the first kickoff request is admitted. Once started, a countdown keeps running if peers leave, including if all disconnect. A later solo kickoff does not use the shared countdown. An uncommitted batch prevents idle reaping.

Commit freezes membership. A post that arrives after commit cannot join that batch. Pimote sends the committed batch in one startup operation. Pi receives the starting prompt first and the staged context in staging order. The web transcript keeps the order in which people saw the posts. A command or input handler that does not start a run does not consume waiting context. A run-level preflight failure keeps the batch visible and blocks automatic retry.

## Recall, authorship, and reload

Running submissions have stable IDs and appear in the running queue before delivery. Only the author can recall a submission. Recall fails once Pi has taken it. Duplicate text has no effect on identity, ownership, or order. Messages that Pi took replace their pending rows. Idle posts are not recallable.

Capture the author at submission. Pimote shows that username on live and reloaded rows only while two or more users have the session open. The model receives the author without a change to the saved message text. Do not infer an author for historical messages. Changing a username does not rename earlier posts.

Store posted chat entries in the Pi session file, including before its first run. A posted entry has no model context. Link the corresponding ordinary user entry to the post ID when Pi saves it. The transcript projects a single row per post. On restart, restore posted rows and IDs but do not start an undelivered batch automatically. The recallable running queue is live-only. A stock Pi CLI opens the file and shows only ordinary messages Pi received. It neither renders staged posts nor takes them into a new prompt. Fork behavior remains outside this design.

## Interfaces

- **Session observer host → Session surface:** supply the usernames of connected observers with the session open. The surface admits submissions using caller identity, not a username from the payload.
- **Client → Session surface:** `submit_chat_message` carries the message and `steer`, `followUp`, or `nextTurn` intent. `recall_chat_message` names a `submissionId`. `set_chat_hold` carries a boolean `held`. `run_chat_now` commits the eligible kickoff. Existing wire commands remain supported.
- **Session surface → Client:** the transcript carries stable submission IDs and optional usernames. A chat snapshot supplies distinct participants, running pending items with submission IDs, and an optional kickoff deadline and hold. Live updates and reconnect snapshots converge.
- **Session surface → Pi:** one startup call accepts the initiating prompt and staged user context through a `nextTurnMessages` option on `prompt()`. During a run, Pi accepts steer and follow-up submissions and supports recall by submission identity. The integration reports the saved native entry ID after persistence. Queue removal and saved authorship never match text to infer identity.
