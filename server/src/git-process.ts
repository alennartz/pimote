import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const GIT_SELECTORS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_SHALLOW_FILE',
  'GIT_QUARANTINE_PATH',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
]);

function folderGitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of Object.keys(env)) {
    if (GIT_SELECTORS.has(key) || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
  }
  return env;
}

/** Use the checkout at cwd, not paths inherited from the Git process that launched Pimote. */
export async function runFolderGit(cwd: string, args: Array<string>, timeout = 2000): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, env: folderGitEnvironment(), encoding: 'utf8', timeout });
  return stdout;
}

export interface RecorderGitOptions {
  readonly gitDir?: string;
  readonly workTree?: string;
  readonly indexFile?: string;
  readonly objectDirectory?: string;
  readonly input?: Buffer;
}

export class RecorderGitError extends Error {
  constructor(
    readonly exitCode: number | null,
    readonly signal: NodeJS.Signals | null,
    readonly stderr: string,
  ) {
    super(`Git failed (${signal ?? exitCode}): ${stderr}`);
  }
}

/** Run Git plumbing with only the caller's trusted checkout and storage locators. */
export async function runRecorderGit(cwd: string, args: Array<string>, options: RecorderGitOptions = {}): Promise<Buffer> {
  const env = folderGitEnvironment();
  env.LC_ALL = 'C';
  if (options.gitDir !== undefined) {
    env.GIT_DIR = options.gitDir;
  }
  if (options.workTree !== undefined) {
    env.GIT_WORK_TREE = options.workTree;
  }
  if (options.indexFile !== undefined) {
    env.GIT_INDEX_FILE = options.indexFile;
  }
  if (options.objectDirectory !== undefined) {
    env.GIT_OBJECT_DIRECTORY = options.objectDirectory;
  }

  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 120_000 });
    const stdout: Array<Buffer> = [];
    const stderr: Array<Buffer> = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout));
      } else {
        reject(new RecorderGitError(code, signal, Buffer.concat(stderr).toString('utf8')));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input);
  });
}

/** Optional metadata is unavailable when Git fails or produces no output. */
export async function readFolderGit(cwd: string, args: Array<string>): Promise<string | null> {
  try {
    return (await runFolderGit(cwd, args)).trim() || null;
  } catch {
    return null;
  }
}
