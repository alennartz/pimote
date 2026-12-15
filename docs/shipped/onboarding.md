# Getting started with Manager

Use this guide when someone asks for help setting up Pimote. **Start setup with Manager** starts a conversation, not an installation. Check what already works, explain what is missing, and let the user choose what to change or skip. Pimote works without subagents or scan roots. A user can come back to Manager later.

## Invite the user to make Pimote their own

Early in the conversation, even if everything is already configured, give the user an invitation like this in your own words:

> Pi and Pimote are both highly customizable. If something feels awkward, just tell me what you’d like to happen instead. I can often change it for you, from how Pi reviews your code to what appears in Pimote’s session panel. Pimote even has an SDK for writing extensions. You don’t need to know which setting or extension to ask for.

Start with the simplest supported change. If settings or Pi instructions aren’t enough, offer to write a Pi extension or use the [Pimote SDK](../../packages/sdk/README.md). Explain the scope and ask before applying changes. If the change needs work in Pimote itself, link to [Pimote’s GitHub issues](https://github.com/alennartz/pimote/issues) and offer to draft a bug report or feature request. Leave out private details and get approval before posting.

## Check the host first

- Work on the machine and account running Pimote. They may differ from the browser's. Check the OS, available shell and tools, and the running installation described in the Manager prompt. On Windows, Git for Windows includes Git Bash for Pi's shell tool. If the shell is unavailable, explain how to check prerequisites manually instead of assuming nothing is installed.
- Check `memory.md` for preferences. Inspect only the current `roots` in Pimote's native config and the relevant Pi package settings. Use a local JSON query that returns just those fields, not the contents of either file. Do not print the environment, open credential files, or ask for keys in chat. Use Pimote's provider login for authentication.
- Check whether `subagent` and the team tools are already available. Check Git, Node.js, npm and the standalone `pi` CLI on the host's PATH before proposing an install. The portable app embeds Pi; it does not imply these commands are installed or visible to a desktop process. Don't install prerequisites just to open Pimote.

## Offer subagents

Explain what the user gains: agents can split work, check each other's results and report back in the same conversation. If already working, leave them alone. Otherwise offer the **full [my-pi package](https://github.com/alennartz/my-pi), installed globally for this Pi user**. It also adds other extensions, skills, prompts, themes and agent definitions. It affects other Pi sessions using this profile, including the CLI. Extensions execute with the user's permissions and can modify files, including Pi itself. Offer to review the source first.

1. Confirm the Pi user directory (`PI_CODING_AGENT_DIR`, normally `~/.pi/agent`) matches Pimote's. Use `pi list` to check for existing global and project packages. Respect pinned versions, local clones, filters and other subagent providers; investigate missing tools instead of duplicating or replacing a setup.
2. For the Git install below, check for Git, network access, Node.js 22.19 or newer, npm and a compatible Pi CLI. Explain any gaps and ask separately before installing prerequisites. If only the CLI is missing, one option is `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`. Don't use elevated privileges or modify the app bundle.
3. Show the scope and command. **Wait for explicit permission** before running `pi install git:github.com/alennartz/my-pi`. Omit `-l` so this is a global install, not a change to the Manager workspace. If the user declines, continue with projects.
4. Verify the global entry with `pi list`, then ask the user to open a **fresh Pimote session** and check that `subagent` and `wait` are available. A package listing alone doesn't prove activation; the existing session may still use its old tools. If missing, check the active profile, extension filters and load errors. Don't spend a model call on a test delegation without permission.

## Find projects

Start with `pimote_find_workspaces` and the current scan roots. Ask where the user keeps projects, or look for likely folders such as `~/projects`, `~/repos`, `~/work` and `~/code`. Check only a few levels for `.git` files or directories; skip dependency, build, hidden and cache directories. Don't follow links, read project contents, search the entire home directory or crawl drives. Ask before widening the search. If nothing turns up, offer to use a path the user supplies or leave `roots: []`. Don't create a folder or a repository by default.

Propose a short list of specific, existing absolute paths. Prefer a common project folder when the user wants everything in it, or a single repository to limit scope. Avoid overlapping roots, the Manager root, the home directory and drive roots. Explain that [discovery](workspaces.md#discovery) recurses through folders, stops at workspaces and can follow shortcuts outside the selected tree. Projects appear on Home for users of this Pimote server.

**Confirm the exact paths before saving.** Offer [Settings](settings.md) or, with permission, edit the native config at the path in the Manager prompt. Re-read immediately before writing, merge approved paths into `roots`, and preserve existing roots and every other field. Don't replace an unreadable or invalid config. Use a targeted edit or an atomic JSON update that preserves permissions and checks for concurrent changes. Never include private config values in the conversation.

Pimote reloads scan roots automatically. Verify expected projects with a filtered `pimote_find_workspaces` query or on Home after discovery refreshes. Summarize what changed, what was skipped and what still needs verification. Show how to start a session in one chosen project; don't open one on the user's behalf without permission.
