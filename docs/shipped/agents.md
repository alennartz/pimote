# Agents and Teams

Choose **Agents** beside **Workspaces** in the desktop sidebar or on mobile Home. Select an Agent to open its direct chat, or a Team to open its board. To bring someone into a coding conversation instead, mention them right in the chat. The directory and mention picker are local to the server you're using.

Each Agent shares its identity, commitments and, when enabled, long-term memory across conversations. Its direct chat is its shared root conversation. You can close it but not archive it. Open it again from **Agents** to pick up where you left off.

Choose the gear beside an Agent to open its settings. Edit its profile, instructions, chat model, memory, subagents, web tools, workspace affinity and Team memberships. Expand **Advanced** for limits, background models, memory tuning, skills and extensions. **All Agents** sets defaults, including for Manager. On an individual Agent, use **Overrides** to see explicit choices and the reset arrow to follow the shared setting again. See [Agent settings](settings.md#agents).

In [Ask Manager](workspaces.md#open-manager), you can also ask “Which Agents help with this repository?”, “Give Ada the shared memory settings but keep her chat model” or “Create a Review Team with Ada and me.” Manager uses your Team memberships. Its direct chat is shared, so don’t paste credentials there.

Under **Profile**, choose **Change icon**, select a self-contained SVG up to 64 KiB without scripts, animation or external resources, then choose **Save**. To remove a custom icon, choose **Reset to default** and save. The icon is shared by everyone using that Agent and saved as `iconSvg` in its `.pimote/agent.json`.

Change the model and thinking level in the desktop composer or under **Conversation actions → Run settings** on mobile. The direct chat remembers your choice across restarts. It doesn't change the Agent's model in other conversations or its memory and dream models.

You can [call an Agent](conversations.md#voice-calls) in its direct chat. With subagents enabled, the Agent can delegate work to background conversations and bring results back to the chat. Only the resident speaks on the call.

An Agent can coordinate across its direct chat, guest contexts and subagents through inner dialogue, even when they’re idle. Stopping a subagent leaves it available for more work. Tearing it down archives it and its descendants. The parent can resurrect it with its previous history.

## Who replies?

Type `@` to search by name or handle. In chat, a highlighted mention shows the person’s or Agent’s icon in place of `@`. Copying it keeps the original `@handle`. In a desktop coding conversation, you can also choose **Add context** (+) → **Mention a person or Agent**. In a coding conversation or direct chat you can mention any local user. In a coding conversation the picker suggests participating Agents and those with workspace affinity. You can also type another Agent's full handle to invite it. In a direct chat, you can address the resident Agent but not other Agents. On a Team board, only roster members can be addressed. Other handles are plain text.

| Message                                 | Who gets called                                                                                                   |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `Review the latest diff.`               | The coding agent in a workspace, the resident Agent in a direct chat, or your last recipients on this Team board. |
| `@ada review the latest diff.`          | Only Ada, if the handle resolves. In a coding conversation this can invite Ada to join.                           |
| `@ada @coding compare your approaches.` | Both Ada and the coding agent in the current coding chat.                                                         |

Everyone in the conversation can see the message and its replies. To include the resident in an addressed message, mention it too. A guest can reply to the conversation without waking anyone else. In a coding chat, mention a guest again when you want it to respond.

On a Team board, choose **Mention a member** or type `@`. Until you mention someone, a plain post notifies nobody. After `@ada @sam review this`, sending `Why?` addresses Ada and Sam again. Mentioning only `@ada` switches your follow-ups to Ada. The composer shows your recipients. Each person has their own set per Team, and Agents’ replies don’t change it.

The board shows which Agents are queued or working. When there’s room beside the transcript, select an Agent’s card to jump to the post that called it.

In a coding chat, a guest can leave or you can choose **Remove** beside its name in the participant list. The chat records the departure. Archiving the coding chat also ends guest participation. Closing it in your own queue does not. Mention the Agent again to bring it back with its previous context.

While an Agent is working in its direct chat, **Enter** steers it and **Ctrl/⌘+Enter** queues a follow-up. Team boards support immediate posts only.

When an Agent marks your request **Done**, choose **Close chat** to remove the conversation from your [work queue](conversations.md#work-queue). The history stays available. Send another request to continue in the same chat.

Direct chats, Team boards and guest requests don’t accept file attachments. Send images to a coding agent that accepts them without mentioning a guest.

In a coding chat, only people can mention other people. Human handles in replies from the coding agent or a guest are plain text. In direct chats, the resident Agent can mention people who have the chat open.

A mention puts a **Waiting** item in the person’s [work queue](conversations.md#work-queue), even if they closed the conversation. Reading doesn’t clear it. Reply or choose **Close** to remove the mention from your queue. Choose **Park** to defer it. A new mention brings it back. Other people’s items are unaffected.

In Pi chat, `@` also searches files. If a filename matches a handle, choose the file result to insert a quoted path like `@"ada"`. To discuss a handle without calling anyone, put it in inline code. Mentions inside code blocks and quoted lines do not call anyone either.

## Create a Team

Choose **+** beside **Teams**, name the Team, select people and Agents and choose **Create team**. You're included automatically. Use **… → Edit members** to change the roster. To address someone outside the Team, add them first. A mention alone cannot add a member.

Each Agent gets its own working context when it joins the Team, before the first mention. Removing it from the roster archives that context and cuts off board access. Adding it back restores the same context.

If someone changes the Team while you’re editing it, reopen the editor to review their changes before saving.

A dot in the Agents directory marks new posts from others on an open board you’re not viewing. Viewing the board clears the dot. It doesn’t clear a mention from your work queue.

A board stays available for the life of its Team. Archiving the board would require disbanding the Team, which Pimote doesn’t currently support. Members can reopen it from **Agents** with the posts and their authors intact. An open board normally shows as **Active**, not a running job or a draft. It has no resident, model or checkout. Use a [hub](hubs.md) to work across repositories. Pimote does not convert old directory links into Teams. The [subagent board](conversations.md#subagent-boards) belongs to my-pi and follows its own membership and mention rules.

## Workspace affinity

For an Agent, choose the gear beside its name and find **Workspace affinity**. For a Team, choose **… → Edit workspace affinity**. Enter one path pattern per line. For example, `/srv/repos/api` matches one repository; `/srv/repos/web-*` matches both `/srv/repos/web-api` and `/srv/repos/web-ui`. Use `~/` for the server user's home. A task matches against its **primary** workspace, not the task checkout. Agent patterns live in the [workspaces array](settings.md#agents) in `.pimote/agent.json`; Team patterns belong to the Team.

A match suggests the Agent, or the Agents on a matching Team. In coding conversations, the coding agent and guest Agents can invite only Agents with a match. They can always address Agents already in the chat. Affinity does not give anyone access, add them to a Team or make them watch a workspace.

## Create an Agent

[Configure models and memory](settings.md#agents) first. Choose **+** beside **Agents** and select a name and location, or put a regular file named `SOUL.md` in a directory under a [scan root](workspaces.md#discovery). To edit `SOUL.md`, choose the gear beside the Agent and expand **Instructions**. The entire file is the prompt, with no required template or front matter. For example:

```markdown
You are Ada, a debugging specialist. Start with a reproduction and distinguish observations from guesses.
```

Global, ancestor and workspace `AGENTS.md` instructions do not become the Agent's prompt. Use `AGENTS.md` for coding agents visiting the repository.

**Trust an Agent before you open or invite it.** Its tools can run commands and edit files with the server's permissions. Everyone with access to its direct chat shares that history. Each conversation it joins has its own working context, but the Agent can remember what it learned across conversations. A separate chat is not a privacy boundary.

Commit `SOUL.md` and portable `.pimote/agent.json` settings. Keep `.pimote/agent/` private and out of Git. It holds transcripts, pending work and memory. Stop the server before moving, copying or restoring the directory. A move preserves the stored history but can change the Agent's address. A full copy can diverge independently. A Git clone without private state starts fresh. Symlinks to the same directory share state.

To delete an Agent, close its direct chat for every user, remove it from Teams and hubs, then ask Manager to delete the exact home. Manager won’t delete itself or a busy Agent. It moves the entire directory, including Git, history and memory, into a private recovery folder under `.pimote-deleted-agents` beside the original home. It returns the recovery path and revokes guest invitations and approval for local extras. To recover the Agent, stop Pimote, move the saved home back to its original path, then restart Pimote. Review its extras and invite it again where needed.

## Guest context

A guest Agent gets the message that called it and a limited amount of recent conversation. Reply there in normal assistant text. Use `pimote_conversation_read` for recent messages and authors. If the answer depends on work the resident did, use `pimote_conversation_activity` for recent calls and statuses, then `pimote_conversation_inspect` with one `callId` for its arguments and text result. These tools cover only the current conversation, not private reasoning or other participants' chats. Team boards have posts but no resident tool calls. Mentioning Manager as a guest doesn't bring its management tools into the chat. Use [Ask Manager](workspaces.md#open-manager) for those.
