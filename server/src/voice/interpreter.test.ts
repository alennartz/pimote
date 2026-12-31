import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { parseConfig } from '../config.js';
import { createExtensionUIBridge } from '../extension-ui-bridge.js';
import { serverId } from '../federation/config.js';
import { Control } from '../federation/control.js';
import { QueueLink } from '../federation/queue-link.js';
import { serveWorkQueue } from '../federation/queue.js';
import { Topology } from '../federation/topology.js';
import { Rotation } from '../rotation.js';
import { RotationFacts } from '../rotation-facts.js';
import { RotationSubscriptions } from '../rotation-subscriptions.js';
import { UserProfiles } from '../user-profiles.js';
import { respondToSlotUi } from '../conversation-slot.js';
import { ConversationRecords } from '../conversation-records.js';
import type { ManagerToolContext } from '../manager/types.js';
import type { PushNotificationService } from '../push-notification.js';
import { PimoteConversationManager } from '../conversation-manager.js';
import { ConversationDelivery } from '../conversation-message.js';
import { VoiceOrchestrator } from '../voice-orchestrator.js';
import { VoiceInterpreters } from './interpreter.js';

async function queue(dir: string, id: string, config: ReturnType<typeof parseConfig>, model: Parameters<AgentSession['setModel']>[0]) {
  const profiles = new UserProfiles(join(dir, 'profiles.json'));
  const facts = new RotationFacts(join(dir, 'rotation.json'), (id) => rotation.changed(id));
  const rotation = new Rotation({
    profiles,
    facts,
    tasks: () => [],
    participants: () => [],
    hasPeer: (username) => subscriptions.hasPeer(username),
    emit: (user, event) => {
      subscriptions.onRotation(user, event);
    },
    cleanup: { summary: async () => undefined, affected: async () => [], commit: async () => {} },
  });
  const manager = await PimoteConversationManager.create(config, { notify: async () => {} } as unknown as PushNotificationService, {
    rotationFacts: facts,
    rotationDispatch: (conversationId, users) => void rotation.dispatch(conversationId, users),
  });
  const subscriptions = new RotationSubscriptions(id, profiles, rotation, facts, manager, new ConversationRecords());
  const delivery = new ConversationDelivery(
    id,
    () => manager,
    undefined,
    undefined,
    (root, target) => subscriptions.sent(root, target),
  );
  const taskPath = join(dir, 'task');
  const tasks = {
    primaryFor: (path: string) => (path === taskPath ? dir : undefined),
    request: async ({ primary, name }: { primary: string; name: string }) => {
      await mkdir(taskPath);
      return { task: { id: 'task', primary, path: taskPath, name, state: 'active', createdAt: Date.now(), checkouts: [] } };
    },
  };
  const tools = (user: string) =>
    ({
      config,
      serverId: id,
      queue: { subscriptions, rotation },
      conversations: {
        getAllConversations: () => manager.getAllConversations().map((slot) => ({ conversationId: slot.session.sessionId, name: slot.session.sessionName })),
        openConversation: async (path: string) => (await open(user, path)).session.sessionId,
      },
      taskWorkspaces: tasks,
      taskIndex: vi.fn(),
      completion: {},
    }) as unknown as ManagerToolContext;
  async function open(username: string, workspacePath = dir) {
    const conversationId = await manager.openConversation(workspacePath);
    const slot = manager.getConversation(conversationId)!;
    await slot.session.setModel(model);
    slot.session.setSessionName(username + ' queue item');
    await profiles.link(username, { conversationId, workspacePath });
    return slot;
  }
  profiles.onOpenConversationsChange = () => subscriptions.refresh();
  return { dir, id, profiles, rotation, manager, delivery, subscriptions, tools, open };
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'pimote-interpreter-'));
  const root = join(dir, 'interpreter');
  const agentDir = join(dir, 'agent');
  await mkdir(agentDir);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  const speech = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(speech, 'listening');
  const address = speech.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected speech endpoint');
  }
  const faux = fauxProvider();
  const models = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  models.registerNativeProvider(faux.provider);
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue(models);
  const model = faux.getModel();
  const config = parseConfig(
    JSON.stringify({
      roots: [dir],
      managerRoot: join(dir, 'manager'),
      defaultInterpreterModel: `${model.provider}/${model.id}`,
      voice: { speechmuxSignalUrl: 'https://signal.test', speechmuxLlmWsUrl: `ws://127.0.0.1:${address.port}` },
    }),
  );
  const local = await queue(dir, serverId(dir), config, model);
  const { manager, delivery, subscriptions, tools, open, profiles, rotation } = local;
  const alice = await open('Alice');
  await open('Bob');
  function boot() {
    return new VoiceOrchestrator({
      config,
      sessionManager: manager,
      interpreters: new VoiceInterpreters({
        root,
        config: () => config,
        manager,
        tools,
        subscriptions,
        delivery,
        hasOpenConversation: (user, id) => profiles.hasOpenConversation(user, id),
      }),
      busResolver: { getSlot: () => null, getEventBus: () => null },
    });
  }
  let voice = boot();
  onTestFinished(async () => {
    await voice.stop();
    await manager.dispose();
    rotation.dispose();
    for (const ws of speech.clients) {
      ws.terminate();
    }
    speech.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  async function call(username: string, reply: string) {
    const requests: Array<TranscriptContext> = [];
    faux.setResponses([
      (context) => {
        requests.push(context);
        return fauxAssistantMessage(fauxToolCall('speak', { text: reply }));
      },
      (context) => {
        requests.push(context);
        return fauxAssistantMessage('');
      },
    ]);
    const conversationId = await voice.interpreters!.open(username);
    const audio: Array<string> = [];
    speech.once('connection', (ws) =>
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString());
        if (frame.type === 'token') {
          audio.push(frame.text);
        }
      }),
    );
    await voice.bindCall({ username, conversationId, clientId: username, force: false });
    await vi.waitFor(() => {
      expect(audio.join('')).toBe(reply);
      expect(requests).toHaveLength(2);
    });
    expect(manager.getConversation(conversationId)).toBeFalsy();
    expect(JSON.stringify(requests[0].messages)).toContain('Current work queue');
    expect(profiles.hasOpenConversation(username, conversationId)).toBe(false);
    return { conversationId, messages: requests[0].messages, audio, peer: [...speech.clients].at(-1)! };
  }
  return {
    ...local,
    call,
    alice,
    model,
    faux,
    root,
    get voice() {
      return voice;
    },
    restart: async () => {
      await voice.stop();
      voice = boot();
    },
  };
}

