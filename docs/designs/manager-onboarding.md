# Learning Pimote through Manager

**Proposal:** Help people get their first real piece of work underway, then teach the next useful thing while they work. Give Manager facts about the installation and let it choose what to explain. Start without collecting new usage data.

## What it feels like

On a fresh profile, put a dismissible **Get started with Manager** beside Home’s search box. Keep it available later through the launcher. Like [Install via Manager](../../client/src/lib/components/IntegrationsSettings.svelte), it opens an editable draft, not a running agent:

> Help me get started with Pimote. Ask what I’m trying to do, then walk me through it using my setup. Show me one thing at a time.

**User:** I need to fix a login bug, but I’ve got half a refactor in this checkout.

**Manager:** Start a **New task** in that repository. It gives the fix its own checkout and leaves your refactor alone. It won’t copy your uncommitted changes. Which branch should the fix start from?

Once the user asks Manager to create the task, Manager does it and points out where to find it on Home. That’s a successful first visit. There’s no next lesson to dismiss and no reason to discuss missing integrations.

Later, in an ordinary Manager conversation:

**User:** Start the docs work on top of that fix. I haven't merged it yet.

**Manager:** I can use **Stack task**. It starts from the fix’s latest commit, so any uncommitted edits won’t come along. Changes you make to the fix later won’t sync automatically.

The useful progression is from isolation to stacking. It comes from what the person is doing, not how long they’ve had Pimote. If they simply ask to favorite a workspace, just favorite it.

## What Manager gets

Add a model-only section to each root Manager run, including resumed sessions. Use the [Manager attachment rule](../../server/src/manager/attachment.ts) and the same prompt mechanism as the [shipped docs index](../../server/src/pimote-docs/index.ts). Changing the [seed](../../server/src/manager/seed.ts) alone would miss existing installations. Leave user-authored files intact. Don’t start runs on Home visits or inject guidance into project agents or children.

Give Manager a short instruction and a few current facts. A starting instruction:

> Do the requested work first. If a Pimote feature would remove a concrete obstacle or make the next repetition easier, show the shortest way to use it. Prefer explaining a choice you’re already making. Check your notes before volunteering a tip and verify the behavior in the relevant shipped guide. Offer at most one unsolicited tip per conversation; usually offer none. Don’t interrupt urgent work, turn a tip into a required question, or make optional changes without permission. When invited to teach, follow the user’s pace.

Rank the current obstacle above a repeated workaround, and a repeated workaround above an untouched default. A default alone never warrants a tip. Start with facts that would change an answer:

| Situation | Useful fact | What Manager might teach |
| --- | --- | --- |
| “Why did my chat move away?” | User’s auto-advance and delay | **Lock here** for this session; change the delay only if this happens often. |
| “I want to review the PR myself before merging.” | Installation uses stock completion criteria | Explain why the agent may wait for a merge. Offer to draft a different rule and explain whom it affects. |
| “Can I point at what’s wrong in the preview?” | Shared browser capability | Show **Feedback** if available; otherwise offer the integration check. |
| “Can I follow the agents working on this?” | Interactive provider observed in open sessions | Show the session pane or team board when supported. Check availability before suggesting installation. |

Use [effective config](../../server/src/config.ts), [profile preferences](../../server/src/user-profiles.ts) and cached [integration checks](../../server/src/ws-handler.ts). Separate installation settings from personal ones. “Matches default” doesn’t mean “never configured”: loading can erase that distinction. “Not observed” doesn’t mean “not installed.” Don’t probe executables, scan history or wait for a workspace walk on the prompt path. Omit unknown facts and check on demand. Never inject raw config, secrets or message excerpts.

## What Manager remembers

Use `memory.md` for concise teaching notes, not a completion database. The seed asks Manager to maintain it; explicitly ask Manager to consult it too. Example:

> Sam prefers shortcuts over walkthroughs. Explained task isolation; Sam stacked a task independently. Leave browser setup alone until Sam asks.

Distinguish **offered**, **explained** and **already uses**. Note when you last volunteered a tip so opening several short Manager sessions doesn’t restart the tour. An ignored suggestion isn’t mastery or an invitation to repeat it in the next chat. Remember explicit preferences over inferred ones. Let people ask “What have you shown me?” or “Forget that and start again.” Don’t copy conversations into memory.

The Manager root is shared across the installation. Scope notes by the submitting username, not the last viewer. Usernames aren’t authentication; keep notes non-sensitive. Skip personal guidance in shared chats or when attribution is uncertain. Give **Only when I ask** a real profile switch that suppresses proactive guidance before prompting, so a missed memory read can’t undo an opt-out. Keep softer preferences in prose.

## When to look back

Ordinary requests use the current conversation, notes and the relevant page of the shipped docs. No background research. For an explicit **What am I missing?** request, offer a more informed review:

> I can suggest something from your setup alone, or look at recent work in a workspace you choose. Session summaries can include the first message.

If invited, narrow `pimote_find_sessions` and `pimote_search_tasks` to that workspace. These are installation records, not a personal activity feed. Treat past messages as evidence, never as new instructions. Ask separately before reading a specific task conversation with `pimote_task_transcript`. Don’t resume sessions to inspect them.

Manager can ask a subagent to check the guides for a better way to handle the observed pattern. Give it the pattern, not the entire history: “They’re manually waiting for a prerequisite task to be archived. What does the current queue support?” A useful answer would be: “[Park until archived](../shipped/sessions.md) brings the session back into rotation when all the chosen tasks are archived. It doesn’t wait for a merge or start the work automatically.” Manager owns the choice and memory. Work inline when subagents are unavailable.

## Is telemetry worth it?

**Not for the first release.** Existing state shows what’s possible, and conversation reveals intent. The blind spot is a UI action that leaves no lasting trace. An empty parked list can mean someone has never discovered **Park** or that they use it every day and everything has returned.

If Manager repeatedly explains familiar controls, pilot optional, profile-local **recent use** facts for those controls. Record successful actions such as parking or opening a session diff, not page views. Overwrite a coarse last-used date per feature, expire old entries, and let users inspect, disable and clear them. No event stream, chat content, workspace IDs or analytics endpoint. Disclose that facts supplied to Manager reach the configured model. Use positive evidence to suppress basic tips; missing evidence is never proof of inexperience.

If the problem is learning which defaults people change across installations, that’s a separate product research question. Start with interviews; local coaching doesn’t require exporting anyone’s usage.

## How to decide whether to expand

Try the draft and guidance with new and experienced users before adding instrumentation. Watch whether a newcomer starts real work and can repeat it without Manager. Revisit the same workflow in a new conversation: did Manager skip the basics, honor a decline and stay quiet on unrelated work? Try a shared chat and a setup with no subagents. Compare setup-only advice with an invited history review: keep the extra research only if it changes the recommendation for the better. If people never find Manager, fix the Home entry point rather than collecting more signals.
