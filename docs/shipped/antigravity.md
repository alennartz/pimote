# Antigravity in Pimote

Antigravity is an optional [external harness](../../packages/sdk/docs/external-harnesses.md). It uses the normal folder session picker, transcript, and approval dialogs. **Pi** remains the default. You cannot change the harness of an existing conversation. The Pimote manager can find, archive, and resume external conversations. In `pimote_start_session`, choose a registered `harnessId` to start a new external conversation. Omitting it starts Pi.

## Install the adapter from source

1. Install the [Antigravity CLI](https://antigravity.google/docs/cli/acp/) on the Pimote host. Use a trusted executable outside the working folder. Sign in to `agy` as the Linux user that runs Pimote. The account needs model access and available quota.
2. From the Pimote source checkout, run `make install-antigravity` to install or update only the adapter. This target does not restart Pimote. The current `Makefile.local.example` includes the adapter in `make deploy`. If you use an older `Makefile.local`, add `install-antigravity` to its `deploy` prerequisites.
3. Set `PIMOTE_ANTIGRAVITY_BIN` to the absolute path to `agy` in the Pimote service environment. Start or restart Pimote. The adapter does not register if that variable is unset. Leave `PIMOTE_ANTIGRAVITY_AUTH` unset to use cached Google sign-in. For explicit API-key sign-in, set it to `gemini-api-key` and supply `GEMINI_API_KEY` to the service. Do not paste a key into a prompt.

## Start and reopen a conversation

1. Choose **New session** in a disposable code folder and select **Antigravity** as the harness.
2. Send `Use pimote_docs to read docs/shipped/folders.md. What is a scan root?` If asked, select **Allow once** and confirm it. Check that the tool completes and Antigravity answers.
3. Give Antigravity a phrase to remember. Leave the page, reopen the same session from the folder, and ask for the phrase without sending it again. To test a cold reopen, restart Pimote before reopening the record.

Use **Model** and **Thinking** between turns to select choices that Antigravity offers. The next prompt uses those choices in the same conversation. Pimote remembers choices made through the pickers. On reopen, it restores choices that Antigravity still offers and shows the settings that Antigravity confirms.

If Antigravity advertises image input, attach or paste an image in the composer. Pimote shows reported context-window usage separately from the recorded token totals. The usage disclosure lists tokens, not an estimated price. When Antigravity reports usage for a turn with a final reply, that reply also shows the turn’s totals.

Type `/` to find Pimote’s `/new` and commands that Antigravity advertises, such as `/compact`. Pimote starts a new session with the same harness. If the harness advertises a command with the same name, that command goes to the harness instead. Pi commands only appear in Pi sessions.

Use **AGENTS.md** to edit folder instructions. Type `@` in the composer to complete a path. Antigravity reads the selected file through its own file tool.

Use **Fork from this message** on the final assistant reply to open a copy of the conversation. This requires an idle session and a harness that advertises forking. Earlier messages do not offer this action. The original stays open.

During a turn, Antigravity can use `pimote_docs`, `pimote_send_message` and the [report and download tools](delivery.md) through Pimote’s MCP endpoint. Reports and pending downloads use the normal session panel and download menu. The [Apps tools](apps.md) are available when Apps is configured.

Use **With next message** to add text or images to the next ordinary prompt without starting a turn. Pimote keeps staged messages across reopen. Harness slash commands run on their own and leave the staged messages waiting.

When more than one user views a session, **Send** starts the shared countdown. Participants can add context, hold the countdown, or select **Run now**. Pimote sends the batch in one turn. If the conversation reopens before the turn starts, the countdown stays held.

While a turn runs, **Follow up** queues the next prompt. Recall it from the pending list before it starts. **Stop** cancels the active turn and restores queued input to its authors. Follow-ups do not interrupt an active turn and do not resume automatically after a server restart.

Use the branch control to review Git changes by turn. The active checkout or hub determines which changes Pimote records. Expand **Thought process** to read thinking summaries that Antigravity publishes. Pimote uses the harness title unless you rename the session.

Use **Stop** to cancel a turn without closing its conversation. Voice calls are unavailable for Antigravity sessions. Pimote does not offer a turn-based substitute for its live call experience.

Archive closes the live runtime and leaves its conversation history intact. If the runtime exits while a session stays open, your next command reconnects to the same conversation. If reopen fails, Pimote reports the failure instead of starting a replacement or resending your last prompt.

## Permissions and limits

The adapter launches Antigravity over ACP v1. Pimote supplies `pimote_docs` over a session-authorized HTTP endpoint on its existing listener. No additional MCP listener or background MCP process is required.

By default, the adapter starts `agy` with `--dangerously-skip-permissions`. Antigravity auto-approves tool requests with the service account's local permissions. ACP is not a sandbox. Use this mode only in folders you trust.

To let Antigravity request approval, set `PIMOTE_ANTIGRAVITY_SKIP_PERMISSIONS=0` in the service environment and restart Pimote. Pimote forwards requests in this mode, but Antigravity can still make direct workspace edits without asking. This adapter does not offer Pi extension UI, voice, steering or child controls. Incoming session messages wait as follow-ups while a turn runs.
