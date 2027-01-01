import { link, mkdir, mkdtemp, open, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HistoryLog } from './log.js';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pimote-history-log-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

describe('history log', () => {
  it('publishes no initial scope if durable creation fails, then permits a retry', async () => {
    const probe = await open(join(directory, 'probe'), 'w');
    const fileHandlePrototype = Object.getPrototypeOf(probe);
    await probe.close();
    const sync = vi.spyOn(fileHandlePrototype, 'sync').mockRejectedValueOnce(new Error('disk sync failed'));
    const first = new HistoryLog(directory);
    try {
      await expect(first.create('owner', { workspacePath: 'checkout' }, [])).rejects.toThrow('disk sync failed');
    } finally {
      sync.mockRestore();
    }
    const restarted = new HistoryLog(directory);
    expect(await restarted.read('owner')).toBeUndefined();
    await restarted.create('owner', { workspacePath: 'checkout' }, []);
    expect(await restarted.read('owner')).toMatchObject({ rootConversationId: 'owner', location: { workspacePath: 'checkout' } });
  });

  it('recovers a long history and appends after an interrupted final record', async () => {
    const log = new HistoryLog(directory);
    await mkdir(log.directory, { recursive: true });
    const scope = [
      {
        id: 'checkout',
        label: '.',
        checkoutPath: '/checkout',
        gitDir: '/git',
        commonGitDir: '/git',
        identity: { checkout: 'checkout-identity', gitDir: 'git-identity', commonGitDir: 'git-identity' },
      },
    ];
    const records = [
      { version: 1, type: 'scope', rootConversationId: 'owner', location: { workspacePath: 'checkout' }, scope },
      ...Array.from({ length: 5000 }, (_, index) => ({
        version: 1,
        type: 'point',
        historyId: 'root',
        point: { id: index + 1, timestamp: '2026-01-01T00:00:00.000Z', source: null, observations: {} },
      })),
      { version: 1, type: 'child', association: { conversationId: 'child', target: { historyId: 'root', checkoutId: 'checkout' } } },
      { version: 1, type: 'released', storageId: 'old-storage' },
    ];
    await writeFile(log.path('owner'), `${records.map((record) => JSON.stringify(record)).join('\n')}\n{"version":1`);
    const recovered = await log.read('owner');
    expect(recovered?.histories[0].points).toHaveLength(5000);
    expect(recovered?.associations[0]).toMatchObject({ conversationId: 'child', target: { checkoutId: 'checkout' } });
    expect(recovered?.releasedStorage).toEqual(['old-storage']);
    await log.appendPoint('owner', 'root', { id: 5001, timestamp: '2026-01-01T00:00:01.000Z', source: null, observations: {} });
    await log.appendAssociation('owner', { conversationId: 'child', target: null });
    await log.appendReleased('owner', 'new-storage');
    const restarted = await new HistoryLog(directory).read('owner');
    expect(restarted?.histories[0].points).toHaveLength(5001);
    expect(restarted?.histories[0].points.at(-1)?.id).toBe(5001);
    expect(restarted?.associations[0].target).toBeNull();
    expect(restarted?.releasedStorage).toEqual(['old-storage', 'new-storage']);
  });

  it('rejects an outdated point without corrupting newer durable records', async () => {
    const first = new HistoryLog(directory);
    const second = new HistoryLog(directory);
    const scope = [
      {
        id: 'checkout',
        label: '.',
        checkoutPath: '/checkout',
        gitDir: '/git',
        commonGitDir: '/git',
        identity: { checkout: 'checkout-identity', gitDir: 'git-identity', commonGitDir: 'git-identity' },
      },
    ];
    await first.create('owner', { workspacePath: 'checkout' }, scope);
    await first.read('owner');
    const point = { id: 1, timestamp: '2026-01-01T00:00:00.000Z', source: null, observations: {} };
    await second.appendPoint('owner', 'root', point);
    await expect(first.appendPoint('owner', 'root', point)).rejects.toThrow();
    expect((await new HistoryLog(directory).read('owner'))?.histories[0].points).toEqual([point]);
  });

  it('refuses a storage file whose recorded owner is another root', async () => {
    const log = new HistoryLog(directory);
    await log.create('first', { workspacePath: 'checkout' }, []);
    await writeFile(log.path('second'), await readFile(log.path('first')));
    await expect(log.read('second')).rejects.toThrow('owner mismatch');
    await expect(log.create('second', { workspacePath: 'checkout' }, [])).rejects.toMatchObject({ code: 'EEXIST' });
    expect((await log.read('first'))?.rootConversationId).toBe('first');
  });

  it('refuses ambiguous duplicate legacy and compact logs for one owner', async () => {
    const log = new HistoryLog(directory);
    await log.create('owner', { workspacePath: 'checkout' }, []);
    const legacy = join(log.directory, 'owner.jsonl');
    await writeFile(legacy, await readFile(log.path('owner')));
    await expect(log.read('owner')).rejects.toThrow('Multiple conversation change history files');
    await expect(log.remove('owner')).rejects.toThrow('Multiple conversation change history files');
    expect(await readFile(log.path('owner'))).toEqual(await readFile(legacy));
  });

  it('removes published temporary hard links but preserves unrelated files', async () => {
    const log = new HistoryLog(directory);
    await log.create('owner', { workspacePath: 'checkout' }, []);
    const published = join(log.directory, '.00000000-0000-4000-8000-000000000001.tmp');
    const unrelated = join(log.directory, '.00000000-0000-4000-8000-000000000002.tmp');
    const symbolic = join(log.directory, '.00000000-0000-4000-8000-000000000003.tmp');
    const otherLink = join(log.directory, 'not-a-recorder-temp');
    await link(log.path('owner'), published);
    await link(log.path('owner'), otherLink);
    await symlink(log.path('owner'), symbolic);
    await writeFile(unrelated, 'unrelated');
    await log.appendReleased('owner', 'repo');

    await log.remove('owner');
    await expect(readFile(log.path('owner'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(published)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(unrelated, 'utf8')).toBe('unrelated');
    expect(await readlink(symbolic)).toBe(log.path('owner'));
    expect(await readFile(otherLink, 'utf8')).toContain('"storageId":"repo"');
  });

  it('keeps compact write cursors when 65 long histories rotate', async () => {
    const log = new HistoryLog(directory);
    await mkdir(log.directory, { recursive: true });
    const scope = [{ id: 'checkout', label: '.', checkoutPath: '/checkout', gitDir: '/git', commonGitDir: '/git', identity: { checkout: 'c', gitDir: 'g', commonGitDir: 'g' } }];
    const roots = Array.from({ length: 65 }, (_, index) => `owner-${index}`);
    const records = Array.from({ length: 100 }, (_, index) => ({
      version: 1,
      type: 'point',
      historyId: 'root',
      point: { id: index + 1, timestamp: 'x'.repeat(2048), source: null, observations: {} },
    }));
    for (const root of roots) {
      const header = { version: 1, type: 'scope', rootConversationId: root, location: { workspacePath: 'checkout' }, scope };
      await writeFile(log.path(root), `${[header, ...records].map((record) => JSON.stringify(record)).join('\n')}\n`);
    }
    const probe = await open(log.path(roots[0]), 'r');
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    const original = prototype.createReadStream;
    let bytesRead = 0;
    const stream = vi.spyOn(prototype, 'createReadStream').mockImplementation(function (...args: Array<unknown>) {
      const result = original.apply(this, args);
      result.on('data', (chunk: string | Buffer) => (bytesRead += Buffer.byteLength(chunk)));
      return result;
    });
    try {
      for (const root of roots) {
        await log.appendPoint(root, 'root', { id: 101, timestamp: 'first', source: null, observations: {} });
      }
      bytesRead = 0;
      for (const root of roots) {
        await log.appendPoint(root, 'root', { id: 102, timestamp: 'second', source: null, observations: {} });
      }
      expect(bytesRead).toBeLessThan(100_000);
      for (const root of roots) {
        await log.read(root);
      }
      bytesRead = 0;
      for (const root of roots) {
        await log.appendPoint(root, 'root', { id: 103, timestamp: 'third', source: null, observations: {} });
      }
      expect(bytesRead).toBeLessThan(100_000);
    } finally {
      stream.mockRestore();
    }
    const restarted = new HistoryLog(directory);
    for (const root of roots) {
      expect((await restarted.read(root))?.histories[0].points.at(-1)?.id).toBe(103);
    }
  }, 30_000);

  it('never replaces a complete or incomplete existing scope', async () => {
    const log = new HistoryLog(directory);
    const location = { workspacePath: 'first' };
    const outcomes = await Promise.allSettled([log.create('owner', location, []), log.create('owner', { workspacePath: 'second' }, [])]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const state = await log.read('owner');
    expect(['first', 'second']).toContain(state?.location.workspacePath);
    await expect(log.create('owner', { workspacePath: 'replacement' }, [])).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await log.read('owner')).toEqual(state);

    await mkdir(log.directory, { recursive: true });
    await writeFile(log.path('incomplete'), '{"version":1');
    await expect(log.create('incomplete', { workspacePath: 'replacement' }, [])).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(log.path('incomplete'), 'utf8')).toBe('{"version":1');
    await expect(log.read('incomplete')).rejects.toThrow();
  });
});
