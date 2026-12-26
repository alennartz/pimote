#!/usr/bin/env node

import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  buildBrandContext,
  copyTree,
  discoverScanRoots,
  exists,
  findRepositories,
  isDirectory,
  parseCommonArgs,
  readJsonIfPresent,
  runGit,
  writeFileAtomic,
  writeJsonAtomic,
} from './lib.mjs';
import { migrateHostState } from './migrate-host-state.mjs';
import { migrateTranscripts } from './migrate-transcripts.mjs';
import { migrateWorkspaces } from './migrate-workspaces.mjs';

const execFileAsync = promisify(execFile);

const USAGE = `Usage: node cutover-runner.mjs --plan <plan.json>

Transactional stopped-server cutover runner invoked by systemd-run --user.
Backs up Pimote service/state/transcripts/refs, stops pimote.service, runs
workspace/host/transcript migrations, activates Bun portable apiary.service,
verifies health, and automatically rolls back on any failure.

Options:
  --plan <path>           Path to plan.json created by schedule-cutover.mjs (required)
  --json                  Emit machine-readable JSON outcome
  -h, --help              Show this help
`;

async function systemctlUser(args) {
  await execFileAsync('systemctl', ['--user', ...args], { maxBuffer: 4 * 1024 * 1024 });
}

async function isServiceActive(name) {
  try {
    await systemctlUser(['is-active', '--quiet', name]);
    return true;
  } catch {
    return false;
  }
}

async function isServiceEnabled(name) {
  try {
    await systemctlUser(['is-enabled', '--quiet', name]);
    return true;
  } catch {
    return false;
  }
}

async function copyTreeExcluding(source, destination, excludeAbsPaths) {
  const resolvedSource = resolve(source);
  if (excludeAbsPaths.has(resolvedSource)) {
    return;
  }
  const info = await lstat(resolvedSource);
  if (info.isDirectory()) {
    await mkdir(destination, { recursive: true, mode: info.mode & 0o777 });
    for (const entry of await readdir(resolvedSource, { withFileTypes: true })) {
      await copyTreeExcluding(join(resolvedSource, entry.name), join(destination, entry.name), excludeAbsPaths);
    }
    return;
  }
  await copyTree(resolvedSource, destination);
}

