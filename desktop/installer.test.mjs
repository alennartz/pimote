import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import pkg from '../package.json' with { type: 'json' };
import { buildInstaller } from './installer.mjs';

const mac = process.platform === 'darwin';
const windows = process.platform === 'win32';
const linux = process.platform === 'linux';
const target = `${mac ? 'macos' : windows ? 'win' : 'linux'}-${process.arch}`;
const extension = mac ? 'pkg' : windows ? 'exe' : 'deb';
const hosted = process.env.GITHUB_ACTIONS && process.env.RUNNER_ENVIRONMENT === 'github-hosted';
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'inherit', timeout: 180_000 });

// Only Debian supports installing into a disposable root without touching the host.
void test('the native installer upgrades in place, replacing obsolete code and registering the desktop launcher', { skip: !linux && !hosted }, (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'Pimote upgrade '));
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const previous = join(temp, `previous.${extension}`);
  const current = resolve(`artifacts/pimote-${target}.${extension}`);
  const source = join(temp, mac ? 'Pimote.app' : 'Pimote');
  const launcher = mac ? 'Contents/MacOS/launcher' : windows ? 'bin/launcher.exe' : 'bin/launcher';
  const resources = mac ? 'Contents/Resources' : 'Resources';
  const obsolete = join(resources, 'removed-file');
  const oldServer = join(source, resources, 'pimote');
  mkdirSync(oldServer, { recursive: true });
  writeFileSync(join(oldServer, 'installer.json'), JSON.stringify({ schema: 1, target, version: '0.0.0' }));
  writeFileSync(join(source, obsolete), 'old');
  const app = mac ? '/Applications/Pimote.app' : windows ? join(process.env.LOCALAPPDATA, 'Programs/Pimote/Pimote') : join(temp, 'opt/pimote/Pimote');
  assert.ok(!existsSync(app));
  if (mac) {
    const plist = join(source, 'Contents/Info.plist');
    cpSync('dist/Pimote.app/Contents/Info.plist', plist);
    run('plutil', '-replace', 'CFBundleVersion', '-string', '0.0.0', plist);
    run('plutil', '-replace', 'CFBundleShortVersionString', '-string', '0.0.0', plist);
  }
  cpSync(join('dist', mac ? 'Pimote.app' : 'Pimote', launcher), join(source, launcher));
  buildInstaller(source, '0.0.0', previous);
  const dpkg = (...args) => run('env', `PATH=${process.env.PATH}:/usr/sbin:/sbin`, 'dpkg', `--root=${temp}`, `--log=${join(temp, 'dpkg.log')}`, '--force-not-root', ...args);
  const install = (path) => {
    if (windows) {
      run(path, '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART');
    } else if (mac) {
      run('sudo', 'installer', '-pkg', path, '-target', '/');
    } else {
      dpkg('--unpack', path);
    }
  };
  install(previous);
  assert.ok(existsSync(join(app, obsolete)));
  install(current);
  assert.ok(!existsSync(join(app, obsolete)));
  assert.ok(existsSync(join(app, launcher)));
  assert.ok(existsSync(join(app, resources, 'app/views/shell/index.html')));
  const server = join(app, resources, 'pimote');
  assert.ok(!existsSync(join(server, 'portable.json')));
  assert.deepEqual(JSON.parse(readFileSync(join(server, 'installer.json'), 'utf8')), { schema: 1, target, version: pkg.version });
  if (windows) {
    assert.ok(existsSync(join(process.env.APPDATA, 'Microsoft/Windows/Start Menu/Programs/Pimote.lnk')));
    assert.ok(existsSync(join(app, '../unins000.exe')));
  } else if (mac) {
    run('codesign', '--verify', '--deep', '--strict', app);
    run('pkgutil', '--pkg-info', 'com.pimote.desktop');
  } else {
    assert.match(readFileSync(join(temp, 'usr/share/applications/pimote.desktop'), 'utf8'), /^Exec=\/opt\/pimote\/Pimote\/bin\/launcher$/m);
    dpkg('--remove', 'pimote');
    assert.ok(!existsSync(join(app, launcher)));
  }
});
