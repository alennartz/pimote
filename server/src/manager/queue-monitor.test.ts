import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createExtensionUIBridge } from '../extension-ui-bridge.js';
import { respondToSlotUi } from '../conversation-slot.js';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';
import { setup, federate } from '../../test-utils/queue-monitor.js';

const voteOptions = { collectVotes: true, blockedKind: 'question' } as const;

it('shows a focused Agent reply and can read the discussion after idle unload', async () => {
  const { dir, manager, profiles, resident, act } = await setup();
  const folder = join(dir, 'Architect');
  await mkdir(folder);
  await writeFile(join(folder, 'SOUL.md'), 'You are the architect.');
  const architect = (await manager.openAgent(folder))!;
  const conversationId = architect.id;
  await profiles.link('Alice', { conversationId, workspacePath: folder });
  resident.setResponses([fauxAssistantMessage('Use a single writer.')]);
  await architect.submit('How should we handle contention?');
  await vi.waitFor(() => expect(architect.latestReply()).toBe('Use a single writer.'));
  await act('subscribe_work_queue');
  expect((await act('switch_conversation', { conversationId })).output).toContain('Use a single writer.');
  await manager.closeConversation(conversationId);
  const read = await act('read_conversation', { conversationId });
  expect(read.error, read.output).toBe(false);
  expect(read.output).toContain('How should we handle contention?');
  expect(read.output).toContain('Use a single writer.');
  expect(manager.getAgent(conversationId)).toBeUndefined();
});

it('follows the requester’s queue by text and reuses its focus for a queue call', async () => {
  const { act, start, alice, bob, open, chat } = await setup();
  const second = await open('Alice');
  const first = await act('subscribe_work_queue');
  expect(first.error).toBe(false);
  expect(first.output).toContain(alice.session.sessionId);
  expect(first.output).not.toContain(bob.session.sessionId);
  expect(first.prompts[0]).toContain('Your custom Manager instructions.');
  expect(first.prompts[0]).not.toContain('<work_queue>');
  expect(first.prompts[1]).toContain('<work_queue>');
  const overview = await act('get_rotation');
  expect(overview.output).toContain(alice.session.sessionId);
  expect(overview.output).not.toContain(chat.id);
  expect((await act('switch_conversation', { conversationId: second.session.sessionId })).error).toBe(false);
  const call = await start();
  expect(call.snapshot).toContain(second.session.sessionId);
  expect(call.snapshot).not.toContain(alice.session.sessionId);
  call.release();
  expect((await act('peek_conversation')).output).toContain(second.session.sessionId);
  const stop = await act('unsubscribe_work_queue');
  expect(stop.error).toBe(false);
  expect(stop.prompts[1]).not.toContain('<work_queue>');
  expect((await act('peek_conversation')).error).toBe(true);
});

it('does not grant queue authority to another person, agent messages or a tool-supplied username', async () => {
  const { act, start, profiles, chat, alice } = await setup();
  await profiles.link('Bob', { conversationId: chat.id, workspacePath: chat.folder });
  await start();
  await expect(start('Bob')).rejects.toThrow();
  expect((await act('unsubscribe_work_queue', {}, 'Bob')).error).toBe(true);
  expect((await act('unsubscribe_work_queue', {}, '')).error).toBe(true);
  expect((await act('peek_conversation', {}, 'Bob')).error).toBe(true);
  await act('set_conversation_lock', { conversationId: alice.session.sessionId, locked: true, username: 'Alice' }, 'Bob');
  expect(profiles.schedule('Alice')).toEqual([]);
  expect((await act('peek_conversation')).output).toContain(alice.session.sessionId);
});

it.each(['ordinary', 'subscribed'])('keeps a later subscriber parked after a pending dispatch (%s)', async (mode) => {
  const { act, start, profiles, rotation, bob, delivery } = await setup();
  const conversationId = bob.session.sessionId;
  await profiles.link('Alice', { conversationId, workspacePath: bob.workspacePath });
  await rotation.action('Bob', { op: 'park', conversationId, park: { kind: 'manual' } });
  const original = mode === 'subscribed' ? await start('Alice') : undefined;
  const sent = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  vi.spyOn(delivery, 'receive').mockImplementationOnce(async () => {
    sent.resolve();
    await acknowledge.promise;
    return { success: true, data: { outcome: 'started' } };
  });
  const sending = act('send_message', { conversationId, message: 'Please run the tests.' });
  await sent.promise;
  original?.release();
  const replacement = await start('Bob');
  acknowledge.resolve();
  expect((await sending).error).toBe(false);
  expect(rotation.workRows('Bob')).toMatchObject([{ conversationId, parked: true }]);
  replacement.release();
});

