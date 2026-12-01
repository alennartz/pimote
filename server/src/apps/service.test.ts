import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppRouteReconciler } from './caddy-client.js';
import { AppService } from './service.js';
import { FileAppStore } from './store.js';
import type { AppRouteEntry, AppsConfig, AppsSnapshot } from './types.js';

class FakeReconciler implements AppRouteReconciler {
  lastRoutes: Array<AppRouteEntry> = [];
  failWith: Error | null = null;

  async reconcile(routes: ReadonlyArray<AppRouteEntry>): Promise<void> {
    if (this.failWith) {
      throw this.failWith;
    }
    this.lastRoutes = [...routes];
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

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pimote-apps-'));
    storePath = join(dir, 'apps.json');
    reconciler = new FakeReconciler();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function createService(): AppService {
    return new AppService({
      config: TEST_CONFIG,
      pimotePort: 3000,
      store: new FileAppStore(storePath),
      reconciler,
    });
  }

  it('persists registered apps across service restarts and reconciles routes to Caddy', async () => {
    const first = createService();
    await first.initialize();

    const registered = await first.register({
      slug: 'notes',
      title: 'Notes',
      description: 'Scratchpad',
      target: 'http://127.0.0.1:4173/',
      createdBySessionId: 'session-1',
      folderPath: '/srv/notes',
    });

    expect(registered.app).toMatchObject({
      slug: 'notes',
      title: 'Notes',
      description: 'Scratchpad',
      target: 'http://127.0.0.1:4173',
      url: 'https://notes.apps.example.com',
      createdBySessionId: 'session-1',
      folderPath: '/srv/notes',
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
    const service = createService();
    const snapshots: Array<AppsSnapshot> = [];
    service.onChange((snapshot) => snapshots.push(snapshot));

    const initial = await service.initialize();
    expect(new Set(initial.apps.map(({ slug }) => slug))).toEqual(new Set(['one', 'two']));
    expect(initial.apps.find(({ slug }) => slug === 'one')?.title).toBe('One');
    expect(snapshots).toEqual([]);
    expect(new Set(reconciler.lastRoutes.map(({ slug }) => slug))).toEqual(new Set(['one', 'two']));

    const nextReconciler = new FakeReconciler();
    const reloaded = await service.reconfigure({ ...TEST_CONFIG, caddyListen: '127.0.0.1:4400' }, nextReconciler);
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
    const service = createService();
    await service.initialize();
    await service.register({ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4400' });

    const nextReconciler = new FakeReconciler();
    const reconfigured = await service.reconfigure(
      {
        publicUrlTemplate: 'https://{slug}.reloaded.test',
        caddyAdminUrl: 'http://127.0.0.1:2020',
        caddyListen: ':8080',
        caddyServerName: 'pimote_apps',
      },
      nextReconciler,
    );
    expect(reconfigured.apps[0]?.url).toBe('https://demo.reloaded.test');
    expect(nextReconciler.lastRoutes).toMatchObject([{ slug: 'demo', hostname: 'demo.reloaded.test', target: 'http://127.0.0.1:4400' }]);

    service.setEnabled(false);
    await expect(service.register({ slug: 'blocked', title: 'Blocked', target: 'http://127.0.0.1:4401' })).rejects.toThrow('Apps gateway is not configured');
  });
});
