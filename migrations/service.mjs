import { execFile } from 'node:child_process';
import { access, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

function serviceName(env) {
  const name = (env.PIMOTE_SERVICE_NAME || 'pimote').replace(/\.service$/, '');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/.test(name)) {
    throw new Error('Expected a single PIMOTE_SERVICE_NAME');
  }
  return name;
}

function paths({ HOME, XDG_CONFIG_HOME, XDG_STATE_HOME }) {
  const dirs = { HOME, XDG_CONFIG_HOME: XDG_CONFIG_HOME || join(HOME, '.config'), XDG_STATE_HOME: XDG_STATE_HOME || join(HOME, '.local/state') };
  if (!Object.values(dirs).every(isAbsolute)) {
    throw new Error('Expected absolute HOME and XDG paths');
  }
  return dirs;
}

function properties(text, separator) {
  return Object.fromEntries(
    text
      .split(separator)
      .filter((entry) => entry.includes('='))
      .map((entry) => entry.split(/=(.*)/s)),
  );
}

export function userService({ run, readProcess, root, argv, env, pid, report }) {
  const cli = join(root, 'migrations/cli.mjs');

  async function show(unit) {
    const { stdout } = await run('systemctl', ['--user', 'show', '--property=Id,LoadState,ActiveState,MainPID,ExecStart,InvocationID', unit]);
    return properties(stdout, '\n');
  }

  async function assertOffline() {
    if (!env.XDG_RUNTIME_DIR && !env.DBUS_SESSION_BUS_ADDRESS) {
      return;
    }
    const unit = `${serviceName(env)}.service`;
    let state;
    try {
      state = await show(unit);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 4) {
        return;
      }
      throw error;
    }
    if (!['inactive', 'failed'].includes(state.ActiveState) || Number(state.MainPID) > 0) {
      throw new Error(`Stop ${unit} before applying offline`);
    }
  }

  async function verify(unit, expected) {
    const state = await show(unit);
    if (state.Id !== unit || state.LoadState !== 'loaded' || state.ActiveState !== expected) {
      throw new Error(`Expected ${unit} to be loaded and ${expected}`);
    }
    // The running process can still be the old release. ExecStart must now resolve to this release, not merely the same version.
    const command = /^\{ path=(\/[^\s;$%]+) ; argv\[\]=\1 (\/[^\s;$%]+) start ;/.exec(state.ExecStart);
    if (!command || (await realpath(command[1])) !== process.execPath || (await realpath(command[2])) !== join(root, 'bin/pimote.js') || (await realpath(argv[1])) !== cli) {
      throw new Error(`Stage the candidate and run its migrations/cli.mjs with the Node and package used by ${unit} ExecStart`);
    }
    await access(join(root, 'server/dist/cli.js'));
    if (expected === 'inactive') {
      if (state.MainPID !== '0') {
        throw new Error(`${unit} still has a main process`);
      }
      return;
    }
    if (!/^[1-9]\d*$/.test(state.MainPID) || !/^[0-9a-f]{32}$/.test(state.InvocationID)) {
      throw new Error(`Cannot identify ${unit} process`);
    }
    const [, script, action] = (await readProcess(state.MainPID, 'cmdline')).split('\0');
    const active = properties(await readProcess(state.MainPID, 'environ'), '\0');
    if (!script?.endsWith('/bin/pimote.js') || action !== 'start' || active.INVOCATION_ID !== state.InvocationID) {
      throw new Error(`Cannot verify running Pimote process for ${unit}`);
    }
    const activePaths = paths(active);
    if (Object.entries(paths(env)).some(([key, value]) => activePaths[key] !== value)) {
      throw new Error(`HOME or XDG paths differ from ${unit}`);
    }
    return state.InvocationID;
  }

  async function schedule() {
    const name = serviceName(env);
    const invocation = await verify(`${name}.service`, 'active');
    const workerEnv = { ...paths(env), PIMOTE_SERVICE_NAME: name, PIMOTE_MIGRATION_TARGET: invocation };
    // Give Manager time to return before stopping its cgroup. Pin the worker outside the mutable current symlink.
    await run('systemd-run', [
      '--user',
      `--unit=${name}-migration`,
      '--on-active=10s',
      '--timer-property=AccuracySec=1s',
      '--timer-property=RemainAfterElapse=no',
      '--collect',
      '--property=StandardOutput=journal',
      '--property=StandardError=journal',
      ...Object.entries(workerEnv).map(([key, value]) => `--setenv=${key}=${value}`),
      '--',
      process.execPath,
      cli,
      '--service-worker',
    ]);
    report(`Scheduled ${name}-migration.service in 10 seconds. Check pimote-migrate --status for results.`);
  }

  async function runService(apply) {
    const name = serviceName(env);
    const unit = `${name}.service`;
    if (!env.PIMOTE_MIGRATION_TARGET || (await show(`${name}-migration.service`)).MainPID !== String(pid) || (await verify(unit, 'active')) !== env.PIMOTE_MIGRATION_TARGET) {
      throw new Error(`No matching scheduled migration for this invocation of ${unit}`);
    }
    report(`Stopping ${unit}`);
    await run('systemctl', ['--user', 'stop', unit]);
    try {
      await verify(unit, 'inactive');
      await apply();
      await verify(unit, 'inactive');
    } catch (error) {
      report(`Not starting ${unit}. Check the migration and recover offline before starting Pimote.`);
      throw error;
    }
    await run('systemctl', ['--user', 'start', unit]);
    report(`Started ${unit}`);
  }

  async function status() {
    const name = serviceName(env);
    const worker = `${name}-migration.service`;
    const units = [`${name}.service`, `${name}-migration.timer`, worker];
    // The transient units may already have been collected, even after failure.
    try {
      const state = await run('systemctl', ['--user', 'show', '--property=Id,LoadState,ActiveState,Result,ExecMainStatus', ...units]);
      report(state.stdout);
    } catch (error) {
      report(error.stdout || error.message);
    }
    const { stdout } = await run('journalctl', ['--user', '--no-pager', '-u', worker, '-n', '50']);
    report(stdout);
  }

  return { assertOffline, schedule, runService, status };
}

export const { assertOffline, schedule, runService, status } = userService({
  run: promisify(execFile),
  readProcess: (pid, name) => readFile(`/proc/${pid}/${name}`, 'utf8'),
  root: dirname(import.meta.dirname),
  argv: process.argv,
  env: process.env,
  pid: process.pid,
  report: console.log,
});
