import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, hash, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { assertCanPromote } from './release-promotion.mjs';

for (const [channel, version, newer, other] of [
  ['latest', '1.9.0', '1.10.0', '2.0.0-rc.1'],
  ['next', '2.0.0-rc.9', '2.0.0-rc.10', '2.0.0'],
]) {
  void test(`a delayed ${channel} release cannot roll back GitHub or npm, including npm-only retries`, () => {
    const distTags = { latest: '1.8.0' };
    const releases = [`pimote-v${version}`, `pimote-v${other}`, 'sdk-v9.0.0'];
    assert.doesNotThrow(() => assertCanPromote(version, channel, distTags, releases));
    assert.throws(() => assertCanPromote(version, channel, { ...distTags, [channel]: newer }, releases), /npm/);
    assert.throws(() => assertCanPromote(version, channel, distTags, [...releases, `pimote-v${newer}`]), /GitHub/);
  });
}

const keys = () =>
  generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

function candidate(t, version) {
  const cwd = mkdtempSync(join(tmpdir(), 'pimote-release-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { privateKey, publicKey } = keys();
  const pkg = { name: '@pimote/pimote', version };
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg));
  mkdirSync(join(cwd, 'assets'));
  const asset = (name) => join(cwd, 'assets', name);
  const archive = (name, path, data) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), JSON.stringify(data));
    execFileSync('tar', ['czf', asset(name), path], { cwd });
  };
  archive(`pimote-pimote-${version}.tgz`, 'package/package.json', pkg);
  const targets = ['linux-x64', 'macos-arm64', 'win-x64'];
  for (const target of targets) {
    const app = target === 'macos-arm64' ? 'Pimote.app/Contents' : 'Pimote';
    archive(`pimote-${target}.tar.gz`, `./${app}/Resources/pimote/portable.json`, { schema: 1, version, target, publicKey });
  }
  for (const name of ['pimote-linux-x64.deb', 'pimote-macos-arm64.pkg', 'pimote-win-x64.exe']) {
    writeFileSync(asset(name), version);
  }
  const run = (command, tag = `pimote-v${version}`, key = privateKey) =>
    execFileSync(process.execPath, [join(import.meta.dirname, 'release.mjs'), command, tag, 'assets'], {
      cwd,
      stdio: 'pipe',
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        PIMOTE_RELEASE_PUBLIC_KEY: publicKey,
        PIMOTE_RELEASE_PRIVATE_KEY: command === 'sign' ? key : undefined,
      },
    });
  return { publicKey, targets, run, asset, archive };
}

for (const [version, channel] of [
  ['1.2.3', 'latest'],
  ['1.2.3-rc.4', 'next'],
]) {
  void test(`a ${channel} release signs exactly the tested archives for the tagged version`, (t) => {
    const { publicKey, targets, run, asset, archive } = candidate(t, version);
    run('sign');
    assert.equal(run('verify').trim(), channel);
    const bytes = readFileSync(asset('release.json'));
    const signature = readFileSync(asset('release.json.sig'));
    assert.ok(verify(null, bytes, publicKey, signature));
    const file = (name) => {
      const data = readFileSync(asset(name));
      return { name, sha256: hash('sha256', data), size: data.length };
    };
    const npm = file(`pimote-pimote-${version}.tgz`);
    const assets = targets.map((target) => ({ target, ...file(`pimote-${target}.tar.gz`) }));
    const installers = targets.map((target, i) => ({ target, ...file(`pimote-${target}.${['deb', 'pkg', 'exe'][i]}`) }));
    assert.deepEqual(JSON.parse(bytes), { schema: 1, version, channel, assets, installers, npm });
    for (const { sha256, name } of [...assets, ...installers, npm]) {
      assert.ok(readFileSync(asset('SHA256SUMS'), 'utf8').split('\n').includes(`${sha256}  ${name}`));
    }
    writeFileSync(asset('release.json.sig'), Buffer.alloc(64));
    assert.throws(() => run('verify'), /signature/i);
    writeFileSync(asset('release.json.sig'), signature);
    writeFileSync(asset(installers[0].name), 'altered installer');
    assert.throws(() => run('verify'), /mismatch/i);
    writeFileSync(asset(installers[0].name), version);
    archive(npm.name, 'package/package.json', { name: '@pimote/pimote', version, altered: true });
    assert.throws(() => run('verify'), /mismatch/i);
  });
}

void test('rejects a decorated tag, mismatched signing key and a mislabeled build before signing', (t) => {
  const { run, archive, publicKey } = candidate(t, '1.2.3');
  assert.throws(() => run('sign', 'pimote-v1.2.3-retry'), /tag/i);
  assert.throws(() => run('sign', undefined, keys().privateKey), /key/i);
  archive('pimote-win-x64.tar.gz', './Pimote/Resources/pimote/portable.json', { schema: 1, version: '1.2.3', target: 'linux-x64', publicKey });
  assert.throws(() => run('sign'), /win-x64/);
});