async function federate(local: Awaited<ReturnType<typeof setup>>) {
  const dir = join(local.dir, 'remote');
  const id = serverId(dir);
  const remote = await queue(dir, id, parseConfig(JSON.stringify({ roots: [dir], managerRoot: join(dir, 'manager') })), local.model);
  const listener = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected federation endpoint');
  }
  const url = `http://127.0.0.1:${address.port}`;
  const token = randomUUID();
  const front = new Topology({ peers: [{ id, token, import: true, name: 'Office laptop' }] }, local.dir);
  const back = new Topology({ peers: [{ id: local.id, token, url, share: 'local' }], users: { [local.id]: { Alice: 'Laptop' } } }, dir);
  const home = new Control(
    front,
    () => undefined,
    () => {},
    (request) => local.delivery.receive(request),
  );
  const owner = new Control(
    back,
    () => undefined,
    () => {},
    (request) => remote.delivery.receive(request),
    serveWorkQueue(remote.subscriptions, remote.tools, remote.delivery),
  );
  local.subscriptions.connect(new QueueLink(front, home));
  listener.on('connection', (ws) => home.transport.accept(ws));
  owner.transport.start();
  onTestFinished(async () => {
    owner.transport.close();
    home.transport.close();
    listener.close();
    remote.rotation.dispose();
    await remote.manager.dispose();
  });
  await expect.poll(() => front.queueRoute(id)).toEqual([local.id, id]);
  return remote;
}

