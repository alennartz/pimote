import { createHash, createPublicKey, verify } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { Archive, semver } from 'bun';

const mac = process.platform === 'darwin';
const windows = process.platform === 'win32';
const target = `${mac ? 'macos' : windows ? 'win' : 'linux'}-${process.arch}`;
const bundle = mac ? 'Pimote.app/Contents' : 'Pimote';
const executable = windows ? '.exe' : '';
const shell = windows ? 'pimote.cmd' : 'pimote';
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

export function portableRoot(binOrResources) {
  return resolve(binOrResources, mac ? '../../..' : '../..');
}

function versionString(value) {
  if (typeof value !== 'string' || value.length > 80 || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(value)) {
    throw new Error('Invalid Pimote version');
  }
  return value;
}

function inspect(root, launcherRoot, expected) {
  const bin = join(root, bundle, mac ? 'MacOS' : 'bin');
  const resources = join(root, bundle, 'Resources');
  const server = join(resources, 'pimote');
  const marker = join(server, 'portable.json');
  const meta = readJson(marker);
  const version = versionString(meta.version);
  const pkg = readJson(join(server, 'package.json'));
  const app = readJson(join(resources, 'version.json'));
  const launcher = join(launcherRoot, shell);
  if (
    meta.schema !== 1 ||
    meta.target !== target ||
    meta.launcher !== relative(server, launcher).replaceAll('\\', '/') ||
    (expected && (expected.version !== version || expected.publicKey !== meta.publicKey)) ||
    pkg.name !== '@pimote/pimote' ||
    pkg.version !== version ||
    app.identifier !== 'com.pimote.desktop' ||
    app.version !== version
  ) {
    throw new Error(`Unsupported or inconsistent Pimote portable install (${target}) at ${root}`);
  }
  const bun = join(bin, `bun${executable}`);
  const native = join(bin, `launcher${executable}`);
  const cli = join(server, 'bin/pimote.js');
  for (const file of [launcher, bun, native]) {
    if (!lstatSync(file).isFile()) {
      throw new Error(`Expected a regular executable: ${file}`);
    }
    accessSync(file, constants.X_OK);
  }
  accessSync(cli);
  return { root, marker, meta, version, bun, native, cli };
}

async function download(request, url, limit = 64 * 1024) {
  const response = await request(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status}): ${url}`);
  }
  const data = Buffer.allocUnsafe(limit);
  let size = 0;
  for await (const chunk of response.body) {
    if (size + chunk.length > limit) {
      throw new Error(`Oversized download: ${url}`);
    }
    data.set(chunk, size);
    size += chunk.length;
  }
  return data.subarray(0, size);
}

async function signedRelease(request, pin, channel, exact) {
  if (!pin) {
    throw new Error('No release key pinned in this build. Install an official portable release.');
  }
  const key = createPublicKey(pin);
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Invalid release key');
  }
  const version = versionString(exact ?? JSON.parse(await download(request, `https://registry.npmjs.org/@pimote%2fpimote/${channel}`)).version);
  const base = `https://github.com/alennartz/pimote/releases/download/pimote-v${version}`;
  const [json, signature] = await Promise.all([download(request, `${base}/release.json`), download(request, `${base}/release.json.sig`, 64)]);
  if (!verify(null, json, key, signature)) {
    throw new Error('Invalid Pimote release signature');
  }
  const release = JSON.parse(json);
  if (release.schema !== 1 || release.version !== version || release.channel !== channel || version.includes('-') !== (channel === 'next')) {
    throw new Error(`Release does not match ${channel} ${version}`);
  }
  const assets = release.assets.filter((asset) => asset.target === target);
  const [asset] = assets;
  if (assets.length !== 1 || asset.name !== `pimote-${target}.tar.gz` || !Number.isSafeInteger(asset.size) || asset.size <= 0 || !/^[a-f0-9]{64}$/.test(asset.sha256)) {
    throw new Error(`No valid Pimote archive for ${target}`);
  }
  return { ...asset, version, url: `${base}/${asset.name}` };
}

