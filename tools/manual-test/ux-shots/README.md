# UX screenshots

Capture the real Pimote PWA without calling a model service. Run these commands from the repository root:

```sh
npm run shot                         # desktop conversation, including a real read tool call
npm run shot -- dialog --mobile      # extension input dialog at 390x844
npm run shot -- streaming --viewport 1024x768 --out /tmp/streaming.png
npm run shot -- tools/manual-test/ux-shots/chat-delivery.mjs --viewport 360x800 # shared chat countdown and reload
npm run shot -- tools/manual-test/ux-shots/typing-holds.mjs # three-user typing and manual holds
npm run shot -- tools/manual-test/ux-shots/change-history.mjs # direct timeline and diff resizing
npm run shot -- tools/manual-test/ux-shots/question.mjs --mobile # question before and after an answer
npm run shot -- dashboard --stay     # keep this browser and server open
npm run shot:ui -- dialog --mobile   # rebuild the edited client, then repeat the shot
```

The default output is `.artifacts/ux-shots/<scene>-<width>x<height>.png`. Repeating a command replaces that PNG. Use different `--out` paths for before and after images. `--list` prints the built-in scenes.

## First run

- Install the repository dependencies and run `npm run build`. Rebuild the server after server changes.
- Install `agent-browser` and its Chromium browser (`agent-browser install`). The CLI must be on `PATH`.
- Use an installed my-pi package or an adjacent `../my-pi` checkout with `extensions/mock-provider`. To select another installed checkout, set `MY_PI_PATH=/path/to/my-pi`.

## Capture another state

Save this as `release.mjs`, then run `npm run shot -- ./release.mjs --mobile`:

```js
export default async function ({ turn, browser, capture }) {
  await turn('What changed in this release?', `text "The release adds mobile previews."`);
  await browser('wait', '--text', 'The release adds mobile previews.');
  await browser('wait', 'button[title="Send"]');
  await capture('reply');
  await browser('fill', '#conversation-composer', 'Show me the preview.');
}
```

The runner saves `release-390x844-reply.png` at the checkpoint and `release-390x844.png` with the draft in the composer. Only the natural prompt and reply appear in the transcript.

- `turn(prompt, directives)` opens a conversation on first use and clicks Send. Supply my-pi mock directives **without** the `mock:` header. See the “Mock provider” section of `docs/extensions.md` in my-pi for the full script syntax. Use `tool` and `next` for real tool calls. Add pauses between text chunks for streaming states. `usage` sets display values, not charges. `turn` returns after submission, not after the reply. Wait for a visible result before capturing or submitting the next turn.
- `openChat()` opens the fixture conversation without sending a message. Scenes start on the dashboard.
- `browser(...args)` runs an `agent-browser` command in this run's browser session and returns stdout. Use it for navigation, clicks, waits, and snapshots.
- `capture(label)` saves an additional PNG beside the final image. Use a distinct label per checkpoint.
- `workspaceDir` and `url` identify the fixture repository and the test server. For fixtures needed **before boot**, export `async function setup({ home, agentDir, workspaceDir, configPath })` from the same scene. Write test files or seed isolated configuration there.

With `--stay`, use the printed `agent-browser --session …` prefix from another terminal. For example, append `snapshot -i`, `click @e3`, or `screenshot /tmp/detail.png`. The streaming scene pauses for five minutes. The dialog waits until answered. Stop the runner with Ctrl-C to close the browser and remove the temporary server data. PNGs remain.

## Extensions and isolation

Each run starts a loopback server on a free port. It has its own HOME, XDG directories, Pi settings, session history, and test repository. The runner uses installed extension code, including project extensions, but not the host's credentials or session data. New fixture conversations must use `mock/mock`. The sandbox skips the Genetec and LLM Gateway model providers, so it needs no provider login. The `dialog` scene uses the checkout's real `test_input` tool.

Extension availability does not supply external services. The Apps and voice extensions point to inactive loopback endpoints, not a live Caddy or speechmux instance. Use `setup` to point them at local test services when the scene needs successful routing or a call. Manager tools retain their normal manager-conversation scope. If a standalone Pimote extension registers a relative theme or settings file, add its fixture under the temporary `home/.config/pimote/extensions/` tree. Other credentialed tools need local fixtures or test credentials to succeed. A mock `tool` directive runs the real tool with the server account's permissions. A custom scene also executes local JavaScript. Use trusted scenes and extensions only. A temporary HOME is not an operating-system sandbox.
