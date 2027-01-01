import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { PimoteCommand, PimoteResponse } from '../../../shared/dist/index.js';
import { AgentResources } from '../agents/models.js';
import { AgentService } from '../agents/runtime.js';
import { parseConfig } from '../config.js';
import { RotationFacts } from '../rotation-facts.js';
import { Rotation } from '../rotation.js';
import { createServer } from '../server.js';
import { PimoteSessionManager } from '../session-manager.js';
import { FileSessionMetadataStore } from '../session-metadata.js';
import { SessionRecords } from '../session-records.js';
import { UserProfiles } from '../user-profiles.js';
import { ConversationDirectoryStore } from './directory.js';
import { Conversations } from './router.js';
import { guestInspection } from './inspect.js';

async function collaboration() {
  const root = await mkdtemp(join(tmpdir(), 'pimote-multiplayer-'));
  const managerRoot = join(root, 'manager');
  const designer = join(root, 'design');
  const project = join(root, 'project');
  for (const path of [designer, managerRoot, project]) {
    await mkdir(path);
  }
  for (const path of [designer, managerRoot]) {
    await writeFile(join(path, 'SOUL.md'), 'Answer design questions.');
  }
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'));
  const config = parseConfig(JSON.stringify({ roots: [root], managerRoot }));
  const fake = fauxProvider({ tokensPerSecond: 1000 });
  const models = createModels();
  models.setProvider(fake.provider);
  const { provider, id: modelId } = fake.getModel();
  vi.spyOn(AgentResources.prototype, 'prepare').mockResolvedValue({ models, global: {}, local: {}, settings: { model: { provider, modelId }, brain: false } });
  const runtime = await ModelRuntime.create({ authPath: join(root, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(fake.provider);
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue(runtime);
  const profiles = new UserProfiles(join(root, 'profiles.json'));
  const facts = new RotationFacts(join(root, 'rotation.json'), (id) => rotation.changed(id));
  const advances: Array<{ user: string; sourceId: string; reason: string; phase?: string }> = [];
  const rotation = new Rotation({
    profiles,
    facts,
    tasks: () => [],
    participants: () => [],
    emit(user, event) {
      if (event.type === 'rotation_advance') {
        const phase = rotation.workRows(user).find((row) => row.sessionId === event.sourceId)?.phase;
        advances.push({ user, sourceId: event.sourceId, reason: event.reason, phase });
      }
    },
    cleanup: { summary: async () => undefined, affected: async () => [], commit: async () => {} },
  });
  const directory = new ConversationDirectoryStore({
    stateDir: root,
    managerRoot,
    users: () => ['alice', 'bob', 'carol'],
    primary: (p) => p,
    workspaces: async () => [{ name: 'Designer', path: designer, nature: 'agent' }],
  });
  const push = { notify: vi.fn(), scheduleSync: vi.fn() } as never;
  const manager = await PimoteSessionManager.create(config, push, {
    rotationFacts: facts,
    agentFolders: async () => [designer],
    agents: (host) =>
      new AgentService({
        config: () => ({}),
        guestExtensions: (folder) => [
          guestInspection(
            folder,
            () => host,
            () => directory,
          ),
        ],
      }),
  });
  const errors = vi.fn();
  const createRouter = () =>
    new Conversations(directory, { manager, rotation, holders: (id) => profiles.holders(new Set([id])), linked: vi.fn(), changed: vi.fn(), error: errors });
  const conversations = createRouter();
  manager.guestBusy = (id) => conversations.busy(id);
  manager.onAgentActivity = (id) => {
    const agent = manager.getAgent(id);
    if (agent) {
      conversations.observeAgent(agent);
    }
  };
  manager.onBeforePrompt = (slot) => conversations.prepareCoding(slot);
  manager.onCodingReply = (slot, text, id) => conversations.reply(slot.sessionState.id, text, id);
  const metadata = new FileSessionMetadataStore(join(root, 'metadata.json'));
  await metadata.initialize();
  const server = await createServer(
    config,
    manager,
    new SessionRecords(),
    push,
    metadata,
    undefined,
    {} as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    undefined,
    { conversations, rotation },
    profiles,
  );
  const port = await server.start(0, '127.0.0.1');
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?clientId=alice&user=alice`);
  const responses: Array<PimoteResponse> = [];
  ws.on('message', (data) => responses.push(JSON.parse(data.toString())));
  onTestFinished(async () => {
    conversations.stop();
    ws.terminate();
    await server.close();
    await manager.dispose();
    rotation.dispose();
    directory.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  await once(ws, 'open');
  const send = async (command: PimoteCommand) => {
    const id = randomUUID();
    ws.send(JSON.stringify({ ...command, id }));
    const result = await vi.waitUntil(() => responses.find((response) => response.id === id), { timeout: 5000 });
    expect(result, result.error).toMatchObject({ success: true });
    return result.data;
  };
  const say = (sessionId: string, message: string) => send({ type: 'submit_chat_message', sessionId, message, delivery: 'steer', clientMessageId: randomUUID() });
  return { directory, rotation, advances, conversations, createRouter, manager, project, fake, send, say, errors };
}

it('keeps guest replies in the coding transcript, wakes only addressees and restricts autonomous invitations to affinity', async () => {
  const { directory, rotation, manager, project, fake, send, say, errors } = await collaboration();
  const id = await manager.openSession(project);
  const slot = manager.getSession(id)!;
  await slot.session.setModel(fake.getModel());
  await send({ type: 'open_session', sessionId: id });
  const prompts: Array<string> = [];
  fake.setResponses(
    ['@designer no affinity yet. @bob', 'Try a darker border, @alice.', 'Applied. @manager ask for approval.', 'Approved. @designer verify.', 'Verified.'].map(
      (reply) =>
        ({ messages }) => {
          prompts.push(JSON.stringify(messages));
          return fauxAssistantMessage(reply);
        },
    ),
  );
  await say(id, 'Suggest a design reviewer. @unknown');
  await slot.session.waitForIdle();
  await say(id, '@designer what would you change?');
  await vi.waitFor(() => expect(rotation.workRows('alice')).toMatchObject([{ sessionId: id, mentioned: true }]), { timeout: 7000 });
  expect(rotation.workRows('bob')).toHaveLength(0);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain(project);
  expect(prompts[1]).toContain('Suggest a design reviewer');
  expect(prompts[1].match(/what would you change/g)).toHaveLength(1);
  expect(slot.sessionSurface!.recentConversation().at(-1)).toMatchObject({ author: 'designer', message: 'Try a darker border, @alice.' });
  const {
    agents: [resident, designer],
  } = await directory.list('alice');
  expect(directory.members(id)).toEqual([designer.id]);
  await directory.saveAgentAffinity(resident.id, [project]);
  await say(id, '@bob heads up.');
  expect(rotation.workRows('bob')).toMatchObject([{ sessionId: id, mentioned: true }]);
  expect(prompts).toHaveLength(2);
  await say(id, '@coding @bob please apply that.');
  await vi.waitFor(() => expect(slot.sessionSurface!.recentConversation().at(-1)?.message).toBe('Verified.'), { timeout: 7000 });
  expect(prompts[2]).toContain('Try a darker border');
  expect(directory.members(id)).toContain(resident.id);
  expect(errors).not.toHaveBeenCalled();
}, 20_000);

it('keeps an unaddressed Team post quiet and lets a guest alert a human without polluting direct chat', async () => {
  const { directory, rotation, manager, fake, send, say, errors } = await collaboration();
  const {
    agents: [, designer],
    humans: [alice, bob],
  } = await directory.list('alice');
  await send({ type: 'save_team', name: 'Review', members: [alice, bob, designer], workspaces: [] });
  const [team] = directory.teams();
  await send({ type: 'open_session', sessionId: team.id });
  await say(team.id, 'We changed the mobile layout. @manager @carol');
  expect(directory.posts(team.id)[0].mentions).toEqual([]);
  expect(manager.getAgents()).toHaveLength(0);
  const seen: Array<string> = [];
  fake.setResponses([
    ({ messages }) => {
      seen.push(JSON.stringify(messages));
      return fauxAssistantMessage('Looks good. @manager @carol @bob please confirm.');
    },
  ]);
  await say(team.id, '@designer please review');
  await vi.waitFor(() => expect(rotation.workRows('bob')).toMatchObject([{ sessionId: team.id, mentioned: true }]), { timeout: 7000 });
  expect(seen[0]).toContain('We changed the mobile layout.');
  expect(directory.posts(team.id).map((p) => p.author.handle)).toEqual(['alice', 'alice', 'designer']);
  expect(directory.posts(team.id).at(-1)?.mentions).toEqual([bob]);
  expect(rotation.workRows('carol')).toEqual([]);
  expect(await manager.getAgents()[0].recentConversation()).toEqual([]);
  expect(rotation.workRows('alice')).toMatchObject([{ phase: 'active' }]);
  expect(errors).not.toHaveBeenCalled();
}, 15_000);

it('reattaches a completed durable guest turn after the relay stops without running it again', async () => {
  const { directory, fake, say, send, conversations, createRouter, errors } = await collaboration();
  const { agents } = await directory.list('alice');
  const team = await directory.saveTeam('alice', { name: 'Review', members: agents, workspaces: [] });
  await send({ type: 'open_session', sessionId: team.id });
  fake.setResponses([
    () => {
      conversations.stop();
      return fauxAssistantMessage('Recovered reply.');
    },
  ]);
  await say(team.id, '@designer review');
  await vi.waitFor(() => expect(conversations.busy(team.id)).toBe(false), { timeout: 7000 });
  expect(directory.posts(team.id)).toHaveLength(1);
  expect(directory.relays()).toHaveLength(1);
  const next = createRouter();
  onTestFinished(() => next.stop());
  next.recover(async () => false);
  await vi.waitFor(() => expect(directory.relays()).toEqual([]), { timeout: 7000 });
  expect(directory.posts(team.id).at(-1)?.message).toBe('Recovered reply.');
  expect(errors).not.toHaveBeenCalled();
}, 15_000);

it('advances the sender’s queue for direct Agent requests and queued messages, but not human-only posts', async () => {
  const { directory, advances, fake, say, send } = await collaboration();
  const { agents } = await directory.list('alice');
  const sessionId = agents[0].id;
  await send({ type: 'open_session', sessionId });
  await say(sessionId, '@bob take a look.');
  expect(advances).toEqual([]);

  const response = Promise.withResolvers<void>();
  fake.setResponses([
    async () => {
      await response.promise;
      return fauxAssistantMessage('Ready.');
    },
    fauxAssistantMessage('Updated.'),
  ]);
  try {
    await say(sessionId, 'Review the layout.');
    const receipt = { user: 'alice', sourceId: sessionId, reason: 'dispatch', phase: 'working' };
    expect(advances).toEqual([receipt]);
    await say(sessionId, 'Include mobile.');
    expect(advances).toEqual([receipt, receipt]);
  } finally {
    response.resolve();
  }
}, 15_000);

it('marks a fulfilled direct request Done without closing the chat or clearing another user’s mention', async () => {
  const { directory, rotation, fake, say, send } = await collaboration();
  const { agents } = await directory.list('alice');
  const sessionId = agents[0].id;
  await send({ type: 'open_session', sessionId });
  const finish = Promise.withResolvers<void>();
  const answering = Promise.withResolvers<void>();
  fake.setResponses([
    fauxAssistantMessage(fauxToolCall('pimote_request_done', {}), { stopReason: 'toolUse' }),
    async () => {
      answering.resolve();
      await finish.promise;
      return fauxAssistantMessage('The layout fits.');
    },
    fauxAssistantMessage('Which screen size?'),
  ]);
  const rows = () => rotation.workRows('alice');
  try {
    await say(sessionId, '@manager review the layout. FYI @bob');
    await answering.promise;
    expect(rows()).toMatchObject([{ sessionId, phase: 'working' }]);
  } finally {
    finish.resolve();
  }
  await vi.waitFor(() => expect(rows()).toMatchObject([{ sessionId, durable: true, phase: 'done' }]));
  await send({ type: 'detach_session', sessionId });
  expect(rows()).toEqual([]);
  expect(rotation.workRows('bob')).toMatchObject([{ sessionId, phase: 'waiting', mentioned: true }]);
  await send({ type: 'open_session', sessionId });
  expect(rows()).toMatchObject([{ sessionId, phase: 'done' }]);
  await say(sessionId, 'Try another size.');
  await vi.waitFor(() => expect(rows()).toMatchObject([{ sessionId, phase: 'waiting' }]));
}, 15_000);

it('keeps direct chats between the resident and humans even when another Agent has affinity', async () => {
  const { directory, rotation, fake, say, send, manager, errors } = await collaboration();
  const {
    agents: [resident, designer],
  } = await directory.list('alice');
  const sessionId = resident.id;
  await directory.saveAgentAffinity(designer.id, [resident.workspacePath!]);
  await send({ type: 'open_session', sessionId });
  const agent = manager.getAgent(sessionId)!;
  fake.setResponses([fauxAssistantMessage('Pick blue. @designer @bob @alice'), fauxAssistantMessage('Will do.')]);

  await say(sessionId, '@designer Which color?');
  await vi.waitFor(() => expect(rotation.workRows('alice')).toMatchObject([{ sessionId, mentioned: true }]), { timeout: 7000 });
  expect((await agent.recentConversation()).at(-1)).toMatchObject({ author: 'assistant', message: 'Pick blue. @designer @bob @alice' });
  expect(rotation.workRows('bob')).toEqual([]);

  await say(sessionId, '@bob @designer take a look.');
  expect(rotation.workRows('bob')).toMatchObject([{ sessionId, mentioned: true }]);
  expect(fake.state.callCount).toBe(1);
  await say(sessionId, '@manager @bob apply it.');
  await vi.waitFor(async () => expect((await agent.recentConversation()).at(-1)?.message).toBe('Will do.'), { timeout: 7000 });
  expect(fake.state.callCount).toBe(2);
  expect(manager.getAgents()).toEqual([agent]);
  expect(errors).not.toHaveBeenCalled();
}, 15_000);

it('does not reopen a direct chat to resume a legacy guest invitation', async () => {
  const { directory, conversations, manager } = await collaboration();
  const {
    agents: [resident, designer],
  } = await directory.list('alice');
  await directory.invite(resident.id, [designer.id]);
  directory.queueRelay({
    id: 'stale',
    conversationId: resident.id,
    recipient: { ...designer, kind: 'agent' },
    source: { id: 'old', author: 'alice', message: '@designer review' },
  });
  const restore = vi.fn(async () => true);
  conversations.recover(restore);
  await vi.waitFor(() => expect(directory.relays()).toEqual([]));
  expect(restore).not.toHaveBeenCalled();
  expect(manager.getAgents()).toEqual([]);
});
