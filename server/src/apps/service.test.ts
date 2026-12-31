import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppRouteReconciler } from './caddy-client.js';
import { AppService } from './service.js';
import { FileAppGatewayStore, FileAppStore } from './store.js';
import type { AppGatewayStore } from './store.js';
import type { AppRouteEntry, AppsConfig, AppsSnapshot, CaddyGatewayConfig } from './types.js';

interface InMemoryGatewayState {
  gateways: Array<CaddyGatewayConfig>;
}

class FakeReconciler implements AppRouteReconciler {
  lastRoutes: Array<AppRouteEntry> = [];
  serverPresent = false;
  failWith: Error | null = null;

  async reconcile(routes: ReadonlyArray<AppRouteEntry>): Promise<void> {
    if (this.failWith) {
      throw this.failWith;
    }
    this.lastRoutes = [...routes];
    this.serverPresent = true;
  }

  async closeServer(): Promise<void> {
    if (this.failWith) {
      throw this.failWith;
    }
    this.lastRoutes = [];
    this.serverPresent = false;
  }
}

const TEST_CONFIG: AppsConfig = {
  publicUrlTemplate: 'https://{slug}.apps.example.com',
  caddyAdminUrl: 'http://127.0.0.1:2019',
  caddyListen: '127.0.0.1:8080',
  caddyServerName: 'pimote_apps',
};

