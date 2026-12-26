#!/usr/bin/env node

import { readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import {
  buildBrandContext,
  copyTree,
  encodeSessionDirName,
  exists,
  isDirectory,
  parseCommonArgs,
  readJsonIfPresent,
  rewriteBrandPaths,
  rewriteThemeId,
  runGit,
  writeFileAtomic,
  writeJsonAtomic,
} from './lib.mjs';

const USAGE = `Usage: node migrate-host-state.mjs --to <new-name> [options]

Migrate XDG config, state, and cache directories, rewrite persisted JSON state
and env files, repair moved task git worktrees, and optionally remove the old
Caddy Apps server block. Run while the server is stopped.
Dry-run by default; pass --apply to make changes.

Options:
  --from <name>           Old lowercase brand slug (default: pimote)
  --to <name>             New lowercase brand slug (required)
  --display-from <label>  Old display name for appName match (default: Title Case of --from)
  --display-to <label>    New display name for appName rewrite (default: Title Case of --to)
  --mode <move|copy>      Move or copy XDG directories (default: move)
  --clean-caddy           Delete old Caddy Apps server block via Caddy loopback admin API
  --apply                 Apply changes (default: dry-run)
  --home <path>           Override home directory
  --agent-dir <path>      Override Pi agent directory (default: ~/.pi/agent)
  --json                  Emit machine-readable JSON
  -h, --help              Show this help
`;

function rewriteEncodedSessionPath(sessionFilePath, ctx) {
  if (typeof sessionFilePath !== 'string') {
    return sessionFilePath;
  }
  const sessionsRoot = join(ctx.agentDir, 'sessions');
  const normalizedRoot = resolve(sessionsRoot);
  const resolved = resolve(sessionFilePath);
  if (!resolved.startsWith(normalizedRoot + sep)) {
    return sessionFilePath;
  }
  const rel = resolved.slice(normalizedRoot.length + 1);
  const slashIdx = rel.indexOf(sep);
  if (slashIdx === -1) {
    return sessionFilePath;
  }
  const dirName = rel.slice(0, slashIdx);
  const rest = rel.slice(slashIdx + 1);
  const pairs = [
    [ctx.fromDirs.state, ctx.toDirs.state],
    [ctx.fromDirs.config, ctx.toDirs.config],
    [ctx.fromDirs.cache, ctx.toDirs.cache],
    [ctx.fromDirs.data, ctx.toDirs.data],
  ];
  for (const [oldDir, newDir] of pairs) {
    const oldPrefix = encodeSessionDirName(oldDir, ctx.home).slice(0, -2);
    const newPrefix = encodeSessionDirName(newDir, ctx.home).slice(0, -2);
    if (dirName === `${oldPrefix}--` || dirName.startsWith(`${oldPrefix}-`)) {
      const nextDir = `${newPrefix}${dirName.slice(oldPrefix.length)}`;
      return join(normalizedRoot, nextDir, rest);
    }
  }
  return sessionFilePath;
}

function rewriteFederatedWorkspacePath(pathValue, ctx) {
  if (typeof pathValue !== 'string') {
    return pathValue;
  }
  const fedPrefix = `/.${ctx.from}/`;
  if (pathValue.startsWith(fedPrefix)) {
    return `/.${ctx.to}/${pathValue.slice(fedPrefix.length)}`;
  }
  return rewriteBrandPaths(pathValue, ctx);
}

function transformConfig(doc, ctx) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { changed: false, next: doc };
  }
  const next = structuredClone(doc);
  let changed = false;

  if (typeof next.managerRoot === 'string') {
    const rewritten = rewriteBrandPaths(next.managerRoot, ctx);
    if (rewritten !== next.managerRoot) {
      next.managerRoot = rewritten;
      changed = true;
    }
  }
  if (typeof next.defaultTheme === 'string') {
    const rewritten = rewriteThemeId(next.defaultTheme, ctx.from, ctx.to);
    if (rewritten !== next.defaultTheme) {
      next.defaultTheme = rewritten;
      changed = true;
    }
  }
  if (next.appName === ctx.displayFrom) {
    next.appName = ctx.displayTo;
    changed = true;
  }
  if (next.vapidEmail === `${ctx.from}@localhost`) {
    next.vapidEmail = `${ctx.to}@localhost`;
    changed = true;
  }
  if (next.apps && typeof next.apps === 'object' && next.apps.caddyServerName === `${ctx.from}_apps`) {
    next.apps.caddyServerName = `${ctx.to}_apps`;
    changed = true;
  }
  if (Array.isArray(next.personaExtensions)) {
    const updated = next.personaExtensions.map((entry) => (typeof entry === 'string' ? rewriteBrandPaths(entry, ctx) : entry));
    if (JSON.stringify(updated) !== JSON.stringify(next.personaExtensions)) {
      next.personaExtensions = updated;
      changed = true;
    }
  }
  return { changed, next };
}

