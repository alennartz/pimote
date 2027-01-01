import { describe, it, expect, vi } from 'vitest';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { ConversationSummaryIndex, sessionDirFor } from './conversation-summaries.js';
import { isTaskResult } from '../../shared/dist/index.js';
import { FileConversationMetadataStore } from './conversation-metadata.js';
import { archiveConversationRecord } from './conversation-archive.js';
import { UserProfiles } from './user-profiles.js';
import type { WorkspaceInfo } from '../../shared/dist/index.js';
import { WorkspaceListing } from './workspace-listing.js';
import type { WorkspaceListingDeps, WorkspaceQueryResult, LiveConversationRef } from './workspace-listing.js';
import type { ConversationSummary } from './conversation-summaries.js';

function row(path: string, overrides: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
  return {
    path,
    name: basename(path),
    nature: 'code',
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeConversationCount: 0,
    externalProcessCount: 0,
    ...overrides,
  };
}

function summary(id: string, modified: string, opts: { name?: string; firstMessage?: string } = {}): ConversationSummary {
  const at = new Date(modified);
  return { path: `/conversations/${id}.jsonl`, id, cwd: '', name: opts.name, created: at, modified: at, messageCount: 1, firstMessage: opts.firstMessage ?? '(no messages)' };
}

interface FakeWorld {
  deps: WorkspaceListingDeps;
  state: {
    rows: Array<WorkspaceInfo>;
    summaries: Map<string, Array<ConversationSummary>>;
    live: Array<LiveConversationRef>;
  };
}

/**
 * Mutable dep fakes: tests flip `state` between calls to observe how the
 * service caches (or doesn't). `listMany` can be overridden to model a slow or
 * hanging scan.
 */
function fakeWorld(
  init: {
    rows?: Array<WorkspaceInfo>;
    summaries?: Record<string, Array<ConversationSummary>>;
    live?: Array<LiveConversationRef>;
    /** Conversation file paths flagged archived in the metadata store. */
    archived?: Array<string>;
    listMany?: (workspacePaths: Array<string>) => Promise<Map<string, Array<ConversationSummary>>>;
    enrichRows?: (rows: Array<WorkspaceInfo>) => Promise<void>;
  } = {},
): FakeWorld {
  const state = {
    rows: init.rows ?? [],
    summaries: new Map(Object.entries(init.summaries ?? {})),
    live: init.live ?? [],
  };
  const archived = new Set(init.archived ?? []);
  const deps: WorkspaceListingDeps = {
    listRows: async () => state.rows,
    enrichRows: init.enrichRows ?? (async () => {}),
    conversationSummaries: {
      listMany: init.listMany ?? (async (workspacePaths: Array<string>) => new Map(workspacePaths.map((p) => [p, state.summaries.get(p) ?? []]))),
    },
    archivedLookup: (paths: Array<string>) => new Map(paths.map((p) => [p, archived.has(p)])),
    listLiveConversations: () => state.live,
  };
  return { deps, state };
}

const paths = (result: WorkspaceQueryResult): Array<string> => result.rows.map((r) => r.path);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

async function warm(service: WorkspaceListing): Promise<void> {
  await service.pin();
  await flushMicrotasks();
}

