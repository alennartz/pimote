import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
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
import { SessionRecords } from '../session-records.js';
import type { ManagerToolContext } from '../manager/types.js';
import type { PushNotificationService } from '../push-notification.js';
import { PimoteSessionManager } from '../session-manager.js';
import { SessionDelivery } from '../session-message.js';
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
    emit: (user, event) => {
      if (event.type === 'rotation_changed') {
        subscriptions.refresh(user);
      }
    },
    cleanup: { summary: async () => undefined, affected: async () => [], commit: async () => {} },
  });
  const manager = await PimoteSessionManager.create(config, { notify: async () => {} } as unknown as PushNotificationService, { rotationFacts: facts });
  const delivery = new SessionDelivery(id, () => manager);
  const subscriptions = new RotationSubscriptions(id, profiles, rotation, facts, manager, new SessionRecords());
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
      sessions: {
        getAllSessions: () => manager.getAllSessions().map((slot) => ({ sessionId: slot.session.sessionId, name: slot.session.sessionName })),
        openSession: async (path: string) => (await open(user, path)).session.sessionId,
      },
      taskWorkspaces: tasks,
      taskIndex: vi.fn(),
      completion: {},
    }) as unknown as ManagerToolContext;
  async function open(username: string, workspacePath = dir) {
    const sessionId = await manager.openSession(workspacePath);
    const slot = manager.getSession(sessionId)!;
    await slot.session.setModel(model);
    slot.session.setSessionName(username + ' queue item');
    await profiles.link(username, { sessionId, workspacePath });
    return slot;
  }
  profiles.onOpenSessionsChange = () => subscriptions.refresh();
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
      interpreters: new VoiceInterpreters({ root, config: () => config, manager, tools, subscriptions, delivery, hasOpenSession: (user, id) => profiles.hasOpenSession(user, id) }),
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
    const sessionId = await voice.interpreters!.open(username);
    const audio: Array<string> = [];
    speech.once('connection', (ws) =>
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString());
        if (frame.type === 'token') {
          audio.push(frame.text);
        }
      }),
    );
    await voice.bindCall({ username, sessionId, clientId: username, force: false });
    await vi.waitFor(() => {
      expect(audio.join('')).toBe(reply);
      expect(requests).toHaveLength(2);
    });
    expect(manager.getSession(sessionId)).toBeFalsy();
    expect(JSON.stringify(requests[0].messages)).toContain(`${username} queue item`);
    expect(profiles.hasOpenSession(username, sessionId)).toBe(false);
    return { sessionId, messages: requests[0].messages, audio, peer: [...speech.clients].at(-1)! };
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

it('uses the mapped peer queue for a call, reads only on request, and answers the exact open question at its origin', async () => {
  const local = await setup();
  const remote = await federate(local);
  const source = await remote.open('Laptop');
  const hidden = await remote.open('Alice');
  const privateManager = randomUUID();
  await remote.profiles.link('Laptop', { sessionId: privateManager, workspacePath: join(remote.dir, 'manager') });
  const sessionId = `${remote.id}~${source.session.sessionId}`;
  local.faux.setResponses([fauxAssistantMessage('Finished the comparison.')]);
  await source.session.prompt('Compare the SQLite migrations.');
  await source.session.waitForIdle();
  const { audio, messages, peer, sessionId: interpreter } = await local.call('Alice', 'Ready');
  const snapshot = JSON.stringify(messages);
  expect(snapshot).toContain(sessionId);
  expect(snapshot).toContain('Office laptop');
  expect(snapshot).toContain('Finished the comparison.');
  expect(snapshot).not.toContain('SQLite migrations');
  expect(snapshot).not.toContain(hidden.session.sessionId);
  expect(snapshot).not.toContain(privateManager);
  const contexts: Array<string> = [];
  const capture = (context: TranscriptContext) => {
    contexts.push(JSON.stringify(context.messages));
    return fauxAssistantMessage('');
  };
  local.faux.setResponses([fauxAssistantMessage(fauxToolCall('pimote_read_session', { sessionId })), capture]);
  peer.send(JSON.stringify({ type: 'user', text: 'What did I ask it?' }));
  await vi.waitFor(() => expect(contexts[0]).toContain('SQLite migrations'));
  local.faux.setResponses([fauxAssistantMessage(fauxToolCall('pimote_set_session_lock', { sessionId, locked: true })), capture]);
  peer.send(JSON.stringify({ type: 'user', text: 'Lock the session' }));
  await vi.waitFor(() => expect(contexts[1]).toContain('locked'));
  expect(remote.profiles.schedule('Laptop')).toContainEqual(expect.objectContaining({ sessionId: source.session.sessionId, locked: true }));
  local.faux.setResponses([fauxAssistantMessage(fauxToolCall('speak', { text: 'Which migration?' })), capture]);
  const dialog = createExtensionUIBridge(source);
  const first = dialog.select('Which migration?', ['A', 'B'], { collectVotes: true });
  const requestId = [...source.sessionState.pendingUiResponses.keys()][0];
  await vi.waitFor(() => expect(contexts[2]).toContain(requestId));
  expect(audio.join('')).toContain('Which migration?');
  local.faux.setResponses([fauxAssistantMessage(fauxToolCall('pimote_answer_question', { sessionId, requestId, vote: { customAnswer: 'Neither' } })), capture]);
  peer.send(JSON.stringify({ type: 'user', text: 'Neither' }));
  await vi.waitFor(() => expect(contexts[3]).toContain('answered'));
  await expect(first).resolves.toBe('Neither');
  local.faux.setResponses([capture]);
  void dialog.select('A different question', ['C', 'D'], { collectVotes: true });
  await vi.waitFor(() => expect(contexts[4]).toContain('A different question'));
  local.faux.setResponses([fauxAssistantMessage(fauxToolCall('pimote_answer_question', { sessionId, requestId, vote: { optionIndex: 0 } })), capture]);
  peer.send(JSON.stringify({ type: 'user', text: 'Actually use A' }));
  await vi.waitFor(() => expect(contexts[5]).toContain('no longer pending'));
  expect(source.sessionState.pendingUiResponses.size).toBe(1);
  await local.voice.endCall({ sessionId: interpreter, reason: 'user_hangup' });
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
  expect(results[0]).toContain(`${remote.id}~${target!.sessionId}`);
  expect(local.profiles.get('Alice')).toHaveLength(1);
});

