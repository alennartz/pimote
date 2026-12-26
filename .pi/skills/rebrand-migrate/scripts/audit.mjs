#!/usr/bin/env node

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildBrandContext,
  discoverScanRoots,
  encodeSessionDirName,
  exists,
  findRepositories,
  isDirectory,
  parseCommonArgs,
  readJsonIfPresent,
  runGit,
} from './lib.mjs';

const USAGE = `Usage: node audit.mjs --to <new-name> [options]

Read-only inventory of host state, transcripts, hubs, git refs, extensions, and
services that reference the old brand name.

Options:
  --from <name>           Old lowercase brand slug (default: pimote)
  --to <name>             New lowercase brand slug (required)
  --root <path>           Scan root to inspect (repeatable; defaults to config.json roots)
  --home <path>           Override home directory
  --agent-dir <path>      Override Pi agent directory (default: ~/.pi/agent)
  --json                  Emit machine-readable JSON
  -h, --help              Show this help
`;

export async function auditHost(options) {
  const ctx = buildBrandContext(options);
  const roots = await discoverScanRoots(ctx, options.roots);
  const oldHubMarker = `.${ctx.from}-hub.json`;
  const newHubMarker = `.${ctx.to}-hub.json`;
  const oldBaseline = `${ctx.from}-generated-baseline.json`;
  const oldManagedOpen = `<!-- ${ctx.from}:members (managed block) -->`;

  const directories = {};
  for (const [key, oldDir] of Object.entries(ctx.fromDirs)) {
    const newDir = ctx.toDirs[key];
    directories[key] = {
      from: oldDir,
      fromExists: await exists(oldDir),
      to: newDir,
      toExists: await exists(newDir),
    };
  }

  const config = await readJsonIfPresent(join(ctx.fromDirs.config, 'config.json'));
  const federation = await readJsonIfPresent(join(ctx.fromDirs.config, 'federation.json'));
  const appGateways = await readJsonIfPresent(join(ctx.fromDirs.state, 'app-gateways.json'));

  const extensionsDir = join(ctx.fromDirs.config, 'extensions');
  const extensions = (await isDirectory(extensionsDir)) ? (await readdir(extensionsDir)).sort() : [];

  const recordsDir = join(ctx.fromDirs.state, 'tasks', 'records');
  const worktreesDir = join(ctx.fromDirs.state, 'tasks', 'worktrees');
  const activeTasks = [];
  if (await isDirectory(recordsDir)) {
    for (const file of (await readdir(recordsDir)).sort()) {
      if (!file.endsWith('.json')) {
        continue;
      }
      const record = await readJsonIfPresent(join(recordsDir, file));
      if (record && typeof record === 'object') {
        activeTasks.push({
          id: record.id,
          state: record.state,
          primary: record.primary,
          path: record.path,
          worktreeExists: typeof record.path === 'string' ? await exists(record.path) : false,
        });
      }
    }
  }

  const sessionsRoot = join(ctx.agentDir, 'sessions');
  const encodedOldStatePrefix = encodeSessionDirName(ctx.fromDirs.state, ctx.home).slice(0, -2);
  const matchingSessionDirs = [];
  let totalSessionFiles = 0;
  if (await isDirectory(sessionsRoot)) {
    for (const entry of (await readdir(sessionsRoot, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) {
        continue;
      }
      const dirPath = join(sessionsRoot, entry.name);
      const files = (await readdir(dirPath)).filter((f) => f.endsWith('.jsonl'));
      totalSessionFiles += files.length;
      if (entry.name.startsWith(encodedOldStatePrefix)) {
        matchingSessionDirs.push({ name: entry.name, count: files.length });
      }
    }
  }

  const { repos, hubs } = await findRepositories(roots, [oldHubMarker, newHubMarker]);
  const hubReports = [];
  for (const hub of hubs) {
    const hasOldMarker = await exists(join(hub, oldHubMarker));
    const hasNewMarker = await exists(join(hub, newHubMarker));
    const hasOldBaseline = await exists(join(hub, '.git', 'info', oldBaseline));
    let hasOldAgentsBlock = false;
    try {
      const agents = await readFile(join(hub, 'AGENTS.md'), 'utf8');
      hasOldAgentsBlock = agents.includes(oldManagedOpen);
    } catch {
      // AGENTS.md absent
    }
    if (hasOldMarker || hasOldBaseline || hasOldAgentsBlock) {
      hubReports.push({ path: hub, hasOldMarker, hasNewMarker, hasOldBaseline, hasOldAgentsBlock });
    }
  }

  const repoRefReports = [];
  const oldRefPrefix = `refs/${ctx.from}/`;
  for (const repo of repos) {
    try {
      const out = await runGit(repo, ['for-each-ref', '--format=%(refname)', oldRefPrefix]);
      const refs = out.split('\n').filter(Boolean);
      if (refs.length > 0) {
        repoRefReports.push({ path: repo, count: refs.length, sample: refs.slice(0, 3) });
      }
    } catch {
      // Skip non-standard or unreadable git dirs
    }
  }

  const systemdUnit = join(ctx.systemdDir, `${ctx.from}.service`);
  const newSystemdUnit = join(ctx.systemdDir, `${ctx.to}.service`);

  return {
    brand: { from: ctx.from, to: ctx.to, displayFrom: ctx.displayFrom, displayTo: ctx.displayTo },
    directories,
    systemd: {
      fromUnit: systemdUnit,
      fromExists: await exists(systemdUnit),
      toUnit: newSystemdUnit,
      toExists: await exists(newSystemdUnit),
    },
    caddy: {
      appsConfigured: Boolean(config && typeof config === 'object' && config.apps),
      caddyServerName: config?.apps?.caddyServerName ?? `${ctx.from}_apps`,
      caddyAdminUrl: config?.apps?.caddyAdminUrl ?? null,
      recordedGateways: Array.isArray(appGateways?.gateways) ? appGateways.gateways.length : 0,
    },
    federation: {
      configured: Boolean(federation),
      peerCount: Array.isArray(federation?.peers) ? federation.peers.length : 0,
      hasServerId: await exists(join(ctx.fromDirs.state, 'federation-id')),
    },
    extensions,
    tasks: {
      total: activeTasks.length,
      nonArchived: activeTasks.filter((t) => t.state !== 'archived').length,
      worktreesDirExists: await isDirectory(worktreesDir),
      items: activeTasks,
    },
    transcripts: {
      sessionsRoot,
      totalSessionFiles,
      stateBoundSessionDirs: matchingSessionDirs,
    },
    workspaces: {
      roots,
      scannedRepos: repos.length,
      hubsNeedingMigration: hubReports,
      reposWithOldRefs: repoRefReports,
    },
  };
}

function formatReport(report) {
  const lines = [];
  lines.push(`Rebrand migration audit: ${report.brand.from} -> ${report.brand.to}`);
  lines.push('');
  lines.push('XDG directories:');
  for (const [kind, info] of Object.entries(report.directories)) {
    lines.push(`  ${kind.padEnd(6)} ${info.from} (${info.fromExists ? 'present' : 'absent'}) -> ${info.to} (${info.toExists ? 'EXISTS!' : 'free'})`);
  }
  lines.push('');
  lines.push(`Systemd unit: ${report.systemd.fromUnit} (${report.systemd.fromExists ? 'present' : 'absent'})`);
  lines.push(`Extensions (${report.extensions.length}): ${report.extensions.length > 0 ? report.extensions.join(', ') : 'none'}`);
  lines.push(`Federation: ${report.federation.peerCount} peer(s), server-id ${report.federation.hasServerId ? 'present' : 'absent'}`);
  lines.push(`Caddy Apps: ${report.caddy.appsConfigured ? `enabled (${report.caddy.caddyServerName} @ ${report.caddy.caddyAdminUrl})` : 'disabled'}, ${report.caddy.recordedGateways} recorded gateway(s)`);
  lines.push(`Tasks: ${report.tasks.total} record(s), ${report.tasks.nonArchived} active/ready`);
  lines.push(`Transcripts: ${report.transcripts.totalSessionFiles} .jsonl file(s) total, ${report.transcripts.stateBoundSessionDirs.length} state-bound session dir(s)`);
  for (const dir of report.transcripts.stateBoundSessionDirs) {
    lines.push(`  - ${dir.name} (${dir.count} file(s))`);
  }
  lines.push(`Workspaces (${report.workspaces.roots.length} root(s), ${report.workspaces.scannedRepos} repo(s)):`);
  lines.push(`  Hubs needing migration: ${report.workspaces.hubsNeedingMigration.length}`);
  for (const hub of report.workspaces.hubsNeedingMigration) {
    const flags = [
      hub.hasOldMarker && 'manifest',
      hub.hasOldAgentsBlock && 'AGENTS.md',
      hub.hasOldBaseline && 'baseline',
    ].filter(Boolean);
    lines.push(`    - ${hub.path} [${flags.join(', ')}]`);
  }
  lines.push(`  Repos with refs/${report.brand.from}/*: ${report.workspaces.reposWithOldRefs.length}`);
  for (const repo of report.workspaces.reposWithOldRefs) {
    lines.push(`    - ${repo.path} (${repo.count} ref(s))`);
  }
  return lines.join('\n');
}

async function main() {
  const options = parseCommonArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const report = await auditHost(options);
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
