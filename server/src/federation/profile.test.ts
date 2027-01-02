import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { PimoteCommand, PimoteEvent, RotationAction, RotationArchive, RotationSnapshot, UserConversationsChangedEvent } from '../../../shared/dist/index.js';
import { qualifyId, qualifyPath } from './identity.js';
import { Profile, ProfileStore, peerRotation } from './profile.js';
import type { Request } from './wire.js';

const remote = '8cc282e8-a2ea-4817-9783-5014d9e87b90';
const remoteId = (id: string) => qualifyId(remote, id);
const remoteConversation = remoteId('same');
const remoteWorkspace = qualifyPath(remote, '/repo');

function burst(origin: string, ids = ['same']): UserConversationsChangedEvent {
  return {
    type: 'user_conversations_changed',
    conversations: ids.map((conversationId) => ({ conversationId, workspacePath: '/repo' })),
    order: ids,
    views: origin && ids.includes('same') ? [{ conversationId: 'child', rootConversationId: 'same', path: ['agent'], workspacePath: '/repo' }] : [],
    selectedThemeId: origin ? 'other' : 'ours',
    selectedConversationId: origin && ids.includes('same') ? 'same' : null,
    fresh: false,
    orderVersion: 22,
  };
}

function browser(store: ProfileStore, request: Request = async () => ({ success: true })) {
  const events: Array<PimoteEvent> = [];
  const origins = ['', remote];
  const profile = new Profile(
    (event) => events.push(event),
    request,
    () => origins,
    store,
    'alice',
    () => true,
  );
  const facts = () => events.filter((event) => event.type === 'user_conversations_changed');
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
        order: ['same', remoteConversation],
        conversations: [
          { conversationId: 'same', workspacePath: '/repo' },
          { conversationId: remoteConversation, workspacePath: remoteWorkspace },
        ],
        views: [{ conversationId: remoteId('child'), rootConversationId: remoteConversation, path: ['agent'], workspacePath: remoteWorkspace }],
        selectedThemeId: 'ours',
        selectedConversationId: null,
        orderVersion: 0,
      },
    ]);
  }
  const reorder: PimoteCommand = { type: 'reorder_conversations', order: [remoteConversation, 'unknown', remoteConversation], baseVersion: 0 };
  expect(await first.profile.command(reorder)).toMatchObject({ data: { accepted: true, orderVersion: 1 } });
  expect(first.facts()).toHaveLength(1);
  expect(other.facts().at(-1)).toMatchObject({ order: [remoteConversation, 'same'], orderVersion: 1 });
  expect(await other.profile.command({ ...reorder, order: ['same'] })).toMatchObject({ data: { accepted: false, orderVersion: 1 } });
  expect(other.facts().at(-1)).toMatchObject({ order: [remoteConversation, 'same'] });
  await first.profile.command({ type: 'view_conversation', conversationId: remoteConversation, automatic: true });
  expect(other.facts().at(-1)).toMatchObject({ selectedConversationId: remoteConversation, automatic: true });
  first.profile.close();
  other.profile.close();

  const reopened = new ProfileStore(path);
  const { profile, facts, origins } = browser(reopened);
  await reopened.ready;
  profile.event('', burst(''));
  profile.event(remote, burst(remote));
  expect(facts().at(-1)).toMatchObject({ order: [remoteConversation, 'same'], orderVersion: 1, selectedConversationId: remoteConversation });
  origins.pop();
  profile.disconnected(remote);
  expect(facts().at(-1)).toMatchObject({ order: ['same'], views: [], selectedConversationId: null });
  origins.push(remote);
  profile.event(remote, burst(remote));
  expect(facts().at(-1)).toMatchObject({ order: [remoteConversation, 'same'], selectedConversationId: remoteConversation });
  const count = facts().length;
  profile.event('', { ...burst('', ['same', 'new']), federationSilent: true });
  expect(facts()).toHaveLength(count);
  profile.event(remote, burst(remote, []));
  expect(facts().at(-1)).toMatchObject({ order: ['same', 'new'], selectedConversationId: null });
  await profile.command({ type: 'view_conversation', conversationId: 'new' });
  profile.close();
});

const countdown: RotationArchive = { id: 'archive', conversationIds: ['same'], scope: 'conversation', by: 'alice', deadline: 123, held: false };

