#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdtemp, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { directory, syncDirectory, writeAtomic } from './files.mjs';
import { conversations } from './conversations.mjs';
import { changeHistory } from './change-history.mjs';
import { assertOffline, runService, schedule, status } from './service.mjs';

const steps = [
  ['001-conversations', conversations],
  ['002-change-history', changeHistory],
];

const help = `pimote-migrate [--check | --schedule | --status | --apply --offline]

  --check           Preview pending migrations without writing (default).
  --schedule        Hand off an approved upgrade to a separate systemd user unit.
  --status          Check the systemd handoff after reconnecting.
  --apply --offline Apply after stopping Pimote and all other writers yourself.

Run as the Pimote service account with its XDG_CONFIG_HOME and XDG_STATE_HOME.
Stop all other writers before applying. Rerun after an interruption or when
unavailable repositories return. Private backups are under the state directory.

Migrations: ${steps.map(([name]) => name).join(', ')}`;

const paths = {
  configDir: join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'pimote'),
  stateDir: join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'pimote'),
};

async function run(backupDir) {
  let total = 0;
  let waiting = 0;
  for (const [name, migrate] of steps) {
    const { pending, deferred } = await migrate({ ...paths, backupDir, apply: !!backupDir, report: (line) => console.log(`${name}: ${line}`) });
    total += pending;
    waiting += deferred;
    console.log(`${name}: ${pending} ${backupDir ? 'applied' : 'pending'}, ${deferred} deferred`);
  }
  if (waiting) {
    console.warn('Some Git references need another run when the repositories are available.');
  }
  if (!total && !waiting) {
    console.log('Up to date.');
  }
  return { total, waiting };
}

async function apply() {
  await directory(paths.stateDir);
  const lock = await open(paths.stateDir, 'r');
  try {
    // The open directory descriptor holds the lock across steps and releases it on a crash.
    try {
      execFileSync('flock', ['--nonblock', '3'], { stdio: ['ignore', 'ignore', 'inherit', lock.fd] });
    } catch (error) {
      throw new Error(error.code === 'ENOENT' ? 'Install flock before applying migrations' : 'Cannot lock the state directory. Check for another migration.', { cause: error });
    }
    const plan = await run();
    if (!plan.total) {
      return;
    }
    const runs = join(paths.stateDir, 'migrations');
    await directory(runs);
    const backupDir = await mkdtemp(join(runs, `${new Date().toISOString().replaceAll(':', '-')}-`));
    await syncDirectory(runs);
    console.log(`Backup: ${backupDir}`);
    const journal = join(backupDir, 'run.json');
    const manifest = { version: 1, steps: steps.map(([name]) => name), ...paths };
    await writeAtomic(journal, JSON.stringify({ ...manifest, completed: false }) + '\n');
    const { waiting } = await run(backupDir);
    await writeAtomic(journal, JSON.stringify({ ...manifest, completed: true, deferred: waiting }) + '\n');
  } finally {
    await lock.close();
  }
}

async function main() {
  process.umask(0o077);
  const flags = ['help', 'check', 'apply', 'offline', 'schedule', 'status', 'service-worker'];
  const { values } = parseArgs({ options: Object.fromEntries(flags.map((flag) => [flag, { type: 'boolean' }])) });
  if (values.help) {
    return console.log(help);
  }
  if (values.apply !== values.offline || Object.keys(values).length > (values.apply ? 2 : 1)) {
    throw new Error(help);
  }
  if (!Object.values(paths).every(isAbsolute)) {
    throw new Error('Expected absolute XDG directory paths');
  }
  if (values.status) {
    return status();
  }
  if (values['service-worker']) {
    return runService(apply);
  }
  console.log(`Config: ${paths.configDir}\nState: ${paths.stateDir}`);
  if (values.apply) {
    await assertOffline();
    return apply();
  }
  const plan = await run();
  if (values.schedule && plan.total) {
    // Check the host prerequisite while Manager can still report setup failures.
    execFileSync('flock', ['--version']);
    await schedule();
  }
}

try {
  await main();
} catch (error) {
  console.error(`pimote-migrate: ${error.message}`);
  process.exitCode = 1;
}
