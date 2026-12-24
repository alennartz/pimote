import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { createReadStream, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// This runs in a clean checkout without installing project dependencies.
const [, , operation, tag, directory] = process.argv;
if (!['sign', 'verify'].includes(operation) || !directory) {
  throw new Error('Usage: release.mjs sign|verify <tag> <asset-directory>');
}
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
if (tag !== `pimote-v${version}`) {
  throw new Error(`Expected tag pimote-v${version}, got ${tag}`);
}
const channel = version.includes('-') ? 'next' : 'latest';
const formats = { 'linux-x64': 'deb', 'macos-arm64': 'pkg', 'win-x64': 'exe' };
const publicKey = createPublicKey(process.env.PIMOTE_RELEASE_PUBLIC_KEY);
if (publicKey.asymmetricKeyType !== 'ed25519') {
  throw new Error('Expected an Ed25519 public key');
}
const pin = publicKey.export({ type: 'spki', format: 'pem' });
const asset = (name) => join(directory, name);

function readMetadata(name, path) {
  const data = execFileSync('tar', ['xOzf', asset(name), path], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  return JSON.parse(data);
}

async function digest(name) {
  const stream = createReadStream(asset(name));
  const hash = createHash('sha256');
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  if (!stream.bytesRead) {
    throw new Error(`Empty release asset ${name}`);
  }
  return { name, size: stream.bytesRead, sha256: hash.digest('hex') };
}

async function desktopAsset(target) {
  const name = `pimote-${target}.tar.gz`;
  const app = target === 'macos-arm64' ? 'Pimote.app/Contents' : 'Pimote';
  const marker = readMetadata(name, `./${app}/Resources/pimote/portable.json`);
  if (marker.schema !== 1 || marker.target !== target || marker.version !== version || marker.publicKey !== pin) {
    throw new Error(`Target, version or public key mismatch in ${name}`);
  }
  return { target, ...(await digest(name)) };
}

const npmName = `pimote-pimote-${version}.tgz`;
const pkg = readMetadata(npmName, 'package/package.json');
if (pkg.name !== '@pimote/pimote' || pkg.version !== version) {
  throw new Error(`Package mismatch in ${npmName}`);
}
const npm = await digest(npmName);
const assets = await Promise.all(Object.keys(formats).map(desktopAsset));
// Older portable updaters require exactly one archive per target in assets.
const installers = await Promise.all(Object.entries(formats).map(async ([target, format]) => ({
  target,
  ...(await digest(`pimote-${target}.${format}`)),
})));
const manifest = Buffer.from(JSON.stringify({ schema: 1, version, channel, assets, installers, npm }, null, 2) + '\n');
const archives = [...installers, ...assets, npm];
const checksums = archives.map(({ sha256, name }) => `${sha256}  ${name}\n`).join('');
const files = new Set(archives.map(({ name }) => name));
if (operation === 'verify') {
  for (const name of ['release.json', 'release.json.sig', 'SHA256SUMS']) {
    files.add(name);
  }
}
for (const name of readdirSync(directory)) {
  if (!files.has(name)) {
    throw new Error(`Unexpected release asset ${name}`);
  }
}

if (operation === 'sign') {
  const key = createPrivateKey(process.env.PIMOTE_RELEASE_PRIVATE_KEY);
  if (!createPublicKey(key).equals(publicKey)) {
    throw new Error('Signing key does not match the public key in the builds');
  }
  writeFileSync(asset('release.json'), manifest);
  writeFileSync(asset('release.json.sig'), sign(null, manifest, key));
  writeFileSync(asset('SHA256SUMS'), checksums);
} else {
  if (!manifest.equals(readFileSync(asset('release.json'))) || checksums !== readFileSync(asset('SHA256SUMS'), 'utf8')) {
    throw new Error('Release metadata or checksum mismatch');
  }
  if (!verify(null, manifest, publicKey, readFileSync(asset('release.json.sig')))) {
    throw new Error('Invalid release signature');
  }
  console.log(channel);
}
