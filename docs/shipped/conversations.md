# Conversations

A conversation can be a coding chat in a workspace, an Agent’s direct chat or a Team board. Several people can share it. See [Agents and Teams](agents.md) for inviting guests and choosing who replies. Each Agent has one shared root conversation: its direct chat. Open it from **Agents** even if you last spoke to the Agent as a guest.

## External harnesses

If an operator installs an [adapter](../../packages/sdk/docs/external-harnesses.md), its models appear alongside Pi in the **Model** picker. Choose a model and effort under **Settings → Configuration → Conversations → Default model** for new coding conversations. The model selects the harness. [Persistent Agents](settings.md#agents) use their own model settings. Team boards have no model.

Pimote keeps the coding conversation and its display history. A harness keeps its own **backend session**, the context it needs to continue. Reopen the conversation from the same workspace after a disconnect or restart. If an external harness cannot resume, Pimote won’t resend an interrupted prompt or start a replacement. You can search, review Git changes, send messages and manage work in the same queue across harnesses. Other controls depend on the active harness. See [Claude Agent](claude.md) and [Antigravity](antigravity.md).

## Compact, switch harness, and handoff

- **Compact (`/compact [focus]`)**: Choose **Compact and continue** or send `/compact` (optionally with focus instructions, such as `/compact focus on tests`) to summarize context without starting another turn. Pi, Claude Agent, and Antigravity run native compaction in place; harnesses without native compaction fall back to compacting into a fresh backend session inside the same conversation.
- **Switch harness**: Select a model from another harness in the **Model** picker (in the desktop composer or **Conversation actions** → **Run settings** on mobile). The dialog shows the source and target harnesses with an editable default compaction prompt (**Reset default** restores it). Choose **Switch & compact** to seed a fresh backend session on the target harness. The conversation keeps its ID and earlier branches.
- **Handoff (`/handoff [prompt]`)**: Send `/handoff` (for example, `/handoff implement the REST endpoint`), choose the target **Model** and **Workspace**, edit the **Prompt**, then choose **Create handoff**. You can switch conversations or close the app. The source shows as **Active** while Pimote writes the brief. Pimote sends it as the first message in a new coding conversation with a new ID, adds it to your work queue, then archives the source once the new turn starts. If the handoff fails or new work arrives in the source, it stays open.

## Pi records and slots

A saved Pi session has a JSONL file containing its history, display name, and usage. Pi stores the file under its agent directory, grouped by the encoded working directory path. The default location is `~/.pi/agent/sessions/`. Pimote stores the archive flag separately. Saved records survive a restart.

A session file normally starts with the first user or assistant message or the first post from Pimote chat. Pi sessions in tasks are saved on opening, even if still empty.

A **slot** is the live state of a conversation. It holds the Pi runtime, a replay buffer, and its observers. A second browser that opens the same conversation attaches an observer to the existing slot. It does not start a second runtime.

## Work queue

Your **work queue** contains open conversations and items you pull from the **Backlog**. Opening a conversation adds it to your queue. Closing it affects only you. Archiving a coding conversation closes it for everyone.

Choose **Backlog** in the web work queue to see shared work on this server. Create an item or open an [imported item](../../packages/sdk/docs/work-items.md), then choose **Pull into queue**. Anyone on the server can pull the same item. Change its state or link an existing task from its details. **Remove from queue** leaves the item in the backlog and in other people’s queues.

**New** work hasn’t started. **Active** work is in progress. **Blocked** work needs input. **Done** work is complete and ready for review. Everyone sees the same state.

If you're waiting to review a migration until its implementation task is archived, open **Parking options**, check that task and choose **Park**. Merging a pull request alone won't bring the review back. If you'd rather check tomorrow regardless of progress, park it until tomorrow morning instead.

On a phone, Pimote opens the conversation for the highest-priority item in your queue. If nothing needs attention, it opens **Live overview** while unparked conversations are working, or **Home** otherwise. Tap the back arrow in a conversation or Live overview to return to the workspace tree on Home. Use the queue bar at the bottom of Home or above the composer to switch conversations.

On desktop Home, choose **Work queue** at the bottom left or **Apps** at the bottom right. Both drawers can stay open while you type. Use the **−** button at the top right of either drawer to minimize it.

In a new desktop conversation, open **Work queue** at the bottom left. Once the conversation starts, the queue floats to the left of the composer, above the browser preview when one is available. Choose **Minimize work queue** (−) to give the conversation more room. The queue also collapses automatically on narrower screens, regardless of your [transcript width](settings.md). Choose **Work queue** above the composer to reopen it.

Press **←** at the start of the composer to focus the browser preview. From there, press **↑** for the bottom queue row or **→** to return to the composer. Without a preview, **←** goes straight to the current conversation in the queue. Use **↑** and **↓** to move between rows, wrapping at either end. Press **Enter** to open a conversation, **→** for its options, or **Tab** to return to the composer without switching.

On desktop, choose **Expand navigation** to show the workspace tree or **Collapse navigation** to return to the icon rail. The pane starts collapsed by default. This browser remembers your choice across Home, conversations, Live overview and reloads. The right pane is for [subagent boards](#subagent-boards) and the subagent tree. Drag either pane’s inner edge to resize it, or focus the edge and use **←** and **→**. Reopening a pane restores its width when space permits. If both panes won’t fit beside the conversation, opening the subagent pane collapses navigation to the rail, and expanding navigation closes the subagent pane.

The Manager draft stays put when work arrives. Next up is the oldest **Done** item, followed by **Blocked**, then **New**, oldest first within each group. The highest priority appears at the bottom of the desktop queue and each mobile list. To put it at the top instead, enable **Settings → User → Work queue → Highest priority at top**. This changes only the display order. Choose **Until unparked** to save a draft without returning to it automatically. Reading a question does not resolve it.

The web client removes unused drafts from your open list after about 5 minutes away from the conversation. It skips saved conversations, parked or locked drafts, drafts open in another tab, and drafts with unsent text or attachments. Running Bash commands, including `!!` commands, keep the draft open. Removing a draft does not stop its runtime or delete a session file.

[Archived](workspaces.md) conversations you open for reference keep their work state and appear across your devices with an archive icon. Auto-advance skips them. They leave your queue after five minutes away unless you have unsent text or attachments. Closing one leaves the conversation archived. A draft on a disconnected device protects the entry for up to a week.

- A [mention](agents.md#who-replies) opens the conversation for you without changing its work state. Idle Team boards are **Blocked**. Close a board if you don’t want it in your queue.
- **Blocked** includes unanswered dialogs and ordinary replies where the agent stopped without declaring completion. A coding agent calls `pimote_conversation_done` when it judges the assignment against the [completion criteria](settings.md) and considers it complete. The item becomes **Done** when the run settles. Choose **Review changes** to open the workspace’s recorded Git changes when available. Send a message to request more work. Typing hides the immediate actions. On desktop, arriving at a Done conversation focuses **Archive conversation** when available. Press **Enter** to archive just that conversation. Press **Tab** to move through the actions to the composer, or **↓** to jump there from any action.
- In a direct chat, the Agent calls `pimote_request_done` when the current request meets the same criteria. Once the reply finishes, choose **Close chat** to remove it from your queue without affecting anyone else’s. On desktop, press **Enter** when **Close chat** has focus. Sending another request clears **Done** and continues the same conversation.
- Choose **Compact and continue** or send `/compact [focus]` to summarize the context without starting another turn. The conversation shows as **Active** during compaction. If Auto-advance is on and the conversation is unlocked, the usual countdown to the next conversation or Live overview starts immediately. After successful compaction it returns to **Blocked** for your next message, even if it was Done or parked.
- With **Settings → User → Auto-advance** on (the default), a countdown starts when the agent receives your message or answer. Steers and follow-ups start the countdown as soon as Pi queues them, even if the agent is still working. The default is 0 seconds (immediate); choose 0–60 seconds in User settings. Select **Lock here** to stay. If the agent replies or needs input before you leave, you stay in the current conversation. A shared countdown or unresolved vote does not advance you. Other people's replies do not move you. **Lock** keeps you here; unlocking advances only after you contributed while locked. Press **Mod+L** to lock or unlock the current conversation.
- After an automatic switch, a reminder appears only if your last message or answer in that conversation is more than 60 seconds old. It shows the workspace, its primary if applicable, the conversation name and your last interaction. Quotes appear with your comments, files by name and images as thumbnails. Longer previews stay visible longer. Typing dismisses the reminder immediately. Questions take precedence.
- Choose **Schedule follow-up** in a coding conversation’s queue options. Type the prompt and press **Enter** to schedule it, or **Shift+Enter** for a new line. The new conversation stays parked in the same workspace without changing your view. It starts automatically when the original conversation is archived, even if your browser is closed. Closing the original doesn’t start it. Unparking the draft manually cancels the schedule.
- **Park** defers the item for everyone without stopping work. Anyone who has it in their queue can unpark it. Click the clock or press **Mod+Shift+P** to park for **1 hour** by default. Change this in **Settings → User → Default park duration**. Tap the clock again to unpark early. Sending a message or answering a question also brings the conversation back immediately.
  - On desktop, use the down arrow beside the clock for **Parking options**. On mobile, swipe up or hold the bottom-right button (**Abort**, **Lock** or **Unlock**) to reveal the clock. Swipe up on the clock for **Parking options**. Tap the center preview to open the next conversation, or swipe up for Done, Blocked and New. Tap the clock with a count on the right of the queue bar to cycle through parked conversations without unparking them. Swipe up on it to see when or under what condition each conversation returns.
  - Check any combination of tasks and conversations, then choose **Park**. The conversation returns when all selected items are archived. Checking a task includes its conversations. Uncheck a child to wait only for the remaining checked conversations instead of the task. You can select other conversations in the same task. Closing a conversation doesn’t count as archiving it.
  - For a timed return, tap **30m** or **2h**, or enter a duration like `45m`, `1h 30m` or `2d` and press Enter or tap the arrow. Numbers alone mean minutes. The calendar opens a date and local time picker, initially set to tomorrow at 9:00. Choose **Park conversation** to confirm or **Back** to return to your selections.
  - For no automatic return, choose the infinity button (**Until unparked**).
- **Close** removes a conversation from your open set without stopping it. For a coding conversation, **Archive conversation** closes it for everyone but keeps its record and harness history. For active work, choose **Abort and archive** to stop the run and archive the conversation. On mobile, swipe left to close or right to archive. Stopping active work requires a tap after the swipe. Swipe an Agent’s queue row either way to close its direct chat for you. Long-press for other actions. Check the scope before [archiving a whole task](tasks.md#archive-and-restore).
- If someone else has an affected conversation open and is connected, a 15-second countdown allows either of you to hold, resume, cancel or archive now. **Keep open** cancels the archive. The run continues until the archive goes ahead. New work cancels the pending archive.

With auto-advance on, sending a message, closing, archiving or parking the current conversation takes you to the next Done, Blocked or New item. If none are ready, you’ll see **Live overview** while any unparked conversation is working. If the queue is empty or only parked conversations remain, you’ll return to **Home**.

**You’re caught up** shows one tile per working conversation, including conversations where only guests or subagents are still active. On narrow screens, tiles stack and the grid scrolls once they reach their minimum height. Task tiles show the primary workspace beside the task name. Running and waiting subagents get priority inside their parent’s tile. If the same space can show more tiles without losing detail, Live adds errored subagents first, then recently idle ones. The header counts active subagents. The total on a conversation tile includes nested and idle subagents. Each tile pins your latest message or the subagent’s assignment above the live reply. On mobile, You and Agent previews show a few lines of plain text, with an ellipsis when the text is cut off. Larger desktop tiles also show earlier steps from the same reply, fading at the top. When space allows, you also see the working directory, model, context window and usage breakdown. The file counts under the Git branch show recorded conversation changes, not the current staging area. Select a tile to open its conversation.

A working [Agent](agents.md) gets a tile for its direct chat. When it’s a guest, a colored dot marks each coding conversation where it’s working. Its portrait moves between those tiles as it replies. Select the portrait for its active conversations or **Agent settings** to change its icon. Quick replies can be grouped or skipped; open the conversation for the full exchange.

Team boards don’t take up tiles. When one Agent addresses another on a board you have open, a light travels between their portraits if both are on the grid. The bubble names the board. Guest activity and Team exchanges are local to your server. Reconnecting restores current activity without replaying old replies. With reduced motion, portraits change places without travelling and message trails are hidden.

When an agent mentions a teammate on a [subagent board](#subagent-boards), a dot travels through the gaps between their tiles and the receiving tile briefly glows. Both tiles must be visible. Live overview skips old posts when reconnecting and respects your device’s reduced motion setting.

The large number is the conversation or subagent’s total cost. The average below it uses the last 10 completed assistant rows, including matching tool-result costs. Rows without reported usage do not count. The default tiers are Low (under $1), Typical ($1 to under $3), Elevated ($3 to under $10), High ($10 to under $30) and Very high ($30 or more). Change the four USD thresholds in **Settings → User → Live overview · Cost colors**. These are color cues, not spending limits. Context colors change above 70% and 90% of the model’s window.

Use the **Live overview** grid icon beside the Pimote logo on desktop or at the left of the mobile conversation bar to return to the grid without stopping work. Opening the grid yourself skips conversations already in the queue. With auto-advance on, Live overview opens newly ready conversations immediately, regardless of your delay setting. The grid checks again when you return to the app. On desktop Live overview, choose the **Work queue** icon at the bottom of the navigation rail. On Home, choose **Work queue** at the bottom left. Its icon uses the Done color if any conversations are Done, the Blocked color if any are Blocked and none are Done, and the default color otherwise. On mobile, swipe up on the clock at the right of the queue bar to find parked conversations. Use **New…** on mobile or **Mod+K** on desktop to [start more work](tasks.md#start-a-task).

## Conversation changes

Pimote records Git working-tree observations associated with a root conversation. It attempts a root baseline at the first root or managed-child turn start. At an outside child's first turn start, it also attempts that checkout's baseline. If a checkout becomes available later, its history starts with the first eligible observation. The baseline is the working tree as observed then. It does not describe earlier changes.

After each root turn, Pimote records the root scope. After each managed-child turn, it records the root scope and, when applicable, that child's outside-checkout history.

The review compares observed working trees, not commits. It shows net changes and does not identify who made them. Concurrent human or agent edits can appear in a capture.

A root history covers the root checkout and direct Git members of its hub. A child working in that scope appears in the root history. A child working in a Git checkout outside that scope gets a separate history owned by the root conversation. Managed children that use the same outside checkout share that history. Child turns are recorded without opening a child view. A child outside any Git checkout still triggers a root capture when the root has a Git scope.

Conversation change review is available in the web client, including when opened from the Android phone app. The changed-file count comes from recorded changes, not the staging area.

- **Desktop:** Select the branch in the top right of the chat header to preview changes. In a hub, expand a repository to see its changed files. Choose **View conversation changes** to open the full review.
- **Mobile:** Tap the changed-file count in the chat header to open the review directly. For a preview, open **Conversation actions** (…), then select the branch under **Conversation details**.

For a saved or archived conversation, choose **View conversation changes** from its conversation actions. This opens a read-only review and does not reopen the conversation. A child with a recorded history opens its matching checkout and hub-member filter.

The review opens with the net difference from the first successful snapshot to the latest recorded snapshot. Choose a file on the left, or tap the filename on a phone to search the changed files. Desktop offers **Unified** and **Split** views. Open the conversation name to filter repositories without moving a pinned range.

Use the arrows on the bottom timeline to step through changes. Open **Start → Latest** to compare snapshots. Drag **Start** or **End**, or select a snapshot and choose **Start here**, **End here** or **Only this change**. Choose **Compare** to apply the range. **All changes** resets the range. **Transcript** opens the saved turn for the end snapshot when available.

**Quote a diff.** In an open conversation, select a line number, then another in the same hunk to extend the selection, or choose **Quote hunk**. Write a comment and choose **Add to reply**. Repeat across files. **Feedback** shows the count and takes you to the root conversation’s composer. You can inspect, edit, reorder and remove the quotes alongside other reply chips. Nothing is sent until you submit the message. The agent receives the checkout, path, snapshot range, selected lines and comment.

Only complete text patches ending at the latest snapshot on the active branch accept feedback. **End at latest** keeps your starting point. If a newer snapshot arrives or a quoted file no longer matches the recording, sending is blocked. Choose **Review latest**, select lines again and **Update reply** to keep your comment with a new quote, or remove the stale chip. A file changed since the last recording needs a new snapshot before it can be quoted as current.

Pimote captures the working-tree contents of tracked paths and non-ignored untracked paths. Unchanged working trees and failed capture attempts don’t add timeline entries. After a failed attempt, the next successful snapshot shows the net difference from the last one. **Latest** means latest recorded, not necessarily the live working tree. Capturing does not change the real Git index, create commits, or restore files. Regular files larger than 10 MiB are recorded as omitted content, and binary files have no text patch. Omitted content and unavailable older snapshots do not mean that a checkout or file was deleted.

Closing or archiving a conversation keeps its history. Captured contents, including eligible untracked files, are stored as Git objects. History has no separate age or count limit. Deleting the conversation removes its history and releases its Git references. Git determines when unreferenced objects are removed. Review history does not resume the conversation or modify a checkout.

## Workspaces that accept conversations

Pass `workspacePath` to `pimote_start_conversation`: use the canonical `path` of a [primary workspace](workspaces.md) or the `path` of an active [task workspace](tasks.md). Restore an archived task before starting or resuming a conversation there.

A source-listed workspace can be marked `missing: true`. Pimote attempts to create a missing source-listed hub before opening it. A source's `onWorkspaceOpen` hook can create other missing workspaces. A hook error or a directory that remains absent prevents opening.

The WebSocket `open_conversation` command can also open a directory outside the listing, such as the manager root. Managed task storage accepts only available task roots, not arbitrary nested paths.

Archiving a workspace from the tree leaves its conversations alone. **Archive entire task** also archives the task’s remaining conversations. You can close an [Agent’s direct chat or a Team board](agents.md) but can’t archive, fork or reset it independently.

## Edit workspace instructions

For an Agent, edit `SOUL.md`. The following `AGENTS.md` actions apply to coding workspaces.

Choose **Conversation actions** (…) → **Edit AGENTS.md**. If the workspace root contains variants such as `AGENTS.local.md`, each opens in a separate tab. This includes files ignored by Git, but not files in subdirectories.

Switching tabs keeps your edits. **Save all** writes only the changed files. If `AGENTS.md` is missing, editing a variant alone won't create it.

## Conversation actions

Choose **Conversation actions** (…) in the chat header on desktop or mobile. **Outputs** appears when the conversation has reports, pending downloads or extension cards. **Conversation details** shows participants and diagnostics. On mobile, it also shows the Git branch. You can copy the conversation ID and, when available, the working directory and Pi session file here.

On desktop, use the composer to change the model and thinking level or check usage. On mobile, use **Conversation actions** → **Run settings**.

A child chat keeps the root’s outputs. Run settings and diagnostics follow the conversation you’re viewing.

## Voice calls

To talk about multiple conversations on mobile, swipe up from the center of the queue bar and tap **Call** beside **New…**. On desktop, click the phone icon at the top of the left sidebar. You can move between conversations while the call stays connected. In the Android app, these controls open the native call screen unless Android Auto is handling the call. Lock the phone or go back to the transcript without hanging up. Tap the ongoing notification to return to the call. If the app can’t reach Android, reopen Pimote and check **Settings → This phone**. You can also use **Drive** or the first row in Android Auto.

A **work queue call** connects you to Manager’s shared chat. Anyone with access to that chat can read your conversation, including queue details. Manager follows the first ready item in your queue across [connected servers](federation.md#users-and-conversations), or keeps your current focus if it’s already monitoring for you. Only the focused conversation’s updates come through. If nothing is ready, Manager waits. When you move on, you get the next conversation’s current state rather than a backlog.

With auto-advance on, sending work or answering a question moves you on after your usual delay. Lock the conversation to stay with it. Manager can change focus without moving your browser. Messages, answers, locks, parking and archives affect the same queue you see there. Try:

- “What needs my attention?”
- “Lock onto this one and ask it to run the tests.”
- “How’s the Android build doing?” Check another conversation without switching.
- “Switch to the Android build.” Or just say “Next.”
- “Read me the last exchange on the deployment task.”
- “Choose the second option and tell them to keep the backup.”
- “Start a new conversation in the website project and ask it to check the mobile layout.”

You can answer a pending question with a listed choice, a choice with a note, or your own answer. The conversation’s server checks that the original question is still open. If someone has already resolved it, your answer won’t be applied to a replacement question.

Check the scope before confirming an archive: accepting an entire task can remove its checkouts. Hanging up stops monitoring only if the call started it. Work already delegated continues.

To **call a conversation directly**, use the microphone in the desktop composer or **Conversation details** on mobile. On the server you’re connected to, you can call a Pi coding conversation or an Agent’s direct chat. Calling Manager this way leaves queue monitoring unchanged. External harnesses and Team boards don’t accept direct calls.

Connecting interrupts the resident’s current run. If another device holds the call, choose **Take over** in the browser or **Move call here** on the phone to transfer it. Android Auto never takes over. The conversation keeps its tools and transcript. Calls use its model unless you set a [voice model](settings.md#native-config). Hanging up or losing the connection restores the conversation’s model and thinking level. Delegated work keeps its own model. Replies are spoken as they stream and you can pick up by typing after you hang up.

During either kind of call, talking over the agent stops its speech, not its work. If it’s busy, your words steer it after the current turn and its tool calls. Use the abort control to stop the speaking agent’s work. On Android Auto, say “Pimote, hang up” on its own to disconnect.

## Shared browser

With Vercel’s `agent-browser` CLI (0.45.0 or later) and Chromium installed on the server, a live preview appears to the left of the desktop composer when the agent opens a local browser. Hover over the preview to enlarge it, or click it to open the viewer in a separate tab. When the margin is too narrow, use **Browser** in the conversation header instead. On mobile, the browser icon in the header opens the viewer in place, so your device’s Back gesture returns to the conversation. Choose **Chat** in the viewer to return to the conversation on either device. The navigation arrows control the remote page. The viewer follows the active browser tab, not the conversation selected elsewhere. Use the conversation menu to switch between named browsers.

A root conversation and its subagents share the browser menu. Each agent has its own default browser. Open a subagent’s conversation to preview its browser. If it hasn’t opened one, the preview stays hidden. Clicking a preview opens that same browser in the viewer. Switching browsers in the viewer doesn’t change which browser an agent controls.

**Browse** sends input to the same page the agent controls. Neither side pauses the other. **Feedback** lets you pick an element, select its parent, or drag over an area. Add comments to send together. Each screenshot is taken at selection time; sending shares the annotated images and page context with the root conversation, even when you’re viewing a subagent’s browser. Check for sensitive content before sending. Closing the viewer does not close the browser.

Settings → Integrations checks the CLI and interactive subagent provider. Install via Manager opens a draft request for review. Start a new conversation after installing. Each root conversation has a separate browser namespace. The built-in local Bash tool, including calls from codemode, sets `AGENT_BROWSER_SESSION` to `root` or the subagent’s assigned name. Use `agent-browser session list` to see the names and `--session <name>` to work in another agent’s browser. Subagents require a provider that supports the [child Bash factory](../../packages/sdk/docs/subagents.md#child-bash-factory). Remote shells, custom Bash tools, and processes that replace the namespace are not automatically attached.

### Use a local security key in the remote browser

Security key forwarding is experimental and off by default. It lets you use an **already registered** external FIDO2 key for one HTTPS sign-in in a shared Chromium browser. It does not register new keys, forward USB devices, or send your PIN to Pimote.

1. On desktop, open the full viewer and go to the app's HTTPS page. You can enable forwarding before the app redirects you to your single sign-on provider in the same tab.
2. Choose **Use security key**. When the key is ready, start the website's security key sign-in. If a prompt was already open, dismiss it and retry.
3. Select **Review sign-in**. Check the approval tab's address, website origin, relying party ID and remote browser name. Approve only a request you started. Use Chrome's local prompt to select and touch your key.
4. Check the website in the viewer for the result. Approval sends the assertion to the remote browser; the site decides whether sign-in succeeds.

**Trust everyone who controls the remote browser.** Your private key stays on the authenticator, but the agent and other viewers can use the signed-in session. Chrome intercepts requests across that browser, not just one tab. Close unrelated tabs first: two tabs on the same origin cannot be distinguished. Sign out when finished. Don't share the approval link.

Only one viewer at a time can forward for a named browser. Forwarding follows HTTPS redirects in the same tab until a site requests your key. Once **Review sign-in** appears, leaving that origin cancels the request. Forwarding also ends if you select **Cancel**, close the viewer, switch browsers or tabs, leave HTTPS, or wait two minutes. Previews never handle approvals. Use a top-level HTTPS sign-in; cross-origin frames, platform credentials and optional WebAuthn extensions are not supported.

#### Set up forwarding

- On the server running the browser, set `PIMOTE_SECURITY_KEY_ORIGIN=https://keys.example.net` to a **dedicated** origin. Pimote serves only the approval page and its socket on `127.0.0.1:7511` (override with `PIMOTE_SECURITY_KEY_PORT`). Restart Pimote and start a fresh browser using the built-in local Bash integration with a Chromium build that supports unpacked extensions.
- Route the entire dedicated HTTPS host to that loopback port, preserving the Host, Origin and WebSocket subprotocol headers. Protect it with the same access controls as Pimote. It must be directly reachable from your desktop, including when the conversation belongs to a federated server. Don't log WebSocket subprotocols. Never fall back to the PWA, Apps or other content on this host.
- On your desktop, configure Chrome's [WebAuthenticationRemoteDesktopAllowedOrigins](https://chromeenterprise.google/policies/web-authentication-remote-desktop-allowed-origins/) policy with **only the dedicated approval origin** for Pimote. This gives that origin permission to request authentication for other sites. Never grant it to the main Pimote origin, which can serve agent-written scripts. Remove the permission before retiring or reusing the hostname.

For example, a Chrome machine policy for the host above is:

```json
{ "WebAuthenticationRemoteDesktopAllowedOrigins": ["https://keys.example.net"] }
```

Check the policy at `chrome://policy`. Machine policy worked with Chrome for Testing 161.0.8219.4 on Linux. Some builds, including 160.0.8195.19, additionally require an enterprise-affiliated profile even when the policy is loaded. A normal unconfigured browser cannot forward a key.

## Subagent boards

For a persistent group of people and Agents, use [Teams](agents.md#create-a-team). The **Subagent board** pane belongs to my-pi's subagents. When a conversation has subagents, choose **Subagent board** in the chat header. It opens beside chat on desktop and full screen on mobile. New agents and posts never open it for you. It stays available while agents are idle and closes when the last one is removed.

Choose **Subagents** to see who delegated each assignment. If the provider doesn’t support boards, **All subagents** opens the tree directly. Each row shows status, cost and context usage. Model and working directory appear when they differ from the parent’s. A directory under the parent’s appears as a relative path, using the shortcut name if the subagent was spawned through one. Fold a branch to see a summary of its descendants. The controls next to the root chat let you **Collapse all**, **Expand all**, or **Interrupt all**. In the maximized pane, these controls are in the **Subagents** header.

Select a row to open its chat. In a subagent’s chat, **Hold results** lets you continue the conversation without notifying the parent each time the agent goes idle. On mobile, expand the conversation controls to find it. Release the hold to send any held results and resume notifications.

**Interrupt** stops one agent’s current work. **Interrupt all** immediately stops all active subagents, including those in collapsed branches. The root conversation keeps running. Right-click or long-press a row for **Copy conversation ID** and **Remove subagent**.

With a provider that supports [child extensions](../../packages/sdk/docs/subagents.md#child-extension-factory), subagents see the root conversation’s current task goal, when set. They can manage durable Apps if Apps are enabled and their tool policy allows it. Use the shared Manager conversation for theme previews and contacting remote Managers.

On desktop, **Maximize pane** puts the board and its composer in the chat area with **Subagents** pinned on the right. Choose **Restore right pane** or press **Escape** to return to chat. On mobile, switch between **Subagent board** and **Subagents** at the top.

Choose the board name to switch between boards, including those of nested subagents. You can follow assignments and replies, load earlier posts and check unread counts without opening a child chat. Pimote catches up when you reconnect.

Each board belongs to one parent and its immediate children. For example, if the root delegates to `review` and `build`, and `review` delegates to `audit`, the root board has `parent`, `review` and `build`. The review board has `parent` (the reviewer) and `audit`. For the reviewer, the first board is local and the second is downstream. Posts do not cross between them automatically.

Choose the board, write a message, then select **Post** or press **Ctrl/⌘+Enter**. Each board keeps its own draft. Everyone on that board and anyone with the root conversation open can read posted messages. Human posts appear as **User**. Use a mention to notify someone:

- `@parent` addresses the selected board's parent.
- `@name` addresses one child by its local ID, such as `@audit`.
- `@all` addresses the parent and every child on that board except the author.

## Shared chat

In a coding conversation, [mention someone](agents.md#who-replies) to address them in the chat itself. A message directed only to a guest or another person stays visible as context without starting the coding agent. To include the coding agent, add `@coding`. The delivery options below describe Pi.

Opening a conversation from a browser adds it only to that user's open conversations. To invite someone, choose **Invite to chat** and select a connected user who does not already have the chat open. The invitation appears as a banner in their web client. **Join** opens the same conversation. **Dismiss** keeps their current view.

**Conversation actions** (…) shows who’s connected with the chat open. Switching chats does not remove a person. Open tabs with the same username count once. Guest replies are attributed in the transcript. Author names remain saved on messages. In the composer, **↑** and **↓** recall your own prompts and older messages without author information. **Alt+↑** jumps back through everyone’s prompts without changing your draft. Usernames are display names, not proof of identity.

Pi sees the current participants in every chat, including solo chats. When membership changes, the new list replaces the previous one on Pi’s next request. If everyone disconnects, Pi keeps the last nonempty list. Reconnecting with the same participants sends no update. Multiple tabs with the same username count once. Messages sent while two or more users are present carry a model-only `<author name="alice"/>` header. Solo messages have no header. Joining or leaving does not start a run or change stored message text.

- **Send** starts an idle solo conversation. In shared chat, posts appear immediately and a short countdown gives peers time to add context before Pi starts. Anyone with the chat open can hold, resume, or start it now.
- **With next message** posts context without starting Pi. It waits for a fresh run, not a steer or follow-up. While idle, **Enter** sends and **Ctrl/⌘+Enter** posts context in both solo and shared chats. Pi receives the message that starts the run first, followed by the context in posting order.
- While Pi runs, **Enter** steers after the current assistant turn and its tool calls. **Ctrl/⌘+Enter** queues a follow-up for when Pi would otherwise stop. You can recall your own pending messages before Pi takes them. Choose **With next message** from the delivery menu to save context for a fresh run instead.

On touchscreens, tap for the **Enter** action or swipe up and release on the highlighted option. While Pi runs, the first option is **Follow up**; slide higher for **With next message**. Slide back to the send button to cancel.

Typing pauses the shared chat countdown. Each edit renews that user's typing status for 20 seconds. The countdown stays paused while any user has active typing status. Sending or clearing a draft removes that user's status. A lost connection lets the status expire. Draft text stays private. Typing does not interrupt an active Pi run.

In shared chat, small text above the countdown bar lists other users who are typing. It never lists you or appears in solo chat. A manual **Hold** shows **Held by Bob** above any typing status. Manual holds and typing holds are independent. **Resume** releases only the manual hold. **Run now** overrides both.

When you abort from a chat, Pimote returns the text of pending steers and follow-ups to the drafts of the tabs that sent them. Posts for the next run stay in the transcript.

On desktop, use the arrow beside Send or Steer for the alternate action. On a phone, drag up from the Send or Steer icon to see the alternate. Release when it highlights to send. Move back down or lift before it highlights to keep your draft.

Pi's default is to take queued messages one at a time. Pimote respects existing Pi settings for `steeringMode` and `followUpMode`, including `all` values saved by earlier Pimote versions.

When you rewind to edit a sent message, the original stays on the old branch. Sending the revision includes any other waiting posts, not the original. After a restart or rewind, Pimote does not start a restored batch automatically. A solo send starts the run without a countdown and includes waiting posts as context. After a restart, undelivered steers and follow-ups are not restored.

### Catch me up

In a shared conversation with new activity, choose **Catch me up** from the command launcher or select `/recap` in the composer. The action stays hidden in solo conversations and when there is nothing to recap. Other participants do not need to be online.

The recap opens in a private dialog. It does not post a prompt, interrupt Pi, or add a response to the shared transcript. Expand the sources to read the original exchanges.

The recap starts at your last participation before this visit. Opening the conversation and scrolling through messages do not count as participation. If you send a message before asking for a recap, the recap still covers what you missed. Choose **Mark caught up** to remember the end of the recap for your next visit. Work that arrived during generation stays beyond that point.

The recap uses conversation text, shared questions and answers, and messages exchanged with subagents. It includes board posts exchanged in the active conversation, not entire board histories, child transcripts or routine tool output. It uses the conversation model unless you configure `recapModel` in [Settings](settings.md).

### Shared questions

With an `ask_user` extension that supports voting, everyone with the conversation open sees the question. If one username is connected, the answer goes to Pi immediately. If more usernames are connected, the first vote starts a countdown of at least 15 seconds.

A choice counts as one word for the countdown. A custom answer or note adds time based on its word count. The clock allows up to 60 seconds remaining. Each username has one vote and can change it until voting ends.

**Hold** prevents voting from closing without stopping the clock. **Resume** lets the clock close voting. **Finish now** closes voting immediately. **Cancel** hides the shared question in that browser without changing any votes. While voting is open, each username sees its own vote and the total vote count. Other users’ choices and notes stay hidden.

The web transcript keeps the question and answer visible. Expand the option count to see the original choices. After shared voting, the most popular choices appear first. Each choice lists its voters, with notes beside the people who wrote them.

## Push notifications

Pimote sends notifications to your enabled devices for conversations on your open list. Locking your phone, closing the browser or switching chats leaves that list unchanged. Removing a conversation from your list stops future pushes for it.

Reading the latest reply or sending a reply clears that completion alert for your username. When the agent starts working again, the previous completion clears for everyone. Swiping away an alert only dismisses it on that device. Following the conversation selection from another device or automatically advancing to a conversation doesn't count as reading it.

Each conversation keeps only its latest completion alert. Pimote groups three or more completions in the same workspace into a summary. Android groups completions that arrive close together so older alerts don’t make a new summary expire early. Tap it to open the most recently updated conversation. Replacements and summary updates are silent.

Questions and download offers stay separate. Their alerts clear when the question is resolved or the offer is no longer available. Reading or dismissing a notification doesn't change a conversation's Blocked or Done status.

Connected devices update immediately. A closed browser can catch up on the next push or when you reopen Pimote. Android also receives silent updates and checks outstanding alerts in the background. Network and battery restrictions can delay cleanup.

Pimote skips new completion and download alerts delayed by more than 10 minutes, and questions delayed by more than 30 minutes. Completion and download alerts expire after 2 hours, questions after 12 hours or their earlier deadline. Android can remove expired alerts while asleep. A browser may keep showing one until its service worker runs again. Check the work queue for outstanding work.

In the Android phone app, open **Settings → This phone** and turn on **Conversation alerts**. If necessary, tap **Sign in** first; browser sign-in alone doesn’t enable native alerts. If the site won’t load, long-press the Pimote launcher icon and choose **Servers** to edit or switch connections. **Android notification settings** applies to the whole app. Blocking it stops phone delivery without changing your server subscriptions. Open Pimote on the watch and allow notifications. The watch uses the phone app’s sign-in. If it expires, open Pimote on the phone and approve any sign-in prompt. If you get duplicates, turn off notifications for this site in Chrome on the phone. Leave notifications enabled for the native app.

For questions and completions on the selected server and profile, tap the alert on the watch or choose **Open on watch** from either device. The watch checks the live conversation before clearing its phone alert. To use the browser instead, tap the phone alert or choose **Open on phone** from the watch. Download offers and alerts for other servers open on the phone. Phone taps open the original conversation in the browser without changing the selection for Android Auto or the watch. Choose the same profile in the browser as in the app. A connected, focused chat suppresses new system alerts for that conversation, not for other conversations or profiles.

After an upgrade from a version that sent pushes to all devices, open Pimote once on each device. This links its existing subscription to your Pimote username without another permission prompt.

## Live state

Conversation cost updates as Pi records usage, even while the conversation is idle. It includes subagent usage that the provider records in that Pi session. Subagent rows get their totals from the provider and can update without an open child chat. Do not add these totals together: a parent can already include its children’s usage.

`pimote_find_conversations` searches saved records in primary and task workspaces, including archived tasks. Use `workspacePath` to limit it to one exact path and `includeArchived` to include archived conversations. For open conversations in the results, it reports `status` and `needsAttention`. An open conversation without a saved record does not appear.

| Field            | Meaning                                                                        |
| ---------------- | ------------------------------------------------------------------------------ |
| `status`         | `working` while a turn runs, `idle` between turns.                             |
| `needsAttention` | Legacy activity flag set on settling and cleared on view. Not the queue phase. |

## Transcript

Your messages sit on the right; teammates and the agent appear on the left. Select the cost next to a response for usage details. For a subagent, select its row in **Subagents** and expand **Details**.

Press **Ctrl/⌘+F** to find text in the conversation. In Agent chats and Team boards, if the recent messages have no match, Pimote searches earlier messages until it finds one or reaches the beginning. A **+** after the match count means there’s more history to search. Choose **Find earlier** to continue.

Opening an older result or quoted passage shows the surrounding messages. Use **Load earlier messages** or **Load later messages** to keep reading, or **Jump to latest** to return to the live conversation.

On desktop, the header shows the workspace, task (when applicable) and conversation name. Open **Add context** (+) to attach files, search the workspace, [mention someone](agents.md#who-replies) or choose a slash command. **Reference workspace file** inserts an `@path` at the cursor without uploading a copy. Choosing a command puts it at the beginning of the draft without sending it. Commands supplied by an external harness show that harness’s icon beside the command name. Press **Escape** to return from search to the menu.

**Reference another conversation.** Type `#` at the start of a word and search by conversation name. Choose a result with ↑/↓ and Enter or Tab, or press Escape to keep typing. The label opens the conversation. The agent receives the full conversation ID alongside the name, so you can ask it to coordinate with that conversation. Inserting a reference doesn't notify anyone.

**Attach files** selects one or more files from your device. You can also drag files onto the composer or paste them. On phones that support sharing to installed web apps, choose **Share → Pimote** and open the conversation you want to send them to. Check the draft before sending.

Pasting more than 4,000 characters or 50 lines into a message creates a `pasted.txt` attachment. Select its name to preview it or **Paste inline** to put the text in the message instead. Small pastes and pastes into a command stay inline.

Uploads start when you send. If one fails, retry it or remove it without losing your draft. Files can be up to 100 MiB each. Supported images up to 3 MiB go directly to the model. For other files, the agent gets a path to a temporary copy on the conversation’s host, outside the workspace. Copies older than seven days are cleaned up on subsequent uploads. Ask the agent to save anything you need to keep.

Expand a tool to read its inputs and results. **Show more** doubles the preview height when space permits. Scroll inside the preview to see the rest. For formatted JSON, Copy preserves the original text.

When the agent opens a text editor, choose **Minimize editor** (the down arrow) to read and interact with the transcript or send a steer. The agent keeps waiting for your answer. Choose **Reopen editor** above the composer to continue editing. Switching conversations keeps your edits and leaves the editor minimized.

## Codemode calls

The transcript shows the script as Pi writes it. When the script runs, each tool call appears on one line. Open a live call to inspect its arguments and output in the tool's usual view. The script's final output appears below the call list.

After a conversation reopens from its file, the call summaries remain. The individual calls no longer expand.

## Message another conversation

Give your agent the full ID of another root conversation. Use the Pimote conversation ID for `conversationId`, not a harness’s backend session ID. The same ID works locally and across [federation](federation.md#send-messages-without-sharing-conversations) when the receiving server allows messages. A root agent, including Manager, can use `pimote_send_message { conversationId, message }`. Manager can look up conversations with `pimote_find_conversations`. Pi subagents cannot send or receive conversation messages.

Incoming messages appear separately from user messages. Select the sender’s name to open its conversation if it is shared with you. The icon uses the conversation’s status color when available, and the short label shows its task or workspace. Right-click or long-press the sender, or select **…**, to **Copy conversation ID**.

A member Agent can also use `pimote_send_message` with a local Team ID. That adds an authored board post; include a member's `@handle` if you want to call them. Sending to a Team does not start a resident turn.

If a saved chat was closed or reaped, Pimote resumes it in the background without adding it to anyone’s queue. A message starts a turn if the recipient is idle. During a run, it steers the agent if the harness supports steering or queues a follow-up otherwise. The message doesn’t consume context staged for the next user prompt. The sender gets a dispatch result, not the answer. The recipient can reply with the same tool using the sender’s ID. Sending to yourself or to an archived conversation fails. A discarded draft with no saved record cannot be resumed.

## Ask the Manager

Explicitly ask your agent to contact the Manager. In a non-Manager conversation, `pimote_ask_manager` sends one self-contained message to the shared Manager conversation. Choose **Open Manager conversation** in the tool result to follow the conversation. The request includes the originating conversation ID so the Manager can reply with `pimote_send_message` even after the original conversation has closed. Replies are not automatic. The request and reply can be seen by everyone with Manager access.

A Manager can also delegate to a [shared remote Manager](federation.md#share-manager-access). `pimote_list_managers` lists available deployments; `pimote_ask_manager { serverId, message }` contacts Manager on the selected deployment. Use `pimote_send_message` with the returned conversation ID for follow-ups.

### Manage a work queue

Ask Manager “What’s waiting for me?” for a one-time check, or “Follow my work queue” for live updates. Ask it to stop monitoring when you’re done. Only one person’s queue can be monitored at a time in the shared chat. Monitoring ends if you close the Manager conversation or the server restarts. Only the resident can start or stop monitoring. Anyone with access to the chat can read the updates.

- `pimote_subscribe_work_queue` and `pimote_unsubscribe_work_queue` start and stop monitoring. `pimote_peek_conversation` checks an item without switching. `pimote_switch_conversation` changes focus.
- `pimote_get_rotation` shows your other open conversations in work queue order, including unsaved drafts, parking conditions, scheduled prompts, locks and pending archives. This differs from searching saved records with `pimote_find_conversations`.
- `pimote_close_conversations { conversationIds }` removes the conversations from your open list across all tabs. It does not stop work or archive anything.
- `pimote_park_conversations { conversationIds }` parks until manually unparked. Specify `until` (Unix milliseconds) for a deadline, or `afterConversationIds` and/or `afterTaskIds` to wait for all selected items to be archived.
- `pimote_schedule_follow_up { conversationId, message }` returns the new draft’s ID. Use `pimote_unpark_conversations { conversationIds }` on the draft to cancel the schedule. Replacing its parking conditions also cancels the prompt.
- `pimote_set_conversation_lock { conversationId, locked }` keeps you on the conversation or releases the lock.

## Start, resume, archive

`pimote_start_conversation` opens a new coding conversation in a code workspace and dispatches an optional first message in the background. Pimote reports that the dispatch was requested, not that the turn completed.

`pimote_resume_conversation` reopens the original record and clears its archive flag. It returns `resumed`, `already_open`, or `not_found`, and it never creates a replacement conversation.

`pimote_archive_conversations { conversationIds }` archives idle coding conversations **for everyone** without retiring task checkouts. While monitoring, only conversations in your queue qualify. Other connected participants get the shared countdown and a `pending` result means the archive is not final. Outside monitoring, connected participants block archiving. A batch can return `error` for individual conversations without undoing successful archives.

`pimote_unarchive_conversation { conversationId }` clears the archive flag without opening a runtime or adding the conversation to anyone’s work queue. Restore an archived task first.

To accept Done work in a coding conversation, call `pimote_inspect_completion { conversationId }`. Review the remaining task conversations and choose an available scope. Pass that option’s `scope` (`conversation` or `task`) and `reviewToken` with `conversationId` to `pimote_accept_completion`. Task scope archives all remaining conversations and removes dedicated worktrees, including ignored files. If work changes, inspect again. Connected participants or pending shared archives require the work queue.

## Read a response in a separate window

At the bottom right of a finished assistant message, choose **Pop out** next to **…** for long responses. For shorter responses, choose **…** → **Pop out**. Select the message cost for a breakdown.

In the conversation or a popped-out response, select text and choose **Quote**. Write an optional comment beside the passage, then choose **Add to reply** or press **Ctrl/⌘+Enter**. Keep reading and collect more passages. Nothing is sent until you send your reply.

In the composer, reorder quotes or select one to revisit its source or edit the comment. Choose **Done** to close the editor. Switching conversations or reloading the same tab keeps attached quotes and reopens any comment you were editing in the composer. **Clear comment** keeps the excerpt. **Remove quote** removes both; **Undo** restores them together. Even if the source disappears, your saved excerpt stays in the reply. The agent receives each excerpt with its comment, followed by your main message.

The response fills the new window. Resize it to give a diagram or table more room. The composer stays in the original window.

Interactive blocks start with your selections. Changes in the new window stay there until you choose **Add to reply**, which stages an answer in the original conversation without sending it. Keep that conversation selected in the original window. You can keep reading after closing it, but you can no longer add answers or open file links.

## Fork from a message

Choose **Fork from this message** in the message menu. Keep the current working directory or enter a different absolute path, then choose **Fork conversation**.

In Pi, you can fork from a saved message while the agent keeps working. If the selected message calls tools, wait for all its results. Forking is unavailable during compaction or tree navigation.

In Claude Agent and Antigravity, wait for the turn to finish and fork from an assistant reply in the same workspace. Claude Agent supports earlier replies. Antigravity can only fork the whole conversation from its last reply, when available.

A fork from an assistant message keeps that message and its tool results. A fork from a user message puts it in the new conversation's composer instead. The original conversation and its draft stay open. Only the requesting user gets the fork in their open conversations.

## Idle reaping

Pimote closes idle conversation runtimes but keeps their records for later reopening. It does not reap an uncommitted chat batch. Extensions can veto reaping while they manage background work the root conversation cannot see. See the [activity guide](../../packages/sdk/docs/activity.md) for the reaper interval, timeout, busy conditions, and responder contract.

## Interrupted runs

A Pi session that lost its process mid-turn continues on its next load. Pimote appends a hidden `conversation-idle` marker when a turn finishes on its own terms, and gives a session without that marker one continuation turn at load.

Pimote records no marker when it tears a runtime down mid-turn, as at server shutdown, so those sessions also continue when they load next.