// The registry holds an exclusive transaction for each running instance. A second
// launch which will only focus a window must not advance the installation.
function inUse(state) {
  for (const role of ['server', 'desktop']) {
    const file = join(state, `${role}.lock.sqlite`);
    if (!existsSync(file)) {
      continue;
    }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA schema_version');
    } catch (error) {
      if (error.errcode === 5) {
        return true;
      }
      throw error;
    } finally {
      db.close();
    }
  }
  return false;
}

/** @returns {string | null} */
export function directLaunch(bin, state) {
  const root = portableRoot(bin);
  if (!existsSync(join(root, '.pimote-updates'))) {
    return null;
  }
  const selected = portable(root).select([], state);
  return selected.root === root ? null : selected.native;
}

// Refuse to remove an extraction if it was replaced or acquired files after staging.
function inventory(dir) {
  const hash = createHash('sha256');
  function visit(path) {
    const stat = lstatSync(path);
    hash.update(JSON.stringify([relative(dir, path), stat.ino, stat.size, stat.mtimeMs]));
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        visit(join(path, name));
      }
    }
  }
  visit(dir);
  return hash.digest('hex');
}

function selections({ current, previous, pending }) {
  return [current, previous, pending];
}

function selected(versions, ref) {
  return selections(versions).some((live) => live && live.id === ref.id && live.version === ref.version);
}

function summary({ current, previous, pending }) {
  return { current: current.version, previous: previous?.version ?? null, pending: pending?.version ?? null };
}