describe('Archive index', () => {
  it('groups a retired task once and filters the complete archive before slicing a page', async () => {
    const primary = '/work/code';
    const retired = {
      primary,
      id: 'done',
      path: '/tasks/done',
      name: 'Migration',
      createdAt: 1,
      checkouts: [],
      state: 'archived' as const,
      archivedAt: Date.parse('2026-01-02'),
      archivedBy: 'ana',
    };
    const active = { primary, id: 'live', path: '/tasks/live', name: 'Feature', createdAt: 2, checkouts: [], state: 'active' as const };
    const { deps } = fakeWorld({
      rows: [row(primary, { archived: true, name: 'Product' }), row('/private')],
      summaries: {
        [primary]: [summary('old', '2026-01-01', { name: 'Release plan' }), summary('working', '2026-01-06')],
        [retired.path]: [summary('child', '2026-01-05', { firstMessage: 'Release notes' }), summary('sibling', '2026-01-01')],
        [active.path]: [summary('standalone', '2026-01-03')],
        '/private': [summary('secret', '2026-01-07')],
      },
      archived: ['old', 'child', 'standalone', 'secret'].map((id) => `/conversations/${id}.jsonl`),
    });
    const listing = new WorkspaceListing({ ...deps, listTasks: () => [active, retired], contributed: (user, id) => user === 'sam' && id === 'sibling' });
    const all = { op: 'archives', scope: 'all' } as const;
    const visible = (path: string) => path !== '/private';
    const archives = await listing.archiveIndex(all, 'sam', visible);
    expect(archives).toMatchObject({
      total: 3,
      rows: [
        { kind: 'conversation', primaryName: 'Product', task: { id: active.id }, conversation: { id: 'standalone', cwd: active.path } },
        {
          kind: 'task',
          task: { id: retired.id },
          archivedAt: retired.archivedAt,
          conversations: expect.arrayContaining([expect.objectContaining({ id: 'child' }), expect.objectContaining({ id: 'sibling' })]),
        },
        { kind: 'conversation', primary, conversation: { id: 'old', cwd: primary } },
      ],
    });
    expect(isTaskResult('archives', { archives })).toBe(true);
    for (const viewer of ['sam', 'ana']) {
      expect(await listing.archiveIndex({ ...all, scope: 'mine' }, viewer, visible)).toMatchObject({ total: 1, rows: [{ task: { id: retired.id } }] });
    }
    expect(await listing.archiveIndex({ ...all, query: ' RELEASE ', limit: 1 }, 'sam', visible)).toMatchObject({ total: 2, rows: [{ task: { id: retired.id } }] });
    expect(await listing.archiveIndex({ ...all, query: 'release', limit: 1, offset: 1 }, 'sam', visible)).toMatchObject({ total: 2, rows: [{ conversation: { id: 'old' } }] });
  });

  it('finds older conversations by saved submission without returning contributor metadata', async ({ onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), 'archive-index-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const cwd = '/legacy';
    const sessions = sessionDirFor(cwd, directory);
    await mkdir(sessions, { recursive: true });
    const file = join(sessions, 'old.jsonl');
    const header = { type: 'session', id: 'old', cwd };
    const entry = { type: 'message', submission: { id: 'msg', username: 'sam' }, message: { role: 'user', content: 'Old prompt' } };
    await writeFile(file, JSON.stringify(header) + '\n' + JSON.stringify(entry) + '\n');
    const { deps } = fakeWorld({ rows: [row(cwd)], archived: [file] });
    const listing = new WorkspaceListing({ ...deps, conversationSummaries: new ConversationSummaryIndex(directory) });
    const archives = await listing.archiveIndex({ op: 'archives', scope: 'mine' }, 'sam');
    expect(archives).toMatchObject({ total: 1, rows: [{ conversation: { id: 'old' } }] });
    expect(isTaskResult('archives', { archives })).toBe(true);
  });

  it('keeps the archiver and contributor in Mine after profile unlink and restart, without crediting observers', async ({ onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), 'archive-index-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const store = () => new FileConversationMetadataStore(join(directory, 'metadata.json'));
    const profiles = () => new UserProfiles(join(directory, 'profiles.json'));
    const original = profiles();
    const old = summary('id', '2001-01-01');
    const workspacePath = '/work';
    await original.link('starter', { conversationId: old.id, workspacePath }, 'start');
    await original.link('reader', { conversationId: old.id, workspacePath });
    await original.recordParticipation('author', old.id, 'entry');
    const before = Date.now();
    await archiveConversationRecord(old.path, store(), undefined, 'archiver');
    await original.unlinkAll(old.id, 'archive');
    const saved = store();
    const users = profiles();
    await saved.initialize();
    await users.load();
    await users.gc(new Set([old.id]), new Set([old.id]));
    const { deps } = fakeWorld({ rows: [row(workspacePath)], summaries: { [workspacePath]: [old] } });
    const listing = new WorkspaceListing({
      ...deps,
      archivedLookup: (paths) => saved.getArchivedLookup(paths),
      archiveMetadata: (path) => saved.get(path),
      contributed: (user, id) => users.contributed(user, id),
    });
    const mine = { op: 'archives', scope: 'mine' } as const;
    for (const viewer of ['archiver', 'author', 'starter']) {
      const result = await listing.archiveIndex(mine, viewer);
      expect(result).toMatchObject({ total: 1, rows: [{ conversation: { id: old.id } }] });
      expect(result.rows[0].archivedAt).toBeGreaterThanOrEqual(before);
    }
    expect(await listing.archiveIndex(mine, 'reader')).toEqual({ total: 0, rows: [] });
    await saved.setArchived(old.path, false);
    listing.invalidateConversationMetadata([workspacePath]);
    expect(await listing.archiveIndex(mine, 'archiver')).toEqual({ total: 0, rows: [] });
  });
});

describe('lazy git status enrichment (window path)', () => {
  it('query enriches git status for exactly the served window rows', async () => {
    const enrichRows = vi.fn(async () => {});
    const rows = Array.from({ length: 30 }, (_, i) => row(`/w/r${String(i).padStart(2, '0')}`));
    const service = new WorkspaceListing(fakeWorld({ rows, enrichRows }).deps);
    const pin = await service.pin();
    // Pins hold order only; no git probes on the order path.
    expect(enrichRows).not.toHaveBeenCalled();

    const result = await service.query({ token: pin.token, offset: 10, limit: 10 });
    expect(result.rows).toHaveLength(10);
    expect(enrichRows).toHaveBeenCalledOnce();
    expect(enrichRows).toHaveBeenCalledWith(result.rows);
  });

  it('buildDelta enriches only the touched changed rows', async () => {
    const enrichRows = vi.fn(async () => {});
    const service = new WorkspaceListing(fakeWorld({ rows: [row('/w/a'), row('/w/b')], enrichRows }).deps);

    const delta = await service.buildDelta(['/w/a'], []);

    expect(delta.changed.map((r) => r.path)).toEqual(['/w/a']);
    expect(enrichRows).toHaveBeenCalledOnce();
    expect(enrichRows).toHaveBeenCalledWith(delta.changed);
  });
});

