import { dirname, resolve } from 'node:path';
import { discoverServer } from '../server/src/registry';
import type { Backend } from './host';

async function bounded<T>(operation: Promise<T>, ms: number, message: string): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error(message)), ms);
  try {
    return await Promise.race([operation, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function standalone(stateDir: string): Promise<Backend | undefined> {
  const endpoint = await discoverServer(stateDir);
  if (!endpoint) {
    return;
  }
  if (endpoint.embedded) {
    throw new Error('A desktop server is still using this Pimote state directory. Wait for it to stop before reopening.');
  }
  return { kind: 'connected', url: endpoint.url };
}

export async function openLocal(stateDir: string, cli: string, env: NodeJS.ProcessEnv = process.env): Promise<Backend> {
  const connected = await standalone(stateDir);
  if (connected) {
    return connected;
  }

  const ready = Promise.withResolvers<string>();
  const status = { id: 0, pending: Promise.withResolvers<boolean>() };
  const config = resolve(dirname(cli), '../desktop/runtime.toml');
  const child = Bun.spawn([process.execPath, '--no-env-file', `--config=${config}`, cli, 'start', '--loopback'], {
    env: { ...env, PIMOTE_SUPERVISED: '1' },
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
    ipc(message: { type?: unknown; id?: unknown; url?: unknown; busy?: unknown; message?: unknown } | null) {
      if (message?.type === 'config_error' && typeof message.message === 'string') {
        ready.reject(new Error(message.message));
      }
      if (message?.type === 'ready' && typeof message.url === 'string') {
        ready.resolve(message.url);
      }
      if (message?.type === 'busy' && message.id === status.id && typeof message.busy === 'boolean') {
        status.pending.resolve(message.busy);
      }
    },
  });
  void child.exited.then((code) => {
    ready.reject(new Error(`Local Pimote server exited during startup (status ${code}). Check the Pimote configuration and server logs.`));
    status.pending.resolve(true);
  });

  async function stop() {
    if (child.exitCode !== null) {
      return;
    }
    try {
      child.send({ type: 'stop' });
      await bounded(child.exited, 10_000, 'Local server did not stop');
    } catch {
      child.kill('SIGKILL');
      await child.exited;
    }
  }

  async function hasActiveWork() {
    status.pending = Promise.withResolvers<boolean>();
    try {
      child.send({ type: 'busy', id: ++status.id });
      return await bounded(status.pending.promise, 3000, 'Local server did not report activity');
    } catch {
      // An unresponsive server may still be running agent tools.
      return true;
    }
  }

  try {
    const url = await bounded(ready.promise, 60_000, 'Local Pimote server did not start within a minute.');
    return { kind: 'owned', url, exited: child.exited, stop, hasActiveWork };
  } catch (error) {
    await stop();
    // A standalone launch may have acquired the state directory first.
    const winner = await standalone(stateDir);
    if (winner) {
      return winner;
    }
    throw error;
  }
}