function snapshot(origin: string): RotationSnapshot {
  return {
    autoAdvance: !!origin,
    delaySeconds: origin ? 12 : 2,
    guestRuns: [{ conversationId: 'same', agentId: origin || 'local-agent', name: 'Reviewer' }],
    workItems: [{ id: origin || 'local', title: 'Follow-up', source: 'backlog', state: 'new', revision: '1', since: 0, queued: true }],
    rows: [
      {
        conversationId: 'same',
        workspacePath: '/repo',
        phase: origin ? 'blocked' : 'done',
        revision: 'token',
        since: origin ? 100 : 200,
        task: { id: 'task', name: 'Shared name', allDone: false, remaining: 2, token: 'token' },
        park: { kind: 'mixed', conversationIds: ['next'], taskIds: ['other'] },
      },
    ],
    tasks: [{ id: 'other', path: '/other', primary: '/repo', name: 'Other' }],
    archives: [countdown],
  };
}

it('merges the queue by handoff priority, keeps live countdowns separate, and routes actions to their owners', async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), 'federation-rotation-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const calls: Array<[string, PimoteCommand]> = [];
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
  expect(peerRotation(snapshot(''))).not.toHaveProperty('workItems');
  const response = await profile.command({ type: 'get_rotation' });
  expect(response?.data).toMatchObject({
    autoAdvance: false,
    delaySeconds: 2,
    guestRuns: [{ conversationId: 'same', agentId: 'local-agent', name: 'Reviewer' }],
    workItems: [{ id: 'local' }],
    rows: [
      { conversationId: 'same' },
      {
        conversationId: remoteConversation,
        workspacePath: remoteWorkspace,
        task: { id: remoteId('task') },
        park: { conversationIds: [remoteId('next')], taskIds: [remoteId('other')] },
      },
    ],
    tasks: [{ id: 'other' }, { id: remoteId('other'), path: qualifyPath(remote, '/other'), primary: remoteWorkspace }],
    archives: expect.arrayContaining([expect.objectContaining({ id: remoteId('archive') }), expect.objectContaining({ id: 'archive' })]),
  });
  const refreshing = profile.command({ type: 'get_rotation' });
  profile.event(remote, { type: 'rotation_archives', archives: [{ ...countdown, held: true }] });
  const archives = expect.arrayContaining([countdown, { ...countdown, conversationIds: [remoteConversation], id: remoteId('archive'), held: true }]);
  expect(events.at(-1)).toMatchObject({ type: 'rotation_archives', archives });
  expect(await refreshing).toMatchObject({ data: { archives } });
  const act = (action: RotationAction) => profile.command({ type: 'rotation_action', action });
  await act({ op: 'control', id: remoteId('archive'), action: 'hold' });
  expect(calls.at(-1)).toMatchObject([remote, { action: { id: 'archive' } }]);
  await act({ op: 'lock', conversationId: remoteConversation, locked: true });
  expect(calls.at(-1)).toMatchObject([remote, { action: { conversationId: 'same', locked: true } }]);
  await act({ op: 'park', conversationId: remoteConversation, park: { kind: 'mixed', conversationIds: [remoteId('next')], taskIds: [remoteId('other')] } });
  expect(calls.at(-1)).toMatchObject([remote, { action: { conversationId: 'same', park: { conversationIds: ['next'], taskIds: ['other'] } } }]);
  const count = calls.length;
  expect(await act({ op: 'park', conversationId: remoteConversation, park: { kind: 'conversations', conversationIds: ['same'] } })).toMatchObject({ success: false });
  expect(await act({ op: 'park', conversationId: 'same', park: { kind: 'tasks', taskIds: [remoteId('other')] } })).toMatchObject({ success: false });
  expect(act({ op: 'auto', enabled: true })).toBeUndefined();
  expect(act({ op: 'lock', conversationId: 'same', locked: true })).toBeUndefined();
  expect(calls).toHaveLength(count);
  unavailable.add(remote);
  expect(await profile.command({ type: 'get_rotation' })).toMatchObject({ success: true, data: snapshot('') });
  expect(await act({ op: 'lock', conversationId: remoteConversation, locked: true })).toMatchObject({ success: false, error: 'Offline' });
  profile.close();
});
