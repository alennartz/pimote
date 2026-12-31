import { realpath } from 'node:fs/promises';
import type { PimoteSessionManager } from './session-manager.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import type { TaskWorkspaces } from './task-workspaces.js';
import type { RepoIndex } from './repo-index.js';

export async function prepareExternalWorkspace(
  workspacePath: string,
  workspaces?: Pick<WorkspaceRegistry, 'listLazy'>,
  repos?: Pick<RepoIndex, 'runOpenHooks'>,
  tasks?: Pick<TaskWorkspaces, 'getByPath'>,
  sessions?: Partial<Pick<PimoteSessionManager, 'agentFolder'>>,
): Promise<void> {
  if (!tasks?.getByPath(workspacePath)) {
    if (!(await workspaces?.listLazy())?.some((workspace) => workspace.path === workspacePath)) {
      throw new Error('Choose a workspace from the Pimote workspace list');
    }
    await repos?.runOpenHooks(workspacePath);
    if ((await realpath(workspacePath)) !== workspacePath) {
      throw new Error('Choose a workspace with a canonical path');
    }
  }
  if (await sessions?.agentFolder?.(workspacePath)) {
    throw new Error('Agent workspaces have one pinned conversation');
  }
}
