import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gte, valid } from 'semver';

const run = promisify(execFile);
const limits = { timeout: 2500, maxBuffer: 64 * 1024, windowsHide: true };
type Capability = { status: 'available' | 'missing' | 'incompatible'; version?: string };
let cached: { until: number; result: Promise<Capability> } | undefined;

async function detect(): Promise<Capability> {
  try {
    const { stdout } = await run('agent-browser', ['--version'], limits);
    const version = valid(stdout.trim().replace(/^agent-browser\s+/, ''));
    if (!version) {
      return { status: 'incompatible' };
    }
    return { status: gte(version, '0.45.0') ? 'available' : 'incompatible', version };
  } catch (error) {
    return { status: error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'missing' : 'incompatible' };
  }
}

export function browserCapability(refresh = false): Promise<Capability> {
  if (refresh || !cached || cached.until < Date.now()) {
    cached = { until: Date.now() + 15_000, result: detect() };
  }
  return cached.result;
}

export function browserNamespace(conversationId: string): string {
  // Leave room for worktree-based session names in the Unix socket path.
  return `pi-${createHash('sha256').update(conversationId).digest('hex').slice(0, 16)}`;
}

/** Keep ordinary handles readable. Reserve __ for disambiguating nested,
 * long, and non-CLI-safe paths within the Unix socket path budget. */
export function browserSessionName(path: ReadonlyArray<string>): string {
  if (!path.length) {
    return 'root';
  }
  const [id] = path;
  if (path.length === 1 && id !== 'root' && !id.includes('__') && /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,29}$/.test(id)) {
    return id;
  }
  const suffix = createHash('sha256').update(JSON.stringify(path)).digest('hex').slice(0, 12);
  const label = path
    .join('-')
    .replaceAll(/[^a-zA-Z0-9_-]/g, '_')
    .slice(-16)
    .replace(/^-/, '_');
  return `${label}__${suffix}`;
}

export function browserEnv(namespace: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, AGENT_BROWSER_NAMESPACE: namespace };
  if (process.env.PIMOTE_SECURITY_KEY_ORIGIN) {
    const extension = fileURLToPath(new URL('../../browser-extension', import.meta.url));
    env.AGENT_BROWSER_EXTENSIONS = [base.AGENT_BROWSER_EXTENSIONS, extension].filter(Boolean).join(',');
  }
  return env;
}

export function isBrowserName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(value);
}

export async function listBrowsers(namespace: string): Promise<Array<string>> {
  if ((await browserCapability()).status !== 'available') {
    return [];
  }
  const { stdout } = await run('agent-browser', ['session', 'list', '--json'], { ...limits, env: browserEnv(namespace) });
  const response: unknown = JSON.parse(stdout);
  if (
    response &&
    typeof response === 'object' &&
    'data' in response &&
    response.data &&
    typeof response.data === 'object' &&
    'sessions' in response.data &&
    Array.isArray(response.data.sessions)
  ) {
    return response.data.sessions.filter(isBrowserName).sort();
  }
  throw new Error('Invalid agent-browser session list');
}
