import { execFileSync } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import pkg from '../package.json' with { type: 'json' };
import { cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import { packageDesktop } from './installer.mjs';

const mac = process.platform === 'darwin';
const windows = process.platform === 'win32';
const platform = mac ? 'macos' : windows ? 'win' : 'linux';
const target = `${platform}-${process.arch}`;
const root = resolve('..');
const app = mac ? 'Pimote.app' : 'Pimote';
const bundle = mac ? `${app}/Contents` : app;
const bin = `${bundle}/${mac ? 'MacOS' : 'bin'}`;
const resources = `${bundle}/Resources`;
const server = join('dist', resources, 'pimote');

// Use the complete runnable app from Electrobun, not the first-run installer.
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist');
const archives = readdirSync('artifacts').filter((name) => name.startsWith('stable-') && name.endsWith('.tar.zst'));
if (archives.length !== 1) {
  throw new Error('Expected one native Electrobun archive in desktop/artifacts');
}
await pipeline(createReadStream(join('artifacts', archives[0])), createZstdDecompress(), createWriteStream('build/app.tar'));
execFileSync('tar', ['xf', 'build/app.tar', '-C', 'dist']);
if (platform === 'linux') {
  rmSync('dist/Pimote/Pimote.desktop', { force: true });
}

// Use the same file list, patched Pi and SDK as the public npm package.
mkdirSync(server, { recursive: true });
function npm(...args) {
  return execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd: root, encoding: 'utf8' }).trim();
}
const tarball = npm('pack', '--ignore-scripts', '--silent', '--pack-destination', resolve('build'));
execFileSync('tar', ['xzf', join('build', tarball), '--strip-components=1', '-C', server]);

// Fill in unbundled production packages from the native, lockfile-pinned root install.
const [project, ...production] = npm('ls', '--omit=dev', '--workspaces=false', '--all', '--parseable').split(/\r?\n/);
for (const dependency of production) {
  const path = relative(project, dependency);
  const source = join(root, path);
  const destination = join(server, path);
  if (existsSync(join(destination, 'package.json'))) {
    continue;
  }
  cpSync(source, destination, { recursive: true, filter: (file) => basename(file) !== 'node_modules' });
}

const key = process.env.PIMOTE_RELEASE_PUBLIC_KEY ? createPublicKey(process.env.PIMOTE_RELEASE_PUBLIC_KEY) : null;
if (key && key.asymmetricKeyType !== 'ed25519') {
  throw new Error('Expected an Ed25519 release public key');
}
const marker = {
  schema: 1,
  version: pkg.version,
  target,
  publicKey: key?.export({ type: 'spki', format: 'pem' }) ?? null,
  launcher: relative(server, join('dist', windows ? 'pimote.cmd' : 'pimote')).replaceAll('\\', '/'),
};
writeFileSync(join(server, 'portable.json'), JSON.stringify(marker));
cpSync('update.mjs', join('dist', resources, 'update.mjs'));
cpSync('launch.mjs', join('dist', resources, 'launch.mjs'));
cpSync('runtime.toml', join(server, 'desktop/runtime.toml'));
if (windows) {
  writeFileSync(
    'dist/pimote.cmd',
    '@"%~dp0Pimote\\bin\\bun.exe" --no-env-file --config="%~dp0Pimote\\Resources\\pimote\\desktop\\runtime.toml" "%~dp0Pimote\\Resources\\launch.mjs" %*\r\n',
  );
} else {
  writeFileSync(
    'dist/pimote',
    `#!/bin/sh\nexec "\${0%/*}/${bin}/bun" --no-env-file --config="\${0%/*}/${resources}/pimote/desktop/runtime.toml" "\${0%/*}/${resources}/launch.mjs" "$@"\n`,
    { mode: 0o755 },
  );
}
function sign(path) {
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', path], { stdio: 'inherit' });
}

if (mac) {
  // Seal nested code first, retaining Bun's own signature and JIT entitlements.
  const executables = join('dist', bin);
  for (const file of readdirSync(executables)) {
    if (file !== 'bun' && file !== 'launcher') {
      sign(join(executables, file));
    }
  }
  sign(join('dist', resources, 'uninstall'));
  sign(join('dist', app));
}
execFileSync('tar', ['czf', `artifacts/pimote-${target}.tar.gz`, '-C', 'dist', '.']);
packageDesktop(marker);
