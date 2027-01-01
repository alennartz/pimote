import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export async function installAdapter({ id, label, entryPoint, legacyEntry }, populate) {
  const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'pimote');
  const adapters = join(config, 'adapters');
  const prefix = join(adapters, id);
  const entry = join(config, 'extensions', id + '.mjs');
  const managedEntry = `export { default } from '../adapters/${id}/${entryPoint}';\n`;
  await replaceAdapter(adapters, prefix, id, populate);
  await mkdir(join(config, 'extensions'), { recursive: true });
  try {
    await writeFile(entry, managedEntry, { flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw error;
    }
    const existing = (await lstat(entry)).isFile() ? await readFile(entry, 'utf8') : undefined;
    if (legacyEntry && existing?.trim() === legacyEntry) {
      await writeFile(entry, managedEntry);
    } else if (existing !== managedEntry) {
      console.log(`[pimote] Left custom extension entry unchanged: ${entry}`);
    }
  }
  console.log(`[pimote] Installed ${label} adapter to ${prefix}`);
}

async function replaceAdapter(adapters, prefix, id, populate) {
  await mkdir(adapters, { recursive: true });
  const staging = await mkdtemp(join(adapters, `.${id}-install-`));
  const next = join(staging, 'next');
  const previous = join(staging, 'previous');
  let preserveBackup = false;
  try {
    await mkdir(next);
    await populate(next);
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
