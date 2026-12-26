#!/usr/bin/env node

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { buildBrandContext, exists, parseCommonArgs, readJsonIfPresent, rewriteBrandPaths } from './lib.mjs';

const execFileAsync = promisify(execFile);

const USAGE = `Usage: node inspect-service.mjs [options]

Inspect the live pimote user systemd unit, drop-ins, CLI flags, port/bind
settings, and installed runtime, and synthesize the equivalent Bun portable
apiary.service unit file.

Options:
  --unit-file <path>      Read a specific unit file instead of querying systemd
  --portable-dir <path>   Target Apiary portable install directory (default: $XDG_DATA_HOME/apiary/portable)
  --home <path>           Override home directory
  --json                  Emit machine-readable JSON
  -h, --help              Show this help
`;

function splitShellArgs(commandLine) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (const ch of commandLine) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function quoteSystemdArg(token) {
  return /[\s"'\\]/.test(token) ? `"${token.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"` : token;
}

/** Extract server flags from a Node or portable ExecStart command line. */
export function extractServerFlags(execStart) {
  const tokens = splitShellArgs(execStart);
  if (tokens.length === 0) {
    return { launcher: null, flags: [] };
  }

  // Strip systemd prefixes like '-' or '@'.
  const first = tokens[0].replace(/^[-+@!:]+/, '');
  let idx = 1;

  // Handle `node /path/to/bin/pimote.js [start] ...`
  if (/(?:^|\/)(?:node|bun)$/.test(first) && tokens[idx]) {
    idx += 1;
  }

  const launcher = idx === 2 ? tokens[1] : first;
  const rest = tokens.slice(idx);

  // Drop subcommand `start` or `--server` because portable launcher takes `--server`.
  const flags = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (i === 0 && (token === 'start' || token === '--server')) {
      continue;
    }
    if (token === '--server') {
      continue;
    }
    flags.push(token);
  }
  return { launcher, flags };
}

export function parseUnitText(unitText) {
  const sections = {};
  let section = '';
  for (const rawLine of unitText.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }
    const secMatch = /^\[([^\]]+)\]$/.exec(line);
    if (secMatch) {
      section = secMatch[1];
      sections[section] ??= [];
      continue;
    }
    const eq = line.indexOf('=');
    if (eq === -1 || !section) {
      continue;
    }
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    sections[section].push({ key, value });
  }

  const serviceEntries = sections.Service ?? [];
  let execStart = '';
  const environment = [];
  const environmentFiles = [];
  let workingDirectory = '';
  let restart = 'on-failure';
  let restartSec = '3';
  const extraServiceLines = [];

  for (const { key, value } of serviceEntries) {
    if (key === 'ExecStart') {
      if (value) {
        execStart = value;
      }
    } else if (key === 'Environment') {
      environment.push(value);
    } else if (key === 'EnvironmentFile') {
      environmentFiles.push(value);
    } else if (key === 'WorkingDirectory') {
      workingDirectory = value;
    } else if (key === 'Restart') {
      restart = value;
    } else if (key === 'RestartSec') {
      restartSec = value;
    } else if (key !== 'Type') {
      extraServiceLines.push(`${key}=${value}`);
    }
  }

  return {
    execStart,
    environment,
    environmentFiles,
    workingDirectory,
    restart,
    restartSec,
    extraServiceLines,
  };
}

function parseEnvFilePort(raw, prefix) {
  for (const line of raw.split('\n')) {
    const match = new RegExp(`^\\s*(?:export\\s+)?${prefix}_PORT=(\\d+)\\s*$`).exec(line);
    if (match) {
      return Number.parseInt(match[1], 10);
    }
  }
  return undefined;
}

export function resolvePortAndHost(flags, envFilesRaw, config) {
  let port;
  let loopback = false;

  for (let i = 0; i < flags.length; i += 1) {
    if ((flags[i] === '--port' || flags[i] === '-p') && flags[i + 1]) {
      const parsed = Number.parseInt(flags[i + 1], 10);
      if (Number.isInteger(parsed)) {
        port = parsed;
      }
      i += 1;
    } else if (flags[i].startsWith('--port=')) {
      const parsed = Number.parseInt(flags[i].slice('--port='.length), 10);
      if (Number.isInteger(parsed)) {
        port = parsed;
      }
    } else if (flags[i] === '--loopback') {
      loopback = true;
    }
  }

  if (port === undefined) {
    for (const raw of envFilesRaw) {
      port = parseEnvFilePort(raw, 'PIMOTE') ?? parseEnvFilePort(raw, 'APIARY');
      if (port !== undefined) {
        break;
      }
    }
  }

  if (port === undefined && typeof config?.port === 'number') {
    port = config.port;
  }

  return { port: port ?? 3000, host: '127.0.0.1', loopback };
}

