import { runWorkspaceGit } from '../git-process.js';

export async function gitInitDir(dir: string): Promise<void> {
  await runWorkspaceGit(dir, ['init']);
}
