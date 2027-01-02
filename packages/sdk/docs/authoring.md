# Authoring a Pimote extension

A Pimote extension is a process-global module. It can add workspace and work item sources, Settings files, themes, and external coding harnesses. It can also react when a Pi conversation is archived.

The factory runs outside any conversation. To extend a Pi session, use a Pi extension with `@pimote/sdk/panels`, `/activity`, or `/subagents`.

## Where modules load

The host reads one directory: `$XDG_CONFIG_HOME/pimote/extensions`, which defaults to `~/.config/pimote/extensions`. It reads the top level only. Each entry is a module file or a directory that holds an entry file.

A file loads when its extension is one of:

```text
.js  .mjs  .cjs  .ts  .mts  .cts
```

Other files are skipped without a diagnostic.

A directory loads through its `package.json` `main` field when present, and otherwise through the first `index` file it finds. A `main` that does not resolve produces a diagnostic and does not fall back to `index`. A directory with neither is skipped silently.

Modules load in this order:

1. Directory entries, sorted by name.
2. User-scope pi package entries, in the order of `packages` in pi's global settings.

A resolved path loads once. The first occurrence wins.

A missing extensions directory is not an error. The host still loads extensions from user-scope pi packages.

## Package entries

A pi package is a pi concept. See pi's [Pi Packages](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md) page for install, scope, and manifest discovery. Pimote reads one field from that manifest:

A package contributes Pimote extensions only through its `pimote.extensions` field, resolved against the installed package root:

```json
{
  "name": "my-pimote-tools",
  "pimote": {
    "extensions": ["./dist/extension.js"]
  }
}
```

These never load in this host:

- Project-scoped packages. Only user-scope packages contribute.
- `pi.extensions` entries. A module listed in both fields runs twice, in two independent hosts.
- A package whose manifest has no `pimote.extensions` field. The field is the only source of entries, and the host does not fall back to `main`.
- A configured package that is not installed. The host skips it silently.

A `pimote.extensions` value that is not an array of strings produces a diagnostic, and that package contributes nothing.

## Module shape

A module exports a factory as its default export:

```ts
import type { PimoteExtension } from '@pimote/sdk/pimote';

const extension: PimoteExtension = async (context) => {
  // Register everything here.
};

export default extension;
```

The factory receives the context and returns nothing or a promise. The host awaits a promise.

The host transpiles TypeScript and CommonJS at load, so ESM and CJS source both work. `@pimote/sdk` and its subpaths resolve to the running Pimote installation, so the extension never installs the SDK itself.

A default export that is not a function fails the entry.

## Factory context

Use the factory context to register contributions and event handlers or query conversation configuration:

