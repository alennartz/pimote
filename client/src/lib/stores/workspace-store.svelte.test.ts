import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { ListWorkspacesResponseData, WorkspaceInfo, SessionStateChangedEvent } from '@pimote/shared';

const { fakeConnection, eventListeners, disconnectListeners } = vi.hoisted(() => {
  const eventListeners = new Set<(event: unknown) => void>();
  const disconnectListeners = new Set<() => void>();
  const fakeConnection = {
    clientId: 'test-client',
    send: vi.fn(),
    onEvent: vi.fn((listener: (event: unknown) => void) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    }),
    onDisconnect: vi.fn((cb: () => void) => {
      disconnectListeners.add(cb);
      return () => disconnectListeners.delete(cb);
    }),
  };
  return { fakeConnection, eventListeners, disconnectListeners };
});

vi.mock('#lib/stores/connection.svelte.js', () => ({ connection: fakeConnection }));

const { WorkspaceStore, workspaceStore } = await import('./workspace-store.svelte.js');

function makeWorkspace(overrides: Partial<WorkspaceInfo> & Pick<WorkspaceInfo, 'path' | 'name'>): WorkspaceInfo {
  return {
    nature: 'code',
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeSessionCount: 0,
    externalProcessCount: 0,
    ...overrides,
  };
}

function makeSession(id: string, modified: string) {
  return { id, name: id, created: modified, modified, messageCount: 1 };
}

function makeSessionStateChange(overrides: Partial<SessionStateChangedEvent> = {}): SessionStateChangedEvent {
  return {
    type: 'session_state_changed',
    workspacePath: '/r/a',
    sessionId: 'live',
    liveStatus: 'working',
    connectedClientId: 'other-client',
    workspaceActiveSessionCount: 1,
    workspaceActiveStatus: 'working',
    ...overrides,
  };
}

/** Resolve `send` per command type: `handlers[type](command)` supplies each response. */
function routeSends(handlers: Record<string, (cmd: any) => any>) {
  fakeConnection.send.mockImplementation((cmd: any) => {
    const handler = handlers[cmd.type];
    if (!handler) {
      throw new Error(`Unexpected command: ${cmd.type}`);
    }
    return Promise.resolve(handler(cmd));
  });
}

function okListWorkspaces(
  workspaces: Array<WorkspaceInfo>,
  roots: Array<string> = ['/roots'],
  extra: Partial<Pick<ListWorkspacesResponseData, 'total' | 'orderToken' | 'more' | 'epoch' | 'window'>> = {},
) {
  return { success: true, data: { workspaces, roots, managerRoot: '', total: workspaces.length, orderToken: 'tok-1', more: false, epoch: 0, ...extra } };
}

const flush = () =>
  new Promise((r) => {
    setTimeout(r, 0);
  });

beforeEach(() => {
  fakeConnection.send.mockReset();
});

