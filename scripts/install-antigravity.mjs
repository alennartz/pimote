import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = join(import.meta.dirname, '..');
const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'pimote');
const adapters = join(config, 'adapters');
const prefix = join(adapters, 'antigravity');
const entry = join(config, 'extensions', 'antigravity.mjs');
const legacyEntry = "export { default } from '../adapters/node_modules/@pimote/antigravity/dist/index.js';";
const managedEntry = "export { default } from '../adapters/antigravity/node_modules/@pimote/antigravity/dist/index.js';\n";

const packs = await mkdtemp(join(tmpdir(), 'pimote-antigravity-pack-'));
try {
  const archiveNames = JSON.parse(
    execFileSync('npm', ['pack', '--prefix', 'adapters', '--workspace', '@pimote/acp', '--workspace', '@pimote/antigravity', '--pack-destination', packs, '--json'], {
      cwd: repo,
      encoding: 'utf8',
    }),
  ).map(({ filename }) => join(packs, filename));
  await installAdapter(archiveNames);

  await mkdir(join(config, 'extensions'), { recursive: true });
  try {
    await writeFile(entry, managedEntry, { flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw error;
    }
    const existing = (await lstat(entry)).isFile() ? await readFile(entry, 'utf8') : undefined;
    if (existing?.trim() === legacyEntry) {
      await writeFile(entry, managedEntry);
    } else if (existing !== managedEntry) {
      console.log(`[pimote] Left custom extension entry unchanged: ${entry}`);
    }
  }
  console.log(`[pimote] Installed Antigravity adapter to ${prefix}`);
} finally {
  await rm(packs, { recursive: true, force: true });
}

async function installAdapter(archiveNames) {
  await mkdir(adapters, { recursive: true });
  const staging = await mkdtemp(join(adapters, '.antigravity-install-'));
  const next = join(staging, 'next');
  const previous = join(staging, 'previous');
  let preserveBackup = false;
  try {
    await mkdir(next);
    execFileSync('npm', ['install', '--prefix', next, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', ...archiveNames], { stdio: 'inherit' });
    let hadPrevious = false;
    try {
      await rename(prefix, previous);
      hadPrevious = true;
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw error;
      }
    }
    try {
      await rename(next, prefix);
    } catch (error) {
      if (hadPrevious) {
        preserveBackup = true;
        await rename(previous, prefix);
        preserveBackup = false;
      }
      throw error;
    }
  } finally {
    if (!preserveBackup) {
      await rm(staging, { recursive: true, force: true });
    }
  }
}
