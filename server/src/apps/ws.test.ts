import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { PimoteEvent, PimoteResponse, PimoteServerMessage } from '../../../shared/dist/index.js';
import { createServer } from '../server.js';
import type { PimoteServer } from '../server.js';
import { InMemoryStaticHostRegistry } from '../static-host/index.js';
import { AppService, FileAppGatewayStore, FileAppStore } from './index.js';
import type { AppRouteReconciler } from './index.js';

interface WsClient {
  ws: WebSocket;
  events: Array<PimoteEvent>;
  sendCommand(command: Record<string, unknown>): Promise<PimoteResponse>;
  waitForEvent(predicate: (event: PimoteEvent) => boolean, timeoutMs?: number): Promise<PimoteEvent>;
  close(): void;
}

function connectClient(port: number, clientId: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?clientId=${encodeURIComponent(clientId)}`);
    const events: Array<PimoteEvent> = [];
    const pendingResponses = new Map<string, (response: PimoteResponse) => void>();
    const waiters: Array<{ predicate: (event: PimoteEvent) => boolean; resolve: (event: PimoteEvent) => void }> = [];
    let nextId = 1;

    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as PimoteServerMessage;
      if ('id' in msg && 'success' in msg) {
        const resolver = pendingResponses.get(msg.id);
        if (resolver) {
          pendingResponses.delete(msg.id);
          resolver(msg);
        }
        return;
      }
      const event = msg;
      events.push(event);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(event)) {
          const matched = waiters.splice(i, 1)[0];
          matched.resolve(event);
        }
      }
    });

    ws.once('open', () => {
      resolve({
        ws,
        events,
        sendCommand(command) {
          const id = `req-${nextId++}`;
          return new Promise<PimoteResponse>((res) => {
            pendingResponses.set(id, res);
            ws.send(JSON.stringify({ ...command, id }));
          });
        },
        waitForEvent(predicate, timeoutMs = 2000) {
          const existing = events.find(predicate);
          if (existing) {
            return Promise.resolve(existing);
          }
          return new Promise<PimoteEvent>((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Timed out waiting for WebSocket event')), timeoutMs);
            waiters.push({
              predicate,
              resolve: (event) => {
                clearTimeout(timer);
                res(event);
              },
            });
          });
        },
        close() {
          ws.close();
        },
      });
    });
    ws.once('error', reject);
  });
}

describe('Apps server integration', () => {
  let dir: string;
  let server: PimoteServer;
  let port: number;
  let appService: AppService;
  let caddyOffline: boolean;
  const clients: Array<WsClient> = [];
  const reconciler: AppRouteReconciler = {
    reconcile: async () => {
      if (caddyOffline) {
        throw new Error('Caddy offline');
      }
    },
    closeServer: async () => {
      if (caddyOffline) {
        throw new Error('Caddy offline');
      }
    },
  };

  async function startServer(): Promise<void> {
    server = await createServer(
      { roots: [dir], managerRoot: join(dir, 'manager'), idleTimeout: 60_000, bufferSize: 100, port: 0 },
      { getAllConversations: () => [], getConversation: () => undefined } as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      new InMemoryStaticHostRegistry(),
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      { appService },
    );

    await server.start(0);
    const addr = server.httpServer.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected TCP port');
    }
    port = addr.port;
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pimote-apps-ws-'));
    caddyOffline = false;
    appService = new AppService({
      config: {
        publicUrlTemplate: 'https://{slug}.apps.example.com',
        caddyAdminUrl: 'http://127.0.0.1:2019',
        caddyListen: '127.0.0.1:8080',
        caddyServerName: 'pimote_apps',
      },
      pimotePort: 3000,
      store: new FileAppStore(join(dir, 'apps.json')),
      gatewayStore: new FileAppGatewayStore(join(dir, 'gateways.json')),
      createReconciler: () => reconciler,
    });
    await appService.initialize();
    await startServer();
  });

  afterEach(async () => {
    while (clients.length > 0) {
      clients.pop()!.close();
    }
    await server?.close();
    appService?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('advertises apps capability, handles CRUD commands, and broadcasts apps_changed to other clients', async () => {
    const alice = await connectClient(port, 'alice');
    const bob = await connectClient(port, 'bob');
    clients.push(alice, bob);

    const caps = await alice.waitForEvent((e) => e.type === 'server_capabilities');
    expect(caps).toMatchObject({ type: 'server_capabilities', apps: true });

    const registerResp = await alice.sendCommand({
      type: 'register_app',
      slug: 'planner',
      title: 'Planner',
      target: 'http://127.0.0.1:4173',
      description: 'Task board',
      icon: 'http://127.0.0.1:4173/logo.png',
    });
    expect(registerResp.success).toBe(true);
    expect(registerResp.data).toMatchObject({
      app: { slug: 'planner', title: 'Planner', url: 'https://planner.apps.example.com', icon: 'http://127.0.0.1:4173/logo.png' },
      sync: { status: 'synced' },
    });

    const broadcast = await bob.waitForEvent((e) => e.type === 'apps_changed' && e.apps.length === 1);
    expect(broadcast).toMatchObject({
      type: 'apps_changed',
      apps: [{ slug: 'planner', title: 'Planner' }],
      sync: { status: 'synced' },
    });

    const listResp = await bob.sendCommand({ type: 'list_apps' });
    expect(listResp.success).toBe(true);
    expect((listResp.data as { apps: Array<unknown> }).apps).toHaveLength(1);

    const updateResp = await bob.sendCommand({
      type: 'update_app',
      slug: 'planner',
      title: 'Planner Pro',
      icon: '',
    });
    expect(updateResp.success).toBe(true);
    expect(updateResp.data).toMatchObject({ app: { title: 'Planner Pro' } });
    expect((updateResp.data as { app: { icon?: string } }).app.icon).toBeUndefined();

    bob.events.length = 0;
    const removeResp = await alice.sendCommand({ type: 'remove_app', slug: 'planner' });
    expect(removeResp.success).toBe(true);
    expect(removeResp.data).toMatchObject({ removed: true });

    const emptyBroadcast = await bob.waitForEvent((e) => e.type === 'apps_changed' && e.apps.length === 0);
    expect(emptyBroadcast).toMatchObject({ type: 'apps_changed', apps: [] });
  });

  it('applies updated gateway port restrictions to icon redirects', async () => {
    let blocked = false;
    let blockedTargetReached = false;
    const target = http.createServer((_req, res) => {
      if (blocked) {
        blockedTargetReached = true;
      }
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
    });
    await new Promise<void>((resolve) => {
      target.listen(0, '127.0.0.1', resolve);
    });
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress === 'string') {
      throw new Error('Expected TCP port');
    }
    const source = http.createServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${targetAddress.port}/image` });
      res.end();
    });
    await new Promise<void>((resolve) => {
      source.listen(0, '127.0.0.1', resolve);
    });
    try {
      const sourceAddress = source.address();
      if (!sourceAddress || typeof sourceAddress === 'string') {
        throw new Error('Expected TCP port');
      }
      const icon = `http://127.0.0.1:${sourceAddress.port}/icon`;
      await appService.register({ slug: 'planner', title: 'Planner', target: 'http://127.0.0.1:4173', icon });
      const proxy = `http://127.0.0.1:${port}/app-icons/planner`;
      expect((await fetch(proxy)).ok).toBe(true);

      await appService.update({ slug: 'planner', icon: `${icon}?updated=1` });
      await appService.reconfigure({
        publicUrlTemplate: 'https://{slug}.apps.example.com',
        caddyAdminUrl: 'http://127.0.0.1:2019',
        caddyListen: `127.0.0.1:${targetAddress.port}`,
        caddyServerName: 'pimote_apps',
      });
      blocked = true;
      expect((await fetch(proxy)).ok).toBe(false);
      expect(blockedTargetReached).toBe(false);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => {
          source.close(() => resolve());
        }),
        new Promise<void>((resolve) => {
          target.close(() => resolve());
        }),
      ]);
    }
  });

  it('stops an in-flight icon redirect when Apps are disabled', async () => {
    let targetReached = false;
    const target = http.createServer((_req, res) => {
      targetReached = true;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
    });
    await new Promise<void>((resolve) => {
      target.listen(0, '127.0.0.1', resolve);
    });
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress === 'string') {
      throw new Error('Expected TCP port');
    }

    let startRedirect!: () => void;
    let releaseRedirect!: () => void;
    const redirectStarted = new Promise<void>((resolve) => {
      startRedirect = resolve;
    });
    const redirectReleased = new Promise<void>((resolve) => {
      releaseRedirect = resolve;
    });
    const source = http.createServer((_req, res) => {
      startRedirect();
      void redirectReleased.then(() => {
        res.writeHead(302, { Location: `http://127.0.0.1:${targetAddress.port}/image` });
        res.end();
      });
    });
    await new Promise<void>((resolve) => {
      source.listen(0, '127.0.0.1', resolve);
    });
    try {
      const sourceAddress = source.address();
      if (!sourceAddress || typeof sourceAddress === 'string') {
        throw new Error('Expected TCP port');
      }
      await appService.register({ slug: 'planner', title: 'Planner', target: 'http://127.0.0.1:4173', icon: `http://127.0.0.1:${sourceAddress.port}/icon` });
      const response = fetch(`http://127.0.0.1:${port}/app-icons/planner`);
      await redirectStarted;
      await appService.disable();
      releaseRedirect();
      expect((await response).ok).toBe(false);
      expect(targetReached).toBe(false);
    } finally {
      releaseRedirect();
      await Promise.all([
        new Promise<void>((resolve) => {
          source.close(() => resolve());
        }),
        new Promise<void>((resolve) => {
          target.close(() => resolve());
        }),
      ]);
    }
  });

  it('reports pending disabled-route cleanup on reconnect and restart until retry succeeds', async () => {
    const alice = await connectClient(port, 'alice');
    clients.push(alice);
    expect((await alice.sendCommand({ type: 'register_app', slug: 'planner', title: 'Planner', target: 'http://127.0.0.1:4173' })).success).toBe(true);
    const enabledClient = await connectClient(port, 'enabled');
    clients.push(enabledClient);
    expect(await enabledClient.waitForEvent((e) => e.type === 'apps_changed')).toMatchObject({ apps: [{ slug: 'planner' }], sync: { status: 'synced' } });

    caddyOffline = true;
    await appService.disable();
    const failure = await alice.waitForEvent((e) => e.type === 'apps_changed' && e.sync.status === 'error');
    expect(failure).toMatchObject({ apps: [], sync: { status: 'error', error: expect.stringContaining('Caddy offline') } });

    const bob = await connectClient(port, 'bob');
    clients.push(bob);
    expect(await bob.waitForEvent((e) => e.type === 'server_capabilities')).toMatchObject({ apps: false });
    expect(await bob.waitForEvent((e) => e.type === 'apps_changed')).toMatchObject({ apps: [], sync: { status: 'error', error: expect.stringContaining('Caddy offline') } });
    expect((await bob.sendCommand({ type: 'list_apps' })).success).toBe(false);

    appService.stop();
    await server.close();
    appService = new AppService({
      pimotePort: 3000,
      store: new FileAppStore(join(dir, 'apps.json')),
      gatewayStore: new FileAppGatewayStore(join(dir, 'gateways.json')),
      createReconciler: () => reconciler,
    });
    await appService.initialize();
    await startServer();

    const charlie = await connectClient(port, 'charlie');
    clients.push(charlie);
    expect(await charlie.waitForEvent((e) => e.type === 'server_capabilities')).toMatchObject({ apps: false });
    expect(await charlie.waitForEvent((e) => e.type === 'apps_changed')).toMatchObject({ apps: [], sync: { status: 'error', error: expect.stringContaining('Caddy offline') } });

    caddyOffline = false;
    expect(await charlie.waitForEvent((e) => e.type === 'apps_changed' && e.sync.status === 'synced', 5000)).toMatchObject({ apps: [] });
    expect(appService.isEnabled()).toBe(false);
    expect((await charlie.sendCommand({ type: 'list_apps' })).success).toBe(false);
  });
});
