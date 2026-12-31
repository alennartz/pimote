# External coding harnesses

An external harness owns the backend session and its model context. The adapter starts and talks to the harness. Pimote owns the coding conversation, display history, tool cards and interactive questions. A harness switch starts a fresh backend session under the same Pimote conversation ID. A handoff creates a new conversation with its own ID. External harnesses run without permission prompts; isolation belongs to the host environment.

## Register a harness

Call `context.conversations.registerHarness(harness)` in a [Pimote extension factory](authoring.md#module-shape). Import the contract types from `@pimote/sdk/pimote`.

```ts
import type { ExternalHarness, PimoteExtension } from '@pimote/sdk/pimote';
import { open } from './local-agent.js';

const harness: ExternalHarness = { id: 'local-agent', label: 'Local Agent', open };

export default ((context) => {
  context.conversations.registerHarness(harness);
}) satisfies PimoteExtension;
```

Use a stable `id` because Pimote stores it with each backend session. Pimote displays `label` when the user selects a harness, and optional `icon` supplies inline SVG markup or a built-in icon identifier for the UI. Both `id` and `label` must be non-empty strings, and `open` must be a function. Implement `listModels()` to advertise models in Pimote Settings before opening a conversation. Include `availableThinkingLevels` on each model when known. Use an empty array for models without effort controls. The ID `pi` is reserved. IDs must be unique, including across extensions. An invalid registration throws. If the error leaves the factory, Pimote discards that factory's registrations and continues loading other extensions.

## Open or reopen a backend session

- If `options.externalId` is absent, create a new backend session in `options.cwd`. Return its opaque harness-issued ID as `session.externalId`. This is not the Pimote conversation ID.
- If `options.externalId` is present, reopen that exact backend session. If it is unavailable, throw. Never create a replacement.
- If `options.signal` aborts during open, stop the attempt, release its resources, and reject `open`.
- If the harness replays prior messages and tool events during reopen, do not pass them to `options.emit`. Pimote replays the display history it stored. The harness restores its own model context.

`options.mcpServers` contains conversation-scoped HTTP endpoints on Pimote's existing loopback listener. Pass each `name`, `url`, and its `headers` to the harness as supplied. Keep the headers out of logs and conversation content. The contract does not supply stdio endpoints.

`options.env` may contain safe conversation-scoped environment variables such as `AGENT_BROWSER_*` so the harness shares the conversation’s browser namespace. Merge them without allowing overrides of authentication or home paths.

`options.instructions` may contain Pimote host instructions (for example shipped docs pointers, browser defaults, task goals, or completion criteria). Append them to the harness’s native system prompt when the harness supports system-prompt appending; do not inject them into user messages.

`options.modelId` and `options.thinkingLevel` carry Pimote’s model and effort selection. Apply the model first, then the effort, before accepting the first prompt. Report unsupported selections rather than silently substituting a different model.

Set `harness.supportsDefaultModel` if a new conversation can start without a model selection. Pimote can then offer the harness default before discovering specific models.

After a harness switch or fresh-session compaction, Pimote includes the checkpoint in the first `session.prompt` text. For a handoff, the brief starts a new conversation.

## Report supported controls

Expose `session.models` or `session.thinking` only for settings the harness can change. Each `snapshot()` returns the current choice and the available choices. Return `undefined` when the harness stops offering the setting. `select(id)` must reject unknown choices and report the harness's confirmed selection. Emit `settings_changed` after an unsolicited settings change. Pimote also accepts `models_changed` from earlier adapters. Pimote accepts selections between turns. On reopen, Pimote reads the settings and restores its last confirmed user selections when the harness still offers them.

Set `session.acceptsImages` only when the harness negotiates image prompts. Set no flag for a text-only harness. Pimote validates image inputs before it calls the adapter. The web client uses the live session features to show controls, not the harness ID.

Expose `session.promptCommands` for slash commands the harness accepts through `session.prompt`. Supply names without the leading slash, descriptions, and optional argument hints. The server sends the live list to clients for composer suggestions. Replace the list before emitting `commands_changed`. An empty list removes the suggestions. Pimote passes the submitted text to `session.prompt` without intercepting it as a native command. Omit `compact` from `promptCommands` when exposing `session.compact()` so Pimote routes `/compact` natively.

Set `session.readsFolderInstructions` when the harness reads the workspace’s `AGENTS.md` as instructions. Pimote then offers its workspace instructions editor. Set `session.acceptsFileReferences` for harnesses that can use literal `@path` references. Pimote provides path suggestions and submits the prompt text unchanged. The harness reads the file.

Expose `session.title` when the harness supplies a conversation title. Use `undefined` when no title is available and `null` to clear an earlier title. Update the property before emitting `title_changed`. Pimote keeps a name chosen by the user ahead of any harness title.

Emit `context_usage` when the harness reports context occupancy. Provide the used tokens and positive context-window size. Pimote displays the last measurement for the live session.

Emit `turn_usage` before `session.prompt` returns when the harness reports counts for that turn. Provide the reported input, output, and total tokens. Include cache and reasoning counts only when reported. Pimote adds the recorded turns and keeps those totals across reopen. An absent measurement does not count as zero. If the harness reports a cumulative cost estimate for the conversation, pass it as `lifetimeCostUsd` on the event. Pimote replaces the previous estimate rather than adding it. Omit it when unknown; Pimote does not infer a cost.

## Fork, rename, and delete a conversation

Expose `session.forkConversation(cursor?)` if the harness can copy the backend session into a distinct, reopenable ID without closing or rebinding the source. Pimote calls this method between turns, saves a separate display transcript, and opens the new conversation through `open` with a fresh conversation grant.

When the harness can also branch from earlier assistant messages, set `session.acceptsForkCursor = true` and emit `{ type: 'fork_cursor', cursor }` as each assistant reply is produced. Pimote attaches that cursor to the saved assistant entry and passes it back to `forkConversation(cursor)`. When `cursor` is omitted, fork the whole conversation.

Expose `harness.deleteConversation({ cwd, externalId })` if the harness supports permanently deleting its stored conversation history, and `harness.renameConversation({ cwd, externalId, title })` if it can persist Pimote renames in its own store.

## Run a turn

`session.prompt(text, images, context)` runs one turn. Pimote supplies optional validated `{ mimeType, data }` image blocks to harnesses that accept them. Set `session.acceptsPromptContext` when the adapter can send staged posts in the same turn. The optional `context` contains posts in submission order with their usernames, text, and images. Give the current message last. Do not send each post as a separate turn. Return `completed`, `cancelled`, or `failed` to report its outcome. For a reported refusal, token limit, or request limit, the adapter can return the corresponding `failure` value. Pimote displays the reason without exposing the harness’s raw error. Use `options.emit` to send live text and tool updates. Emit `thinking` only for summaries that the harness supplies for display. Reuse the tool `id` for each update to the same call. Set `input` when the harness exposes raw tool arguments for display. Set `output` to the current tool output, not a delta, and supply `rawOutput` as a fallback when a tool reports no visible text or diff. Supply `diff` when the harness reports file edits. Use `oldText: null` when no old file exists.

`session.steer?(text, images)` injects a user message into the currently running turn. Expose it only when the harness can accept mid-turn user input without starting a separate overlapping turn. Pimote advertises `promptWhileRunning` when `steer` is present and routes mid-turn steer submissions and incoming conversation messages to it. Reject if no turn is active, if the turn is cancelling or finishing, or if the message cannot be accepted (for example a conversation-reset command). Any frames produced after the steered input belong to the active `session.prompt` turn.

`session.compact?(instructions?: string)` compacts the active backend session in place between turns when the harness supports native compaction. Return `{ summary? }` with any summary produced and emit `{ type: 'compacted', summary? }`. Harnesses that compact automatically mid-turn should also emit `{ type: 'compacted', summary? }` when compaction completes.

`session.cancel()` requests a stop for the active turn without closing the conversation. `session.dispose()` releases live resources without deleting harness history. Call `options.onExit(message)` if the live harness exits unexpectedly. Do not report normal disposal as an unexpected exit.

A live session must keep working if Pimote reloads the extension registry. Pimote disposes that session separately. Release session-owned resources in `session.dispose()`, not in the extension shutdown handler.

## Ask a question

During `session.prompt`, use `await options.askQuestion?.({ title, options: choices, allowCustomAnswer, signal })` to ask for one answer. Supply a nonblank title and a nonempty array of distinct, nonblank strings. The result is a selected string, or a nonblank free-text answer if `allowCustomAnswer` is true. Treat `undefined` as no answer, including when the host lacks this optional callback.

`ExternalQuestion` accepts an optional `signal: AbortSignal`. Abort the request’s controller when the harness withdraws that question; this does not cancel the turn. Pimote dismisses the pending dialog for all observers. Cancelling or finishing the turn, or closing the session, also dismisses outstanding dialogs.

Any attached observer can respond. The first valid answer or dismissal wins; observers who reconnect while the question is pending see the same request. Keep secrets out of all dialog fields. Titles and options can appear in push notifications.
