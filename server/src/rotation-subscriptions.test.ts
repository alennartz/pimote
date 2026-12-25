import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentText, fauxAssistantMessage, fauxProvider, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import type { QuestionSelectOptions } from '@pimote/sdk';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { QuestionVote } from '../../shared/dist/index.js';
import { parseConfig } from './config.js';
import { createExtensionUIBridge } from './extension-ui-bridge.js';
import { registerSubscriptionTools } from './manager/rotation-tools.js';
import type { PushNotificationService } from './push-notification.js';
import { Rotation } from './rotation.js';
import { RotationFacts } from './rotation-facts.js';
import { RotationSubscriptions } from './rotation-subscriptions.js';
import { PimoteSessionManager } from './session-manager.js';
import type { ManagedSlot } from './session-manager.js';
import { SessionDelivery } from './session-message.js';
import { SessionRecords } from './session-records.js';
import { respondToSlotUi } from './session-slot.js';
import { UserProfiles } from './user-profiles.js';

async function openQueue(external?: ConstructorParameters<typeof RotationSubscriptions>[6]) {
  const cwd = await mkdtemp(join(tmpdir(), 'pimote-queue-'));
  const managerRoot = join(cwd, 'manager');
  await mkdir(managerRoot);
  vi.stubEnv('PI_CODING_AGENT_DIR', join(cwd, 'agent'));
  const config = parseConfig(JSON.stringify({ roots: [cwd], managerRoot }));
  const faux = fauxProvider();
  const models = await ModelRuntime.create({ authPath: join(cwd, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  models.registerNativeProvider(faux.provider);
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue(models);
  const profiles = new UserProfiles(join(cwd, 'profiles.json'));
  const facts = new RotationFacts(join(cwd, 'rotation.json'), (id) => rotation.changed(id));
  const rotation = new Rotation({
    profiles,
    facts,
    tasks: () => [],
    participants: () => [],
    emit: (user, event) => {
      subscriptions.onRotation(user, event);
    },
    cleanup: { summary: async () => undefined, affected: async () => [], commit: async () => {} },
  });
  const push = { notify: async () => {} } as unknown as PushNotificationService;
  const delivery: SessionDelivery = new SessionDelivery(
    'local',
    () => sessions,
    undefined,
    undefined,
    (root, target) => subscriptions.sent(root, target),
  );
  const sessions = await PimoteSessionManager.create(config, push, {
    delivery,
    rotationFacts: facts,
    rotationDispatch: (id, users) => void rotation.dispatch(id, users),
    managerExtensionFactory: (pi) =>
      registerSubscriptionTools(pi, {
        subscriptions,
        listUsers: () => profiles.summaries().map(({ name }) => ({ username: name, connected: true })),
      }),
  });
  const subscriptions = new RotationSubscriptions('local', profiles, rotation, facts, sessions, new SessionRecords(), external);
  profiles.onOpenSessionsChange = () => subscriptions.refresh();
  onTestFinished(async () => {
    await sessions.dispose();
    rotation.dispose();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  });
  async function open(workspacePath: string, username = 'Alice') {
    const sessionId = await sessions.openSession(workspacePath);
    const slot = sessions.getSession(sessionId)!;
    await slot.session.setModel(faux.getModel());
    await profiles.link(username, { sessionId, workspacePath });
    return slot;
  }
  const manager = await open(managerRoot);
  const source = await open(cwd);
  source.session.setSessionName('Subject');
  const sessionId = `local~${source.session.sessionId}`;
  const call = (name: string, params: { username?: string; sessionId?: string; requestId?: string; vote?: QuestionVote; limit?: number; message?: string }, slot = manager) =>
    slot.session.state.tools.find((tool) => tool.name === `pimote_${name}`)!.execute('call', params);
  const subscribe = (username = 'Alice', slot = manager) => call('subscribe_work_queue', { username }, slot);
  const answer = (requestId: string, vote: QuestionVote, params: { username?: string; sessionId?: string } = {}) =>
    call('answer_question', { username: 'Alice', sessionId, requestId, vote, ...params });
  const notices = () => manager.session.messages.flatMap((message) => (message.role === 'custom' ? [contentText(message.content)] : []));
  return { profiles, rotation, manager, source, faux, sessionId, call, subscribe, answer, notices, open, cwd, sessions, subscriptions };
}

function ask(slot: ManagedSlot, title = 'Where next?', allowCustomAnswer = true) {
  const options: QuestionSelectOptions = { collectVotes: true, allowCustomAnswer };
  const response = createExtensionUIBridge(slot).select(title, ['A', 'B'], options);
  const requestId = [...slot.sessionState.pendingUiResponses.keys()].at(-1)!;
  return { requestId, response };
}

it('keeps independent focus, peeks without switching and brings back only the latest pending question', async () => {
  const { source, manager, sessionId, profiles, cwd, call, open, subscribe, notices, sessions, rotation } = await openQueue();
  const second = await open(cwd);
  const other = 'local~' + second.session.sessionId;
  await profiles.select('Alice', second.session.sessionId);
  const first = ask(source, 'First question');
  const args = { username: 'Alice' };
  expect((await subscribe()).structuredContent).toMatchObject({ total: 2, focusedSessionId: sessionId, rows: [{ sessionId }] });
  const stale = ask(second, 'Old choice');
  expect((await call('peek_session', { ...args, sessionId: other })).structuredContent).toMatchObject({
    focusedSessionId: sessionId,
    rows: [{ sessionId: other, questions: [{ requestId: stale.requestId }] }],
  });
  await call('answer_question', { ...args, sessionId: other, requestId: stale.requestId, vote: { optionIndex: 0 } });
  const latest = ask(second, 'Updated choice');
  await sessions.withSessionOperation(manager.session.sessionId, async () => {});
  expect(notices()).toEqual([]);
  expect((await call('switch_session', args)).structuredContent).toMatchObject({
    focusedSessionId: other,
    rows: [{ sessionId: other, questions: [{ requestId: latest.requestId }] }],
  });
  expect((await subscribe()).structuredContent).toMatchObject({ focusedSessionId: other });
  expect((await call('switch_session', { ...args, sessionId })).structuredContent).toMatchObject({
    focusedSessionId: sessionId,
    rows: [{ questions: [{ requestId: first.requestId }] }],
  });
  expect(profiles.selection('Alice')).toBe(second.session.sessionId);
  await rotation.action('Alice', { op: 'park', sessionId: second.session.sessionId, park: { kind: 'manual' } });
  expect((await call('switch_session', { ...args, sessionId: other })).isError).toBe(true);
  expect((await call('switch_session', args)).structuredContent).toMatchObject({ focusedSessionId: sessionId, rows: [] });
  expect((await call('peek_session', args)).structuredContent).toMatchObject({ rows: [{ sessionId }] });
  expect(notices()).toEqual([]);
});

it.each(['auto', 'locked', 'manual'])('rotates after a subscribed Manager dispatch according to the shared setting: %s', async (mode) => {
  const { profiles, rotation, manager, source, faux, sessionId, call, subscribe, notices, open, cwd, sessions } = await openQueue();
  const second = await open(cwd);
  const id = source.session.sessionId;
  if (mode === 'locked') {
    await rotation.action('Alice', { op: 'lock', sessionId: id, locked: true });
  } else if (mode === 'manual') {
    await rotation.action('Alice', { op: 'auto', enabled: false });
  }
  faux.setResponses([fauxAssistantMessage('Ready for review.')]);
  await source.session.prompt('First task');
  await source.session.waitForIdle();
  await subscribe();
  const question = ask(second, 'Next decision');
  const release = Promise.withResolvers<void>();
  faux.setResponses([
    async () => {
      await release.promise;
      return fauxAssistantMessage('Work finished.');
    },
    fauxAssistantMessage('Noted.'),
  ]);
  try {
    expect((await call('send_message', { sessionId: id, message: 'Please continue.' })).structuredContent).toMatchObject({ outcome: 'started' });
    await sessions.withSessionOperation(manager.session.sessionId, async () => {});
    expect(rotation.workRows('Alice').find((row) => row.sessionId === id)?.phase).toBe('working');
    if (mode !== 'auto') {
      expect(notices()).toEqual([]);
      expect((await call('peek_session', { username: 'Alice' })).structuredContent).toMatchObject({ focusedSessionId: sessionId });
    }
    if (mode === 'locked') {
      expect(profiles.schedule('Alice')).toContainEqual(expect.objectContaining({ sessionId: id, locked: true, dispatched: true }));
      await rotation.action('Alice', { op: 'lock', sessionId: id, locked: false });
    }
    if (mode === 'manual') {
      expect((await call('switch_session', { username: 'Alice' })).structuredContent).toMatchObject({ rows: [{ questions: [{ requestId: question.requestId }] }] });
    } else {
      await vi.waitFor(() => expect(notices()).toEqual([expect.stringContaining(question.requestId)]));
    }
    await manager.session.waitForIdle();
  } finally {
    release.resolve();
    await source.session.waitForIdle();
  }
  await sessions.withSessionOperation(manager.session.sessionId, async () => {});
  expect(notices().join('')).not.toContain('Work finished.');
  expect((await call('peek_session', { username: 'Alice', sessionId })).structuredContent).toMatchObject({ rows: [{ message: 'Work finished.' }] });
});

it('waits for manual navigation when a focused session is parked or removed with auto-advance disabled', async () => {
  const { source, subscribe, rotation, cwd, open, sessionId, call, profiles, notices, manager, sessions } = await openQueue();
  await rotation.action('Alice', { op: 'auto', enabled: false });
  const next = await open(cwd);
  ask(source);
  await subscribe();
  const pending = ask(next);
  await rotation.action('Alice', { op: 'park', sessionId: source.session.sessionId, park: { kind: 'manual' } });
  const args = { username: 'Alice' };
  expect((await call('peek_session', args)).structuredContent).toMatchObject({ focusedSessionId: sessionId, rows: [{ parked: true }] });
  await profiles.unlink('Alice', source.session.sessionId);
  expect((await call('peek_session', args)).structuredContent).toMatchObject({ rows: [] });
  await sessions.withSessionOperation(manager.session.sessionId, async () => {});
  expect(notices()).toEqual([]);
  expect((await call('switch_session', args)).structuredContent).toMatchObject({ rows: [{ questions: [{ requestId: pending.requestId }] }] });
});

it('does not follow another view’s dispatch or resume a countdown cancelled by locking', async () => {
  const { subscriptions, rotation, cwd, open, source, faux, sessionId, call, manager, subscribe } = await openQueue();
  await rotation.action('Alice', { op: 'auto', enabled: true, delaySeconds: 5 });
  const id = source.session.sessionId;
  await subscribe();
  ask(await open(cwd));
  const release = Promise.withResolvers<void>();
  faux.setResponses([
    async () => {
      await release.promise;
      return fauxAssistantMessage('Finished.');
    },
  ]);
  const running = source.session.prompt('From another view.');
  try {
    await vi.waitFor(() => expect(source.session.isStreaming).toBe(true));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await rotation.dispatch(id, ['Alice']);
    vi.advanceTimersByTime(6000);
    expect((await call('peek_session', { username: 'Alice' })).structuredContent).toMatchObject({ focusedSessionId: sessionId });
    await subscriptions.sent(manager.session.sessionManager, sessionId);
    await rotation.action('Alice', { op: 'lock', sessionId: id, locked: true });
    await rotation.action('Alice', { op: 'lock', sessionId: id, locked: false });
    vi.advanceTimersByTime(6000);
    expect((await call('peek_session', { username: 'Alice' })).structuredContent).toMatchObject({ focusedSessionId: sessionId });
  } finally {
    vi.useRealTimers();
    await call('unsubscribe_work_queue', {});
    release.resolve();
    await running;
  }
});

it('advances after an answer reaches the running agent and withdraws the old focus on a manual switch', async () => {
  const { manager, source, sessionId, faux, answer, open, cwd, subscribe, call, notices } = await openQueue();
  const second = await open(cwd);
  const release = Promise.withResolvers<void>();
  const blocked = async () => {
    await release.promise;
    return fauxAssistantMessage('Finished.');
  };
  faux.setResponses([blocked, blocked]);
  const running = [source.session.prompt('Start work.'), manager.session.prompt('Stay busy.')];
  try {
    await vi.waitFor(() => expect(source.session.isStreaming && manager.session.isStreaming).toBe(true));
    const first = ask(source);
    await subscribe();
    const next = ask(second, 'Decision on another project');
    await answer(first.requestId, { optionIndex: 0 });
    await expect(first.response).resolves.toBe('A');
    await vi.waitFor(() => expect(manager.session.agent.hasQueuedMessages()).toBe(true));
    expect((await call('peek_session', { username: 'Alice' })).structuredContent).toMatchObject({ rows: [{ questions: [{ requestId: next.requestId }] }] });
    await call('switch_session', { username: 'Alice', sessionId });
    expect(manager.session.agent.hasQueuedMessages()).toBe(false);
    await call('unsubscribe_work_queue', {});
  } finally {
    release.resolve();
    await Promise.all(running);
  }
  expect(notices()).toEqual([]);
});

it('reads only subscribed queue text, without waking live or reaped sessions', async () => {
  const { source, faux, sessionId, sessions, call, subscribe, open, cwd, profiles } = await openQueue();
  const elsewhere = await open(cwd, 'Bob');
  const args = { username: 'Alice', sessionId };
  const read = (limit?: number) => call('read_session', { ...args, limit });
  const long = '📚'.repeat(5000);
  faux.setResponses([
    fauxAssistantMessage(long),
    fauxAssistantMessage([fauxThinking('private reasoning'), fauxToolCall('pimote_session_done', {})]),
    fauxAssistantMessage('All done.'),
  ]);
  await source.session.prompt('Early context');
  await source.session.waitForIdle();
  const snapshot = await subscribe();
  expect(contentText(snapshot.content)).toContain(sessionId);
  expect(contentText(snapshot.content)).toContain('📚');
  expect(contentText(snapshot.content)).not.toContain(long);
  await call('unsubscribe_work_queue', {});
  await source.session.prompt('Finish.');
  await source.session.waitForIdle();
  expect((await read()).isError).toBe(true);
  await subscribe();
  expect((await call('read_session', { ...args, sessionId: elsewhere.session.sessionId })).isError).toBe(true);
  expect((await call('read_session', { ...args, username: 'Bob' })).isError).toBe(true);
  const expected = {
    sessionId,
    messages: [
      { role: 'user', text: 'Finish.' },
      { role: 'assistant', text: 'All done.' },
    ],
    truncated: true,
  };
  expect((await read(2)).structuredContent).toEqual(expected);
  const preview = await read();
  expect(preview.structuredContent).toMatchObject({ messages: [{ role: 'assistant', text: expect.stringMatching(/^(📚)+$/u) }, ...expected.messages], truncated: true });
  expect(Buffer.byteLength(contentText(preview.content))).toBeLessThan(17 * 1024);
  const id = source.session.sessionId;
  await sessions.closeSession(id);
  expect((await read(2)).structuredContent).toEqual(expected);
  expect(sessions.getSession(id)).toBeUndefined();
  await profiles.unlink('Alice', id);
  expect((await read()).isError).toBe(true);
});

it('includes saved external replies in the queue and limits transcript access to the subscribed profile', async () => {
  const id = 'external-example';
  const { profiles, subscribe, call, sessions } = await openQueue(() => ({
    getSummary: (target) => (target === id ? { cwd: '/project', name: 'Review', archived: false } : undefined),
    savedTranscript: () => [
      { role: 'user', content: [{ type: 'text', text: 'Review this' }] },
      { role: 'assistant', entryId: 'reply', content: [{ type: 'text', text: 'Looks good' }] },
    ],
  }));
  const args = { username: 'Alice', sessionId: `local~${id}`, limit: 1 };
  await profiles.link('Alice', { sessionId: id, workspacePath: '/project' });
  await subscribe();
  expect((await call('read_session', args)).structuredContent).toEqual({
    sessionId: args.sessionId,
    messages: [{ role: 'assistant', text: 'Looks good' }],
    truncated: true,
  });
  expect(sessions.getSession(id)).toBeUndefined();
  await profiles.unlink('Alice', id);
  expect((await call('read_session', args)).isError).toBe(true);
});

it('delivers to a private interpreter only during its call, including after a queue refresh', async () => {
  const { subscriptions, cwd, source, sessions, sessionId, open, subscribe } = await openQueue();
  const root = SessionManager.inMemory(cwd);
  const receiveSessionMessage = vi.fn(async (_sender, _body, _signal: AbortSignal) => 'queued' as const);
  const elsewhere = await open(cwd, 'Bob');
  const other = ask(elsewhere, 'Bob only');
  const first = ask(source);
  await subscribe();
  expect(() => subscriptions.subscribe(root, 'Alice')).toThrow();
  const snapshot = await subscriptions.subscribeInterpreter(root, 'Alice', { receiveSessionMessage });
  expect(snapshot).toMatchObject({ rows: [{ sessionId, questions: [{ requestId: first.requestId }] }] });
  expect(() => subscriptions.subscribe(root, 'Bob')).toThrow();
  expect(() => subscriptions.view(root, 'Bob')).toThrow();
  await expect(subscriptions.answer(root, 'Bob', elsewhere.session.sessionId, other.requestId, { optionIndex: 0 })).rejects.toThrow();
  await expect(subscriptions.answer(root, 'Alice', elsewhere.session.sessionId, other.requestId, { optionIndex: 0 })).rejects.toThrow();
  await subscriptions.answer(root, 'Alice', sessionId, first.requestId, { optionIndex: 0 });
  await expect(first.response).resolves.toBe('A');
  expect(subscriptions.view(root, 'Alice')).toMatchObject({ rows: [{ sessionId, questions: [] }] });

  const next = ask(source, 'A new question');
  await sessions.withSessionOperation(root.getSessionId(), async () => {});
  expect(receiveSessionMessage).toHaveBeenCalledTimes(1);
  const [, body, signal] = receiveSessionMessage.mock.calls[0];
  expect(body).toContain(next.requestId);
  expect(signal.aborted).toBe(false);
  expect(subscriptions.unsubscribe(root)).toBe(true);
  expect(signal.aborted).toBe(true);
  expect(() => subscriptions.view(root, 'Alice')).toThrow();
  await expect(subscriptions.answer(root, 'Alice', sessionId, next.requestId, { optionIndex: 1 })).rejects.toThrow();
  ask(source, 'After hanging up');
  await sessions.withSessionOperation(root.getSessionId(), async () => {});
  expect(receiveSessionMessage).toHaveBeenCalledTimes(1);
});

it('takes a scoped snapshot, wakes on settlement and steers the next question without polling or echoing other subscribers', async () => {
  const { manager, source, faux, sessionId, subscribe, open, cwd, notices, rotation, call } = await openQueue();
  const elsewhere = await open(cwd, 'Bob');
  ask(elsewhere, 'Bob only');
  expect((await subscribe('Bob')).isError).toBe(true);
  faux.setResponses([fauxAssistantMessage('Already waiting.')]);
  await source.session.prompt('First');
  await source.session.waitForIdle();
  const snapshot = await subscribe();
  expect(snapshot.structuredContent).toMatchObject({ username: 'Alice', rows: [{ sessionId, name: 'Subject', phase: 'waiting', message: 'Already waiting.' }] });
  const second = await open(manager.workspacePath);
  await subscribe('Alice', second);
  const release = Promise.withResolvers<void>();
  const body = 'Checked.\n\n```interactive\nchoice = pick(["A","B"], "Which?")\nreply("Route", choice)\n```';
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('pimote_session_done', {})),
    fauxAssistantMessage(body),
    async () => {
      await release.promise;
      return fauxAssistantMessage('Noted.');
    },
    fauxAssistantMessage('Noted by second Manager.'),
    fauxAssistantMessage('Question received.'),
    fauxAssistantMessage('Question received by second Manager.'),
  ]);
  try {
    await source.session.prompt('Finish.');
    await source.session.waitForIdle();
    await vi.waitFor(() => expect(notices()).toHaveLength(1));
    expect(notices()[0]).toContain(body);
    expect(notices()[0]).toContain(sessionId);
    expect(notices()[0]).toContain('phase: done');
    const { requestId } = ask(source);
    await rotation.action('Alice', { op: 'lock', sessionId: source.session.sessionId, locked: true });
    await vi.waitFor(() => expect(manager.session.agent.hasQueuedMessages()).toBe(true));
    release.resolve();
    await manager.session.waitForIdle();
    expect(notices()).toHaveLength(2);
    expect(notices()[1]).toContain(requestId);
    expect(notices()[1]).toContain('Where next?');
    expect(notices()[1]).toContain('"A"');
    expect(notices()[1]).toContain('"B"');
    expect(notices()[1]).toContain('phase: waiting');
    await second.session.waitForIdle();
    expect(second.session.messages.filter((message) => message.role === 'custom')).toHaveLength(2);
    expect((await call('unsubscribe_work_queue', {})).structuredContent).toEqual({ unsubscribed: true });
    expect((await call('unsubscribe_work_queue', {})).structuredContent).toEqual({ unsubscribed: false });
  } finally {
    release.resolve();
  }
});

