import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { checkPatchTargets, parsePatchFilename, patchDependencies, patchStatus } from './patch-dependencies.mjs';

async function writeVersion(packageRoot, packageName, version) {
  const packagePath = join(packageRoot, 'node_modules', ...packageName.split('/'));
  await mkdir(packagePath, { recursive: true });
  await writeFile(join(packagePath, 'package.json'), JSON.stringify({ name: packageName, version }));
}

async function withFixture(callback) {
  const root = await mkdtemp(join(tmpdir(), 'pimote-patch-'));
  try {
    return await callback(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const fixturePatchName = 'streaming-markdown+0.2.15.patch';
const fixtureTarget = 'node_modules/streaming-markdown/smd.js';

async function writePatchFixture(packageRoot, { version = '0.2.15', source, patch }) {
  await writeVersion(packageRoot, 'streaming-markdown', version);
  const patchDir = join(packageRoot, 'patches');
  const targetPath = join(packageRoot, fixtureTarget);
  await mkdir(patchDir, { recursive: true });
  await mkdir(join(targetPath, '..'), { recursive: true });
  await writeFile(targetPath, source);
  await writeFile(join(patchDir, fixturePatchName), patch);
  return { patchDir, targetPath };
}

function patchFor(hunks) {
  return [
    `diff --git a/${fixtureTarget} b/${fixtureTarget}`,
    'index 1111111..2222222 100644',
    `--- a/${fixtureTarget}`,
    `+++ b/${fixtureTarget}`,
    ...hunks,
    '',
  ].join('\n');
}

void test('parsePatchFilename parses scoped package targets', () => {
  assert.deepEqual(parsePatchFilename('@scope+package+1.2.3.patch'), {
    name: '@scope/package',
    version: '1.2.3',
  });
});

void test('checks installed dependency versions before patching', () =>
  withFixture(async (packageRoot) => {
    await writeVersion(packageRoot, '@earendil-works/pi-coding-agent', '1.3.0');

    const result = await checkPatchTargets(['@earendil-works+pi-coding-agent+1.3.0.patch'], { packageRoot });

    assert.deepEqual(result, {
      missing: [],
      mismatches: [],
      applicable: ['@earendil-works+pi-coding-agent+1.3.0.patch'],
    });
  }));

void test('reports a missing required target', () =>
  withFixture(async (packageRoot) => {
    const result = await checkPatchTargets(['streaming-markdown+0.2.15.patch'], { packageRoot });

    assert.deepEqual(result, {
      missing: ['[pimote] streaming-markdown+0.2.15.patch: streaming-markdown@0.2.15 is not installed'],
      mismatches: [],
      applicable: [],
    });
  }));

void test('reports a stale patch target before mutation', () =>
  withFixture(async (packageRoot) => {
    await writeVersion(packageRoot, '@earendil-works/pi-coding-agent', '1.2.0');

    const result = await checkPatchTargets(['@earendil-works+pi-coding-agent+1.3.0.patch'], { packageRoot });

    assert.deepEqual(result, {
      missing: [],
      mismatches: ['[pimote] @earendil-works+pi-coding-agent+1.3.0.patch: patch targets @earendil-works/pi-coding-agent@1.3.0, but installed version is 1.2.0'],
      applicable: [],
    });
  }));

void test('applies a clean dependency patch in an isolated fixture', () =>
  withFixture(async (packageRoot) => {
    const patch = patchFor([
      '@@ -1,3 +1,3 @@',
      " const first = 'keep';",
      "-const equation = 'old';",
      "+const equation = 'fixed';",
      " const last = 'keep';",
    ]);
    const source = "const first = 'keep';\nconst equation = 'old';\nconst last = 'keep';\n";
    const { patchDir, targetPath } = await writePatchFixture(packageRoot, { source, patch });

    assert.equal(patchStatus(fixturePatchName, { packageRoot, patchDir }), 'pending');
    assert.deepEqual(await patchDependencies({ packageRoot, patchDir }), [
      { fileName: fixturePatchName, status: 'applied' },
    ]);
    assert.equal(await readFile(targetPath, 'utf8'), source.replace("const equation = 'old';", "const equation = 'fixed';"));
  }));

void test('repairs a partially applied dependency patch in an isolated fixture', () =>
  withFixture(async (packageRoot) => {
    const patch = patchFor([
      '@@ -1,3 +1,3 @@',
      " const first = 'keep';",
      "-const underscores = 'old';",
      "+const underscores = 'fixed';",
      " const third = 'keep';",
      '@@ -7,3 +7,3 @@',
      " const seventh = 'keep';",
      "-const equation = 'old';",
      "+const equation = 'fixed';",
      " const ninth = 'keep';",
    ]);
    const source = [
      "const first = 'keep';",
      "const underscores = 'fixed';",
      "const third = 'keep';",
      "const fourth = 'keep';",
      "const fifth = 'keep';",
      "const sixth = 'keep';",
      "const seventh = 'keep';",
      "const equation = 'old';",
      "const ninth = 'keep';",
      '',
    ].join('\n');
    const { patchDir, targetPath } = await writePatchFixture(packageRoot, { source, patch });

    assert.equal(patchStatus(fixturePatchName, { packageRoot, patchDir }), 'drifted');
    assert.deepEqual(await patchDependencies({ packageRoot, patchDir }), [
      { fileName: fixturePatchName, status: 'repaired' },
    ]);
    assert.equal(await readFile(targetPath, 'utf8'), source.replace("const equation = 'old';", "const equation = 'fixed';"));
    assert.equal(patchStatus(fixturePatchName, { packageRoot, patchDir }), 'applied');
    assert.deepEqual(await patchDependencies({ packageRoot, patchDir }), [
      { fileName: fixturePatchName, status: 'already-applied' },
    ]);
  }));

void test('refuses conflicting dependency source without changing it', () =>
  withFixture(async (packageRoot) => {
    const patch = patchFor([
      '@@ -1,3 +1,3 @@',
      " const first = 'keep';",
      "-const equation = 'old';",
      "+const equation = 'fixed';",
      " const last = 'keep';",
    ]);
    const source = "const first = 'keep';\nconst equation = 'locally changed';\nconst last = 'keep';\n";
    const { patchDir, targetPath } = await writePatchFixture(packageRoot, { source, patch });

    assert.equal(patchStatus(fixturePatchName, { packageRoot, patchDir }), 'drifted');
    await assert.rejects(
      patchDependencies({ packageRoot, patchDir }),
      /has conflicting edits.*refusing to repair/,
    );
    assert.equal(await readFile(targetPath, 'utf8'), source);
  }));

void test('refuses a mismatched installed version even if the source resembles the applied patch', () =>
  withFixture(async (packageRoot) => {
    const patch = patchFor([
      '@@ -1,3 +1,3 @@',
      " const first = 'keep';",
      "-const equation = 'old';",
      "+const equation = 'fixed';",
      " const last = 'keep';",
    ]);
    const source = "const first = 'keep';\nconst equation = 'fixed';\nconst last = 'keep';\n";
    const { patchDir, targetPath } = await writePatchFixture(packageRoot, { version: '0.2.16', source, patch });

    await assert.rejects(
      patchDependencies({ packageRoot, patchDir }),
      /patch targets streaming-markdown@0\.2\.15, but installed version is 0\.2\.16/,
    );
    assert.equal(await readFile(targetPath, 'utf8'), source);
  }));
