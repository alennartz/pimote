import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { RotationArchive, RotationSnapshot } from '../../../shared/dist/index.js';
import { qualifyId, qualifyPath } from './identity.js';
import { Profile, ProfileStore } from './profile.js';
import type { Frame, Request } from './wire.js';

const remote = '8cc282e8-a2ea-4817-9783-5014d9e87b90';
const remoteId = (id: string) => qualifyId(remote, id);
const remoteSession = remoteId('same');
const remoteWorkspace = qualifyPath(remote, '/repo');

function burst(origin: string, ids = ['same']): Frame {
  return {
    type: 'user_sessions_changed',
    sessions: ids.map((id) => ({ sessionId: qualifyId(origin, id), workspacePath: qualifyPath(origin, '/repo') })),
    order: ids,
    views: origin && ids.includes('same') ? [{ sessionId: remoteId('child'), rootSessionId: remoteSession, path: ['agent'], workspacePath: remoteWorkspace }] : [],
    selectedThemeId: origin ? 'other' : 'ours',
    selectedSessionId: origin ? remoteSession : null,
    fresh: false,
    orderVersion: 22,
  };
}

function browser(store: ProfileStore, request: Request = async () => ({ success: true })) {
  const events: Array<Frame> = [];
  const origins = ['', remote];
  const profile = new Profile(
    (event) => events.push(event),
    request,
    () => origins,
    store,
    'alice',
  );
  const facts = () => events.filter((event) => event.type === 'user_sessions_changed');
  return { profile, facts, events, origins };
}

it('restores one merged set, shares versioned order and selection across devices, and retains positions through an outage', async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), 'federation-profile-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'profiles.json');
  const store = new ProfileStore(path);
  const first = browser(store);
  const other = browser(store);
  await store.ready;
  for (const { profile, facts } of [first, other]) {
    profile.event(remote, burst(remote));
    expect(facts()).toEqual([]);
    profile.event('', burst(''));
    expect(facts()).toMatchObject([
      {
        order: ['same', remoteSession],
        sessions: [
          { sessionId: 'same', workspacePath: '/repo' },
          { sessionId: remoteSession, workspacePath: remoteWorkspace },
        ],
        views: [{ rootSessionId: remoteSession, path: ['agent'] }],
        selectedThemeId: 'ours',
        selectedSessionId: null,
        orderVersion: 0,
      },
    ]);
  }
  const reorder = { type: 'reorder_sessions', order: [remoteSession, 'unknown', remoteSession], baseVersion: 0 };
  expect(await first.profile.command(reorder)).toMatchObject({ data: { accepted: true, orderVersion: 1 } });
  expect(first.facts()).toHaveLength(1);
  expect(other.facts().at(-1)).toMatchObject({ order: [remoteSession, 'same'], orderVersion: 1 });
  expect(await other.profile.command({ ...reorder, order: ['same'] })).toMatchObject({ data: { accepted: false, orderVersion: 1 } });
  expect(other.facts().at(-1)).toMatchObject({ order: [remoteSession, 'same'] });
  await first.profile.command({ type: 'view_session', sessionId: remoteSession, automatic: true });
  expect(other.facts().at(-1)).toMatchObject({ selectedSessionId: remoteSession, automatic: true });
  first.profile.close();
  other.profile.close();

  const reopened = new ProfileStore(path);
  const { profile, facts, origins } = browser(reopened);
  await reopened.ready;
  profile.event('', burst(''));
  profile.event(remote, burst(remote));
  expect(facts().at(-1)).toMatchObject({ order: [remoteSession, 'same'], orderVersion: 1, selectedSessionId: remoteSession });
  origins.pop();
  profile.disconnected(remote);
  expect(facts().at(-1)).toMatchObject({ order: ['same'], views: [], selectedSessionId: null });
  origins.push(remote);
  profile.event(remote, burst(remote));
  expect(facts().at(-1)).toMatchObject({ order: [remoteSession, 'same'], selectedSessionId: remoteSession });
  const count = facts().length;
  profile.event('', { ...burst('', ['same', 'new']), federationSilent: true });
  expect(facts()).toHaveLength(count);
  profile.event(remote, burst(remote, []));
  expect(facts().at(-1)).toMatchObject({ order: ['same', 'new'], selectedSessionId: null });
  await profile.command({ type: 'view_session', sessionId: 'new' });
  profile.close();
});

