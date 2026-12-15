import { dirname, join } from 'node:path';
import { spawn } from 'bun';

const args = process.argv.slice(2);
if (['help', '--help', '-h'].includes(args[0])) {
  console.log('Desktop: pimote [--connect <server-origin>]\nHeadless: pimote --server [--loopback] [--port <port>]\n');
}
if (args.length && args[0] !== '--connect') {
  await import('./pimote/bin/pimote.js');
} else {
  // Electrobun's main Worker doesn't inherit the launcher's argv.
  const launcher = join(dirname(process.execPath), process.platform === 'win32' ? 'launcher.exe' : 'launcher');
  const child = spawn([launcher], {
    env: { ...process.env, PIMOTE_DESKTOP_ARGS: JSON.stringify(args) },
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  process.exitCode = await child.exited;
}