function transformThemes(doc, ctx) {
  if (!doc || typeof doc !== 'object') {
    return { changed: false, next: doc };
  }
  const next = structuredClone(doc);
  let changed = false;
  const list = Array.isArray(next.themes) ? next.themes : Array.isArray(next) ? next : [];
  for (const theme of list) {
    if (theme && typeof theme === 'object' && typeof theme.extends === 'string') {
      const rewritten = rewriteThemeId(theme.extends, ctx.from, ctx.to);
      if (rewritten !== theme.extends) {
        theme.extends = rewritten;
        changed = true;
      }
    }
  }
  return { changed, next };
}

function transformEnvText(raw, ctx) {
  const envRe = new RegExp(`^(\\s*(?:export\\s+)?)${ctx.envFrom}_([A-Z0-9_]+)(=.*)$`);
  let changed = false;
  const lines = raw.split('\n').map((line) => {
    let next = line;
    const match = envRe.exec(next);
    if (match) {
      next = `${match[1]}${ctx.envTo}_${match[2]}${match[3]}`;
    }
    for (const [oldDir, newDir] of [
      [ctx.fromDirs.state, ctx.toDirs.state],
      [ctx.fromDirs.config, ctx.toDirs.config],
      [ctx.fromDirs.cache, ctx.toDirs.cache],
      [ctx.fromDirs.data, ctx.toDirs.data],
    ]) {
      if (next.includes(oldDir)) {
        next = next.replaceAll(oldDir, newDir);
      }
    }
    if (next !== line) {
      changed = true;
    }
    return next;
  });
  return { changed, next: lines.join('\n') };
}

function transformUserProfiles(doc, ctx) {
  if (!doc || typeof doc !== 'object' || !doc.users || typeof doc.users !== 'object') {
    return { changed: false, next: doc };
  }
  const next = structuredClone(doc);
  let changed = false;
  for (const profile of Object.values(next.users)) {
    if (!profile || typeof profile !== 'object') {
      continue;
    }
    if (typeof profile.selectedThemeId === 'string') {
      const rewritten = rewriteThemeId(profile.selectedThemeId, ctx.from, ctx.to);
      if (rewritten !== profile.selectedThemeId) {
        profile.selectedThemeId = rewritten;
        changed = true;
      }
    }
    for (const listKey of ['sessions', 'views']) {
      if (!Array.isArray(profile[listKey])) {
        continue;
      }
      for (const item of profile[listKey]) {
        if (item && typeof item === 'object' && typeof item.workspacePath === 'string') {
          const rewritten = rewriteFederatedWorkspacePath(item.workspacePath, ctx);
          if (rewritten !== item.workspacePath) {
            item.workspacePath = rewritten;
            changed = true;
          }
        }
      }
    }
  }
  return { changed, next };
}

function transformRegistry(doc, ctx) {
  if (!doc || typeof doc !== 'object' || !doc.overrides || typeof doc.overrides !== 'object') {
    return { changed: false, next: doc };
  }
  const nextOverrides = {};
  let changed = false;
  for (const [key, value] of Object.entries(doc.overrides)) {
    const rewritten = rewriteBrandPaths(key, ctx);
    if (rewritten !== key) {
      changed = true;
    }
    nextOverrides[rewritten] = value;
  }
  return { changed, next: { ...doc, overrides: nextOverrides } };
}

function transformSessionMetadata(doc, ctx) {
  if (!doc || typeof doc !== 'object' || !doc.sessions || typeof doc.sessions !== 'object') {
    return { changed: false, next: doc };
  }
  const nextSessions = {};
  let changed = false;
  for (const [key, value] of Object.entries(doc.sessions)) {
    const rewritten = rewriteEncodedSessionPath(key, ctx);
    if (rewritten !== key) {
      changed = true;
    }
    nextSessions[rewritten] = value;
  }
  return { changed, next: { ...doc, sessions: nextSessions } };
}

