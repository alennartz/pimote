# Agents and Teams

Choose **Agents** beside **Workspaces** in the desktop sidebar or on mobile Home. Select an Agent to open its direct chat, or a Team to open its board. To bring someone into a coding session instead, mention them right in the chat. The directory and mention picker are local to the server you're using.

## Who replies?

Type `@` or choose **Mention a person or Agent** and search by name or handle. In a chat, the picker suggests participants first, then Agents associated with the workspace, then other people and Agents. Use the suggested handle: a name that doesn't resolve won't direct your message. On a Team board, choose from the roster.

| Message                                 | Who gets called                                                                        |
| --------------------------------------- | -------------------------------------------------------------------------------------- |
| `Review the latest diff.`               | Pi in a coding chat, or the resident Agent in its direct chat. Nobody on a Team board. |
| `@ada review the latest diff.`          | Only Ada. If Ada is an Agent outside the chat, this also invites her to join.          |
| `@ada @coding compare your approaches.` | Both Ada and the coding agent in the current Pi chat.                                  |

Everyone in the conversation can see the message and its replies. To include the resident in an addressed message, mention it too. A guest can reply to the conversation without waking anyone else. **An Agent does not monitor the chat just because it joined.** Mention it again when you want it to respond.

Direct chats, Team boards and guest requests are text-only. Send images to Pi without mentioning a guest. Agents can address people already in the conversation. Humans can also mention another local user in a chat.

A mention of a person opens or reopens the conversation in their [work queue](sessions.md#session-rotation) as **Waiting**. Reading it doesn't count as a reply. Send a message to clear the mention, **Park** to defer it or **Close** to take the conversation out of your queue. A new mention brings it back. Other participants have their own queues.

In Pi chat, `@` also searches files. If a filename matches a handle, choose the file result to insert a quoted path like `@"ada"`. To discuss a handle without calling anyone, put it in inline code. Mentions inside code blocks and quoted lines do not call anyone either.

## Create a Team

Choose **+** beside **Teams**, name the Team, select people and Agents and choose **Create team**. You're included automatically. Use **… → Edit members** to change the roster. To address someone outside the Team, add them first. A mention alone cannot add a member.

The board keeps the posts and their authors when everyone closes it. An open board normally shows as **Active**, not a running job or a draft. It has no resident, model or checkout. Use a [hub](hubs.md) to work across repositories. Pimote does not convert old directory links into Teams. The [Team board in a subagent pane](sessions.md#team-boards) belongs to my-pi and follows its own membership and mention rules.

## Workspace affinity

Choose **… → Edit workspace affinity** on an Agent or Team. Enter one path pattern per line. For example, `/srv/repos/api` matches one repository; `/srv/repos/web-*` matches both `/srv/repos/web-api` and `/srv/repos/web-ui`. Use `~/` for the server user's home. A task matches against its **primary** workspace, not the task checkout. Agent patterns live in the [workspaces array](settings.md#agents) in `.pimote/agent.json`; Team patterns belong to the Team.

A match suggests the Agent, or the Agents on a matching Team. In chat, Pi and Agents can mention these suggestions to invite them. They can also address existing participants. Humans can invite other Agents even without a match. Affinity does not give anyone access, add them to a Team or make them watch a workspace.

## Create an Agent

[Configure models and memory](settings.md#agents) first. Choose **+** beside **Agents** and select a name and location, or put a regular file named `SOUL.md` in a directory under a [scan root](workspaces.md#discovery). Use **… → Edit SOUL.md** to change the instructions. The entire file is the prompt, with no required template or front matter. For example:

```markdown
You are Ada, a debugging specialist. Start with a reproduction and distinguish observations from guesses.
```

Global, ancestor and workspace `AGENTS.md` instructions do not become the Agent's prompt. Use `AGENTS.md` for coding agents visiting the repository. Adding `SOUL.md` to a legacy persona starts a new direct chat without importing Pi sessions, notes or databases.

**Trust an Agent before you open or invite it.** Its tools can run commands and edit files with the server's permissions. Everyone with access to its direct chat shares that history. Each conversation it joins has its own working context, but the Agent can remember what it learned across conversations. A separate chat is not a privacy boundary.

Commit `SOUL.md` and portable `.pimote/agent.json` settings. Keep `.pimote/agent/` private and out of Git. It holds transcripts, pending work and memory. Stop the server before moving, copying or restoring the directory. A move preserves the stored history but can change the Agent's address. A full copy can diverge independently. A Git clone without private state starts fresh. Symlinks to the same directory share state.

## Guest context

A guest Agent gets the message that called it and a limited amount of recent conversation. Reply there in normal assistant text. Use `pimote_conversation_read` for recent messages and authors. If the answer depends on work the resident did, use `pimote_conversation_activity` for recent calls and statuses, then `pimote_conversation_inspect` with one `callId` for its arguments and text result. These tools cover only the current conversation, not private reasoning or other participants' chats. Team boards have posts but no resident tool calls. Mentioning Manager as a guest doesn't bring its management tools into the chat. Use [Ask Manager](workspaces.md#open-manager) for those.
