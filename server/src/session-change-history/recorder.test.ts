import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionRecords } from '../session-records.js';
import { SessionSummaryIndex, sessionDirFor } from '../session-summaries.js';
import { WsHandler } from '../ws-handler.js';
import { SessionChangeRecorder } from './recorder.js';
import { captureCheckout } from './git.js';
import type { Checkout } from './git.js';

const execFileAsync = promisify(execFile);
const folders = { listLazy: async () => [] };
let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'pimote-history-recorder-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function git(cwd: string, args: Array<string>): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout;
}

async function initRepo(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await git(path, ['-c', 'init.defaultBranch=main', 'init']);
  await git(path, ['config', 'user.name', 'Fixture']);
  await git(path, ['config', 'user.email', 'fixture@example.test']);
  await writeFile(join(path, 'file.txt'), 'committed\n');
  await git(path, ['add', '--', 'file.txt']);
  await git(path, ['commit', '-m', 'initial']);
}

async function rootRecord(cwd: string, id: string, agentDir: string): Promise<string> {
  const dir = sessionDirFor(cwd, agentDir);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  await writeFile(path, `${JSON.stringify({ type: 'session', id, cwd, timestamp: '2026-01-01T00:00:00.000Z' })}\n`);
  return path;
}

function recorder(): SessionChangeRecorder {
  return new SessionChangeRecorder({
    stateDir: join(tempDir, 'state'),
    folders,
    sessionRecords: new SessionRecords(new SessionSummaryIndex(join(tempDir, 'agent'))),
  });
}

