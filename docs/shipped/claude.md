# Claude Agent in Pimote

In the web client, choose **New session** in a trusted workspace and select **Claude Agent**. Pi remains the default. You can’t switch harnesses in an existing session.

By default, Claude Agent uses Claude Code as configured for the OS account running Pimote, not the person using the browser. That account’s authentication determines access, usage limits and billing. Pimote doesn’t sign you in to Claude Code. Pi’s `/login` doesn’t apply. Never paste credentials into chat or Settings.

If the choice is missing, the server operator can run `make install-claude` from the Pimote source checkout and restart Pimote. No key file is required for registration. If authentication fails, check Claude Code under the service account with the service’s `HOME` and `CLAUDE_CONFIG_DIR` (if set). The operator can instead set `PIMOTE_CLAUDE_API_KEY_FILE` to an absolute path for isolated, separately billed Console API access. See `adapters/claude/README.md` in the checkout for setup and [Anthropic’s credential rules](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use).

## Working in a session

- Send text, attach images or use `@` to reference workspace files. The adapter reads the workspace’s top-level `AGENTS.md` on open. Use **With next message** to stage context, send a message while a turn is running to **Steer** it between tool calls, choose **Follow up** to queue a prompt for after the turn, and use **Stop** to interrupt.
- Between turns, **Model** and **Thinking** show the model and effort choices the CLI can confirm. Effort isn’t available on every model. It doesn’t expose private reasoning. Context occupancy, token counts and cumulative estimated cost come from the SDK when available, not an invoice.
- Type `/` to see available commands, including user-invocable skills and `/context`, `/usage` and `/compact` when offered by the CLI. Pimote’s `/new` starts a separate session. Not every terminal command is supported. An unrecognized slash-prefixed message can go to the model as ordinary text.
- Use **Fork from this message** on the final assistant reply while idle to copy the conversation in the same workspace. Earlier branch points, Pi extensions, subagent views, and voice calls aren’t supported.

Claude can exchange messages with other root sessions using `pimote_send_message` and the full session ID. During a turn, an incoming message steers the active turn.

## Decisions and access

By default Claude Code loads user, project and local settings, `CLAUDE.md`, rules, skills, enabled plugins, hooks and configured MCP servers. **Review the workspace and its integrations before opening a session.** Hooks can run as the service account without asking, and permission rules can allow tools without a Pimote dialog. Isolated key-file mode leaves those settings and integrations out.

Claude can read and search workspace files without asking. For an **Edit** or **Write** request the prompt shows the path and amount of new content, not the full diff. Check the applied change in the transcript or Git. Review file delivery, reports and Apps actions before approving. Bash normally follows Claude Code’s permissions and sandbox settings. In isolated mode Bash is off by default and requires a working sandbox and per-command approval when enabled. A command can modify files without additional edit prompts.

Any attached observer can answer. Choose **Allow once** or **Deny** for a permission request. For a question, choose an option or type your own answer. Multiple selections are collected one at a time. Keep secrets out of answers and files Claude can read.

## Reopening

Reopen the saved session to continue the same conversation. Pimote saves the display transcript separately from the SDK’s local model context. The CLI normally cleans up local transcripts after about 30 days. Changing service accounts, configuration directories, authentication modes or workspace paths can make that context unavailable even if Pimote still lists the session. Start a new session explicitly; Pimote won’t silently substitute one.
