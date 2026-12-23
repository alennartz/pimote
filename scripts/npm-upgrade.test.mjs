import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

import { freePort, seedSession, writePersona } from '../tools/manual-test/lib/sandbox.mjs';

const { PIMOTE_TARBALL, PIMOTE_PREVIOUS_VERSION, PIMOTE_PORTABLE } = process.env;
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

// Simulate a service installed with npm on a Unix host that has Node but no Bun.
void test('upgrade an existing npm server without changing its runtime, command or state', { timeout: 600_000 }, async (t) => {
  assert.ok(PIMOTE_TARBALL && PIMOTE_PREVIOUS_VERSION, 'Set PIMOTE_TARBALL and PIMOTE_PREVIOUS_VERSION');
  const home = mkdtempSync(join(tmpdir(), 'pimote npm upgrade '));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  const executable = join(bin, 'pimote');
  const cli = join(home, 'lib/node_modules/@pimote/pimote/bin/pimote.js');
  const env = { HOME: home, PATH: bin, PI_CODING_AGENT_DIR: join(home, '.pi/agent') };
  const projects = join(home, 'repos');
  const workspacePath = join(projects, 'notes');
  await writePersona(workspacePath, 'notes', 'Upgrade test');
  const session = await seedSession(join(env.PI_CODING_AGENT_DIR, 'sessions'), workspacePath, 'Before upgrading', 'Hello');
  const port = await freePort();
  const run = (...args) => execFileSync(executable, args, { env, cwd: home, timeout: 20_000, encoding: 'utf8' }).trim();
  function install(pkg, ...options) {
    execFileSync('npm', ['install', '--prefix', home, '--global', '--no-audit', '--no-fund', '--ignore-scripts', '--engine-strict', ...options, pkg], { cwd: home, timeout: 240_000 });
  }
  async function checkHistory(url) {
    const socket = new WebSocket(`${url}/ws`);
    const signal = AbortSignal.timeout(10_000);
    try {
      const [initial] = await once(socket, 'message', { signal });
      const capabilities = JSON.parse(initial.data);
      assert.equal(capabilities.type, 'server_capabilities');
      const expectedId = capabilities.serverId ? `${capabilities.serverId}~${session}` : session;
      // The public 0.17.x protocol called this field folderPath.
      socket.send(JSON.stringify({ id: 'history', type: 'list_sessions', workspacePath, folderPath: workspacePath }));
      while (true) {
        const [frame] = await once(socket, 'message', { signal });
        const response = JSON.parse(frame.data);
        if (response.id !== 'history') {
          continue;
        }
        assert.ok(response.success, response.error);
        assert.ok(response.data.sessions.some((row) => row.id === expectedId && row.firstMessage === 'Before upgrading'));
        break;
      }
    } finally {
      socket.close();
    }
  }
  async function boot(command, args) {
    let output = '';
    const child = spawn(command, args, { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, killSignal: 'SIGKILL' });
    const exit = once(child, 'exit');
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (data) => {
        output += data;
      });
    }
    try {
      while (child.exitCode === null && !child.signalCode) {
        const url = /Server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
        if (url) {
          assert.equal(url, `http://127.0.0.1:${port}`);
          assert.equal((await fetch(`${url}/health`)).status, 200);
          await checkHistory(url);
          return output;
        }
        await sleep(100);
      }
      assert.fail(`Server startup failed: ${output}`);
    } finally {
      child.kill();
      await exit;
    }
  }
  const previousPackage = `@pimote/pimote@${PIMOTE_PREVIOUS_VERSION}`;
  if (PIMOTE_PREVIOUS_VERSION === '0.18.3') {
    // Recreate the working Pi 1.10 dependency tree. Resolving 1.11 against the old bundle leaves an empty nested pi-schema.
    const archive = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', previousPackage], { cwd: home, encoding: 'utf8' }).trim();
    install(join(home, archive), '--before=2026-12-21T18:00:00Z');
  } else {
    install(previousPackage);
  }
  assert.equal(run('version'), PIMOTE_PREVIOUS_VERSION);
  run('init', '--root', projects, '--port', String(port));
  await boot(process.execPath, [cli, 'start', '--loopback']);
  const config = join(home, '.config/pimote/config.json');
  const memory = join(home, '.local/state/pimote/manager/memory.md');
  const previous = readFileSync(config, 'utf8');
  writeFileSync(memory, 'Preserve Manager memory.');

  install(resolve(PIMOTE_TARBALL));
  assert.equal(run('version'), manifest.version);
  const info = JSON.parse(run('installation', 'info', '--json'));
  assert.equal(info.distribution, 'npm');
  assert.equal(info.runtime, 'node');
  assert.equal(info.version, manifest.version);
  const log = await boot(process.execPath, [cli, 'start', '--loopback']);
  assert.match(log, /docs\/shipped\/updates\.md/);
  await boot(executable, ['--loopback']);
  if (PIMOTE_PORTABLE) {
    const portable = join(home, 'portable');
    mkdirSync(portable);
    execFileSync('tar', ['xf', resolve(PIMOTE_PORTABLE), '-C', portable]);
    const service = await boot(join(portable, 'pimote'), ['--server', '--loopback']);
    assert.doesNotMatch(service, /Running the npm server/);
  }
  assert.equal(readFileSync(config, 'utf8'), previous);
  assert.equal(readFileSync(memory, 'utf8'), 'Preserve Manager memory.');
});
