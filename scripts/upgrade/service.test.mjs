import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { userService } from '../../migrations/service.mjs';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'pimote-service-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, 'candidate');
  const current = join(home, 'current');
  for (const dir of ['bin', 'server/dist', 'migrations', '../old/bin']) {
    await mkdir(join(root, dir), { recursive: true });
  }
  for (const file of ['bin/pimote.js', 'server/dist/cli.js', 'migrations/cli.mjs', '../old/bin/pimote.js']) {
    await writeFile(join(root, file), '');
  }
  await symlink(root, current);
  const unit = 'pimote-dev.service';
  const paths = { HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_STATE_HOME: join(home, 'state') };
  const env = { ...paths, PIMOTE_SERVICE_NAME: 'pimote-dev', XDG_RUNTIME_DIR: home, SECRET: 'never forwarded' };
  const active = { ...paths, INVOCATION_ID: '1'.repeat(32) };
  const output = [];
  const operations = [];
  const state = { active: true, script: join(home, 'old/bin/pimote.js') };
  const host = {
    root,
    pid: 224,
    argv: [process.execPath, join(current, 'migrations/cli.mjs')],
    env,
    report: (line) => output.push(line),
    async readProcess(pid, name) {
      assert.equal(pid, '123');
      if (name === 'cmdline') {
        return [process.execPath, state.script, 'start'].join('\0');
      }
      assert.equal(name, 'environ');
      return Object.entries(active)
        .map(([key, value]) => `${key}=${value}`)
        .join('\0');
    },
    async run(program, args) {
      assert(args.includes('--user'));
      if (program === 'systemd-run') {
        state.scheduled = args;
        return;
      }
      if (program === 'journalctl') {
        assert(args.includes('pimote-dev-migration.service'));
        return { stdout: 'Previous run: copy failed' };
      }
      assert.equal(program, 'systemctl');
      if (args.includes('pimote-dev-migration.timer')) {
        throw Object.assign(new Error('Collected'), { code: 4, stdout: 'ActiveState=inactive' });
      }
      if (args.includes('pimote-dev-migration.service')) {
        return { stdout: 'MainPID=224' };
      }
      assert(args.includes(unit));
      if (args.includes('show')) {
        const command = `{ path=${process.execPath} ; argv[]=${process.execPath} ${join(current, 'bin/pimote.js')} start ; ignore_errors=no ; }`;
        return {
          stdout: [
            `Id=${unit}`,
            'LoadState=loaded',
            `ActiveState=${state.active ? 'active' : 'inactive'}`,
            `MainPID=${state.active ? 123 : 0}`,
            `InvocationID=${active.INVOCATION_ID}`,
            `ExecStart=${command}`,
          ].join('\n'),
        };
      }
      operations.push(args[1]);
      state.active = args[1] === 'start' || !!state.reactivated;
    },
  };
  function worker() {
    const args = state.scheduled;
    const argv = args.slice(args.indexOf('--') + 1);
    const env = Object.fromEntries(args.filter((arg) => arg.startsWith('--setenv=')).map((arg) => arg.slice('--setenv='.length).split('=')));
    return userService({ ...host, argv, env });
  }
  async function unstage() {
    await rm(current);
    await symlink(join(home, 'old'), current);
  }
  return { service: userService(host), worker, unstage, active, env, root, state, output, operations };
}

await test('Manager queues the staged release outside Pimote, then the worker stops, applies and starts the verified unit', async (t) => {
  const { service, worker, root, state, operations } = await fixture(t);
  await service.schedule();
  assert.deepEqual(operations, []);
  assert(state.scheduled.includes('--unit=pimote-dev-migration'));
  assert(state.scheduled.some((arg) => arg.startsWith('--on-active=')));
  assert(!state.scheduled.join(' ').includes('SECRET'));
  assert.deepEqual(state.scheduled.slice(-3), [process.execPath, join(root, 'migrations/cli.mjs'), '--service-worker']);
  await worker().runService(async () => {
    assert(!state.active);
    operations.push('apply');
  });
  assert.deepEqual(operations, ['stop', 'apply', 'start']);
});

await test('unverified commands, different storage roots and unstaged releases cannot stop the service', async (t) => {
  const { service, worker, active, state, operations, unstage, env } = await fixture(t);
  await assert.rejects(service.runService(assert.fail), /No matching scheduled migration/);
  await assert.rejects(service.assertOffline(), /Stop pimote-dev.service/);
  const original = state.script;
  state.script = '/another/app.js';
  await assert.rejects(service.schedule(), /Cannot verify/);
  state.script = original;
  env.XDG_STATE_HOME = '/other';
  await assert.rejects(service.schedule(), /XDG/);
  env.XDG_STATE_HOME = active.XDG_STATE_HOME;
  assert(!state.scheduled);
  await service.schedule();
  active.INVOCATION_ID = '2'.repeat(32);
  await assert.rejects(worker().runService(assert.fail), /No matching scheduled migration/);
  active.INVOCATION_ID = '1'.repeat(32);
  await unstage();
  await assert.rejects(worker().runService(assert.fail), /Stage the candidate/);
  await assert.rejects(service.schedule(), /Stage the candidate/);
  assert.deepEqual(operations, []);
});

await test('an acknowledged stop is not enough if the service is still running', async (t) => {
  const { service, worker, operations, state } = await fixture(t);
  await service.schedule();
  state.reactivated = true;
  await assert.rejects(worker().runService(assert.fail), /loaded and inactive/);
  assert.deepEqual(operations, ['stop']);
});

await test('failed apply leaves the target stopped and status shows the journal even after collection', async (t) => {
  const { service, worker, operations, output } = await fixture(t);
  await service.schedule();
  await assert.rejects(
    worker().runService(async () => {
      throw new Error('copy failed');
    }),
    /copy failed/,
  );
  assert.deepEqual(operations, ['stop']);
  await service.assertOffline();
  await service.status();
  assert.match(output.join('\n'), /ActiveState=inactive\nPrevious run: copy failed/);
});

await test('a release change during apply cannot start an incompatible build', async (t) => {
  const { service, worker, operations, unstage } = await fixture(t);
  await service.schedule();
  await assert.rejects(worker().runService(unstage), /Stage the candidate/);
  assert.deepEqual(operations, ['stop']);
});
