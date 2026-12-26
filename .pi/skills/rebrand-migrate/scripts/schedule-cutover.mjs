#!/usr/bin/env node

import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { inspectService } from './inspect-service.mjs';
import { buildBrandContext, exists, parseCommonArgs, writeJsonAtomic } from './lib.mjs';

const execFileAsync = promisify(execFile);

const USAGE = `Usage: node schedule-cutover.mjs [options]

Write a durable cutover plan and schedule cutover-runner.mjs in an independent
systemd-run --user transient unit so Pimote Manager can finish its reply cleanly
before pimote.service is stopped. Dry-run by default; pass --apply to schedule.

Options:
  --portable-dir <path>     Staged Apiary portable directory (default: $XDG_DATA_HOME/apiary/portable)
  --unit-file <path>        Inspect a specific unit file instead of querying systemd
  --delay <seconds>         Delay before cutover starts so Manager's turn settles (default: 5)
  --health-timeout <secs>   Health check timeout in seconds (default: 30)
  --clean-caddy             Remove pimote_apps Caddy server block during cutover
  --commit-hubs             Commit tracked hub manifest/AGENTS.md changes in hub repos
  --all-tools               Rewrite every pimote_* tool name in transcripts
  --skip-workspaces         Skip workspace/hub/ref migration
  --apply                   Write plan.json and schedule transient systemd unit
  --home <path>             Override home directory
  --agent-dir <path>        Override Pi agent directory (default: ~/.pi/agent)
  --json                    Emit machine-readable JSON
  -h, --help                Show this help
`;

export async function scheduleCutover(options) {
  const ctx = buildBrandContext(options);
  const portableDir = resolve(options.portableDir || join(ctx.toDirs.data, 'portable'));
  const launcher = join(portableDir, process.platform === 'win32' ? 'apiary.cmd' : 'apiary');
  if (options.apply && !(await exists(launcher))) {
    throw new Error(`Staged Apiary portable launcher not found at ${launcher}. Run stage-portable.mjs --apply first.`);
  }

  const serviceInfo = await inspectService({ ...options, portableDir });
  const delaySeconds = Number.parseInt(String(options.delay ?? '5'), 10);
  const healthTimeoutSeconds = Number.parseInt(String(options.healthTimeout ?? '30'), 10);
  const planPath = join(options.xdgStateHome, 'apiary-migration', 'plan.json');
  const runnerPath = join(import.meta.dirname, 'cutover-runner.mjs');

  const plan = {
    createdAt: new Date().toISOString(),
    portableDir,
    sourceUnitPath: serviceInfo.fragmentPath,
    dropInPaths: serviceInfo.dropInPaths,
    targetUnitPath: serviceInfo.targetUnitPath,
    generatedUnit: serviceInfo.generatedUnit,
    healthUrl: `http://${serviceInfo.endpoint.host}:${serviceInfo.endpoint.port}/health`,
    healthTimeoutSeconds,
    cleanCaddy: Boolean(options.cleanCaddy),
    commitHubs: Boolean(options.commitHubs),
    allTools: Boolean(options.allTools),
    skipWorkspaces: Boolean(options.skipWorkspaces),
    skipSystemd: false,
    home: options.home,
    xdgConfigHome: options.xdgConfigHome,
    xdgStateHome: options.xdgStateHome,
    xdgCacheHome: options.xdgCacheHome,
    xdgDataHome: options.xdgDataHome,
    agentDir: options.agentDir,
    roots: options.roots,
  };

  const unitName = `apiary-migration-cutover-${Date.now()}`;
  const systemdArgs = [
    '--user',
    `--unit=${unitName}`,
    '--description=Apiary migration cutover',
    `--on-active=${delaySeconds}s`,
    '--timer-property=AccuracySec=1s',
    '--collect',
    process.execPath,
    runnerPath,
    '--plan',
    planPath,
  ];

  if (options.apply) {
    await writeJsonAtomic(planPath, plan, 0o600);
    await execFileAsync('systemd-run', systemdArgs);
  }

  return {
    applied: options.apply,
    unitName,
    delaySeconds,
    planPath,
    outcomePath: join(options.xdgStateHome, 'apiary-migration', 'outcome.json'),
    healthUrl: plan.healthUrl,
    portableDir,
    command: ['systemd-run', ...systemdArgs].join(' '),
  };
}

async function main() {
  const options = parseCommonArgs(process.argv.slice(2), {
    portableDir: { flag: '--portable-dir', type: 'string', default: undefined },
    unitFile: { flag: '--unit-file', type: 'string', default: undefined },
    delay: { flag: '--delay', type: 'string', default: '5' },
    healthTimeout: { flag: '--health-timeout', type: 'string', default: '30' },
    cleanCaddy: { flag: '--clean-caddy', type: 'boolean', default: false },
    commitHubs: { flag: '--commit-hubs', type: 'boolean', default: false },
    allTools: { flag: '--all-tools', type: 'boolean', default: false },
    skipWorkspaces: { flag: '--skip-workspaces', type: 'boolean', default: false },
  });
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const result = await scheduleCutover(options);
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const badge = result.applied ? 'SCHEDULED' : 'DRY RUN';
  console.log(`[${badge}] Cutover unit: ${result.unitName} (starts in ${result.delaySeconds}s)`);
  console.log(`Plan: ${result.planPath}`);
  console.log(`Outcome: ${result.outcomePath}`);
  console.log(`Health check: ${result.healthUrl}`);
  console.log(`Command: ${result.command}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
