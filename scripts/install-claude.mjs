import { execFileSync } from 'node:child_process';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { installAdapter } from './install-adapter.mjs';

const source = join(import.meta.dirname, '../adapters/claude');
await installAdapter({ id: 'claude', label: 'Claude Agent', entryPoint: 'dist/index.js' }, async (next) => {
  for (const file of ['package.json', 'package-lock.json', 'dist']) {
    await cp(join(source, file), join(next, file), { recursive: true });
  }
  execFileSync('npm', ['ci', '--prefix', next, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { stdio: 'inherit' });
});
