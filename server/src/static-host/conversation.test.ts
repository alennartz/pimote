import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryStaticHostRegistry } from './registry.js';
import { createStaticHostConversation } from './conversation.js';
import { FileStaticHostStore } from './store.js';
import type { StaticHostStore } from './store.js';

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe('createStaticHostConversation', () => {
  let root: string;
  let registry: InMemoryStaticHostRegistry;
  let store: FileStaticHostStore;
  let folder: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'static-host-conversation-'));
    registry = new InMemoryStaticHostRegistry();
    store = new FileStaticHostStore(join(root, 'store'));
    folder = join(root, 'bundle');
    await mkdir(folder);
    await writeFile(join(folder, 'index.html'), '<h1>Report</h1>');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function openConversation(conversationStore: StaticHostStore = store) {
    const emitCards = vi.fn();
    const emitNavigate = vi.fn();
    const conversation = createStaticHostConversation({ registry, store: conversationStore, conversationId: 'conversation', emitCards, emitNavigate });
    return { conversation, emitCards, emitNavigate };
  }

  it('restores the same cards without navigating and removes the restored route', async () => {
    const first = openConversation();
    await first.conversation.activate();
    const registration = await first.conversation.register({ slug: 'report', folder, title: 'Report', tag: 'Run', color: 'success' });
    const cards = first.conversation.cards();
    expect(cards).toEqual([{ id: 'static-host:report', href: registration.url, header: { title: 'Report', tag: 'Run' }, color: 'success' }]);
    expect(first.emitCards).toHaveBeenLastCalledWith(cards);
    expect(first.emitNavigate).toHaveBeenCalledWith(registration.url);

    await first.conversation.deactivate();
    expect(first.conversation.cards()).toEqual([]);
    expect(registry.lookup(registration.slug)).toBeUndefined();

    const reopened = openConversation();
    await reopened.conversation.activate();
    expect(reopened.conversation.cards()).toEqual(cards);
    expect(reopened.emitCards).toHaveBeenLastCalledWith(cards);
    expect(reopened.emitNavigate).not.toHaveBeenCalled();
    expect(await reopened.conversation.remove({ slug: registration.slug })).toEqual({ removed: true });
    expect(reopened.conversation.cards()).toEqual([]);
    expect(reopened.emitCards).toHaveBeenLastCalledWith([]);
    expect(registry.lookup(registration.slug)).toBeUndefined();
  });

  it('does not leave a route active when registration starts just before deactivation', async () => {
    const { conversation } = openConversation();
    await conversation.activate();

    const register = conversation.register({ slug: 'late', folder, title: 'Late report' });
    await Promise.all([expect(register).rejects.toThrow(/closed/), conversation.deactivate()]);

    expect(registry.lookup('late')).toBeUndefined();
    await expect(conversation.register({ slug: 'closed', folder, title: 'Closed report' })).rejects.toThrow(/closed/);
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
    const { conversation } = openConversation(blockedStore);
    await conversation.activate();

    const register = conversation.register({ slug: 'saving', folder, title: 'Saving report' });
    await writing.promise;
    const deactivation = conversation.deactivate();
    finishWrite.release();
    await Promise.all([register, deactivation]);

    expect(registry.lookup('saving')).toBeUndefined();
    expect((await store.read('conversation'))?.entries.map(({ slug }) => slug)).toEqual(['saving']);
  });
});
