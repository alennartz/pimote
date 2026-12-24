import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const supervised = process.env.PIMOTE_SUPERVISED === '1';
const marker = join(root, 'portable.json');

export const migrationGuide = 'https://github.com/alennartz/pimote/blob/main/docs/shipped/updates.md';

function portableLauncher(): string | null {
  if (!existsSync(marker)) {
    return null;
  }
  const bundle: unknown = JSON.parse(readFileSync(marker, 'utf8'));
  const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'win' : 'linux';
  if (
    !bundle ||
    typeof bundle !== 'object' ||
    !('schema' in bundle) ||
    bundle.schema !== 1 ||
    !('target' in bundle) ||
    bundle.target !== `${platform}-${process.arch}` ||
    !('launcher' in bundle) ||
    typeof bundle.launcher !== 'string' ||
    isAbsolute(bundle.launcher)
  ) {
    throw new Error('Invalid Pimote portable installation marker');
  }
  const local = resolve(root, bundle.launcher);
  const expected = process.platform === 'win32' ? 'pimote.cmd' : 'pimote';
  if (basename(local) !== expected) {
    return null;
  }
  // Staged releases live under <install>/.pimote-updates/<release>. Never rewrite a sealed app's marker.
  const parent = dirname(dirname(local));
  const launcher = basename(parent) === '.pimote-updates' ? join(dirname(parent), expected) : local;
  return statSync(launcher, { throwIfNoEntry: false })?.isFile() ? launcher : null;
}

export function installationInfo() {
  const launcher = portableLauncher();
  const manifest: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const version = manifest && typeof manifest === 'object' && 'version' in manifest && typeof manifest.version === 'string' ? manifest.version : 'unknown';
  return {
    distribution: existsSync(join(root, 'installer.json')) ? 'installer' : existsSync(marker) ? 'portable' : existsSync(join(root, 'server/src/cli.ts')) ? 'source' : 'npm',
    version,
    runtime: process.versions.bun ? 'bun' : 'node',
    mode: supervised ? 'desktop' : 'server',
    launcher,
  } as const;
}
