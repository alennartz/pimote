import { join } from 'node:path';
import { spawn } from 'bun';
import { portable, portableRoot } from './update.mjs';
import { PIMOTE_STATE_DIR } from './pimote/server/dist/paths.js';

async function launch(args) {
  const root = portableRoot(import.meta.dirname);
  const install = portable(root);
  if (['update', 'rollback'].includes(args[0])) {
    console.log(JSON.stringify(await install.command(args)));
    return;
  }
  if (['help', '--help', '-h'].includes(args[0])) {
    console.log(`Desktop: pimote [--connect <server-origin>]
Headless: pimote --server [--loopback] [--port <port>]
Portable: pimote update [--status | --rollback | [--check | --stage] [--channel latest|next] [--version VERSION]]
          pimote rollback
Updates and rollbacks are staged until you quit Pimote and launch it again.\n`);
  }
  const release = install.select(args, PIMOTE_STATE_DIR);
  const io = { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' };
  if (args.length && args[0] !== '--connect') {
    if (release.root === root) {
      await import('./pimote/bin/pimote.js');
      return;
    }
    const config = join(import.meta.dirname, 'pimote/desktop/runtime.toml');
    const command = [release.bun, '--no-env-file', `--config=${config}`, release.cli, ...args];
    if (process.platform !== 'win32') {
      process.execve(release.bun, command, process.env);
    }
    process.exitCode = await spawn(command, io).exited;
    return;
  }
  // Electrobun's main Worker doesn't inherit the launcher's argv.
  const child = spawn([release.native], { ...io, env: { ...process.env, PIMOTE_DESKTOP_ARGS: JSON.stringify(args) } });
  process.exitCode = await child.exited;
}

try {
  await launch(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
