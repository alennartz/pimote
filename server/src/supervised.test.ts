import { spawn, spawnSync } from 'node:child_process';
import { once, on } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { discoverServer } from './registry.js';

const bunAvailable = spawnSync('bun', ['--version']).status === 0;

async function withDesktop(home: string, run: (ws: WebSocket) => Promise<void>, shutdown = 'stop') {
  const child = spawn('bun', ['-e', `import {runCli} from ${JSON.stringify(new URL('./cli.ts', import.meta.url).href)}; await runCli(['start', '--loopback'])`], {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, 'agent'), XDG_CONFIG_HOME: home, XDG_STATE_HOME: home, PIMOTE_SUPERVISED: '1' },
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
    await run(ws);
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
  }
}

async function request(ws: WebSocket, type: string) {
  const frames = on(ws, 'message', { close: ['close'] });
  ws.send(JSON.stringify({ type, id: type }));
  for await (const [frame] of frames) {
    const response = JSON.parse(frame.toString());
    if (response.id === type) {
      expect(response).toMatchObject({ success: true });
      return response.data;
    }
  }
  throw new Error(`No response for ${type}`);
}

it.skipIf(!bunAvailable).each(['stop', 'disconnect'])(
  'supervised Bun first launch, authentication and %s',
  async (shutdown) => {
    const home = await mkdtemp(join(tmpdir(), 'pimote-supervised-'));
    try {
      await withDesktop(
        home,
        async () => {
          expect(JSON.parse(await readFile(join(home, 'pimote', 'config.json'), 'utf8')).roots).toEqual([]);
          expect(existsSync(join(home, 'projects'))).toBe(false);
        },
        shutdown,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(!bunAvailable)(
  'persists desktop onboarding across restarts and discovers a custom Pi model without a conversation',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'pimote-onboarding-'));
    try {
      await mkdir(join(home, 'repos'));
      await withDesktop(home, async (ws) => {
        expect(JSON.parse(await readFile(join(home, 'pimote', 'config.json'), 'utf8')).roots).toEqual([]);
        expect(await request(ws, 'get_onboarding_status')).toEqual({ pending: true, managerReady: false });
        const provider = { baseUrl: 'http://127.0.0.1:1', api: 'openai-completions', apiKey: 'private-key', models: [{ id: 'other' }, { id: 'local-chat' }] };
        await writeFile(join(home, 'agent', 'settings.json'), JSON.stringify({ defaultProvider: 'custom', defaultModel: 'local-chat' }));
        await writeFile(join(home, 'agent', 'models.json'), JSON.stringify({ providers: { custom: provider } }));
        expect(await request(ws, 'get_onboarding_status')).toEqual({ pending: true, managerReady: true, provider: 'custom', model: 'local-chat' });
      });
      await withDesktop(home, async (ws) => {
        expect(await request(ws, 'get_onboarding_status')).toMatchObject({ pending: true, managerReady: true });
        await request(ws, 'dismiss_onboarding');
        expect(await request(ws, 'get_onboarding_status')).toMatchObject({ pending: false });
      });
      await withDesktop(home, async (ws) => {
        expect(await request(ws, 'get_onboarding_status')).toMatchObject({ pending: false, managerReady: true });
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(!bunAvailable)(
  'recognizes saved Pi API keys and OAuth credentials without returning them to the desktop',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'pimote-credentials-'));
    try {
      await withDesktop(home, async (ws) => {
        const auth = join(home, 'agent', 'auth.json');
        for (const credentials of [
          { openai: { type: 'api_key', key: 'private-key' } },
          { 'openai-codex': { type: 'oauth', access: 'private-token', refresh: 'private-refresh', expires: Date.now() + 3_600_000 } },
        ]) {
          await writeFile(auth, JSON.stringify(credentials));
          const status = await request(ws, 'get_onboarding_status');
          expect(status).toMatchObject({ pending: true, managerReady: true });
          expect(JSON.stringify(status)).not.toContain('private');
          await writeFile(auth, '{}');
          expect(await request(ws, 'get_onboarding_status')).toEqual({ pending: true, managerReady: false });
        }
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(!bunAvailable)(
  'does not onboard an existing setup even without roots or credentials',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'pimote-existing-'));
    try {
      await mkdir(join(home, 'pimote'));
      await writeFile(join(home, 'pimote', 'config.json'), JSON.stringify({ roots: [] }));
      await withDesktop(home, async (ws) => {
        expect(await request(ws, 'get_onboarding_status')).toEqual({ pending: false, managerReady: false });
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);
