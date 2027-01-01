# Extending Pimote

Pimote has two extension points. Choose the one that matches what your extension needs to reach:

| Surface          | Runs in                   | Reach                                                                                                | Entry point                                     |
| ---------------- | ------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Pi extension     | A Pi session runtime      | One conversation: its UI, its activity, its subagents                                                | `@pimote/sdk/panels`, `/activity`, `/subagents` |
| Pimote extension | The Pimote server process | Workspace discovery, global Settings files, themes, Pi conversation archives, and external harnesses | `@pimote/sdk/pimote`, `/workspaces`             |

A Pi extension uses pi's `ExtensionAPI`, so it also runs in a plain pi terminal. Pimote answers when it is present and declines when it is not. A Pimote extension factory has no Pi counterpart and runs outside any conversation.

Both forms can ship in one module. A module listed in both `pi.extensions` and `pimote.extensions` runs twice, in two independent hosts with separate lifecycles.

## Module map

| Module                   | Surfaces                                                                | Guide                                                                                                |
| ------------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `@pimote/sdk/panels`     | Card data for the web client panel                                      | [panels.md](panels.md)                                                                               |
| `@pimote/sdk/activity`   | The background-work veto for Pimote's idle reaper                       | [activity.md](activity.md)                                                                           |
| `@pimote/sdk/workspaces` | Workspace source types                                                  | [workspaces.md](workspaces.md)                                                                       |
| `@pimote/sdk/subagents`  | Subagent views, controls, subagent boards and presenters                | [subagents.md](subagents.md)                                                                         |
| `@pimote/sdk/pimote`     | The process-global extension factory context and external harness types | [authoring.md](authoring.md), [themes.md](themes.md), [external-harnesses.md](external-harnesses.md) |
| `@pimote/sdk`            | All SDK functions and types                                             | —                                                                                                    |

`@pimote/sdk/workspaces` is type-only. Sources can nest repositories, Agent homes and hubs under navigation folders. Pimote materializes promised hubs on first open.

## Install

```bash
npm install @pimote/sdk
```

`@earendil-works/pi-coding-agent` is an optional peer dependency. Every pi extension already has it. The SDK imports it for types only, so the package carries no runtime dependency on pi.

Pimote resolves `@pimote/sdk` and its subpaths to its own installation, so an extension loaded by Pimote does not need its own copy.

See [Panels → Detect Pimote](panels.md#detect-pimote) for a complete Pi extension that publishes a card.

## Question results in the transcript

A tool can save a `QuestionTranscript` in its result at `details.question`. Pimote renders it inline in the web transcript, including after the conversation reopens.

To collect the outcome from Pimote, pass `QuestionSelectOptions` to `ctx.ui.select`. Set `collectVotes: true` and use `onQuestionResult` to capture the outcome before the select promise resolves. The callback does not change the text returned by `select`. The outcome keeps notes separate from answers and identifies preset answers by their zero-based `optionIndex`. If another UI host ignores the callback, the tool can still use the normal select result.

## EventBus channels

Pimote talks to Pi extensions over pi's EventBus. The SDK wraps most channels in a function. These are the channels themselves, so a non-TypeScript consumer can speak them directly.

| Channel                     | Direction           | Payload                                                             | Wrapped by             |
| --------------------------- | ------------------- | ------------------------------------------------------------------- | ---------------------- |
| `pimote:detect:request`     | Extension to Pimote | `{}`                                                                | `detect()`             |
| `pimote:detect:response`    | Pimote to extension | `{detected: true}`                                                  | `detect()`             |
| `pimote:panels`             | Extension to Pimote | `{type: 'cards', namespace, cards}` or `{type: 'clear', namespace}` | `PanelHandle`          |
| `pimote:panels:sync`        | Pimote to extension | `{reason: 'claim' \| 'reset'}`                                      | None. Listen directly. |
| `pimote:activity:request`   | Pimote to extension | `{}`                                                                | `askActivity()`        |
| `pimote:activity:response`  | Extension to Pimote | `{active: boolean}`                                                 | `answerActivity()`     |
| `pimote:subagents:request`  | Pimote to extension | `{}`                                                                | `discoverProvider()`   |
| `pimote:subagents:response` | Extension to Pimote | `{provider}`                                                        | `registerProvider()`   |
| `pimote:navigate`           | Extension to Pimote | `{url}`                                                             | None. Emit directly.   |

`pimote:navigate` asks the browser to open a URL. Static-host paths such as `/s/<slug>/` open in a new tab on desktop and in the current tab on mobile. A desktop popup blocker can suppress the new tab. Pimote forwards the request only for the conversation the reader is viewing. Emit a path on the Pimote origin.

Each channel belongs to one Pi session. Messages never cross conversations.

## Breaking changes

Use `context.conversations` for harness registration and extension paths. Subscribe to `conversation_archived` with a `PimoteConversationArchivedHandler`. Subagent providers report `conversationId` and `conversationName`, use `oldConversationId` and `newConversationId` on runtime replacement, and guard stops with `expectedConversationId`. A lease still exposes the native Pi `session` and its `sessionId` and `sessionFile`.

### 0.18.0 (0.x breaking)

Import `WorkspaceSource` from `@pimote/sdk/workspaces` and register it with `context.workspaces.registerSource(source)`. Use `onWorkspaceOpen(workspacePath)` for provisioning. Navigation directories are `FolderSourceEntry` objects with `kind: 'folder'`. Repository and hub entries keep `kind: 'repo'` and `kind: 'hub'`.

### 0.15.0 (0.x breaking)

The SDK exposes two independent hosts:

- `@pimote/sdk/pimote` runs process-global Pimote extensions for workspace sources and Settings files.
- `@pimote/sdk` and its `panels` and `activity` modules run inside Pi sessions through EventBus bridges.

Workspace creation is a Pimote core operation. External creation registration was removed. Register sources inside a default `PimoteExtension` factory instead of exporting source arrays. Pi package manifests can list separate `pi.extensions` and `pimote.extensions` entries; Pimote loads only the latter from user scope.

## Versioning

The SDK follows the Pimote version. A breaking change ships with a major or a pre-1.0 minor bump and a note in [Breaking changes](#breaking-changes). Read that section before you upgrade across a minor version in the 0.x range.
