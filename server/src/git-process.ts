import { execFile, spawn } from 'node:child_process';
import { promisify, TextDecoder } from 'node:util';

const execFileAsync = promisify(execFile);

// Git for Windows accepts /dev/null but rejects Node's Windows device path.
const devNull = '/dev/null';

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

function workspaceGitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' };
  for (const key of Object.keys(env)) {
    if (GIT_SELECTORS.has(key) || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
  }
  return env;
}

/** Use the checkout at cwd, not paths inherited from the Git process that launched Pimote. */
export async function runWorkspaceGit(cwd: string, args: Array<string>, timeout = 2000): Promise<string> {
  const env = workspaceGitEnvironment();
  if (args.includes('-z')) {
    const { stdout } = await execFileAsync('git', args, { cwd, env, encoding: 'buffer', timeout });
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout);
  }
  const { stdout } = await execFileAsync('git', args, { cwd, env, encoding: 'utf8', timeout });
  return stdout;
}

export interface RecorderGitOptions {
  readonly gitDir?: string;
  readonly workTree?: string;
  readonly indexFile?: string;
  readonly objectDirectory?: string;
  readonly input?: Buffer;
  readonly isolateEnvironment?: boolean;
  readonly disableHooks?: boolean;
  readonly rejectStderr?: boolean;
  readonly timeoutMs?: number;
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

async function collectRecorderGit(cwd: string, args: Array<string>, options: RecorderGitOptions, maxOutputBytes: number): Promise<{ output: Buffer; truncated: boolean }> {
  const env = workspaceGitEnvironment();
  if (options.isolateEnvironment) {
    for (const key of Object.keys(env)) {
      if (key.startsWith('GIT_')) {
        delete env[key];
      }
    }
    env.GIT_OPTIONAL_LOCKS = '0';
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = devNull;
    env.GIT_ATTR_NOSYSTEM = '1';
  }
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

  const config: Array<string> = ['-c', 'core.fsmonitor=false'];
  if (options.isolateEnvironment) {
    config.push('-c', `core.attributesFile=${devNull}`);
  }
  if (options.disableHooks) {
    config.push('-c', `core.hooksPath=${devNull}`);
  }

  return new Promise((resolve, reject) => {
    const child = spawn('git', [...config, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], timeout: options.timeoutMs ?? 120_000 });
    const stdout: Array<Buffer> = [];
    const stderr: Array<Buffer> = [];
    const collected = { bytes: 0, truncated: false };
    child.stdout.on('data', (chunk: Buffer) => {
      const remaining = Math.max(0, maxOutputBytes - collected.bytes);
      if (remaining < chunk.length) {
        collected.truncated = true;
      }
      if (remaining > 0) {
        const part = chunk.subarray(0, remaining);
        stdout.push(part);
        collected.bytes += part.length;
      }
    });
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      const diagnostics = Buffer.concat(stderr).toString('utf8');
      if (code === 0 && (!options.rejectStderr || diagnostics.length === 0)) {
        resolve({ output: Buffer.concat(stdout), truncated: collected.truncated });
      } else {
        reject(new RecorderGitError(code, signal, diagnostics));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input);
  });
}

/** Run Git plumbing with only the caller's trusted checkout and storage locators. */
export async function runRecorderGit(cwd: string, args: Array<string>, options: RecorderGitOptions = {}): Promise<Buffer> {
  return (await collectRecorderGit(cwd, args, options, Infinity)).output;
}

/** Drain Git output while retaining no more than the requested number of bytes. */
export async function runRecorderGitPreview(
  cwd: string,
  args: Array<string>,
  options: RecorderGitOptions,
  maxOutputBytes: number,
): Promise<{ output: Buffer; truncated: boolean }> {
  return collectRecorderGit(cwd, args, options, maxOutputBytes);
}

/** Optional metadata is unavailable when Git fails or produces no output. */
export async function readWorkspaceGit(cwd: string, args: Array<string>): Promise<string | null> {
  try {
    return (await runWorkspaceGit(cwd, args)).trim() || null;
  } catch {
    return null;
  }
}
