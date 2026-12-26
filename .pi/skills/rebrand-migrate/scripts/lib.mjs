import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;

export function validateBrandName(value, flag) {
  if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
    throw new Error(`${flag} must be a lowercase identifier matching ${NAME_PATTERN} (got ${JSON.stringify(value)})`);
  }
  return value;
}

export function titleCaseBrand(slug) {
  return slug
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function envPrefixFor(slug) {
  return slug.replaceAll('-', '_').toUpperCase();
}

export function parseCommonArgs(argv, extraFlags = {}) {
  const options = {
    from: 'pimote',
    to: undefined,
    displayFrom: undefined,
    displayTo: undefined,
    apply: false,
    json: false,
    help: false,
    home: homedir(),
    xdgConfigHome: process.env.XDG_CONFIG_HOME || undefined,
    xdgStateHome: process.env.XDG_STATE_HOME || undefined,
    xdgCacheHome: process.env.XDG_CACHE_HOME || undefined,
    xdgDataHome: process.env.XDG_DATA_HOME || undefined,
    agentDir: process.env.PI_CODING_AGENT_DIR || undefined,
    roots: [],
    ...Object.fromEntries(Object.entries(extraFlags).map(([k, v]) => [k, v.default])),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--apply') {
      options.apply = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.apply = false;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }

    const takeValue = () => {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return next;
    };

    if (arg === '--from') {
      options.from = takeValue();
      continue;
    }
    if (arg === '--to') {
      options.to = takeValue();
      continue;
    }
    if (arg === '--display-from') {
      options.displayFrom = takeValue();
      continue;
    }
    if (arg === '--display-to') {
      options.displayTo = takeValue();
      continue;
    }
    if (arg === '--home') {
      options.home = resolve(takeValue());
      continue;
    }
    if (arg === '--xdg-config-home') {
      options.xdgConfigHome = resolve(takeValue());
      continue;
    }
    if (arg === '--xdg-state-home') {
      options.xdgStateHome = resolve(takeValue());
      continue;
    }
    if (arg === '--xdg-cache-home') {
      options.xdgCacheHome = resolve(takeValue());
      continue;
    }
    if (arg === '--xdg-data-home') {
      options.xdgDataHome = resolve(takeValue());
      continue;
    }
    if (arg === '--agent-dir') {
      options.agentDir = resolve(takeValue());
      continue;
    }
    if (arg === '--root') {
      options.roots.push(expandHome(takeValue(), options.home));
      continue;
    }

    const matchedExtra = Object.entries(extraFlags).find(([, spec]) => spec.flag === arg);
    if (matchedExtra) {
      const [key, spec] = matchedExtra;
      options[key] = spec.type === 'boolean' ? true : takeValue();
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  if (options.help) {
    return options;
  }

  options.from = validateBrandName(options.from, '--from');
  options.to = validateBrandName(options.to, '--to');
  if (options.from === options.to) {
    throw new Error('--from and --to must differ');
  }
  options.displayFrom = options.displayFrom || titleCaseBrand(options.from);
  options.displayTo = options.displayTo || titleCaseBrand(options.to);
  options.xdgConfigHome = options.xdgConfigHome || join(options.home, '.config');
  options.xdgStateHome = options.xdgStateHome || join(options.home, '.local', 'state');
  options.xdgCacheHome = options.xdgCacheHome || join(options.home, '.cache');
  options.xdgDataHome = options.xdgDataHome || join(options.home, '.local', 'share');
  options.agentDir = options.agentDir || join(options.home, '.pi', 'agent');
  return options;
}

export function buildBrandContext(options) {
  const from = options.from;
  const to = options.to;
  return {
    from,
    to,
    displayFrom: options.displayFrom,
    displayTo: options.displayTo,
    envFrom: envPrefixFor(from),
    envTo: envPrefixFor(to),
    home: options.home,
    agentDir: options.agentDir,
    fromDirs: {
      config: join(options.xdgConfigHome, from),
      state: join(options.xdgStateHome, from),
      cache: join(options.xdgCacheHome, from),
      data: join(options.xdgDataHome, from),
    },
    toDirs: {
      config: join(options.xdgConfigHome, to),
      state: join(options.xdgStateHome, to),
      cache: join(options.xdgCacheHome, to),
      data: join(options.xdgDataHome, to),
    },
    systemdDir: join(options.xdgConfigHome, 'systemd', 'user'),
  };
}

export function expandHome(value, home = homedir()) {
  if (value === '~') {
    return home;
  }
  if (value.startsWith('~/')) {
    return join(home, value.slice(2));
  }
  return resolve(value);
}

/** Mirrors Pi's getDefaultSessionDir() encoding so session folders match Pi's lookup. */
export function encodeSessionDirName(cwd, home = homedir()) {
  const resolved = expandHome(cwd, home);
  return `--${resolved.replace(/^[/\\]/, '').replaceAll(/[/\\:]/g, '-')}--`;
}

export function sessionDirFor(cwd, agentDir, home = homedir()) {
  return join(agentDir, 'sessions', encodeSessionDirName(cwd, home));
}

/** Rewrite a path if it equals or descends from oldPrefix. Preserves leading `~/` when input used `~/`. */
export function rewritePathPrefix(input, oldPrefix, newPrefix, home = homedir()) {
  if (typeof input !== 'string' || input.length === 0) {
    return input;
  }
  const usedTilde = input === '~' || input.startsWith('~/');
  const expanded = usedTilde ? expandHome(input, home) : input;
  if (!isAbsolute(expanded)) {
    return input;
  }
  const normalizedOld = resolve(oldPrefix);
  const normalizedNew = resolve(newPrefix);
  if (expanded !== normalizedOld && !expanded.startsWith(normalizedOld + sep)) {
    return input;
  }
  const suffix = expanded.slice(normalizedOld.length);
  const replaced = normalizedNew + suffix;
  if (usedTilde && (replaced === home || replaced.startsWith(home + sep))) {
    return replaced === home ? '~' : `~/${relative(home, replaced)}`;
  }
  return replaced;
}

export function rewriteBrandPaths(input, ctx) {
  let out = input;
  const pairs = [
    [ctx.fromDirs.state, ctx.toDirs.state],
    [ctx.fromDirs.config, ctx.toDirs.config],
    [ctx.fromDirs.cache, ctx.toDirs.cache],
    [ctx.fromDirs.data, ctx.toDirs.data],
  ];
  for (const [oldDir, newDir] of pairs) {
    out = rewritePathPrefix(out, oldDir, newDir, ctx.home);
  }
  return out;
}

export function rewriteThemeId(id, from, to) {
  if (typeof id !== 'string') {
    return id;
  }
  const prefix = `${from}/`;
  return id.startsWith(prefix) ? `${to}/${id.slice(prefix.length)}` : id;
}

export async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export async function readJsonIfPresent(path) {
  try {
    const raw = await readFile(path, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export async function writeFileAtomic(path, content, mode) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.migrate.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, content, mode === undefined ? { encoding: 'utf8' } : { encoding: 'utf8', mode });
  await rename(tmp, path);
}

export async function writeJsonAtomic(path, value) {
  await writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function copyTree(source, destination) {
  const info = await lstat(source);
  if (info.isSymbolicLink()) {
    const { readlink } = await import('node:fs/promises');
    const target = await readlink(source);
    await mkdir(dirname(destination), { recursive: true });
    await rm(destination, { force: true });
    await symlink(target, destination);
    return;
  }
  if (info.isDirectory()) {
    await mkdir(destination, { recursive: true, mode: info.mode & 0o777 });
    const entries = await readdir(source, { withFileTypes: true });
    for (const entry of entries) {
      await copyTree(join(source, entry.name), join(destination, entry.name));
    }
    return;
  }
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(source, destination);
}

export async function runGit(cwd, args) {
  const { stdout } = await execFileAsync('git', ['--no-replace-objects', ...args], {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

export async function discoverScanRoots(ctx, explicitRoots) {
  if (explicitRoots.length > 0) {
    return [...new Set(explicitRoots.map((root) => expandHome(root, ctx.home)))];
  }
  const config =
    (await readJsonIfPresent(join(ctx.toDirs.config, 'config.json'))) ??
    (await readJsonIfPresent(join(ctx.fromDirs.config, 'config.json')));
  if (config && typeof config === 'object' && Array.isArray(config.roots)) {
    return [...new Set(config.roots.filter((r) => typeof r === 'string' && r.trim()).map((r) => expandHome(r, ctx.home)))];
  }
  return [];
}

/** Walk scan roots (depth-bounded, skipping .git and node_modules) to find git repos and hub directories. */
export async function findRepositories(roots, hubMarkerNames, maxDepth = 4) {
  const repos = new Set();
  const hubs = new Set();
  const visited = new Set();

  async function walk(dir, depth) {
    if (depth > maxDepth) {
      return;
    }
    let resolved;
    try {
      resolved = resolve(dir);
    } catch {
      return;
    }
    if (visited.has(resolved)) {
      return;
    }
    visited.add(resolved);

    let entries;
    try {
      entries = await readdir(resolved, { withFileTypes: true });
    } catch {
      return;
    }

    const names = new Set(entries.map((e) => e.name));
    if (names.has('.git')) {
      repos.add(resolved);
    }
    if (hubMarkerNames.some((marker) => names.has(marker))) {
      hubs.add(resolved);
    }

    // Don't recurse inside a standard git repo unless it's a hub (members are symlinks anyway).
    if (names.has('.git')) {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'build') {
        continue;
      }
      await walk(join(resolved, entry.name), depth + 1);
    }
  }

  for (const root of roots) {
    if (await isDirectory(root)) {
      await walk(root, 0);
    }
  }

  return {
    repos: [...repos].sort(),
    hubs: [...hubs].sort(),
  };
}
