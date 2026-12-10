import { realpath } from 'node:fs/promises';
import type { WorkspaceRegistry } from './workspace-registry.js';
import type { TaskWorkspaces } from './task-workspaces.js';
import type { RepoIndex } from './repo-index.js';

export async function prepareExternalWorkspace(
  workspacePath: string,
  workspaces?: Pick<WorkspaceRegistry, 'listLazy'>,
  repos?: Pick<RepoIndex, 'runOpenHooks'>,
  tasks?: Pick<TaskWorkspaces, 'getByPath'>,
): Promise<void> {
  if (tasks?.getByPath(workspacePath)) {
    return;
  }
  if (!(await workspaces?.listLazy())?.some((workspace) => workspace.path === workspacePath)) {
    throw new Error('Choose a workspace from the Pimote workspace list');
  }
  await repos?.runOpenHooks(workspacePath);
  if ((await realpath(workspacePath)) !== workspacePath) {
    throw new Error('Choose a workspace with a canonical path');
  }
}
