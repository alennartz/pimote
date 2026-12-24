import { after, test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const target = `${mac ? 'macos' : windows ? 'win' : 'linux'}-${process.arch}`;
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

// Unpack outside the checkout so missing runtime dependencies cannot resolve from it.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'Pimote smoke ')));
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
execFileSync('tar', ['xf', join(import.meta.dirname, `artifacts/pimote-${target}.tar.gz`), '-C', home]);
const env = {
  ...process.env,
  DISPLAY: '',
  WAYLAND_DISPLAY: '',
  PATH: '',
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: join(home, 'config'),
  XDG_STATE_HOME: join(home, 'state'),
  PI_CODING_AGENT_DIR: join(home, 'agent'),
  PIMOTE_SUPERVISED: undefined,
};

const cwd = join(home, 'project');
mkdirSync(cwd);
writeFileSync(join(cwd, '.env'), 'PIMOTE_SUPERVISED=1\n');
writeFileSync(join(cwd, 'bunfig.toml'), 'preload = ["./project-only.js"]\n');

function run(...args) {
  const command = windows ? process.env.ComSpec : '../pimote';
  const argv = windows ? ['/d', '/c', join('..', 'pimote.cmd'), ...args] : args;
  return execFileSync(command, argv, { cwd, env, encoding: 'utf8', timeout: 15_000 }).trim();
}

void test('the archive includes the desktop shell', () => {
  const shell = join(home, mac ? 'Pimote.app/Contents' : 'Pimote', 'Resources/app/views/shell/index.html');
  assert.ok(readFileSync(shell, 'utf8').length > 0);
});

void test('the extracted macOS application has a valid deep signature', { skip: !mac }, () => {
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', join(home, 'Pimote.app')], { stdio: 'inherit' });
});

void test('Launch Services opens the extracted Mac client and renders a remote page', { skip: !mac || !process.env.GITHUB_ACTIONS }, async () => {
  const app = join(home, 'Pimote.app');
  const ready = Promise.withResolvers();
  const server = createServer((req, res) => {
    if (req.url === '/rendered') {
      ready.resolve();
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><script>fetch('/rendered')</script>`);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const launchEnv = {
    XDG_STATE_HOME: join(home, 'mac-state'),
    XDG_CONFIG_HOME: join(home, 'mac-config'),
    PI_CODING_AGENT_DIR: join(home, 'mac-agent'),
    PIMOTE_DESKTOP_ARGS: JSON.stringify(['--connect', origin]),
  };
  const args = Object.entries(launchEnv).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
  const timeout = setTimeout(() => ready.reject(new Error('Mac WebView did not render the test page')), 30_000);
  try {
    execFileSync('/usr/bin/open', ['-n', ...args, app], { stdio: 'inherit', timeout: 15_000 });
    await ready.promise;
  } finally {
    clearTimeout(timeout);
    server.close();
    server.closeAllConnections();
    // Only stop the worker of this test's private application copy.
    const processes = execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
    for (const line of processes.split('\n')) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (match?.[2].startsWith(`${app}/Contents/MacOS/bun `)) {
        process.kill(Number(match[1]), 'SIGTERM');
      }
    }
  }
});

void test('the packaged admin CLI needs neither a display nor a system JS runtime', () => {
  assert.equal(run('version'), version);
  assert.match(run('help'), /--connect/);
  assert.match(run('help'), /Usage:/);
  assert.deepEqual(JSON.parse(run('update', '--status')), { current: version, previous: null, pending: null });
});

void test('the launcher ignores project Bun settings but preserves relative paths and service environment', () => {
  // Windows can report the same installation through a short or long temp path.
  const { launcher, ...info } = JSON.parse(run('installation', 'info', '--json'));
  assert.equal(realpathSync.native(launcher), realpathSync.native(join(home, windows ? 'pimote.cmd' : 'pimote')));
  assert.deepEqual(info, {
    distribution: 'portable',
    runtime: 'bun',
    version,
    mode: 'server',
  });
  run('init', '--root', '.', '--port', '3000');
  const config = JSON.parse(readFileSync(join(env.XDG_CONFIG_HOME, 'pimote/config.json'), 'utf8'));
  assert.deepEqual(
    config.roots.map((path) => realpathSync.native(path)),
    [realpathSync.native(cwd)],
  );
});

void test('the packaged --server --port route serves the built client without launching the desktop', async () => {
  run('init', '--root', '.', '--port', '3000');
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  reservation.close();
  await once(reservation, 'close');

  // On Windows own the Bun process directly so teardown cannot orphan it under cmd.exe.
  const command = windows ? join(home, 'Pimote/bin/bun.exe') : join(home, 'pimote');
  const args = windows ? ['--no-env-file', `--config=${join(home, 'Pimote/Resources/pimote/desktop/runtime.toml')}`, join(home, 'Pimote/Resources/launch.mjs')] : [];
  const server = spawn(command, [...args, '--server', '--loopback', '--port', String(port)], {
    cwd,
    env,
    stdio: 'inherit',
    timeout: 30_000,
    killSignal: 'SIGKILL',
  });
  const exit = once(server, 'exit');
  try {
    while (server.exitCode === null && server.signalCode === null) {
      const response = await fetch(`http://127.0.0.1:${port}/`).catch(() => undefined);
      if (response?.status === 503) {
        await response.body?.cancel();
      } else if (response) {
        assert.equal(response.status, 200);
        assert.match(await response.text(), /<!doctype html>/i);
        return;
      }
      await sleep(100);
    }
    assert.fail('Server exited before serving the client');
  } finally {
    server.kill('SIGKILL');
    await exit;
  }
});
