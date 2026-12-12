import { readWorkspaceGit } from './git-process.js';
export { getGitScope } from './git-scope.js';

/** Resolve the current git branch for a directory. Returns null if not a git repo or detached.
 *  Async (non-blocking): callers must not run this on the event loop synchronously. */
export async function getGitBranch(cwd: string): Promise<string | null> {
  // Best signal for the checked-out branch (works with linked worktrees).
  const current = await readWorkspaceGit(cwd, ['branch', '--show-current']);
  if (current) {
    return current;
  }

  // Fallback for older Git versions / unusual setups.
  const abbrevRef = await readWorkspaceGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!abbrevRef || abbrevRef === 'HEAD') {
    return null;
  }
  return abbrevRef;
}
