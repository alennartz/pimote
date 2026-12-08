import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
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
import { readChangeTranscript } from './transcript.js';

const execFileAsync = promisify(execFile);
const folders = { readHistoryFolder: async () => ({ kind: 'none' as const }) };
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
  it('retains a trusted child start locator for root and outside turn anchors', async () => {
    const root = join(tempDir, 'root');
    const outside = join(tempDir, 'outside');
    await initRepo(root);
    await initRepo(outside);
    const childFile = join(tempDir, 'child.jsonl');
    await writeFile(
      childFile,
      [
        { type: 'session', version: 3, id: 'child', timestamp: '2026-01-01T00:00:00.000Z', cwd: outside },
        {
          type: 'message',
          id: 'child-entry',
          parentId: null,
          timestamp: '2026-01-01T00:00:01.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'file.txt' } }],
            stopReason: 'toolUse',
            timestamp: 1,
          },
        },
        {
          type: 'message',
          id: 'turn-leaf',
          parentId: 'child-entry',
          timestamp: '2026-01-01T00:00:02.000Z',
          message: { role: 'toolResult', toolCallId: 'call-1', toolName: 'read', content: [{ type: 'text', text: 'result' }], isError: false, timestamp: 2 },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n'),
    );
    const rootContext = { cwd: root };
    const first = recorder();
    await first.ensureChildBaseline('owner', { sessionId: 'child', cwd: outside, sessionFile: childFile }, rootContext);
    const endSource = { sessionId: 'child', messageEntryId: 'child-entry', turnEndEntryId: 'turn-leaf' };
    await recorder().capture('owner', endSource, rootContext);

    const restarted = recorder();
    const target = await restarted.resolveChildHistory('owner', 'child');
    expect(target?.historyId).not.toBe('root');
    for (const historyId of ['root', target!.historyId]) {
      const history = (await restarted.read('owner', historyId))!;
      expect(history.points[1].source).toMatchObject({ sessionId: 'child', sessionFile: childFile, messageEntryId: 'child-entry', turnEndEntryId: 'turn-leaf' });
      expect(await readChangeTranscript(history, 2, {})).toMatchObject({ kind: 'available', sessionId: 'child', entryId: 'child-entry' });
    }
    await restarted.capture('owner', { sessionId: 'other-child', messageEntryId: 'missing' }, rootContext);
    expect((await restarted.read('owner'))!.points.at(-1)!.source).not.toHaveProperty('sessionFile');
  }, 30_000);

  it('isolates retained ref updates and removal from checkout hooks', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const marker = join(tempDir, 'reference-hook-ran');
    const hook = join(repo, '.git', 'hooks', 'reference-transaction');
    await writeFile(hook, `#!/bin/sh\nprintf ran > '${marker}'\nexit 1\n`);
    await chmod(hook, 0o755);
    const indexBefore = await readFile(join(repo, '.git', 'index'));
    const service = recorder();

    await service.ensureBaseline('hook-owner', repo);
    const baseline = await service.read('hook-owner');
    expect(baseline?.points[0].observations[baseline.scope[0].id].kind).toBe('available');
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/hook-owner/'])).not.toBe('');
    await service.delete('hook-owner');
    expect(await service.read('hook-owner')).toBeUndefined();
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/hook-owner/'])).toBe('');
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(repo, '.git', 'index'))).toEqual(indexBefore);

    await expect(git(repo, ['update-ref', 'refs/heads/user-operation', 'HEAD'])).rejects.toThrow();
    expect(await readFile(marker, 'utf8')).toBe('ran');
  }, 30_000);

  it('reopens one baseline and every anchored observation with retained trees', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const sessionFile = await rootRecord(repo, 'root-one', join(tempDir, 'agent'));
    await writeFile(join(repo, 'file.txt'), 'dirty baseline\n');
    const indexBefore = await readFile(join(repo, '.git', 'index'));
    const first = recorder();

    await first.ensureBaseline('root-one', repo, sessionFile);
    await first.ensureBaseline('root-one', repo, sessionFile);
    const baselineSnapshot = await first.read('root-one');
    await writeFile(join(repo, 'file.txt'), 'first edit\n');
    const rootTurn = { sessionId: 'root-one', messageEntryId: 'entry-1', turnEndEntryId: 'root-leaf' };
    await first.capture('root-one', rootTurn, { cwd: repo, sessionFilePath: sessionFile });
    await first.capture('root-one', { sessionId: 'child', messageEntryId: 'entry-2', childPath: ['nested'] }, { cwd: repo, sessionFilePath: sessionFile });
    expect(baselineSnapshot!.points).toHaveLength(1);
    await writeFile(join(repo, 'file.txt'), 'later working tree\n');

    const history = await recorder().read('root-one');
    expect(history).toBeDefined();
    expect(history!.scope).toHaveLength(1);
    expect(history!.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'entry-1', 'entry-2']);
    expect(history!.points.map((point) => point.id)).toEqual([1, 2, 3]);
    expect(history!.points[1].source).toMatchObject({ turnEndEntryId: 'root-leaf' });
    expect(history!.points[2].source).toMatchObject({ sessionId: 'child', childPath: ['nested'] });
    expect(history!.points[2].source).not.toHaveProperty('turnEndEntryId');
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

  it('shares an outside checkout timeline across children and preserves its baseline after restart', async () => {
    const root = join(tempDir, 'root');
    const outside = join(tempDir, 'outside');
    const member = join(tempDir, 'member');
    const alias = join(tempDir, 'outside-alias');
    const detached = join(root, 'detached-member');
    const memberLink = join(root, 'member-link');
    const nested = join(root, 'nested-repo');
    await initRepo(root);
    await initRepo(outside);
    await initRepo(member);
    await initRepo(nested);
    await symlink(outside, alias);
    await symlink(member, memberLink);
    await git(outside, ['worktree', 'add', '--detach', detached, 'HEAD']);
    const rootFile = await rootRecord(root, 'owner', join(tempDir, 'agent'));
    const context = { cwd: root, sessionFilePath: rootFile };
    const baselineStarted = Promise.withResolvers<void>();
    const releaseBaseline = Promise.withResolvers<void>();
    const gateStarted = Promise.withResolvers<void>();
    const releaseGate = Promise.withResolvers<void>();
    const gate = { baselineHeld: false, enabled: false, held: false };
    const service = new SessionChangeRecorder({
      stateDir: join(tempDir, 'state'),
      sessionRecords: new SessionRecords(new SessionSummaryIndex(join(tempDir, 'agent'))),
      captureCheckout: async (checkout: Checkout) => {
        if (!gate.baselineHeld && checkout.checkoutPath === outside) {
          gate.baselineHeld = true;
          baselineStarted.resolve();
          await releaseBaseline.promise;
        }
        if (gate.enabled && !gate.held && checkout.checkoutPath === outside) {
          gate.held = true;
          gateStarted.resolve();
          await releaseGate.promise;
        }
        return captureCheckout(checkout);
      },
      folders: {
        readHistoryFolder: async () => ({
          kind: 'found',
          value: {
            path: root,
            members: [
              { name: 'member-link', path: member, nature: 'code', representation: 'symlink' },
              { name: 'detached-member', path: outside, nature: 'code', representation: 'worktree', worktreePath: detached },
            ],
          } as never,
        }),
      },
    });
    await writeFile(join(outside, 'file.txt'), 'outside baseline\n');
    const starting = service.ensureChildBaseline('owner', { sessionId: 'child-a', cwd: alias, childPath: ['a'] }, context);
    const firstEdit = starting.then(() => writeFile(join(outside, 'file.txt'), 'after baseline\n'));
    const startingChildren: Array<Promise<void>> = [firstEdit];
    const baselineTimeout = new AbortController();
    try {
      await Promise.race([
        baselineStarted.promise,
        delay(10_000, undefined, { signal: baselineTimeout.signal }).then(() => {
          throw new Error('outside baseline gate did not start');
        }),
      ]);
      expect(await readFile(join(outside, 'file.txt'), 'utf8')).toBe('outside baseline\n');
      startingChildren.push(service.ensureChildBaseline('owner', { sessionId: 'concurrent-child', cwd: outside }, context));
    } finally {
      baselineTimeout.abort();
      releaseBaseline.resolve();
      await Promise.all(startingChildren);
    }
    const logPath = join(tempDir, 'state', 'session-change-history', 'owner.jsonl');
    const records = (await readFile(logPath, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    const oldMemberId = createHash('sha256').update(member).digest('hex');
    const storedMember = records[0].scope.find((checkout: Checkout) => checkout.label === 'member-link');
    const rootPoint = records.find((record) => record.type === 'point' && record.historyId === 'root');
    rootPoint.point.observations[oldMemberId] = rootPoint.point.observations[storedMember.id];
    delete rootPoint.point.observations[storedMember.id];
    storedMember.id = oldMemberId;
    delete rootPoint.historyId;
    await writeFile(logPath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
    const rootBaseline = await service.read('owner');
    await service.ensureChildBaseline('owner', { sessionId: 'root-child', cwd: root }, context);
    await service.ensureChildBaseline('owner', { sessionId: 'member-child', cwd: memberLink }, context);
    await service.ensureChildBaseline('owner', { sessionId: 'detached-child', cwd: detached }, context);
    expect(await service.resolveChildHistory('owner', 'root-child')).toEqual({ historyId: 'root', checkoutId: rootBaseline!.scope[0].id });
    expect(await service.resolveChildHistory('owner', 'member-child')).toEqual({
      historyId: 'root',
      checkoutId: oldMemberId,
    });
    expect(await service.resolveChildHistory('owner', 'detached-child')).toEqual({
      historyId: 'root',
      checkoutId: rootBaseline!.scope.find((checkout) => checkout.label === 'detached-member')!.id,
    });
    const childA = await service.resolveChildHistory('owner', 'child-a');
    expect(childA).toBeDefined();
    expect(await service.resolveChildHistory('owner', 'concurrent-child')).toEqual(childA);
    expect(childA!.historyId).not.toBe('root');
    expect((await service.listHistories('owner')).map((item) => item.id).sort()).toEqual(['root', childA!.historyId].sort());
    await service.ensureChildBaseline('owner', { sessionId: 'nested-child', cwd: nested }, context);
    const nestedTarget = await service.resolveChildHistory('owner', 'nested-child');
    expect(nestedTarget?.historyId).not.toBe('root');
    expect(nestedTarget?.historyId).not.toBe(childA!.historyId);
    const baseline = await service.read('owner', childA!.historyId);
    expect(baseline?.points.map((point) => point.source)).toEqual([null]);
    const observation = baseline!.points[0].observations[childA!.checkoutId];
    expect(observation.kind).toBe('available');
    if (observation.kind !== 'available') {
      throw new Error('outside baseline unavailable');
    }
    expect(await git(outside, ['show', `${observation.tree}:file.txt`])).toBe('outside baseline\n');

    await writeFile(join(root, 'file.txt'), 'root changed\n');
    await writeFile(join(outside, 'file.txt'), 'outside changed\n');
    await service.capture('owner', { sessionId: 'child-a', messageEntryId: 'a-end', cwd: alias, childPath: ['a'] }, context);
    await service.ensureChildBaseline('owner', { sessionId: 'child-b', cwd: outside, childPath: ['b'] }, context);
    const childB = await service.resolveChildHistory('owner', 'child-b');
    expect(childB).toEqual(childA);
    await service.capture('owner', { sessionId: 'child-b', messageEntryId: 'b-end', childPath: ['b'] }, context);
    gate.enabled = true;
    const firstQueued = service.capture('owner', { sessionId: 'child-a', messageEntryId: 'queued-a', cwd: alias }, context);
    const queued: Array<Promise<void>> = [firstQueued];
    const timeout = new AbortController();
    try {
      await Promise.race([
        gateStarted.promise,
        delay(10_000, undefined, { signal: timeout.signal }).then(() => {
          throw new Error('outside capture gate did not start');
        }),
      ]);
      queued.push(service.capture('owner', { sessionId: 'child-b', messageEntryId: 'queued-b', cwd: outside }, context));
    } finally {
      timeout.abort();
      releaseGate.resolve();
      await Promise.all(queued);
    }
    const rootStorage = join(root, '.git');
    const suspendedRootStorage = join(root, '.git-suspended');
    await rename(rootStorage, suspendedRootStorage);
    try {
      await service.capture('owner', { sessionId: 'child-a', messageEntryId: 'root-unavailable', cwd: alias }, context);
    } finally {
      await rename(suspendedRootStorage, rootStorage);
    }
    const missingOutside = join(tempDir, 'outside-missing');
    await rename(outside, missingOutside);
    try {
      await service.capture('owner', { sessionId: 'child-a', messageEntryId: 'outside-unavailable', cwd: alias }, context);
    } finally {
      await rename(missingOutside, outside);
    }

    const restarted = recorder();
    const summaries = await restarted.listHistories('owner');
    expect(summaries.map((item) => item.id).sort()).toEqual(['root', childA!.historyId, nestedTarget!.historyId].sort());
    expect(JSON.stringify(summaries)).not.toContain(tempDir);
    expect(await restarted.resolveChildHistory('owner', 'child-a')).toEqual(childA);
    expect(await restarted.resolveChildHistory('owner', 'child-b')).toEqual(childA);
    expect(await restarted.resolveChildHistory('other-owner', 'child-a')).toBeUndefined();
    expect(await restarted.read('other-owner', childA!.historyId)).toBeUndefined();
    expect(await restarted.read('owner', '../../outside')).toBeUndefined();
    const rootHistory = await restarted.read('owner');
    const outsideHistory = await restarted.read('owner', childA!.historyId);
    expect(rootHistory?.scope).toHaveLength(3);
    expect(rootHistory?.scope.map((checkout) => checkout.id)).not.toContain(childA!.checkoutId);
    const anchors = [null, 'a-end', 'b-end', 'queued-a', 'queued-b', 'root-unavailable', 'outside-unavailable'];
    expect(rootHistory?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual(anchors);
    expect(outsideHistory?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual(anchors);
    expect(rootHistory!.points[5].observations[rootHistory!.scope[0].id].kind).toBe('unavailable');
    expect(outsideHistory!.points[5].observations[childA!.checkoutId].kind).toBe('available');
    expect(rootHistory!.points[6].observations[rootHistory!.scope[0].id].kind).toBe('available');
    expect(outsideHistory!.points[6].observations[childA!.checkoutId].kind).toBe('unavailable');
    expect(outsideHistory?.points[0]).toEqual(baseline!.points[0]);
  }, 30_000);

  it('defers unknown root-scope classification but continues recorded outside histories', async () => {
    const root = join(tempDir, 'root');
    const plain = join(tempDir, 'plain');
    const outside = join(tempDir, 'outside');
    await initRepo(root);
    await initRepo(outside);
    await mkdir(plain);
    const registry = { fail: true };
    const service = new SessionChangeRecorder({
      stateDir: join(tempDir, 'state'),
      folders: {
        readHistoryFolder: async () => (registry.fail ? { kind: 'unavailable' as const } : { kind: 'none' as const }),
      },
      sessionRecords: new SessionRecords(new SessionSummaryIndex(join(tempDir, 'agent'))),
    });
    const source = { sessionId: 'child', cwd: root, childPath: ['child'] };
    await service.ensureChildBaseline('owner', source, { cwd: root });
    expect(await service.listHistories('owner')).toEqual([]);
    expect(await service.resolveChildHistory('owner', 'child')).toBeUndefined();
    registry.fail = false;
    await service.ensureChildBaseline('owner', source, { cwd: root });
    const route = await service.resolveChildHistory('owner', 'child');
    expect(route?.historyId).toBe('root');
    expect((await service.listHistories('owner')).map((item) => item.id)).toEqual(['root']);
    expect((await service.read('owner'))?.points.map((point) => point.source)).toEqual([null]);

    await service.ensureChildBaseline('non-git', { sessionId: 'outside-child', cwd: outside }, { cwd: plain });
    const outsideRoute = await service.resolveChildHistory('non-git', 'outside-child');
    expect(outsideRoute?.historyId).not.toBe('root');
    registry.fail = true;
    await service.capture('non-git', { sessionId: 'outside-child', messageEntryId: 'after-failure', cwd: outside }, { cwd: plain });
    expect((await service.read('non-git', outsideRoute!.historyId))?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'after-failure']);
    expect(await service.read('non-git')).toBeUndefined();

    registry.fail = false;
    await service.capture('owner', { sessionId: 'unknown-cwd', messageEntryId: 'root-only' }, { cwd: root });
    await service.ensureChildBaseline('owner', { sessionId: 'plain-child', cwd: plain }, { cwd: root });
    await service.capture('owner', { sessionId: 'plain-child', cwd: plain, messageEntryId: 'plain-end' }, { cwd: root });
    expect((await service.listHistories('owner')).map((item) => item.id)).toEqual(['root']);
    expect(await service.resolveChildHistory('owner', 'plain-child')).toBeUndefined();
    expect((await service.read('owner'))?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'root-only', 'plain-end']);

    const endOnlyFile = await rootRecord(plain, 'end-only', join(tempDir, 'agent'));
    await service.capture('end-only', { sessionId: 'child-at-end', messageEntryId: 'first-end', cwd: outside }, { cwd: plain, sessionFilePath: endOnlyFile });
    const endOnlyRoute = await service.resolveChildHistory('end-only', 'child-at-end');
    expect((await service.read('end-only', endOnlyRoute!.historyId))?.points.map((point) => point.source)).toEqual([null]);
    expect(await service.read('end-only')).toBeUndefined();
    await rm(endOnlyFile);
    await service.cleanupOrphans();
    expect(await service.listHistories('end-only')).toEqual([]);
    expect(await git(outside, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/end-only/'])).toBe('');
    expect(await service.read('non-git', outsideRoute!.historyId)).toBeDefined();
    await initRepo(plain);
    await service.capture('non-git', { sessionId: 'non-git', messageEntryId: 'root-first' }, { cwd: plain });
    expect((await service.read('non-git'))?.points.map((point) => point.source)).toEqual([null]);
    expect((await service.listHistories('non-git')).map((item) => item.id).sort()).toEqual(['root', outsideRoute!.historyId].sort());
  }, 30_000);

  it('does not mistake a missing root directory for a confirmed non-Git root', async () => {
    const missingRoot = join(tempDir, 'root');
    const outside = join(tempDir, 'outside');
    await initRepo(outside);
    const service = recorder();
    const source = { sessionId: 'child', cwd: outside };
    await service.ensureChildBaseline('owner', source, { cwd: missingRoot });
    expect(await service.listHistories('owner')).toEqual([]);
    await mkdir(missingRoot);
    await service.ensureChildBaseline('owner', source, { cwd: missingRoot });
    const target = await service.resolveChildHistory('owner', 'child');
    expect(target?.historyId).not.toBe('root');
    expect((await service.read('owner', target!.historyId))?.points.map((point) => point.source)).toEqual([null]);
    expect(await service.read('owner')).toBeUndefined();
  }, 30_000);

  it('retries root deletion after a checkout at the same path was replaced', async () => {
    const root = join(tempDir, 'root');
    const oldCheckout = join(tempDir, 'old-checkout');
    const newCheckout = join(tempDir, 'new-checkout');
    await initRepo(root);
    const ownerFile = await rootRecord(root, 'owner', join(tempDir, 'agent'));
    const service = recorder();
    await service.ensureBaseline('owner', root, ownerFile);
    const original = await service.read('owner');
    await rename(root, oldCheckout);
    await initRepo(root);
    await service.ensureChildBaseline('owner', { sessionId: 'child', cwd: root }, { cwd: root, sessionFilePath: ownerFile });
    const target = await service.resolveChildHistory('owner', 'child');
    expect(target?.historyId).not.toBe('root');
    expect(target?.checkoutId).not.toBe(original?.scope[0].id);
    await service.ensureBaseline('survivor', root, await rootRecord(root, 'survivor', join(tempDir, 'agent')));
    await rm(ownerFile);

    await service.delete('owner');
    expect(await service.read('owner')).toBeDefined();
    expect(await git(root, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/owner/'])).toBe('');
    expect(await git(root, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/survivor/'])).not.toBe('');
    await rename(root, newCheckout);
    await rename(oldCheckout, root);
    const restarted = recorder();
    await restarted.delete('owner');
    expect(await restarted.read('owner')).toBeUndefined();
    expect(await restarted.listHistories('owner')).toEqual([]);
    expect(await git(root, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/owner/'])).toBe('');
    expect(await git(newCheckout, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/survivor/'])).not.toBe('');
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
    expect(await service.read('../outside')).toBeUndefined();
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

  it('keeps nonstandard root identities distinct and contained during recording and deletion', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    const ids = ['../outside', 'import:42', 'import%3A42', 'a..b', '\ud800', '\ufffd'];
    for (const id of ids) {
      await service.ensureBaseline(id, repo);
    }
    const restarted = recorder();
    for (const id of ids) {
      expect((await restarted.read(id))?.rootSessionId).toBe(id);
    }
    await expect(readFile(join(tempDir, 'state', 'outside.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/'])).trim().split('\n')).toHaveLength(ids.length);
    await restarted.delete('import:42');
    expect(await restarted.read('import:42')).toBeUndefined();
    for (const id of ids.filter((item) => item !== 'import:42')) {
      expect((await restarted.read(id))?.rootSessionId).toBe(id);
    }
    expect((await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/'])).trim().split('\n')).toHaveLength(ids.length - 1);
  }, 30_000);

  it('preserves an invalid scope while cleaning unrelated confirmed orphans', async () => {
    const repo = join(tempDir, 'repo');
    const agentDir = join(tempDir, 'agent');
    await initRepo(repo);
    const orphanFile = await rootRecord(repo, 'orphan', agentDir);
    const liveFile = await rootRecord(repo, 'live', agentDir);
    const service = recorder();
    await service.ensureBaseline('orphan', repo, orphanFile);
    await service.ensureBaseline('live', repo, liveFile);
    await rm(orphanFile);
    const malformed = join(tempDir, 'state', 'session-change-history', 'bad.jsonl');
    await writeFile(malformed, '{"version":1');

    await recorder().cleanupOrphans();
    expect(await readFile(malformed, 'utf8')).toBe('{"version":1');
    expect(await service.read('orphan')).toBeUndefined();
    expect(await service.read('live')).toBeDefined();
  }, 30_000);

  it('refuses an overlength root identity without writing history or interrupting capture', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    const id = `import:${'x'.repeat(300)}`;
    await expect(service.ensureBaseline(id, repo)).resolves.toBeUndefined();
    await expect(service.capture(id, { sessionId: id, messageEntryId: 'entry' }, { cwd: repo })).resolves.toBeUndefined();
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/pimote/session-history/'])).toBe('');
    await service.ensureBaseline('ordinary', repo);
    expect((await service.read('ordinary'))?.rootSessionId).toBe('ordinary');
  }, 30_000);

  it('finds orphaned histories with nonstandard root identities', async () => {
    const repo = join(tempDir, 'repo');
    const agentDir = join(tempDir, 'agent');
    await initRepo(repo);
    const orphanFile = await rootRecord(repo, 'import:42', agentDir);
    const liveFile = await rootRecord(repo, 'import%3A42', agentDir);
    const service = recorder();
    await service.ensureBaseline('import:42', repo, orphanFile);
    await service.ensureBaseline('import%3A42', repo, liveFile);
    await rm(orphanFile);
    await recorder().cleanupOrphans();
    expect(await service.read('import:42')).toBeUndefined();
    expect((await service.read('import%3A42'))?.rootSessionId).toBe('import%3A42');
  }, 30_000);
});