describe('AppService', () => {
  let dir: string;
  let storePath: string;
  let reconciler: FakeReconciler;
  const services: Array<AppService> = [];
  const gatewayState: InMemoryGatewayState = { gateways: [] };
  const memoryGatewayStore: AppGatewayStore = {
    read: async () => structuredClone(gatewayState.gateways),
    write: async (gateways) => {
      gatewayState.gateways = structuredClone([...gateways]);
    },
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pimote-apps-'));
    storePath = join(dir, 'apps.json');
    reconciler = new FakeReconciler();
    gatewayState.gateways = [];
  });

  afterEach(async () => {
    for (const service of services.splice(0)) {
      service.stop();
    }
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  function createService(
    createReconciler: (config: CaddyGatewayConfig) => AppRouteReconciler = () => reconciler,
    config: AppsConfig | null = TEST_CONFIG,
    gatewayStore: AppGatewayStore = memoryGatewayStore,
  ): AppService {
    const service = new AppService({
      config: config ?? undefined,
      pimotePort: 3000,
      store: new FileAppStore(storePath),
      gatewayStore,
      createReconciler,
    });
    services.push(service);
    return service;
  }

  it('persists registered apps across service restarts and reconciles routes to Caddy', async () => {
    const first = createService();
    await first.initialize();

    const registered = await first.register({
      slug: 'notes',
      title: 'Notes',
      description: 'Scratchpad',
      target: 'http://127.0.0.1:4173/',
      createdByConversationId: 'conversation-1',
      workspacePath: '/srv/notes',
    });

    expect(registered.app).toMatchObject({
      slug: 'notes',
      title: 'Notes',
      description: 'Scratchpad',
      target: 'http://127.0.0.1:4173',
      url: 'https://notes.apps.example.com',
      createdByConversationId: 'conversation-1',
      workspacePath: '/srv/notes',
    });
    expect(registered.sync.status).toBe('synced');
    expect(reconciler.lastRoutes).toEqual([{ slug: 'notes', hostname: 'notes.apps.example.com', target: 'http://127.0.0.1:4173' }]);

    // Reload into a brand-new AppService instance.
    reconciler.lastRoutes = [];
    const second = createService();
    const loaded = await second.initialize();
    expect(loaded.apps).toHaveLength(1);
    expect(loaded.apps[0]?.slug).toBe('notes');
    expect(reconciler.lastRoutes).toHaveLength(1);
  });

  it('revalidates persisted apps on startup and reconfiguration, notifying only on reconfiguration', async () => {
    const store = new FileAppStore(storePath);
    const createdAt = '2026-01-01T00:00:00.000Z';
    await store.write({
      version: 1,
      apps: [
        { slug: 'one', title: ' One ', target: 'http://127.0.0.1:4400', createdAt, updatedAt: createdAt },
        { slug: 'two', title: 'Two', target: 'http://127.0.0.1:4401', createdAt, updatedAt: createdAt },
        { slug: 'INVALID', title: 'Invalid', target: 'http://127.0.0.1:4402', createdAt, updatedAt: createdAt },
      ],
    });
    const nextReconciler = new FakeReconciler();
    const service = createService((config) => (config.caddyListen === '127.0.0.1:4400' ? nextReconciler : reconciler));
    const snapshots: Array<AppsSnapshot> = [];
    service.onChange((snapshot) => snapshots.push(snapshot));

    const initial = await service.initialize();
    expect(new Set(initial.apps.map(({ slug }) => slug))).toEqual(new Set(['one', 'two']));
    expect(initial.apps.find(({ slug }) => slug === 'one')?.title).toBe('One');
    expect(snapshots).toEqual([]);
    expect(new Set(reconciler.lastRoutes.map(({ slug }) => slug))).toEqual(new Set(['one', 'two']));

    const reloaded = await service.reconfigure({ ...TEST_CONFIG, caddyListen: '127.0.0.1:4400' });
    expect(reloaded.apps.map(({ slug }) => slug)).toEqual(['two']);
    expect(nextReconciler.lastRoutes.map(({ slug }) => slug)).toEqual(['two']);
    expect(snapshots).toEqual([reloaded]);
  });

  it('persists the icon through register, update, and restart', async () => {
    const service = createService();
    await service.initialize();

    const registered = await service.register({
      slug: 'iconic',
      title: 'Iconic',
      target: 'http://127.0.0.1:4400',
      icon: 'https://cdn.example.com/iconic.png',
    });
    expect(registered.app.icon).toBe('https://cdn.example.com/iconic.png');

    // Omitted icon on update keeps the existing one.
    const retitled = await service.update({ slug: 'iconic', title: 'Iconic v2' });
    expect(retitled.app.icon).toBe('https://cdn.example.com/iconic.png');

    // Blank icon clears it.
    const cleared = await service.update({ slug: 'iconic', icon: '  ' });
    expect(cleared.app.icon).toBeUndefined();

    const replaced = await service.update({ slug: 'iconic', icon: 'data:image/png;base64,AAAA' });
    expect(replaced.app.icon).toBe('data:image/png;base64,AAAA');

    const second = createService();
    const loaded = await second.initialize();
    expect(loaded.apps.find((app) => app.slug === 'iconic')?.icon).toBe('data:image/png;base64,AAAA');
  });

  it('rejects invalid icons at registration and update', async () => {
    const service = createService();
    await service.initialize();

    await expect(service.register({ slug: 'bad-icon', title: 'Bad', target: 'http://127.0.0.1:4401', icon: 'http://169.254.169.254/icon.png' })).rejects.toThrow(/metadata/i);
    await expect(service.register({ slug: 'bad-icon', title: 'Bad', target: 'http://127.0.0.1:4401', icon: 'javascript:alert(1)' })).rejects.toThrow(/http/);
    await service.register({ slug: 'bad-icon', title: 'Bad', target: 'http://127.0.0.1:4401' });
    await expect(service.update({ slug: 'bad-icon', icon: 'http://127.0.0.1:3000/icon.png' })).rejects.toThrow(/Pimote server port/);
  });

  it('rejects duplicate slugs unless overwrite is true', async () => {
    const service = createService();
    await service.initialize();
    await service.register({ slug: 'demo', title: 'Demo 1', target: 'http://127.0.0.1:4001' });

    await expect(service.register({ slug: 'demo', title: 'Demo 2', target: 'http://127.0.0.1:4002' })).rejects.toThrow(/already registered/);

    const replaced = await service.register({
      slug: 'demo',
      title: 'Demo 2',
      target: 'http://127.0.0.1:4002',
      overwrite: true,
    });
    expect(replaced.app.title).toBe('Demo 2');
    expect(replaced.app.target).toBe('http://127.0.0.1:4002');
  });

  it('updates metadata and target, removes apps, and notifies listeners', async () => {
    const service = createService();
    await service.initialize();

    const snapshots: Array<AppsSnapshot> = [];
    const unsubscribe = service.onChange((snap) => snapshots.push(snap));

    await service.register({ slug: 'alpha', title: 'Alpha', target: 'http://127.0.0.1:4100' });
    const updated = await service.update({ slug: 'alpha', title: 'Alpha v2', description: 'Updated', target: 'http://127.0.0.1:4101' });
    expect(updated.app).toMatchObject({ title: 'Alpha v2', description: 'Updated', target: 'http://127.0.0.1:4101' });

    expect(await service.remove('missing')).toMatchObject({ removed: false });
    expect(await service.remove('alpha')).toMatchObject({ removed: true });
    expect(service.list()).toEqual([]);
    expect(snapshots).toHaveLength(3);

    unsubscribe();
  });

  it('survives Caddy outage at boot and recovers on resync', async () => {
    const first = createService();
    await first.initialize();
    await first.register({ slug: 'tool', title: 'Tool', target: 'http://127.0.0.1:4200' });

    reconciler.failWith = new Error('connection refused');
    const second = createService();
    const boot = await second.initialize();
    expect(boot.apps).toHaveLength(1);
    expect(boot.sync.status).toBe('error');
    expect(boot.sync.error).toContain('connection refused');

    reconciler.failWith = null;
    const synced = await second.resync();
    expect(synced.sync.status).toBe('synced');
    expect(reconciler.lastRoutes).toHaveLength(1);
  });

  it('serializes concurrent registrations without losing records', async () => {
    const service = createService();
    await service.initialize();

    await Promise.all([
      service.register({ slug: 'app-a', title: 'App A', target: 'http://127.0.0.1:4301' }),
      service.register({ slug: 'app-b', title: 'App B', target: 'http://127.0.0.1:4302' }),
      service.register({ slug: 'app-c', title: 'App C', target: 'http://127.0.0.1:4303' }),
    ]);

    expect(service.list().map((app) => app.slug)).toEqual(['app-a', 'app-b', 'app-c']);
    expect(reconciler.lastRoutes).toHaveLength(3);
  });

  it('reconfigures publicUrlTemplate and reconciler at runtime, and rejects mutations when disabled', async () => {
    const nextReconciler = new FakeReconciler();
    const service = createService((config) => (config.caddyAdminUrl === TEST_CONFIG.caddyAdminUrl ? reconciler : nextReconciler));
    await service.initialize();
    await service.register({ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4400' });
    const reconfigured = await service.reconfigure({
      publicUrlTemplate: 'https://{slug}.reloaded.test',
      caddyAdminUrl: 'http://127.0.0.1:2020',
      caddyListen: ':8080',
      caddyServerName: 'pimote_apps',
    });
    expect(reconfigured.apps[0]?.url).toBe('https://demo.reloaded.test');
    expect(nextReconciler.lastRoutes).toMatchObject([{ slug: 'demo', hostname: 'demo.reloaded.test', target: 'http://127.0.0.1:4400' }]);

    const disabled = await service.disable();
    expect(service.isEnabled()).toBe(false);
    expect(disabled.sync.status).toBe('synced');
    expect(nextReconciler.lastRoutes).toEqual([]);
    expect((await new FileAppStore(storePath).read()).apps.map(({ slug }) => slug)).toEqual(['demo']);
    await expect(service.register({ slug: 'blocked', title: 'Blocked', target: 'http://127.0.0.1:4401' })).rejects.toThrow();

    const restored = await service.reconfigure(TEST_CONFIG);
    expect(service.isEnabled()).toBe(true);
    expect(restored.apps.map(({ slug }) => slug)).toEqual(['demo']);
    expect(reconciler.lastRoutes).toMatchObject([{ slug: 'demo', hostname: 'demo.apps.example.com' }]);
  });

  it('closes routes after in-flight mutations and rejects queued mutations when disabled', async () => {
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blockingReconciler: AppRouteReconciler = {
      async reconcile(routes) {
        if (routes.some(({ slug }) => slug === 'in-flight')) {
          start();
          await released;
        }
        await reconciler.reconcile(routes);
      },
      closeServer: () => reconciler.closeServer(),
    };
    const service = createService(() => blockingReconciler);
    await service.initialize();
    const inFlight = service.register({ slug: 'in-flight', title: 'In flight', target: 'http://127.0.0.1:4400' });
    await started;
    const queued = service.register({ slug: 'queued', title: 'Queued', target: 'http://127.0.0.1:4401' });
    const queuedRejection = expect(queued).rejects.toThrow();
    const disabling = service.disable();
    expect(service.isEnabled()).toBe(false);
    const afterDisable = service.register({ slug: 'later', title: 'Later', target: 'http://127.0.0.1:4402' });
    const laterRejection = expect(afterDisable).rejects.toThrow();

    release();
    await inFlight;
    await queuedRejection;
    await disabling;
    await laterRejection;
    expect(reconciler.lastRoutes).toEqual([]);
    expect((await new FileAppStore(storePath).read()).apps.map(({ slug }) => slug)).toEqual(['in-flight']);
  });

  it('retries cleanup after restart with Apps omitted', async () => {
    const gateways = new FileAppGatewayStore(join(dir, 'gateways.json'));
    const first = createService(() => reconciler, TEST_CONFIG, gateways);
    await first.initialize();
    await first.register({ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4400' });
    vi.useFakeTimers();
    reconciler.failWith = new Error('connection refused');
    expect((await first.disable()).sync).toMatchObject({ status: 'error', error: expect.any(String) });
    await vi.advanceTimersToNextTimerAsync();
    expect(reconciler.serverPresent).toBe(true);
    first.stop();
    reconciler.failWith = null;
    await vi.runAllTimersAsync();
    expect(reconciler.serverPresent).toBe(true);

    reconciler.failWith = new Error('connection refused');
    const restarted = createService(() => reconciler, null, gateways);
    const boot = await restarted.initialize();
    expect(boot.sync).toMatchObject({ status: 'error', error: expect.any(String) });
    expect(reconciler.serverPresent).toBe(true);
    const recovered = new Promise<void>((resolve) => {
      const unsubscribe = restarted.onChange(({ sync }) => {
        if (sync.status === 'synced') {
          unsubscribe();
          resolve();
        }
      });
    });
    reconciler.failWith = null;
    await vi.advanceTimersToNextTimerAsync();
    await recovered;
    expect(restarted.isEnabled()).toBe(false);
    expect(reconciler.serverPresent).toBe(false);
    expect((await new FileAppStore(storePath).read()).apps.map(({ slug }) => slug)).toEqual(['demo']);
  }, 15_000);

  it('cleans the old Caddy identity before activating a new one', async () => {
    const nextConfig = { ...TEST_CONFIG, caddyServerName: 'new_apps' };
    const next = new FakeReconciler();
    const service = createService((config) => (config.caddyServerName === nextConfig.caddyServerName ? next : reconciler));
    await service.initialize();
    await service.register({ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4400' });
    vi.useFakeTimers();
    reconciler.failWith = new Error('old Caddy unavailable');
    const pending = await service.reconfigure(nextConfig);
    expect(pending.sync).toMatchObject({ status: 'error', error: expect.any(String) });
    expect(reconciler.serverPresent).toBe(true);
    expect(next.serverPresent).toBe(false);

    const recovered = new Promise<void>((resolve) => {
      const unsubscribe = service.onChange(({ sync }) => {
        if (sync.status === 'synced') {
          unsubscribe();
          resolve();
        }
      });
    });
    reconciler.failWith = null;
    await vi.advanceTimersToNextTimerAsync();
    await recovered;
    expect(reconciler.serverPresent).toBe(false);
    expect(next.lastRoutes.map(({ slug }) => slug)).toEqual(['demo']);
  });

  it('closes the old gateway and retries catalog read failures across restart', async () => {
    const nextConfig = { ...TEST_CONFIG, caddyServerName: 'new_apps' };
    const next = new FakeReconciler();
    const catalog = new FileAppStore(storePath);
    const state = { readFails: false };
    const store = {
      read: async () => {
        if (state.readFails) {
          throw new Error('catalog unavailable');
        }
        return catalog.read();
      },
      write: (file: Parameters<FileAppStore['write']>[0]) => catalog.write(file),
    };
    const options = {
      pimotePort: 3000,
      store,
      gatewayStore: memoryGatewayStore,
      createReconciler: (config: CaddyGatewayConfig) => (config.caddyServerName === nextConfig.caddyServerName ? next : reconciler),
    };
    const first = new AppService({ ...options, config: TEST_CONFIG });
    services.push(first);
    await first.initialize();
    await first.register({ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4400' });
    vi.useFakeTimers();
    state.readFails = true;
    const pending = await first.reconfigure(nextConfig);
    expect(pending.sync).toMatchObject({ status: 'error', error: expect.any(String) });
    expect(reconciler.serverPresent).toBe(false);
    expect(next.serverPresent).toBe(false);
    await expect(first.register({ slug: 'blocked', title: 'Blocked', target: 'http://127.0.0.1:4401' })).rejects.toThrow();
    first.stop();

    const restarted = new AppService({ ...options, config: nextConfig });
    services.push(restarted);
    expect((await restarted.initialize()).sync).toMatchObject({ status: 'error', error: expect.any(String) });
    expect(next.serverPresent).toBe(false);
    const recovered = new Promise<void>((resolve) => {
      const unsubscribe = restarted.onChange(({ sync }) => {
        if (sync.status === 'synced') {
          unsubscribe();
          resolve();
        }
      });
    });
    state.readFails = false;
    await vi.advanceTimersToNextTimerAsync();
    await recovered;
    expect(next.lastRoutes.map(({ slug }) => slug)).toEqual(['demo']);

    state.readFails = true;
    expect((await restarted.reconfigure({ ...nextConfig, publicUrlTemplate: 'https://{slug}.changed.test' })).sync.status).toBe('error');
    state.readFails = false;
    expect((await restarted.resync()).sync.status).toBe('synced');
    state.readFails = true;
    expect((await restarted.reconfigure(nextConfig)).sync.status).toBe('error');
    expect((await restarted.disable()).sync.status).toBe('synced');
    expect(next.serverPresent).toBe(false);
    expect((await catalog.read()).apps.map(({ slug }) => slug)).toEqual(['demo']);
  });

  it('retries all recorded identities after restart even when one Caddy server is unavailable', async () => {
    const nextConfig = { ...TEST_CONFIG, caddyServerName: 'new_apps' };
    const next = new FakeReconciler();
    next.serverPresent = true;
    next.lastRoutes = [{ slug: 'legacy', hostname: 'legacy.apps.example.com', target: 'http://127.0.0.1:4401' }];
    const resolveCaddy = (config: CaddyGatewayConfig) => (config.caddyServerName === nextConfig.caddyServerName ? next : reconciler);
    const service = createService(resolveCaddy);
    await service.initialize();
    await service.register({ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4400' });
    reconciler.failWith = new Error('old Caddy unavailable');
    expect((await service.reconfigure(nextConfig)).sync.status).toBe('error');
    expect(next.serverPresent).toBe(true);
    service.stop();

    const restarted = createService(resolveCaddy, null);
    expect((await restarted.initialize()).sync).toMatchObject({ status: 'error', error: expect.any(String) });
    expect(reconciler.serverPresent).toBe(true);
    expect(next.serverPresent).toBe(false);
  });

  it('retains cleanup targets after a journal write fails after rename', async () => {
    const nextConfig = { ...TEST_CONFIG, caddyServerName: 'new_apps' };
    const next = new FakeReconciler();
    next.serverPresent = true;
    const gateways = new FileAppGatewayStore(join(dir, 'gateways.json'));
    const state = { failAfterRename: false };
    const gatewayStore = {
      read: () => gateways.read(),
      write: async (entries: ReadonlyArray<CaddyGatewayConfig>) => {
        await gateways.write(entries);
        if (state.failAfterRename && entries.some(({ caddyServerName }) => caddyServerName === 'new_apps')) {
          state.failAfterRename = false;
          throw new Error('directory sync failed');
        }
      },
    };
    const options = {
      pimotePort: 3000,
      store: new FileAppStore(storePath),
      gatewayStore,
      createReconciler: (config: CaddyGatewayConfig) => (config.caddyServerName === nextConfig.caddyServerName ? next : reconciler),
    };
    const first = new AppService({ ...options, config: TEST_CONFIG });
    services.push(first);
    await first.initialize();
    await first.register({ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4400' });
    vi.useFakeTimers();
    state.failAfterRename = true;
    expect((await first.reconfigure(nextConfig)).sync.status).toBe('error');
    expect(next.serverPresent).toBe(true);
    first.stop();
    next.failWith = new Error('Caddy unavailable');

    const restarted = new AppService(options);
    services.push(restarted);
    expect((await restarted.initialize()).sync.status).toBe('error');
    const recovered = new Promise<void>((resolve) => {
      const unsubscribe = restarted.onChange(({ sync }) => {
        if (sync.status === 'synced') {
          unsubscribe();
          resolve();
        }
      });
    });
    next.failWith = null;
    await vi.advanceTimersToNextTimerAsync();
    await recovered;
    expect(next.serverPresent).toBe(false);
  }, 15_000);

  it('cancels an active-route retry when Apps are disabled', async () => {
    const service = createService();
    await service.initialize();
    await service.register({ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4400' });
    vi.useFakeTimers();
    reconciler.failWith = new Error('connection refused');
    expect((await service.resync()).sync.status).toBe('error');
    reconciler.failWith = null;
    expect((await service.disable()).sync.status).toBe('synced');
    await vi.runAllTimersAsync();
    expect(service.isEnabled()).toBe(false);
    expect(reconciler.serverPresent).toBe(false);
  });

  it('keeps an unrecorded existing server pending when identity persistence and cleanup fail', async () => {
    const disk = { unavailable: true };
    reconciler.serverPresent = true;
    reconciler.lastRoutes = [{ slug: 'legacy', hostname: 'legacy.apps.example.com', target: 'http://127.0.0.1:4400' }];
    const service = new AppService({
      config: TEST_CONFIG,
      pimotePort: 3000,
      store: new FileAppStore(storePath),
      gatewayStore: {
        read: async () => [],
        write: async (gateways) => {
          if (disk.unavailable && gateways.length > 0) {
            throw new Error('disk unavailable');
          }
        },
      },
      createReconciler: () => reconciler,
    });
    services.push(service);
    vi.useFakeTimers();
    expect((await service.initialize()).sync).toMatchObject({ status: 'error', error: expect.any(String) });
    expect((await service.resync()).sync.status).toBe('error');
    expect(reconciler.lastRoutes.map(({ slug }) => slug)).toEqual(['legacy']);
    reconciler.failWith = new Error('Caddy unavailable');
    const disabled = await service.disable();
    expect(disabled.sync).toMatchObject({ status: 'error', error: expect.any(String) });
    expect(reconciler.serverPresent).toBe(true);

    const recovered = new Promise<void>((resolve) => {
      const unsubscribe = service.onChange(({ sync }) => {
        if (sync.status === 'synced') {
          unsubscribe();
          resolve();
        }
      });
    });
    reconciler.failWith = null;
    disk.unavailable = false;
    await vi.advanceTimersToNextTimerAsync();
    await recovered;
    expect(service.isEnabled()).toBe(false);
    expect(reconciler.serverPresent).toBe(false);
  });

  it('attempts to close a known server when the gateway journal cannot be read', async () => {
    reconciler.serverPresent = true;
    reconciler.lastRoutes = [{ slug: 'legacy', hostname: 'legacy.apps.example.com', target: 'http://127.0.0.1:4400' }];
    const journal = { unavailable: true };
    const service = new AppService({
      config: TEST_CONFIG,
      pimotePort: 3000,
      store: new FileAppStore(storePath),
      gatewayStore: {
        read: async () => {
          if (journal.unavailable) {
            throw new Error('journal unavailable');
          }
          return [];
        },
        write: async () => undefined,
      },
      createReconciler: () => reconciler,
    });
    services.push(service);
    vi.useFakeTimers();
    expect((await service.initialize()).sync).toMatchObject({ status: 'error', error: expect.any(String) });
    expect((await service.disable()).sync).toMatchObject({ status: 'error', error: expect.any(String) });
    expect(reconciler.serverPresent).toBe(false);

    const recovered = new Promise<void>((resolve) => {
      const unsubscribe = service.onChange(({ sync }) => {
        if (sync.status === 'synced') {
          unsubscribe();
          resolve();
        }
      });
    });
    journal.unavailable = false;
    await vi.advanceTimersToNextTimerAsync();
    await recovered;
    expect(service.isEnabled()).toBe(false);
  });
});
