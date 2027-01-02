# Settings and configuration

Open **Settings** and choose a page. On a phone, use Back or tap **‹ Settings** to return to the list. Use Back again or tap **Done** to close it. On desktop, use the sidebar.

- **User** changes your profile and conversation preferences. Under **Profile**, choose **Change icon**, select a self-contained SVG up to 64 KiB, then **Save**. Choose **Reset to default** and save to remove it. A blank username uses the `user` profile. To keep using an older `default` profile, enter `default` explicitly. Preview [themes](themes.md) under **User → Appearance**.
- **Configuration** combines the server’s `config.json` and the agent directory’s `settings.json`. Search by label or JSON key. Set **Conversations → Default model** (`defaultModel` in `config.json`) to choose a model from Pi or an installed harness and set its effort. The model selects the harness. New coding conversations start immediately with that selection, including from the launcher and `/new`. Changing a running conversation does not change this setting. Use **Add scan root** to add a workspace directory. Choose **Default theme** from the previews to change the theme for profiles that follow the server default.
- **Agents** sets [shared defaults and per-Agent overrides](#agents), including memory, subagents and tools.
- **Instructions** edits the global `AGENTS.md`. **Other files** lists files added by configuration or extensions.
- **Browser diagnostics** shows the last error the web app caught while loading or rendering a page. If you see **500 Internal Error**, go Back, then open this page to copy the error report. Reports stay in this browser unless you share them. Review the details before sharing, or choose **Clear report** to remove it.

For a newly installed [Claude Agent](claude.md) or [Antigravity](antigravity.md) adapter, choose **Harness default** under its name and save. Start a coding conversation, then reopen Settings to see the models it reported. Keep **Harness default** to let the harness choose the model and effort for each new coding conversation.

Choose a model or type an ID if it isn’t listed. The reset arrow removes an explicit value so the default applies again. **Edit advanced settings in JSON** opens the original files for values such as per-model overrides or packages with resource filters. The form and JSON editors share the same drafts.

**Save** writes the edited files on the current page. If one write fails, correct the error and save again. Files already saved aren’t rewritten. **Revert** restores the last saved versions on that page. Other pages keep their drafts, marked with a dot.

On desktop, open **Settings → User → Transcript** to change the maximum width of the conversation and composer. The default is 852 pixels. Turn on **Use all available space** to fill the space beside the work queue. Turn it off to return to your saved width. Phones always use the available space.

The [work queue](conversations.md#work-queue) shows the highest-priority items at the bottom by default. To reverse the display for your profile, turn on **Settings → User → Work queue → Highest priority at top** and save. This doesn’t change which conversation comes next.

To change how long Pimote waits before switching conversations, open **Settings → User → Auto-advance**. To stay for just one reply, use **Lock here** in the work queue instead. To change what counts as finished across the installation, edit **Settings → Configuration → Conversations → Completion criteria** (`conversationDoneCriteria`). These criteria apply to the assignment in a coding conversation or the current request in an Agent’s direct chat. By default, agents mark work **Done** when they’ve completed all requested work and have no plausible follow-ups to offer, or when you tell them they’re done. Chatting, exploring ideas, or asking questions without a clear goal keeps the conversation open. If you ask for clarification after a conversation is **Done**, the agent marks it **Done** again after answering.

Set **Settings → User → Default park duration** to change the duration used when you park a conversation. Your choice of duration is personal. The park applies to everyone. The default is `1h`. Enter a duration from 1 minute to 365 days, such as `45m`, `1h 30m` or `2d`. Numbers alone mean minutes. This doesn't change conversations you've already parked.

Project-scoped pi settings never appear in the catalog. Use pi's own `.pi` files for those.

## Native config

The file is `$XDG_CONFIG_HOME/pimote/config.json`, which defaults to `~/.config/pimote/config.json`. `roots` is the only required field.

```json
{
  "roots": ["/srv/repos"],
  "managerRoot": "/srv/pimote/manager",
  "port": 3000
}
```

| Field                                                 | Type                                              | Default                                                       | Effect                                                                                                                                |
| ----------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `roots`                                               | string[]                                          | required                                                      | Scan roots for workspace discovery.                                                                                                   |
| `managerRoot`                                         | string                                            | `$XDG_STATE_HOME/pimote/manager`                              | Manager’s Agent home. A leading `~` expands.                                                                                          |
| `port`                                                | number                                            | `3000`                                                        | HTTP listen port.                                                                                                                     |
| `appName`                                             | string                                            | `Pimote`                                                      | Display name for the browser tab, installed PWA and [shared origins](federation.md#server-names-and-local-aliases).                   |
| `defaultTheme`                                        | string                                            | `pimote/dark`                                                 | Theme used by profiles that do not save an override. Applies after a native config save.                                              |
| `defaultModel`                                        | `{harnessId, modelId, provider?, thinkingLevel?}` | First available Pi model, then first available external model | Model and effort for new coding conversations. Effort starts at `medium` when supported, otherwise the first supported level.         |
| `idleTimeout`                                         | number                                            | `1800000`                                                     | Milliseconds before the reaper closes an idle runtime.                                                                                |
| `bufferSize`                                          | number                                            | `1000`                                                        | Events retained per conversation replay buffer.                                                                                       |
| `defaultVoiceModel`                                   | string or `{provider, modelId}`                   | current conversation model                                    | Temporary model for Pi and Agent calls, including Manager. For example, `provider/model:low`.                                         |
| `conversationDoneCriteria`                            | nonempty string                                   | see criteria above                                            | Sets the completion criteria for coding assignments and direct chat requests. Does not bypass archive checks.                         |
| `recapModel`                                          | string or `{provider, modelId}`                   | current conversation model                                    | Pi model reference for recaps. Add a thinking level, for example `provider/modelId:high`. Empty or unset uses the conversation model. |
| `voice.speechmuxSignalUrl`, `voice.speechmuxLlmWsUrl` | string                                            | none                                                          | Speechmux signalling and model endpoints.                                                                                             |
| `apps.publicUrlTemplate`, `apps.caddyAdminUrl`        | string                                            | none                                                          | Wildcard App URL template and loopback Caddy admin API endpoint (`apps.caddyListen`, `apps.caddyServerName` optional).                |
| `settingsFiles`                                       | string[]                                          | none                                                          | Extra files in the global Settings catalog.                                                                                           |
| `agents`                                              | object                                            | none                                                          | Persistent Agent providers, embeddings, extensions, skills, MCP and trust.                                                            |
| `updateCheck`                                         | boolean                                           | `true`                                                        | Check npm for newer releases.                                                                                                         |
| `vapidPublicKey`, `vapidPrivateKey`                   | string                                            | generated at startup if missing                               | Web push key pair. If either key is missing, Pimote generates both.                                                                   |
| `vapidEmail`                                          | string                                            | `pimote@localhost`                                            | Web push contact email.                                                                                                               |

Leave `defaultVoiceModel` empty to keep the conversation’s model. Without a thinking suffix, the voice model uses the conversation’s effort level where supported. An unknown or unavailable model at connection time leaves the original selection in place. The retired `defaultInterpreterModel` and `defaultWorkerModel` settings are ignored.

To enable voice, set both `voice.speechmuxSignalUrl` and `voice.speechmuxLlmWsUrl` to endpoints on an externally managed speechmux deployment. Pimote does not start speechmux.

### Validation

The server rejects a native config write, and leaves the file unchanged, when:

- the JSON does not parse, or is not an object;
- `roots` is not a non-empty array of strings;
- `managerRoot` is set and is not a non-empty string;
- `defaultModel` is set and is not an object with non-empty `harnessId` and `modelId` strings, or has a non-string or blank `provider` or `thinkingLevel`;
- `conversationDoneCriteria` is set and is not a string with non-whitespace text;
- `apps` is set with an invalid `publicUrlTemplate`, non-loopback `caddyAdminUrl`, invalid `caddyListen`, or invalid `caddyServerName`;
- `settingsFiles` is not an array of strings.

A field with the wrong type falls back to its default. Only the cases above fail the write.

### When a change applies

Pimote watches the native config file on disk and hot-reloads valid changes from both dashboard saves and external edits. Invalid external edits are ignored with a warning, and the last valid configuration stays active.

| Field                                             | Applies                                                                                                        |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `conversationDoneCriteria`                        | When Pimote starts a coding runtime or loads an Agent.                                                         |
| `recapModel`                                      | On the next recap request, including in open conversations.                                                    |
| `settingsFiles`, `defaultTheme`                   | At once.                                                                                                       |
| `defaultModel`                                    | At once; applies to new coding conversations.                                                                  |
| `appName`                                         | At once for federation; on the next HTML shell or manifest request for the web app.                            |
| `roots`                                           | At once; workspace discovery re-walks and broadcasts changes. Open conversations stay open.                    |
| `idleTimeout`                                     | At the next reaper check.                                                                                      |
| `updateCheck`                                     | At once; enabling checks npm and broadcasts available updates.                                                 |
| `vapidPublicKey`, `vapidPrivateKey`, `vapidEmail` | At once when both keys are present; incomplete keys keep the active keys.                                      |
| `bufferSize`                                      | Snapshotted per conversation (new conversations, resets, forks, and subagent hosts).                           |
| `defaultVoiceModel`                               | On the next call, including in open conversations.                                                             |
| `voice`                                           | Capabilities update at once. Active calls keep their URLs; new calls use the updated URLs.                     |
| `apps`                                            | Gateway changes at once; new conversations attach or omit tools. See [Apps](apps.md#sync-and-reload-behavior). |
| `port`, `managerRoot`                             | Only at restart.                                                                                               |

A write to a startup-only field succeeds and changes nothing until the server restarts. Restart the server after such a change.

### Agents

Open **Settings → Agents**. **All Agents** changes the defaults for every [Agent](agents.md), including Manager. Select an Agent here or use the gear beside its name in the Agents directory. Each setting can inherit its default independently. For example, changing subagent depth still lets the Agent inherit the shared width.

Expand **Advanced** for limits, background models, memory tuning, skills and extensions. Search and **Overrides** include collapsed settings. **Overrides** shows only explicit choices. Use the reset arrow to follow the shared setting again.

**Save** writes the selected page only. Agent settings apply when the server next loads that Agent. Closing the chat doesn't unload it; restart the server to apply changes immediately. A model and effort saved in a direct chat still take precedence there, not in guest conversations. Profiles, workspace suggestions and Team rosters update on save.

Shared defaults live under `agents` in the server's `config.json`. Each Agent's `.pimote/agent.json` contains its overrides, name, description and workspace patterns. **Instructions** edits its `SOUL.md`. Team membership belongs to the board, not the repository. Adding an Agent to a Team also suggests it in workspaces matching that Team’s patterns.

| Setting            | Default and behavior                                                                                                                                                                                                                                                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Subagents          | On in direct chat. Depth 2 lets subagents delegate one more level. Width 12 limits all working subagents combined for each Agent. Lowering these limits doesn't cancel accepted work.                                                                                                                                                         |
| Input token budget | **First price tier** uses the selected model’s first price increase in Pi’s catalog, or its full context window if there's no earlier increase. **Custom** accepts a token count, capped at that model's window. Enable **Stay within budget** to let the Agent omit older messages rather than exceed the target. Chat history is preserved. |
| Working context    | Normally keep the most recent exchange in full and up to eight earlier exchanges as summaries.                                                                                                                                                                                                                                                |
| Long-term memory   | On. Save a discussion when the topic changes or after 10 quiet minutes. Dream organizes memories after 10 idle minutes. Turning memory off preserves stored data, chat history and commitments.                                                                                                                                               |
| Memory recall      | The Agent looks for relevant memories and open commitments while it starts replying. The default search runs for up to four seconds and follows two links. Automatic reminders pick strong memory matches and up to four commitments.                                                                                                         |
| Web tools          | Read public pages and, with a server key, search Brave. This setting doesn't restrict shell access.                                                                                                                                                                                                                                           |

With long-term memory enabled, configure embeddings in the server's `config.json` before opening an Agent. For local embeddings:

```json
{
  "agents": {
    "model": "openai/gpt-6-luna:high",
    "memoryModel": "openai/gpt-6-luna:high",
    "decision": "typesafe/jev-latest",
    "embedding": { "model": "local", "dimensions": 384 }
  }
}
```

These model names are the defaults. Sign in to the providers in Pi or select other available models. `model` controls chat, `memoryModel` controls ingestion, and `dreamModel` defaults to `memoryModel`. Use `provider/model[:thinkingLevel]` for each. `decision` must be a classifier, not a chat model. It evaluates discussion boundaries, tool arguments and results, and recall candidates. The selected services may receive private conversation and tool data. Missing credentials block Agents, not ordinary coding conversations.

Choose one server-wide `embedding` configuration:

- `{"model":"local","dimensions":384}` installs Granite CPU inference on first use using npm, then downloads weights from Hugging Face. Optional `cacheDir` selects the model cache; `threads` limits inference threads.
- `{"model":"llama","dimensions":384,"endpointFile":"~/.config/llama-embeddings/endpoint","apiKeyFile":"~/.config/llama-embeddings/api-key"}` uses a llama.cpp service running Granite Small English R2 with CLS pooling. Supply the server root, not its `/v1` path.
- `{"model":"openai:text-embedding-3-small","dimensions":1536,"baseUrl":"https://api.openai.com/v1","apiKeyFile":"~/keys/embeddings"}` uses an OpenAI-compatible service. Choose its model and output dimension.

Both external options accept either `baseUrl` or `endpointFile`, plus a key file. Pimote sends a test input on initialization and shares one embedder across Agents. Restart after changing it. The two Granite configurations can reuse the same vectors; rankings may differ. A different embedding model requires re-embedding the database first.

Both scopes accept these policy fields. Omit a field to inherit it. Use `"dreamModel": "memoryModel"` to follow the ingestion model even if All Agents specifies a separate Dream model. `web` accepts `"off"`, `"fetch"` or `"search"`.

```json
{
  "subagents": { "enabled": true, "maxDepth": 2, "maxConcurrent": 12 },
  "context": { "limit": "firstTier", "strict": false, "verbatimExchanges": 1, "compactedExchanges": 8 },
  "memory": { "enabled": true, "idleFlushMs": 600000, "dreamEnabled": true, "dreamIdleMinutes": 10 },
  "recall": { "timeoutMs": 4000, "maxDepth": 2, "maxHints": "auto" },
  "web": "search"
}
```

Set [workspace affinity](agents.md#workspace-affinity) in the same file. Merge the `workspaces` array with any existing settings:

```json
{
  "workspaces": ["/srv/repos/api", "/srv/repos/web-*"]
}
```

Agents can read public pages with `web_fetch`. Set `BRAVE_API_KEY` in the Pimote server environment and restart the server to enable `web_search`. Search queries go to Brave. Each Agent caches fetched pages in its private `.pimote/agent/web-cache/` directory.

Every Agent, including Manager, automatically discovers skills at `.agents/skills/<name>/SKILL.md` relative to its own `SOUL.md` directory. No configuration or `trustedExtras` entry is needed for these skills.

Add `extensions` (JavaScript or TypeScript files), `skills` (additional files or directories) and `mcpServers` (named stdio or HTTP connections) in the server's `agents` object for all Agents. An Agent's own file can add extras under the same keys. Global file paths are absolute or start with `~/`; local relative paths start at the Agent's root. Agents don't inherit user-installed Pi skills or MCP servers.

Agent extensions default-export a native pi-durable extension or a factory receiving `{ cwd, onClose }`. They are not Pi coding-agent or Pimote server extensions. Load only trusted code. Review the configuration, files and dependencies before saving. Saving new or changed local extras in Agent settings approves them for that Agent home. Changes made outside the editor need review in **Advanced → Skills and extensions**. The approval in `agents.trustedExtras` covers the settings, **not** the contents of referenced files. Keep secrets out of version control; use `${VARIABLE}` references in MCP headers and environment values.

### Manager root placement

The Manager root must not be the home directory or contain it. Pimote seeds `SOUL.md` there and keeps the Manager out of workspace listings. Existing files are not overwritten.

Pimote refuses to boot in that case. A manager root inside a scan root is legal, because the listing drops its row.

## Global Settings catalog

The catalog lists the files the dashboard Settings view edits. The server builds it on every request and resolves every path, so the client never reconstructs a host path.

The server resolves files in this order, independently of their position in Settings:

1. `<agent-dir>/AGENTS.md`
2. `<agent-dir>/settings.json`
3. The native config file
4. Each `settingsFiles` entry, in array order
5. Each extension-registered file, in registration order

`<agent-dir>` is `$PI_CODING_AGENT_DIR`, or `~/.pi/agent`.

A `settingsFiles` entry resolves like this:

| Form          | Resolves from                       |
| ------------- | ----------------------------------- |
| `~/name.md`   | The home directory.                 |
| `/abs/path`   | Its own path.                       |
| `rel/name.md` | The native config file's directory. |

The catalog deduplicates by real path when a file exists, and by literal path otherwise. The first entry wins, so a later duplicate collapses into the earlier one.

Labels are the shortest trailing path suffix that keeps entries distinct. Two files with the same basename are told apart by one more path segment.

A missing file stays listed. A successful save creates it, including parent directories.

Saving writes the file atomically through a temporary file and a rename, and follows a symlink to its target. The server validates only the native config. Other catalog files are written exactly as submitted.

Saving a workspace’s `SOUL.md` or `.pimote/agent.json` refreshes discovery and broadcasts the updated workspace row.

## Extension files

A Pimote extension adds catalog files with `context.settings.registerFile(path)`. See the [SDK authoring guide](../../packages/sdk/docs/authoring.md#factory-context) for path resolution.