export function renderApiaryUnit(parsed, portableDir, ctx) {
  const { flags } = extractServerFlags(parsed.execStart);
  const launcher = join(portableDir, 'apiary');
  const execParts = [launcher, '--server', ...flags].map(quoteSystemdArg);

  const rewrittenEnvFiles = parsed.environmentFiles.map((entry) => {
    const optional = entry.startsWith('-');
    const rawPath = optional ? entry.slice(1) : entry;
    const nextPath = rewriteBrandPaths(rawPath, ctx);
    return `${optional ? '-' : ''}${nextPath}`;
  });
  if (rewrittenEnvFiles.length === 0) {
    rewrittenEnvFiles.push(`-${join(ctx.toDirs.config, 'env')}`);
  }

  const rewrittenEnv = parsed.environment.map((entry) => {
    let next = entry.replace(/^PIMOTE_/, 'APIARY_');
    for (const [oldDir, newDir] of [
      [ctx.fromDirs.state, ctx.toDirs.state],
      [ctx.fromDirs.config, ctx.toDirs.config],
      [ctx.fromDirs.cache, ctx.toDirs.cache],
      [ctx.fromDirs.data, ctx.toDirs.data],
    ]) {
      next = next.replaceAll(oldDir, newDir);
    }
    return next;
  });

  const lines = [
    '[Unit]',
    'Description=apiary server (portable)',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${portableDir}`,
    `ExecStart=${execParts.join(' ')}`,
    `Restart=${parsed.restart || 'on-failure'}`,
    `RestartSec=${parsed.restartSec || '3'}`,
    ...rewrittenEnv.map((e) => `Environment=${e}`),
    ...rewrittenEnvFiles.map((f) => `EnvironmentFile=${f}`),
    ...parsed.extraServiceLines,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ];
  return lines.join('\n');
}

async function querySystemd(args) {
  try {
    const { stdout } = await execFileAsync('systemctl', ['--user', ...args], { maxBuffer: 4 * 1024 * 1024 });
    return stdout;
  } catch {
    return null;
  }
}

async function probeInstallation(launcher) {
  if (!launcher || !(await exists(launcher))) {
    return null;
  }
  const cmd = launcher.endsWith('.js') ? process.execPath : launcher;
  const prefix = launcher.endsWith('.js') ? [launcher] : [];
  try {
    const { stdout } = await execFileAsync(cmd, [...prefix, 'installation', 'info', '--json'], { timeout: 5000 });
    return JSON.parse(stdout);
  } catch {
    for (const versionArg of ['version', '--version']) {
      try {
        const { stdout } = await execFileAsync(cmd, [...prefix, versionArg], { timeout: 5000 });
        return { version: stdout.trim(), distribution: 'legacy-npm' };
      } catch {
        // try next fallback
      }
    }
    return null;
  }
}

export async function inspectService(options) {
  const ctx = buildBrandContext(options);
  const portableDir = options.portableDir || join(ctx.toDirs.data, 'portable');
  const defaultUnitPath = join(ctx.systemdDir, `${ctx.from}.service`);

  let unitText = '';
  let fragmentPath = options.unitFile || defaultUnitPath;
  let dropInPaths = [];
  let activeState = 'unknown';
  let unitFileState = 'unknown';

  if (options.unitFile) {
    unitText = await readFile(options.unitFile, 'utf8');
  } else {
    const showOut = await querySystemd(['show', `${ctx.from}.service`, '-p', 'FragmentPath', '-p', 'DropInPaths', '-p', 'ActiveState', '-p', 'UnitFileState']);
    if (showOut) {
      for (const line of showOut.split('\n')) {
        const eq = line.indexOf('=');
        if (eq === -1) {
          continue;
        }
        const key = line.slice(0, eq);
        const value = line.slice(eq + 1).trim();
        if (key === 'FragmentPath' && value) {
          fragmentPath = value;
        } else if (key === 'DropInPaths' && value) {
          dropInPaths = value.split(/\s+/).filter(Boolean);
        } else if (key === 'ActiveState') {
          activeState = value;
        } else if (key === 'UnitFileState') {
          unitFileState = value;
        }
      }
    }
    const catOut = await querySystemd(['cat', `${ctx.from}.service`]);
    if (catOut) {
      unitText = catOut;
    } else if (await exists(fragmentPath)) {
      unitText = await readFile(fragmentPath, 'utf8');
    }
  }

  const parsed = parseUnitText(unitText);
  const { launcher, flags } = extractServerFlags(parsed.execStart);

  const envFilesRaw = [];
  for (const entry of parsed.environmentFiles) {
    const filePath = entry.startsWith('-') ? entry.slice(1) : entry;
    if (await exists(filePath)) {
      envFilesRaw.push(await readFile(filePath, 'utf8'));
    }
  }
  const config =
    (await readJsonIfPresent(join(ctx.fromDirs.config, 'config.json'))) ??
    (await readJsonIfPresent(join(ctx.toDirs.config, 'config.json')));
  const endpoint = resolvePortAndHost(flags, envFilesRaw, config);
  const installation = await probeInstallation(launcher);
  const targetUnitPath = join(dirname(fragmentPath || defaultUnitPath), `${ctx.to}.service`);
  const generatedUnit = renderApiaryUnit(parsed, portableDir, ctx);

  return {
    unitFound: unitText.length > 0,
    fragmentPath,
    dropInPaths,
    activeState,
    unitFileState,
    launcher,
    flags,
    installation,
    endpoint,
    portableDir,
    targetUnitPath,
    generatedUnit,
  };
}

async function main() {
  const options = parseCommonArgs(process.argv.slice(2), {
    unitFile: { flag: '--unit-file', type: 'string', default: undefined },
    portableDir: { flag: '--portable-dir', type: 'string', default: undefined },
  });
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const info = await inspectService(options);
  if (options.json) {
    console.log(JSON.stringify(info, null, 2));
    return;
  }
  console.log(`Live unit: ${info.fragmentPath} (${info.activeState} / ${info.unitFileState})`);
  console.log(`Drop-ins: ${info.dropInPaths.length > 0 ? info.dropInPaths.join(', ') : 'none'}`);
  console.log(`Launcher: ${info.launcher ?? '(none)'}`);
  console.log(`Flags: ${info.flags.length > 0 ? info.flags.join(' ') : '(none)'}`);
  console.log(`Health endpoint: http://${info.endpoint.host}:${info.endpoint.port}/health`);
  console.log(`Target unit: ${info.targetUnitPath}`);
  const redacted = info.generatedUnit.replaceAll(/^(Environment=[^=\s]+=).+$/gm, '$1<redacted>');
  console.log('\n--- Generated apiary.service (env values redacted) ---\n' + redacted);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
