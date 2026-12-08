import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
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
      await expect(first.create('owner', { folderPath: 'checkout' }, [])).rejects.toThrow('disk sync failed');
    } finally {
      sync.mockRestore();
    }
    const restarted = new HistoryLog(directory);
    expect(await restarted.read('owner')).toBeUndefined();
    await restarted.create('owner', { folderPath: 'checkout' }, []);
    expect(await restarted.read('owner')).toMatchObject({ rootSessionId: 'owner', location: { folderPath: 'checkout' } });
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
      { version: 1, type: 'scope', rootSessionId: 'owner', location: { folderPath: 'checkout' }, scope },
      ...Array.from({ length: 5000 }, (_, index) => ({
        version: 1,
        type: 'point',
        historyId: 'root',
        point: { id: index + 1, timestamp: '2026-01-01T00:00:00.000Z', source: null, observations: {} },
      })),
      { version: 1, type: 'child', association: { sessionId: 'child', target: { historyId: 'root', checkoutId: 'checkout' } } },
      { version: 1, type: 'released', storageId: 'old-storage' },
    ];
    await writeFile(log.path('owner'), `${records.map((record) => JSON.stringify(record)).join('\n')}\n{"version":1`);
    const recovered = await log.read('owner');
    expect(recovered?.histories[0].points).toHaveLength(5000);
    expect(recovered?.associations[0]).toMatchObject({ sessionId: 'child', target: { checkoutId: 'checkout' } });
    expect(recovered?.releasedStorage).toEqual(['old-storage']);
    await log.appendPoint('owner', 'root', { id: 5001, timestamp: '2026-01-01T00:00:01.000Z', source: null, observations: {} });
    await log.appendAssociation('owner', { sessionId: 'child', target: null });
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
    await first.create('owner', { folderPath: 'checkout' }, scope);
    await first.read('owner');
    const point = { id: 1, timestamp: '2026-01-01T00:00:00.000Z', source: null, observations: {} };
    await second.appendPoint('owner', 'root', point);
    await expect(first.appendPoint('owner', 'root', point)).rejects.toThrow();
    expect((await new HistoryLog(directory).read('owner'))?.histories[0].points).toEqual([point]);
  });

  it('never replaces a complete or incomplete existing scope', async () => {
    const log = new HistoryLog(directory);
    const location = { folderPath: 'first' };
    const outcomes = await Promise.allSettled([log.create('owner', location, []), log.create('owner', { folderPath: 'second' }, [])]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const state = await log.read('owner');
    expect(['first', 'second']).toContain(state?.location.folderPath);
    await expect(log.create('owner', { folderPath: 'replacement' }, [])).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await log.read('owner')).toEqual(state);

    await mkdir(log.directory, { recursive: true });
    await writeFile(log.path('incomplete'), '{"version":1');
    await expect(log.create('incomplete', { folderPath: 'replacement' }, [])).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(log.path('incomplete'), 'utf8')).toBe('{"version":1');
    await expect(log.read('incomplete')).rejects.toThrow();
  });
});
