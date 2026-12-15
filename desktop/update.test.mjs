import { afterEach, expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { directLaunch, portable } from './update.mjs';

const mac = process.platform === 'darwin';
const windows = process.platform === 'win32';
const target = `${mac ? 'macos' : windows ? 'win' : 'linux'}-${process.arch}`;
const launcher = windows ? 'pimote.cmd' : 'pimote';
const bundle = mac ? 'Pimote.app/Contents' : 'Pimote';
const resources = `${bundle}/Resources`;
const marker = `${resources}/pimote/portable.json`;
const bin = `${bundle}/${mac ? 'MacOS' : 'bin'}`;
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const key = publicKey.export({ type: 'spki', format: 'pem' });
const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function install(root, version, overrides) {
  const files = {
    [launcher]: 'launcher',
    [`${bin}/bun${windows ? '.exe' : ''}`]: 'runtime',
    [`${bin}/launcher${windows ? '.exe' : ''}`]: 'native',
    [`${resources}/launch.mjs`]: 'launcher',
    [`${resources}/update.mjs`]: 'updater',
    [`${resources}/pimote/bin/pimote.js`]: 'cli',
    [`${resources}/pimote/server/dist/installation.js`]: readFileSync(new URL('../server/dist/installation.js', import.meta.url)),
    [`${resources}/pimote/package.json`]: JSON.stringify({ name: '@pimote/pimote', version }),
    [`${resources}/version.json`]: JSON.stringify({ identifier: 'com.pimote.desktop', version }),
    [marker]: JSON.stringify({ schema: 1, version, target, publicKey: key, launcher: relative(dirname(marker), launcher).replaceAll('\\', '/'), ...overrides }),
  };
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, file), contents, { mode: 0o755 });
  }
}

function fixture(options = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pimote update ')));
  dirs.push(dir);
  const root = join(dir, 'portable');
  const state = join(dir, 'state');
  mkdirSync(state);
  const version = options.version ?? '1.2.0';
  install(root, '1.0.0', options.installed);
  install(join(dir, 'new'), version, options.payload);
  const archive = execFileSync('tar', ['czf', '-', '-C', join(dir, 'new'), '.']);
  const name = `pimote-${target}.tar.gz`;
  const asset = { name, target, size: archive.length, sha256: createHash('sha256').update(archive).digest('hex'), ...options.asset };
  const manifest = Buffer.from(JSON.stringify({ schema: 1, version, channel: 'latest', assets: [asset], ...options.release }));
  const base = `https://github.com/alennartz/pimote/releases/download/pimote-v${version}`;
  const responses = new Map([
    [`https://registry.npmjs.org/@pimote%2fpimote/${options.channel ?? 'latest'}`, JSON.stringify({ version })],
    [`${base}/release.json`, manifest],
    [`${base}/release.json.sig`, sign(null, manifest, options.signer ?? privateKey)],
    [`${base}/${name}`, archive],
  ]);
  const requests = [];
  const request = (url) => {
    requests.push(url);
    if (!responses.has(url)) {
      throw new Error(`Unexpected download: ${url}`);
    }
    return new Response(responses.get(url));
  };
  return { app: portable(root, request), root, state, requests, request, shippedMarker: readFileSync(join(dir, 'new', marker)) };
}

function stagedDirectory(root, version) {
  const store = join(root, '.pimote-updates');
  const name = readdirSync(store).find((entry) => entry.startsWith(`${version}-`));
  return join(store, name);
}

test('check verifies the channel without downloading; staging, idle restart and rollback keep the original launcher', async () => {
  const { root, app, requests, state, shippedMarker } = fixture();
  const original = readFileSync(join(root, marker));
  expect(await app.command(['update', '--check'])).toMatchObject({ current: '1.0.0', available: '1.2.0', pending: null });
  expect(requests.some((url) => url.endsWith('.tar.gz'))).toBe(false);
  expect(await app.command(['update'])).toMatchObject({ current: '1.0.0', pending: '1.2.0' });
  expect(app.select(['installation', 'info'], state).version).toBe('1.0.0');
  expect(app.select(['--server', '--help'], state).version).toBe('1.0.0');
  const db = new DatabaseSync(join(state, 'server.lock.sqlite'));
  try {
    db.exec('BEGIN EXCLUSIVE');
    expect(app.select([], state).version).toBe('1.0.0');
  } finally {
    db.close();
  }
  const selected = app.select(['--server'], state);
  expect(selected.version).toBe('1.2.0');
  expect(readFileSync(join(selected.root, marker))).toEqual(shippedMarker);
  const { installationInfo } = await import(pathToFileURL(join(selected.root, resources, 'pimote/server/dist/installation.js')).href);
  expect(installationInfo().launcher).toBe(join(root, launcher));
  expect(await app.command(['rollback'])).toMatchObject({ current: '1.2.0', pending: '1.0.0' });
  expect(app.select(['version'], state).version).toBe('1.2.0');
  expect(directLaunch(join(root, bin), state)).toBeNull();
  expect(app.select([], state).version).toBe('1.0.0');
  expect(readFileSync(join(root, marker))).toEqual(original);
});

