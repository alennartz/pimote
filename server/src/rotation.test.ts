import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RotationEvent, RotationFact } from '../../shared/dist/index.js';
import { isPimoteCommandEnvelope } from '../../shared/dist/index.js';
import { agentConversationId } from './agents/id.js';
import { UserProfiles } from './user-profiles.js';
import { Rotation } from './rotation.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'rotation-'));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});
async function fixture(peerUsers: Array<string> = []) {
  const profiles = new UserProfiles(join(directory, 'profiles.json'));
  await profiles.load();
  const rows = new Map<string, RotationFact>([
    ['a', { phase: 'done', revision: 'a1', since: 1 }],
    ['b', { phase: 'waiting', revision: 'b1', since: 5 }],
    ['c', { phase: 'waiting', revision: 'c1', since: 3 }],
  ]);
  for (const id of rows.keys()) {
    await profiles.link('Alice', { conversationId: id, workspacePath: '/repo' });
  }
  await profiles.link('Bob', { conversationId: 'b', workspacePath: '/repo' });
  const events: Array<{ user: string; event: RotationEvent }> = [];
  const commit = vi.fn(async (_path: string, _action: unknown, admit?: () => void) => {
    admit?.();
  });
  const activeTasks = [{ id: 'other', name: 'Other', path: '/other', primary: '/base' }];
  const connected = new Set(['Alice', 'Bob']);
  const rotation = new Rotation({
    profiles,
    async scheduleFollowUp(user, source, workspacePath, message) {
      await profiles.linkFollowUp(user, { conversationId: 'next', workspacePath }, source, message);
      return 'next';
    },
    facts: rows,
    tasks: () => activeTasks,
    cleanup: { summary: async () => undefined, affected: async (_path, action) => (action.scope === 'task' ? ['a', 'b'] : [action.conversationId]), commit },
    participants: (ids) => [...connected].filter((user) => ids.some((id) => profiles.hasOpenConversation(user, id))),
    hasPeer: (user) => peerUsers.includes(user),
    emit: (user, event) => events.push({ user, event }),
  });
  return { rotation, profiles, events, commit, connected, activeTasks, rows };
}
const archive = { op: 'archive', scope: 'conversation', conversationId: 'a', revision: 'a1' } as const;

