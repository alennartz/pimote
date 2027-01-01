# Pimote

[![npm](https://img.shields.io/npm/v/%40pimote%2Fpimote?style=flat-square)](https://www.npmjs.com/package/@pimote/pimote)
[![license](https://img.shields.io/npm/l/%40pimote%2Fpimote?style=flat-square)](LICENSE)
[![node](https://img.shields.io/node/v/%40pimote%2Fpimote?style=flat-square)](https://www.npmjs.com/package/@pimote/pimote)
[![publish app](https://github.com/alennartz/pimote/actions/workflows/publish-pimote.yml/badge.svg)](https://github.com/alennartz/pimote/actions/workflows/publish-pimote.yml)
[![sdk](https://img.shields.io/npm/v/%40pimote%2Fsdk?style=flat-square&label=%40pimote%2Fsdk)](https://www.npmjs.com/package/@pimote/sdk)

A web client for [Pi](https://github.com/earendil-works/pi) and optional external coding harnesses. Work across projects from your phone, tablet or browser with a personal work queue, live updates and push notifications.

Pimote bridges selected Pi extension UI APIs to the browser. See [Extensions](#extensions) for supported features and limits.

**Links:** [npm package](https://www.npmjs.com/package/@pimote/pimote) · [SDK package](https://www.npmjs.com/package/@pimote/sdk) · [issues](https://github.com/alennartz/pimote/issues) · [Pi source](https://github.com/earendil-works/pi) · [Pi docs](https://github.com/earendil-works/pi/tree/main/packages/coding-agent/docs)

## Quick start

**Requirements:** Node.js 26.14.0 or later, npm 11.21.3 or later, and a configured Pi provider/model. Install `fd` (fd-find) for `@` file-path autocomplete. Without it, autocomplete returns no suggestions and Pimote shows a one-time warning.

### Install globally

```bash
npm install -g @pimote/pimote
pimote
```

### Or run once with npx

```bash
npx @pimote/pimote
```

On first run, Pimote will:

- explain what it does
- ask which parent directories to scan for workspaces
- ask which port to use
- write the native config to `$XDG_CONFIG_HOME/pimote/config.json` (default: `~/.config/pimote/config.json`)
- start the server for you

Then open the printed URL in your browser — usually `http://localhost:3000` unless you picked another port.

Run `pimote init` to repeat setup. Use `pimote init --root ~/projects --root ~/work --port 3001` to set scan roots and the port. The listed roots replace any existing roots. Use `pimote --port 3001` to override the port for one run. Run `pimote help` for all CLI options.

> The npm package name is `@pimote/pimote`, but the installed command is simply `pimote`.

> **Note:** Pimote has no built-in authentication. If you expose it over the internet, front it with a reverse proxy that handles auth (e.g., Cloudflare Tunnel with Access, OAuth2 Proxy, Tailscale). See [Hosting Pimote behind a reverse proxy](docs/shipped/hosting.md) for PWA installation, Android verification and sign-in.

## Why

Over SSH on a phone, scrolling through Pi’s output while it’s working is awkward, and switching devices can mean hunting for a PID. Pimote keeps your conversations open across devices.

## Architecture

The Pimote server connects web and native clients to Pi, installed coding harnesses and persistent Agents. It keeps the conversation history and routes messages to the participants you address.

See the [codemap](codemap.md) for the repository layout and component responsibilities.

The [Wear OS app](mobile/android/README.md#wear-os) lets you answer questions, reply and archive **Done** conversations from your watch. It inherits the server and profile from the Android phone app, then connects directly to Pimote.

[Pimote for Android](mobile/android/README.md) loads the web client from each saved server, receives native alerts with an **Open on watch** action and runs voice calls through Jetpack Telecom. Its [Android Auto calling surface](mobile/android/README.md#android-auto) supports spoken conversation and workspace search, redial, and the Manager. **Drive** on the phone lets you choose a conversation or workspace and start a hands-free call with or without Android Auto.

Choose a model and effort in **Settings → Configuration → Conversations → Default model**. The model determines the harness for new coding conversations. Install an [external harness adapter](packages/sdk/docs/external-harnesses.md) to add its models alongside Pi. This repository includes two optional adapters for the web client:

- [Antigravity](docs/shipped/antigravity.md) uses ACP.
- [Claude Agent](docs/shipped/claude.md) uses Anthropic’s Agent SDK. Once installed, it defaults to the Pimote service account’s Claude Code authentication, settings, plugins and skills, not Pi’s `/login`. Use only trusted workspaces: hooks can run as that account. Set `PIMOTE_CLAUDE_API_KEY_FILE` for isolated Console API key mode instead. See the [adapter setup guide](adapters/claude/README.md) for installation, credential use and permissions.

## Pi documentation

Pimote embeds Pi's coding-agent SDK. For Pi-specific configuration, agent instructions, skills, extensions, and tools, see the [Pi documentation](https://github.com/earendil-works/pi/tree/main/packages/coding-agent/docs) or [Pi source repository](https://github.com/earendil-works/pi). This README covers Pimote-specific setup, configuration, workspace behavior, and UI workflows.

## Usage

### Workspaces, Agents and Teams

On mobile, Home shows the workspace tree. On desktop, the workspace tree is in the left pane and the [work queue](docs/shipped/conversations.md#work-queue) floats beside the composer. Press **/** to search workspaces, tasks, conversations, first messages, and Apps. Select a result with the arrow keys and **Enter**. Use **Collapse navigation** to switch to the icon rail and **Expand navigation** to show the tree again. Drag either pane’s inner edge to resize it.

On desktop, the main area starts with a Manager draft. Choose the Pimote logo to return to it. On mobile, tap **Ask Manager** on Home. Manager is a persistent [Agent](docs/shipped/agents.md): everyone with access returns to the same conversation. [Configure memory and models](docs/shipped/settings.md#agents) before first use.

Workspaces come from configured scan roots and sources registered by global Pimote extensions. The workspace tree lists repositories and hubs. When creating a workspace or hub, use **Create in** to select a scan root or a [navigation folder](docs/shipped/workspaces.md#choosing-a-creation-location). You can manage hub members and favorite or archive workspaces. Expand a row to start or resume a conversation there.

Switch from **Workspaces** to **Agents** for direct chats and [Teams](docs/shipped/agents.md). In a coding chat, try `@ada can you review this change?` to bring Ada into the conversation. Only Ada is asked to reply. A message without a mention goes to the coding agent. For an ongoing group, create a Team, choose the humans and Agents, and use its shared board. A post without a mention doesn't wake anyone.

Choose **New task** to start an isolated [task workspace](docs/shipped/tasks.md). From anywhere, **Mod+K** searches workspaces before conversations. Select a workspace and press **Enter** for a new conversation in that checkout or **→** for actions such as **New task** or **Stack task**.

The Manager Agent can help manage workspaces, hubs, conversations, and themes. See the [workspace model](docs/shipped/workspaces.md) and [recipes](docs/shipped/recipes.md). Disbanding a hub deletes its directory. Back up hub history and ignored checkout files first. Review [Hubs](docs/shipped/hubs.md) before you change or disband a hub.

### Conversations

A conversation can be a coding chat, an Agent’s direct chat or a Team board. In a coding conversation, [switching harnesses](docs/shipped/conversations.md#compact-switch-harness-and-handoff) keeps the conversation ID and earlier branches. A handoff starts a new conversation instead. Available controls depend on the harness. With Pi in a coding workspace, you can:

- **[Review your work queue](docs/shipped/conversations.md#work-queue)** — **Done** means the coding agent thinks it has finished. Archive to accept the work or reply to continue.
- **Resume existing conversations** — the list shows past conversations with creation date, message count, and a preview of the first message
- **Rename conversations** for easier identification
- **Archive conversations** to hide them from the default list without deleting them (toggle "show archived" to see them again); archiving closes the live conversation for all observers, and unarchiving does not reopen it
- **Resume an archived conversation** through the manager by its conversation ID; the operation reopens the original record and never creates a replacement
- **Delete conversations** permanently
- **Redo from a message** to move the active branch within the same conversation; abandoned continuations remain available in the branch explorer
- **Fork from a message** to create a new conversation without changing the original history. Forking from a user message restores its prompt to the composer. Forking from an assistant message keeps that response in the new conversation.
- **Start fresh** with a new conversation in the same project at any time
- **Review conversation changes in the web client** from the changed-file count in the chat header. Saved and archived conversations also offer **View conversation changes** without reopening the chat.

When my-pi's subagents extension runs, use [subagent boards](docs/shipped/conversations.md#subagent-boards) to follow assignments and post to a parent and its children without opening individual chats. You can also inspect the hierarchy and open a child as an interactive view of the existing runtime. Child views stay outside root conversation tabs, archives, and workspace counts. Managed child turns can contribute to the root history and, for an outside Git checkout, a separate history. They do not require an open child view. See [Conversations](docs/shipped/conversations.md#conversation-changes) for capture scope and limits.

Use [Conversation actions](docs/shipped/conversations.md#conversation-actions) (…) in the chat header for outputs and conversation details. Change run settings in the desktop composer or in **Conversation actions** on mobile. Choose **Subagent board** → **Subagents** for the full subagent tree.

Unarchived conversation state persists across browser restarts — reopening Pimote restores your open conversations and reconnects automatically. Archived conversations leave the restore set; the dashboard unarchives them, then opens them explicitly, while the manager can resume the original record by conversation ID.

### Prompts and replies

In a Pi coding chat, you can:

- **Send prompts** with text and pasted/attached images
- **Run shell commands directly** with a leading `!` (for example, `!git status`); use `!!` to show the result without adding it to the agent's context. Commands stream output in their own conversation item and can be cancelled independently of an agent turn.
- **Steer** the agent while it's working — messages queue and deliver when the agent is ready
- **Abort** a running agent turn
- **Switch models** and **thinking levels** on the fly
- See **context usage** in the desktop composer and Pi’s whole-session cost breakdown in the desktop status bar; on mobile, use the usage chip
- See each **assistant response's cost breakdown**, including matching tool-result usage, in the transcript
- Costs use Pi's configured model prices, not provider invoice totals
- **Compact** the conversation to manage context window usage (also supports auto-compaction)
- Use **slash commands** — type `/` to get autocomplete for skills, extension commands, and prompt templates
- **Reference files with `@`** — type `@` to get TUI-style path autocomplete (backed by `fd`); the literal `@path` is sent through to the agent, which reads the file with its own tools (no server-side inlining)
- **Log in to model providers** with `/login` — an interactive dialog adds OAuth subscription providers (Claude Pro/Max, ChatGPT, GitHub Copilot) remotely, without SSHing into the server or hand-editing `auth.json` (API-key and custom providers are still configured manually)
- Open the **branch explorer** with `/tree` to browse branches, expand collapsed message runs, search visible messages or all conversation text, edit labels, and resume from a selected message
- Use **Redo from here** for one-click navigation without compaction, or open **Redo with compaction…** to use pi's default summarizer or enter custom instructions
- **Listen** to responses via per-message text-to-speech
- **Download files** when the agent offers one — approve the native browser download from the toast or the conversation's Downloads inbox

### Extensions

Pimote bridges selected Pi UI APIs over WebSocket:

- **Dialogs** — select, confirm, text input, and a multi-line editor
- **Status and widgets** — status entries, notifications, and text widgets
- **Title and editor text** — extension-provided titles and composer text

Custom UI components are not supported, and several terminal-specific methods are ignored. Pi extensions that depend on those features need adaptation.

The Pimote SDK also supports structured cards in **Conversation actions** → **Outputs**. See the [panels guide](packages/sdk/docs/panels.md).

Pimote registers Pi's `codemode`, `tool_search`, and MCP extensions in Pi coding sessions. Their activation follows Pi's settings and MCP configuration: `defaultTools` controls `codemode` and `tool_search`, while MCP servers come from `~/.pi/agent/mcp.json` or a project's `.pi/mcp.json`. MCP tool exposure follows Pi's `codemode`, `deferred`, `direct`, and `hidden` modes. Each Pi session owns its MCP connections, including any stdio server processes. See the [Pi MCP](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md), [tool settings](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/settings.md#tools), and [codemode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md) documentation for configuration and behavior.

Agents can [use Markdown in chat](docs/shipped/markdown.md) to show data, diagrams and patches or let readers explore scenarios and send structured replies.

The static-host and file-download extensions let agents publish reports and offer files to the browser. See [Delivering output to the browser](docs/shipped/delivery.md). Offers are conversation-scoped. On Android, choose a save location in the system file picker.

### Multi-Device and Conflict Handling

- **Shared conversations** — multiple clients can observe one live conversation, receive the same events, and send commands
- **[Catch me up](docs/shipped/conversations.md#catch-me-up)** — get a private recap without interrupting a shared conversation
- **Voice calls** — one client holds the call for a conversation; a forced call transfer ends the call for the old holder without closing the conversation
- **External process conflict** — if a project has an external pi process running (e.g., from a terminal), Pimote detects it and offers to kill it and continue
- **Push notifications** — enable notifications to get alerted when a background conversation finishes working (useful when switching away from the browser); a file offer opens that conversation's Downloads inbox rather than downloading automatically

### Reconnect

The server buffers recent events per conversation. On reconnect, Pimote replays available events when possible and otherwise sends a snapshot. Accepted shell commands continue on the server and are reconciled on reconnect; a context-excluded `!!` result may be omitted by the existing context-only resync.

## Install from source

```bash
git clone https://github.com/alennartz/pimote.git
cd pimote
npm ci
npm run build
npm start
```

The npm package and source checkout include the Agent runtime and embedded Second Brain. No separate service or sibling checkout is required. Only local Granite embeddings need npm on first use: Pimote installs the locked CPU runtime under `~/.cache/second-brain/granite-onnx/` with lifecycle scripts disabled. The first embedding downloads the model from Hugging Face to `~/.cache/second-brain/models/` unless a different model cache is configured. External embeddings need neither download.

## Configuration

The first-run wizard creates the native config. Use Settings to change it later, or edit the file directly. See [Settings and configuration](docs/shipped/settings.md) for fields, defaults, validation and reload timing, and [Themes](docs/shipped/themes.md) for appearance.

### Server federation (experimental)

[Connect trusted Pimote servers](docs/shipped/federation.md) to browse workspaces, open conversations and advance through one work queue from a single client. Conversations still execute on their original machines. Federation is disabled unless `federation.json` exists beside `config.json` at startup. Peers authenticate with a pairing token. User authentication remains external.

### Voice mode

Connect an externally managed speechmux instance using the [voice settings](docs/shipped/settings.md#native-config). Use the phone icon in the desktop sidebar or **Call** in the mobile work queue to coordinate open conversations, or place a direct call from a conversation. See [Voice calls](docs/shipped/conversations.md#voice-calls).

Usernames are profile labels, not authentication. Protect the server and its state directory accordingly.

## Running

### Local installed deployment

Deployment targets are local. Copy the generic template, set local values, then run the targets:

```bash
cp Makefile.local.example Makefile.local
make deploy
```

If you already have a `Makefile.local`, update its `install-local` rule from the template while keeping your local settings.

This will:

- install build dependencies from `package-lock.json`
- build the app
- pack the npm package
- install it under the configured release root
- update the configured `current` symlink
- write or update the configured user systemd unit
- reload and restart the configured user service

Useful follow-up commands:

```bash
make status
make logs
make start-installed
make deploy-paths
```

### Development

Select the repository's Node version:

```bash
nvm install
nvm use
```

CI and publishing use the same version from `.nvmrc`.

Run in two separate terminals:

```bash
# Terminal 1 — server with hot-reload
make dev-server

# Terminal 2 — Vite dev server (proxies WebSocket to the server)
make dev-client
```

For repeatable UI screenshots, run `npm run shot` after building. See [UX screenshots](tools/manual-test/ux-shots/README.md) for mobile captures, scripted model responses, and interactive conversations.

The SvelteKit 3 client uses scoped Runed overrides for Bits UI and svelte-toolbelt. Remove them when both upstream packages accept a Kit 3-compatible Runed release. See [Bits UI’s compatibility issue](https://github.com/huntabyte/bits-ui/issues/2243).

The pinned Node version includes npm 11.21.3, which applies root overrides across workspace links. Refresh the overrides with:

```bash
npm update bits-ui svelte-toolbelt --workspace=client --package-lock-only
```

Before starting a new release, ask Manager to [check and run pending migrations](docs/shipped/migrations.md). The standalone `pimote-migrate` command ships with the package. Add migrations as ordered steps in `migrations/cli.mjs`. Each step previews without writing, backs up originals on apply and detects remaining work from the data so interrupted runs can resume. The server never imports the runner.

`make validate-upgrade` builds the previous release (`pimote-v0.19.0`) from Git, runs the external migrations and checks the current build against its saved conversations, profiles, Git history and current conversation links. CI runs the same check. Use `UPGRADE_FROM=64bb636f2` to test the last pre-rename main build instead. The source commit must be present locally. Set `CHROME_PATH` to a Chromium executable or install a test browser with `PLAYWRIGHT_SKIP_BROWSER_GC=1 npx playwright-core install chromium --only-shell`.

On Linux with Bubblewrap and user namespaces, `make validate-upgrade-real` checks a copy of the current account’s profile, archive, report, download, App and history records, completion criteria and open Pi transcripts. After building, it mounts the inputs read-only with networking disabled and stops startup before profile cleanup and queue recovery. It checks history logs, not live Git repositories. Pause writes for a consistent snapshot. Both commands exit nonzero on differences.

Run `make help` for source-repo targets. For release steps, see the release skill at `.pi/skills/pimote-release/SKILL.md`.

## `@pimote/sdk`

Pimote's SDK exposes APIs for Pi session extensions and process-global Pimote extensions. See the [SDK guide](packages/sdk/README.md) for installation, examples, and API documentation.

## Status

Early development.

## License

MIT. See [LICENSE](LICENSE).