function transformRotation(doc, ctx) {
  if (!doc || typeof doc !== 'object') {
    return { changed: false, next: doc };
  }
  const next = structuredClone(doc);
  let changed = false;
  const mapObj = next.sessions && typeof next.sessions === 'object' ? next.sessions : next;
  for (const value of Object.values(mapObj)) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    if (typeof value.file === 'string') {
      const rewritten = rewriteEncodedSessionPath(value.file, ctx);
      if (rewritten !== value.file) {
        value.file = rewritten;
        changed = true;
      }
    }
    if (typeof value.anchor === 'string') {
      try {
        const parsed = JSON.parse(value.anchor);
        if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
          const rewrittenCwd = rewriteBrandPaths(parsed[0], ctx);
          if (rewrittenCwd !== parsed[0]) {
            parsed[0] = rewrittenCwd;
            value.anchor = JSON.stringify(parsed);
            changed = true;
          }
        }
      } catch {
        // Leave non-JSON anchors untouched
      }
    }
  }
  return { changed, next };
}

function transformTaskRecord(doc, ctx) {
  if (!doc || typeof doc !== 'object') {
    return { changed: false, next: doc };
  }
  const next = structuredClone(doc);
  let changed = false;
  if (typeof next.path === 'string') {
    const rewritten = rewriteBrandPaths(next.path, ctx);
    if (rewritten !== next.path) {
      next.path = rewritten;
      changed = true;
    }
  }
  if (typeof next.primary === 'string') {
    const rewritten = rewriteBrandPaths(next.primary, ctx);
    if (rewritten !== next.primary) {
      next.primary = rewritten;
      changed = true;
    }
  }
  if (Array.isArray(next.checkouts)) {
    for (const checkout of next.checkouts) {
      if (checkout && typeof checkout === 'object' && typeof checkout.source === 'string') {
        const rewritten = rewriteBrandPaths(checkout.source, ctx);
        if (rewritten !== checkout.source) {
          checkout.source = rewritten;
          changed = true;
        }
      }
    }
  }
  return { changed, next };
}

function transformApps(doc, ctx) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.apps)) {
    return { changed: false, next: doc };
  }
  const next = structuredClone(doc);
  let changed = false;
  for (const app of next.apps) {
    if (app && typeof app === 'object' && typeof app.workspacePath === 'string') {
      const rewritten = rewriteBrandPaths(app.workspacePath, ctx);
      if (rewritten !== app.workspacePath) {
        app.workspacePath = rewritten;
        changed = true;
      }
    }
  }
  return { changed, next };
}

function transformAppGateways(doc, ctx) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.gateways)) {
    return { changed: false, next: doc };
  }
  const next = structuredClone(doc);
  let changed = false;
  for (const gateway of next.gateways) {
    if (gateway && typeof gateway === 'object' && gateway.caddyServerName === `${ctx.from}_apps`) {
      gateway.caddyServerName = `${ctx.to}_apps`;
      changed = true;
    }
  }
  return { changed, next };
}

function transformStaticHost(doc, ctx) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.entries)) {
    return { changed: false, next: doc };
  }
  const next = structuredClone(doc);
  let changed = false;
  for (const entry of next.entries) {
    if (entry && typeof entry === 'object' && typeof entry.folderPath === 'string') {
      const rewritten = rewriteBrandPaths(entry.folderPath, ctx);
      if (rewritten !== entry.folderPath) {
        entry.folderPath = rewritten;
        changed = true;
      }
    }
  }
  return { changed, next };
}

function transformFileDownloads(doc, ctx) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.downloads)) {
    return { changed: false, next: doc };
  }
  const next = structuredClone(doc);
  let changed = false;
  for (const item of next.downloads) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    for (const key of ['sourcePath', 'workspaceRoot']) {
      if (typeof item[key] === 'string') {
        const rewritten = rewriteBrandPaths(item[key], ctx);
        if (rewritten !== item[key]) {
          item[key] = rewritten;
          changed = true;
        }
      }
    }
  }
  return { changed, next };
}

async function moveOrCopyDir(source, destination, mode, apply) {
  const srcExists = await exists(source);
  const dstExists = await exists(destination);
  if (!srcExists) {
    return { status: dstExists ? 'already-at-destination' : 'absent', source, destination };
  }
  if (dstExists) {
    throw new Error(`Destination already exists while source is still present: ${destination} (resolve or remove before retrying)`);
  }
  if (apply) {
    if (mode === 'copy') {
      await copyTree(source, destination);
    } else {
      await rename(source, destination).catch(async (error) => {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'EXDEV') {
          await copyTree(source, destination);
          await rm(source, { recursive: true, force: true });
          return;
        }
        throw error;
      });
    }
  }
  return { status: mode === 'copy' ? 'copied' : 'moved', source, destination };
}