it('answers only live voting requests on open roots and preserves shared votes, including a voter not viewing the target', async () => {
  const { source, manager, profiles, sessionId, subscribe, answer, rotation } = await openQueue();
  const { requestId, response } = ask(source, 'Choose', false);
  const vote = { optionIndex: 1 };
  expect((await answer(requestId, vote)).isError).toBe(true);
  const snapshot = await subscribe();
  expect(snapshot.structuredContent).toMatchObject({ rows: [{ sessionId, questions: [{ title: 'Choose', options: ['A', 'B'], requestId }] }] });
  const dialog = createExtensionUIBridge(source).confirm('OK?', 'Confirm');
  const ordinary = [...source.sessionState.pendingUiResponses.keys()].at(-1)!;
  for (const rejected of [
    answer(ordinary, vote),
    answer(requestId, { optionIndex: 2 }),
    answer(requestId, vote, { sessionId: 'remote~x' }),
    answer(requestId, vote, { sessionId: manager.session.sessionId }),
  ]) {
    expect((await rejected).isError).toBe(true);
  }
  expect((await answer(requestId, { customAnswer: 'Other' })).structuredContent).toMatchObject({ outcome: 'answered', sessionId, requestId });
  await expect(response).resolves.toBe('Other');
  expect((await answer(requestId, vote)).isError).toBe(true);
  respondToSlotUi(source, { type: 'extension_ui_response', requestId: ordinary, confirmed: true }, 'alice', 'Alice');
  await expect(dialog).resolves.toBe(true);
  await rotation.action('Alice', { op: 'park', sessionId: source.session.sessionId, park: { kind: 'manual' } });
  source.observers.set('bob', { clientId: 'bob', username: 'Bob', cursor: 0, onSessionReset: null, ws: { readyState: 1, send: () => {} } });
  const shared = ask(source);
  await subscribe();
  expect((await answer(shared.requestId, { customAnswer: 'Another' })).structuredContent).toMatchObject({ outcome: 'voted' });
  expect(profiles.schedule('Alice')).toEqual([]);
  await answer(shared.requestId, { optionIndex: 0, annotation: 'Fast' });
  const command = { type: 'extension_ui_response' as const, requestId: shared.requestId };
  respondToSlotUi(source, { ...command, vote }, 'bob', 'Bob');
  respondToSlotUi(source, { ...command, questionControl: 'finish' }, 'bob', 'Bob');
  expect(JSON.parse((await shared.response)!)).toMatchObject({
    result: [
      { choice: 'A', votes: [{ username: 'Alice', annotation: 'Fast' }] },
      { choice: 'B', votes: [{ username: 'Bob' }] },
    ],
  });
});

