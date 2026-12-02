import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { syncedWorkspaces, syncVersions } from './sync-versions.mjs';

const REPO_ROOT = join(import.meta.dirname, '..');
const execFileAsync = promisify(execFile);

async function runNpm(root, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toLowerCase().startsWith('npm_config_')));
  Object.assign(env, {
    npm_config_audit: 'false',
    npm_config_cache: join(root, '.npm-cache'),
    npm_config_fund: 'false',
    npm_config_globalconfig: join(root, '.npmrc-global'),
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
    npm_config_userconfig: join(root, '.npmrc'),
  });
  let npmCli = process.env.npm_execpath?.endsWith('npm-cli.js') ? process.env.npm_execpath : undefined;
  if (!npmCli && process.platform === 'win32') {
    npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  }
  return npmCli ? execFileAsync(process.execPath, [npmCli, ...args], { cwd: root, env }) : execFileAsync('npm', args, { cwd: root, env });
}

async function writeManifest(root, workspace, manifest) {
  await mkdir(join(root, workspace), { recursive: true });
  await writeFile(join(root, workspace, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
}

async function withFixture(callback) {
  const root = await mkdtemp(join(tmpdir(), 'pimote-versions-'));
  try {
    await writeManifest(root, '.', {
      name: '@pimote/pimote',
      version: '2.0.0',
      dependencies: { '@pimote/sdk': '^1.9.0', example: '^1.0.0' },
      scripts: { build: 'tsc' },
    });
    for (const workspace of syncedWorkspaces) {
      await writeManifest(root, workspace, { name: `@pimote/${basename(workspace)}`, version: '1.9.0' });
    }
    return await callback(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

void test('propagates the root version into every synced workspace and the SDK dependency', () =>
  withFixture(async (root) => {
    const results = await syncVersions(root);

    assert.deepEqual(
      results.map((row) => row.changed),
      [true, true, true],
    );
    for (const workspace of syncedWorkspaces) {
      const manifest = JSON.parse(await readFile(join(root, workspace, 'package.json'), 'utf8'));
      assert.equal(manifest.version, '2.0.0');
    }
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    assert.equal(manifest.dependencies['@pimote/sdk'], '2.0.0');
  }));

void test('keeps non-version fields and formatting intact', () =>
  withFixture(async (root) => {
    await syncVersions(root);

    const raw = await readFile(join(root, 'client', 'package.json'), 'utf8');
    const manifest = JSON.parse(raw);
    assert.equal(manifest.name, '@pimote/client');
    assert.match(raw, /\n$/);
    assert.match(raw, /^\{\n {2}"/);

    const rootManifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    assert.equal(rootManifest.scripts.build, 'tsc');
    assert.equal(rootManifest.dependencies.example, '^1.0.0');
  }));

void test('repairs a stale SDK pin when workspaces already match and is idempotent', () =>
  withFixture(async (root) => {
    await syncVersions(root);
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    manifest.dependencies['@pimote/sdk'] = '1.8.0';
    await writeManifest(root, '.', manifest);

    const results = await syncVersions(root);
    assert.deepEqual(
      results.filter((row) => row.changed),
      [],
    );
    const syncedRoot = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    assert.equal(syncedRoot.dependencies['@pimote/sdk'], '2.0.0');

    const repeatedResults = await syncVersions(root);
    assert.deepEqual(
      repeatedResults.filter((row) => row.changed),
      [],
    );
    const repeatedRoot = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    assert.equal(repeatedRoot.dependencies['@pimote/sdk'], '2.0.0');
  }));

void test('does not add an SDK dependency when one is absent', async () => {
  for (const removeDependencies of [false, true]) {
    await withFixture(async (root) => {
      const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      if (removeDependencies) {
        delete manifest.dependencies;
      } else {
        delete manifest.dependencies['@pimote/sdk'];
      }
      await writeManifest(root, '.', manifest);

      await syncVersions(root);
      const syncedRoot = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      assert.equal(Object.hasOwn(syncedRoot.dependencies ?? {}, '@pimote/sdk'), false);
      assert.equal(Object.hasOwn(syncedRoot, 'dependencies'), !removeDependencies);
    });
  }
});

void test('npm version synchronizes workspace versions, the SDK dependency, and the lockfile', () =>
  withFixture(async (root) => {
    const repoManifest = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8'));
    await writeManifest(root, '.', {
      name: '@pimote/pimote',
      private: true,
      version: '1.9.0',
      workspaces: syncedWorkspaces.map((workspace) => workspace.replaceAll('\\', '/')),
      dependencies: { '@pimote/sdk': '1.9.0' },
      bundleDependencies: ['@pimote/sdk'],
      scripts: { version: repoManifest.scripts.version },
    });
    await mkdir(join(root, 'scripts'));
    await copyFile(join(REPO_ROOT, 'scripts', 'sync-versions.mjs'), join(root, 'scripts', 'sync-versions.mjs'));

    await runNpm(root, 'install', '--ignore-scripts');
    await runNpm(root, 'version', '2.0.0-rc.0', '--no-git-tag-version');

    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
    assert.equal(manifest.version, '2.0.0-rc.0');
    assert.equal(manifest.dependencies['@pimote/sdk'], '2.0.0-rc.0');
    assert.equal(lock.packages[''].dependencies['@pimote/sdk'], '2.0.0-rc.0');
    for (const workspace of syncedWorkspaces) {
      const workspaceManifest = JSON.parse(await readFile(join(root, workspace, 'package.json'), 'utf8'));
      assert.equal(workspaceManifest.version, '2.0.0-rc.0');
      assert.equal(lock.packages[workspace.replaceAll('\\', '/')].version, '2.0.0-rc.0');
    }

    lock.packages[''].dependencies['@pimote/sdk'] = '1.9.0';
    lock.packages['packages/sdk'].version = '1.9.0';
    await writeFile(join(root, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
    await runNpm(root, 'version', '2.0.0-rc.0', '--allow-same-version', '--no-git-tag-version');

    const repairedLock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
    assert.equal(repairedLock.packages[''].dependencies['@pimote/sdk'], manifest.version);
    assert.equal(repairedLock.packages['packages/sdk'].version, manifest.version);
    await runNpm(root, 'ci', '--ignore-scripts');
  }));

void test('repo manifests and lockfile declare the root version', async () => {
  const root = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(REPO_ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(root.dependencies['@pimote/sdk'], root.version, 'SDK dependency must be pinned to the root version');
  assert.equal(lock.version, root.version, 'lockfile version must match the root version');
  assert.equal(lock.packages?.['']?.version, root.version, 'lockfile root package version must match the root version');
  assert.equal(lock.packages?.['']?.dependencies?.['@pimote/sdk'], root.version, 'lockfile SDK dependency must match the root version');
  for (const workspace of syncedWorkspaces) {
    const manifest = JSON.parse(await readFile(join(REPO_ROOT, workspace, 'package.json'), 'utf8'));
    assert.equal(
      manifest.version,
      root.version,
      `${workspace} version ${manifest.version} drifted from the root version ${root.version}; run "npm version <v>" at the repo root instead of bumping workspaces individually.`,
    );
    assert.equal(lock.packages?.[workspace.replaceAll('\\', '/')]?.version, root.version, `${workspace} lockfile version must match the root version`);
  }
});