async function cleanOldCaddyServers(gatewaysDoc, configDoc, ctx, apply) {
  const targets = new Map();
  if (gatewaysDoc && Array.isArray(gatewaysDoc.gateways)) {
    for (const gw of gatewaysDoc.gateways) {
      if (gw && typeof gw.caddyAdminUrl === 'string' && typeof gw.caddyServerName === 'string' && gw.caddyServerName === `${ctx.from}_apps`) {
        targets.set(`${gw.caddyAdminUrl}|${gw.caddyServerName}`, { adminUrl: gw.caddyAdminUrl, serverName: gw.caddyServerName });
      }
    }
  }
  if (configDoc?.apps?.caddyAdminUrl && (configDoc.apps.caddyServerName ?? `${ctx.from}_apps`) === `${ctx.from}_apps`) {
    const adminUrl = configDoc.apps.caddyAdminUrl;
    targets.set(`${adminUrl}|${ctx.from}_apps`, { adminUrl, serverName: `${ctx.from}_apps` });
  }

  const actions = [];
  for (const { adminUrl, serverName } of targets.values()) {
    const url = new URL(`/config/apps/http/servers/${encodeURIComponent(serverName)}`, adminUrl);
    if (!apply) {
      actions.push({ url: url.href, status: 'would-delete' });
      continue;
    }
    const response = await fetch(url, { method: 'DELETE' });
    if (response.ok || response.status === 404) {
      actions.push({ url: url.href, status: response.status === 404 ? 'already-absent' : 'deleted' });
    } else {
      throw new Error(`Failed to remove Caddy server ${serverName} (${response.status}): ${await response.text()}`);
    }
  }
  return actions;
}

