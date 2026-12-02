import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Use the checkout at cwd, not paths inherited from the Git process that launched Pimote. */
export async function runFolderGit(cwd: string, args: Array<string>, timeout = 2000): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[key];
  }
  const { stdout } = await execFileAsync('git', args, { cwd, env, encoding: 'utf8', timeout });
  return stdout;
}

/** Optional metadata is unavailable when Git fails or produces no output. */
export async function readFolderGit(cwd: string, args: Array<string>): Promise<string | null> {
  try {
    return (await runFolderGit(cwd, args)).trim() || null;
  } catch {
    return null;
  }
}
