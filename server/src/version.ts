import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT_DIR = join(import.meta.dirname, '..', '..');

/** Read the installed Pimote package version from its package manifest. */
export async function getVersion(): Promise<string> {
  const raw = await readFile(join(ROOT_DIR, 'package.json'), 'utf8');
  const pkg: unknown = JSON.parse(raw);
  if (pkg === null || typeof pkg !== 'object' || !('version' in pkg)) {
    return '0.0.0';
  }
  return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
}
