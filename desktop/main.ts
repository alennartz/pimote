import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PIMOTE_STATE_DIR } from '../server/src/paths';
import { acquireDesktop } from '../server/src/registry';
import { createHost, parseIntent } from './host';
import { createNative } from './native';
import { openLocal } from './supervisor';
import { directLaunch } from './update.mjs';

const cli = resolve(dirname(process.execPath), '../Resources/pimote/bin/pimote.js');
const quietClose = join(PIMOTE_STATE_DIR, 'skip-local-stop-warning');
const native = createNative({
  openLocal: () => void host.open(null),
  connect: (url) => void host.open(url),
  quit: () => void host.quit(),
});
const host = createHost({
  native: {
    ...native,
    quit() {
      primary?.release();
      native.quit();
    },
  },
  openLocal: () => openLocal(PIMOTE_STATE_DIR, cli),
  warn: () => !existsSync(quietClose),
  disableWarning: () => writeFileSync(quietClose, '', { mode: 0o600 }),
});

let primary: Awaited<ReturnType<typeof acquireDesktop>> = null;
try {
  // Electrobun runs this entry in a Worker, which does not inherit argv.
  const direct = process.env.PIMOTE_DESKTOP_ARGS === undefined;
  const args: unknown = JSON.parse(process.env.PIMOTE_DESKTOP_ARGS ?? '[]');
  delete process.env.PIMOTE_DESKTOP_ARGS;
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
    throw new Error('Invalid desktop arguments');
  }
  const intent = parseIntent(args);
  // Finder and direct native shortcuts bypass the portable shell launcher.
  const redirect = direct ? directLaunch(dirname(process.execPath), PIMOTE_STATE_DIR) : null;
  if (redirect) {
    Bun.spawn([redirect], { detached: true, env: { ...process.env, PIMOTE_DESKTOP_ARGS: JSON.stringify(args) } }).unref();
    native.quit();
  } else {
    primary = await acquireDesktop(PIMOTE_STATE_DIR, intent, (next) => {
      void host.open(next);
    });
    if (primary) {
      await host.open(intent);
    } else {
      native.quit();
    }
  }
} catch (error) {
  primary?.release();
  await native.error(error instanceof Error ? error.message : String(error));
  native.quit();
}
