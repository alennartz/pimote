# Antigravity in Pimote

Antigravity is an optional [external harness](../../packages/sdk/docs/external-harnesses.md). Its models appear alongside Pi in the **Model** picker. Choose an Antigravity model under **Default model** in [Settings](settings.md) to use it for new coding conversations. You can switch to or from Antigravity inside an existing conversation from the **Model** picker, compacting context into a fresh backend session while keeping earlier branches intact. Manager can find, archive, and resume external conversations. In `pimote_start_conversation`, choose a registered `harnessId` to start a new external conversation. Omitting it starts the configured default.

## Install the adapter from source

1. Install the [Antigravity CLI](https://antigravity.google/docs/cli/acp/) on the Pimote host. Use a trusted executable outside the working folder. Sign in to `agy` as the Linux user that runs Pimote. The account needs model access and available quota.
2. From the Pimote source checkout, run `make install-antigravity` to install or update only the adapter. This target does not restart Pimote. The current `Makefile.local.example` includes the adapter in `make deploy`. If you use an older `Makefile.local`, add `install-antigravity` to its `deploy` prerequisites.
3. Set `PIMOTE_ANTIGRAVITY_BIN` to the absolute path to `agy` in the Pimote service environment. Start or restart Pimote. The adapter does not register if that variable is unset. Leave `PIMOTE_ANTIGRAVITY_AUTH` unset to use cached Google sign-in. For explicit API-key sign-in, set it to `gemini-api-key` and supply `GEMINI_API_KEY` to the service. Do not paste a key into a prompt.

## Start and reopen a conversation

1. Set **Default model** to **Antigravity · Harness default** in Settings, save, then choose **New conversation** in a disposable code folder. Pimote adds the models Antigravity reports to the picker.
2. Ask `Read the Pimote workspaces guide. What is a scan root?` Check that Antigravity reads the shipped doc and answers.
3. Give Antigravity a phrase to remember. Leave the page, reopen the same conversation from the folder, and ask for the phrase without sending it again. To test a cold reopen, restart Pimote before reopening the record.

Use **Model** and **Thinking** between turns to select choices that Antigravity offers. Picking another Antigravity model applies to the next prompt in the same conversation; picking a model on another harness opens the switch dialog with an editable compaction prompt. Pimote remembers choices made through the pickers. On reopen, it restores choices that Antigravity still offers and shows the settings that Antigravity confirms.

If Antigravity advertises image input, attach or paste an image in the composer. Pimote shows reported context-window usage separately from the recorded token totals. The usage disclosure lists tokens, not an estimated price. When Antigravity reports usage for a turn with a final reply, that reply also shows the turn’s totals.

Type `/` to find Pimote’s `/compact [focus]`, `/handoff [prompt]`, and `/new` alongside commands that Antigravity advertises. Antigravity commands display the Antigravity icon beside the command name. `/compact [focus]` runs native in-session compaction when Antigravity advertises it (falling back to a fresh backend session otherwise), `/handoff [prompt]` sends a brief to a new conversation on any harness and archives the source, and `/new` starts a new conversation using the Pimote default model and effort. Pi commands only appear in Pi sessions.

Use **AGENTS.md** to edit folder instructions. Type `@` in the composer to complete a path. Antigravity reads the selected file through its own file tool.

If Antigravity offers **Fork from this message**, use it on the last assistant reply while idle. It copies the whole conversation and leaves the original open. You can’t fork from earlier replies.

During a turn, Antigravity can use `pimote_send_message` and the [report and download tools](delivery.md) through Pimote’s MCP endpoint. Reports and pending downloads use the normal conversation panel and download menu. The [Apps tools](apps.md) are available when Apps is configured.

Use **With next message** to add text or images to the next ordinary prompt without starting a turn. Pimote keeps staged messages across reopen. Harness slash commands run on their own and leave the staged messages waiting.

When more than one user views a conversation, **Send** starts the shared countdown. Participants can add context, hold the countdown, or select **Run now**. Pimote sends the batch in one turn. If the conversation reopens before the turn starts, the countdown stays held.

While a turn runs, send a message to **Steer** the active turn, or choose **Follow up** to queue the next prompt. Recall queued input from the pending list before it starts. **Stop** cancels the active turn and restores queued input to its authors. Follow-ups do not resume automatically after a server restart.

Use the branch control to review Git changes by turn. The active checkout or hub determines which changes Pimote records. Expand **Thought process** to read thinking summaries that Antigravity publishes. Pimote uses the harness title unless you rename the conversation.

Use **Stop** to cancel a turn without closing its conversation. Voice calls are unavailable for Antigravity conversations. Pimote does not offer a turn-based substitute for its live call experience.

Archive closes the live runtime and leaves its conversation history intact. If the runtime exits while a conversation stays open, your next command reconnects to the same conversation. If reopen fails, Pimote reports the failure instead of starting a replacement or resending your last prompt.

## Limits

The adapter launches Antigravity over ACP v1 with `--dangerously-skip-permissions`. Pimote supplies its MCP tools over an HTTP endpoint authorized for that conversation on its existing listener. No additional MCP listener or background MCP process is required.

Antigravity runs with the service account's local permissions without tool approval prompts. Isolation belongs to the host environment. Interactive questions from Antigravity appear directly in the conversation dialog. This adapter does not offer Pi extension UI, voice, or child controls. Incoming conversation messages steer the active turn while a turn runs.