it.each(['local', 'remote'])('passes a spoken request to a %s queued session and receives its settled response without polling', async (origin) => {
  const local = await setup();
  const owner = origin === 'local' ? local : await federate(local);
  const target = origin === 'local' ? local.alice : await owner.open('Laptop');
  const sessionId = `${owner.id}~${target.session.sessionId}`;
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
  local.faux.setResponses([fauxAssistantMessage(fauxToolCall('pimote_send_message', { sessionId, message: 'Run the checks.' })), respond, respond, respond, respond]);
  peer.send(JSON.stringify({ type: 'user', text: 'Ask the project to verify it' }));
  await vi.waitFor(() => expect(audio.join('')).toContain('All checks passed.'));
  expect(workerInputs).toEqual([expect.stringContaining('Run the checks.')]);
});

it('receives a live question and submits the spoken choice to the original session', async () => {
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
  const requestId = [...alice.sessionState.pendingUiResponses.keys()][0];
  await vi.waitFor(() => expect(audio.join('')).toContain('Keep a backup?'));
  expect(inputs[0]).toContain(requestId);
  faux.setResponses([
    (context) => {
      inputs.push(JSON.stringify(context.messages));
      return fauxAssistantMessage(
        fauxToolCall('pimote_answer_question', {
          sessionId: id + '~' + alice.session.sessionId,
          requestId,
          vote: { optionIndex: 1 },
        }),
      );
    },
    fauxAssistantMessage(''),
  ]);
  peer.send(JSON.stringify({ type: 'user', text: 'Yes please' }));
  await vi.waitFor(() => expect(alice.sessionState.pendingUiResponses.size).toBe(0));
  await expect(answer).resolves.toBe('Yes');
  expect(inputs[1]).toContain('Yes please');
});

it('calls a private, restricted interpreter and resumes only the same caller’s conversation after restart', async () => {
  const state = await setup();
  const { call, delivery, dir, root, faux, alice, voice } = state;
  const first = await call('Alice', 'First call');
  const names = getCurrentTools(first.messages).map((tool) => tool.name);
  expect(names).toEqual(expect.arrayContaining(['speak', 'pimote_send_message', 'pimote_answer_question', 'pimote_start_session']));
  for (const forbidden of ['bash', 'read', 'edit', 'write', 'subagent', 'codemode', 'tool_search', 'pimote_create_workspace']) {
    expect(names).not.toContain(forbidden);
  }
  expect(getCurrentSystemPrompt(first.messages)).toContain('Voice Interpreter');
  await expect(voice.bindCall({ username: 'Bob', clientId: 'other', sessionId: first.sessionId, force: true })).rejects.toThrow();
  expect(voice.callHolder.get(first.sessionId)).toBe('Alice');
  const reply = (senderId: string) =>
    delivery.receive({
      type: 'sendMessage',
      sessionId: state.id + '~' + first.sessionId,
      sender: { sessionId: state.id + '~' + senderId, workspacePath: dir },
      message: 'Work has finished.',
    });
  await expect(reply('someone-else')).resolves.toMatchObject({ success: false });
  faux.setResponses([fauxAssistantMessage('Acknowledged.')]);
  await expect(reply(alice.session.sessionId)).resolves.toMatchObject({ success: true });
  await voice.endCall({ sessionId: first.sessionId, reason: 'user_hangup' });
  await expect(reply(alice.session.sessionId)).resolves.toMatchObject({ success: false });
  await writeFile(join(root, 'AGENTS.md'), '---\nkind: persona\n---\nMy customized switchboard');
  await state.restart();
  const second = await call('Alice', 'Welcome back');
  expect(second.sessionId).toBe(first.sessionId);
  expect(getCurrentSystemPrompt(second.messages)).toContain('My customized switchboard');
  expect(JSON.stringify(second.messages)).toContain('First call');
  await state.voice.endCall({ sessionId: second.sessionId, reason: 'user_hangup' });
  const other = await call('Bob', 'Hello');
  expect(other.sessionId).not.toBe(first.sessionId);
  expect(JSON.stringify(other.messages)).not.toContain('First call');
});