it('keeps Team mentions off the shared interpreter queue and rejects peer actions for them', async () => {
  const local = await setup();
  const remote = await federate(local);
  const id = randomUUID();
  const board = 'team-' + id;
  await remote.rotation.mention('Laptop', board, 'team:' + id);
  const root = SessionManager.inMemory(local.dir);
  const initial = await local.subscriptions.subscribeInterpreter(root, 'Alice', { receiveConversationMessage: vi.fn() });
  const peers = local.subscriptions.peers(root)!;
  expect(initial).toMatchObject({ total: 1, rows: [{ conversationId: local.id + '~' + local.alice.session.sessionId }] });
  expect(await peers.request(remote.id, { type: 'snapshot', focused: true })).toMatchObject({ success: true, data: [] });
  expect(await peers.request(remote.id, { type: 'queue_action', action: 'rotation' })).toMatchObject({ success: true, data: { rows: [] } });
  expect(await peers.request(remote.id, { type: 'queue_action', action: 'unpark', conversationId: board })).toMatchObject({ success: false });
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
  const root = SessionManager.inMemory(local.dir);
  const receiveConversationMessage = vi.fn(async () => 'started' as const);
  const initial = await local.subscriptions.subscribeInterpreter(root, 'Alice', { receiveConversationMessage });
  expect(initial).toMatchObject({ total: 2, rows: [{ conversationId, locked: true }] });
  const disconnect = local.delivery.connectPrivateRoot(root.getSessionId(), { receiveConversationMessage }, () => false, local.subscriptions.peers(root));
  const release = Promise.withResolvers<void>();
  try {
    void createExtensionUIBridge(local.alice).select('Local decision?', ['A', 'B'], { collectVotes: true });
    local.faux.setResponses([
      async () => {
        await release.promise;
        return fauxAssistantMessage('Finished remotely.');
      },
    ]);
    await local.delivery.send(root, local.dir, conversationId, 'Continue.', 'queue');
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
    disconnect();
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
  const root = SessionManager.inMemory(local.dir);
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
    await local.subscriptions.subscribeInterpreter(root, 'Alice', { receiveConversationMessage });
    local.subscriptions.view(root, 'Alice', 'switch', conversationId);
    source.observers.set('bob', { clientId: 'bob', username: 'Bob', cursor: 0, onConversationReset: null, ws: { readyState: 1, send: () => {} } });
    const dialog = createExtensionUIBridge(source).select('Which?', ['A', 'B'], { collectVotes: true });
    const requestId = [...source.conversationState.pendingUiResponses.keys()][0];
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

it('uses the mapped peer queue for a call, reads only on request, and answers the exact open question at its origin', async () => {
  const local = await setup();
  const remote = await federate(local);
  const source = await remote.open('Laptop');
  const hidden = await remote.open('Alice');
  const privateManager = randomUUID();
  await remote.profiles.link('Laptop', { conversationId: privateManager, workspacePath: join(remote.dir, 'manager') });
  const conversationId = `${remote.id}~${source.session.sessionId}`;
  local.faux.setResponses([fauxAssistantMessage('Long output. '.repeat(900) + 'Finished the comparison.')]);
  await source.session.prompt('Compare the SQLite migrations.');
  await source.session.waitForIdle();
  const { audio, messages, peer, conversationId: interpreter } = await local.call('Alice', 'Ready');
  const snapshot = JSON.stringify(messages);
  expect(snapshot).toContain(conversationId);
  expect(snapshot).toContain('Office laptop');
  expect(snapshot).not.toContain(local.alice.session.sessionId);
  expect(snapshot).toContain('Finished the comparison.');
  expect(snapshot).not.toContain('Long output. '.repeat(800));
  expect(snapshot).not.toContain('SQLite migrations');
  expect(snapshot).not.toContain(hidden.session.sessionId);
  expect(snapshot).not.toContain(privateManager);
  const contexts: Array<string> = [];
  const capture = (context: TranscriptContext) => {
    contexts.push(JSON.stringify(context.messages));
    return fauxAssistantMessage('');
  };
  local.faux.setResponses([fauxAssistantMessage(fauxToolCall('pimote_read_conversation', { conversationId })), capture]);
  peer.send(JSON.stringify({ type: 'user', text: 'What did I ask it?' }));
  await vi.waitFor(() => expect(contexts[0]).toContain('SQLite migrations'));
  local.faux.setResponses([fauxAssistantMessage(fauxToolCall('pimote_set_conversation_lock', { conversationId, locked: true })), capture]);
  peer.send(JSON.stringify({ type: 'user', text: 'Lock the session' }));
  await vi.waitFor(() => expect(contexts[1]).toContain('locked'));
  expect(remote.profiles.schedule('Laptop')).toContainEqual(expect.objectContaining({ conversationId: source.session.sessionId, locked: true }));
  local.faux.setResponses([fauxAssistantMessage(fauxToolCall('speak', { text: 'Which migration?' })), capture]);
  const dialog = createExtensionUIBridge(source);
  const first = dialog.select('Which migration?', ['A', 'B'], { collectVotes: true });
  const requestId = [...source.conversationState.pendingUiResponses.keys()][0];
  await vi.waitFor(() => expect(contexts[2]).toContain(requestId));
  expect(audio.join('')).toContain('Which migration?');
  local.faux.setResponses([fauxAssistantMessage(fauxToolCall('pimote_answer_question', { conversationId, requestId, vote: { customAnswer: 'Neither' } })), capture]);
  peer.send(JSON.stringify({ type: 'user', text: 'Neither' }));
  await vi.waitFor(() => expect(contexts[3]).toContain('answered'));
  await expect(first).resolves.toBe('Neither');
  local.faux.setResponses([capture]);
  void dialog.select('A different question', ['C', 'D'], { collectVotes: true });
  await vi.waitFor(() => expect(contexts[4]).toContain('A different question'));
  local.faux.setResponses([fauxAssistantMessage(fauxToolCall('pimote_answer_question', { conversationId, requestId, vote: { optionIndex: 0 } })), capture]);
  peer.send(JSON.stringify({ type: 'user', text: 'Actually use A' }));
  await vi.waitFor(() => expect(contexts[5]).toContain('no longer pending'));
  expect(source.conversationState.pendingUiResponses.size).toBe(1);
  await local.voice.endCall({ conversationId: interpreter, reason: 'user_hangup' });
});

it('creates a task in a queued remote project under the mapped profile, not on the voice server', async () => {
  const local = await setup();
  const remote = await federate(local);
  await remote.open('Laptop');
  const { peer } = await local.call('Alice', 'Hello');
  const primary = `/.pimote/${remote.id}${remote.dir}`;
  const results: Array<string> = [];
  local.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('pimote_create_task', { primary, name: 'Follow up' })),
    ({ messages }) => {
      results.push(JSON.stringify(messages));
      return fauxAssistantMessage('');
    },
  ]);
  peer.send(JSON.stringify({ type: 'user', text: 'Start a separate task on the laptop' }));
  await vi.waitFor(() => expect(results[0]).toContain(`${remote.id}~task`));
  const target = remote.profiles.get('Laptop').find((ref) => ref.workspacePath === join(remote.dir, 'task'));
  expect(target).toBeDefined();
  expect(results[0]).toContain(`${remote.id}~${target!.conversationId}`);
  expect(local.profiles.get('Alice')).toHaveLength(1);
});

