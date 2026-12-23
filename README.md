# Pimote

[![npm](https://img.shields.io/npm/v/%40pimote%2Fpimote?style=flat-square)](https://www.npmjs.com/package/@pimote/pimote)
[![license](https://img.shields.io/npm/l/%40pimote%2Fpimote?style=flat-square)](LICENSE)
[![node](https://img.shields.io/node/v/%40pimote%2Fpimote?style=flat-square)](https://www.npmjs.com/package/@pimote/pimote)
[![publish app](https://github.com/alennartz/pimote/actions/workflows/publish-pimote.yml/badge.svg)](https://github.com/alennartz/pimote/actions/workflows/publish-pimote.yml)
[![sdk](https://img.shields.io/npm/v/%40pimote%2Fsdk?style=flat-square&label=%40pimote%2Fsdk)](https://www.npmjs.com/package/@pimote/sdk)

A full-featured web client for [Pi](https://github.com/earendil-works/pi). Use your coding agent from your phone, tablet, or any browser — with multi-session management, real-time streaming, and push notifications.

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

Using pi through SSH on a phone doesn't work well — you can't scroll while the agent is working, and taking over sessions between devices means hunting for PIDs. Pimote gives you a dedicated UI that solves these problems and enables multi-session management across projects.

## Architecture

```
Phone/Browser ←→ Pimote Server
                      ↕
                AgentSession (pi SDK)
```

Pimote is published as the app package `@pimote/pimote` at the repo root, backed by an npm workspace monorepo:

| Package              | Path            | Description                                                                 |
| -------------------- | --------------- | --------------------------------------------------------------------------- |
| **`@pimote/pimote`** | `./`            | Publishable app package and `pimote` CLI                                    |
| **`@pimote/server`** | `server/`       | Node.js HTTP + WebSocket server hosting pi sessions                         |
| **client**           | `client/`       | SvelteKit PWA (Svelte 5, Tailwind CSS, shadcn-svelte)                       |
| **`@pimote/sdk`**    | `packages/sdk/` | Extensibility SDK: Pi session bridges plus the global Pimote extension host |

The `shared/` directory holds TypeScript types for the WebSocket wire protocol shared between server and client — it's a tsc-only project, not a published package. The voice-mode pi extension lives at `server/src/voice/` and is loaded into each session only when voice is configured (see [Voice mode](#voice-mode)). The static-host and file-download extensions deliver content to the browser. Open global Settings from the left pane on desktop or the Home toolbar on mobile.

The [Wear OS app](mobile/android/README.md#wear-os) lets you answer questions, reply and archive completed sessions from your watch. It inherits the server and profile from the Android phone app, then connects directly to Pimote.

[Pimote for Android](mobile/android/README.md) loads the web client from each saved server, receives native alerts with an **Open on watch** action and runs voice calls through Jetpack Telecom. Its [Android Auto calling surface](mobile/android/README.md#android-auto) supports spoken session and workspace search, redial, and the Manager. **Drive** on the phone lets you choose a session or workspace and start a hands-free call with or without Android Auto. The Kotlin app is an independent Gradle project with Docker builds (`make android-test` / `make android-build`); it mirrors its subset of the WebSocket protocol by hand.

### Server

Node.js process that embeds pi `AgentSession` instances directly via the SDK. Manages session lifecycles, discovers your workspaces (sparse scan of the configured roots) and curates them, brokers WebSocket connections, buffers events for reconnect replay, bridges extension UI calls, detects conflicting processes, hosts the persisted manager persona, and delivers push notifications.

### Client

Installable PWA (Svelte 5, Tailwind CSS, shadcn-svelte) with real-time streaming, a cross-workspace session queue, a searchable workspace tree and Manager composer, extension UI, push notifications, and a desktop session header with total cost and Git changes. The desktop composer includes model, thinking and context controls. Assistant responses also show their own cost breakdowns. Settings → User → Appearance previews paired interface, editor, and terminal themes before saving a choice across devices with the same Pimote username. Works on phone and desktop.

## Pi documentation

Pimote embeds Pi's coding-agent SDK. For Pi-specific configuration, agent instructions, skills, extensions, and tools, see the [Pi documentation](https://github.com/earendil-works/pi/tree/main/packages/coding-agent/docs) or [Pi source repository](https://github.com/earendil-works/pi). This README covers Pimote-specific setup, configuration, workspace behavior, and UI workflows.

## Usage

### Workspaces and the Manager

On mobile, Home shows the workspace tree. On desktop, the workspace tree is in the left pane and the [work queue](docs/shipped/sessions.md#session-rotation) floats beside the composer. Press **/** to search workspaces, tasks, sessions, first messages, and Apps. Select a result with the arrow keys and **Enter**. Use **Collapse navigation** to switch to the icon rail and **Expand navigation** to show the tree again. Drag either pane’s inner edge to resize it.

On desktop, the main area starts with a Manager draft. Choose the Pimote logo to return to it. On mobile, tap **Ask Manager** on Home. Nothing is created on the server until you send.

Workspaces come from configured scan roots and sources registered by global Pimote extensions. The workspace tree lists repositories, hubs, personas, and teams. When creating a workspace or hub, use **Create in** to select a scan root or a [navigation folder](docs/shipped/workspaces.md#choosing-a-creation-location). You can manage hub members and favorite or archive workspaces. Expand a row to start or resume a session there.

Choose **New task** to start an isolated [task workspace](docs/shipped/tasks.md). From anywhere, **Mod+K** searches workspaces before sessions. Select a workspace and press **Enter** for a new session in that checkout or **→** for actions such as **New task** or **Stack task**.

The manager persona can help manage workspaces, hubs, sessions, and themes. See the [workspace model](docs/shipped/workspaces.md) and [recipes](docs/shipped/recipes.md). Disbanding a hub deletes its directory. Back up hub history and ignored checkout files first. Review [Hubs](docs/shipped/hubs.md) before you change or disband a hub.

### Sessions

Each conversation with pi is a **session**, tied to a workspace. You can:

- **[Work through open sessions](docs/shipped/sessions.md#session-rotation)** across workspaces — review completed work, unblock waiting agents, then return to drafts
- **Resume existing sessions** — the session list shows all past conversations with creation date, message count, and a preview of the first message
- **Rename sessions** for easier identification
- **Archive sessions** to hide them from the default list without deleting them (toggle "show archived" to see them again); archiving closes the live session for all observers, and unarchiving does not reopen it
- **Resume an archived session** through the manager by its session ID; the operation reopens the original record and never creates a replacement
- **Delete sessions** permanently
- **Redo from a message** to move the active branch within the same session; abandoned continuations remain available in the branch explorer
- **Fork from a message** to create a new session without changing the original history. Forking from a user message restores its prompt to the composer. Forking from an assistant message keeps that response in the new session.
- **Start fresh** with a new session in the same project at any time
- **Review session changes in the web client** from the changed-file count in the chat header. Saved and archived sessions also offer **View session changes** without reopening the session.

When my-pi's subagents extension runs, use [Team boards](docs/shipped/sessions.md#team-boards) to follow assignments and post to any team without opening individual chats. You can also inspect the hierarchy and open a child as an interactive view of the existing runtime. Child views stay outside root session tabs, archives, and workspace counts. Managed child turns can contribute to the root history and, for an outside Git checkout, a separate history. They do not require an open child view. See [Sessions](docs/shipped/sessions.md#session-changes) for capture scope and limits.

Use [Session actions](docs/shipped/sessions.md#session-actions) (…) in the chat header for outputs and session details. Change run settings in the desktop composer or in **Session actions** on mobile. Choose **Team board** → **Agents** for the full subagent tree.

Unarchived session state persists across browser restarts — reopening Pimote restores your open sessions and reconnects automatically. Archived sessions leave the restore set; the dashboard unarchives them, then opens them explicitly, while the manager can resume the original record by session ID.

### Conversation

Once in a session, you can:

- **Send prompts** with text and pasted/attached images
- **Run shell commands directly** with a leading `!` (for example, `!git status`); use `!!` to show the result without adding it to the agent's context. Commands stream output in their own conversation item and can be cancelled independently of an agent turn.
- **Steer** the agent while it's working — messages queue and deliver when the agent is ready
- **Abort** a running agent turn
- **Switch models** and **thinking levels** on the fly
- See **session context usage** and Pi's complete-session cost breakdown in the desktop status bar or mobile usage chip
- See each **assistant response's cost breakdown**, including matching tool-result usage, in the transcript
- Costs use Pi's configured model prices, not provider invoice totals
- **Compact** the conversation to manage context window usage (also supports auto-compaction)
- Use **slash commands** — type `/` to get autocomplete for skills, extension commands, and prompt templates
- **Reference files with `@`** — type `@` to get TUI-style path autocomplete (backed by `fd`); the literal `@path` is sent through to the agent, which reads the file with its own tools (no server-side inlining)
- **Log in to model providers** with `/login` — an interactive dialog adds OAuth subscription providers (Claude Pro/Max, ChatGPT, GitHub Copilot) remotely, without SSHing into the server or hand-editing `auth.json` (API-key and custom providers are still configured manually)
- Open the **branch explorer** with `/tree` to browse branches, expand collapsed message runs, search visible messages or all conversation text, edit labels, and resume from a selected message
- Use **Redo from here** for one-click navigation without compaction, or open **Redo with compaction…** to use pi's default summarizer or enter custom instructions
- **Listen** to responses via per-message text-to-speech
- **Download files** when the agent offers one — approve the native browser download from the toast or the session's Downloads inbox

### Extensions

Pimote bridges selected Pi UI APIs over WebSocket:

- **Dialogs** — select, confirm, text input, and a multi-line editor
- **Status and widgets** — status entries, notifications, and text widgets
- **Title and editor text** — extension-provided titles and composer text

Custom UI components are not supported, and several terminal-specific methods are ignored. Pi extensions that depend on those features need adaptation.

The Pimote SDK also supports structured cards in **Session actions** → **Outputs**. See the [panels guide](packages/sdk/docs/panels.md).

Pimote registers Pi's `codemode`, `tool_search`, and MCP extensions in every session. Their activation follows Pi's settings and MCP configuration: `defaultTools` controls `codemode` and `tool_search`, while MCP servers come from `~/.pi/agent/mcp.json` or a project's `.pi/mcp.json`. MCP tool exposure follows Pi's `codemode`, `deferred`, `direct`, and `hidden` modes. Each Pimote session owns its MCP connections, including any stdio server processes. See the [Pi MCP](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md), [tool settings](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/settings.md#tools), and [codemode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md) documentation for configuration and behavior.

Agents can [use Markdown in chat](docs/shipped/markdown.md) to show data, diagrams and patches or let readers explore scenarios and send structured replies.

The static-host and file-download extensions let agents publish reports and offer files to the browser. See [Delivering output to the browser](docs/shipped/delivery.md). Offers are session-scoped. On Android, choose a save location in the system file picker.

### Multi-Device and Conflict Handling

- **Shared sessions** — multiple clients can observe one live session, receive the same events, and send commands
- **[Catch me up](docs/shipped/sessions.md#catch-me-up)** — get a private recap of a conversation without interrupting the shared session
- **Voice calls** — one client holds the call for a session; a forced call transfer ends the call for the old holder without closing the session
- **External process conflict** — if a project has an external pi process running (e.g., from a terminal), Pimote detects it and offers to kill it and continue
- **Push notifications** — enable notifications to get alerted when a background session finishes working (useful when switching away from the browser); a file offer opens that session's Downloads inbox rather than downloading automatically

### Reconnect

The server buffers recent events per session. On reconnect, Pimote replays available events when possible and otherwise sends a snapshot. Accepted shell commands continue on the server and are reconciled on reconnect; a context-excluded `!!` result may be omitted by the existing context-only resync.

## Install from source

```bash
git clone https://github.com/alennartz/pimote.git
cd pimote
npm install
npm run build
npm start
```

## Configuration

Pimote reads its native config from `$XDG_CONFIG_HOME/pimote/config.json`, or `~/.config/pimote/config.json` by default. The first-run wizard creates this file. You can also edit it through Settings or directly. Ordinary file saves use last-write-wins without conflict detection. See [Settings and configuration](docs/shipped/settings.md) and [Themes](docs/shipped/themes.md).

Set `roots` to parent directories that contain your workspaces. See the [workspace model](docs/shipped/workspaces.md) for discovery rules. Global Pimote extensions live in `$XDG_CONFIG_HOME/pimote/extensions/` (default `~/.config/pimote/extensions/`). See [Authoring a Pimote extension](packages/sdk/docs/authoring.md).

Example config:

```json
{
  "roots": ["/home/you/projects", "/home/you/work"],
  "managerRoot": "/home/you/.local/state/pimote/manager",
  "port": 3000
}
```

### Server federation (experimental)

[Connect trusted Pimote servers](docs/shipped/federation.md) to browse workspaces, open sessions and advance through one rotation from a single client. Sessions still execute on their original machines. Federation is disabled unless `federation.json` exists beside `config.json` at startup. Peers authenticate with a pairing token. User authentication remains external.

### Native config reference

See [Settings and configuration](docs/shipped/settings.md) for the native
config fields, defaults, validation rules, and reload timing.

#### Voice mode

Voice mode is optional. When the `voice` section is absent from the config
(or its URLs are unset), the feature stays fully dormant: no voice extension
is loaded into sessions, no orchestrator is wired up, and the server behaves
exactly as it would without voice support.

To enable it, point pimote at an externally managed speechmux instance
(systemd, container, remote host — pimote does not spawn the sidecar):

```json
{
  "roots": ["/home/you/projects"],
  "defaultInterpreterModel": { "provider": "anthropic", "modelId": "claude-sonnet-4-5" },
  "voice": {
    "speechmuxSignalUrl": "wss://speechmux.example.com/signal",
    "speechmuxLlmWsUrl": "ws://127.0.0.1:6789"
  }
}
```

Both `voice.speechmuxSignalUrl` and `voice.speechmuxLlmWsUrl` are required to
enable voice. `defaultInterpreterModel` accepts either a
provider/model slug string such as `anthropic/claude-sonnet-4-5` or an object
with `provider` and `modelId` fields. The slug form carries an optional
thinking-level suffix, `provider/model:level` — for example
`genetec/gpt-6-luna:low` — with levels `off`, `minimal`, `low`, `medium`,
`high`, `xhigh`, and `max`; the interpreter applies it after the model switch.
This reference is optional and applies only to the Voice Interpreter. Direct
calls retain the session’s own model, tools and instructions.

Use the phone icon in the desktop sidebar or **Call** in the mobile work queue to coordinate
open sessions without interrupting their work. The interpreter is a dedicated
persona with orchestration tools, not a coding agent. It subscribes to the
caller’s work queue across connected servers during the call. See [Voice calls](docs/shipped/sessions.md#voice-calls).

On first use, Pimote seeds `$XDG_STATE_HOME/pimote/voice-interpreter/AGENTS.md`
(default `~/.local/state/pimote/voice-interpreter/AGENTS.md`) without replacing
an existing prompt. Each username’s conversation is saved separately under
that directory’s `sessions/`. Usernames are profile labels, not authentication;
protect the server and its state directory accordingly.

When `updateCheck` is enabled (the default), the server checks npm for a newer `@pimote/pimote` release using a six-hour cache. Connected clients receive an update notification with the release link; dismissing it leaves a persistent ambient marker so the notice can be revisited. Set `"updateCheck": false` to disable registry checks and update indicators.

VAPID keys for push notifications are auto-generated on first run and written back to the config file. Session metadata, push subscriptions, and workspace curation (favorites, archive state, and tags) live under `~/.local/state/pimote` (or `$XDG_STATE_HOME/pimote`). Hub membership comes from on-disk symlinks and Git-verified nested worktrees; the curation store keeps no hub list.

## Running

### Local installed deployment

Deployment targets are local. Copy the generic template, set local values, then run the targets:

```bash
cp Makefile.local.example Makefile.local
make deploy
```

This will:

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

For repeatable UI screenshots, run `npm run shot` after building. See [UX screenshots](tools/manual-test/ux-shots/README.md) for mobile captures, scripted model responses, and interactive sessions.

The SvelteKit 3 client uses scoped Runed overrides for Bits UI and svelte-toolbelt. Remove them when both upstream packages accept a Kit 3-compatible Runed release. See [Bits UI’s compatibility issue](https://github.com/huntabyte/bits-ui/issues/2243).

The pinned Node version includes npm 11.21.3, which applies root overrides across workspace links. Refresh the overrides with:

```bash
npm update bits-ui svelte-toolbelt --workspace=client --package-lock-only
```

Run `make help` for source-repo targets. For release steps, see the release skill at `.pi/skills/pimote-release/SKILL.md`.

## `@pimote/sdk`

Pimote's SDK exposes APIs for Pi session extensions and process-global Pimote extensions. See the [SDK guide](packages/sdk/README.md) for installation, examples, and API documentation.

## Status

Early development.

## License

MIT. See [LICENSE](LICENSE).