test('cancel a pending update before activation or use a direct native shortcut to start the verified release', async () => {
  const { app, root, state } = fixture();
  await app.command(['update']);
  const cancelled = stagedDirectory(root, '1.2.0');
  expect(await app.command(['rollback'])).toMatchObject({ current: '1.0.0', pending: null });
  expect(existsSync(cancelled)).toBe(true);
  expect(directLaunch(join(root, bin), state)).toBeNull();
  expect(existsSync(cancelled)).toBe(false);
  await app.command(['update']);
  expect(directLaunch(join(root, bin), state)).toBe(app.select(['version'], state).native);
  expect(await app.command(['update', '--status'])).toEqual({ current: '1.2.0', previous: '1.0.0', pending: null });
});

test('only idle launch prunes replaced and older releases, never a live release or an unrelated extraction', async () => {
  const { app, root, state } = fixture();
  const store = join(root, '.pimote-updates');
  const stage = (version) => portable(root, fixture({ version }).request).command(['update']);
  await app.command(['update']);
  const first = app.select([], state).root;
  await stage('1.3.0');
  const second = app.select([], state).root;
  await stage('1.4.0');
  const replaced = stagedDirectory(root, '1.4.0');
  await stage('1.5.0');
  const extracting = join(store, '1.4.0-abcdef');
  install(extracting, '1.4.0');
  const db = new DatabaseSync(join(state, 'desktop.lock.sqlite'));
  try {
    db.exec('BEGIN EXCLUSIVE');
    expect(app.select([], state).root).toBe(second);
  } finally {
    db.close();
  }
  expect(app.select(['--version'], state).root).toBe(second);
  expect(existsSync(first)).toBe(true);
  expect(existsSync(replaced)).toBe(true);
  const current = app.select([], state);
  expect(current.version).toBe('1.5.0');
  expect(existsSync(first)).toBe(false);
  expect(existsSync(replaced)).toBe(false);
  expect(existsSync(join(extracting, marker))).toBe(true);
  expect(existsSync(join(root, marker))).toBe(true);
  await app.command(['rollback']);
  expect(app.select([], state).root).toBe(second);
  await app.command(['rollback']);
  await app.command(['rollback']);
  expect(app.select([], state).root).toBe(second);
  expect(existsSync(current.marker)).toBe(true);
});

test('a cancelled installation containing unowned files is left alone', async () => {
  const { app, root, state } = fixture();
  await app.command(['update']);
  const notes = join(stagedDirectory(root, '1.2.0'), 'notes.txt');
  writeFileSync(notes, 'keep me');
  await app.command(['rollback']);
  expect(app.select([], state).root).toBe(root);
  expect(readFileSync(notes, 'utf8')).toBe('keep me');
});

test('an exact next version skips registry discovery and must match the signed channel', async () => {
  const { app, requests } = fixture({ version: '2.0.0-rc.4', release: { channel: 'next' } });
  expect(await app.command(['update', '--stage', '--channel', 'next', '--version', '2.0.0-rc.4'])).toMatchObject({ pending: '2.0.0-rc.4' });
  expect(requests.every((url) => url.startsWith('https://github.com/'))).toBe(true);
});

test('fail closed on untrusted or mismatched releases without changing the next launch', async () => {
  for (const options of [
    { signer: generateKeyPairSync('ed25519').privateKey },
    { release: { version: '9.9.9' } },
    { release: { channel: 'next' } },
    { asset: { target: 'other' } },
    { asset: { name: '../pimote.tar.gz' } },
    { asset: { sha256: '0'.repeat(64) } },
    { asset: { size: 1 } },
    { payload: { target: 'other' } },
    { payload: { launcher: '../../../../unknown' } },
    { version: '0.9.0' },
  ]) {
    const { app, state } = fixture(options);
    await rejects(app.command(['update']));
    expect(app.select([], state).version).toBe('1.0.0');
  }
});

test('reject unsupported installations and missing trust anchors before contacting a release service', async () => {
  for (const installed of [{ target: 'other' }, { schema: 2 }, { publicKey: null }, { launcher: '../../unknown' }]) {
    const { app, requests } = fixture({ installed });
    await rejects(app.command(['update']));
    expect(requests).toHaveLength(0);
  }
});
