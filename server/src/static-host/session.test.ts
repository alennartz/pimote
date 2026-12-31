import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryStaticHostRegistry } from './registry.js';
import { createStaticHostSession } from './session.js';
import { FileStaticHostStore } from './store.js';
import type { StaticHostStore } from './store.js';

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe('createStaticHostSession', () => {
  let root: string;
  let registry: InMemoryStaticHostRegistry;
  let store: FileStaticHostStore;
  let folder: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'static-host-session-'));
    registry = new InMemoryStaticHostRegistry();
    store = new FileStaticHostStore(join(root, 'store'));
    folder = join(root, 'bundle');
    await mkdir(folder);
    await writeFile(join(folder, 'index.html'), '<h1>Report</h1>');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function openSession(sessionStore: StaticHostStore = store) {
    const emitCards = vi.fn();
    const emitNavigate = vi.fn();
    const session = createStaticHostSession({ registry, store: sessionStore, sessionId: 'session', emitCards, emitNavigate });
    return { session, emitCards, emitNavigate };
  }

  it('restores the same cards without navigating and removes the restored route', async () => {
    const first = openSession();
    await first.session.activate();
    const registration = await first.session.register({ slug: 'report', folder, title: 'Report', tag: 'Run', color: 'success' });
    const cards = first.session.cards();
    expect(cards).toEqual([{ id: 'static-host:report', href: registration.url, header: { title: 'Report', tag: 'Run' }, color: 'success' }]);
    expect(first.emitCards).toHaveBeenLastCalledWith(cards);
    expect(first.emitNavigate).toHaveBeenCalledWith(registration.url);

    await first.session.deactivate();
    expect(first.session.cards()).toEqual([]);
    expect(registry.lookup(registration.slug)).toBeUndefined();

    const reopened = openSession();
    await reopened.session.activate();
    expect(reopened.session.cards()).toEqual(cards);
    expect(reopened.emitCards).toHaveBeenLastCalledWith(cards);
    expect(reopened.emitNavigate).not.toHaveBeenCalled();
    expect(await reopened.session.remove({ slug: registration.slug })).toEqual({ removed: true });
    expect(reopened.session.cards()).toEqual([]);
    expect(reopened.emitCards).toHaveBeenLastCalledWith([]);
    expect(registry.lookup(registration.slug)).toBeUndefined();
  });

  it('does not leave a route active when registration starts just before deactivation', async () => {
    const { session } = openSession();
    await session.activate();

    const register = session.register({ slug: 'late', folder, title: 'Late report' });
    await Promise.all([expect(register).rejects.toThrow(/closed/), session.deactivate()]);

    expect(registry.lookup('late')).toBeUndefined();
    await expect(session.register({ slug: 'closed', folder, title: 'Closed report' })).rejects.toThrow(/closed/);
    expect(registry.lookup('closed')).toBeUndefined();
  });

  it('releases a route when deactivation overlaps a registration already saving it', async () => {
    const writing = deferred();
    const finishWrite = deferred();
    const blockedStore: StaticHostStore = {
      read: (id) => store.read(id),
      async write(id, file) {
        writing.release();
        await finishWrite.promise;
        await store.write(id, file);
      },
      remove: (id) => store.remove(id),
    };
    const { session } = openSession(blockedStore);
    await session.activate();

    const register = session.register({ slug: 'saving', folder, title: 'Saving report' });
    await writing.promise;
    const deactivation = session.deactivate();
    finishWrite.release();
    await Promise.all([register, deactivation]);

    expect(registry.lookup('saving')).toBeUndefined();
    expect((await store.read('session'))?.entries.map(({ slug }) => slug)).toEqual(['saving']);
  });
});