it.each(['local', 'remote'])('passes a spoken request to a %s queued session and receives its settled response without polling', async (origin) => {
  const local = await setup();
  const owner = origin === 'local' ? local : await federate(local);
  const target = origin === 'local' ? local.alice : await owner.open('Laptop');
  if (origin === 'remote') {
    await local.profiles.unlink('Alice', local.alice.session.sessionId);
  }
  const conversationId = `${owner.id}~${target.session.sessionId}`;
  const { audio, peer } = await local.call('Alice', 'Ready');
  const workerInputs: Array<string> = [];
  let relayed = false;
  const respond = ({ messages }: TranscriptContext) => {
    const input = JSON.stringify(messages);
    if (!getCurrentSystemPrompt(messages).includes('Voice Interpreter')) {
      workerInputs.push(input);
      return fauxAssistantMessage('All twelve checks passed.');
    }
    if (input.includes('All twelve checks passed.') && !relayed) {
      relayed = true;
      return fauxAssistantMessage(fauxToolCall('speak', { text: 'All checks passed.' }));
    }
    return fauxAssistantMessage('');
  };
  local.faux.setResponses([fauxAssistantMessage(fauxToolCall('pimote_send_message', { conversationId, message: 'Run the checks.' })), respond, respond, respond, respond]);
  peer.send(JSON.stringify({ type: 'user', text: 'Ask the project to verify it' }));
  await vi.waitFor(() => expect(audio.join('')).toContain('All checks passed.'));
  expect(workerInputs).toEqual([expect.stringContaining('Run the checks.')]);
});

