# Try Antigravity in Pimote

Antigravity is an opt-in, temporary folder chat. Pimote starts `agy acp --process-per-session` and sends prompts over ACP v1. Pimote serves its tools at `/mcp` on its existing HTTP port. Antigravity connects directly to that endpoint. Pi remains the default for **New session**.

## Start the experiment

1. Install the [Antigravity CLI](https://antigravity.google/docs/cli/acp/) on the Pimote host. Use a trusted executable outside the working folder. The spike used `agy` 1.5.27 on Linux.
2. Sign in to Antigravity as the account that runs Pimote. The account needs model access and available quota.
3. From this checkout, build and start Pimote:

   ```sh
   npm ci
   npm run build
   PIMOTE_ANTIGRAVITY_BIN="$(command -v agy)" node bin/pimote.js --loopback
   ```

   `PIMOTE_ANTIGRAVITY_BIN` must be an absolute path. An unset or empty value disables the experiment. For a service installation, set it in the service environment and restart Pimote.

   For Gemini API key sign-in, supply `GEMINI_API_KEY` to the server and set `PIMOTE_ANTIGRAVITY_AUTH=gemini-api-key`. Pimote requests that method only if Antigravity requires authentication. Antigravity remembers the choice. Do not paste a key into a prompt.

4. On the folder dashboard, open an existing folder's context menu. Choose **Open in Antigravity**, then **Start session**. Start in a disposable folder: the harness runs with the service account's local permissions. ACP is not a sandbox.

## Prove the tool path

Send this prompt:

> Use the Pimote MCP tool `pimote_docs` to read `docs/shipped/folders.md`. What is a scan root?

Look for the tool name and status in the conversation, not just an answer about folders. If Antigravity requests permission, review the operation and choose **Allow once** or **Deny**. The bridge never selects an always-allow option. Antigravity controls which operations need permission.

Send a follow-up without starting another session. **Stop session** ends the process. Closing the page or losing the connection ends it too. Reconnecting never repeats a prompt.

## Scope

- Pimote supplies one MCP tool. With no arguments, `pimote_docs` lists the shipped guides. With a listed `path`, it reads that guide. It cannot read arbitrary workspace paths. Pimote automatically registers a loopback URL and a bearer token through ACP. The token expires when the chat ends. No separate MCP process, port, or global configuration is needed.
- Pimote shows streamed text and tool names and status. It does not show full diffs, restore the conversation, or share it between tabs. Antigravity controls its own on-disk history.
- Pi extensions, panels, voice, subagents, and native Android are outside this experiment. There is no public external-harness SDK contract yet.

If the transcript reports HTTP 402, check the Antigravity account's billing and quota. An ACP `end_turn` means the turn stopped, not that the model answered.
