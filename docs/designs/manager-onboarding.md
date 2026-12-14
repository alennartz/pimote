# Onboarding and ongoing discovery through Manager

Pimote has capabilities people wouldn’t know to ask about. New developers are still learning what’s possible. Experienced users have working habits and little reason to revisit them, even when an update makes a familiar job much easier.

**Proposal:** Onboarding starts in the first Manager conversation and grows into ongoing discovery. Give Manager good information about the installation, what changed and the person it’s helping. Trust it to decide what’s worth mentioning. There’s no point at which someone has to finish onboarding.

## How people discover things

**On a fresh install.** Manager has no shared history to draw on. Settings are largely at their defaults, there’s little evidence of what the person has explored, and nobody has said how much guidance they want. That’s a reason to offer a little orientation without waiting for a question about a feature they don’t know exists.

If someone opens with “Where do I start?”, Manager can ask what they want to work on and walk them through it. If they arrive with a concrete request, start there. For example, after helping someone start their first session:

> You can leave that running and start something else. When the agent needs you, the session will show up under **Waiting**. If you’d rather watch it work, **Lock here** keeps you in the conversation.

The next useful step might be tuning auto-advance, exploring an optional integration, or simply letting them work. Manager can offer help setting things up without treating every default as unfinished business. An experienced developer on a fresh install can skip straight to advanced questions.

**During a Manager conversation.** A developer asks for another session to fix a bug while a refactor is underway. Manager can explain a choice they didn’t know they had:

> Another session here would edit the same files. A **New task** gives the fix its own checkout and leaves your refactor alone. It won’t copy uncommitted edits. Which would you prefer?

**After Manager helps with something.** Someone asks Manager to find work across the same repositories they named last time. Manager gives them the results, then adds:

> If you usually work on the API and web client together, you can group them in a **Hub** and start a conversation with both in reach.

**After an upgrade.** Someone who often coordinates several tasks asks Manager about something else. A brief aside can be useful even if it’s only loosely connected to today’s request. For example, after a release that added dependency-based parking:

> By the way, you can now **Park until archived**. That review you’re saving for after the migration can come back into your queue when the migration task is archived.

If they ask **“What’s new?”**, Manager can go further. Start with changes likely to matter to them, explain what they can do differently and offer the rest if wanted. For someone who already parks sessions, skip the introduction to parking and explain just the new option.

These are opportunities within conversations the user starts. Manager can also just do the work. No tips from coding agents, background observations, unsolicited sessions, notifications, mandatory tours or end-of-task prompts outside Manager.

## The only new Home affordance

Use the empty [Home search box](../../client/src/lib/components/HomeToolbar.svelte) to invite the conversation. On a fresh install, try **“Search or ask Manager how to get started…”**. After an upgrade with user-facing changes, try **“Search or ask Manager what’s new…”**. Otherwise keep **“Search or ask Manager…”**. Keep the usual search, keyboard and submission behavior. No draft, automatic send, modal or separate onboarding button. The hint is an invitation, not a prerequisite for Manager to discuss a release.

Use the running app release, not an available update or a client rebuild. A small starting design: keep the current and previous distinct app releases seen on Home in the user profile. On the first Home visit to a newer release, show the alternate placeholder if the intervening releases have highlights. Keep the previous release available to Manager for follow-up questions. A first visit with no version baseline establishes one; that alone doesn’t distinguish a fresh install from an existing installation gaining this feature. Seeing the placeholder says nothing about what the person learned.

## What Manager needs to know

### What Pimote can do

Today the [documentation index](../../server/src/pimote-docs/index.ts) points sessions to guides bundled with the installed app. Those guides explain how features work. The index is less helpful when Manager doesn’t yet know which guide contains the answer. For example, its entry for [sessions](../shipped/sessions.md) doesn’t mention parking, sharing a browser or catching up on a shared chat.

Improve discovery at the source. Describe the jobs each guide helps with in its index entry. In the guides, pair the steps with a short example of when to use the feature and when a similar option is a better fit. Keep those explanations with the feature docs, not in a second Manager handbook.

