import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';

const mac = process.platform === 'darwin';
const windows = process.platform === 'win32';
const app = mac ? 'Pimote.app' : 'Pimote';
const resourcePath = mac ? 'Contents/Resources' : 'Resources';
const extension = mac ? 'pkg' : windows ? 'exe' : 'deb';
const run = (command, args) => execFileSync(command, args, { stdio: 'inherit' });

export function buildInstaller(source, version, output, prepare) {
  const stage = resolve('build/installer');
  rmSync(stage, { recursive: true, force: true });
  const payload = join(stage, mac || windows ? '' : 'opt/pimote', app);
  cpSync(source, payload, { recursive: true, verbatimSymlinks: true });
  prepare?.(join(payload, resourcePath));
  if (windows) {
    const compiler = join(process.env['ProgramFiles(x86)'], 'Inno Setup 6', 'ISCC.exe');
    run(compiler, ['/Qp', `/DVersion=${version}`, `/DPayload=${payload}`, `/O${dirname(output)}`, `/F${basename(output, extname(output))}`, 'windows.iss']);
  } else if (mac) {
    run('codesign', ['--force', '--sign', '-', '--timestamp=none', payload]);
    run('pkgbuild', [
      '--root', stage, '--install-location', '/Applications',
      '--identifier', 'com.pimote.desktop', '--version', version,
      '--component-plist', 'mac-component.plist', output,
    ]);
  } else {
    const control = join(stage, 'DEBIAN');
    const applications = join(stage, 'usr/share/applications');
    const icons = join(stage, 'usr/share/icons/hicolor/512x512/apps');
    for (const dir of [control, applications, icons]) {
      mkdirSync(dir, { recursive: true });
    }
    cpSync('../client/static/pwa/icon-512.png', join(icons, 'pimote.png'));
    writeFileSync(join(applications, 'pimote.desktop'), `[Desktop Entry]
Type=Application
Name=Pimote
Exec=/opt/pimote/Pimote/bin/launcher
Icon=pimote
Terminal=false
Categories=Development;IDE;
`);
    writeFileSync(join(control, 'control'), `Package: pimote
Version: ${version.replace('-', '~')}
Architecture: ${{ x64: 'amd64', arm64: 'arm64' }[process.arch]}
Maintainer: Pimote <noreply@github.com>
Section: devel
Priority: optional
Depends: libc6 (>= 2.38), libstdc++6 (>= 14), libgtk-3-0t64 | libgtk-3-0, libwebkit2gtk-4.1-0, libayatana-appindicator3-1
Description: Pimote desktop IDE
`);
    run('dpkg-deb', ['--build', '--root-owner-group', '-Zgzip', stage, output]);
  }
}

export function packageDesktop({ schema, target, version }) {
  buildInstaller(join('dist', app), version, resolve(`artifacts/pimote-${target}.${extension}`), (resources) => {
    const server = join(resources, 'pimote');
    rmSync(join(server, 'portable.json'));
    rmSync(join(resources, 'launch.mjs'));
    rmSync(join(resources, 'update.mjs'));
    writeFileSync(join(server, 'installer.json'), JSON.stringify({ schema, target, version }));
  });
}