describe('carried lastActivity (the ordering fact) on served rows', () => {
  it('query rows carry lastActivity from the conversation-derived metadata', async () => {
    const world = fakeWorld({
      rows: [row('/w/a'), row('/w/b')],
      summaries: { '/w/a': [summary('s1', '2026-03-01T00:00:00Z')], '/w/b': [] },
    });
    const service = new WorkspaceListing(world.deps);
    const pin = await service.pin();
    await flushMicrotasks();

    const result = await service.query({ token: pin.token });

    // Rows rank by this fact server-side; shipping it lets the client re-sort
    // match the pinned order before lazy conversation lists land.
    expect(result.rows.find((r) => r.path === '/w/a')?.lastActivity).toBe(Date.parse('2026-03-01T00:00:00Z'));
    expect(result.rows.find((r) => r.path === '/w/b')?.lastActivity).toBeUndefined();
  });

  it('delta rows carry lastActivity too', async () => {
    const world = fakeWorld({
      rows: [row('/w/a')],
      summaries: { '/w/a': [summary('s1', '2026-03-01T00:00:00Z')] },
    });
    const service = new WorkspaceListing(world.deps);
    await warm(service);

    const delta = await service.buildDelta(['/w/a'], []);

    expect(delta.changed[0]?.lastActivity).toBe(Date.parse('2026-03-01T00:00:00Z'));
  });
});