Give Manager a few useful facts about the current installation when readily available: whether auto-advance is on for the person asking, whether completion criteria match the default, or whether an interactive subagent provider has been observed. A default may be deliberate; an unobserved integration may still be installed. Don’t inject raw config or run setup probes on every turn.

### What changed

Pimote already knows its [installed version](../../server/src/version.ts). The [update checker](../../server/src/update-check.ts) looks for a newer npm release and links to a GitHub tag. The [client update store](../../client/src/lib/stores/update.svelte.ts) remembers which available version was dismissed. Neither records what changed for users. The [client build identifier](../../server/src/server.ts) is for reloads, not release history.

Ship a short, versioned **What’s new** guide under `docs/shipped/`, which the [app package](../../package.json) already includes. For each noteworthy change, write what someone can now do, what worked differently before and where to find the current instructions. Include changed defaults and removed workflows, not just additions. For example:

> **Wait for other work without checking back.** In addition to parking until a time, you can now select tasks or sessions under **Park until archived**. The session returns when all selected items are archived, not when a PR merges. [Session queue](../shipped/sessions.md)

When updating feature docs, add the corresponding highlights under an unreleased heading in **What’s new**. During app release preparation, label them with the first version that ships them and check the links. Skip releases with nothing useful to teach. The same headings can tell Home whether an upgrade crossed a highlight. No network request or Git checkout should be necessary.

Give Manager the running version and a pointer to this guide. If a previous version is known from the Home upgrade or the user supplies one, cover the intervening releases, including skipped ones. Otherwise describe recent highlights without claiming they’re new to this person. Use the release guide for what changed and the installed feature guide for how it works today.

### What this person knows

The [Manager seed](../../server/src/manager/seed.ts) already creates `memory.md` and asks Manager to maintain it. Have Manager consult it across conversations. With no notes yet, start with brief, practical guidance. Remember what came up and how the person responded. Silence leaves their preference unknown; don’t make them rate the advice or keep repeating it to get a reaction. A useful note sounds like this:

> Sam already stacks tasks independently. Prefers shortcuts to walkthroughs. We discussed Hubs, but separate repositories work better for now. Interested in ways to spend less time watching the queue.

A mention doesn’t establish understanding. Someone may know a feature Manager never taught them, have decided against it, or know an older version whose limitations no longer apply. Remember preferences such as “only tell me when I ask” in the same notes. No proficiency score, topic checklist or schedule for repeating tips.

The Manager root is shared. Keep personal notes non-sensitive and attributable to the right person. When the speaker is unclear or the chat is shared, stick to the conversation rather than surfacing someone else’s history.

For a deeper **“What am I missing?”** review, Manager can offer to look at recent work in a workspace the user chooses. Existing session and task searches can help, though session summaries may contain first messages and aren’t a personal activity feed. Ask before opening specific transcripts. A subagent can research the relevant guides for Manager; it doesn’t coach the user. Ordinary conversations need no history scan or background work.

## The Manager instruction

Add a small model-only section to root [Manager sessions](../../server/src/manager/attachment.ts), including resumed ones, through the same prompt mechanism as the docs index. This reaches existing installations without rewriting anyone’s `AGENTS.md`.

> Help people get started with Pimote and discover more as you work together. When you’re new to each other, offer a little orientation or setup help and take your cue from their response. Occasionally mention a capability they might appreciate, a better way to do what you just helped with, or a change since their last version. It’s fine if the connection is loose. Use the shipped guides and your memory to judge what’s useful. Remember what they know and how much guidance they want. Keep asides brief and let the work come first.

## What to try first

Start with the Manager instruction, better guide descriptions and a set of release highlights. Start with empty Manager memory and default settings. Can someone who knows none of Pimote’s vocabulary get real work started and discover something useful? Try the same install with an experienced user, then return for another conversation after encouraging, ignoring or declining guidance. Also try returning after several releases. Then add the Home hint using the same highlights. Look for a useful discovery the person wouldn’t have asked about, whether they can act on it, and whether Manager respects “I already know that” or “please stop” in a later conversation.

**Defer telemetry.** The biggest gap today is reliable product and release knowledge. If Manager keeps teaching familiar controls despite good notes, revisit whether a small, inspectable local record of recent feature use would help it stay quiet. No activity tracking is needed to try this design.