it('only wakes for newly actionable work and never revives a closed subscriber', async () => {
  const { source, manager, rotation, subscribe, notices, faux, sessions } = await openQueue();
  const sessionId = source.session.sessionId;
  await subscribe();
  await rotation.action('Alice', { op: 'park', sessionId, park: { kind: 'manual' } });
  faux.setResponses([fauxAssistantMessage('Parked reply'), fauxAssistantMessage('Acknowledged.')]);
  await source.session.prompt('Check');
  await source.session.waitForIdle();
  await sessions.withSessionOperation(manager.session.sessionId, async () => {});
  expect(notices()).toEqual([]);
  await rotation.action('Alice', { op: 'park', sessionId, park: null });
  await vi.waitFor(() => expect(notices()).toHaveLength(1));
  await manager.session.waitForIdle();
  const managerId = manager.session.sessionId;
  const file = manager.session.sessionFile!;
  await sessions.closeSession(managerId);
  await sessions.openSession(manager.workspacePath, file);
  const reopened = sessions.getSession(managerId)!;
  await reopened.session.setModel(faux.getModel());
  ask(source);
  await sessions.withSessionOperation(managerId, async () => {});
  expect(reopened.session.messages.filter((message) => message.role === 'custom')).toHaveLength(1);
});

it('withdraws superseded steers and stops when the subscriber becomes shared or leaves the profile', async () => {
  const { source, manager, faux, profiles, subscribe, answer, notices, call } = await openQueue();
  await subscribe();
  const release = Promise.withResolvers<void>();
  faux.setResponses([
    async () => {
      await release.promise;
      return fauxAssistantMessage('OK');
    },
  ]);
  const running = manager.session.prompt('Stay busy.');
  try {
    await vi.waitFor(() => expect(manager.session.isStreaming).toBe(true));
    const pending = ask(source);
    await vi.waitFor(() => expect(manager.session.agent.hasQueuedMessages()).toBe(true));
    await profiles.unlink('Alice', source.session.sessionId);
    expect(manager.session.agent.hasQueuedMessages()).toBe(false);
    expect((await answer(pending.requestId, { optionIndex: 0 })).isError).toBe(true);
    await profiles.link('Alice', { sessionId: source.session.sessionId, workspacePath: source.workspacePath });
    await vi.waitFor(() => expect(manager.session.agent.hasQueuedMessages()).toBe(true));
    await answer(pending.requestId, { customAnswer: 'Local' });
    await expect(pending.response).resolves.toBe('Local');
    expect(manager.session.agent.hasQueuedMessages()).toBe(false);
    ask(source, 'Do not deliver');
    await vi.waitFor(() => expect(manager.session.agent.hasQueuedMessages()).toBe(true));
    await profiles.link('Bob', { sessionId: manager.session.sessionId, workspacePath: manager.workspacePath });
    expect((await subscribe()).isError).toBe(true);
    expect(manager.session.agent.hasQueuedMessages()).toBe(false);
    await profiles.unlink('Bob', manager.session.sessionId);
    expect((await call('unsubscribe_work_queue', {})).structuredContent).toEqual({ unsubscribed: false });
    await subscribe();
    await profiles.unlink('Alice', manager.session.sessionId);
    expect((await call('unsubscribe_work_queue', {})).structuredContent).toEqual({ unsubscribed: false });
  } finally {
    release.resolve();
    await running;
    await manager.session.waitForIdle();
  }
  expect(notices()).toEqual([]);
});