async function waitForHealth(healthUrl, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(3000) });
      if (response.ok) {
        const body = await response.json().catch(() => null);
        if (body && body.status === 'ok') {
          return { ok: true, status: response.status, body };
        }
        lastError = `unexpected /health payload: ${JSON.stringify(body)}`;
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Health check failed at ${healthUrl} within ${timeoutSeconds}s (${lastError})`);
}

async function createBackup(plan, ctx, backupDir) {
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  const manifest = {
    createdAt: new Date().toISOString(),
    sourceUnitPath: plan.sourceUnitPath ?? null,
    unitBackedUp: false,
    dirs: {},
    sessionsBackedUp: false,
    refs: [],
    hubs: [],
  };

  if (plan.sourceUnitPath && (await exists(plan.sourceUnitPath))) {
    await copyFile(plan.sourceUnitPath, join(backupDir, 'pimote.service'));
    manifest.unitBackedUp = true;
  }
  manifest.dropInsBackedUp = [];
  for (const dropIn of plan.dropInPaths ?? []) {
    if (await exists(dropIn)) {
      const name = dropIn.split('/').at(-1);
      await mkdir(join(backupDir, 'drop-ins'), { recursive: true, mode: 0o700 });
      await copyFile(dropIn, join(backupDir, 'drop-ins', name));
      manifest.dropInsBackedUp.push({ source: dropIn, name });
    }
  }

  const worktreesDir = resolve(join(ctx.fromDirs.state, 'tasks', 'worktrees'));
  const exclusions = new Set([worktreesDir]);

  for (const kind of ['config', 'state', 'cache']) {
    const src = ctx.fromDirs[kind];
    if (await exists(src)) {
      await copyTreeExcluding(src, join(backupDir, 'xdg', kind), kind === 'state' ? exclusions : new Set());
      manifest.dirs[kind] = true;
    } else {
      manifest.dirs[kind] = false;
    }
  }

  const sessionsRoot = join(ctx.agentDir, 'sessions');
  if (await isDirectory(sessionsRoot)) {
    await copyTree(sessionsRoot, join(backupDir, 'sessions'));
    manifest.sessionsBackedUp = true;
  }

  if (!plan.skipWorkspaces) {
    const roots = await discoverScanRoots(ctx, plan.roots ?? []);
    const { repos, hubs } = await findRepositories(roots, ['.pimote-hub.json', '.apiary-hub.json']);
    for (const repo of repos) {
      try {
        const out = await runGit(repo, ['for-each-ref', '--format=%(refname)%09%(objectname)', 'refs/pimote/']);
        for (const line of out.split('\n').filter(Boolean)) {
          const [ref, oid] = line.split('\t');
          manifest.refs.push({ repo, ref, oid });
        }
      } catch {
        // ignore non-standard git dirs
      }
    }
    for (const hub of hubs) {
      if (await exists(join(hub, '.pimote-hub.json'))) {
        const hubSnap = {
          path: hub,
          manifest: await readFile(join(hub, '.pimote-hub.json'), 'utf8'),
          agents: (await exists(join(hub, 'AGENTS.md'))) ? await readFile(join(hub, 'AGENTS.md'), 'utf8') : null,
          baseline: (await exists(join(hub, '.git', 'info', 'pimote-generated-baseline.json')))
            ? await readFile(join(hub, '.git', 'info', 'pimote-generated-baseline.json'), 'utf8')
            : null,
        };
        manifest.hubs.push(hubSnap);
      }
    }
  }

  await writeJsonAtomic(join(backupDir, 'backup-manifest.json'), manifest);
  return manifest;
}

async function rollbackFromBackup(plan, ctx, backupDir, manifest) {
  const rollbackErrors = [];
  const step = async (label, fn) => {
    try {
      await fn();
    } catch (error) {
      rollbackErrors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  if (!plan.skipSystemd) {
    await step('stop apiary.service', async () => {
      if (await isServiceActive('apiary.service')) {
        await systemctlUser(['stop', 'apiary.service']);
      }
      if (await isServiceEnabled('apiary.service')) {
        await systemctlUser(['disable', 'apiary.service']);
      }
    });
    if (plan.targetUnitPath) {
      await step('remove apiary.service', async () => {
        await rm(plan.targetUnitPath, { force: true });
      });
    }
  }

  // Move live task worktrees back before wiping new state dir.
  const newWorktrees = join(ctx.toDirs.state, 'tasks', 'worktrees');
  const oldWorktrees = join(ctx.fromDirs.state, 'tasks', 'worktrees');
  const movedWorktreesBack = [];
  await step('restore task worktrees', async () => {
    if ((await exists(newWorktrees)) && !(await exists(oldWorktrees))) {
      await mkdir(dirname(oldWorktrees), { recursive: true });
      await rename(newWorktrees, oldWorktrees);
      movedWorktreesBack.push(oldWorktrees);
    }
  });

  // Restore backed-up XDG directories.
  for (const kind of ['config', 'state', 'cache']) {
    await step(`restore ${kind} dir`, async () => {
      await rm(ctx.toDirs[kind], { recursive: true, force: true });
      if (manifest.dirs[kind]) {
        const backupSub = join(backupDir, 'xdg', kind);
        if (kind !== 'state') {
          await rm(ctx.fromDirs[kind], { recursive: true, force: true });
        }
        await copyTree(backupSub, ctx.fromDirs[kind]);
      }
    });
  }

  // Repair git worktree links back to the restored Pimote path.
  if (movedWorktreesBack.length > 0) {
    await step('repair restored worktrees', async () => {
      const recordsDir = join(ctx.fromDirs.state, 'tasks', 'records');
      if (await isDirectory(recordsDir)) {
        for (const file of await readdir(recordsDir)) {
          if (!file.endsWith('.json')) {
            continue;
          }
          const rec = await readJsonIfPresent(join(recordsDir, file));
          if (!rec || rec.state === 'archived' || !Array.isArray(rec.checkouts)) {
            continue;
          }
          for (let i = 0; i < rec.checkouts.length; i += 1) {
            const c = rec.checkouts[i];
            if (c?.mode !== 'worktree' || typeof c.source !== 'string') {
              continue;
            }
            const wt = i === 0 ? rec.path : join(rec.path, c.name);
            if ((await exists(wt)) && (await isDirectory(c.source))) {
              await runGit(c.source, ['worktree', 'repair', wt]);
            }
          }
        }
      }
    });
  }

  // Restore Pi sessions directory.
  if (manifest.sessionsBackedUp) {
    await step('restore Pi sessions', async () => {
      const sessionsRoot = join(ctx.agentDir, 'sessions');
      await rm(sessionsRoot, { recursive: true, force: true });
      await copyTree(join(backupDir, 'sessions'), sessionsRoot);
    });
  }

  // Restore git refs and hub metadata if workspace migration ran.
  for (const { repo, ref, oid } of manifest.refs) {
    await step(`restore ref ${ref}`, async () => {
      const apiaryRef = `refs/apiary/${ref.slice('refs/pimote/'.length)}`;
      await runGit(repo, ['update-ref', ref, oid]);
      await runGit(repo, ['update-ref', '-d', apiaryRef]).catch(() => undefined);
    });
  }
  for (const hub of manifest.hubs) {
    await step(`restore hub ${hub.path}`, async () => {
      await rm(join(hub.path, '.apiary-hub.json'), { force: true });
      await writeFileAtomic(join(hub.path, '.pimote-hub.json'), hub.manifest);
      if (hub.agents !== null) {
        await writeFileAtomic(join(hub.path, 'AGENTS.md'), hub.agents);
      }
      if (hub.baseline !== null) {
        await rm(join(hub.path, '.git', 'info', 'apiary-generated-baseline.json'), { force: true });
        await writeFileAtomic(join(hub.path, '.git', 'info', 'pimote-generated-baseline.json'), hub.baseline);
      }
    });
  }

  if (!plan.skipSystemd) {
    await step('restore pimote.service', async () => {
      if (manifest.unitBackedUp && plan.sourceUnitPath) {
        await copyFile(join(backupDir, 'pimote.service'), plan.sourceUnitPath);
      }
      await systemctlUser(['daemon-reload']);
      await systemctlUser(['enable', '--now', 'pimote.service']);
    });
  }

  return rollbackErrors;
}

export async function runCutoverPlan(plan) {
  const options = parseCommonArgs([
    '--home',
    plan.home,
    '--xdg-config-home',
    plan.xdgConfigHome,
    '--xdg-state-home',
    plan.xdgStateHome,
    '--xdg-cache-home',
    plan.xdgCacheHome,
    '--xdg-data-home',
    plan.xdgDataHome,
    '--agent-dir',
    plan.agentDir,
    ...(plan.roots ?? []).flatMap((r) => ['--root', r]),
  ]);
  const ctx = buildBrandContext(options);
  const migrationRoot = join(plan.xdgStateHome, 'apiary-migration');
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  const backupDir = join(migrationRoot, `backup-${stamp}`);
  const outcomePath = join(migrationRoot, 'outcome.json');

  const manifest = await createBackup(plan, ctx, backupDir);
  const steps = {};

  try {
    if (!plan.skipSystemd) {
      if (await isServiceActive('pimote.service')) {
        await systemctlUser(['stop', 'pimote.service']);
      }
      if (await isServiceEnabled('pimote.service')) {
        await systemctlUser(['disable', 'pimote.service']);
      }
    }

    if (!plan.skipWorkspaces) {
      steps.workspaces = await migrateWorkspaces({
        ...options,
        apply: true,
        commit: Boolean(plan.commitHubs),
      });
    }

    steps.hostState = await migrateHostState({
      ...options,
      apply: true,
      mode: 'move',
      cleanCaddy: Boolean(plan.cleanCaddy),
    });

    steps.transcripts = await migrateTranscripts({
      ...options,
      apply: true,
      allTools: Boolean(plan.allTools),
      pathsOnly: false,
    });

    if (!plan.skipSystemd) {
      if (!plan.targetUnitPath || !plan.generatedUnit) {
        throw new Error('Plan missing targetUnitPath or generatedUnit');
      }
      await writeFileAtomic(plan.targetUnitPath, plan.generatedUnit);
      await systemctlUser(['daemon-reload']);
      await systemctlUser(['enable', '--now', 'apiary.service']);
      if (!(await isServiceActive('apiary.service'))) {
        throw new Error('apiary.service failed to stay active after start');
      }
    }

    if (plan.healthUrl) {
      steps.health = await waitForHealth(plan.healthUrl, plan.healthTimeoutSeconds ?? 30);
    }

    const outcome = {
      status: 'succeeded',
      finishedAt: new Date().toISOString(),
      portableDir: plan.portableDir,
      targetUnitPath: plan.targetUnitPath ?? null,
      healthUrl: plan.healthUrl ?? null,
      backupDir,
      steps,
    };
    await writeJsonAtomic(outcomePath, outcome);
    await writeJsonAtomic(join(ctx.toDirs.state, 'migration-outcome.json'), outcome);
    return outcome;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const rollbackErrors = await rollbackFromBackup(plan, ctx, backupDir, manifest);
    const outcome = {
      status: rollbackErrors.length === 0 ? 'rolled_back' : 'rollback_incomplete',
      error: message,
      rollbackErrors,
      finishedAt: new Date().toISOString(),
      backupDir,
    };
    await writeJsonAtomic(outcomePath, outcome);
    if (await isDirectory(ctx.fromDirs.state)) {
      await writeJsonAtomic(join(ctx.fromDirs.state, 'migration-outcome.json'), outcome);
    }
    return outcome;
  }
}

async function main() {
  const options = parseCommonArgs(process.argv.slice(2), {
    plan: { flag: '--plan', type: 'string', default: undefined },
  });
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (!options.plan) {
    throw new Error('Missing required argument: --plan <plan.json>');
  }
  const plan = await readJsonIfPresent(resolve(options.plan));
  if (!plan || typeof plan !== 'object') {
    throw new Error(`Could not read plan file: ${options.plan}`);
  }
  const outcome = await runCutoverPlan(plan);
  console.log(JSON.stringify(outcome, null, 2));
  if (outcome.status !== 'succeeded') {
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
