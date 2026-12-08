import type { GitScope } from '../../shared/dist/index.js';
import type { FolderRegistry } from './folder-registry.js';
import { runFolderGit } from './git-process.js';

async function checkoutHead(cwd: string): Promise<GitScope> {
  try {
    await runFolderGit(cwd, ['symbolic-ref', '-q', 'HEAD']);
    return 'checkout';
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 1) {
      return 'unavailable';
    }
    try {
      await runFolderGit(cwd, ['rev-parse', '--verify', 'HEAD']);
      return 'detached';
    } catch {
      return 'unavailable';
    }
  }
}

export async function getGitScope(cwd: string, folders?: Pick<FolderRegistry, 'readHistoryFolder'>): Promise<GitScope> {
  const { discoverCheckouts, resolveCwdCheckout } = await import('./session-change-history/git.js');
  const checkout = await resolveCwdCheckout(cwd);
  if (checkout.kind === 'found') {
    return checkoutHead(cwd);
  }
  if (checkout.kind === 'unavailable') {
    return 'unavailable';
  }
  if (!folders) {
    return 'none';
  }
  const scope = await discoverCheckouts(cwd, folders);
  return scope.kind === 'found' ? 'hub' : scope.kind;
}
