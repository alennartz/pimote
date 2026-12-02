import { runFolderGit } from '../git-process.js';

export async function gitInitDir(dir: string): Promise<void> {
  await runFolderGit(dir, ['init']);
}
