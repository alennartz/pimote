import type { WorkspaceSource as RootWorkspaceSource } from '@pimote/sdk';
import type { PimoteExtension } from '@pimote/sdk/pimote';
import type { FolderSourceEntry, HubSourceEntry, RepoInfo, RepoSourceEntry, SourceEntry, WorkspaceSource } from '@pimote/sdk/workspaces';

const api: RepoInfo = { path: '/srv/apps/api', name: 'api', branch: 'main', dirty: false, ahead: 0, behind: 0 };
const repository: RepoSourceEntry = { ...api, kind: 'repo' };
const hub: HubSourceEntry = { kind: 'hub', path: '/srv/platform', name: 'platform', memberPaths: [api.path] };
const apps: FolderSourceEntry = { kind: 'folder', path: '/srv/apps', children: [repository] };

export function registerWorkspaces(provision: (path: string) => Promise<void>): PimoteExtension {
  const source: WorkspaceSource = {
    id: 'platform',
    async list(): Promise<Array<SourceEntry>> {
      return [{ kind: 'folder', path: '/srv', children: [apps, hub] }];
    },
    async onWorkspaceOpen(workspacePath) {
      if (workspacePath === api.path) {
        await provision(workspacePath);
      }
    },
  };
  return (context) => context.workspaces.registerSource(source);
}

export function openWorkspace(source: RootWorkspaceSource, path: string): Promise<void> | undefined {
  return source.onWorkspaceOpen?.(path);
}