it('receives a live question and submits the spoken choice to the original conversation', async () => {
  const { call, alice, faux, id } = await setup();
  const { audio, peer } = await call('Alice', 'Hello');
  const inputs: Array<string> = [];
  faux.setResponses([
    (context) => {
      inputs.push(JSON.stringify(context.messages));
      return fauxAssistantMessage(fauxToolCall('speak', { text: 'Keep a backup?' }));
    },
    fauxAssistantMessage(''),
  ]);
  const answer = createExtensionUIBridge(alice).select('Keep a backup?', ['No', 'Yes'], { collectVotes: true });
  const requestId = [...alice.conversationState.pendingUiResponses.keys()][0];
  await vi.waitFor(() => expect(audio.join('')).toContain('Keep a backup?'));
  expect(inputs[0]).toContain(requestId);
  faux.setResponses([
    (context) => {
      inputs.push(JSON.stringify(context.messages));
      return fauxAssistantMessage(
        fauxToolCall('pimote_answer_question', {
          conversationId: id + '~' + alice.session.sessionId,
          requestId,
          vote: { optionIndex: 1 },
        }),
      );
    },
    fauxAssistantMessage(''),
  ]);
  peer.send(JSON.stringify({ type: 'user', text: 'Yes please' }));
  await vi.waitFor(() => expect(alice.conversationState.pendingUiResponses.size).toBe(0));
  await expect(answer).resolves.toBe('Yes');
  expect(inputs[1]).toContain('Yes please');
});

it('calls a private, restricted interpreter and resumes only the same caller’s conversation after restart', async () => {
  const state = await setup();
  const { call, delivery, dir, root, faux, alice, voice } = state;
  const first = await call('Alice', 'First call');
  const names = getCurrentTools(first.messages).map((tool) => tool.name);
  expect(names).toEqual(expect.arrayContaining(['speak', 'pimote_send_message', 'pimote_answer_question', 'pimote_start_conversation']));
  for (const forbidden of ['bash', 'read', 'edit', 'write', 'subagent', 'codemode', 'tool_search', 'pimote_create_workspace']) {
    expect(names).not.toContain(forbidden);
  }
  expect(getCurrentSystemPrompt(first.messages)).toContain('Voice Interpreter');
  await expect(voice.bindCall({ username: 'Bob', clientId: 'other', conversationId: first.conversationId, force: true })).rejects.toThrow();
  expect(voice.callHolder.get(first.conversationId)).toBe('Alice');
  const reply = (senderId: string) =>
    delivery.receive({
      type: 'sendMessage',
      conversationId: state.id + '~' + first.conversationId,
      sender: { conversationId: state.id + '~' + senderId, workspacePath: dir },
      message: 'Work has finished.',
    });
  await expect(reply('someone-else')).resolves.toMatchObject({ success: false });
  faux.setResponses([fauxAssistantMessage('Acknowledged.')]);
  await expect(reply(alice.session.sessionId)).resolves.toMatchObject({ success: true });
  await voice.endCall({ conversationId: first.conversationId, reason: 'user_hangup' });
  await expect(reply(alice.session.sessionId)).resolves.toMatchObject({ success: false });
  await writeFile(join(root, 'AGENTS.md'), 'My customized switchboard');
  await state.restart();
  const second = await call('Alice', 'Welcome back');
  expect(second.conversationId).toBe(first.conversationId);
  const resumedPrompt = getCurrentSystemPrompt(second.messages);
  expect(resumedPrompt).toContain('My customized switchboard');
  expect(resumedPrompt).toContain('pimote_peek_conversation');
  expect(resumedPrompt).toContain('pimote_switch_conversation');
  expect(JSON.stringify(second.messages)).toContain('First call');
  await state.voice.endCall({ conversationId: second.conversationId, reason: 'user_hangup' });
  const other = await call('Bob', 'Hello');
  expect(other.conversationId).not.toBe(first.conversationId);
  expect(JSON.stringify(other.messages)).not.toContain('First call');
});
