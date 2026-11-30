import { spawn } from 'node:child_process';
import { on } from 'node:events';
import { access, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

import { gitInit, PIMOTE_BIN, REPO_ROOT } from '../lib/sandbox.mjs';

async function findMockProvider() {
  const hostAgentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
  const roots =
    process.env.MY_PI_PATH !== undefined ? [resolve(process.env.MY_PI_PATH)] : [join(REPO_ROOT, '..', 'my-pi'), join(hostAgentDir, 'git', 'github.com', 'alennartz', 'my-pi')];
  for (const root of roots) {
    const entry = join(root, 'extensions', 'mock-provider', 'index.ts');
    if ((await stat(entry).catch(() => undefined))?.isFile()) {
      return entry;
    }
  }
  throw new Error(`Missing extensions/mock-provider/index.ts in ${roots.join(' or ')}. Set MY_PI_PATH to your my-pi checkout.`);
}

function sandboxEnv(home) {
  return {
    HOME: home,
    PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    TMPDIR: join(home, 'tmp'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    PI_OFFLINE: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    AWS_EC2_METADATA_DISABLED: 'true',
    NODE_ENV: 'production',
  };
}

function launch(projectDir, env) {
  // A stale build must reject the flag rather than start an unauthenticated public listener.
  const child = spawn(process.execPath, [PIMOTE_BIN, 'start', '--loopback'], { cwd: projectDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-4000);
  });
  child.once('error', (error) => {
    diagnostics += error.message;
  });
  const closed = new Promise((resolve) => {
    child.once('close', resolve);
  });

  return {
    async url(signal) {
      const timeout = AbortSignal.timeout(30_000);
      const bootSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      for await (const [line] of on(lines, 'line', { signal: bootSignal, close: ['close'] })) {
        const match = /^\[pimote\] Server listening on (http:\/\/127\.0\.0\.1:\d+)$/u.exec(line);
        if (match) {
          return match[1];
        }
      }
      throw new Error(`Pimote failed to start on loopback. Run npm run build.\n${diagnostics.trim()}`);
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) {
        return closed;
      }
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      try {
        await closed;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** The caller owns close(). Aborting signal also closes a running sandbox. */
export async function startSandbox({ signal } = {}) {
  signal?.throwIfAborted();
  const extension = await findMockProvider();
  await access(join(REPO_ROOT, 'client', 'build', 'index.html')).catch(() => {
    throw new Error('Missing client/build/index.html. Run npm run build.');
  });
  const home = await mkdtemp(join(await realpath(tmpdir()), 'pimote-ux-shots-'));
  const env = sandboxEnv(home);
  const root = join(home, 'projects');
  const projectDir = join(root, 'notebook');
  let server;
  let closing;
  const close = () =>
    (closing ??= (async () => {
      signal?.removeEventListener('abort', onAbort);
      try {
        await server?.stop();
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 3 });
      }
    })());
  const onAbort = () => {
    void close().catch((error) => console.error('[ux-shots] Cleanup failed:', error));
  };

  try {
    const configDir = join(env.XDG_CONFIG_HOME, 'pimote');
    await mkdir(env.TMPDIR);
    await mkdir(env.PI_CODING_AGENT_DIR, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await gitInit(projectDir, 'main', { env });
    await writeFile(join(configDir, 'config.json'), JSON.stringify({ roots: [root], port: 0, updateCheck: false }));
    await writeFile(
      join(env.PI_CODING_AGENT_DIR, 'settings.json'),
      JSON.stringify({
        extensions: [extension],
        defaultProvider: 'mock',
        defaultModel: 'mock',
        enabledModels: ['mock/mock'],
        defaultProjectTrust: 'never',
        defaultTools: ['read'],
      }),
    );
    signal?.throwIfAborted();
    server = launch(projectDir, env);
    const url = await server.url(signal);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', onAbort, { once: true });
    return { url, projectDir, close };
  } catch (error) {
    await close();
    signal?.throwIfAborted();
    throw error;
  }
}
