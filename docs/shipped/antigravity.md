# Antigravity in Pimote

Antigravity is an optional [external harness](../../packages/sdk/docs/external-harnesses.md). It uses the normal folder session picker, transcript, and approval dialogs. **Pi** remains the default. You cannot change the harness of an existing conversation.

## Install the adapter from source

1. Install the [Antigravity CLI](https://antigravity.google/docs/cli/acp/) on the Pimote host. Use a trusted executable outside the working folder. Sign in to `agy` as the Linux user that runs Pimote. The account needs model access and available quota.
2. From the Pimote source checkout, build and pack the two adapter packages. Use a Node version supported by Pimote.

   ```sh
   npm run build --workspace=@pimote/sdk
   npm ci --prefix adapters
   npm run build --prefix adapters
   packs=$(mktemp -d)
   npm pack --prefix adapters --workspace @pimote/acp --workspace @pimote/antigravity --pack-destination "$packs"
   config=${XDG_CONFIG_HOME:-$HOME/.config}/pimote
   mkdir -p "$config/adapters" "$config/extensions"
   npm install --prefix "$config/adapters" "$packs"/*.tgz
   ```

3. Create `$XDG_CONFIG_HOME/pimote/extensions/antigravity.mjs` with this content. If `XDG_CONFIG_HOME` is unset, use `~/.config`.

   ```js
   export { default } from '../adapters/node_modules/@pimote/antigravity/dist/index.js';
   ```

4. Set `PIMOTE_ANTIGRAVITY_BIN` to the absolute path to `agy` in the Pimote service environment. Start or restart Pimote. The adapter does not register if that variable is unset. Leave `PIMOTE_ANTIGRAVITY_AUTH` unset to use cached Google sign-in. For explicit API-key sign-in, set it to `gemini-api-key` and supply `GEMINI_API_KEY` to the service. Do not paste a key into a prompt.

## Start and reopen a conversation

1. Choose **New session** in a disposable code folder and select **Antigravity** as the harness.
2. Send `Use pimote_docs to read docs/shipped/folders.md. What is a scan root?` If asked, select **Allow once** and confirm it. Check that the tool completes and Antigravity answers.
3. Give Antigravity a phrase to remember. Leave the page, reopen the same session from the folder, and ask for the phrase without sending it again. To test a cold reopen, restart Pimote before reopening the record.

Use the **Model** picker between turns to select a model that Antigravity offers. The next prompt uses that model in the same conversation. The picker does not change the harness or the thinking level. When you reopen a stopped runtime, the picker shows the model Antigravity reports, which can be its default.

Use **Stop** to cancel a turn without closing its conversation. Archive closes the live runtime and leaves its conversation history intact. If reopen fails, Pimote reports the failure instead of starting a replacement or resending your last prompt.

## Permissions and limits

The adapter launches Antigravity over ACP v1. Pimote supplies `pimote_docs` over a session-authorized HTTP endpoint on its existing listener. No additional MCP listener or background MCP process is required.

By default, the adapter starts `agy` with `--dangerously-skip-permissions`. Antigravity auto-approves tool requests with the service account's local permissions. ACP is not a sandbox. Use this mode only in folders you trust.

To let Antigravity request approval, set `PIMOTE_ANTIGRAVITY_SKIP_PERMISSIONS=0` in the service environment and restart Pimote. Pimote forwards requests in this mode, but Antigravity can still make direct workspace edits without asking. This adapter does not offer Pi extension UI, voice, steering, child controls, or native Android operation.
