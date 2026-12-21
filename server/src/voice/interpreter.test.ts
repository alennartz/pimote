import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { parseConfig } from '../config.js';
import { createExtensionUIBridge } from '../extension-ui-bridge.js';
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
  const delivery = new SessionDelivery('local', () => manager);
  const subscriptions = new RotationSubscriptions('local', profiles, rotation, facts, manager, new SessionRecords());
  const tools = () =>
    ({ config, serverId: 'local', queue: { subscriptions, rotation }, sessions: {}, taskWorkspaces: {}, taskIndex: vi.fn(), completion: {} }) as unknown as ManagerToolContext;
  async function open(username: string) {
    const sessionId = await manager.openSession(dir);
    const slot = manager.getSession(sessionId)!;
    await slot.session.setModel(model);
    slot.session.setSessionName(username + ' queue item');
    await profiles.link(username, { sessionId, workspacePath: dir });
    return slot;
  }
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
    call,
    alice,
    delivery,
    dir,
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

it('passes a spoken request to a queued session and receives its settled response without polling', async () => {
  const { call, alice, faux } = await setup();
  const { audio, peer } = await call('Alice', 'Ready');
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
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('pimote_send_message', { sessionId: 'local~' + alice.session.sessionId, message: 'Run the checks.' })),
    respond,
    respond,
    respond,
    respond,
  ]);
  peer.send(JSON.stringify({ type: 'user', text: 'Ask the project to verify it' }));
  await vi.waitFor(() => expect(audio.join('')).toContain('All checks passed.'));
  expect(workerInputs).toHaveLength(1);
  expect(workerInputs[0]).toContain('Run the checks.');
});

it('receives a live question and submits the spoken choice to the original session', async () => {
  const { call, alice, faux } = await setup();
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
          sessionId: 'local~' + alice.session.sessionId,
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
      sessionId: 'local~' + first.sessionId,
      sender: { sessionId: 'local~' + senderId, workspacePath: dir },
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
