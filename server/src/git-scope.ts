import type { GitScope } from '../../shared/dist/index.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import { runWorkspaceGit } from './git-process.js';
import { discoverCheckouts, resolveCwdCheckout } from './conversation-change-history/git.js';

async function checkoutHead(cwd: string): Promise<GitScope> {
  try {
    await runWorkspaceGit(cwd, ['symbolic-ref', '-q', 'HEAD']);
    return 'checkout';
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 1) {
      return 'unavailable';
    }
    try {
      await runWorkspaceGit(cwd, ['rev-parse', '--verify', 'HEAD']);
      return 'detached';
    } catch {
      return 'unavailable';
    }
  }
}

export async function getGitScope(cwd: string, workspaces?: Pick<WorkspaceRegistry, 'readHistoryWorkspace'>): Promise<GitScope> {
  const checkout = await resolveCwdCheckout(cwd);
  if (checkout.kind === 'found') {
    return checkoutHead(cwd);
  }
  if (checkout.kind === 'unavailable') {
    return 'unavailable';
  }
  if (!workspaces) {
    return 'none';
  }
  const scope = await discoverCheckouts(cwd, workspaces, checkout);
  return scope.kind === 'found' ? 'hub' : scope.kind;
}