export function portable(root, request = fetch) {
  const store = join(root, '.pimote-updates');
  const file = join(store, 'versions.sqlite');

  function transaction(initial, change) {
    const defaults = { current: { version: initial.version, id: null }, previous: null, pending: null };
    if (change) {
      mkdirSync(store, { mode: 0o700, recursive: true });
    }
    if (existsSync(store) && !lstatSync(store).isDirectory()) {
      throw new Error('Invalid update directory');
    }
    if (!change && !existsSync(file)) {
      return defaults;
    }
    if (existsSync(file) && !lstatSync(file).isFile()) {
      throw new Error('Invalid update database');
    }
    const db = new DatabaseSync(file, { readOnly: !change });
    try {
      db.exec('PRAGMA busy_timeout=5000');
      if (change) {
        db.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS versions (id INTEGER PRIMARY KEY, data TEXT NOT NULL)');
      }
      if (!change && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'versions'").get()) {
        return defaults;
      }
      const row = db.prepare('SELECT data FROM versions WHERE id=1').get();
      const before = row ? JSON.parse(row.data) : defaults;
      if (!change) {
        return before;
      }
      const after = change(before);
      db.prepare('INSERT OR REPLACE INTO versions VALUES(1, ?)').run(JSON.stringify(after));
      db.exec('COMMIT');
      return after;
    } finally {
      db.close();
    }
  }

  function lookup(initial, ref) {
    if (ref.id === null && ref.version === initial.version) {
      return initial;
    }
    versionString(ref.version);
    if (!/^[A-Za-z0-9]{6}$/.test(ref.id)) {
      throw new Error('Invalid installed release');
    }
    const dir = join(store, `${ref.version}-${ref.id}`);
    if (!lstatSync(dir).isDirectory()) {
      throw new Error('Invalid release directory');
    }
    return inspect(dir, root, { version: ref.version, publicKey: initial.meta.publicKey });
  }

  // Only reclaim committed, superseded installations. Another updater may be
  // extracting into the same store without having registered its release yet.
  function prune(initial, activated, candidates) {
    for (const ref of candidates) {
      if (!ref?.inventory || ref.id === null || selected(activated, ref)) {
        continue;
      }
      try {
        const release = lookup(initial, ref);
        if (inventory(release.root) === ref.inventory) {
          rmSync(release.root, { recursive: true });
        }
      } catch (error) {
        console.warn('Could not remove retired Pimote installation:', error.message);
      }
    }
  }

  function select(args, state) {
    const initial = inspect(root, root);
    const versions = transaction(initial);
    const info = args.some((arg) => ['--help', '-h', '--version', '-v'].includes(arg));
    const launch = !args.length || (!info && ['--connect', 'start', '--server'].includes(args[0]));
    if ((versions.pending || versions.retired?.length) && launch && !inUse(state)) {
      const candidates = [];
      const activated = transaction(initial, ({ retired = [], ...latest }) => {
        candidates.push(...retired);
        if (!latest.pending) {
          return latest;
        }
        lookup(initial, latest.pending);
        candidates.push(latest.previous);
        return { current: latest.pending, previous: latest.current, pending: null };
      });
      prune(initial, activated, candidates);
      return lookup(initial, activated.current);
    }
    return lookup(initial, versions.current);
  }

  async function command([verb, ...args]) {
    const { values } = parseArgs({
      args,
      options: {
        status: { type: 'boolean' },
        check: { type: 'boolean' },
        stage: { type: 'boolean' },
        rollback: { type: 'boolean' },
        channel: { type: 'string' },
        version: { type: 'string' },
      },
    });
    const rollback = verb === 'rollback' || values.rollback;
    const channel = values.channel ?? 'latest';
    if (
      !['latest', 'next'].includes(channel) ||
      [values.status, values.check, values.stage, rollback].filter(Boolean).length > 1 ||
      ((rollback || values.status) && (values.channel !== undefined || values.version !== undefined))
    ) {
      throw new Error('Usage: pimote update [--status | --rollback | [--check | --stage] [--channel latest|next] [--version VERSION]]');
    }
    const initial = inspect(root, root);
    const versions = transaction(initial);
    function stage(pending) {
      return summary(
        transaction(initial, (latest) => {
          if (JSON.stringify(selections(latest)) !== JSON.stringify(selections(versions))) {
            throw new Error('Installation changed during update; check status and retry.');
          }
          const next = { ...latest, pending };
          if (latest.pending?.inventory && !selected(next, latest.pending)) {
            next.retired = [...(latest.retired ?? []), latest.pending];
          }
          return next;
        }),
      );
    }
    if (values.status) {
      return summary(versions);
    }
    if (rollback) {
      if (versions.pending) {
        return stage(null);
      }
      if (!versions.previous) {
        throw new Error('No previous Pimote release to roll back to');
      }
      lookup(initial, versions.previous);
      return stage(versions.previous);
    }
    const active = lookup(initial, versions.current);
    const asset = await signedRelease(request, initial.meta.publicKey, channel, values.version);
    const comparison = semver.order(asset.version, active.version);
    if (values.check) {
      return { ...summary(versions), available: comparison > 0 ? asset.version : null };
    }
    if (comparison < 0) {
      throw new Error('Refusing a downgrade. Use pimote rollback for the previous release.');
    }
    if (comparison === 0 || versions.pending?.version === asset.version) {
      return summary(versions);
    }
    const data = await download(request, asset.url, asset.size);
    if (data.length !== asset.size || createHash('sha256').update(data).digest('hex') !== asset.sha256) {
      throw new Error('Pimote archive size or SHA-256 mismatch');
    }
    mkdirSync(store, { mode: 0o700, recursive: true });
    const dir = mkdtempSync(join(store, `${asset.version}-`));
    try {
      await new Archive(data).extract(dir);
      const release = inspect(dir, dir, { version: asset.version, publicKey: initial.meta.publicKey });
      const launcher = relative(dirname(release.marker), join(root, shell)).replaceAll('\\', '/');
      writeFileSync(release.marker, JSON.stringify({ ...release.meta, launcher }));
      return stage({ version: asset.version, id: basename(dir).slice(-6), inventory: inventory(dir) });
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  return { select, command };
}
