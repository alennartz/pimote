# Claude Agent in Pimote

In [Settings](settings.md), set **Default model** to **Claude Agent · Harness default**, save, then choose **New conversation** in a trusted workspace. Once Claude opens, you can pick a specific model and effort from the choices it reports. You can switch to or from Claude mid-conversation from the **Model** picker; Pimote compacts context into a fresh backend session on the target harness while keeping earlier branches intact.

By default, Claude Agent uses Claude Code as configured for the OS account running Pimote, not the person using the browser. That account’s authentication determines access, usage limits and billing. Pimote doesn’t sign you in to Claude Code. Pi’s `/login` doesn’t apply. Never paste credentials into chat or Settings.

If the choice is missing, the server operator can run `make install-claude` from the Pimote source checkout and restart Pimote. No key file is required for registration. If authentication fails, check Claude Code under the service account with the service’s `HOME` and `CLAUDE_CONFIG_DIR` (if set). The operator can instead set `PIMOTE_CLAUDE_API_KEY_FILE` to an absolute path for isolated, separately billed Console API access. See `adapters/claude/README.md` in the checkout for setup and [Anthropic’s credential rules](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use).

## Working in a conversation

- Send text, attach images or use `@` to reference workspace files. The adapter reads the workspace’s top-level `AGENTS.md` on open. Use **With next message** to stage context, send a message while a turn is running to **Steer** it between tool calls, choose **Follow up** to queue a prompt for after the turn, and use **Stop** to interrupt.
- Between turns, **Model** lists models across all available harnesses, and **Thinking** shows the effort choices the CLI can confirm. Picking another Claude model switches in place; picking a model on another harness opens the harness-switch dialog with an editable compaction prompt. Effort isn’t available on every model. Expand **Thought process** to read thinking summaries that Claude publishes. Context occupancy, token counts and cumulative estimated cost come from the SDK when available, not an invoice.
- Type `/` to see available commands, including user-invocable skills and non-terminal built-ins offered by the CLI. Claude-provided commands display the Claude icon beside the command name. `/compact [focus]` runs native in-session compaction, `/handoff [prompt]` sends a brief to a new conversation on any harness and archives the source, and `/new` starts a separate conversation. An unrecognized slash-prefixed message can go to the model as ordinary text.
- Use **Fork from this message** on any assistant reply while idle to branch from that point in the same workspace. Deleting or renaming a conversation in Pimote syncs with Claude’s local store. Pi extensions, subagent views, and voice calls aren’t supported.

Claude can exchange messages with other root conversations using `pimote_send_message` and the full conversation ID. During a turn, an incoming message steers the active turn.

## Access and questions

By default Claude Code loads user, project and local settings, `CLAUDE.md`, rules, skills, enabled plugins, hooks and configured MCP servers. Isolated key-file mode leaves those settings and integrations out.

Claude runs in `bypassPermissions` mode without tool approval prompts, with the service account’s local permissions. Isolation belongs to the host environment.

When Claude asks a clarifying question, any attached observer can answer by choosing an option or typing a custom reply. Multiple selections are collected one at a time. Keep secrets out of answers and files Claude can read.

## Reopening

Reopen the saved conversation to continue with the same Claude session. Pimote saves the display transcript separately from the SDK’s local model context. The CLI normally cleans up local transcripts after about 30 days. Changing service accounts, configuration directories, authentication modes or workspace paths can make that context unavailable even if Pimote still lists the conversation. Start a new conversation explicitly; Pimote won’t silently substitute one.
