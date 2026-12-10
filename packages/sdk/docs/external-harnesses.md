# External coding harnesses

An external harness runs its own conversations. Pimote opens them in the same interface as Pi sessions. The adapter starts and talks to the harness. Pimote owns the display history, tool cards, and permission dialogs.

## Register a harness

Call `context.sessions.registerHarness(harness)` in a [Pimote extension factory](authoring.md#module-shape). Import the contract types from `@pimote/sdk/pimote`.

```ts
import type { ExternalHarness, PimoteExtension } from '@pimote/sdk/pimote';
import { open } from './local-agent.js';

const harness: ExternalHarness = { id: 'local-agent', label: 'Local Agent', open };

export default ((context) => {
  context.sessions.registerHarness(harness);
}) satisfies PimoteExtension;
```

Use a stable `id` because Pimote stores it with each conversation. Pimote displays `label` when the user selects a harness. Both fields must be non-empty strings, and `open` must be a function. The ID `pi` is reserved. IDs must be unique, including across extensions. An invalid registration throws. If the error leaves the factory, Pimote discards that factory's registrations and continues loading other extensions.

## Open or reopen a conversation

- If `options.externalId` is absent, create a conversation in `options.cwd`. Return its opaque harness-issued ID as `session.externalId`.
- If `options.externalId` is present, reopen that exact conversation. If it is unavailable, throw. Never create a replacement.
- If `options.signal` aborts during open, stop the attempt, release its resources, and reject `open`.
- If the harness replays prior messages and tool events during reopen, do not pass them to `options.emit`. Pimote replays the display history it stored. The harness restores its own model context.

`options.mcpServers` contains session-scoped HTTP endpoints on Pimote's existing loopback listener. Pass each `name`, `url`, and its `headers` to the harness as supplied. Keep the headers out of logs and conversation content. The contract does not supply stdio endpoints.

## Offer a model picker

If the harness reports selectable models, expose `session.models`. Its `snapshot()` returns the current model and the available models. Return `undefined` when the harness no longer offers selection. `select(id)` must reject unknown choices and update the snapshot from the harness response. Emit `models_changed` when the harness changes the catalog or current model outside a selection request. Pimote accepts selections between turns. The adapter reads the harness's model selection again on reopen.

## Run a turn

`session.prompt(text)` runs one turn. Return `completed`, `cancelled`, or `failed` to report its outcome. Use `options.emit` to send live text and tool updates. Reuse the tool `id` for each update to the same call. Set `output` to the current tool output, not a delta. Supply `diff` when the harness reports file edits. Use `oldText: null` when no old file exists.

Call `options.requestPermission({ title, details })` and wait for its boolean result. Continue the requested operation only on `true`.

`session.cancel()` requests a stop for the active turn without closing the conversation. `session.dispose()` releases live resources without deleting harness history. Call `options.onExit(message)` if the live harness exits unexpectedly. Do not report normal disposal as an unexpected exit.

A live session must keep working if Pimote reloads the extension registry. Pimote disposes that session separately. Release session-owned resources in `session.dispose()`, not in the extension shutdown handler.
