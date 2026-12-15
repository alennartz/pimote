import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { discoverServer } from './registry.js';

const bunAvailable = spawnSync('bun', ['--version']).status === 0;

it.skipIf(!bunAvailable).each(['stop', 'disconnect'])(
  'supervised Bun first launch, authentication and %s',
  async (shutdown) => {
    const home = await mkdtemp(join(tmpdir(), 'pimote-supervised-'));
    const child = spawn('bun', ['-e', `import {runCli} from ${JSON.stringify(new URL('./cli.ts', import.meta.url).href)}; await runCli(['start', '--loopback'])`], {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, 'agent'), XDG_CONFIG_HOME: home, XDG_STATE_HOME: home, PIMOTE_SUPERVISED: '1' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let errors = '';
    child.stderr?.on('data', (chunk) => {
      errors += String(chunk);
    });
    const exited = once(child, 'exit');
    try {
      const [ready] = await Promise.race([
        once(child, 'message'),
        exited.then(() => {
          throw new Error(`Server exited before readiness: ${errors}`);
        }),
      ]);
      expect(ready).toMatchObject({ type: 'ready', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\//) });
      child.send({ type: 'busy', id: 4 });
      expect((await once(child, 'message'))[0]).toEqual({ type: 'busy', id: 4, busy: false });
      const { origin } = new URL(ready.url);
      expect(await discoverServer(join(home, 'pimote'))).toEqual({ url: origin, embedded: true });
      expect((await fetch(`${origin}/health`)).status).toBe(403);
      const login = await fetch(ready.url, { redirect: 'manual' });
      expect(login.headers.get('location')).toBe('/');
      const session = login.headers.get('set-cookie');
      expect(session).toMatch(/HttpOnly/i);
      expect(session).toMatch(/SameSite=Strict/i);
      const cookie = session!.split(';')[0];
      expect((await fetch(ready.url, { redirect: 'manual' })).status).toBe(403);
      expect((await fetch(`${origin}/health`, { headers: { cookie } })).status).toBe(200);
      expect((await fetch(`${origin}/health`, { headers: { cookie, origin: 'https://example.com' } })).status).toBe(403);
      for (const headers of [{ origin }, { cookie, origin: 'null' }, { cookie, origin, host: 'example.com' }]) {
        const ws = new WebSocket(`${origin}/ws`, { headers });
        await expect(once(ws, 'open')).rejects.toThrow();
      }
      const ws = new WebSocket(`${origin}/ws`, { headers: { cookie, origin } });
      const [frame] = await once(ws, 'message');
      expect(JSON.parse(frame.toString())).toMatchObject({ type: 'server_capabilities' });
      ws.close();
      if (shutdown === 'stop') {
        child.send({ type: 'stop' });
      } else {
        child.disconnect();
      }
      expect((await exited)[0], errors).toBe(0);
    } finally {
      child.kill('SIGKILL');
      await exited;
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);
