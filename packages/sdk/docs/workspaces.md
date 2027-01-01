# Workspace sources

A workspace source adds repositories, hubs and Agent homes to Pimote's discovery results, even outside the configured scan roots. Folders organize those workspaces for navigation. A coding conversation opens in a workspace, never in a folder.

Register the source in a [Pimote extension](authoring.md). This example lists an Agent home and a repository, and promises a primary hub that shares the repository:

```ts
import type { PimoteExtension } from '@pimote/sdk/pimote';
import type { WorkspaceSource } from '@pimote/sdk/workspaces';

const api = '/srv/apps/api';
const source: WorkspaceSource = {
  id: 'platform',
  async list() {
    return [
      { kind: 'agent', path: '/srv/agents/ada', tags: ['support'] },
      {
        kind: 'folder',
        path: '/srv/apps',
        children: [{ kind: 'repo', path: api, name: 'api', branch: null, dirty: false, ahead: 0, behind: 0 }],
      },
      { kind: 'hub', path: '/srv/platform', name: 'platform', memberPaths: [api] },
    ];
  },
};

const extension: PimoteExtension = (context) => context.workspaces.registerSource(source);
export default extension;
```

## Contract

```ts
interface WorkspaceSource {
  readonly id: string;
  list(): Promise<SourceEntry[]>;
  onWorkspaceOpen?(workspacePath: string): Promise<void>;
}
```

- `id` is a non-empty string that identifies the source in diagnostics.
- `list` returns the current entries without changing anything on disk. Pimote logs a warning if it throws and serves the remaining sources and filesystem results.
- `onWorkspaceOpen` is optional. Use it to provision a missing repository or perform other work before a primary workspace opens. A thrown error aborts the open and shows the message to the user.

## Entries

Return repositories, hubs and Agent homes directly or nest them under folders:

```ts
type SourceEntry = RepoSourceEntry | HubSourceEntry | AgentSourceEntry | FolderSourceEntry;

interface AgentSourceEntry {
  kind: 'agent';
  path: string;
  tags?: string[];
}

interface RepoSourceEntry extends RepoInfo {
  kind: 'repo';
}

interface HubSourceEntry {
  kind: 'hub';
  path: string;
  name: string;
  memberPaths: string[];
  tags?: string[];
}

interface FolderSourceEntry {
  kind: 'folder';
  path: string;
  children: SourceEntry[];
}
```

Use normalized absolute paths. A workspace's canonical path identifies it across conversations, curation and hub membership. For a missing repository or hub, supply the path where it will be created. Pimote excludes paths such as the manager root. If several sources list the same hub, the first wins.

Use `kind: 'agent'` for an existing Agent home. Pimote skips the entry unless the directory contains a regular `SOUL.md`. A repository listed with `kind: 'repo'` and a regular `SOUL.md` also appears as an Agent home. `AGENTS.md` does not affect classification.

Workspace rows use `nature: WorkspaceNature`. An Agent home has `nature: 'agent'` and cannot own hub members. Its optional `agent?: AgentInfo` comes from `.pimote/agent.json`. The display name defaults to the directory basename.

```ts
type WorkspaceNature = 'code' | 'agent';

interface AgentInfo {
  name?: string;
  description?: string;
}
```

### Navigation folders

Each folder represents a directory, not a display group. Each child must sit directly below its parent. Include a folder for every intervening directory. Pimote skips misplaced children and drops folders with no remaining workspace descendants.

The directories need not exist at listing time. A source cannot grant creation rights: the dashboard offers a directory for workspace creation only if the filesystem scan independently qualifies it.

### Promised hubs

If the hub directory is absent on first open, Pimote creates it and any missing parents before calling the open hooks. Each member gets an absolute symlink named after its directory. Use distinct member names and paths outside the hub. Members may themselves be promised workspaces: a link starts working when its target appears.

Pimote initializes Git and makes an initial commit containing `AGENTS.md`, `.gitignore` and `.pimote-hub.json`. The tracked manifest records each member's source path **relative to the primary hub**. For example, `/srv/platform` records `../apps/api`. The links stay untracked. The primary hub shares all members; a task workspace can isolate repository members in dedicated checkouts.

The source promises the initial layout. Once the hub exists, Pimote reads its actual membership. Changing `memberPaths` does not rewrite an existing hub.

## RepoInfo

```ts
interface RepoInfo {
  path: string;
  name: string;
  branch: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  worktreePath?: string;
  lastActivity?: number;
  missing?: boolean;
  tags?: string[];
}
```

| Field                                | Meaning                                                                                                     |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `branch`, `dirty`, `ahead`, `behind` | Pimote probes Git status for existing repositories and replaces the supplied values.                        |
| `tags`, `lastActivity`               | Pimote merges these into a scanned row. `lastActivity` is Unix time in milliseconds.                        |
| `missing`                            | Pimote marks absent paths missing. Supplying `true` for an existing repository suppresses its status probe. |
| `worktreePath`                       | The nested checkout whose Git facts are shown for an isolated member. `path` stays the source repository.   |

Users can see source tags but cannot remove them. Favorites and archive state belong to the user, not the source.

## Open hooks

Pimote awaits every source's `onWorkspaceOpen` in registration order, including when a different source listed the workspace. The first throw stops the open. Filter by path and make the hook safe to repeat: it runs for existing paths as well as missing ones, including when Manager calls `pimote_touch_workspace` without starting a conversation. A touch can succeed even if the path stays absent.

```ts
async onWorkspaceOpen(workspacePath) {
  if (workspacePath !== api) return;
  await cloneApiIfMissing(workspacePath);
}
```

When provisioning a repository, create any missing parent directories in the hook. Pimote manages task workspaces separately and does not call source hooks to provision task checkouts.

## Freshness

Pimote caches the listing for 30 seconds. A stale read serves cached rows during a background refresh. Changed rows reach connected clients. A cold read waits for `list`, so bound any network requests it makes.

## Exports

`@pimote/sdk/workspaces` exports types only: `WorkspaceSource`, `SourceEntry`, `RepoSourceEntry`, `HubSourceEntry`, `AgentSourceEntry`, `FolderSourceEntry`, `WorkspaceNature`, `AgentInfo` and `RepoInfo`. They are also available from `@pimote/sdk`.
