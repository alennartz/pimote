import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installAdapter } from './install-adapter.mjs';

const repo = join(import.meta.dirname, '..');
const legacyEntry = "export { default } from '../adapters/node_modules/@pimote/antigravity/dist/index.js';";

const packs = await mkdtemp(join(tmpdir(), 'pimote-antigravity-pack-'));
try {
  const archiveNames = JSON.parse(
    execFileSync('npm', ['pack', '--prefix', 'adapters', '--workspace', '@pimote/acp', '--workspace', '@pimote/antigravity', '--pack-destination', packs, '--json'], {
      cwd: repo,
      encoding: 'utf8',
    }),
  ).map(({ filename }) => join(packs, filename));
  await installAdapter({ id: 'antigravity', label: 'Antigravity', entryPoint: 'node_modules/@pimote/antigravity/dist/index.js', legacyEntry }, (next) => {
    execFileSync('npm', ['install', '--prefix', next, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', ...archiveNames], { stdio: 'inherit' });
  });
} finally {
  await rm(packs, { recursive: true, force: true });
}
