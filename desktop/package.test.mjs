import { after, test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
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
};

function run(...args) {
  const command = windows ? process.env.ComSpec : './pimote';
  const argv = windows ? ['/d', '/c', 'pimote.cmd', ...args] : args;
  return execFileSync(command, argv, { cwd: home, env, encoding: 'utf8', timeout: 15_000 }).trim();
}

void test('the packaged admin CLI needs neither a display nor a system JS runtime', () => {
  assert.equal(run('version'), version);
  assert.match(run('help'), /--connect/);
  assert.match(run('help'), /Usage:/);
  assert.deepEqual(JSON.parse(run('update', '--status')), { current: version, previous: null, pending: null });
  assert.deepEqual(JSON.parse(run('installation', 'info', '--json')), {
    distribution: 'portable',
    runtime: 'bun',
    version,
    mode: 'server',
    launcher: join(home, windows ? 'pimote.cmd' : 'pimote'),
  });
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
  const args = windows ? [join(home, 'Pimote/Resources/launch.mjs')] : [];
  const server = spawn(command, [...args, '--server', '--loopback', '--port', String(port)], {
    cwd: home,
    env,
    stdio: 'inherit',
    timeout: 30_000,
    killSignal: 'SIGKILL',
  });
  const exit = once(server, 'exit');
  try {
    while (server.exitCode === null && server.signalCode === null) {
      const response = await fetch(`http://127.0.0.1:${port}/`).catch(() => undefined);
      if (response) {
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