it('releases failed activations without removing an existing subscription', async () => {
  const { start, act } = await setup();
  const attempt = async () => {
    const controller = new AbortController();
    const pending = start('Alice', controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();
  };
  await attempt();
  expect((await act('peek_conversation')).error).toBe(true);
  expect((await act('subscribe_work_queue')).error).toBe(false);
  await attempt();
  expect((await act('peek_conversation')).error).toBe(false);
});

it('withdraws only the subscription acquired by the call and forgets it on runtime shutdown', async () => {
  const { act, start, profiles, chat, restart } = await setup();
  await profiles.unlink('Alice', chat.id);
  const call = await start();
  expect((await act('peek_conversation')).error).toBe(false);
  call.release();
  expect((await act('peek_conversation')).error).toBe(true);
  await profiles.link('Alice', { conversationId: chat.id, workspacePath: chat.folder });
  const stale = await start();
  await act('unsubscribe_work_queue');
  await act('subscribe_work_queue');
  stale.release();
  expect((await act('peek_conversation')).error).toBe(false);
  await profiles.unlink('Alice', chat.id);
  expect((await act('peek_conversation')).error).toBe(true);
  await profiles.link('Alice', { conversationId: chat.id, workspacePath: chat.folder });
  await act('subscribe_work_queue');
  await restart();
  expect((await act('peek_conversation')).error).toBe(true);
  expect((await act('subscribe_work_queue')).error).toBe(false);
});

it('shares one focus across mapped queues and closes the remote watch on unsubscribe', async () => {
  const local = await setup();
  const remote = await federate(local);
  const source = await remote.open('Laptop');
  const hidden = await remote.open('Alice');
  const conversationId = remote.id + '~' + source.session.sessionId;
  local.faux.setResponses([fauxAssistantMessage('Finished the comparison.')]);
  await source.session.prompt('Compare the SQLite migrations.');
  await source.session.waitForIdle();
  const first = await local.act('subscribe_work_queue');
  expect(first.output).toContain('Finished the comparison.');
  expect(first.output).not.toContain('SQLite migrations');
  expect(first.output).not.toContain(hidden.session.sessionId);
  expect((await local.act('read_conversation', { conversationId })).output).toContain('SQLite migrations');
  await local.act('set_conversation_lock', { conversationId, locked: true });
  expect(remote.profiles.schedule('Laptop')).toContainEqual(expect.objectContaining({ conversationId: source.session.sessionId, locked: true }));
  expect(remote.subscriptions.hasPeer('Laptop')).toBe(true);
  await local.act('unsubscribe_work_queue');
  await vi.waitFor(() => expect(remote.subscriptions.hasPeer('Laptop')).toBe(false));
});

it.each(['local', 'remote'])('starts and reads a %s external conversation only in the monitored profile', async (origin) => {
  const local = await setup();
  const remote = origin === 'remote' ? await federate(local) : undefined;
  const target = remote ?? local;
  const username = remote ? 'Laptop' : 'Alice';
  if (remote) {
    await remote.open(username);
  }
  const external = await target.installFixtureHarness();
  const { release } = await local.start();
  const workspacePath = remote ? `/.pimote/${remote.id}${remote.dir}` : local.dir;
  const start = await local.act('start_conversation', { workspacePath, harnessId: 'fixture', firstMessage: 'Migration plan' });
  expect(start.error, start.output).toBe(false);
  const [{ id }] = external.summaries();
  const conversationId = `${target.id}~${id}`;
  expect(start.output).toContain(conversationId);
  expect(target.profiles.holders(new Set([id]))).toEqual([username]);
  await vi.waitFor(() => expect(external.getSummary(id)).toMatchObject({ liveStatus: 'idle', messageCount: 2 }));
  await external.close(id);
  expect((await local.act('read_conversation', { conversationId })).output).toContain('Reviewed: Migration plan');
  expect(external.getLive(id)).toBeUndefined();
  await target.profiles.unlink(username, id);
  expect((await local.act('read_conversation', { conversationId })).error).toBe(true);
  release();
});

it('creates a task in a queued remote project under the mapped profile', async () => {
  const local = await setup();
  const remote = await federate(local);
  await remote.open('Laptop');
  const { release } = await local.start();
  const primary = '/.pimote/' + remote.id + remote.dir;
  const { output } = await local.act('create_task', { primary, name: 'Follow up' });
  expect(output).toContain(remote.id + '~task');
  const target = remote.profiles.get('Laptop').find((ref) => ref.workspacePath === join(remote.dir, 'task'));
  expect(target).toBeDefined();
  expect(output).toContain(remote.id + '~' + target!.conversationId);
  expect(local.profiles.get('Alice')).toHaveLength(2);
  release();
});

it.each(['local', 'remote'])('relays %s focused questions to the live Manager and answers only the original request', async (origin) => {
  const local = await setup();
  const remote = origin === 'remote' ? await federate(local) : undefined;
  const source = remote ? await remote.open('Laptop') : local.alice;
  const conversationId = (remote ?? local).id + '~' + source.session.sessionId;
  const dialog = createExtensionUIBridge(source);
  const call = await local.start();
  if (remote) {
    expect((await local.act('switch_conversation', { conversationId })).error).toBe(false);
  }
  const seen: Array<string> = [];
  local.resident.setResponses([
    ({ messages }) => {
      seen.push(JSON.stringify(messages));
      return fauxAssistantMessage('Which migration?');
    },
  ]);
  const first = dialog.select('Which migration?', ['A', 'B'], voteOptions);
  const requestId = [...source.slotState.pendingUiResponses.keys()][0];
  await vi.waitFor(() => expect(seen[0]).toContain(requestId));
  await vi.waitFor(() => expect(local.chat.isStreaming).toBe(false));
  const params = { conversationId, requestId, vote: { optionIndex: 1 } };
  expect((await local.act('answer_question', params)).output).toContain('answered');
  await expect(first).resolves.toBe('B');
  expect((await local.act('answer_question', params)).error).toBe(true);
  call.release();
});

it('keeps Team mentions off the shared Manager queue and rejects peer actions for them', async () => {
  const local = await setup();
  const remote = await federate(local);
  const id = randomUUID();
  const board = 'team-' + id;
  await remote.rotation.mention('Laptop', board, 'team:' + id);
  const root = local.monitor;
  const { snapshot: initial } = await local.subscriptions.monitor(root, 'Alice', { receiveConversationMessage: vi.fn() }, true);
  const peers = local.subscriptions.delivery(root, 'Alice').peers!;
  expect(initial).toMatchObject({ total: 1, rows: [{ conversationId: local.id + '~' + local.alice.session.sessionId }] });
  expect(await peers.request(remote.id, { type: 'snapshot', focused: true })).toMatchObject({ success: true, data: [] });
  expect(await peers.request(remote.id, { type: 'queue_action', action: 'rotation' })).toMatchObject({ success: true, data: { rows: [] } });
  expect(await peers.request(remote.id, { type: 'queue_action', action: 'unpark', conversationId: board })).toMatchObject({ success: false });
  local.subscriptions.unsubscribe(root);
  expect(remote.rotation.workRows('Laptop')).toMatchObject([{ conversationId: board, phase: 'waiting' }]);
});

it('uses one focus across servers and advances from a locked remote dispatch only on unlock', async () => {
  const local = await setup();
  const remote = await federate(local);
  const source = await remote.open('Laptop');
  const id = source.session.sessionId;
  const conversationId = remote.id + '~' + id;
  await remote.rotation.action('Laptop', { op: 'auto', enabled: false });
  await remote.rotation.action('Laptop', { op: 'lock', conversationId: id, locked: true });
  local.faux.setResponses([fauxAssistantMessage('Ready for review.')]);
  await source.session.prompt('First task');
  await source.session.waitForIdle();
  const root = local.monitor;
  const receiveConversationMessage = vi.fn(async () => 'started' as const);
  const { snapshot: initial } = await local.subscriptions.monitor(root, 'Alice', { receiveConversationMessage }, true);
  expect(initial).toMatchObject({ total: 2, rows: [{ conversationId, locked: true }] });
  const release = Promise.withResolvers<void>();
  try {
    void createExtensionUIBridge(local.alice).select('Local decision?', ['A', 'B'], voteOptions);
    local.faux.setResponses([
      async () => {
        await release.promise;
        return fauxAssistantMessage('Finished remotely.');
      },
    ]);
    await local.delivery.send(root, local.dir, conversationId, 'Continue.', () => local.subscriptions.delivery(root, 'Alice'));
    const current = () => local.subscriptions.view(root, 'Alice');
    await vi.waitFor(() => expect(current().rows).toMatchObject([{ conversationId, phase: 'working', locked: true }]));
    expect(receiveConversationMessage).not.toHaveBeenCalled();
    await remote.rotation.action('Laptop', { op: 'lock', conversationId: id, locked: false });
    await vi.waitFor(() =>
      expect(receiveConversationMessage).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: local.id + '~' + local.alice.session.sessionId }),
        expect.stringContaining('Local decision?'),
        expect.any(AbortSignal),
      ),
    );
    release.resolve();
    await source.session.waitForIdle();
    await vi.waitFor(() => expect(local.subscriptions.view(root, 'Alice', 'peek', conversationId).rows).toMatchObject([{ message: 'Finished remotely.' }]));
    expect(receiveConversationMessage).toHaveBeenCalledTimes(1);
    await local.rotation.action('Alice', { op: 'park', conversationId: local.alice.session.sessionId, park: { kind: 'manual' } });
    await vi.waitFor(() =>
      expect(receiveConversationMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ conversationId }),
        expect.stringContaining('Finished remotely.'),
        expect.any(AbortSignal),
      ),
    );
  } finally {
    local.subscriptions.unsubscribe(root);
    release.resolve();
    await source.session.waitForIdle();
  }
});