describe('WorkspaceStore', () => {
  describe('module-scope event routing', () => {
    it('workspaces_changed deltas merge changed rows by canonical path and drop removedPaths', () => {
      expect(eventListeners.size).toBeGreaterThan(0);
      const listener = [...eventListeners].at(-1)!;
      workspaceStore.workspaces = [makeWorkspace({ path: '/r/keep', name: 'keep' }), makeWorkspace({ path: '/r/gone', name: 'gone' })];

      listener({
        type: 'workspaces_changed',
        changed: [makeWorkspace({ path: '/r/keep', name: 'keep', tags: ['fresh'] }), makeWorkspace({ path: '/r/new', name: 'new' })],
        removedPaths: ['/r/gone'],
        epoch: 1,
      });

      expect(workspaceStore.workspaces.map((f) => f.path).sort()).toEqual(['/r/keep', '/r/new']);
      expect(workspaceStore.workspaces.find((f) => f.path === '/r/keep')!.tags).toEqual(['fresh']);
      workspaceStore.workspaces = [];
    });

    it('keeps the restored Pi identity in the tree when an older external listing arrives afterwards', async () => {
      const path = '/r/switch';
      const row = { ...makeSession('switched', '2026-01-01T00:00:00Z'), harnessId: 'claude', harnessLabel: 'Claude', features: ['promptCommands'] as const };
      workspaceStore.sessions.set(path, [row]);
      fakeConnection.send.mockResolvedValue({ success: true, data: { sessions: [row] } });
      const listing = workspaceStore.loadSessions(path);
      const pi = { harnessId: 'pi', harnessLabel: 'Pi', features: ['shell'] };
      const listener = [...eventListeners].at(-1)!;
      listener({ type: 'connection_restored', sessionId: row.id, state: { sessionId: row.id, ...pi } });
      await listing;
      expect(workspaceStore.sessions.get(path)).toEqual([expect.objectContaining(pi)]);
      workspaceStore.sessions.delete(path);
    });

    it('a workspaces_changed delta does not wipe live session indicators', () => {
      const listener = [...eventListeners].at(-1)!;
      workspaceStore.sessions.delete('/r/live');

      // A live session seeds the sessions map while the user is away.
      listener({
        type: 'session_state_changed',
        workspacePath: '/r/live',
        sessionId: 's1',
        liveStatus: 'working',
        connectedClientId: 'other-client',
        workspaceActiveSessionCount: 1,
      });

      // The delta carries the enriched row; the sessions map keeps its liveStatus entry.
      listener({
        type: 'workspaces_changed',
        changed: [makeWorkspace({ path: '/r/live', name: 'live', activeSessionCount: 1 })],
        removedPaths: [],
        epoch: 1,
      });

      expect(workspaceStore.workspaces).toHaveLength(1);
      expect(workspaceStore.workspaces[0].activeSessionCount).toBe(1);
      const sessions = workspaceStore.sessions.get('/r/live');
      expect(sessions).toHaveLength(1);
      expect(sessions![0]).toMatchObject({ id: 's1', liveStatus: 'working' });
      workspaceStore.sessions.delete('/r/live');
      workspaceStore.workspaces = [];
    });

    it('session_state_changed seeds the sessions map while away from the dashboard', () => {
      const listener = [...eventListeners].at(-1)!;
      workspaceStore.sessions.delete('/r/away');

      listener({
        type: 'session_state_changed',
        workspacePath: '/r/away',
        sessionId: 's1',
        liveStatus: 'working',
        connectedClientId: 'other-client',
        workspaceActiveSessionCount: 1,
      });

      const seeded = workspaceStore.sessions.get('/r/away');
      expect(seeded).toHaveLength(1);
      expect(seeded![0]).toMatchObject({ id: 's1', liveStatus: 'working' });
      workspaceStore.sessions.delete('/r/away');
    });

    it('session_deleted removes the session from its workspace', () => {
      const listener = [...eventListeners].at(-1)!;
      workspaceStore.sessions.set('/r/gone', [makeSession('s1', '2024-01-01T00:00:00Z'), makeSession('s2', '2024-01-02T00:00:00Z')]);

      listener({ type: 'session_deleted', workspacePath: '/r/gone', sessionId: 's1' });

      expect(workspaceStore.sessions.get('/r/gone')!.map((s) => s.id)).toEqual(['s2']);
      workspaceStore.sessions.delete('/r/gone');
    });

    it('session_renamed updates the session name in place', () => {
      const listener = [...eventListeners].at(-1)!;
      workspaceStore.sessions.set('/r/renamed', [makeSession('s1', '2024-01-01T00:00:00Z')]);

      listener({ type: 'session_renamed', workspacePath: '/r/renamed', sessionId: 's1', name: 'renamed' });

      expect(workspaceStore.sessions.get('/r/renamed')![0].name).toBe('renamed');
      workspaceStore.sessions.delete('/r/renamed');
    });

    it('session_archived refetches that workspace’s sessions', async () => {
      const listener = [...eventListeners].at(-1)!;
      workspaceStore.sessions.set('/r/archived', [makeSession('s1', '2024-01-01T00:00:00Z')]);
      routeSends({ list_sessions: () => ({ success: true, data: { sessions: [] } }) });

      listener({ type: 'session_archived', workspacePath: '/r/archived', sessionId: 's1', archived: true });
      await flush();

      expect(workspaceStore.sessions.get('/r/archived')).toEqual([]);
      workspaceStore.sessions.delete('/r/archived');
    });

    it('unknown events are ignored', () => {
      const listener = [...eventListeners].at(-1)!;
      const before = workspaceStore.workspaces;
      listener({ type: 'something_else' });
      expect(workspaceStore.workspaces).toBe(before);
    });

    it('applyWorkspacesChanged() merges changed rows by canonical path without duplicating rows from earlier windows', () => {
      const store = new WorkspaceStore();
      store.workspaces = [makeWorkspace({ path: '/r/a', name: 'a' }), makeWorkspace({ path: '/r/b', name: 'b' })];

      store.applyWorkspacesChanged({
        type: 'workspaces_changed',
        changed: [makeWorkspace({ path: '/r/a', name: 'a', tags: ['fresh'] }), makeWorkspace({ path: '/r/c', name: 'c' })],
        removedPaths: ['/r/b'],
        epoch: 1,
      });

      expect(store.workspaces.map((f) => f.path).sort()).toEqual(['/r/a', '/r/c']);
      expect(store.workspaces.find((f) => f.path === '/r/a')!.tags).toEqual(['fresh']);
    });

    it('upsertWorkspace() collapses wire rows onto one canonical object per path', () => {
      const store = new WorkspaceStore();
      const first = store.upsertWorkspace(makeWorkspace({ path: '/r/a', name: 'a' }));
      const second = store.upsertWorkspace(makeWorkspace({ path: '/r/a', name: 'a', nature: 'agent', shortcutCount: 2 }));

      expect(second).toBe(first);
      expect(first.nature).toBe('agent');
      expect(first.shortcutCount).toBe(2);
    });

    it('workspaces_changed updates flow through the canonical object to holders', () => {
      const store = new WorkspaceStore();
      const pointer = store.upsertWorkspace(makeWorkspace({ path: '/r/a', name: 'a' }));

      store.applyWorkspacesChanged({
        type: 'workspaces_changed',
        changed: [makeWorkspace({ path: '/r/a', name: 'a', nature: 'agent' })],
        removedPaths: [],
        epoch: 1,
      });

      expect(pointer.nature).toBe('agent');
    });

    it('workspaces_changed removals prune the canonical workspace objects', () => {
      const store = new WorkspaceStore();
      const gone = store.upsertWorkspace(makeWorkspace({ path: '/r/a', name: 'a' }));

      store.applyWorkspacesChanged({ type: 'workspaces_changed', changed: [], removedPaths: ['/r/a'], epoch: 1 });
      const readded = store.upsertWorkspace(makeWorkspace({ path: '/r/a', name: 'a' }));

      expect(readded).not.toBe(gone);
    });
  });

  describe('session state changes', () => {
    it.each([
      { loaded: false, withMetadata: false },
      { loaded: false, withMetadata: true },
      { loaded: true, withMetadata: false },
      { loaded: true, withMetadata: true },
    ])('inserts a live session with loaded=$loaded and metadata=$withMetadata', async ({ loaded, withMetadata }) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-11T10:00:00.000Z'));
      try {
        const store = new WorkspaceStore();
        store.workspaces = [makeWorkspace({ path: '/r/a', name: 'a' })];
        if (loaded) {
          routeSends({
            list_sessions: () => ({
              success: true,
              data: { sessions: [makeSession('later', '2028-01-01T00:00:00.000Z'), makeSession('earlier', '2024-01-01T00:00:00.000Z')] },
            }),
          });
          await store.loadSessions('/r/a');
        }
        const metadata = withMetadata ? { sessionName: 'New session', firstMessage: 'Hello', messageCount: 3 } : {};

        store.applySessionStateChange(makeSessionStateChange(metadata), 'test-client');

        const sessions = store.sessions.get('/r/a')!;
        expect(sessions.map((session) => session.id)).toEqual(loaded ? ['later', 'live', 'earlier'] : ['live']);
        const live = sessions.find((session) => session.id === 'live')!;
        expect(live).toMatchObject({
          name: withMetadata ? 'New session' : '',
          messageCount: withMetadata ? 3 : 0,
          created: '2026-04-11T10:00:00.000Z',
          modified: '2026-04-11T10:00:00.000Z',
          archived: false,
          liveStatus: 'working',
        });
        expect(live.firstMessage).toBe(withMetadata ? 'Hello' : undefined);
        expect(store.workspaces[0].activeSessionCount).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps advertised session features until another update replaces them', () => {
      const store = new WorkspaceStore();
      store.applySessionStateChange(makeSessionStateChange({ harnessId: 'registered-tool', harnessLabel: 'Registered Tool', features: ['imageInput', 'cancel'] }), 'test-client');
      store.applySessionStateChange(makeSessionStateChange({ liveStatus: 'idle' }), 'test-client');

      expect(store.sessions.get('/r/a')).toContainEqual(
        expect.objectContaining({ id: 'live', harnessId: 'registered-tool', harnessLabel: 'Registered Tool', features: ['imageInput', 'cancel'] }),
      );

      store.applySessionCapabilities('live', { features: [] });
      expect(store.sessions.get('/r/a')?.find((session) => session.id === 'live')?.features).toEqual([]);
    });

    it.each([false, true])('does not insert an inactive session with loaded=%s', (loaded) => {
      const store = new WorkspaceStore();
      store.workspaces = [makeWorkspace({ path: '/r/a', name: 'a', activeSessionCount: 1 })];
      const existing = makeSession('earlier', '2024-01-01T00:00:00.000Z');
      if (loaded) {
        store.sessions.set('/r/a', [existing]);
      }

      store.applySessionStateChange(makeSessionStateChange({ liveStatus: null, workspaceActiveSessionCount: 0, workspaceActiveStatus: null }), 'test-client');

      expect(store.sessions.has('/r/a')).toBe(loaded);
      if (loaded) {
        expect(store.sessions.get('/r/a')).toEqual([existing]);
      }
      expect(store.workspaces[0].activeSessionCount).toBe(0);
    });

    it('updates existing rows without changing their order or replacing omitted metadata', async () => {
      const store = new WorkspaceStore();
      routeSends({
        list_sessions: () => ({
          success: true,
          data: {
            sessions: [
              { ...makeSession('live', '2024-01-02T00:00:00.000Z'), name: 'Original', firstMessage: 'First', messageCount: 4 },
              makeSession('earlier', '2024-01-01T00:00:00.000Z'),
            ],
          },
        }),
      });
      await store.loadSessions('/r/a');

      store.applySessionStateChange(makeSessionStateChange({ liveStatus: null, workspaceActiveStatus: null }), 'test-client');
      expect(store.sessions.get('/r/a')!.map((session) => session.id)).toEqual(['live', 'earlier']);
      expect(store.sessions.get('/r/a')![0]).toMatchObject({ name: 'Original', firstMessage: 'First', messageCount: 4, liveStatus: null });

      store.applySessionStateChange(makeSessionStateChange({ liveStatus: 'idle', sessionName: '', firstMessage: '', messageCount: 0 }), 'test-client');
      expect(store.sessions.get('/r/a')!.map((session) => session.id)).toEqual(['live', 'earlier']);
      expect(store.sessions.get('/r/a')![0]).toMatchObject({ name: '', firstMessage: '', messageCount: 0, liveStatus: 'idle' });
    });
  });

  describe('in-flight listings vs newer events', () => {
    it('a workspaces_changed delta during an in-flight window load wins over the older response', async () => {
      const store = new WorkspaceStore();
      const eventRows = [makeWorkspace({ path: '/r/event', name: 'event' })];
      const staleRows = [makeWorkspace({ path: '/r/stale', name: 'stale' })];
      let resolveWorkspaces!: (v: unknown) => void;
      fakeConnection.send.mockImplementation((cmd: any) => {
        if (cmd.type === 'list_workspaces') {
          return new Promise((res) => {
            resolveWorkspaces = res;
          });
        }
        return Promise.resolve({ success: true, data: { sessions: [], repos: [] } });
      });

      const load = store.ensureLoaded();
      // The delta arrives while the response is still in flight.
      store.applyWorkspacesChanged({ type: 'workspaces_changed', changed: eventRows, removedPaths: [], epoch: 1 });
      resolveWorkspaces(okListWorkspaces(staleRows));
      await load;

      // The stale response is discarded: neither rows nor roots are overwritten.
      expect(store.workspaces).toEqual(eventRows);
      expect(store.roots).toEqual([]);
    });

    it('accepts a fresh response computed after an interleaved delta', async () => {
      const store = new WorkspaceStore();
      let resolve!: (v: unknown) => void;
      fakeConnection.send.mockImplementation((cmd: any) =>
        cmd.type === 'list_workspaces'
          ? new Promise((res) => {
              resolve = res;
            })
          : Promise.resolve({ success: true, data: { repos: [] } }),
      );
      const load = store.ensureLoaded();
      store.applyWorkspacesChanged({ type: 'workspaces_changed', changed: [makeWorkspace({ path: '/r/event', name: 'event' })], removedPaths: [], epoch: 4 });
      resolve(okListWorkspaces([makeWorkspace({ path: '/r/fresh', name: 'fresh' })], ['/fresh-roots'], { epoch: 4 }));
      await load;
      expect(store.workspaces.map((f) => f.path)).toContain('/r/fresh');
      expect(store.roots).toEqual(['/fresh-roots']);
    });

    it('a pending listing does not wipe sessions seeded by session_state_changed', async () => {
      const store = new WorkspaceStore();
      let resolveSessions!: (v: unknown) => void;
      fakeConnection.send.mockImplementation(
        () =>
          new Promise((res) => {
            resolveSessions = res;
          }),
      );

      const load = store.loadSessions('/r/a');
      // The event seeds a session while the listing is in flight.
      store.applySessionStateChange(
        {
          type: 'session_state_changed',
          workspacePath: '/r/a',
          sessionId: 'live1',
          liveStatus: 'working',
          connectedClientId: 'other-client',
          workspaceActiveSessionCount: 1,
        } as Parameters<typeof store.applySessionStateChange>[0],
        'test-client',
      );

      // The listing snapshot predates the event and lacks live1.
      resolveSessions({ success: true, data: { sessions: [makeSession('s1', '2024-01-02T00:00:00Z')] } });
      await load;

      const rows = store.sessions.get('/r/a')!;
      expect(rows.map((s) => s.id).sort()).toEqual(['live1', 's1']);
    });

    it.each([false, true])('a pending listing preserves live event metadata with loaded=%s', async (loaded) => {
      const store = new WorkspaceStore();
      if (loaded) {
        routeSends({
          list_sessions: () => ({
            success: true,
            data: { sessions: [{ ...makeSession('live', '2024-01-02T00:00:00.000Z'), name: 'Cached name', firstMessage: 'Cached message', liveStatus: 'idle' }] },
          }),
        });
        await store.loadSessions('/r/a');
      }
      let resolveSessions!: (value: unknown) => void;
      fakeConnection.send.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveSessions = resolve;
          }),
      );

      const load = store.loadSessions('/r/a');
      store.applySessionStateChange(makeSessionStateChange({ sessionName: 'Live name', firstMessage: 'Live message', messageCount: 5 }), 'test-client');
      resolveSessions({
        success: true,
        data: {
          sessions: [
            {
              ...makeSession('live', '2024-01-02T00:00:00.000Z'),
              name: 'Stale name',
              firstMessage: 'Stale message',
              liveStatus: null,
              harnessId: 'registered-tool',
              harnessLabel: 'Registered Tool',
              features: ['cancel'],
            },
            makeSession('listing-only', '2024-01-01T00:00:00.000Z'),
          ],
        },
      });
      await load;

      const sessions = store.sessions.get('/r/a')!;
      expect(sessions.map((session) => session.id).sort()).toEqual(['listing-only', 'live']);
      expect(sessions.find((session) => session.id === 'live')).toMatchObject({
        name: 'Live name',
        firstMessage: 'Live message',
        messageCount: 5,
        liveStatus: 'working',
        harnessId: 'registered-tool',
        harnessLabel: 'Registered Tool',
        features: ['cancel'],
      });
    });

    it('session_archived during an in-flight listing refetches instead of restoring the archived session', async () => {
      const store = new WorkspaceStore();
      const responses: Array<(v: unknown) => void> = [];
      fakeConnection.send.mockImplementation(
        () =>
          new Promise((res) => {
            responses.push(res);
          }),
      );

      const s1 = makeSession('s1', '2024-01-01T00:00:00Z');
      store.sessions.set('/r/a', [s1]);

      const load = store.loadSessions('/r/a'); // request taken before the archive
      store.applySessionArchived({ type: 'session_archived', workspacePath: '/r/a', sessionId: 's1', archived: true });

      // The pre-archive result still lists s1 — it must not be applied.
      responses[0]({ success: true, data: { sessions: [{ ...s1, name: 'pre-archive' }] } });
      await load;
      await flush();
      expect(store.sessions.get('/r/a')![0].name).toBe('s1');

      // A fresh request went out and its post-archive result applies.
      expect(responses).toHaveLength(2);
      responses[1]({ success: true, data: { sessions: [] } });
      await flush();
      expect(store.sessions.get('/r/a')).toEqual([]);
    });

    it('an unarchive event resets the archived filter and refetches without it', async () => {
      const storage = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
      });
      try {
        const store = new WorkspaceStore();
        const s1 = makeSession('s1', '2024-01-01T00:00:00Z');
        store.sessions.set('/r/a', [s1]);
        const sends: Array<any> = [];
        fakeConnection.send.mockImplementation((cmd: any) => {
          sends.push(cmd);
          return Promise.resolve({ success: true, data: { sessions: cmd.includeArchived ? [s1] : [] } });
        });

        store.setShowArchived(true);
        await flush();
        expect(store.showArchived).toBe(true);

        store.applySessionArchived({ type: 'session_archived', workspacePath: '/r/a', sessionId: 's1', archived: false });
        await flush();

        expect(store.showArchived).toBe(false);
        expect(new WorkspaceStore().showArchived).toBe(false);
        const refetch = sends.filter((c: any) => c.type === 'list_sessions');
        expect(refetch.length).toBeGreaterThan(0);
        expect(refetch.at(-1)).toMatchObject({ workspacePath: '/r/a', includeArchived: false });
        expect(store.sessions.get('/r/a')).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('an archive event leaves the archived filter alone', () => {
      const store = new WorkspaceStore();
      store.showArchived = true;
      store.applySessionArchived({ type: 'session_archived', workspacePath: '/r/a', sessionId: 's1', archived: true });
      expect(store.showArchived).toBe(true);
    });
  });

  describe('visibleWorkspaces', () => {
    it('filters archived workspaces unless showArchived is set', () => {
      const store = new WorkspaceStore();
      const plain = makeWorkspace({ path: '/r/a', name: 'a' });
      const archived = makeWorkspace({ path: '/r/b', name: 'b', archived: true });
      store.workspaces = [plain, archived];

      store.showArchived = false;
      expect(store.visibleWorkspaces).toEqual([plain]);

      store.showArchived = true;
      expect(store.visibleWorkspaces).toEqual([plain, archived]);
    });

    it('sorts by most recent session activity, name as tiebreak (old-sidebar order)', () => {
      const store = new WorkspaceStore();
      const stale = makeWorkspace({ path: '/r/stale', name: 'stale' });
      const fresh = makeWorkspace({ path: '/r/fresh', name: 'zeta' });
      const mid = makeWorkspace({ path: '/r/mid', name: 'mid' });
      const untouched = makeWorkspace({ path: '/r/none', name: 'alpha' });
      store.workspaces = [stale, fresh, mid, untouched];
      store.sessions.set('/r/stale', [makeSession('s1', '2026-01-01T00:00:00Z')]);
      store.sessions.set('/r/fresh', [makeSession('s2', '2026-03-01T00:00:00Z')]);
      store.sessions.set('/r/mid', [makeSession('s3', '2026-02-01T00:00:00Z')]);

      expect(store.visibleWorkspaces).toEqual([fresh, mid, stale, untouched]);
    });

    it('favorites float above the rest; recency applies within each tier', () => {
      const store = new WorkspaceStore();
      const starred = makeWorkspace({ path: '/r/star', name: 'star', favorite: true });
      const staleStarred = makeWorkspace({ path: '/r/old-star', name: 'old-star', favorite: true });
      const freshPlain = makeWorkspace({ path: '/r/fresh', name: 'fresh' });
      store.workspaces = [freshPlain, staleStarred, starred];
      store.sessions.set('/r/star', [makeSession('s1', '2026-03-01T00:00:00Z')]);
      store.sessions.set('/r/old-star', [makeSession('s2', '2026-01-01T00:00:00Z')]);
      store.sessions.set('/r/fresh', [makeSession('s3', '2026-02-01T00:00:00Z')]);

      expect(store.visibleWorkspaces).toEqual([starred, staleStarred, freshPlain]);
    });

    it('ranks rows by the carried lastActivity fact before their session lists load', () => {
      const store = new WorkspaceStore();
      const sink = makeWorkspace({ path: '/r/sink', name: 'a-sink' });
      const loaded = makeWorkspace({ path: '/r/loaded', name: 'b-loaded' });
      const carried = makeWorkspace({ path: '/r/carried', name: 'c-carried', lastActivity: Date.parse('2026-03-01T00:00:00Z') });
      store.workspaces = [sink, loaded, carried];
      store.sessions.set('/r/loaded', [makeSession('s1', '2026-01-01T00:00:00Z')]);

      // The row's carried ordering fact outranks loaded-list activity — the
      // client re-sort mirrors the server's pinned order from row data alone.
      expect(store.visibleWorkspaces).toEqual([carried, loaded, sink]);
    });

    it('rows with live sessions rank as most-recent regardless of file activity', () => {
      const store = new WorkspaceStore();
      const active = makeWorkspace({ path: '/r/active', name: 'z-active', activeSessionCount: 1 });
      const fresh = makeWorkspace({ path: '/r/fresh2', name: 'a-fresh2', lastActivity: Date.parse('2026-03-01T00:00:00Z') });
      store.workspaces = [fresh, active];

      expect(store.visibleWorkspaces).toEqual([active, fresh]);
    });
  });

  describe('loadWorkspaces', () => {
    it('single-flights concurrent calls without enumerating sessions', async () => {
      const store = new WorkspaceStore();
      const workspaces = [makeWorkspace({ path: '/r/a', name: 'a' }), makeWorkspace({ path: '/r/b', name: 'b' })];

      let resolveWorkspaces!: (v: unknown) => void;
      fakeConnection.send.mockImplementation((cmd: any) => {
        if (cmd.type === 'list_workspaces') {
          return new Promise((res) => {
            resolveWorkspaces = res;
          });
        }
        if (cmd.type === 'list_sessions') {
          return Promise.resolve({ success: true, data: { sessions: [] } });
        }
        throw new Error(`Unexpected command: ${cmd.type}`);
      });

      expect(store.loading).toBe(false);
      const p1 = store.loadWorkspaces();
      const p2 = store.loadWorkspaces();
      expect(store.loading).toBe(true);

      // One list_workspaces send for both callers.
      expect(fakeConnection.send).toHaveBeenCalledTimes(1);
      expect(fakeConnection.send.mock.calls[0][0]).toMatchObject({ type: 'list_workspaces' });

      resolveWorkspaces(okListWorkspaces(workspaces));
      await Promise.all([p1, p2]);

      expect(store.workspaces).toEqual(workspaces);
      expect(store.roots).toEqual(['/roots']);
      expect(store.loading).toBe(false);

      const sessionCommands = fakeConnection.send.mock.calls.filter(([c]: Array<any>) => c.type === 'list_sessions');
      expect(sessionCommands).toEqual([]);
    });

    it('shows workspaces without loading any session lists until a visible row requests them', async () => {
      const store = new WorkspaceStore();
      const workspaces = [makeWorkspace({ path: '/r/a', name: 'a' })];
      routeSends({
        list_workspaces: () => okListWorkspaces(workspaces),
        list_sessions: () => ({ success: true, data: { sessions: [] } }),
      });
      await store.loadWorkspaces();
      expect(store.workspaces).toEqual(workspaces);
      expect(store.loading).toBe(false);
      expect(fakeConnection.send.mock.calls.filter(([c]: Array<any>) => c.type === 'list_sessions')).toEqual([]);
      await store.loadSessions('/r/a');
      expect(store.sessions.get('/r/a')).toEqual([]);
    });

    it('a failed load resets loading and leaves state intact', async () => {
      const store = new WorkspaceStore();
      fakeConnection.send.mockRejectedValue(new Error('WebSocket closed'));

      await expect(store.loadWorkspaces()).resolves.toBeUndefined();
      expect(store.loading).toBe(false);
      expect(store.workspaces).toEqual([]);
    });
  });

  describe('ensureLoaded', () => {
    it('serves a warm cache: a second call sends nothing', async () => {
      const store = new WorkspaceStore();
      routeSends({
        list_workspaces: () => okListWorkspaces([makeWorkspace({ path: '/r/a', name: 'a' })]),
        list_sessions: () => ({ success: true, data: { sessions: [] } }),
      });

      await store.ensureLoaded();
      const sendsAfterFirstLoad = fakeConnection.send.mock.calls.length;

      await store.ensureLoaded();
      expect(fakeConnection.send.mock.calls.length).toBe(sendsAfterFirstLoad);
    });

    it('reconnect loads list_workspaces exactly once per connection', async () => {
      routeSends({
        list_workspaces: () => okListWorkspaces([makeWorkspace({ path: '/r/a', name: 'a' })]),
        list_sessions: () => ({ success: true, data: { sessions: [] } }),
      });
      // The disconnect listeners reach the module-scope singleton only.
      for (const cb of disconnectListeners) {
        cb();
      } // start from an invalidated store

      await workspaceStore.ensureLoaded();
      await workspaceStore.ensureLoaded();
      expect(fakeConnection.send.mock.calls.filter(([c]: Array<any>) => c.type === 'list_workspaces')).toHaveLength(1);

      for (const cb of disconnectListeners) {
        cb();
      } // the socket drop invalidates the connection
      await workspaceStore.ensureLoaded();
      await workspaceStore.ensureLoaded(); // warm again: no refetch
      expect(fakeConnection.send.mock.calls.filter(([c]: Array<any>) => c.type === 'list_workspaces')).toHaveLength(2);
    });

    it('refetches after a disconnect invalidates the connection', async () => {
      routeSends({
        list_workspaces: () => okListWorkspaces([makeWorkspace({ path: '/r/a', name: 'a' })]),
        list_sessions: () => ({ success: true, data: { sessions: [] } }),
      });
      expect(disconnectListeners.size).toBeGreaterThan(0);
      for (const cb of disconnectListeners) {
        cb();
      } // start from an invalidated store

      await workspaceStore.ensureLoaded();
      const sendsAfterFirstLoad = fakeConnection.send.mock.calls.length;
      await workspaceStore.ensureLoaded(); // warm cache: no new sends
      expect(fakeConnection.send.mock.calls.length).toBe(sendsAfterFirstLoad);

      for (const cb of disconnectListeners) {
        cb();
      }
      await workspaceStore.ensureLoaded(); // fresh connection: refetches
      expect(fakeConnection.send.mock.calls.length).toBeGreaterThan(sendsAfterFirstLoad);
    });

    it('does not mark the connection loaded when the fetch fails', async () => {
      const store = new WorkspaceStore();
      fakeConnection.send.mockRejectedValueOnce(new Error('WebSocket closed'));
      routeSends({
        list_workspaces: () => okListWorkspaces([makeWorkspace({ path: '/r/a', name: 'a' })]),
        list_sessions: () => ({ success: true, data: { sessions: [] } }),
      });

      await store.ensureLoaded();
      await store.ensureLoaded();

      const listWorkspacesSends = fakeConnection.send.mock.calls.filter(([c]: Array<any>) => c.type === 'list_workspaces');
      expect(listWorkspacesSends).toHaveLength(2);
    });

    it('loadWorkspaces() still forces a refresh past a warm cache', async () => {
      const store = new WorkspaceStore();
      routeSends({
        list_workspaces: () => okListWorkspaces([makeWorkspace({ path: '/r/a', name: 'a' })]),
        list_sessions: () => ({ success: true, data: { sessions: [] } }),
      });

      await store.ensureLoaded();
      await store.loadWorkspaces();
      expect(fakeConnection.send.mock.calls.filter(([c]: Array<any>) => c.type === 'list_workspaces')[1][0]).toMatchObject({ repin: true });

      const listWorkspacesSends = fakeConnection.send.mock.calls.filter(([c]: Array<any>) => c.type === 'list_workspaces');
      expect(listWorkspacesSends).toHaveLength(2);
    });
  });

  describe('windowed workspace fetching', () => {
    it('ensureLoaded fetches the first window under the connection pin and adopts the returned orderToken', async () => {
      const store = new WorkspaceStore();
      const sends: Array<any> = [];
      fakeConnection.send.mockImplementation((cmd: any) => {
        sends.push(cmd);
        if (cmd.type === 'list_workspaces') {
          return Promise.resolve(okListWorkspaces([makeWorkspace({ path: '/r/a', name: 'a' })], ['/roots'], { total: 40, orderToken: 'tok-1', more: true }));
        }
        return Promise.resolve({ success: true, data: { sessions: [], repos: [] } });
      });

      await store.ensureLoaded();
      await store.fetchNextWindow();

      const windows = sends.filter((c) => c.type === 'list_workspaces');
      expect(windows[0]).not.toHaveProperty('orderToken'); // omitted → reuse the connection's open-time pin
      expect(windows[1]).toMatchObject({ orderToken: 'tok-1', offset: 1 });
    });

    it('fetchNextWindow merges the next window by canonical path without duplicating rows', async () => {
      const store = new WorkspaceStore();
      const a = makeWorkspace({ path: '/r/a', name: 'a' });
      const b = makeWorkspace({ path: '/r/b', name: 'b' });
      fakeConnection.send.mockImplementation((cmd: any) => {
        if (cmd.type === 'list_workspaces') {
          if ((cmd.offset ?? 0) === 0) {
            return Promise.resolve(okListWorkspaces([a], ['/roots'], { total: 2, orderToken: 'tok-1', more: true }));
          }
          // A mid-scroll re-pin: the window overlaps an already-cached row.
          return Promise.resolve(okListWorkspaces([a, b], ['/roots'], { total: 2, orderToken: 'tok-2', more: false }));
        }
        return Promise.resolve({ success: true, data: { sessions: [], repos: [] } });
      });

      await store.ensureLoaded();
      await store.fetchNextWindow();

      expect(store.workspaces.map((f) => f.path).sort()).toEqual(['/r/a', '/r/b']);
    });

    it('fetchNextWindow makes no request once the last window reported more=false', async () => {
      const store = new WorkspaceStore();
      fakeConnection.send.mockImplementation((cmd: any) => {
        if (cmd.type === 'list_workspaces') {
          return Promise.resolve(okListWorkspaces([makeWorkspace({ path: '/r/a', name: 'a' })], ['/roots'], { total: 1, orderToken: 'tok-1', more: false }));
        }
        return Promise.resolve({ success: true, data: { sessions: [], repos: [] } });
      });

      await store.ensureLoaded();
      fakeConnection.send.mockClear();
      await store.fetchNextWindow();

      expect(fakeConnection.send).not.toHaveBeenCalled();
    });

    it('continuation windows key off the fetched frontier, not the display tail', async () => {
      vi.useFakeTimers();
      try {
        const store = new WorkspaceStore();
        // 100 prefix rows (fetched window 0) sort above 47 cached extras whose
        // pin positions sit in unfetched territory — the shape a query merge
        // or a delta leaves behind: a hole between the fetched prefix and the
        // extras at the display tail.
        const prefix = Array.from({ length: 100 }, (_, i) => makeWorkspace({ path: `/p/pad${i}`, name: `pad${i}`, lastActivity: 2000 - i }));
        const extras = Array.from({ length: 47 }, (_, i) => makeWorkspace({ path: `/p/low${i}`, name: `low${i}`, lastActivity: 100 - i }));
        fakeConnection.send.mockImplementation((cmd: any) => {
          if (cmd.type !== 'list_workspaces') {
            return Promise.resolve({ success: true, data: { sessions: [], repos: [] } });
          }
          if (cmd.query === 'low') {
            return Promise.resolve(okListWorkspaces(extras, ['/roots'], { total: 47, orderToken: 'tok-1', more: false }));
          }
          return Promise.resolve(okListWorkspaces(prefix, ['/roots'], { total: 147, orderToken: 'tok-1', more: true }));
        });

        await store.ensureLoaded();
        const searching = store.search('low');
        await vi.advanceTimersByTimeAsync(250);
        await searching;
        const clearing = store.search('');
        await vi.advanceTimersByTimeAsync(250);
        await clearing;

        // Display order mirrors the pin: fetched prefix first, then the extras.
        expect(store.visibleWorkspaces.slice(0, 100).map((f) => f.name)).toEqual(prefix.map((f) => f.name));
        expect(store.visibleWorkspaces.slice(100).map((f) => f.name)).toEqual(extras.map((f) => f.name));
        // The next window's rows insert at the frontier (index 100). The view
        // past that point must fetch — its rendered rows face the insertion —
        // even though the display tail (147) is still far away.
        expect(store.shouldFetchNextWindow(130)).toBe(true);
        // A view short of the frontier lets the rows above it settle first.
        expect(store.shouldFetchNextWindow(85)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('with a contiguous fetched prefix the trigger sits at the display tail', async () => {
      const store = new WorkspaceStore();
      const prefix = Array.from({ length: 100 }, (_, i) => makeWorkspace({ path: `/p/pad${i}`, name: `pad${i}`, lastActivity: 2000 - i }));
      fakeConnection.send.mockImplementation((cmd: any) => {
        if (cmd.type !== 'list_workspaces') {
          return Promise.resolve({ success: true, data: { sessions: [], repos: [] } });
        }
        return Promise.resolve(okListWorkspaces(prefix, ['/roots'], { total: 300, orderToken: 'tok-1', more: true }));
      });

      await store.ensureLoaded();

      expect(store.shouldFetchNextWindow(90)).toBe(true);
      expect(store.shouldFetchNextWindow(85)).toBe(false);
    });

    it('search is debounced (250ms) and fetches the offset-0 window for the query, merging matches in', async () => {
      vi.useFakeTimers();
      try {
        const store = new WorkspaceStore();
        const sends: Array<any> = [];
        fakeConnection.send.mockImplementation((cmd: any) => {
          sends.push(cmd);
          if (cmd.type === 'list_workspaces') {
            return Promise.resolve(okListWorkspaces([makeWorkspace({ path: '/r/far', name: 'far' })], ['/roots'], { total: 1, orderToken: 'tok-1', more: false }));
          }
          return Promise.resolve({ success: true, data: { sessions: [], repos: [] } });
        });

        const searches = [store.search('alp'), store.search('alph')].map((p) => p.catch(() => {}));
        await vi.advanceTimersByTimeAsync(250);
        await Promise.all(searches);

        const windows = sends.filter((c) => c.type === 'list_workspaces');
        expect(windows).toHaveLength(1); // rapid calls coalesce into one fetch
        expect(windows[0]).toMatchObject({ query: 'alph', offset: 0 });
        // Server-authoritative matches merge into the cache, fetched or not.
        expect(store.workspaces.map((f) => f.path)).toEqual(['/r/far']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('with a query active, fetchNextWindow fetches further match windows for that query', async () => {
      vi.useFakeTimers();
      try {
        const store = new WorkspaceStore();
        const sends: Array<any> = [];
        fakeConnection.send.mockImplementation((cmd: any) => {
          sends.push(cmd);
          return Promise.resolve(okListWorkspaces([makeWorkspace({ path: '/r/a', name: 'a' })], ['/roots'], { total: 5, orderToken: 'tok-1', more: true }));
        });
        const search = store.search('alp');
        void search.catch(() => {});
        await vi.advanceTimersByTimeAsync(250);
        await search;
        await store.fetchNextWindow();
        const windows = sends.filter((c) => c.type === 'list_workspaces');
        expect(windows[1]).toMatchObject({ query: 'alp', offset: 1 });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('query views and recoverable errors', () => {
    it('server-authoritative search filters the view while preserving accumulated cache and narrowing session-only matches', async () => {
      vi.useFakeTimers();
      try {
        const store = new WorkspaceStore();
        const cached = makeWorkspace({ path: '/r/local', name: 'needle-local' });
        const match = makeWorkspace({ path: '/r/far', name: 'unrelated', matchedSessionIds: ['matched'] });
        store.workspaces = [cached];
        store.sessions.set(match.path, [makeSession('matched', '2024-01-01T00:00:00Z'), makeSession('other', '2024-01-01T00:00:00Z')]);
        routeSends({ list_workspaces: () => okListWorkspaces([match]) });
        const search = store.search('needle');
        void search.catch(() => {}); // attach immediately while fake timers advance
        await vi.advanceTimersByTimeAsync(250);
        await search;
        expect(store.workspaces.map((f) => f.path).sort()).toEqual(['/r/far', '/r/local']);
        expect(store.visibleWorkspaces.map((f) => f.path)).toEqual(['/r/far']);
        expect(store.visibleSessions(match.path).map((s) => s.id)).toEqual(['matched']);
        expect(fakeConnection.send.mock.calls.every(([c]: Array<any>) => c.type !== 'list_sessions')).toBe(true);
        const clear = store.search('');
        void clear.catch(() => {});
        await vi.advanceTimersByTimeAsync(250);
        await clear;
        expect(store.visibleWorkspaces.map((f) => f.path)).toContain('/r/local');
        expect(
          store
            .visibleSessions(match.path)
            .map((s) => s.id)
            .sort(),
        ).toEqual(['matched', 'other']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('replaces a stale search prefix and continues after the replacement, even when the total is unchanged', async () => {
      vi.useFakeTimers();
      try {
        const store = new WorkspaceStore();
        const a = makeWorkspace({ path: '/r/a', name: 'a', matchedSessionIds: ['a-session'] });
        const b = makeWorkspace({ path: '/r/b', name: 'b', matchedSessionIds: ['b-session'] });
        const c = makeWorkspace({ path: '/r/c', name: 'c', matchedSessionIds: ['c-session'] });
        fakeConnection.send
          .mockResolvedValueOnce(okListWorkspaces([a], [], { total: 2, more: true, window: { offset: 0, prefixToken: 'a-prefix' } }))
          .mockResolvedValueOnce(okListWorkspaces([b], [], { total: 2, more: true, window: { offset: 0, prefixToken: 'b-prefix' } }))
          .mockResolvedValueOnce(okListWorkspaces([c], [], { total: 2, window: { offset: 1, prefixToken: 'bc-prefix' } }));

        const search = store.search('needle');
        await vi.advanceTimersByTimeAsync(250);
        await search;
        expect(fakeConnection.send).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0, prefixToken: '' }));
        expect(store.visibleWorkspaces.map((row) => row.path)).toEqual([a.path]);

        await store.fetchNextWindow();
        expect(fakeConnection.send).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 1, prefixToken: 'a-prefix' }));
        expect(store.visibleWorkspaces.map((row) => row.path)).toEqual([b.path]);

        await store.fetchNextWindow();
        expect(fakeConnection.send).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 1, prefixToken: 'b-prefix' }));
        expect(store.visibleWorkspaces.map((row) => row.path)).toEqual([b.path, c.path]);
        expect(store.more).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('workspace-tier query matches show all loaded sessions under an active query', async () => {
      vi.useFakeTimers();
      try {
        const store = new WorkspaceStore();
        const workspace = makeWorkspace({ path: '/r/a', name: 'needle' });
        store.sessions.set(workspace.path, [makeSession('one', '2024-01-01T00:00:00Z'), makeSession('two', '2024-01-01T00:00:00Z')]);
        routeSends({ list_workspaces: () => okListWorkspaces([workspace]) });
        const search = store.search('needle');
        void search.catch(() => {});
        await vi.advanceTimersByTimeAsync(250);
        await search;
        expect(store.visibleSessions(workspace.path).map((s) => s.id)).toEqual(['one', 'two']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('failed continuation preserves rows and can retry the same window', async () => {
      const store = new WorkspaceStore();
      const a = makeWorkspace({ path: '/r/a', name: 'a' });
      routeSends({ list_workspaces: () => okListWorkspaces([a], [], { more: true, total: 2 }) });
      await store.ensureLoaded();
      fakeConnection.send.mockRejectedValueOnce(new Error('offline'));
      await store.fetchNextWindow();
      expect(store.workspaces).toEqual([a]);
      routeSends({
        list_workspaces: (cmd) => {
          expect(cmd.offset).toBe(1);
          return okListWorkspaces([makeWorkspace({ path: '/r/b', name: 'b' })]);
        },
      });
      await store.fetchNextWindow();
      expect(store.workspaces.map((f) => f.path).sort()).toEqual(['/r/a', '/r/b']);
    });

    it('failed search preserves cache and can retry', async () => {
      vi.useFakeTimers();
      try {
        const store = new WorkspaceStore();
        const cached = makeWorkspace({ path: '/r/a', name: 'a' });
        store.workspaces = [cached];
        fakeConnection.send.mockRejectedValueOnce(new Error('offline'));
        const failed = store.search('needle');
        void failed.catch(() => {});
        await vi.advanceTimersByTimeAsync(250);
        await failed;
        expect(store.workspaces).toEqual([cached]);
        routeSends({ list_workspaces: () => okListWorkspaces([makeWorkspace({ path: '/r/b', name: 'b' })]) });
        const retry = store.search('needle');
        void retry.catch(() => {});
        await vi.advanceTimersByTimeAsync(250);
        await retry;
        expect(store.workspaces.map((f) => f.path).sort()).toEqual(['/r/a', '/r/b']);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('session loads', () => {
    it('correlates by path: concurrent loads for one path single-flight', async () => {
      const store = new WorkspaceStore();

      let resolveSessions!: (v: unknown) => void;
      fakeConnection.send.mockImplementation(
        () =>
          new Promise((res) => {
            resolveSessions = res;
          }),
      );

      const p1 = store.loadSessions('/r/a');
      const p2 = store.loadSessions('/r/a');

      // Same flags → one in-flight request, one send.
      expect(fakeConnection.send).toHaveBeenCalledTimes(1);

      const sessions = [makeSession('s1', '2024-01-02T00:00:00Z')];
      resolveSessions({ success: true, data: { sessions } });
      await Promise.all([p1, p2]);

      expect(store.sessions.get('/r/a')).toEqual(sessions);
    });

    it('correlates by path: a stale response never clobbers a newer load', async () => {
      const store = new WorkspaceStore();
      const responses: Array<(v: unknown) => void> = [];
      fakeConnection.send.mockImplementation(
        () =>
          new Promise((res) => {
            responses.push(res);
          }),
      );

      const stale = store.loadSessions('/r/a'); // includeArchived=false
      store.showArchived = true;
      const fresh = store.loadSessions('/r/a'); // new flags → new request

      // Fresh request finishes first…
      const freshSessions = [makeSession('s2', '2024-01-03T00:00:00Z')];
      responses[1]({ success: true, data: { sessions: freshSessions } });
      await fresh;
      expect(store.sessions.get('/r/a')).toEqual(freshSessions);

      // …then the stale response lands and must be dropped.
      const staleSessions = [makeSession('s1', '2024-01-01T00:00:00Z')];
      responses[0]({ success: true, data: { sessions: staleSessions } });
      await stale;
      expect(store.sessions.get('/r/a')).toEqual(freshSessions);

      await flush();
      // In-flight entry cleaned up — a new load sends again and resolves fresh.
      const third = store.loadSessions('/r/a');
      responses[2]({ success: true, data: { sessions: freshSessions } });
      await third;
      expect(fakeConnection.send).toHaveBeenCalledTimes(3);
    });

    it('setShowArchived persists the preference and reloads only loaded session lists', async () => {
      const storage = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
      });
      try {
        const store = new WorkspaceStore();
        expect(store.showArchived).toBe(false);
        store.workspaces = [makeWorkspace({ path: '/r/a', name: 'a' }), makeWorkspace({ path: '/r/b', name: 'b' })];
        store.sessions.set('/r/a', []);
        routeSends({ list_sessions: (cmd) => ({ success: true, data: { sessions: cmd.includeArchived ? [makeSession('s1', '2024-01-01T00:00:00Z')] : [] } }) });

        store.setShowArchived(true);
        await flush();

        const cmd = fakeConnection.send.mock.calls.find(([c]: Array<any>) => c.type === 'list_sessions')?.[0];
        expect(cmd).toMatchObject({ type: 'list_sessions', workspacePath: '/r/a', includeArchived: true });
        expect(store.sessions.get('/r/a')).toHaveLength(1);
        expect(fakeConnection.send).toHaveBeenCalledTimes(1);
        expect(store.sessions.has('/r/b')).toBe(false);

        await store.loadSessions('/r/b');
        expect(fakeConnection.send).toHaveBeenLastCalledWith({ type: 'list_sessions', workspacePath: '/r/b', includeArchived: true });
        expect(store.sessions.get('/r/b')).toHaveLength(1);

        // The preference round-trips into a fresh store instance.
        expect(new WorkspaceStore().showArchived).toBe(true);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});

describe('WorkspaceStore hub membership wrappers', () => {
  it.each(['addHubMember', 'removeHubMember'] as const)('%s rejects unsuccessful wire responses', async (method) => {
    routeSends({
      add_hub_member: () => ({ success: false, error: 'Membership refused' }),
      remove_hub_member: () => ({ success: false, error: 'Membership refused' }),
    });
    await expect(workspaceStore[method]('/r/hub', '/r/ada')).rejects.toThrow('Membership refused');
  });
  it('addHubMember sends add_hub_member with the hub and member paths', async () => {
    routeSends({ add_hub_member: () => ({ success: true }) });

    await workspaceStore.addHubMember('/r/hub', '/r/ada');

    expect(fakeConnection.send).toHaveBeenCalledWith({ type: 'add_hub_member', hubPath: '/r/hub', memberPath: '/r/ada' });
  });

  it('removeHubMember sends remove_hub_member with the hub and member paths', async () => {
    routeSends({ remove_hub_member: () => ({ success: true }) });

    await workspaceStore.removeHubMember('/r/hub', '/r/ada');

    expect(fakeConnection.send).toHaveBeenCalledWith({ type: 'remove_hub_member', hubPath: '/r/hub', memberPath: '/r/ada' });
  });
});

describe('WorkspaceStore.searchCandidates', () => {
  it('pages until the server reports the filtered order exhausted', async () => {
    const store = new WorkspaceStore();
    const first = makeWorkspace({ path: '/r/a', name: 'a' });
    const second = makeWorkspace({ path: '/r/b', name: 'b' });
    routeSends({
      list_workspaces: (cmd: any) =>
        cmd.offset === 0
          ? okListWorkspaces([first], ['/roots'], { total: 2, orderToken: 'tok-2', more: true, epoch: 0 })
          : okListWorkspaces([second], ['/roots'], { total: 2, orderToken: 'tok-2', more: false, epoch: 0 }),
    });

    const rows = await store.searchCandidates('x');

    expect(rows.map((row) => row.path)).toEqual(['/r/a', '/r/b']);
    expect(fakeConnection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'list_workspaces', query: 'x', includeArchived: true, offset: 0 }));
    expect(fakeConnection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'list_workspaces', offset: 1, orderToken: 'tok-2' }));
  });

  it('returns workspaces that do not exist on disk yet', async () => {
    const store = new WorkspaceStore();
    const virtual = makeWorkspace({ path: '/r/virtual', name: 'virtual', missing: true });
    routeSends({ list_workspaces: () => okListWorkspaces([virtual]) });

    const rows = await store.searchCandidates('virt');

    expect(rows.map((row) => row.path)).toEqual(['/r/virtual']);
  });
});