function countdown(origin: string): RotationArchive {
  return { id: 'archive', sessionIds: [qualifyId(origin, 'same')], scope: 'session', by: 'alice', deadline: 123, held: false };
}

function snapshot(origin: string): RotationSnapshot {
  return {
    autoAdvance: !!origin,
    delaySeconds: origin ? 12 : 2,
    rows: [
      {
        sessionId: qualifyId(origin, 'same'),
        workspacePath: qualifyPath(origin, '/repo'),
        phase: origin ? 'waiting' : 'done',
        revision: 'token',
        since: origin ? 200 : 100,
        task: { id: 'task', name: 'Shared name', allDone: false, remaining: 2, token: 'token' },
        park: { kind: 'tasks', taskIds: ['other'] },
      },
    ],
    tasks: [{ id: 'other', path: '/other', primary: '/repo', name: 'Other' }],
    archives: [countdown(origin)],
  };
}

it('merges the queue by handoff priority, keeps live countdowns separate, and routes actions to their owners', async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), 'federation-rotation-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const calls: Array<[string, Frame]> = [];
  const unavailable = new Set<string>();
  const store = new ProfileStore(join(dir, 'profiles.json'));
  await store.ready;
  const { profile, events } = browser(store, async (origin, command) => {
    calls.push([origin, command]);
    if (unavailable.has(origin)) {
      return { success: false, error: 'Offline' };
    }
    return { success: true, data: command.type === 'get_rotation' ? snapshot(origin) : undefined };
  });
  const response = await profile.command({ type: 'get_rotation' });
  expect(response?.data).toMatchObject({
    autoAdvance: false,
    delaySeconds: 2,
    rows: [{ sessionId: remoteSession, task: { id: remoteId('task') }, park: { taskIds: [remoteId('other')] } }, { sessionId: 'same' }],
    tasks: [{ id: 'other' }, { id: remoteId('other'), path: qualifyPath(remote, '/other'), primary: remoteWorkspace }],
    archives: expect.arrayContaining([expect.objectContaining({ id: remoteId('archive') }), expect.objectContaining({ id: 'archive' })]),
  });
  profile.event(remote, { type: 'rotation_archives', archives: [{ ...countdown(remote), held: true }] });
  expect(events.at(-1)).toMatchObject({
    type: 'rotation_archives',
    archives: expect.arrayContaining([countdown(''), { ...countdown(remote), id: remoteId('archive'), held: true }]),
  });
  const act = (action: Frame) => profile.command({ type: 'rotation_action', action });
  await act({ op: 'control', id: remoteId('archive'), action: 'hold' });
  expect(calls.at(-1)).toMatchObject([remote, { action: { id: 'archive' } }]);
  await act({ op: 'lock', sessionId: remoteSession, locked: true });
  expect(calls.at(-1)).toMatchObject([remote, { action: { sessionId: remoteSession, locked: true } }]);
  await act({ op: 'park', sessionId: remoteSession, park: { kind: 'tasks', taskIds: [remoteId('other')] } });
  expect(calls.at(-1)).toMatchObject([remote, { action: { park: { taskIds: ['other'] } } }]);
  const count = calls.length;
  expect(await act({ op: 'park', sessionId: remoteSession, park: { kind: 'sessions', sessionIds: ['same'] } })).toMatchObject({ success: false });
  expect(calls).toHaveLength(count);
  await act({ op: 'auto', enabled: true });
  expect(calls.at(-1)).toMatchObject(['', { action: { enabled: true } }]);
  unavailable.add(remote);
  expect(await profile.command({ type: 'get_rotation' })).toMatchObject({ success: true, data: snapshot('') });
  expect(await act({ op: 'lock', sessionId: remoteSession, locked: true })).toMatchObject({ success: false, error: 'Offline' });
  profile.close();
});
