import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fstatSync } from 'node:fs';
import { appendFile, chmod, mkdir, mkdtemp, open, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationRecords } from '../conversation-records.js';
import { ConversationSummaryIndex, sessionDirFor } from '../conversation-summaries.js';
import { WsHandler } from '../ws-handler.js';
import { HistoryLog, rootRefComponent } from './log.js';
import { ConversationChangeRecorder } from './recorder.js';
import { captureCheckout, discoverCheckouts } from './git.js';
import type { Checkout } from './git.js';
import { readChangeTranscript } from './transcript.js';

const execFileAsync = promisify(execFile);
const workspaces = { readHistoryWorkspace: async () => ({ kind: 'none' as const }) };
let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(process.env.PIMOTE_HISTORY_TEST_TMPDIR ?? tmpdir(), 'pimote-history-recorder-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function git(cwd: string, args: Array<string>): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout;
}

function refPrefix(id: string): string {
  return `refs/pimote/conversation-history-v2/${rootRefComponent(id)}/trees/`;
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

function recorder(): ConversationChangeRecorder {
  return new ConversationChangeRecorder({
    stateDir: join(tempDir, 'state'),
    workspaces,
    conversationRecords: new ConversationRecords(new ConversationSummaryIndex(join(tempDir, 'agent'))),
  });
}

describe('conversation change recorder', () => {
  it('serves recorded branch counts while a new snapshot is pending and recovers counts for legacy snapshots', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    await writeFile(join(repo, 'move.txt'), 'moving\n');
    await writeFile(join(repo, 'delete.txt'), 'deleted\n');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let hold = false;
    const service = new ConversationChangeRecorder({
      stateDir: join(tempDir, 'state'),
      workspaces,
      conversationRecords: { listConversationRecords: async () => [] },
      captureCheckout: async (checkout) => {
        if (hold) {
          started.resolve();
          await release.promise;
        }
        return captureCheckout(checkout);
      },
    });
    await service.ensureBaseline('owner', repo);
    await rename(join(repo, 'move.txt'), join(repo, 'renamed.txt'));
    await rm(join(repo, 'delete.txt'));
    await writeFile(join(repo, 'file.txt'), Buffer.alloc(10 * 1024 * 1024 + 1));
    await writeFile(join(repo, 'added.bin'), Buffer.from([0, 1]));
    hold = true;
    const capturing = service.capture('owner', { conversationId: 'owner', messageEntryId: 'edit' }, { cwd: repo });
    await started.promise;
    try {
      expect((await service.branchPreview('owner'))?.repositories[0].counts).toEqual({ addedFiles: 0, modifiedFiles: 0, deletedFiles: 0, renamedFiles: 0, unknownContents: false });
    } finally {
      release.resolve();
      await capturing;
    }
    const expected = { historyId: 'root', repositories: [{ label: '.', counts: { addedFiles: 1, modifiedFiles: 1, deletedFiles: 1, renamedFiles: 1, unknownContents: true } }] };
    expect(await recorder().branchPreview('owner')).toEqual(expected);
    const path = new HistoryLog(join(tempDir, 'state')).path('owner');
    const legacy = (await readFile(path, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => {
        const record = JSON.parse(line);
        if (record.point) {
          delete record.point.branchCounts;
        }
        return JSON.stringify(record);
      });
    await writeFile(path, `${legacy.join('\n')}\n`);
    expect(await service.branchPreview('owner')).toEqual(expected);
    expect(await service.branchPreview('missing')).toBeNull();
    expect(await service.branchPreview('owner', 'missing')).toBeNull();
  }, 30_000);

  it('bounds file previews but totals every recorded change, ignoring later workspace edits', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    await service.ensureBaseline('owner', repo);
    for (let i = 0; i < 12; i++) {
      await writeFile(join(repo, `new-${i}.txt`), 'one\ntwo\n');
    }
    await rm(join(repo, 'file.txt'));
    await service.capture('owner', { conversationId: 'owner', messageEntryId: 'edit' }, { cwd: repo });
    await writeFile(join(repo, 'file.txt'), 'restored\n');
    const preview = await service.branchPreview('owner', undefined, true);
    expect(preview?.repositories[0]).toMatchObject({
      branch: 'main',
      counts: { addedFiles: 12, deletedFiles: 1 },
      details: { addedLines: 24, removedLines: 1, unknownLines: false },
    });
    expect(preview?.repositories[0].details?.files).toHaveLength(6);
  }, 30_000);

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
    await first.ensureChildBaseline('owner', { conversationId: 'child', cwd: outside, sessionFile: childFile }, rootContext);
    const endSource = { conversationId: 'child', messageEntryId: 'child-entry', turnEndEntryId: 'turn-leaf' };
    await writeFile(join(root, 'file.txt'), 'root edit\n');
    await writeFile(join(outside, 'file.txt'), 'child edit\n');
    await recorder().capture('owner', endSource, rootContext);

    const restarted = recorder();
    const target = await restarted.resolveChildHistory('owner', 'child');
    expect(target?.historyId).not.toBe('root');
    for (const historyId of ['root', target!.historyId]) {
      const history = (await restarted.read('owner', historyId))!;
      expect(history.points[1].source).toMatchObject({ conversationId: 'child', sessionFile: childFile, messageEntryId: 'child-entry', turnEndEntryId: 'turn-leaf' });
      expect(await readChangeTranscript(history, 2, {})).toMatchObject({ kind: 'available', conversationId: 'child', entryId: 'child-entry' });
    }
    await writeFile(join(root, 'file.txt'), 'later root edit\n');
    await restarted.capture('owner', { conversationId: 'other-child', messageEntryId: 'missing' }, rootContext);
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
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix('hook-owner')])).not.toBe('');
    await service.delete('hook-owner');
    expect(await service.read('hook-owner')).toBeUndefined();
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix('hook-owner')])).toBe('');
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
    const rootTurn = { conversationId: 'root-one', messageEntryId: 'entry-1', turnEndEntryId: 'root-leaf' };
    await first.capture('root-one', rootTurn, { cwd: repo, sessionFilePath: sessionFile });
    await first.capture('root-one', { conversationId: 'root-one', messageEntryId: 'unchanged' }, { cwd: repo, sessionFilePath: sessionFile });
    await writeFile(join(repo, 'file.txt'), 'child edit\n');
    await first.capture('root-one', { conversationId: 'child', messageEntryId: 'entry-2', childPath: ['nested'] }, { cwd: repo, sessionFilePath: sessionFile });
    expect(baselineSnapshot!.points).toHaveLength(1);
    await writeFile(join(repo, 'file.txt'), 'later working tree\n');

    const history = await recorder().read('root-one');
    expect(history).toBeDefined();
    expect(history!.scope).toHaveLength(1);
    expect(history!.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'entry-1', 'entry-2']);
    expect(history!.points.map((point) => point.id)).toEqual([1, 2, 3]);
    expect(history!.points[1].source).toMatchObject({ turnEndEntryId: 'root-leaf' });
    expect(history!.points[2].source).toMatchObject({ conversationId: 'child', childPath: ['nested'] });
    expect(history!.points[2].source).not.toHaveProperty('turnEndEntryId');
    const checkoutId = history!.scope[0].id;
    const observations = history!.points.map((point) => point.observations[checkoutId]);
    expect(observations.every((observation) => observation.kind === 'available')).toBe(true);
    const trees = observations.map((observation) => (observation.kind === 'available' ? observation.tree : ''));
    expect(trees[0]).not.toBe(trees[1]);
    expect(await git(repo, ['show', `${trees[0]}:file.txt`])).toBe('dirty baseline\n');
    expect(await git(repo, ['show', `${trees[1]}:file.txt`])).toBe('first edit\n');
    expect(await git(repo, ['show', `${trees[2]}:file.txt`])).toBe('child edit\n');
    const refs = (await git(repo, ['for-each-ref', '--format=%(objectname)', refPrefix('root-one')])).trim().split('\n');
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
    const service = new ConversationChangeRecorder({
      stateDir: join(tempDir, 'state'),
      conversationRecords: new ConversationRecords(new ConversationSummaryIndex(join(tempDir, 'agent'))),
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
      workspaces: {
        readHistoryWorkspace: async () => ({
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
    const starting = service.ensureChildBaseline('owner', { conversationId: 'child-a', cwd: alias, childPath: ['a'] }, context);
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
      startingChildren.push(service.ensureChildBaseline('owner', { conversationId: 'concurrent-child', cwd: outside }, context));
    } finally {
      baselineTimeout.abort();
      releaseBaseline.resolve();
      await Promise.all(startingChildren);
    }
    const logPath = new HistoryLog(join(tempDir, 'state')).path('owner');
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
    await service.ensureChildBaseline('owner', { conversationId: 'root-child', cwd: root }, context);
    await service.ensureChildBaseline('owner', { conversationId: 'member-child', cwd: memberLink }, context);
    await service.ensureChildBaseline('owner', { conversationId: 'detached-child', cwd: detached }, context);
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
    const allCheckouts = rootBaseline!.scope.map(({ id }) => id);
    expect(await service.branchPreview('owner', 'root-child')).toMatchObject({ historyId: 'root', repoIds: allCheckouts, repositories: [{ label: '.' }] });
    expect(await service.branchPreview('owner', 'member-child')).toMatchObject({ historyId: 'root', repoIds: [oldMemberId], repositories: [{ label: 'member-link' }] });
    expect(await service.branchPreview('owner', 'child-a')).toMatchObject({ historyId: childA!.historyId, repoIds: [childA!.checkoutId], repositories: [{ label: 'outside' }] });
    expect(childA!.historyId).not.toBe('root');
    expect((await service.listHistories('owner')).map((item) => item.id).sort()).toEqual(['root', childA!.historyId].sort());
    await service.ensureChildBaseline('owner', { conversationId: 'nested-child', cwd: nested }, context);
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
    await service.capture('owner', { conversationId: 'child-a', messageEntryId: 'a-end', cwd: alias, childPath: ['a'] }, context);
    await service.ensureChildBaseline('owner', { conversationId: 'child-b', cwd: outside, childPath: ['b'] }, context);
    const childB = await service.resolveChildHistory('owner', 'child-b');
    expect(childB).toEqual(childA);
    await service.capture('owner', { conversationId: 'child-b', messageEntryId: 'b-end', childPath: ['b'] }, context);
    gate.enabled = true;
    const firstQueued = service.capture('owner', { conversationId: 'child-a', messageEntryId: 'queued-a', cwd: alias }, context);
    const queued: Array<Promise<void>> = [firstQueued];
    const timeout = new AbortController();
    try {
      await Promise.race([
        gateStarted.promise,
        delay(10_000, undefined, { signal: timeout.signal }).then(() => {
          throw new Error('outside capture gate did not start');
        }),
      ]);
      queued.push(service.capture('owner', { conversationId: 'child-b', messageEntryId: 'queued-b', cwd: outside }, context));
    } finally {
      timeout.abort();
      releaseGate.resolve();
      await Promise.all(queued);
    }
    await writeFile(join(member, 'file.txt'), 'pending hub member edit\n');
    await writeFile(join(outside, 'file.txt'), 'outside advances independently\n');
    const rootStorage = join(root, '.git');
    const suspendedRootStorage = join(root, '.git-suspended');
    await rename(rootStorage, suspendedRootStorage);
    try {
      await service.capture('owner', { conversationId: 'child-a', messageEntryId: 'root-unavailable', cwd: alias }, context);
    } finally {
      await rename(suspendedRootStorage, rootStorage);
    }
    const missingOutside = join(tempDir, 'outside-missing');
    await rename(outside, missingOutside);
    try {
      await service.capture('owner', { conversationId: 'child-a', messageEntryId: 'outside-unavailable', cwd: alias }, context);
    } finally {
      await rename(missingOutside, outside);
    }
    await service.capture('owner', { conversationId: 'child-a', messageEntryId: 'recovered', cwd: alias }, context);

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
    expect(rootHistory?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'a-end', 'recovered']);
    expect(rootHistory?.points.every((point) => Object.values(point.observations).every((entry) => entry.kind === 'available'))).toBe(true);
    expect(outsideHistory?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'a-end', 'root-unavailable']);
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
    const service = new ConversationChangeRecorder({
      stateDir: join(tempDir, 'state'),
      workspaces: {
        readHistoryWorkspace: async () => (registry.fail ? { kind: 'unavailable' as const } : { kind: 'none' as const }),
      },
      conversationRecords: new ConversationRecords(new ConversationSummaryIndex(join(tempDir, 'agent'))),
    });
    const source = { conversationId: 'child', cwd: root, childPath: ['child'] };
    await service.ensureChildBaseline('owner', source, { cwd: root });
    expect(await service.listHistories('owner')).toEqual([]);
    expect(await service.resolveChildHistory('owner', 'child')).toBeUndefined();
    registry.fail = false;
    await service.ensureChildBaseline('owner', source, { cwd: root });
    const route = await service.resolveChildHistory('owner', 'child');
    expect(route?.historyId).toBe('root');
    expect((await service.listHistories('owner')).map((item) => item.id)).toEqual(['root']);
    expect((await service.read('owner'))?.points.map((point) => point.source)).toEqual([null]);

    await service.ensureChildBaseline('non-git', { conversationId: 'outside-child', cwd: outside }, { cwd: plain });
    const outsideRoute = await service.resolveChildHistory('non-git', 'outside-child');
    expect(outsideRoute?.historyId).not.toBe('root');
    registry.fail = true;
    await writeFile(join(outside, 'file.txt'), 'outside changed\n');
    await service.capture('non-git', { conversationId: 'outside-child', messageEntryId: 'after-failure', cwd: outside }, { cwd: plain });
    expect((await service.read('non-git', outsideRoute!.historyId))?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'after-failure']);
    expect(await service.read('non-git')).toBeUndefined();

    registry.fail = false;
    await writeFile(join(root, 'file.txt'), 'root changed\n');
    await service.capture('owner', { conversationId: 'unknown-cwd', messageEntryId: 'root-only' }, { cwd: root });
    await service.ensureChildBaseline('owner', { conversationId: 'plain-child', cwd: plain }, { cwd: root });
    await writeFile(join(root, 'file.txt'), 'root changed again\n');
    await service.capture('owner', { conversationId: 'plain-child', cwd: plain, messageEntryId: 'plain-end' }, { cwd: root });
    expect((await service.listHistories('owner')).map((item) => item.id)).toEqual(['root']);
    expect(await service.resolveChildHistory('owner', 'plain-child')).toBeUndefined();
    expect((await service.read('owner'))?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'root-only', 'plain-end']);

    const endOnlyFile = await rootRecord(plain, 'end-only', join(tempDir, 'agent'));
    await service.capture('end-only', { conversationId: 'child-at-end', messageEntryId: 'first-end', cwd: outside }, { cwd: plain, sessionFilePath: endOnlyFile });
    const endOnlyRoute = await service.resolveChildHistory('end-only', 'child-at-end');
    expect((await service.read('end-only', endOnlyRoute!.historyId))?.points.map((point) => point.source?.messageEntryId)).toEqual(['first-end']);
    expect(await service.read('end-only')).toBeUndefined();
    await rm(endOnlyFile);
    await service.cleanupOrphans();
    expect(await service.listHistories('end-only')).toEqual([]);
    expect(await git(outside, ['for-each-ref', '--format=%(refname)', refPrefix('end-only')])).toBe('');
    expect(await service.read('non-git', outsideRoute!.historyId)).toBeDefined();
    await initRepo(plain);
    await service.capture('non-git', { conversationId: 'non-git', messageEntryId: 'root-first' }, { cwd: plain });
    expect((await service.read('non-git'))?.points.map((point) => point.source?.messageEntryId)).toEqual(['root-first']);
    expect((await service.listHistories('non-git')).map((item) => item.id).sort()).toEqual(['root', outsideRoute!.historyId].sort());
  }, 30_000);

  it('does not mistake a missing root directory for a confirmed non-Git root', async () => {
    const missingRoot = join(tempDir, 'root');
    const outside = join(tempDir, 'outside');
    await initRepo(outside);
    const service = recorder();
    const source = { conversationId: 'child', cwd: outside };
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
    await service.ensureChildBaseline('owner', { conversationId: 'child', cwd: root }, { cwd: root, sessionFilePath: ownerFile });
    const target = await service.resolveChildHistory('owner', 'child');
    expect(target?.historyId).not.toBe('root');
    expect(target?.checkoutId).not.toBe(original?.scope[0].id);
    await service.ensureBaseline('survivor', root, await rootRecord(root, 'survivor', join(tempDir, 'agent')));
    await rm(ownerFile);

    await service.delete('owner');
    expect(await service.read('owner')).toBeDefined();
    expect(await git(root, ['for-each-ref', '--format=%(refname)', refPrefix('owner')])).toBe('');
    expect(await git(root, ['for-each-ref', '--format=%(refname)', refPrefix('survivor')])).not.toBe('');
    await rename(root, newCheckout);
    await rename(oldCheckout, root);
    const restarted = recorder();
    await restarted.delete('owner');
    expect(await restarted.read('owner')).toBeUndefined();
    expect(await restarted.listHistories('owner')).toEqual([]);
    expect(await git(root, ['for-each-ref', '--format=%(refname)', refPrefix('owner')])).toBe('');
    expect(await git(newCheckout, ['for-each-ref', '--format=%(refname)', refPrefix('survivor')])).not.toBe('');
  }, 30_000);

  it('anchors a child-first capture and does not replace good history with a failed attempt', async () => {
    const repo = join(tempDir, 'repo');
    const plain = join(tempDir, 'plain');
    await initRepo(repo);
    await mkdir(plain);
    const sessionFile = join(sessionDirFor(repo, join(tempDir, 'agent')), 'not-yet-created.jsonl');
    const service = recorder();
    await service.capture('child-first', { conversationId: 'child', messageEntryId: 'child-entry' }, { cwd: repo, sessionFilePath: sessionFile });
    const childFirstHistory = await service.read('child-first');
    expect(childFirstHistory?.points.map((point) => point.source?.messageEntryId)).toEqual(['child-entry']);
    await service.ensureBaseline('child-first', repo, sessionFile);
    await writeFile(join(repo, 'file.txt'), 'after child\n');
    await service.capture('child-first', { conversationId: 'child-first', messageEntryId: 'root-entry' }, { cwd: repo, sessionFilePath: sessionFile });
    const beforeFailure = await service.read('child-first');
    const preview = await service.branchPreview('child-first');
    const changed = vi.fn();
    service.onChange(changed);
    const missingRepo = join(tempDir, 'repo-missing');
    await rename(repo, missingRepo);
    try {
      await service.capture('child-first', { conversationId: 'child-first', messageEntryId: 'missing-entry' }, { cwd: repo, sessionFilePath: sessionFile });
    } finally {
      await rename(missingRepo, repo);
    }
    await service.ensureBaseline('not-git', plain);

    await service.capture('child-first', { conversationId: 'child-first', messageEntryId: 'unchanged' }, { cwd: repo });
    expect(await service.read('child-first')).toEqual(beforeFailure);
    expect(await service.branchPreview('child-first')).toEqual(preview);
    expect(changed).not.toHaveBeenCalled();
    await writeFile(join(repo, 'file.txt'), 'after recovery\n');
    await service.capture('child-first', { conversationId: 'child-first', messageEntryId: 'recovered' }, { cwd: repo });
    expect((await service.read('child-first'))?.points.map((point) => [point.id, point.source?.messageEntryId])).toEqual([
      [1, 'child-entry'],
      [2, 'root-entry'],
      [3, 'recovered'],
    ]);
    expect(changed).toHaveBeenCalledExactlyOnceWith('child-first', 'root');
    expect(await service.read('not-git')).toBeUndefined();
  }, 30_000);

  it('retries an empty root and child timeline at the existing start boundaries', async () => {
    const root = join(tempDir, 'root');
    const outside = join(tempDir, 'outside');
    await initRepo(root);
    await initRepo(outside);
    let unavailable = true;
    const capture = vi.fn(async (checkout: Checkout) => (unavailable ? ({ kind: 'unavailable' } as const) : captureCheckout(checkout)));
    const service = new ConversationChangeRecorder({
      stateDir: join(tempDir, 'state'),
      workspaces,
      conversationRecords: { listConversationRecords: async () => [] },
      captureCheckout: capture,
    });
    const child = { conversationId: 'child', cwd: outside };
    await service.ensureChildBaseline('owner', child, { cwd: root });
    expect(capture).toHaveBeenCalledTimes(2);
    expect(await service.listHistories('owner')).toEqual([]);
    expect(await service.branchPreview('owner')).toBeNull();
    expect(await service.branchPreview('owner', 'child')).toBeNull();

    unavailable = false;
    await service.ensureBaseline('owner', root);
    await service.ensureChildBaseline('owner', child, { cwd: root });
    expect(capture).toHaveBeenCalledTimes(4);
    const target = await service.resolveChildHistory('owner', child.conversationId);
    expect(target).toBeDefined();
    await writeFile(join(root, 'file.txt'), 'root changed after recovery\n');
    await writeFile(join(outside, 'file.txt'), 'child changed after recovery\n');
    await service.capture('owner', { ...child, messageEntryId: 'after-recovery' }, { cwd: root });
    for (const historyId of ['root', target!.historyId]) {
      const history = await recorder().read('owner', historyId);
      expect(history?.points.map((point) => [point.id, point.source?.messageEntryId ?? null])).toEqual([
        [1, null],
        [2, 'after-recovery'],
      ]);
    }
  }, 30_000);

  it('records an omitted-file metadata change even when the retained tree is unchanged', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const path = join(repo, 'large.txt');
    const size = 10 * 1024 * 1024 + 1;
    await writeFile(path, Buffer.alloc(size));
    const service = recorder();
    await service.ensureBaseline('owner', repo);
    await appendFile(path, '\n');
    await service.capture('owner', { conversationId: 'owner', messageEntryId: 'omitted-changed' }, { cwd: repo });
    await service.capture('owner', { conversationId: 'owner', messageEntryId: 'unchanged' }, { cwd: repo });
    const history = (await service.read('owner'))!;
    const checkoutId = history.scope[0].id;
    expect(history.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'omitted-changed']);
    const [before, after] = history.points.map((point) => point.observations[checkoutId]);
    expect(before).toMatchObject({ kind: 'available', omitted: [{ path: 'large.txt', size }] });
    expect(after).toMatchObject({ ...before, omitted: [{ path: 'large.txt', size: size + 1 }] });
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
    const service = new ConversationChangeRecorder({
      stateDir: join(tempDir, 'state'),
      workspaces,
      conversationRecords: new ConversationRecords(new ConversationSummaryIndex(join(tempDir, 'agent'))),
      captureCheckout: async (checkout: Checkout) => {
        if (gates.enabled && checkout.checkoutPath === repo) {
          if (!gates.held) {
            gates.held = true;
            started.resolve();
            await release.promise;
          } else {
            await writeFile(join(repo, 'file.txt'), 'second queued edit\n');
          }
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
    await writeFile(join(repo, 'file.txt'), 'first queued edit\n');
    await writeFile(join(linked, 'file.txt'), 'linked edit\n');
    await writeFile(join(independent, 'file.txt'), 'independent edit\n');
    gates.enabled = true;
    const first = service.capture('a', { conversationId: 'a', messageEntryId: 'first' }, { cwd: repo });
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
        service.capture('a', { conversationId: 'a', messageEntryId: 'second' }, { cwd: repo }),
        service.capture('b', { conversationId: 'b', messageEntryId: 'linked' }, { cwd: linked }),
      );
      await service.capture('c', { conversationId: 'c', messageEntryId: 'independent' }, { cwd: independent });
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
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix('victim')])).toBe('');
    const remaining = await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix('survivor')]);
    expect(remaining).not.toBe('');
  }, 30_000);

  it('keeps unusual Pi session IDs in distinct safe ref namespaces', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    const uuid = '9f548fae-88b3-4358-8a0c-0b2dc525c38a';
    for (const id of ['a..b', 'a.lock', 'a.2Eb', uuid]) {
      await service.ensureBaseline(id, repo, await rootRecord(repo, id, join(tempDir, 'agent')));
      const history = await service.read(id);
      expect(history?.rootConversationId).toBe(id);
      expect(history?.points[0].observations[history.scope[0].id].kind).toBe('available');
    }
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', `refs/pimote/conversation-history-v2/${uuid}/trees/`])).not.toBe('');
    expect(new HistoryLog(join(tempDir, 'state')).path(uuid)).toBe(join(tempDir, 'state', 'conversation-change-history', `${uuid}.jsonl`));
    await service.delete('a..b');
    expect(await service.read('a..b')).toBeUndefined();
    for (const id of ['a.lock', 'a.2Eb', uuid]) {
      expect(await service.read(id)).toBeDefined();
      expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix(id)])).not.toBe('');
    }
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix('a..b')])).toBe('');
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
    const service = new ConversationChangeRecorder({
      stateDir: join(tempDir, 'state'),
      workspaces,
      conversationRecords: new ConversationRecords(new ConversationSummaryIndex(agentDir)),
      isActive: (id: string) => id === 'active',
    });
    const live = await rootRecord(paths.live, 'live', agentDir);
    const orphan = await rootRecord(paths.orphan, 'orphan', agentDir);
    const active = join(sessionDirFor(paths.active, agentDir), 'active.jsonl');
    const blocked = await rootRecord(paths.blocked, 'blocked', agentDir);
    await service.ensureBaseline('live', paths.live, live);
    await service.ensureBaseline('orphan', paths.orphan, orphan);
    await service.capture('active', { conversationId: 'child', messageEntryId: 'before-root-file' }, { cwd: paths.active, sessionFilePath: active });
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
      const refs = await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix(id)]);
      expect(refs).not.toBe('');
    }
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix('orphan')])).toBe('');
  }, 30_000);

  it('releases history only after WebSocket deletion closes and removes the record', async () => {
    const repo = join(tempDir, 'repo');
    const agentDir = join(tempDir, 'agent');
    await initRepo(repo);
    const sessionFile = await rootRecord(repo, 'victim', agentDir);
    const otherFile = await rootRecord(repo, 'other', agentDir);
    const records = new ConversationRecords(new ConversationSummaryIndex(agentDir));
    const service = new ConversationChangeRecorder({ stateDir: join(tempDir, 'state'), workspaces, conversationRecords: records });
    await service.ensureBaseline('victim', repo, sessionFile);
    await service.ensureBaseline('other', repo, otherFile);
    const closeStarted = Promise.withResolvers<void>();
    const closeRelease = Promise.withResolvers<void>();
    const slot = { session: { sessionFile }, observers: new Map() };
    const state = { active: true };
    const manager = {
      getConversation: (id: string) => (id === 'victim' && state.active ? slot : undefined),
      closeConversation: async () => {
        closeStarted.resolve();
        await closeRelease.promise;
        state.active = false;
      },
      withConversationOperation: async (_id: string, operation: () => Promise<void>) => operation(),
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
    const deletion = handler.handleMessage(JSON.stringify({ type: 'delete_conversation', id: 'request', conversationId: 'victim', workspacePath: repo }));
    try {
      await closeStarted.promise;
      expect(await service.read('victim')).toBeDefined();
      expect(await records.resolveConversationPath(repo, 'victim')).toBe(sessionFile);
    } finally {
      closeRelease.resolve();
      await deletion;
    }
    expect(messages).toContainEqual(expect.objectContaining({ id: 'request', success: true }));
    expect(await records.resolveConversationPath(repo, 'victim')).toBeUndefined();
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
    await appendFile(new HistoryLog(join(tempDir, 'state')).path('interrupted'), '{"version":1,"type":"point"');
    const restarted = recorder();
    expect(await restarted.read('interrupted')).toEqual(baseline);
    await writeFile(join(repo, 'file.txt'), 'after restart\n');
    await restarted.capture('interrupted', { conversationId: 'interrupted', messageEntryId: 'after-restart' }, { cwd: repo });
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
      expect((await restarted.read(id))?.rootConversationId).toBe(id);
    }
    await expect(readFile(join(tempDir, 'state', 'outside.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
    for (const id of ids) {
      expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix(id)])).not.toBe('');
    }
    await restarted.delete('import:42');
    expect(await restarted.read('import:42')).toBeUndefined();
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix('import:42')])).toBe('');
    for (const id of ids.filter((item) => item !== 'import:42')) {
      expect((await restarted.read(id))?.rootConversationId).toBe(id);
      expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix(id)])).not.toBe('');
    }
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
    const malformed = join(tempDir, 'state', 'conversation-change-history', 'bad.jsonl');
    await writeFile(malformed, '{"version":1');

    await recorder().cleanupOrphans();
    expect(await readFile(malformed, 'utf8')).toBe('{"version":1');
    expect(await service.read('orphan')).toBeUndefined();
    expect(await service.read('live')).toBeDefined();
  }, 30_000);

  it('records round-robin turns for 65 roots without replaying their logs', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    const roots = Array.from({ length: 65 }, (_, index) => `round-robin-${index}`);
    for (const id of roots) {
      await service.ensureBaseline(id, repo);
    }

    const log = new HistoryLog(join(tempDir, 'state'));
    const versions = await Promise.all(roots.map((id) => stat(log.path(id), { bigint: true })));
    const inodes = new Set(versions.map((version) => `${version.dev}:${version.ino}`));
    const probe = await open(log.path(roots[0]), 'r');
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    const original = prototype.createReadStream;
    let bytesRead = 0;
    const stream = vi.spyOn(prototype, 'createReadStream').mockImplementation(function (this: { fd: number }, ...args: Array<unknown>) {
      const result = original.apply(this, args);
      const version = fstatSync(this.fd, { bigint: true });
      if (inodes.has(`${version.dev}:${version.ino}`)) {
        result.on('data', (chunk: string | Buffer) => (bytesRead += Buffer.byteLength(chunk)));
      }
      return result;
    });
    try {
      await writeFile(join(repo, 'file.txt'), 'new for all roots\n');
      for (const id of roots) {
        await service.capture(id, { conversationId: id, messageEntryId: 'turn' }, { cwd: repo });
      }
      expect(bytesRead).toBeLessThan(4096);
    } finally {
      stream.mockRestore();
    }
    for (const id of [roots[0], roots.at(-1)!]) {
      expect((await recorder().read(id))?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'turn']);
      expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix(id)])).not.toBe('');
    }
  }, 90_000);

  it('records and deletes long imported identities after restart', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    const id = `import:${'x'.repeat(300)}`;
    await service.ensureBaseline(id, repo);
    await writeFile(join(repo, 'file.txt'), 'long identity turn\n');
    await service.capture(id, { conversationId: id, messageEntryId: 'entry' }, { cwd: repo });
    const history = await recorder().read(id);
    expect(history?.rootConversationId).toBe(id);
    expect(history?.points).toHaveLength(2);
    const observation = history!.points[1].observations[history!.scope[0].id];
    expect(observation.kind).toBe('available');
    if (observation.kind === 'available') {
      expect(await git(repo, ['show', `${observation.tree}:file.txt`])).toBe('long identity turn\n');
    }
    await recorder().delete(id);
    expect(await recorder().read(id)).toBeUndefined();
  }, 30_000);

  it('cleans an orphaned long imported identity after restart', async () => {
    const repo = join(tempDir, 'repo');
    const agentDir = join(tempDir, 'agent');
    await initRepo(repo);
    const id = `import:${'y'.repeat(300)}`;
    const sessionDir = sessionDirFor(repo, agentDir);
    await mkdir(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, 'imported.jsonl');
    await writeFile(sessionFile, `${JSON.stringify({ type: 'session', id, cwd: repo, timestamp: '2026-01-01T00:00:00.000Z' })}\n`);
    await recorder().ensureBaseline(id, repo, sessionFile);
    expect((await recorder().read(id))?.rootConversationId).toBe(id);
    await rm(sessionFile);
    await recorder().cleanupOrphans();
    expect(await recorder().read(id)).toBeUndefined();
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix(id)])).toBe('');
  }, 30_000);

  it('retains a case-folding survivor after deleting another root and running Git GC', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const [first, second] = ['Ā', 'Ũ'];
    const service = recorder();
    await writeFile(join(repo, 'file.txt'), 'shared baseline tree\n');
    await service.ensureBaseline(first, repo);
    await service.ensureBaseline(second, repo);
    await writeFile(join(repo, 'file.txt'), 'first private tree\n');
    await service.capture(first, { conversationId: first, messageEntryId: 'first' }, { cwd: repo });
    await writeFile(join(repo, 'file.txt'), 'second private tree\n');
    await service.capture(second, { conversationId: second, messageEntryId: 'second' }, { cwd: repo });
    const firstHistory = await recorder().read(first);
    const secondHistory = await recorder().read(second);
    expect(firstHistory?.rootConversationId).toBe(first);
    expect(secondHistory?.rootConversationId).toBe(second);
    const firstBaseline = firstHistory!.points[0].observations[firstHistory!.scope[0].id];
    const secondBaseline = secondHistory!.points[0].observations[secondHistory!.scope[0].id];
    const secondTree = secondHistory!.points[1].observations[secondHistory!.scope[0].id];
    if (firstBaseline.kind !== 'available' || secondBaseline.kind !== 'available' || secondTree.kind !== 'available') {
      throw new Error('missing tree');
    }
    expect(firstBaseline.tree).toBe(secondBaseline.tree);
    expect(secondTree.tree).not.toBe(secondBaseline.tree);

    await recorder().delete(first);
    expect(await recorder().read(first)).toBeUndefined();
    expect((await recorder().read(second))?.rootConversationId).toBe(second);
    await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(repo, ['gc', '--prune=now']);
    expect(await git(repo, ['show', `${secondBaseline.tree}:file.txt`])).toBe('shared baseline tree\n');
    expect(await git(repo, ['show', `${secondTree.tree}:file.txt`])).toBe('second private tree\n');
    const restarted = recorder();
    await restarted.capture(second, { conversationId: second, messageEntryId: 'after-gc' }, { cwd: repo });
    expect(await restarted.read(second)).toEqual(secondHistory);
    await restarted.delete(second);
    expect(await restarted.read(second)).toBeUndefined();
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix(second)])).toBe('');
  }, 60_000);

  it('keeps ambiguous legacy aliases and their trees when either root is deleted', async () => {
    const repo = join(tempDir, 'repo');
    const stateDir = await mkdtemp(join(tmpdir(), 'pimote-legacy-state-'));
    try {
      await initRepo(repo);
      const discovery = await discoverCheckouts(repo, workspaces);
      if (discovery.kind !== 'found') {
        throw new Error('missing checkout');
      }
      const roots = ['Ā', 'Ũ'];
      const trees: Array<string> = [];
      const dir = join(stateDir, 'conversation-change-history');
      await mkdir(dir, { recursive: true });
      await writeFile(join(repo, 'file.txt'), 'shared legacy tree\n');
      await git(repo, ['add', 'file.txt']);
      const shared = (await git(repo, ['write-tree'])).trim();
      for (const root of roots) {
        await writeFile(join(repo, 'file.txt'), `${root} private tree\n`);
        await git(repo, ['add', 'file.txt']);
        const tree = (await git(repo, ['write-tree'])).trim();
        trees.push(tree);
        const legacyName = `%${Buffer.from(root, 'utf16le').toString('base64url')}`;
        await git(repo, ['update-ref', `refs/pimote/conversation-history/${legacyName}/${shared}`, shared]);
        await git(repo, ['update-ref', `refs/pimote/conversation-history/${legacyName}/${tree}`, tree]);
        const scope = { version: 1, type: 'scope', rootConversationId: root, location: { workspacePath: repo }, scope: discovery.value };
        const point = (id: number, oid: string) => ({
          version: 1,
          type: 'point',
          historyId: 'root',
          point: { id, timestamp: 'now', source: null, observations: { [discovery.value[0].id]: { kind: 'available', tree: oid, omitted: [] } } },
        });
        await writeFile(join(dir, `${legacyName}.jsonl`), `${JSON.stringify(scope)}\n${JSON.stringify(point(1, shared))}\n${JSON.stringify(point(2, tree))}\n`);
      }
      const service = new ConversationChangeRecorder({ stateDir, workspaces, conversationRecords: new ConversationRecords(new ConversationSummaryIndex(join(tempDir, 'agent'))) });
      expect((await service.read(roots[0]))?.rootConversationId).toBe(roots[0]);
      expect((await service.read(roots[1]))?.rootConversationId).toBe(roots[1]);
      await service.delete(roots[0]);
      expect((await service.read(roots[0]))?.rootConversationId).toBe(roots[0]);
      expect((await service.read(roots[1]))?.rootConversationId).toBe(roots[1]);
      await git(repo, ['reset', '--hard', 'HEAD']);
      await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
      await git(repo, ['gc', '--prune=now']);
      expect(await git(repo, ['show', `${shared}:file.txt`])).toBe('shared legacy tree\n');
      for (let i = 0; i < roots.length; i++) {
        expect(await git(repo, ['show', `${trees[i]}:file.txt`])).toBe(`${roots[i]} private tree\n`);
      }
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('keeps a legacy root when a new case-folding alias is recorded and deleted', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const discovery = await discoverCheckouts(repo, workspaces);
    if (discovery.kind !== 'found') {
      throw new Error('missing checkout');
    }
    const legacyRoot = 'Ā';
    const newRoot = 'Ũ';
    await writeFile(join(repo, 'file.txt'), 'legacy owner tree\n');
    await git(repo, ['add', 'file.txt']);
    const tree = (await git(repo, ['write-tree'])).trim();
    const legacyName = `%${Buffer.from(legacyRoot, 'utf16le').toString('base64url')}`;
    await git(repo, ['update-ref', `refs/pimote/conversation-history/${legacyName}/${tree}`, tree]);
    const dir = join(tempDir, 'state', 'conversation-change-history');
    await mkdir(dir, { recursive: true });
    const scope = { version: 1, type: 'scope', rootConversationId: legacyRoot, location: { workspacePath: repo }, scope: discovery.value };
    const point = {
      version: 1,
      type: 'point',
      historyId: 'root',
      point: { id: 1, timestamp: 'now', source: null, observations: { [discovery.value[0].id]: { kind: 'available', tree, omitted: [] } } },
    };
    await writeFile(join(dir, `${legacyName}.jsonl`), `${JSON.stringify(scope)}\n${JSON.stringify(point)}\n`);

    await writeFile(join(repo, 'file.txt'), 'new owner tree\n');
    const service = recorder();
    await service.ensureBaseline(newRoot, repo);
    expect((await recorder().read(newRoot))?.rootConversationId).toBe(newRoot);
    await recorder().delete(newRoot);
    expect(await recorder().read(newRoot)).toBeUndefined();
    expect((await recorder().read(legacyRoot))?.rootConversationId).toBe(legacyRoot);
    await git(repo, ['reset', '--hard', 'HEAD']);
    await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(repo, ['gc', '--prune=now']);
    expect(await git(repo, ['show', `${tree}:file.txt`])).toBe('legacy owner tree\n');
  }, 60_000);

  it('refuses to capture or release refs with a different recorded owner', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    await writeFile(join(repo, 'file.txt'), 'owned baseline\n');
    const service = recorder();
    await service.ensureBaseline('owner', repo);
    const original = (await service.read('owner'))!;
    const baseline = original.points[0].observations[original.scope[0].id];
    if (baseline.kind !== 'available') {
      throw new Error('missing baseline');
    }
    const ownerRef = refPrefix('owner').replace(/trees\/$/, 'owner');
    const originalOwner = (await git(repo, ['rev-parse', ownerRef])).trim();
    const foreign = join(tempDir, 'foreign-owner');
    await writeFile(foreign, JSON.stringify({ version: 1, rootConversationId: 'foreign' }));
    const foreignOid = (await git(repo, ['hash-object', '-w', foreign])).trim();
    await git(repo, ['update-ref', ownerRef, foreignOid]);

    await writeFile(join(repo, 'file.txt'), 'unretained turn\n');
    await service.capture('owner', { conversationId: 'owner', messageEntryId: 'turn' }, { cwd: repo });
    expect(await service.read('owner')).toEqual(original);
    await service.delete('owner');
    expect((await service.read('owner'))?.rootConversationId).toBe('owner');
    await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(repo, ['gc', '--prune=now']);
    expect(await git(repo, ['show', `${baseline.tree}:file.txt`])).toBe('owned baseline\n');

    await writeFile(foreign, JSON.stringify({ version: 1, rootConversationId: 'owner' }));
    expect((await git(repo, ['hash-object', '-w', foreign])).trim()).toBe(originalOwner);
    await git(repo, ['update-ref', ownerRef, originalOwner]);
    await service.delete('owner');
    expect(await service.read('owner')).toBeUndefined();
  }, 30_000);

  it('does not delete another root through a symbolic trees directory', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    await writeFile(join(repo, 'file.txt'), 'victim tree\n');
    await service.ensureBaseline('victim', repo);
    await writeFile(join(repo, 'file.txt'), 'survivor tree\n');
    await service.ensureBaseline('survivor', repo);
    const survivor = (await service.read('survivor'))!;
    const observation = survivor.points[0].observations[survivor.scope[0].id];
    if (observation.kind !== 'available') {
      throw new Error('missing tree');
    }
    const victimTrees = join(repo, '.git', refPrefix('victim').replace(/\/$/, ''));
    const survivorTrees = join(repo, '.git', refPrefix('survivor').replace(/\/$/, ''));
    await rm(victimTrees, { recursive: true });
    await symlink(survivorTrees, victimTrees, 'dir');

    await service.delete('victim');
    expect((await git(repo, ['rev-parse', `${refPrefix('survivor')}${observation.tree}`])).trim()).toBe(observation.tree);
    expect((await service.read('victim'))?.rootConversationId).toBe('victim');
    expect((await service.read('survivor'))?.rootConversationId).toBe('survivor');
    await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(repo, ['gc', '--prune=now']);
    expect(await git(repo, ['show', `${observation.tree}:file.txt`])).toBe('survivor tree\n');

    await rm(victimTrees);
    await service.delete('victim');
    expect(await service.read('victim')).toBeUndefined();
    expect((await service.read('survivor'))?.rootConversationId).toBe('survivor');
  }, 30_000);

  it('does not write another root through a symbolic trees directory', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const service = recorder();
    await service.ensureBaseline('victim', repo);
    await service.ensureBaseline('survivor', repo);
    const victimTrees = join(repo, '.git', refPrefix('victim').replace(/\/$/, ''));
    const survivorTrees = join(repo, '.git', refPrefix('survivor').replace(/\/$/, ''));
    await rm(victimTrees, { recursive: true });
    await symlink(survivorTrees, victimTrees, 'dir');
    const before = await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix('survivor')]);
    const victim = (await service.read('victim'))!;

    await writeFile(join(repo, 'file.txt'), 'new victim capture\n');
    await service.capture('victim', { conversationId: 'victim', messageEntryId: 'turn' }, { cwd: repo });
    expect(await service.read('victim')).toEqual(victim);
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', refPrefix('survivor')])).toBe(before);
  }, 30_000);

  it('does not follow a symbolic history ref into another root during deletion', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    await writeFile(join(repo, 'file.txt'), 'shared protected tree\n');
    const service = recorder();
    await service.ensureBaseline('victim', repo);
    await service.ensureBaseline('survivor', repo);
    const survivor = (await service.read('survivor'))!;
    const observation = survivor.points[0].observations[survivor.scope[0].id];
    if (observation.kind !== 'available') {
      throw new Error('missing tree');
    }
    const victimRef = `${refPrefix('victim')}${observation.tree}`;
    const survivorRef = `${refPrefix('survivor')}${observation.tree}`;
    await git(repo, ['update-ref', '-d', victimRef]);
    await git(repo, ['symbolic-ref', victimRef, survivorRef]);

    await service.delete('victim');
    expect((await service.read('victim'))?.rootConversationId).toBe('victim');
    expect((await git(repo, ['rev-parse', survivorRef])).trim()).toBe(observation.tree);
    await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(repo, ['gc', '--prune=now']);
    expect(await git(repo, ['show', `${observation.tree}:file.txt`])).toBe('shared protected tree\n');

    await git(repo, ['symbolic-ref', '--delete', victimRef]);
    await git(repo, ['update-ref', victimRef, observation.tree]);
    await service.delete('victim');
    expect(await service.read('victim')).toBeUndefined();
    expect((await service.read('survivor'))?.rootConversationId).toBe('survivor');
  }, 30_000);

  it('rejects a symbolic owner marker even when its target claims the same owner', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    await writeFile(join(repo, 'file.txt'), 'shared owner-marker tree\n');
    const service = recorder();
    await service.ensureBaseline('victim', repo);
    await service.ensureBaseline('survivor', repo);
    const survivor = (await service.read('survivor'))!;
    const observation = survivor.points[0].observations[survivor.scope[0].id];
    if (observation.kind !== 'available') {
      throw new Error('missing tree');
    }
    const victimOwner = refPrefix('victim').replace(/trees\/$/, 'owner');
    const survivorOwner = refPrefix('survivor').replace(/trees\/$/, 'owner');
    const victimOid = (await git(repo, ['rev-parse', victimOwner])).trim();
    const survivorOid = (await git(repo, ['rev-parse', survivorOwner])).trim();
    await git(repo, ['update-ref', survivorOwner, victimOid]);
    await git(repo, ['update-ref', '-d', victimOwner]);
    await git(repo, ['symbolic-ref', victimOwner, survivorOwner]);

    const victim = await service.read('victim');
    await writeFile(join(repo, 'file.txt'), 'must not retain\n');
    await service.capture('victim', { conversationId: 'victim', messageEntryId: 'turn' }, { cwd: repo });
    expect(await service.read('victim')).toEqual(victim);
    expect((await git(repo, ['rev-parse', survivorOwner])).trim()).toBe(victimOid);
    await service.delete('victim');
    expect((await service.read('victim'))?.rootConversationId).toBe('victim');
    expect((await git(repo, ['rev-parse', survivorOwner])).trim()).toBe(victimOid);
    await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(repo, ['gc', '--prune=now']);
    expect(await git(repo, ['show', `${observation.tree}:file.txt`])).toBe('shared owner-marker tree\n');

    const ownerFile = join(tempDir, 'survivor-owner');
    await writeFile(ownerFile, JSON.stringify({ version: 1, rootConversationId: 'survivor' }));
    expect((await git(repo, ['hash-object', '-w', ownerFile])).trim()).toBe(survivorOid);
    await git(repo, ['update-ref', survivorOwner, survivorOid]);
    await git(repo, ['symbolic-ref', '--delete', victimOwner]);
    await git(repo, ['update-ref', victimOwner, victimOid]);
    await service.delete('victim');
    expect(await service.read('victim')).toBeUndefined();
    expect((await service.read('survivor'))?.rootConversationId).toBe('survivor');
  }, 30_000);

  it('keeps all refs when an owned namespace contains an unrecognized ref', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    await writeFile(join(repo, 'file.txt'), 'owned tree\n');
    const service = recorder();
    await service.ensureBaseline('owner', repo);
    const history = (await service.read('owner'))!;
    const observation = history.points[0].observations[history.scope[0].id];
    if (observation.kind !== 'available') {
      throw new Error('missing baseline');
    }
    const foreign = refPrefix('owner').replace(/trees\/$/, 'foreign/branch');
    await git(repo, ['update-ref', foreign, 'HEAD']);

    await service.delete('owner');
    expect((await service.read('owner'))?.rootConversationId).toBe('owner');
    expect((await git(repo, ['rev-parse', foreign])).trim()).not.toBe('');
    await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(repo, ['gc', '--prune=now']);
    expect(await git(repo, ['show', `${observation.tree}:file.txt`])).toBe('owned tree\n');
    await git(repo, ['update-ref', '-d', foreign]);
    await service.delete('owner');
    expect(await service.read('owner')).toBeUndefined();
  }, 30_000);

  it('keeps legacy trees when another root aliases their ref directory', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const discovery = await discoverCheckouts(repo, workspaces);
    if (discovery.kind !== 'found') {
      throw new Error('missing checkout');
    }
    await writeFile(join(repo, 'file.txt'), 'shared legacy tree\n');
    await git(repo, ['add', 'file.txt']);
    const tree = (await git(repo, ['write-tree'])).trim();
    const refs = 'refs/pimote/conversation-history/';
    await git(repo, ['update-ref', `${refs}123/${tree}`, tree]);
    await symlink('123', join(repo, '.git', refs, '456'), 'dir');
    const names = (await git(repo, ['for-each-ref', '--format=%(refname)', refs])).trim().split('\n');
    expect(names).toContain(`${refs}123/${tree}`);
    expect(names).toContain(`${refs}456/${tree}`);
    const dir = join(tempDir, 'state', 'conversation-change-history');
    await mkdir(dir, { recursive: true });
    for (const root of ['123', '456']) {
      const scope = { version: 1, type: 'scope', rootConversationId: root, location: { workspacePath: repo }, scope: discovery.value };
      const point = {
        version: 1,
        type: 'point',
        historyId: 'root',
        point: { id: 1, timestamp: 'now', source: null, observations: { [discovery.value[0].id]: { kind: 'available', tree, omitted: [] } } },
      };
      await writeFile(join(dir, `${root}.jsonl`), `${JSON.stringify(scope)}\n${JSON.stringify(point)}\n`);
    }
    const service = recorder();
    await service.delete('123');
    expect((await git(repo, ['rev-parse', `${refs}123/${tree}`])).trim()).toBe(tree);
    expect((await git(repo, ['rev-parse', `${refs}456/${tree}`])).trim()).toBe(tree);
    expect((await service.read('123'))?.rootConversationId).toBe('123');
    expect((await service.read('456'))?.rootConversationId).toBe('456');
    expect((await new HistoryLog(join(tempDir, 'state')).read('123'))?.releasedStorage).toEqual([]);
    await git(repo, ['reset', '--hard', 'HEAD']);
    await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(repo, ['gc', '--prune=now']);
    expect(await git(repo, ['show', `${tree}:file.txt`])).toBe('shared legacy tree\n');
  }, 30_000);

  it('does not release another root through a symbolic legacy namespace', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    await writeFile(join(repo, 'file.txt'), 'legacy namespace target\n');
    const service = recorder();
    await service.ensureBaseline('survivor', repo);
    const survivor = (await service.read('survivor'))!;
    const observation = survivor.points[0].observations[survivor.scope[0].id];
    if (observation.kind !== 'available') {
      throw new Error('missing tree');
    }
    const id = '12345-67';
    const prefix = `refs/pimote/conversation-history/${id}/`;
    const namespace = join(repo, '.git', prefix.replace(/\/$/, ''));
    const target = join(repo, '.git', refPrefix('survivor').replace(/\/$/, ''));
    await mkdir(join(repo, '.git', 'refs', 'pimote', 'conversation-history'), { recursive: true });
    await symlink(target, namespace, 'dir');
    const dir = join(tempDir, 'state', 'conversation-change-history');
    const scope = { version: 1, type: 'scope', rootConversationId: id, location: { workspacePath: repo }, scope: survivor.scope };
    const point = { version: 1, type: 'point', historyId: 'root', point: { id: 1, timestamp: 'now', source: null, observations: { [survivor.scope[0].id]: observation } } };
    await writeFile(join(dir, `${id}.jsonl`), `${JSON.stringify(scope)}\n${JSON.stringify(point)}\n`);

    await service.delete(id);
    expect((await service.read(id))?.rootConversationId).toBe(id);
    expect((await git(repo, ['rev-parse', `${refPrefix('survivor')}${observation.tree}`])).trim()).toBe(observation.tree);
    await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(repo, ['gc', '--prune=now']);
    expect(await git(repo, ['show', `${observation.tree}:file.txt`])).toBe('legacy namespace target\n');
    await rm(namespace);
    await git(repo, ['update-ref', '--no-deref', '-d', `${prefix}${observation.tree}`]);
    await service.delete(id);
    expect(await service.read(id)).toBeUndefined();
    expect((await service.read('survivor'))?.rootConversationId).toBe('survivor');
  }, 30_000);

  it('does not follow a symbolic legacy ref into another root', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    await writeFile(join(repo, 'file.txt'), 'legacy symbolic target\n');
    const service = recorder();
    await service.ensureBaseline('survivor', repo);
    const survivor = (await service.read('survivor'))!;
    const observation = survivor.points[0].observations[survivor.scope[0].id];
    if (observation.kind !== 'available') {
      throw new Error('missing tree');
    }
    const id = '12345-67';
    const target = `${refPrefix('survivor')}${observation.tree}`;
    const symbolic = `refs/pimote/conversation-history/${id}/${observation.tree}`;
    await git(repo, ['symbolic-ref', symbolic, target]);
    const dir = join(tempDir, 'state', 'conversation-change-history');
    const scope = { version: 1, type: 'scope', rootConversationId: id, location: { workspacePath: repo }, scope: survivor.scope };
    const point = { version: 1, type: 'point', historyId: 'root', point: { id: 1, timestamp: 'now', source: null, observations: { [survivor.scope[0].id]: observation } } };
    await writeFile(join(dir, `${id}.jsonl`), `${JSON.stringify(scope)}\n${JSON.stringify(point)}\n`);

    await service.delete(id);
    expect((await service.read(id))?.rootConversationId).toBe(id);
    expect((await git(repo, ['rev-parse', target])).trim()).toBe(observation.tree);
    await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(repo, ['gc', '--prune=now']);
    expect(await git(repo, ['show', `${observation.tree}:file.txt`])).toBe('legacy symbolic target\n');
  }, 30_000);

  it('preserves unverified legacy refs and retry metadata', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const discovery = await discoverCheckouts(repo, workspaces);
    if (discovery.kind !== 'found') {
      throw new Error('missing checkout');
    }
    const id = '12345-67';
    await writeFile(join(repo, 'file.txt'), 'recorded legacy tree\n');
    await git(repo, ['add', 'file.txt']);
    const recorded = (await git(repo, ['write-tree'])).trim();
    await writeFile(join(repo, 'file.txt'), 'unverified foreign tree\n');
    await git(repo, ['add', 'file.txt']);
    const foreign = (await git(repo, ['write-tree'])).trim();
    const prefix = `refs/pimote/conversation-history/${id}/`;
    await git(repo, ['update-ref', `${prefix}${recorded}`, recorded]);
    await git(repo, ['update-ref', `${prefix}${foreign}`, foreign]);
    await git(repo, ['update-ref', `${prefix}foreign`, foreign]);
    const dir = join(tempDir, 'state', 'conversation-change-history');
    await mkdir(dir, { recursive: true });
    const scope = { version: 1, type: 'scope', rootConversationId: id, location: { workspacePath: repo }, scope: discovery.value };
    const point = {
      version: 1,
      type: 'point',
      historyId: 'root',
      point: { id: 1, timestamp: 'now', source: null, observations: { [discovery.value[0].id]: { kind: 'available', tree: recorded, omitted: [] } } },
    };
    await writeFile(join(dir, `${id}.jsonl`), `${JSON.stringify(scope)}\n${JSON.stringify(point)}\n`);
    const service = recorder();

    await service.delete(id);
    expect((await git(repo, ['rev-parse', `${prefix}foreign`])).trim()).toBe(foreign);
    expect((await git(repo, ['rev-parse', `${prefix}${foreign}`])).trim()).toBe(foreign);
    expect((await git(repo, ['rev-parse', `${prefix}${recorded}`])).trim()).toBe(recorded);
    expect((await service.read(id))?.rootConversationId).toBe(id);
    expect((await new HistoryLog(join(tempDir, 'state')).read(id))?.releasedStorage).toEqual([]);
    await git(repo, ['reset', '--hard', 'HEAD']);
    await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(repo, ['gc', '--prune=now']);
    expect(await git(repo, ['show', `${foreign}:file.txt`])).toBe('unverified foreign tree\n');
    expect(await git(repo, ['show', `${recorded}:file.txt`])).toBe('recorded legacy tree\n');

    await git(repo, ['update-ref', '-d', `${prefix}foreign`]);
    await git(repo, ['update-ref', '-d', `${prefix}${foreign}`]);
    await recorder().delete(id);
    expect((await recorder().read(id))?.rootConversationId).toBe(id);
    expect((await git(repo, ['rev-parse', `${prefix}${recorded}`])).trim()).toBe(recorded);
    await git(repo, ['update-ref', '-d', `${prefix}${recorded}`]);
    await recorder().delete(id);
    expect(await recorder().read(id)).toBeUndefined();
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', prefix])).toBe('');
  }, 30_000);

  it('keeps legacy refs retryable when Git reports a broken ref', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const discovery = await discoverCheckouts(repo, workspaces);
    if (discovery.kind !== 'found') {
      throw new Error('missing checkout');
    }
    const id = '12345-67';
    await writeFile(join(repo, 'file.txt'), 'protected legacy tree\n');
    await git(repo, ['add', 'file.txt']);
    const tree = (await git(repo, ['write-tree'])).trim();
    const prefix = `refs/pimote/conversation-history/${id}/`;
    await git(repo, ['update-ref', `${prefix}${tree}`, tree]);
    const broken = join(repo, '.git', prefix, 'broken');
    await writeFile(broken, 'not-an-object\n');
    const dir = join(tempDir, 'state', 'conversation-change-history');
    await mkdir(dir, { recursive: true });
    const scope = { version: 1, type: 'scope', rootConversationId: id, location: { workspacePath: repo }, scope: discovery.value };
    const point = {
      version: 1,
      type: 'point',
      historyId: 'root',
      point: { id: 1, timestamp: 'now', source: null, observations: { [discovery.value[0].id]: { kind: 'available', tree, omitted: [] } } },
    };
    await writeFile(join(dir, `${id}.jsonl`), `${JSON.stringify(scope)}\n${JSON.stringify(point)}\n`);
    const service = recorder();

    await service.delete(id);
    expect((await service.read(id))?.rootConversationId).toBe(id);
    expect(await readFile(broken, 'utf8')).toBe('not-an-object\n');
    expect((await git(repo, ['rev-parse', `${prefix}${tree}`])).trim()).toBe(tree);
    expect((await new HistoryLog(join(tempDir, 'state')).read(id))?.releasedStorage).toEqual([]);
    await rm(broken);
    await recorder().delete(id);
    expect((await recorder().read(id))?.rootConversationId).toBe(id);
    await git(repo, ['update-ref', '-d', `${prefix}${tree}`]);
    await recorder().delete(id);
    expect(await recorder().read(id)).toBeUndefined();
  }, 30_000);

  it('preserves partial cleanup across restart when a legacy repository cannot be verified', async () => {
    const firstRepo = join(tempDir, 'first');
    const secondRepo = join(tempDir, 'second');
    await initRepo(firstRepo);
    await initRepo(secondRepo);
    await writeFile(join(firstRepo, 'file.txt'), 'second storage tree\n');
    await git(firstRepo, ['add', 'file.txt']);
    const secondTree = (await git(firstRepo, ['write-tree'])).trim();
    await writeFile(join(secondRepo, 'file.txt'), 'second storage tree\n');
    await git(secondRepo, ['add', 'file.txt']);
    expect((await git(secondRepo, ['write-tree'])).trim()).toBe(secondTree);
    await writeFile(join(firstRepo, 'file.txt'), 'first storage tree\n');
    await git(firstRepo, ['add', 'file.txt']);
    const firstTree = (await git(firstRepo, ['write-tree'])).trim();
    const first = await discoverCheckouts(firstRepo, workspaces);
    const second = await discoverCheckouts(secondRepo, workspaces);
    if (first.kind !== 'found' || second.kind !== 'found') {
      throw new Error('missing checkout');
    }
    const id = '12345-67';
    const prefix = `refs/pimote/conversation-history/${id}/`;
    await git(firstRepo, ['update-ref', `${prefix}${firstTree}`, firstTree]);
    await git(firstRepo, ['update-ref', `${prefix}${secondTree}`, secondTree]);
    const dir = join(tempDir, 'state', 'conversation-change-history');
    await mkdir(dir, { recursive: true });
    const scope = { version: 1, type: 'scope', rootConversationId: id, location: { workspacePath: firstRepo }, scope: [first.value[0], second.value[0]] };
    const point = {
      version: 1,
      type: 'point',
      historyId: 'root',
      point: {
        id: 1,
        timestamp: 'now',
        source: null,
        observations: {
          [first.value[0].id]: { kind: 'available', tree: firstTree, omitted: [] },
          [second.value[0].id]: { kind: 'available', tree: secondTree, omitted: [] },
        },
      },
    };
    await writeFile(join(dir, `${id}.jsonl`), `${JSON.stringify(scope)}\n${JSON.stringify(point)}\n`);
    const service = recorder();
    await writeFile(join(secondRepo, 'file.txt'), 'new retained tree\n');
    await service.capture(id, { conversationId: id, messageEntryId: 'turn' }, { cwd: firstRepo });
    expect(await git(secondRepo, ['for-each-ref', '--format=%(refname)', refPrefix(id)])).not.toBe('');

    await service.delete(id);
    expect((await service.read(id))?.rootConversationId).toBe(id);
    expect((await git(firstRepo, ['rev-parse', `${prefix}${secondTree}`])).trim()).toBe(secondTree);
    expect((await git(firstRepo, ['rev-parse', `${prefix}${firstTree}`])).trim()).toBe(firstTree);
    expect(await git(secondRepo, ['for-each-ref', '--format=%(refname)', refPrefix(id)])).toBe('');
    await git(firstRepo, ['reset', '--hard', 'HEAD']);
    await git(firstRepo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(firstRepo, ['gc', '--prune=now']);
    expect(await git(firstRepo, ['show', `${secondTree}:file.txt`])).toBe('second storage tree\n');

    await git(firstRepo, ['update-ref', '-d', `${prefix}${secondTree}`]);
    await git(firstRepo, ['update-ref', '-d', `${prefix}${firstTree}`]);
    const unavailable = `${secondRepo}-unavailable`;
    await rename(secondRepo, unavailable);
    try {
      await recorder().delete(id);
      expect(await recorder().read(id)).toBeUndefined();
    } finally {
      await rename(unavailable, secondRepo);
    }
    expect(await git(firstRepo, ['for-each-ref', '--format=%(refname)', prefix])).toBe('');
  }, 30_000);

  it('keeps an unmarked legacy ref and its log until the ref is removed', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const discovery = await discoverCheckouts(repo, workspaces);
    if (discovery.kind !== 'found') {
      throw new Error('missing checkout');
    }
    const id = '12345-67';
    await writeFile(join(repo, 'file.txt'), 'legacy private tree\n');
    await git(repo, ['add', 'file.txt']);
    const tree = (await git(repo, ['write-tree'])).trim();
    await git(repo, ['update-ref', `refs/pimote/conversation-history/${id}/${tree}`, tree]);
    const dir = join(tempDir, 'state', 'conversation-change-history');
    await mkdir(dir, { recursive: true });
    const scope = { version: 1, type: 'scope', rootConversationId: id, location: { workspacePath: repo }, scope: discovery.value };
    const point = {
      version: 1,
      type: 'point',
      historyId: 'root',
      point: { id: 1, timestamp: 'now', source: null, observations: { [discovery.value[0].id]: { kind: 'available', tree, omitted: [] } } },
    };
    await writeFile(join(dir, `${id}.jsonl`), `${JSON.stringify(scope)}\n${JSON.stringify(point)}\n`);
    const service = recorder();
    expect((await service.read(id))?.rootConversationId).toBe(id);
    await service.delete(id);
    expect((await service.read(id))?.rootConversationId).toBe(id);
    expect((await git(repo, ['rev-parse', `refs/pimote/conversation-history/${id}/${tree}`])).trim()).toBe(tree);
    await git(repo, ['reset', '--hard', 'HEAD']);
    await git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(repo, ['gc', '--prune=now']);
    expect(await git(repo, ['show', `${tree}:file.txt`])).toBe('legacy private tree\n');
    await git(repo, ['update-ref', '-d', `refs/pimote/conversation-history/${id}/${tree}`]);
    await service.delete(id);
    expect(await service.read(id)).toBeUndefined();
  }, 30_000);

  it('reads and deletes a legacy log whose escaped ref component is too long', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const discovery = await discoverCheckouts(repo, workspaces);
    if (discovery.kind !== 'found') {
      throw new Error('missing checkout');
    }
    const id = `${'a..'.repeat(65)}a`;
    const dir = join(tempDir, 'state', 'conversation-change-history');
    await mkdir(dir, { recursive: true });
    const scope = { version: 1, type: 'scope', rootConversationId: id, location: { workspacePath: repo }, scope: discovery.value };
    await writeFile(join(dir, `${id}.jsonl`), `${JSON.stringify(scope)}\n`);
    expect((await recorder().read(id))?.rootConversationId).toBe(id);
    await recorder().delete(id);
    expect(await recorder().read(id)).toBeUndefined();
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
    expect((await service.read('import%3A42'))?.rootConversationId).toBe('import%3A42');
  }, 30_000);
});