describe('conversation rotation', () => {
  it('keeps archived reading in navigation but out of actionable work even with stale Done facts', async () => {
    const { profiles, rotation } = await fixture();
    const ref = { conversationId: 'a', workspacePath: '/repo', archived: true } as const;
    await profiles.unlinkAll('a', 'archive');
    await profiles.link('Alice', ref);
    expect((await rotation.snapshot('Alice')).rows).toContainEqual(expect.objectContaining({ ...ref, phase: 'active' }));
    expect(rotation.workRows('Alice').some((row) => row.conversationId === 'a')).toBe(false);
    await expect(rotation.action('Alice', archive)).rejects.toThrow();
  });

  it('allows personal rotation controls but never archives or replaces a durable conversation', async () => {
    const { rotation, profiles, commit } = await fixture();
    const conversationId = agentConversationId('/agent');
    await profiles.link('Alice', { conversationId, workspacePath: '/agent' });
    await rotation.action('Alice', { op: 'park', conversationId, park: { kind: 'manual' } });
    await profiles.load();
    await profiles.gc(new Set(['a', 'b', 'c', conversationId]));
    expect((await rotation.snapshot('Alice')).rows).toContainEqual(expect.objectContaining({ conversationId, durable: true, park: { kind: 'manual' } }));
    await rotation.messageSent('Alice', conversationId);
    expect(rotation.workRows('Alice')).toContainEqual(expect.objectContaining({ conversationId, durable: true, parked: false }));
    await expect(rotation.action('Alice', { ...archive, conversationId })).rejects.toThrow(/durable/);
    await expect(rotation.action('Alice', { op: 'follow_up', conversationId, message: 'Go' })).rejects.toThrow(/durable/);
    await expect(rotation.action('Alice', { op: 'park', conversationId: 'a', park: { kind: 'conversations', conversationIds: [conversationId] } })).rejects.toThrow(/durable/);
    expect(() => rotation.assertManualArchive(conversationId)).toThrow(/durable/);
    expect(commit).not.toHaveBeenCalled();
    expect(profiles.hasOpenConversation('Alice', 'next')).toBe(false);
  });

  it('keeps Team attention personal across reads, closes and restarts until that user posts', async () => {
    const { rotation, profiles, events, commit } = await fixture();
    const id = '21654731-9002-49cb-aa28-97968d2293d9';
    const conversationId = 'team-' + id;
    const workspacePath = 'team:' + id;
    const team = { conversationId, workspacePath };
    const row = async (user: string) => (await rotation.snapshot(user)).rows.find((item) => item.conversationId === conversationId);
    await profiles.link('Alice', team);
    expect(await row('Alice')).toMatchObject({ phase: 'active', durable: true });
    await rotation.action('Alice', { op: 'park', conversationId, park: { kind: 'manual' } });
    await profiles.select('Bob', 'b');
    expect(await rotation.mention('Bob', conversationId, workspacePath)).toBe(true);
    expect(profiles.selection('Bob')).toBe('b');
    expect(events).toContainEqual({ user: 'Bob', event: { type: 'rotation_changed' } });
    await profiles.select('Bob', conversationId);
    await profiles.load();
    await profiles.gc(new Set(['a', 'b', 'c', conversationId]));
    expect(await row('Bob')).toMatchObject({ phase: 'waiting', mentioned: true });
    expect(await row('Alice')).toMatchObject({ phase: 'active', park: { kind: 'manual' } });
    await rotation.messageSent('Alice', conversationId);
    expect(await row('Bob')).toMatchObject({ phase: 'waiting', mentioned: true });
    expect(await row('Alice')).toMatchObject({ phase: 'active', park: undefined });

    await profiles.unlink('Bob', conversationId);
    expect(await row('Bob')).toBeUndefined();
    await profiles.link('Bob', team);
    expect(await row('Bob')).toMatchObject({ phase: 'waiting', mentioned: true });
    await rotation.messageSent('Bob', conversationId);
    expect(await row('Bob')).toMatchObject({ phase: 'active' });
    expect(rotation.workRows('Bob').some((work) => work.conversationId === conversationId)).toBe(false);
    await profiles.load();
    expect(profiles.hasOpenConversation('Bob', conversationId)).toBe(true);
    expect(rotation.workRows('Bob').some((work) => work.conversationId === conversationId)).toBe(false);
    await rotation.action('Bob', { op: 'park', conversationId, park: { kind: 'manual' } });
    expect(await rotation.mention('Bob', conversationId, workspacePath)).toBe(false);
    expect(rotation.workRows('Bob')).toContainEqual(expect.objectContaining({ conversationId, phase: 'waiting', parked: false }));
    await profiles.unlink('Bob', conversationId);
    expect(await rotation.mention('Bob', conversationId, workspacePath)).toBe(true);
    expect(await row('Bob')).toMatchObject({ phase: 'waiting', mentioned: true });
    await expect(rotation.action('Bob', { ...archive, conversationId })).rejects.toThrow(/durable/);
    await expect(rotation.action('Bob', { op: 'follow_up', conversationId, message: 'Go' })).rejects.toThrow(/durable/);
    await expect(rotation.action('Bob', { op: 'park', conversationId: 'b', park: { kind: 'conversations', conversationIds: [conversationId] } })).rejects.toThrow(/durable/);
    expect(commit).not.toHaveBeenCalled();
  });

  it.each(['a', agentConversationId('/agent')])('layers personal mentions over shared work in %s', async (conversationId) => {
    const { rotation, profiles, rows } = await fixture();
    const workspacePath = conversationId === 'a' ? '/repo' : '/agent';
    await profiles.link('Alice', { conversationId, workspacePath });
    rows.set(conversationId, { phase: 'working', since: 1, revision: 'busy' });
    await rotation.mention('Bob', conversationId, workspacePath);
    const row = (user: string) => rotation.workRows(user).find((ref) => ref.conversationId === conversationId);
    expect(row('Alice')?.phase).toBe('working');
    expect(row('Bob')).toMatchObject({ mentioned: true, phase: 'waiting' });
    rows.set(conversationId, { phase: 'waiting', since: 2, revision: 'settled' });
    await rotation.messageSent('Alice', conversationId);
    expect(row('Bob')?.mentioned).toBe(true);
    await rotation.messageSent('Bob', conversationId);
    expect(row('Bob')).toEqual(row('Alice'));
  });

  it('keeps a fileless follow-up across restart and close, then starts it once on archive', async () => {
    const { rotation, profiles, events } = await fixture();
    await rotation.action('Alice', { op: 'follow_up', conversationId: 'a', message: 'Review' });
    expect(events.some(({ event }) => event.type === 'rotation_advance')).toBe(false);
    expect((await rotation.snapshot('Alice')).rows.find((row) => row.conversationId === 'next')).toMatchObject({
      workspacePath: '/repo',
      phase: 'draft',
      park: { kind: 'conversations', conversationIds: ['a'] },
      followUp: 'Review',
    });
    await profiles.load();
    await profiles.gc(new Set(['a', 'b', 'c']));
    const start = vi.fn();
    profiles.onFollowUp = start;
    await profiles.unlinkAll('a', 'close');
    expect(start).not.toHaveBeenCalled();
    expect(profiles.hasFollowUp('next')).toBe(true);
    await profiles.unlinkAll('a', 'archive');
    await profiles.unlinkAll('a', 'archive');
    expect(start).toHaveBeenCalledExactlyOnceWith('Alice', { conversationId: 'next', workspacePath: '/repo' }, 'Review');
    expect(profiles.hasFollowUp('next')).toBe(false);
  });

  it('returns the source to the queue on handoff failure and allows a retry', async () => {
    const { rotation, events, commit } = await fixture();
    rotation.startHandoff('Alice', 'a', async () => {
      throw new Error('No model available');
    });
    await vi.waitFor(() => expect(events).toContainEqual({ user: 'Alice', event: { type: 'rotation_error', message: expect.stringContaining('No model available') } }));
    expect(commit).not.toHaveBeenCalled();
    expect(rotation.workRows('Alice')[0]).toMatchObject({ conversationId: 'a', phase: 'done' });
    rotation.startHandoff('Alice', 'a', async () => {});
    await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
  });

  it('cancels a stale handoff instead of sending a brief or archiving new work', async () => {
    const { rotation, events, commit, rows } = await fixture();
    const sent = vi.fn();
    rotation.startHandoff('Alice', 'a', async (checkSource) => {
      rows.set('a', { phase: 'working', revision: 'new', since: 20 });
      checkSource();
      sent();
    });
    await vi.waitFor(() => expect(events.some(({ event }) => event.type === 'rotation_error')).toBe(true));
    expect(sent).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it('cancels a scheduled prompt on manual unpark', async () => {
    const { rotation, profiles } = await fixture();
    const start = vi.fn();
    profiles.onFollowUp = start;
    await rotation.action('Alice', { op: 'follow_up', conversationId: 'a', message: 'Review' });
    await rotation.action('Alice', { op: 'park', conversationId: 'next', park: null });
    await profiles.unlinkAll('a', 'archive');
    expect(start).not.toHaveBeenCalled();
  });

  it('orders both queues by the work handoff, not selection; parking is personal and survives restart', async () => {
    const { rotation } = await fixture();
    await rotation.action('Alice', { op: 'park', conversationId: 'b', park: { kind: 'manual' } });
    const { rotation: after } = await fixture();
    const snapshot = await after.snapshot('Alice');
    expect(snapshot.rows.map((x) => x.conversationId)).toEqual(['a', 'c', 'b']);
    expect(snapshot.rows[2].park).toEqual({ kind: 'manual' });
    expect((await after.snapshot('Bob')).rows[0].park).toBeUndefined();
    await expect(after.action('Bob', { op: 'lock', conversationId: 'a', locked: true })).rejects.toThrow();
  });
  it('persists the advance delay per profile and defaults to immediate switching', async () => {
    const { rotation } = await fixture();
    await rotation.action('Alice', { op: 'auto', enabled: true, delaySeconds: 5 });
    const { rotation: after } = await fixture();
    expect((await after.snapshot('Alice')).delaySeconds).toBe(5);
    expect((await after.snapshot('Bob')).delaySeconds).toBe(0);
  });
  it('persists the work queue display order per profile without changing rotation order', async () => {
    const { rotation } = await fixture();
    const before = await rotation.snapshot('Alice');
    expect(before.queuePriorityPosition).toBe('bottom');
    const action = { op: 'preferences', queuePriorityPosition: 'top' } as const;
    expect(isPimoteCommandEnvelope({ type: 'rotation_action', action })).toBe(true);
    await rotation.action('Alice', action);
    await rotation.action('Alice', { op: 'auto', enabled: false });
    const { rotation: after } = await fixture();
    expect(await after.snapshot('Alice')).toMatchObject({ queuePriorityPosition: 'top', rows: before.rows, autoAdvance: false });
    expect((await after.snapshot('Bob')).queuePriorityPosition).toBe('bottom');
    await after.action('Alice', { op: 'preferences', queuePriorityPosition: 'bottom' });
    expect(await after.snapshot('Alice')).toMatchObject({ queuePriorityPosition: 'bottom', autoAdvance: false });
  });
  it('persists the desktop transcript width and full-width choice per profile', async () => {
    const { rotation } = await fixture();
    const transcriptWidth = { pixels: 1100, fullWidth: true };
    const action = { op: 'preferences', transcriptWidth } as const;
    expect(isPimoteCommandEnvelope({ type: 'rotation_action', action })).toBe(true);
    await rotation.action('Alice', action);
    await rotation.action('Alice', { op: 'preferences', parkMinutes: 90 });
    const { rotation: after } = await fixture();
    expect((await after.snapshot('Alice')).transcriptWidth).toEqual(transcriptWidth);
    expect((await after.snapshot('Bob')).transcriptWidth).toEqual({ pixels: 852, fullWidth: false });
  });
  it('remembers the quick park duration per user without overwriting other preferences', async () => {
    const { rotation } = await fixture();
    const costBands = [1, 2, 3, 4] as const;
    await rotation.action('Alice', { op: 'preferences', costBands });
    await rotation.action('Alice', { op: 'preferences', parkMinutes: 45 });
    await rotation.action('Alice', { op: 'auto', enabled: false });
    const { rotation: after } = await fixture();
    expect(await after.snapshot('Alice')).toMatchObject({ parkMinutes: 45, costBands, autoAdvance: false });
    expect((await after.snapshot('Bob')).parkMinutes).toBe(60);
  });
  it('keeps personal cost colors across restarts and independent auto-advance edits', async () => {
    const { rotation } = await fixture();
    const costBands = [0.5, 2, 10, 40] as const;
    await rotation.action('Alice', { op: 'preferences', costBands, enabled: false, delaySeconds: 5 });
    await rotation.action('Alice', { op: 'auto', enabled: true });
    const { rotation: after } = await fixture();
    expect(await after.snapshot('Alice')).toMatchObject({ costBands, autoAdvance: true, delaySeconds: 5 });
    expect((await after.snapshot('Bob')).costBands).toBeUndefined();
  });
  it('returns only the sender to rotation even with auto-advance disabled and the conversation locked', async () => {
    const { rotation } = await fixture();
    await rotation.action('Alice', { op: 'auto', enabled: false });
    await rotation.action('Alice', { op: 'lock', conversationId: 'b', locked: true });
    for (const user of ['Alice', 'Bob']) {
      await rotation.action(user, { op: 'park', conversationId: 'b', park: { kind: 'manual' } });
    }
    await rotation.messageSent('Alice', 'b');
    const row = (await rotation.snapshot('Alice')).rows.find((item) => item.conversationId === 'b');
    expect(row?.locked).toBe(true);
    expect(row?.park).toBeUndefined();
    expect((await rotation.snapshot('Bob')).rows[0].park).toEqual({ kind: 'manual' });
  });
  it('reports rejected preference writes without leaving the conversation parked or advancing', async () => {
    const { rotation, events } = await fixture();
    const path = join(directory, 'profiles.json');
    await rm(path);
    await mkdir(path);
    await expect(rotation.action('Alice', { op: 'auto', enabled: false })).rejects.toThrow();
    await expect(rotation.action('Alice', { op: 'park', conversationId: 'a', park: { kind: 'manual' } })).rejects.toThrow();
    expect(events).toEqual([]);
    const snapshot = await rotation.snapshot('Alice');
    expect(snapshot.autoAdvance).toBe(true);
    expect(snapshot.rows.some((x) => x.park)).toBe(false);
  });
  it('waits through close and restart, then releases each archived conversation once', async () => {
    const { rotation, profiles } = await fixture();
    const park = (conversationIds: Array<string>) => rotation.action('Alice', { op: 'park', conversationId: 'a', park: { kind: 'conversations', conversationIds } });
    await expect(park(['a'])).rejects.toThrow();
    await expect(park(['missing'])).rejects.toThrow();
    await park(['b', 'c']);
    await profiles.unlink('Alice', 'b');
    const after = await fixture();
    const parked = async () => (await after.rotation.snapshot('Alice')).rows.find((row) => row.conversationId === 'a')?.park;
    expect(await parked()).toEqual({ kind: 'conversations', conversationIds: ['b', 'c'] });
    await after.profiles.unlink('Alice', 'b');
    expect(await after.profiles.unlinkAll('b', 'archive')).toContain('Alice');
    expect(await parked()).toEqual({ kind: 'conversations', conversationIds: ['c'] });
    await after.profiles.link('Alice', { conversationId: 'b', workspacePath: '/repo' });
    await after.profiles.unlinkAll('c', 'archive');
    expect(await parked()).toBeUndefined();
  });
  it.each(['conversations', 'tasks'])('waits for all mixed dependencies across restart when %s are archived first', async (first) => {
    const { rotation } = await fixture();
    const park = { kind: 'mixed' as const, conversationIds: ['b', 'c'], taskIds: ['other'] };
    const action = { op: 'park', conversationId: 'a', park } as const;
    expect(isPimoteCommandEnvelope({ type: 'rotation_action', action })).toBe(true);
    await expect(rotation.action('Alice', { ...action, park: { ...action.park, conversationIds: ['a'] } })).rejects.toThrow();
    await expect(rotation.action('Alice', { ...action, park: { ...action.park, taskIds: ['missing'] } })).rejects.toThrow();
    await rotation.action('Alice', action);
    const after = await fixture();
    const parked = async () => (await after.rotation.snapshot('Alice')).rows.find((row) => row.conversationId === 'a')?.park;
    expect(await parked()).toEqual(park);
    await after.profiles.unlinkAll('b', 'archive');
    expect(await parked()).toEqual({ ...park, conversationIds: ['c'] });
    const archiveTask = async () => {
      const old = after.activeTasks.splice(0);
      await after.rotation.tasksChanged();
      after.activeTasks.push(...old);
    };
    if (first === 'conversations') {
      await after.profiles.unlinkAll('c', 'archive');
      expect(await parked()).toEqual({ kind: 'tasks', taskIds: ['other'] });
      await archiveTask();
    } else {
      await archiveTask();
      expect(await parked()).toEqual({ kind: 'conversations', conversationIds: ['c'] });
      await after.profiles.unlinkAll('c', 'archive');
    }
    expect(await parked()).toBeUndefined();
  });
  it('wakes for elapsed time or after the final selected task is archived', async () => {
    const { rotation, events, activeTasks } = await fixture();
    await rotation.action('Alice', { op: 'park', conversationId: 'b', park: { kind: 'until', at: Date.now() + 1000 } });
    await rotation.action('Alice', { op: 'park', conversationId: 'a', park: { kind: 'tasks', taskIds: ['other'] } });
    events.length = 0;
    await vi.advanceTimersByTimeAsync(1010);
    expect(events).toContainEqual({ user: 'Alice', event: { type: 'rotation_changed' } });
    expect((await rotation.snapshot('Alice')).rows.filter((x) => x.park).map((x) => x.conversationId)).toEqual(['a']);
    const old = activeTasks.splice(0);
    await rotation.tasksChanged();
    activeTasks.push(...old);
    expect((await rotation.snapshot('Alice')).rows.some((x) => x.park)).toBe(false);
  });
  it('drops the deferred jump on departure and advances normally on the next send', async () => {
    const { rotation, events } = await fixture();
    await rotation.action('Alice', { op: 'lock', conversationId: 'b', locked: true });
    await rotation.dispatch('b', ['Alice']);
    await rotation.action('Alice', { op: 'lock', conversationId: 'b', locked: false, leaving: true });
    expect(events.filter(({ event }) => event.type === 'rotation_advance')).toHaveLength(0);
    await rotation.dispatch('b', ['Alice']);
    expect(events.filter(({ event }) => event.type === 'rotation_advance')).toHaveLength(1);
  });

  it('only advances contributors, and consumes exactly one delivery per lock interval', async () => {
    const { rotation, events } = await fixture();
    const setLock = (locked: boolean) => rotation.action('Alice', { op: 'lock', conversationId: 'b', locked });
    const advances = () => events.filter((x) => x.event.type === 'rotation_advance').map((x) => x.user);
    await setLock(true);
    await setLock(false);
    expect(advances()).toEqual([]);
    await setLock(true);
    await rotation.dispatch('b', ['Bob']);
    expect(advances()).toEqual(['Bob']);
    await rotation.dispatch('b', ['Alice']);
    await rotation.dispatch('b', ['Alice']);
    expect(advances()).toEqual(['Bob']);
    await setLock(false);
    await setLock(false);
    expect(advances()).toEqual(['Bob', 'Alice']);
    await rotation.action('Alice', { op: 'auto', enabled: false });
    const { rotation: after, events: result } = await fixture();
    await after.dispatch('b', ['Alice', 'Bob']);
    expect(result.filter((x) => x.event.type === 'rotation_advance').map((x) => x.user)).toEqual(['Bob']);
  });
  it('retains a locked dispatch for a peer even when the mapped user has auto-advance off', async () => {
    const { rotation, events } = await fixture(['Alice']);
    for (const user of ['Alice', 'Bob']) {
      await rotation.action(user, { op: 'auto', enabled: false });
      await rotation.action(user, { op: 'lock', conversationId: 'b', locked: true });
    }
    await rotation.dispatch('b', ['Alice', 'Bob']);
    await rotation.action('Bob', { op: 'auto', enabled: true });
    for (const user of ['Alice', 'Bob']) {
      await rotation.action(user, { op: 'lock', conversationId: 'b', locked: false });
    }
    expect(events.filter(({ event }) => event.type === 'rotation_advance')).toEqual([{ user: 'Alice', event: { type: 'rotation_advance', sourceId: 'b', reason: 'unlock' } }]);
  });
  it('never publishes a countdown for a solo task archive, even during cleanup', async () => {
    const { rotation, commit, connected, events } = await fixture();
    connected.delete('Bob');
    const cleaning = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    commit.mockImplementationOnce(async (_path, _action, admit) => {
      cleaning.resolve();
      await finish.promise;
      admit?.();
    });
    const request = rotation.action('Alice', { ...archive, scope: 'task', token: 'token' });
    await cleaning.promise;
    try {
      expect((await rotation.snapshot('Alice')).archives).toEqual([]);
    } finally {
      finish.resolve();
      await request;
    }
    expect(events.map(({ event }) => event.type)).not.toContain('rotation_archives');
  });
  it('lets another affected participant hold, resume or cancel the whole scope; new work cancels too', async () => {
    const { rotation, commit, events } = await fixture();
    const request = { ...archive, scope: 'task' as const, token: 'token' };
    await rotation.action('Alice', request);
    expect(events).toContainEqual({ user: 'Bob', event: { type: 'rotation_archives', archives: [expect.objectContaining({ scope: 'task', by: 'Alice' })] } });
    const [pending] = (await rotation.snapshot('Bob')).archives;
    expect(() => rotation.assertManualArchive('b', 'Bob')).toThrow();
    expect(() => rotation.assertManualArchive('a')).toThrow();
    await expect(rotation.action('Outsider', { op: 'control', id: pending.id, action: 'now' })).rejects.toThrow();
    await rotation.action('Bob', { op: 'control', id: pending.id, action: 'hold' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(commit).not.toHaveBeenCalled();
    await rotation.action('Alice', { op: 'control', id: pending.id, action: 'resume' });
    await rotation.action('Bob', { op: 'control', id: pending.id, action: 'cancel' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(commit).not.toHaveBeenCalled();
    await rotation.action('Alice', request);
    rotation.changed('b');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(commit).not.toHaveBeenCalled();
    expect((await rotation.snapshot('Alice')).archives).toEqual([]);
    await rotation.action('Alice', request);
    rotation.changed('late-sibling', '/repo');
    expect((await rotation.snapshot('Bob')).archives).toEqual([]);
    await rotation.action('Alice', request);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(commit).toHaveBeenCalledTimes(1);
  });
  it('rejects unsupported or ambiguous operations on the wire', () => {
    for (const action of [
      { op: 'archive', scope: 'task', conversationId: 'a', revision: 'a1' },
      { ...archive, scope: 'task', token: 'task', abort: true },
      { ...archive, abort: 'true' },
      { op: 'auto', enabled: 'false' },
      { op: 'auto', enabled: true, delaySeconds: -1 },
      { op: 'preferences', parkMinutes: 45, queuePriorityPosition: 'middle' },
      { op: 'preferences', transcriptWidth: { pixels: 0, fullWidth: false } },
      { op: 'preferences', transcriptWidth: { pixels: 852, fullWidth: 'false' } },
      { op: 'preferences', parkMinutes: 0 },
      { op: 'preferences', parkMinutes: 1.5 },
      { op: 'preferences', parkMinutes: '60' },
      { op: 'preferences', costBands: [1, 2, 3] },
      { op: 'preferences', costBands: [0, 2, 3, 4] },
      { op: 'preferences', costBands: [1, 2, 3, 3] },
      { op: 'preferences', costBands: [3, 2, 4, 5] },
      { op: 'park', conversationId: 'b', park: { kind: 'manual', surplus: { ignored: true } } },
      { op: 'park', conversationId: 'b', park: { kind: 'tasks', taskIds: [] } },
      { op: 'park', conversationId: 'b', park: { kind: 'mixed', taskIds: ['other'], conversationIds: [] } },
      { op: 'park', conversationId: 'b', park: { kind: 'mixed', taskIds: [null], conversationIds: ['a'] } },
      { op: 'lock', conversationId: 'a', locked: 1 },
      null,
    ]) {
      expect(isPimoteCommandEnvelope({ type: 'rotation_action', action })).toBe(false);
    }
  });
});