it('surfaces and answers pending external session questions through the work queue', async () => {
  const answers: Array<{ id: string; requestId: string; vote: QuestionVote }> = [];
  let pending = [{ requestId: 'ext-q1', title: 'Approve deploy?', options: ['Allow once', 'Deny'], voteCount: 0 }];
  const { profiles, cwd, subscribe, call } = await openQueue(() => ({
    getSummary: (id) => (id === 'external-q' ? { cwd, name: 'External Worker', archived: false } : undefined),
    savedTranscript: (id) => (id === 'external-q' ? [{ role: 'assistant', entryId: 'e1', content: [{ type: 'text', text: 'Ready to deploy' }] }] : undefined),
    pendingQuestions: (id) => (id === 'external-q' ? pending : []),
    answerQuestion: (id, requestId, vote) => {
      if (id !== 'external-q' || !pending.some((item) => item.requestId === requestId)) {
        return false;
      }
      answers.push({ id, requestId, vote });
      pending = [];
      return true;
    },
  }));
  await profiles.link('Alice', { sessionId: 'external-q', workspacePath: cwd });
  const subscribed = await subscribe();
  const rows = (subscribed.structuredContent as { rows: Array<{ sessionId: string; questions: Array<{ requestId: string; title: string }> }> }).rows;
  expect(rows.find((row) => row.sessionId === 'local~external-q')?.questions).toEqual([
    { requestId: 'ext-q1', title: 'Approve deploy?', options: ['Allow once', 'Deny'], voteCount: 0 },
  ]);
  const answered = await call('answer_question', { username: 'Alice', sessionId: 'local~external-q', requestId: 'ext-q1', vote: { optionIndex: 0 } });
  expect(answered.structuredContent).toEqual({ sessionId: 'local~external-q', requestId: 'ext-q1', outcome: 'answered' });
  expect(answers).toEqual([{ id: 'external-q', requestId: 'ext-q1', vote: { optionIndex: 0 } }]);
  const stale = await call('answer_question', { username: 'Alice', sessionId: 'local~external-q', requestId: 'ext-q1', vote: { optionIndex: 0 } });
  expect(stale.isError).toBe(true);
});
