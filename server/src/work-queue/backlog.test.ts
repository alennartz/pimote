import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Backlog } from './backlog.js';

let directory: string;
let path: string;
let backlog: Backlog;
const changed = vi.fn();

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pimote-backlog-'));
  path = join(directory, 'backlog.json');
  backlog = await Backlog.open(path, changed);
});

afterEach(async () => {
  await backlog.dispose();
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

it('keeps one durable item with independent queue membership and locks, without claims', async () => {
  const id = await backlog.create({ title: 'Check in', description: 'Twice a day' });
  expect(backlog.list('first')).toMatchObject([{ id, source: 'local', state: 'new', queued: false }]);
  await Promise.all([backlog.setQueued('first', id, true), backlog.setQueued('second', id, true), backlog.setLocked('first', id, true), backlog.setState(id, 'done')]);
  await backlog.dispose();
  backlog = await Backlog.open(path);
  expect(backlog.queued('first')).toMatchObject([{ id, locked: true, state: 'done' }]);
  expect(backlog.queued('second')).toMatchObject([{ id, locked: false, state: 'done' }]);
  await backlog.setQueued('first', id, false);
  await backlog.setQueued('first', id, false);
  expect(backlog.queued('first')).toEqual([]);
  expect(backlog.queued('second')).toHaveLength(1);
  await expect(backlog.setLocked('first', id, true)).rejects.toThrow();
  await backlog.setQueued('first', id, true);
  expect(backlog.get('first', id)?.locked).toBe(false);
});

it('checks membership when queued edits commit and applies quick lock changes in order', async () => {
  const id = await backlog.create({ title: 'Invoice' });
  await backlog.setQueued('alice', id, true);
  await Promise.all([backlog.setLocked('alice', id, true), backlog.setLocked('alice', id, false)]);
  expect(backlog.get('alice', id)?.locked).toBe(false);
  const left = backlog.setQueued('alice', id, false);
  const update = backlog.setState({ id, user: 'alice' }, 'done');
  await left;
  await expect(update).rejects.toThrow();
  expect(backlog.get('alice', id)).toMatchObject({ state: 'new', queued: false });
});

it('releases a shared park only after all task and conversation dependencies close out', async () => {
  const id = await backlog.create({ title: 'Ship' });
  await backlog.setPark(id, { kind: 'mixed', conversationIds: ['review'], taskIds: ['build'] });
  await backlog.dispose();
  backlog = await Backlog.open(path);
  expect(backlog.dependencyIds()).toEqual(new Set(['review']));
  await backlog.releaseArchived(new Set(['review']), new Set(['build']));
  expect(backlog.get('first', id)?.park).toEqual({ kind: 'tasks', taskIds: ['build'] });
  await backlog.releaseArchived(new Set(), new Set());
  expect(backlog.get('second', id)?.park).toBeUndefined();
});

it('notifies at a timed park deadline and releases missed deadlines on boot', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const id = await backlog.create({ title: 'Publish' });
  await backlog.setPark(id, { kind: 'until', at: Date.now() + 1000 });
  changed.mockClear();
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(changed).toHaveBeenCalled());
  expect(backlog.get('first', id)?.park).toBeUndefined();
  await backlog.setPark(id, { kind: 'until', at: Date.now() + 1000 });
  await backlog.dispose();
  vi.setSystemTime(Date.now() + 2000);
  backlog = await Backlog.open(path);
  expect(backlog.get('first', id)?.park).toBeUndefined();
});