it('reflects a shared remote vote immediately but advances only after the agent resumes', async () => {
  const local = await setup();
  const remote = await federate(local);
  const source = await remote.open('Laptop');
  const id = source.session.sessionId;
  const conversationId = remote.id + '~' + id;
  const root = local.monitor;
  const receiveConversationMessage = vi.fn(async (_sender, _body, _signal: AbortSignal) => 'started' as const);
  const release = Promise.withResolvers<void>();
  local.faux.setResponses([
    async () => {
      await release.promise;
      return fauxAssistantMessage('Done.');
    },
  ]);
  const running = source.session.prompt('Work.');
  try {
    await vi.waitFor(() => expect(source.session.isStreaming).toBe(true));
    await local.subscriptions.monitor(root, 'Alice', { receiveConversationMessage }, true);
    local.subscriptions.view(root, 'Alice', 'switch', conversationId);
    source.observers.set('bob', { clientId: 'bob', username: 'Bob', cursor: 0, onConversationReset: null, ws: { readyState: 1, send: () => {} } });
    const dialog = createExtensionUIBridge(source).select('Which?', ['A', 'B'], voteOptions);
    const requestId = [...source.slotState.pendingUiResponses.keys()][0];
    await vi.waitFor(() => expect(receiveConversationMessage).toHaveBeenCalledTimes(1));
    const vote = { optionIndex: 1 };
    expect(await local.subscriptions.answer(root, 'Alice', conversationId, requestId, vote)).toMatchObject({ outcome: 'voted' });
    const current = () => local.subscriptions.view(root, 'Alice');
    await vi.waitFor(() => expect(current().rows).toMatchObject([{ conversationId, questions: [{ voteCount: 1, ownVote: vote }] }]));
    expect(receiveConversationMessage.mock.calls[0][2].aborted).toBe(true);
    respondToSlotUi(source, { type: 'extension_ui_response', conversationId: id, requestId, questionControl: 'finish' }, 'bob', 'Bob');
    await dialog;
    await vi.waitFor(() => expect(current().focusedConversationId).toBe(local.id + '~' + local.alice.session.sessionId));
  } finally {
    local.subscriptions.unsubscribe(root);
    release.resolve();
    await running;
  }
});
