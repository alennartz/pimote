# Pimote ACP helper

`@pimote/acp` opens a local ACP v1 stdio process for a Pimote external harness. It uses the session contract from `@pimote/sdk/pimote`.

Call `openAcpSession({ executable, args }, options)` from the harness's `open` method. The executable and arguments come from trusted operator configuration. ACP is not a sandbox.

- Pass the SDK's open options unchanged. The helper negotiates HTTP MCP support before passing the session's tool configuration to the agent.
- When `externalId` is set, the helper uses `session/resume` when advertised (avoiding replay) and otherwise falls back to `session/load` while dropping replay.
- The helper emits live text, thinking summaries, tool status, file diffs, and reported context usage. It automatically approves any ACP permission request for the active session without prompting, and routes ACP form elicitations (`elicitation/create`) to `options.askQuestion` when provided.
- The helper exposes advertised ACP `model` and `thought_level` selections. It reads the complete settings from the agent after a selection.
- The helper exposes advertised slash commands through `promptCommands`. Each `available_commands_update` replaces the list for that session, even while idle.
- The helper accepts base64 image attachments only when the agent advertises ACP image support. It rejects unsupported images before sending the prompt.
- The helper exposes `forkConversation()` only when the agent advertises `sessionCapabilities.fork`. By default it forks the whole idle conversation and returns a new ID without changing the source session. Supply `forkMeta` only for agents known to honor the per-message cursor; the helper then emits fork cursors from ACP message IDs. The fork request supplies no MCP servers. Open the new ID with its own MCP grant.
- `cancel()` sends `session/cancel`. The outstanding `prompt()` settles when the agent answers or disconnects. When `supportsSteering` is enabled, `steer()` injects an overlapping `session/prompt` into the active turn and rejects if that request fails. `dispose()` sends `session/close` when advertised and stops the process.
- An adapter can supply `selectAuthMethod` to choose an advertised method. The helper calls it only after a session operation returns an authentication requirement.

This helper does not supply file or terminal access or child session controls.