describe('WorkspaceListing', () => {
  describe('pin()', () => {
    it('returns a pin token and the current epoch', async () => {
      const { deps } = fakeWorld({ rows: [row('/w/a')] });
      const pin = await new WorkspaceListing(deps).pin();

      expect(pin.token).toBeTypeOf('string');
      expect(pin.token).not.toBe('');
      expect(pin.epoch).toBeTypeOf('number');
    });
  });

  describe('order snapshot', () => {
    it('serves windows ordered favorite → lastActivity → name → path', async () => {
      const { deps } = fakeWorld({
        rows: [
          row('/w/zeta', { name: 'zeta' }),
          row('/w/alpha', { name: 'alpha' }),
          row('/w/mid', { name: 'mid' }),
          row('/w/fav-old', { name: 'aaa', favorite: true }),
          row('/w/never', { name: 'never' }),
        ],
        summaries: {
          '/w/zeta': [summary('s1', '2025-01-01T00:00:00Z')],
          '/w/alpha': [summary('s2', '2024-01-01T00:00:00Z')],
          '/w/mid': [summary('s3', '2024-06-01T00:00:00Z')],
          '/w/fav-old': [summary('s4', '2020-01-01T00:00:00Z')],
        },
      });
      const service = new WorkspaceListing(deps);
      await warm(service);
      const { token } = await service.pin();

      const result = await service.query({ token, offset: 0, limit: 10 });

      // Favorite first even with the oldest activity; then newest activity;
      // no-conversation workspaces sink to the bottom of their tier.
      expect(paths(result)).toEqual(['/w/fav-old', '/w/zeta', '/w/mid', '/w/alpha', '/w/never']);
    });

    it('breaks ties by name, then by path', async () => {
      const { deps } = fakeWorld({
        rows: [row('/w/b/dup', { name: 'dup' }), row('/w/a/dup', { name: 'dup' }), row('/w/beta', { name: 'beta' }), row('/w/aleph', { name: 'aleph' })],
        summaries: {
          '/w/b/dup': [summary('s1', '2024-01-01T00:00:00Z')],
          '/w/a/dup': [summary('s2', '2024-01-01T00:00:00Z')],
          '/w/beta': [summary('s3', '2024-01-01T00:00:00Z')],
          '/w/aleph': [summary('s4', '2024-01-01T00:00:00Z')],
        },
      });
      const service = new WorkspaceListing(deps);
      await warm(service);
      const { token } = await service.pin();

      const result = await service.query({ token, offset: 0, limit: 10 });

      // Same favorite + lastActivity: name asc, and path asc when names collide.
      expect(paths(result)).toEqual(['/w/aleph', '/w/beta', '/w/a/dup', '/w/b/dup']);
    });

    it('folds live in-memory conversations into lastActivity so actively-running workspaces rank as most-recent', async () => {
      const { deps } = fakeWorld({
        rows: [row('/w/old', { name: 'old' }), row('/w/new', { name: 'new' })],
        summaries: {
          '/w/old': [summary('s1', '2020-01-01T00:00:00Z')],
          '/w/new': [summary('s2', '2025-01-01T00:00:00Z')],
        },
        live: [{ workspacePath: '/w/old' }],
      });
      const service = new WorkspaceListing(deps);
      await warm(service);
      const { token } = await service.pin();

      const result = await service.query({ token, offset: 0, limit: 10 });

      expect(paths(result)).toEqual(['/w/old', '/w/new']);
    });

    it('a pin holds order only: curation edits after pin() show in row data without reordering the window', async () => {
      const world = fakeWorld({
        rows: [row('/w/a', { name: 'aaa' }), row('/w/b', { name: 'bbb' })],
        summaries: {
          '/w/a': [summary('s1', '2025-01-01T00:00:00Z')],
          '/w/b': [summary('s2', '2020-01-01T00:00:00Z')],
        },
      });
      const service = new WorkspaceListing(world.deps);
      const { token } = await service.pin();

      // A curation edit that would reorder a fresh pin (b becomes favorite).
      world.state.rows = [row('/w/a', { name: 'aaa', tags: ['fresh'] }), row('/w/b', { name: 'bbb', favorite: true })];

      const result = await service.query({ token, offset: 0, limit: 10 });

      expect(paths(result)).toEqual(['/w/a', '/w/b']);
      expect(result.rows[0].tags).toEqual(['fresh']);
      expect(result.rows[1].favorite).toBe(true);
    });
  });

  describe('pin lifecycle', () => {
    it("an omitted-token query awaits the connection's pending open-time pin", async () => {
      // Authorized amendment (pin-layer collapse): the handler no longer
      // resolves tokens, so awaiting the pending open-time pin — pinned at
      // the ws-handler seam before — is load-bearing service behavior.
      const gate = deferred<Array<WorkspaceInfo>>();
      const world = fakeWorld();
      world.deps.listRows = () => gate.promise;
      const service = new WorkspaceListing(world.deps);
      const openPin = service.pin('owner');
      void openPin.catch(() => {});
      let served = false;
      const early = service.query({ connectionId: 'owner' }).then((result) => {
        served = true;
        return result;
      });
      await flushMicrotasks();
      expect(served, 'early commands await the pending open-time pin').toBe(false);
      gate.resolve([row('/w/a')]);
      const result = await early;
      expect(result.orderToken).toBe((await openPin).token);
      expect(paths(result)).toEqual(['/w/a']);
    });

    it('omitted tokens reuse the connection pin until explicit refresh replaces its order', async () => {
      const world = fakeWorld({ rows: [row('/w/a'), row('/w/b')] });
      const service = new WorkspaceListing(world.deps);
      const pin = await service.pin('owner');
      world.state.rows = [row('/w/a'), row('/w/b', { favorite: true })];
      const reused = await service.query({ connectionId: 'owner' });
      expect(reused.orderToken).toBe(pin.token);
      expect(paths(reused)).toEqual(['/w/a', '/w/b']);
      const refreshed = await service.query({ connectionId: 'owner', repin: true });
      expect(refreshed.orderToken).not.toBe(pin.token);
      expect(paths(refreshed)).toEqual(['/w/b', '/w/a']);
      const continued = await service.query({ connectionId: 'owner' });
      expect(continued.orderToken).toBe(refreshed.orderToken);
    });

    it('a query under an unknown token transparently re-pins and serves the window under the new token', async () => {
      const { deps } = fakeWorld({ rows: [row('/w/a', { name: 'a' }), row('/w/b', { name: 'b' }), row('/w/c', { name: 'c' })] });
      const service = new WorkspaceListing(deps);

      const first = await service.query({ token: 'expired-token', offset: 0, limit: 2 });

      expect(first.orderToken).not.toBe('expired-token');
      expect(paths(first)).toEqual(['/w/a', '/w/b']);
      expect(first.total).toBe(3);

      // The client adopts the returned token; continuation windows come under it.
      const next = await service.query({ token: first.orderToken, offset: 2, limit: 2 });
      expect(next.orderToken).toBe(first.orderToken);
      expect(paths(next)).toEqual(['/w/c']);
    });
  });

  describe('windowing', () => {
    it('defaults to offset 0 and limit 100, with more=true while rows remain', async () => {
      const rows = Array.from({ length: 150 }, (_, i) => row(`/w/p${String(i).padStart(3, '0')}`, { name: `p${String(i).padStart(3, '0')}` }));
      const { deps } = fakeWorld({ rows });
      const service = new WorkspaceListing(deps);

      const result = await service.query({});

      expect(result.rows).toHaveLength(100);
      expect(result.total).toBe(150);
      expect(result.more).toBe(true);
    });

    it('restarts a checked search when conversation changes replace a match without changing the total', async () => {
      const match = (id: string) => summary(id, '2026-03-01T00:00:00Z', { name: 'needle' });
      const a = row('/w/a');
      const b = row('/w/b');
      const c = row('/w/c');
      const { deps, state } = fakeWorld({ rows: [a, b, c], summaries: { [a.path]: [match('a')], [b.path]: [match('b')] } });
      const service = new WorkspaceListing(deps);
      await warm(service);
      const request = { query: 'needle', limit: 1, connectionId: 'browser' };
      const first = await service.query({ ...request, prefixToken: '' });
      expect(paths(first)).toEqual([a.path]);
      expect(first).toMatchObject({ total: 2, more: true, window: { offset: 0, prefixToken: expect.any(String) } });

      state.summaries.delete(a.path);
      state.summaries.set(c.path, [match('c')]);
      service.invalidateConversationMetadata([a.path, c.path]);
      await flushMicrotasks();

      const checked = await service.query({ ...request, token: first.orderToken, offset: 1, prefixToken: first.window!.prefixToken });
      expect(paths(checked)).toEqual([b.path]);
      expect(checked).toMatchObject({ total: 2, more: true, orderToken: first.orderToken, window: { offset: 0 } });
      const last = await service.query({ ...request, token: checked.orderToken, offset: 1, prefixToken: checked.window!.prefixToken });
      expect(paths(last)).toEqual([c.path]);
      expect(last).toMatchObject({ total: 2, more: false, window: { offset: 1 } });
    });

    it('clamps limit to [1, 200]', async () => {
      const rows = Array.from({ length: 300 }, (_, i) => row(`/w/p${String(i).padStart(3, '0')}`, { name: `p${String(i).padStart(3, '0')}` }));
      const { deps } = fakeWorld({ rows });
      const service = new WorkspaceListing(deps);

      const tooBig = await service.query({ limit: 500 });
      expect(tooBig.rows).toHaveLength(200);

      const zero = await service.query({ limit: 0 });
      expect(zero.rows).toHaveLength(1);

      const negative = await service.query({ limit: -7 });
      expect(negative.rows).toHaveLength(1);
    });

    it('more is false once the window covers the filtered order', async () => {
      const { deps } = fakeWorld({ rows: [row('/w/a', { name: 'a' }), row('/w/b', { name: 'b' })] });
      const service = new WorkspaceListing(deps);

      const full = await service.query({ offset: 0, limit: 2 });
      expect(full.more).toBe(false);
      expect(full.total).toBe(2);

      const past = await service.query({ offset: 2, limit: 2 });
      expect(past.rows).toEqual([]);
      expect(past.more).toBe(false);
      expect(past.total).toBe(2);
    });
  });

  describe('query semantics', () => {
    it('search covers rows the registry lists even when no delta ever pinned them', async () => {
      const { deps, state } = fakeWorld({ rows: [row('/w/alpha', { name: 'alpha' })] });
      const service = new WorkspaceListing(deps);
      await warm(service);
      // A source contribution lands in the listing between the pin snapshot
      // and its delta broadcast (or with no delta at all): search must still
      // cover the full server-side set.
      state.rows = [...state.rows, row('/w/gamma', { name: 'gamma' })];

      const matches = await service.query({ query: 'gamma' });

      expect(paths(matches)).toEqual(['/w/gamma']);
      expect(matches.total).toBe(1);
    });

    it('filters the full pinned order, not just rows already fetched', async () => {
      const { deps } = fakeWorld({
        rows: [
          row('/w/a', { name: 'apple' }),
          row('/w/b', { name: 'banana' }),
          row('/w/c', { name: 'cherry' }),
          row('/w/d', { name: 'date' }),
          row('/w/e', { name: 'elderberry' }),
        ],
      });
      const service = new WorkspaceListing(deps);
      const { token } = await service.pin();
      await service.query({ token, offset: 0, limit: 2 }); // the fetched frontier

      const matches = await service.query({ token, query: 'berr', offset: 0, limit: 10 });

      expect(paths(matches)).toEqual(['/w/e']);
    });

    it('workspace tier matches display name, name, path, and tags case-insensitively, returning rows without matchedConversationIds', async () => {
      const { deps } = fakeWorld({
        rows: [
          row('/w/agent', { name: 'agent', nature: 'agent', agent: { name: 'Helper' } }),
          row('/w/api-server', { name: 'api-server' }),
          row('/w/deep/nested', { name: 'nested' }),
          row('/w/tagged', { name: 'plain', tags: ['priority'] }),
          row('/w/unrelated', { name: 'zzz' }),
        ],
      });
      const service = new WorkspaceListing(deps);

      for (const [query, expected] of [
        ['HELPER', '/w/agent'], // agent display name
        ['gent', '/w/agent'], // workspace name
        ['api-SERV', '/w/api-server'], // name
        ['deep/nest', '/w/deep/nested'], // path
        ['PRIOR', '/w/tagged'], // tag substring
      ] as const) {
        const result = await service.query({ query, offset: 0, limit: 10 });
        expect(paths(result), `query: ${query}`).toEqual([expected]);
        expect(result.rows[0].matchedConversationIds, `query: ${query}`).toBeUndefined();
        expect(result.total).toBe(1);
      }
    });

    it('conversation tier matches conversation name and firstMessage, returning just the matched conversation ids', async () => {
      const { deps } = fakeWorld({
        rows: [row('/w/sess', { name: 'sess' })],
        summaries: {
          '/w/sess': [
            summary('s1', '2025-01-01T00:00:00Z', { name: 'sess deploy pipeline' }),
            summary('s2', '2024-01-01T00:00:00Z', { firstMessage: 'talks about widgets' }),
            summary('s3', '2023-01-01T00:00:00Z', { name: 'unrelated' }),
          ],
        },
      });
      const service = new WorkspaceListing(deps);
      await warm(service);

      const byName = await service.query({ query: 'PIPELINE', offset: 0, limit: 10 });
      expect(paths(byName)).toEqual(['/w/sess']);
      expect(byName.rows[0].matchedConversationIds).toEqual(['s1']);

      const byFirstMessage = await service.query({ query: 'widgets', offset: 0, limit: 10 });
      expect(byFirstMessage.rows[0].matchedConversationIds).toEqual(['s2']);

      const workspaceMatch = await service.query({ query: 'sess' });
      expect(workspaceMatch.rows[0].matchedConversationIds).toBeUndefined();
    });

    it('searches current external conversations alongside cached Pi conversations without retaining removed hits or activity', async () => {
      const cwd = '/w/app';
      const { deps } = fakeWorld({ rows: [row(cwd)], summaries: { [cwd]: [summary('pi', '2026-01-01', { name: 'Widgets' })] } });
      const scans = vi.spyOn(deps.conversationSummaries, 'listMany');
      const external = [
        { id: 'active', cwd, created: '2026-01-02', modified: '2026-01-02', firstMessage: 'Build widgets', messageCount: 1 },
        { id: 'hidden', cwd, created: '2026-01-03', modified: '2026-01-03', name: 'Widgets', messageCount: 0, archived: true },
      ];
      const service = new WorkspaceListing({ ...deps, listExternalConversations: () => external });
      await warm(service);

      const query = 'WIDGETS';
      const first = await service.query({ query });
      expect(first.rows).toMatchObject([{ matchedConversationIds: ['pi', 'active'], lastActivity: Date.parse('2026-01-03') }]);
      const all = await service.query({ query, includeArchived: true, token: first.orderToken });
      expect(all.rows[0].matchedConversationIds).toEqual(['pi', 'active', 'hidden']);

      external.length = 0;
      const remaining = await service.query({ query, includeArchived: true, token: first.orderToken });
      expect(remaining.rows).toMatchObject([{ matchedConversationIds: ['pi'], lastActivity: Date.parse('2026-01-01') }]);
      expect(scans).toHaveBeenCalledTimes(1);
    });

    it('conversation tier respects the archive gate: archived conversations match only under includeArchived, while ordering still counts them', async () => {
      const { deps } = fakeWorld({
        rows: [row('/w/sess', { name: 'sess' })],
        summaries: {
          '/w/sess': [
            summary('old', '2025-01-01T00:00:00Z', { firstMessage: 'archived widgets talk' }),
            summary('live', '2024-06-01T00:00:00Z', { firstMessage: 'widgets today' }),
          ],
        },
        archived: ['/conversations/old.jsonl'],
      });
      const service = new WorkspaceListing(deps);
      await warm(service);

      // Gate off: the archived conversation cannot match; the live one can.
      const gated = await service.query({ query: 'widgets' });
      expect(paths(gated)).toEqual(['/w/sess']);
      expect(gated.rows[0].matchedConversationIds).toEqual(['live']);

      // Gate on: archived conversations match again.
      const open = await service.query({ query: 'widgets', includeArchived: true });
      expect(open.rows[0].matchedConversationIds).toEqual(['old', 'live']);

      // Ordering is untouched: the archived conversation still sets lastActivity.
      expect(gated.rows[0].lastActivity).toBe(new Date('2025-01-01T00:00:00Z').getTime());
    });

    it('filter then slice: total is the post-filter count and the window is [offset, offset+limit) of the filtered order', async () => {
      const { deps } = fakeWorld({
        rows: [
          row('/w/m-alpha', { name: 'm-alpha' }),
          row('/w/zz-a', { name: 'zz-a' }),
          row('/w/m-beta', { name: 'm-beta' }),
          row('/w/m-gamma', { name: 'm-gamma' }),
          row('/w/zz-b', { name: 'zz-b' }),
          row('/w/m-delta', { name: 'm-delta' }),
        ],
      });
      const service = new WorkspaceListing(deps);

      const result = await service.query({ query: 'm-', offset: 2, limit: 2 });

      expect(result.total).toBe(4);
      expect(paths(result)).toEqual(['/w/m-delta', '/w/m-gamma']);
      expect(result.more).toBe(false);
    });

    it('includeArchived defaults to false and includes archived rows in rows and total when set', async () => {
      const { deps } = fakeWorld({ rows: [row('/w/a', { name: 'a' }), row('/w/b', { name: 'b', archived: true })] });
      const service = new WorkspaceListing(deps);

      const hidden = await service.query({ offset: 0, limit: 10 });
      expect(paths(hidden)).toEqual(['/w/a']);
      expect(hidden.total).toBe(1);

      const shown = await service.query({ includeArchived: true, offset: 0, limit: 10 });
      expect(paths(shown)).toEqual(['/w/a', '/w/b']);
      expect(shown.total).toBe(2);
    });
  });

  describe('conversation-derived metadata cache', () => {
    it('pin() and query() never block on a full conversation scan', async () => {
      let releaseScan!: (value: Map<string, Array<ConversationSummary>>) => void;
      const hanging = new Promise<Map<string, Array<ConversationSummary>>>((resolve) => {
        releaseScan = resolve;
      });
      const { deps } = fakeWorld({
        rows: [row('/w/a', { name: 'a' }), row('/w/b', { name: 'b' })],
        listMany: () => hanging,
      });
      const service = new WorkspaceListing(deps);

      try {
        const { token } = await service.pin();
        const result = await service.query({ token, offset: 0, limit: 10 });

        expect(paths(result)).toEqual(['/w/a', '/w/b']);
      } finally {
        releaseScan(new Map());
      }
    });

    it('serves the previous metadata snapshot while a TTL refresh runs in the background, then the refreshed metadata', async () => {
      vi.useFakeTimers();
      try {
        const world = fakeWorld({
          rows: [row('/w/x', { name: 'x' }), row('/w/y', { name: 'y' })],
          summaries: {
            '/w/x': [summary('s1', '2025-01-01T00:00:00Z')],
            '/w/y': [summary('s2', '2020-01-01T00:00:00Z')],
          },
        });
        const service = new WorkspaceListing(world.deps);
        await warm(service); // warm the metadata cache

        // On-disk activity moves on; the TTL lapses (default 30s).
        world.state.summaries = new Map([
          ['/w/x', [summary('s1', '2020-01-01T00:00:00Z')]],
          ['/w/y', [summary('s2', '2025-06-01T00:00:00Z')]],
        ]);
        const scan = deferred<Map<string, Array<ConversationSummary>>>();
        world.deps.conversationSummaries.listMany = () => scan.promise;
        vi.advanceTimersByTime(30_001);

        const stale = await service.query({ offset: 0, limit: 10 });
        expect(paths(stale), 'stale-while-revalidate: the previous snapshot is served while refreshing').toEqual(['/w/x', '/w/y']);

        scan.resolve(world.state.summaries);
        await flushMicrotasks();
        const fresh = await service.query({ offset: 0, limit: 10 });
        expect(paths(fresh)).toEqual(['/w/y', '/w/x']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('invalidation refreshes in the background and only fresh pins adopt refreshed metadata', async () => {
      const world = fakeWorld({
        rows: [row('/w/x', { name: 'x' }), row('/w/y', { name: 'y' })],
        summaries: {
          '/w/x': [summary('s1', '2025-01-01T00:00:00Z')],
          '/w/y': [summary('s2', '2020-01-01T00:00:00Z')],
        },
      });
      const service = new WorkspaceListing(world.deps);
      await warm(service);
      const pinned = await service.pin();
      const scan = deferred<Map<string, Array<ConversationSummary>>>();
      world.deps.conversationSummaries.listMany = () => scan.promise;

      world.state.summaries = new Map([
        ['/w/x', [summary('s1', '2020-01-01T00:00:00Z')]],
        ['/w/y', [summary('s2', '2025-06-01T00:00:00Z')]],
      ]);
      service.invalidateConversationMetadata();

      const stale = await service.query({ offset: 0, limit: 10 });
      expect(paths(stale)).toEqual(['/w/x', '/w/y']);
      scan.resolve(world.state.summaries);
      await flushMicrotasks();
      expect(paths(await service.query({ token: pinned.token }))).toEqual(['/w/x', '/w/y']);
      expect(paths(await service.query({}))).toEqual(['/w/y', '/w/x']);
    });
  });

  describe('failures and connection ownership', () => {
    it('cold scan completion affects fresh pins, never the existing pin', async () => {
      const scan = deferred<Map<string, Array<ConversationSummary>>>();
      const world = fakeWorld({ rows: [row('/w/a'), row('/w/z')], listMany: () => scan.promise });
      const service = new WorkspaceListing(world.deps);
      const pin = await service.pin();
      expect(paths(await service.query({ token: pin.token }))).toEqual(['/w/a', '/w/z']);
      scan.resolve(new Map([['/w/z', [summary('recent', '2025-01-01T00:00:00Z')]]]));
      await flushMicrotasks();
      expect(paths(await service.query({ token: pin.token }))).toEqual(['/w/a', '/w/z']);
      expect(paths(await service.query({}))).toEqual(['/w/z', '/w/a']);
    });

    it('released connection pins cannot be reused and another owner cannot adopt them', async () => {
      const service = new WorkspaceListing(fakeWorld({ rows: [row('/w/a')] }).deps);
      const pin = await service.pin('connection-a');
      const other = await service.query({ connectionId: 'connection-b', token: pin.token });
      expect(other.orderToken).not.toBe(pin.token);
      service.releaseConnection('connection-a');
      const renewed = await service.query({ connectionId: 'connection-a', token: pin.token });
      expect(renewed.orderToken).not.toBe(pin.token);
    });

    it('closing a connection while a pin is pending prevents retaining that pin', async () => {
      const gate = deferred<Array<WorkspaceInfo>>();
      const world = fakeWorld();
      world.deps.listRows = () => gate.promise;
      const service = new WorkspaceListing(world.deps);
      const pending = service.pin('closing');
      service.releaseConnection('closing');
      gate.resolve([row('/w/a')]);
      const released = await pending;
      const renewed = await service.query({ connectionId: 'closing', token: released.token });
      expect(renewed.orderToken).not.toBe(released.token);
    });

    it('registry failures propagate from pin, query, and delta construction', async () => {
      const world = fakeWorld();
      const failure = new Error('registry unavailable');
      world.deps.listRows = async () => {
        throw failure;
      };
      const service = new WorkspaceListing(world.deps);
      await expect(service.pin()).rejects.toBe(failure);
      await expect(service.query({})).rejects.toBe(failure);
      await expect(service.buildDelta(['/w/a'], [])).rejects.toBe(failure);
    });

    it('metadata failures preserve the last good snapshot and a later invalidation recovers', async () => {
      const world = fakeWorld({ rows: [row('/w/a'), row('/w/z')], summaries: { '/w/z': [summary('s', '2025-01-01T00:00:00Z')] } });
      const service = new WorkspaceListing(world.deps);
      await warm(service);
      const scan = deferred<Map<string, Array<ConversationSummary>>>();
      world.deps.conversationSummaries.listMany = () => scan.promise;
      service.invalidateConversationMetadata();
      expect(paths(await service.query({}))).toEqual(['/w/z', '/w/a']);
      scan.reject(new Error('scan failed'));
      await flushMicrotasks();
      expect(paths(await service.query({}))).toEqual(['/w/z', '/w/a']);
      world.deps.conversationSummaries.listMany = async () => new Map();
      service.invalidateConversationMetadata();
      await service.query({});
      await flushMicrotasks();
      expect(paths(await service.query({}))).toEqual(['/w/a', '/w/z']);
    });

    it('a failed cold metadata scan still serves name-only ordering', async () => {
      const world = fakeWorld({
        rows: [row('/w/z'), row('/w/a')],
        listMany: async () => {
          throw new Error('scan failed');
        },
      });
      const service = new WorkspaceListing(world.deps);
      await service.pin();
      await flushMicrotasks();
      expect(paths(await service.query({}))).toEqual(['/w/a', '/w/z']);
    });
  });

  describe('epochs and deltas', () => {
    it('buildDelta re-resolves the touched rows with conversation-count enrichment and passes removedPaths through', async () => {
      const { deps } = fakeWorld({
        rows: [row('/w/a', { name: 'a' }), row('/w/b', { name: 'b' })],
        live: [{ workspacePath: '/w/a' }, { workspacePath: '/w/a' }, { workspacePath: '/w/b' }],
      });
      const service = new WorkspaceListing(deps);

      const delta = await service.buildDelta(['/w/a'], ['/w/gone']);

      expect(delta.type).toBe('workspaces_changed');
      expect(delta.changed).toHaveLength(1);
      expect(delta.changed[0]).toMatchObject({ path: '/w/a', name: 'a', activeConversationCount: 2 });
      expect(delta.removedPaths).toEqual(['/w/gone']);
    });

    it('a removed source path still present as missing becomes a changed row', async () => {
      const retained = row('/w/source', { missing: true });
      const service = new WorkspaceListing(fakeWorld({ rows: [retained] }).deps);

      const delta = await service.buildDelta([], ['/w/source', '/w/source']);

      expect(delta.changed).toEqual([retained]);
      expect(delta.removedPaths).toEqual([]);
    });

    it('an unresolvable changed path becomes a removal', async () => {
      const service = new WorkspaceListing(fakeWorld().deps);

      const delta = await service.buildDelta(['/w/gone', '/w/gone'], ['/w/gone']);

      expect(delta.changed).toEqual([]);
      expect(delta.removedPaths).toEqual(['/w/gone']);
    });

    it('buildDelta serves current row data, not rows snapshotted at pin time', async () => {
      const world = fakeWorld({ rows: [row('/w/a', { name: 'a' })] });
      const service = new WorkspaceListing(world.deps);
      await service.pin();

      world.state.rows = [row('/w/a', { name: 'a', favorite: true, tags: ['fresh'] })];

      const delta = await service.buildDelta(['/w/a'], []);
      expect(delta.changed[0]).toMatchObject({ path: '/w/a', favorite: true, tags: ['fresh'] });
    });

    it('every emitted delta bumps the epoch; pin() and query() stamp the observed epoch', async () => {
      const { deps } = fakeWorld({ rows: [row('/w/a', { name: 'a' })] });
      const service = new WorkspaceListing(deps);

      const first = await service.buildDelta(['/w/a'], []);
      const second = await service.buildDelta(['/w/a'], []);
      expect(second.epoch).toBeGreaterThan(first.epoch);

      const queried = await service.query({ offset: 0, limit: 10 });
      expect(queried.epoch).toBe(second.epoch);

      const pinned = await service.pin();
      expect(pinned.epoch).toBe(second.epoch);
    });
  });
});
