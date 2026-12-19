# Claude Agent in Pimote

In the web client, choose **New session** in a trusted workspace and select **Claude Agent**. Pi remains the default. You can’t switch harnesses in an existing session. Claude Agent uses the server’s Anthropic Console API key and incurs API charges, not Claude subscription usage.

If the choice is missing, the server operator must install the adapter from the Pimote source checkout with `make install-claude`, set `PIMOTE_CLAUDE_API_KEY_FILE` to the absolute path of a private key file outside all workspaces, and restart Pimote. See `adapters/claude/README.md` in the checkout for installation and trust requirements. Never put a key in chat.

## Working in a session

- Send text, attach images or use `@` to reference workspace files. The adapter reads the workspace’s top-level `AGENTS.md` on open. Use **With next message** to stage context, **Follow up** to queue a prompt during a turn, and **Stop** to interrupt. Follow-ups don’t steer a running turn.
- Between turns, **Model** and **Thinking** show the model and effort choices the CLI can confirm. Effort isn’t available on every model. It doesn’t expose private reasoning. Context occupancy, token counts and cumulative estimated cost come from the SDK when available, not an invoice.
- Type `/` to see available commands. The adapter supports `/context`, `/usage` and `/compact` when offered by the CLI. Pimote’s `/new` starts a separate session. An unrecognized slash-prefixed message can go to the model as ordinary text.
- Use **Fork from this message** on the final assistant reply while idle to copy the conversation in the same workspace. Earlier branch points, Pi extensions, subagent views, voice calls and native Android sessions aren’t supported.

## Decisions and access

Claude can read and search workspace files without asking. **Edit** and **Write** request approval for each change. The prompt shows the path and amount of new content, not the full diff. Check the applied change in the transcript or Git. File delivery, reports and Apps actions also require approval. Bash is off by default; enabling it requires a working CLI sandbox and a separate approval for each command. A command can modify files without additional edit prompts.

Any attached observer can answer. Choose **Allow once** or **Deny** for a permission request. For a question, choose an option or type your own answer. Multiple selections are collected one at a time. Keep secrets out of answers and files Claude can read.

## Reopening

Reopen the saved session to continue the same conversation. Pimote saves the display transcript separately from the SDK’s local model context. The CLI normally cleans up local transcripts after about 30 days. If that context is gone or the workspace path has changed, reopening can fail even if Pimote still lists the session. Start a new session explicitly; Pimote won’t silently substitute one.