export async function migrateHostState(options) {
  const ctx = buildBrandContext(options);
  const mode = options.mode === 'copy' ? 'copy' : 'move';
  if (options.mode && options.mode !== 'move' && options.mode !== 'copy') {
    throw new Error(`--mode must be "move" or "copy" (got ${JSON.stringify(options.mode)})`);
  }

  // Read pre-move Caddy metadata if cleanup was requested.
  const preConfig =
    (await readJsonIfPresent(join(ctx.fromDirs.config, 'config.json'))) ??
    (await readJsonIfPresent(join(ctx.toDirs.config, 'config.json')));
  const preGateways =
    (await readJsonIfPresent(join(ctx.fromDirs.state, 'app-gateways.json'))) ??
    (await readJsonIfPresent(join(ctx.toDirs.state, 'app-gateways.json')));

  const caddyActions = options.cleanCaddy ? await cleanOldCaddyServers(preGateways, preConfig, ctx, options.apply) : [];

  const dirActions = {};
  for (const kind of ['config', 'state', 'cache']) {
    dirActions[kind] = await moveOrCopyDir(ctx.fromDirs[kind], ctx.toDirs[kind], mode, options.apply);
  }

  // In dry-run mode, read from whichever root currently holds the files so the report is accurate.
  const activeConfigDir = options.apply || (await exists(ctx.toDirs.config)) ? ctx.toDirs.config : ctx.fromDirs.config;
  const activeStateDir = options.apply || (await exists(ctx.toDirs.state)) ? ctx.toDirs.state : ctx.fromDirs.state;

  const fileActions = [];

  async function processJson(relPath, rootDir, transform) {
    const filePath = join(rootDir, relPath);
    const doc = await readJsonIfPresent(filePath);
    if (doc === undefined) {
      return;
    }
    const { changed, next } = transform(doc, ctx);
    if (!changed) {
      return;
    }
    fileActions.push({ path: join(rootDir === activeConfigDir ? ctx.toDirs.config : ctx.toDirs.state, relPath), status: options.apply ? 'rewritten' : 'would-rewrite' });
    if (options.apply) {
      await writeJsonAtomic(filePath, next);
    }
  }

  await processJson('config.json', activeConfigDir, transformConfig);
  await processJson('themes.json', activeConfigDir, transformThemes);

  const envPath = join(activeConfigDir, 'env');
  if (await exists(envPath)) {
    const raw = await readFile(envPath, 'utf8');
    const { changed, next } = transformEnvText(raw, ctx);
    if (changed) {
      fileActions.push({ path: join(ctx.toDirs.config, 'env'), status: options.apply ? 'rewritten' : 'would-rewrite' });
      if (options.apply) {
        await writeFileAtomic(envPath, next);
      }
    }
  }

  await processJson('user-profiles.json', activeStateDir, transformUserProfiles);
  await processJson(join('projects', 'registry.json'), activeStateDir, transformRegistry);
  await processJson('session-metadata.json', activeStateDir, transformSessionMetadata);
  await processJson('rotation.json', activeStateDir, transformRotation);
  await processJson('apps.json', activeStateDir, transformApps);
  await processJson('app-gateways.json', activeStateDir, transformAppGateways);

  const repairedWorktrees = [];
  const recordsDir = join(activeStateDir, 'tasks', 'records');
  if (await isDirectory(recordsDir)) {
    for (const file of (await readdir(recordsDir)).sort()) {
      if (!file.endsWith('.json')) {
        continue;
      }
      const recordPath = join(recordsDir, file);
      const doc = await readJsonIfPresent(recordPath);
      if (!doc) {
        continue;
      }
      const { changed, next } = transformTaskRecord(doc, ctx);
      if (changed) {
        fileActions.push({ path: join(ctx.toDirs.state, 'tasks', 'records', file), status: options.apply ? 'rewritten' : 'would-rewrite' });
        if (options.apply) {
          await writeJsonAtomic(recordPath, next);
        }
      }
      const targetTaskPath = typeof next?.path === 'string' ? next.path : undefined;
      if (next?.state !== 'archived' && targetTaskPath && Array.isArray(next.checkouts)) {
        for (let idx = 0; idx < next.checkouts.length; idx += 1) {
          const checkout = next.checkouts[idx];
          if (!checkout || checkout.mode !== 'worktree' || typeof checkout.source !== 'string') {
            continue;
          }
          const wtPath = idx === 0 ? targetTaskPath : join(targetTaskPath, checkout.name);
          const wtExistsNow = options.apply ? await exists(wtPath) : await exists(idx === 0 ? doc.path : join(doc.path, checkout.name));
          if (!wtExistsNow) {
            continue;
          }
          if (options.apply && (await isDirectory(checkout.source))) {
            await runGit(checkout.source, ['worktree', 'repair', wtPath]);
          }
          repairedWorktrees.push({ repo: checkout.source, worktree: wtPath, status: options.apply ? 'repaired' : 'would-repair' });
        }
      }
    }
  }

  for (const [subDir, transform] of [
    ['static-host', transformStaticHost],
    ['file-downloads', transformFileDownloads],
  ]) {
    const dir = join(activeStateDir, subDir);
    if (await isDirectory(dir)) {
      for (const file of (await readdir(dir)).sort()) {
        if (file.endsWith('.json')) {
          await processJson(join(subDir, file), activeStateDir, transform);
        }
      }
    }
  }

  return {
    applied: options.apply,
    mode,
    from: ctx.from,
    to: ctx.to,
    directories: dirActions,
    caddy: caddyActions,
    files: fileActions,
    worktrees: repairedWorktrees,
  };
}

function formatSummary(result) {
  const badge = result.applied ? 'APPLIED' : 'DRY RUN';
  const lines = [`[${badge}] Host state migration (${result.from} -> ${result.to}, mode=${result.mode})`];
  for (const [kind, info] of Object.entries(result.directories)) {
    lines.push(`  dir:${kind.padEnd(7)} ${info.status}: ${info.source} -> ${info.destination}`);
  }
  if (result.caddy.length > 0) {
    lines.push(`Caddy cleanups: ${result.caddy.length}`);
    for (const item of result.caddy) {
      lines.push(`  - ${item.status}: ${item.url}`);
    }
  }
  lines.push(`Files rewritten: ${result.files.length}`);
  for (const file of result.files) {
    lines.push(`  - ${file.status}: ${file.path}`);
  }
  lines.push(`Task worktrees repaired: ${result.worktrees.length}`);
  for (const wt of result.worktrees) {
    lines.push(`  - ${wt.status}: ${wt.worktree} (source: ${wt.repo})`);
  }
  return lines.join('\n');
}

async function main() {
  const options = parseCommonArgs(process.argv.slice(2), {
    mode: { flag: '--mode', type: 'string', default: 'move' },
    cleanCaddy: { flag: '--clean-caddy', type: 'boolean', default: false },
  });
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const result = await migrateHostState(options);
  console.log(options.json ? JSON.stringify(result, null, 2) : formatSummary(result));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