| Member                                        | Contract                                                                                                       |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `workItems.registerSource(source)`            | Imports [work items](work-items.md) into the shared backlog and subscribes to changes.                         |
| `workspaces.registerSource(source)`           | Adds a [workspace source](workspaces.md). Throws `Invalid workspace source` on a bad shape.                    |
| `settings.registerFile(path)`                 | Adds a file to the global Settings catalog.                                                                    |
| `themes.registerFile(path)`                   | Adds a versioned read-only JSON theme file. See [themes.md](themes.md).                                        |
| `conversations.registerHarness(harness)`      | Adds an external coding harness. See [External harnesses](external-harnesses.md).                              |
| `conversations.additionalExtensionPaths(cwd)` | Resolves to `[]` for every working directory. Pimote adds no extension paths to Pi sessions.                   |
| `on('shutdown', handler)`                     | Runs a handler before the extension runtime stops. The host awaits it.                                         |
| `on('conversation_archived', handler)`        | Runs a handler after a saved Pi conversation is archived. See [Conversation archives](#conversation-archives). |

`workspaces.registerSource` requires a non-empty string `id` and a `list` function. If present, `onWorkspaceOpen` must be a function.

`registerFile` requires a non-empty string. The host expands a leading `~` to the home directory, resolves a relative path from the module that calls it, and keeps an absolute path as given. It does not check that the file exists. A missing file stays listed in the catalog and is created by the first successful save.

Both `on` calls accept a handler that returns nothing or a promise. Each call returns a function that removes the registration.

Extensions contribute to discovery. Pimote creates repositories, hubs and Agent homes. Teams are groups of participants, not workspace entries.

## Conversation archives

`context.on('conversation_archived', handler)` passes the absolute path to the saved Pi JSONL transcript. Pimote notifies after the archive succeeds, the live runtime closes, and the transcript is ready to read. Both the dashboard and manager tool can trigger it. Failed archives, repeated archives, unarchive, ordinary close, and idle reaping do not notify.

Archive handlers run independently. Pimote does not wait for them or retry them. The path is not a snapshot. A later resume or deletion can change what you read.

When reload or graceful shutdown starts to stop the extension runtime, no more archive handlers start there. If you need to finish work that has already started, track its promises and await them in your `shutdown` handler.

## Register before you return

Registrations count only while the factory runs. The host seals registration when the factory resolves. Later registration calls do nothing.

```ts
import type { PimoteExtension, PimoteExtensionContext } from '@pimote/sdk/pimote';

const extension: PimoteExtension = (context) => {
  context.settings.registerFile('./instructions.md'); // accepted
  void later(context); // every registration inside is dropped
};

async function later(context: PimoteExtensionContext) {
  await delay(1000);
  context.settings.registerFile('./late.md'); // silently dropped
}
```

Await any work needed for registration before you return. The read-only conversation query also works in event handlers.

## Failure isolation

Each module loads on its own. A factory that throws does not stop the others:

- Its registrations are dropped.
- The shutdown handlers it registered before the throw run.
- One diagnostic reaches the server log.
- Every other module loads as usual.

A valid module with one invalid registration fails the same way, because the throw ends its factory.

## Reload and shutdown

`/reload` in a Pi session reloads the host. This is the only trigger. A run in progress defers it.

Reload runs these steps in order:

1. Abort work item clients, then run every shutdown handler in registration order and await each one.
2. Discard the registrations.
3. Rediscover modules with a fresh transpile, so edited source takes effect.
4. Install the new registry, start the work item sources and replace the workspace sources.

A module that fails on reload does not block it. The previous registry stays in place until the new one installs.

A shutdown handler has no timeout. If it does not settle, reload or graceful shutdown waits.

Server shutdown runs the same handlers, in registration order, after the voice subsystem stops and before the conversations close.

## Diagnostics

Load failures and errors from archive or shutdown handlers reach the server log under `[pimote-extensions]`. No client view and no tool reports them. Read the server log when an extension seems absent.

Silent skips are deliberate: a non-module file, a directory without an entry, a missing extensions directory, and an uninstalled package all produce nothing.

## Full example

This extension lists one repository, adds a Settings file, and registers a shutdown hook. Replace `/srv/team/api` with the absolute path to an existing repository:

```ts
import type { PimoteExtension } from '@pimote/sdk/pimote';

const repoPath = '/srv/team/api';

export default (async (context) => {
  context.workspaces.registerSource({
    id: 'team-repos',
    async list() {
      return [{ kind: 'repo', path: repoPath, name: 'api', branch: 'main', dirty: false, ahead: 0, behind: 0 }];
    },
    async onWorkspaceOpen(workspacePath) {
      if (workspacePath === repoPath) console.info(`Opening ${repoPath}`);
    },
  });

  context.settings.registerFile('./team-instructions.md');
  context.on('shutdown', () => console.info('Team source stopped'));
}) satisfies PimoteExtension;
```

## Try it

1. Put the module in `$XDG_CONFIG_HOME/pimote/extensions/team.ts`.
2. Run Pimote, or `/reload` in a Pi session.
3. Search the dashboard for the repository it lists, or open the Settings tab and find the file.
4. If nothing appears, read the server log for a `[pimote-extensions]` diagnostic.

Test the source's `list` and `onWorkspaceOpen` functions directly. Use a running Pimote instance to check registration and discovery.
