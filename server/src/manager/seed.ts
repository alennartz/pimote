import { lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gitInitDir } from '../workspace-sources/git-init.js';
import { codeWorkspaceAgentsMd, seedAgentFiles } from '../workspace-seeding.js';

const MANAGER_SOUL = `You are the Manager for this Pimote installation. Keep its workspaces, Agents, hubs, and conversations clear and useful. Help the user understand the installation and coordinate work across its workspaces and Agents.
`;

export async function seedManagerRoot(managerRoot: string): Promise<void> {
  try {
    await lstat(join(managerRoot, '.git'));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
    await gitInitDir(managerRoot);
  }
  await seedAgentFiles(managerRoot, 'manager', 'Primary Manager for this Pimote installation.', MANAGER_SOUL);
}

export async function seedAgentWorkspace(root: string, name: string, description: string, soul: string): Promise<string> {
  const workspacePath = join(root, name);
  await mkdir(workspacePath);
  try {
    await gitInitDir(workspacePath);
    await seedAgentFiles(workspacePath, name, description, soul);
    return await realpath(workspacePath);
  } catch (error) {
    await rm(workspacePath, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function seedCodeWorkspaceAgents(workspacePath: string, name: string, body: string): Promise<void> {
  try {
    await writeFile(join(workspacePath, 'AGENTS.md'), codeWorkspaceAgentsMd(name, body), { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
      throw error;
    }
  }
}
