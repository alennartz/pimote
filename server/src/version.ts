import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT_DIR = join(import.meta.dirname, '..', '..');

/** Read the installed Pimote package version from its package manifest. */
export async function getVersion(): Promise<string> {
  const raw = await readFile(join(ROOT_DIR, 'package.json'), 'utf8');
  const pkg = JSON.parse(raw);
  return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
}