describe('session change recorder', () => {
  it('reopens one baseline and every anchored observation with retained trees', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const sessionFile = await rootRecord(repo, 'root-one', join(tempDir, 'agent'));
    await writeFile(join(repo, 'file.txt'), 'dirty baseline\n');
    const indexBefore = await readFile(join(repo, '.git', 'index'));
    const first = recorder();

    await first.ensureBaseline('root-one', repo, sessionFile);
    await first.ensureBaseline('root-one', repo, sessionFile);
    await writeFile(join(repo, 'file.txt'), 'first edit\n');
    await first.capture('root-one', { sessionId: 'root-one', messageEntryId: 'entry-1' }, { cwd: repo, sessionFilePath: sessionFile });
    await first.capture('root-one', { sessionId: 'child', messageEntryId: 'entry-2', childPath: ['nested'] }, { cwd: repo, sessionFilePath: sessionFile });
    await writeFile(join(repo, 'file.txt'), 'later working tree\n');

    const history = await recorder().read('root-one');
    expect(history).toBeDefined();
    expect(history!.scope).toHaveLength(1);
    expect(history!.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'entry-1', 'entry-2']);
    expect(history!.points.map((point) => point.id)).toEqual([1, 2, 3]);
    expect(history!.points[2].source).toMatchObject({ sessionId: 'child', childPath: ['nested'] });
    const checkoutId = history!.scope[0].id;
    const observations = history!.points.map((point) => point.observations[checkoutId]);
    expect(observations.every((observation) => observation.kind === 'available')).toBe(true);
    const trees = observations.map((observation) => (observation.kind === 'available' ? observation.tree : ''));
    expect(trees[0]).not.toBe(trees[1]);
    expect(trees[1]).toBe(trees[2]);
    expect(await git(repo, ['show', `${trees[0]}:file.txt`])).toBe('dirty baseline\n');
    expect(await git(repo, ['show', `${trees[1]}:file.txt`])).toBe('first edit\n');
    const refs = (await git(repo, ['for-each-ref', '--format=%(objectname)', 'refs/pimote/session-history/root-one/'])).trim().split('\n');
    expect(new Set(refs)).toEqual(new Set(trees));
    expect(await readFile(join(repo, '.git', 'index'))).toEqual(indexBefore);
  }, 30_000);

  it('records a child-first baseline and preserves unavailable observations', async () => {
    const repo = join(tempDir, 'repo');
    const plain = join(tempDir, 'plain');
    await initRepo(repo);
    await mkdir(plain);
    const sessionFile = join(sessionDirFor(repo, join(tempDir, 'agent')), 'not-yet-created.jsonl');
    const service = recorder();
    await service.capture('child-first', { sessionId: 'child', messageEntryId: 'child-entry' }, { cwd: repo, sessionFilePath: sessionFile });
    const childFirstHistory = await service.read('child-first');
    expect(childFirstHistory?.points.map((point) => point.source)).toEqual([null]);
    await service.ensureBaseline('child-first', repo, sessionFile);
    await writeFile(join(repo, 'file.txt'), 'after child\n');
    await service.capture('child-first', { sessionId: 'child-first', messageEntryId: 'root-entry' }, { cwd: repo, sessionFilePath: sessionFile });
    const missingRepo = join(tempDir, 'repo-missing');
    await rename(repo, missingRepo);
    try {
      await service.capture('child-first', { sessionId: 'child-first', messageEntryId: 'missing-entry' }, { cwd: repo, sessionFilePath: sessionFile });
    } finally {
      await rename(missingRepo, repo);
    }
    await service.ensureBaseline('not-git', plain);

    const history = await service.read('child-first');
    expect(history).toBeDefined();
    expect(history!.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'root-entry', 'missing-entry']);
    const id = history!.scope[0].id;
    expect(history!.points[0].observations[id].kind).toBe('available');
    expect(history!.points[1].observations[id].kind).toBe('available');
    expect(history!.points[2].observations[id]).toEqual({ kind: 'unavailable' });
    expect(await service.read('not-git')).toBeUndefined();
  }, 30_000);

  it('orders root requests and serializes linked checkouts without blocking another repository', async () => {
    const repo = join(tempDir, 'repo');
    const linked = join(tempDir, 'linked');
    const independent = join(tempDir, 'independent');
    await initRepo(repo);
    await git(repo, ['worktree', 'add', '--detach', linked, 'HEAD']);
    await initRepo(independent);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const gates = { enabled: false, held: false, linkedEntered: false };
    const service = new SessionChangeRecorder({
      stateDir: join(tempDir, 'state'),
      folders,
      sessionRecords: new SessionRecords(new SessionSummaryIndex(join(tempDir, 'agent'))),
      captureCheckout: async (checkout: Checkout) => {
        if (gates.enabled && checkout.checkoutPath === repo && !gates.held) {
          gates.held = true;
          started.resolve();
          await release.promise;
        }
        if (gates.enabled && checkout.checkoutPath === linked) {
          gates.linkedEntered = true;
        }
        return captureCheckout(checkout);
      },
    });
    for (const [id, cwd] of [
      ['a', repo],
      ['b', linked],
      ['c', independent],
    ]) {
      await service.ensureBaseline(id, cwd);
    }
    gates.enabled = true;
    const first = service.capture('a', { sessionId: 'a', messageEntryId: 'first' }, { cwd: repo });
    const requests: Array<Promise<void>> = [first];
    const timeout = new AbortController();
    try {
      await Promise.race([
        started.promise,
        delay(10_000, undefined, { signal: timeout.signal }).then(() => {
          throw new Error('capture gate did not start');
        }),
      ]);
      requests.push(
        service.capture('a', { sessionId: 'a', messageEntryId: 'second' }, { cwd: repo }),
        service.capture('b', { sessionId: 'b', messageEntryId: 'linked' }, { cwd: linked }),
      );
      await service.capture('c', { sessionId: 'c', messageEntryId: 'independent' }, { cwd: independent });
      expect(gates.linkedEntered).toBe(false);
    } finally {
      timeout.abort();
      release.resolve();
      await Promise.all(requests);
    }
    expect(gates.linkedEntered).toBe(true);
    expect((await service.read('a'))!.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'first', 'second']);
    expect((await service.read('b'))!.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'linked']);
    expect((await service.read('c'))!.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'independent']);
  }, 30_000);

  it('retries failed ref cleanup without releasing another root', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    await service.ensureBaseline('victim', repo, await rootRecord(repo, 'victim', join(tempDir, 'agent')));
    await service.ensureBaseline('survivor', repo, await rootRecord(repo, 'survivor', join(tempDir, 'agent')));
    const survivor = await service.read('survivor');
    const victim = await service.read('victim');
    expect(victim).toBeDefined();
    expect(survivor).toBeDefined();
    const saved = join(repo, '.git-suspended');
    await rename(join(repo, '.git'), saved);
    try {
      await service.delete('victim');
      expect(await service.read('victim')).toBeDefined();
    } finally {
      await rename(saved, join(repo, '.git'));
    }
    await service.delete('victim');
    expect(await service.read('victim')).toBeUndefined();
    expect(await service.read('survivor')).toEqual(survivor);
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/victim/'])).toBe('');
    const remaining = await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/survivor/']);
    expect(remaining).toContain('refs/pimote/session-history/survivor/');
  }, 30_000);

  it('keeps unusual Pi session IDs in distinct safe ref namespaces', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    for (const id of ['a..b', 'a.lock', 'a.2Eb', 'ordinary-uuid']) {
      await service.ensureBaseline(id, repo, await rootRecord(repo, id, join(tempDir, 'agent')));
      const history = await service.read(id);
      expect(history?.rootSessionId).toBe(id);
      expect(history?.points[0].observations[history.scope[0].id].kind).toBe('available');
    }
    const refs = (await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/'])).trim().split('\n');
    expect(refs).toHaveLength(4);
    expect(refs.some((ref) => ref.startsWith('refs/pimote/session-history/ordinary-uuid/'))).toBe(true);
    await service.delete('a..b');
    expect(await service.read('a..b')).toBeUndefined();
    for (const id of ['a.lock', 'a.2Eb', 'ordinary-uuid']) {
      expect(await service.read(id)).toBeDefined();
    }
    expect((await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/'])).trim().split('\n')).toHaveLength(3);
    await expect(service.read('../outside')).rejects.toThrow('Invalid root session ID');
  }, 30_000);

  it('keeps unlisted and active roots and skips cleanup after an incomplete record scan', async () => {
    const repo = join(tempDir, 'repo');
    const agentDir = join(tempDir, 'agent');
    await initRepo(repo);
    const paths = Object.fromEntries(['live', 'orphan', 'active', 'blocked'].map((name) => [name, join(repo, name)]));
    for (const path of Object.values(paths)) {
      await mkdir(path);
    }
    const service = new SessionChangeRecorder({
      stateDir: join(tempDir, 'state'),
      folders,
      sessionRecords: new SessionRecords(new SessionSummaryIndex(agentDir)),
      isActive: (id: string) => id === 'active',
    });
    const live = await rootRecord(paths.live, 'live', agentDir);
    const orphan = await rootRecord(paths.orphan, 'orphan', agentDir);
    const active = join(sessionDirFor(paths.active, agentDir), 'active.jsonl');
    const blocked = await rootRecord(paths.blocked, 'blocked', agentDir);
    await service.ensureBaseline('live', paths.live, live);
    await service.ensureBaseline('orphan', paths.orphan, orphan);
    await service.capture('active', { sessionId: 'child', messageEntryId: 'before-root-file' }, { cwd: paths.active, sessionFilePath: active });
    await service.ensureBaseline('blocked', paths.blocked, blocked);
    await rm(orphan);
    const blockedDir = sessionDirFor(paths.blocked, agentDir);
    await rm(blockedDir, { recursive: true });
    await writeFile(blockedDir, 'not a directory');

    await service.cleanupOrphans();
    for (const id of ['live', 'orphan', 'active', 'blocked']) {
      expect(await service.read(id)).toBeDefined();
    }
    await rm(blockedDir);
    await rootRecord(paths.blocked, 'blocked', agentDir);
    await service.cleanupOrphans();
    expect(await service.read('orphan')).toBeUndefined();
    for (const id of ['live', 'active', 'blocked']) {
      expect(await service.read(id)).toBeDefined();
      const refs = await git(repo, ['for-each-ref', '--format=%(refname)', `refs/pimote/session-history/${id}/`]);
      expect(refs).not.toBe('');
    }
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/orphan/'])).toBe('');
  }, 30_000);

  it('releases history only after WebSocket deletion closes and removes the record', async () => {
    const repo = join(tempDir, 'repo');
    const agentDir = join(tempDir, 'agent');
    await initRepo(repo);
    const sessionFile = await rootRecord(repo, 'victim', agentDir);
    const otherFile = await rootRecord(repo, 'other', agentDir);
    const records = new SessionRecords(new SessionSummaryIndex(agentDir));
    const service = new SessionChangeRecorder({ stateDir: join(tempDir, 'state'), folders, sessionRecords: records });
    await service.ensureBaseline('victim', repo, sessionFile);
    await service.ensureBaseline('other', repo, otherFile);
    const closeStarted = Promise.withResolvers<void>();
    const closeRelease = Promise.withResolvers<void>();
    const slot = { session: { sessionFile }, observers: new Map() };
    const state = { active: true };
    const manager = {
      getSession: (id: string) => (id === 'victim' && state.active ? slot : undefined),
      closeSession: async () => {
        closeStarted.resolve();
        await closeRelease.promise;
        state.active = false;
      },
      withSessionOperation: async (_id: string, operation: () => Promise<void>) => operation(),
    };
    const messages: Array<{ id?: string; success?: boolean }> = [];
    const socket = { readyState: 1, send: (message: string) => messages.push(JSON.parse(message)) };
    const registry = new Map();
    const handler = new WsHandler(
      repo,
      manager as never,
      records,
      socket as never,
      {} as never,
      { delete: async () => {} } as never,
      'client',
      registry,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { changeHistoryRecorder: service },
    );
    registry.set('client', handler);
    const deletion = handler.handleMessage(JSON.stringify({ type: 'delete_session', id: 'request', sessionId: 'victim', folderPath: repo }));
    try {
      await closeStarted.promise;
      expect(await service.read('victim')).toBeDefined();
      expect(await records.resolveSessionPath(repo, 'victim')).toBe(sessionFile);
    } finally {
      closeRelease.resolve();
      await deletion;
    }
    expect(messages).toContainEqual(expect.objectContaining({ id: 'request', success: true }));
    expect(await records.resolveSessionPath(repo, 'victim')).toBeUndefined();
    expect(await service.read('victim')).toBeUndefined();
    expect(await service.read('other')).toBeDefined();
  }, 30_000);

  it('reports missing Git storage as unavailable without discarding recorded trees', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    await service.ensureBaseline('storage', repo);
    const original = await service.read('storage');
    const id = original!.scope[0].id;
    const saved = join(repo, '.git-suspended');
    await rename(join(repo, '.git'), saved);
    try {
      expect((await service.read('storage'))!.points[0].observations[id]).toEqual({ kind: 'unavailable' });
    } finally {
      await rename(saved, join(repo, '.git'));
    }
    expect(await service.read('storage')).toEqual(original);
  }, 30_000);

  it('recovers a truncated final log record without replacing completed observations', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    await service.ensureBaseline('interrupted', repo);
    const baseline = await service.read('interrupted');
    await appendFile(join(tempDir, 'state', 'session-change-history', 'interrupted.jsonl'), '{"version":1,"type":"point"');
    const restarted = recorder();
    expect(await restarted.read('interrupted')).toEqual(baseline);
    await writeFile(join(repo, 'file.txt'), 'after restart\n');
    await restarted.capture('interrupted', { sessionId: 'interrupted', messageEntryId: 'after-restart' }, { cwd: repo });
    const recovered = await recorder().read('interrupted');
    expect(recovered!.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'after-restart']);
    expect(recovered!.points[0]).toEqual(baseline!.points[0]);
  }, 30_000);

  it('contains invalid runtime identity failures without escaping the state directory', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    await expect(service.ensureBaseline('../outside', repo)).resolves.toBeUndefined();
    await expect(service.capture('../outside', { sessionId: 'child', messageEntryId: 'entry' }, { cwd: repo })).resolves.toBeUndefined();
    await expect(readFile(join(tempDir, 'state', 'outside.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/'])).toBe('');
  }, 30_000);
});
