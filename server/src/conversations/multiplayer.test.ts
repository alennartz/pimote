import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { PimoteCommand, PimoteEvent, PimoteResponse, PimoteServerMessage } from '../../../shared/dist/index.js';
import { AgentResources } from '../agents/models.js';
import { AgentService } from '../agents/runtime.js';
import { parseConfig } from '../config.js';
import { ExternalConversations } from '../external-conversations.js';
import { RotationFacts } from '../rotation-facts.js';
import { Rotation } from '../rotation.js';
import { Backlog } from '../work-queue/backlog.js';
import { createServer } from '../server.js';
import { PimoteConversationManager } from '../conversation-manager.js';
import { FileConversationMetadataStore } from '../conversation-metadata.js';
import { ConversationRecords } from '../conversation-records.js';
import { UserProfiles } from '../user-profiles.js';
import { ConversationDirectoryStore } from './directory.js';
import { Conversations } from './router.js';
import { guestInspection, guestLeave } from './inspect.js';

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
  vi.spyOn(AgentResources.prototype, 'prepare').mockResolvedValue({
    models,
    global: {},
    local: {},
    settings: { model: { provider, modelId }, thinkingLevel: 'high', brain: false },
  });
  const runtime = await ModelRuntime.create({ authPath: join(root, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(fake.provider);
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue(runtime);
  const profiles = new UserProfiles(join(root, 'profiles.json'));
  const facts = new RotationFacts(join(root, 'rotation.json'), (id) => rotation.changed(id));
  const advances: Array<{ user: string; sourceId: string; reason: string; phase?: string }> = [];
  const backlog = await Backlog.open(join(root, 'backlog.json'));
  const rotation = new Rotation({
    profiles,
    backlog,
    facts,
    tasks: () => [],
    participants: () => [],
    emit(user, event) {
      if (event.type === 'rotation_advance') {
        const phase = rotation.workRows(user).find((row) => row.conversationId === event.sourceId)?.phase;
        advances.push({ user, sourceId: event.sourceId, reason: event.reason, phase });
      }
    },
    cleanup: { summary: async () => undefined, affected: async () => [], commit: async () => {} },
  });
  const directory: ConversationDirectoryStore = new ConversationDirectoryStore({
    agents: () => manager,
    stateDir: root,
    managerRoot,
    users: () => ['alice', 'bob', 'carol'],
    primary: (p) => p,
    workspaces: async () => [{ name: 'Designer', path: designer, nature: 'agent' }],
  });
  const push = { notify: vi.fn(), scheduleSync: vi.fn() } as never;
  const manager = await PimoteConversationManager.create(config, push, {
    rotationFacts: facts,
    agentFolders: async () => [designer],
    agents: (host) =>
      new AgentService({
        config: () => ({}),
        directory,
        guestExtensions: (folder) => [
          guestLeave(folder, () => conversations),
          guestInspection(
            folder,
            () => host,
            () => directory,
          ),
        ],
      }),
  });
  const errors = vi.fn();
  const routers: Array<Conversations> = [];
  const createRouter = () => {
    const router = new Conversations(directory, {
      manager,
      rotation,
      recordTeam: (id, active) => facts.recordTeam(id, active),
      holders: (id) => profiles.holders(new Set([id])),
      linked: vi.fn(),
      changed: vi.fn(),
      error: errors,
    });
    routers.push(router);
    return router;
  };
  const conversations = createRouter();
  manager.guestBusy = (id) => conversations.busy(id);
  manager.onAgentActivity = (id) => {
    const agent = manager.getAgent(id);
    if (agent) {
      conversations.observeAgent(agent);
    }
  };
  manager.onBeforePrompt = (slot) => conversations.prepareCoding(slot);
  manager.onCodingReply = (slot, text, id) => conversations.reply(slot.slotState.id, text, id);
  const metadata = new FileConversationMetadataStore(join(root, 'metadata.json'));
  await metadata.initialize();
  const server = await createServer(
    config,
    manager,
    new ConversationRecords(),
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
  const sockets: Array<WebSocket> = [];
  onTestFinished(async () => {
    for (const router of routers) {
      router.stop();
    }
    for (const socket of sockets) {
      socket.terminate();
    }
    await server.close();
    await manager.dispose();
    rotation.dispose();
    await backlog.dispose();
    directory.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  const connect = async (user: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?clientId=${randomUUID()}&user=${user}`);
    sockets.push(ws);
    const responses: Array<PimoteResponse> = [];
    const events: Array<PimoteEvent> = [];
    ws.on('message', (data) => {
      const frame: PimoteServerMessage = JSON.parse(data.toString());
      if ('type' in frame) {
        events.push(...(frame.type === 'event_batch' ? frame.events : [frame]));
      } else {
        responses.push(frame);
      }
    });
    await once(ws, 'open');
    const request = async (command: PimoteCommand) => {
      const id = randomUUID();
      ws.send(JSON.stringify({ ...command, id }));
      return vi.waitUntil(() => responses.find((response) => response.id === id), { timeout: 5000 });
    };
    const send = async (command: PimoteCommand) => {
      const result = await request(command);
      expect(result, result.error).toMatchObject({ success: true });
      return result.data;
    };
    return { send, request, events, posts: () => events.filter((event) => event.type === 'guest_reply' || event.type === 'team_exchange') };
  };
  const { send, events, posts } = await connect('alice');
  const say = (conversationId: string, message: string) => send({ type: 'submit_chat_message', conversationId, message, delivery: 'steer', clientMessageId: randomUUID() });
  return { directory, rotation, advances, conversations, createRouter, manager, project, fake, send, say, errors, connect, events, posts };
}

it('pulls shared work without a conversation, sharing state and parking but not membership or locks', async () => {
  const { send, connect } = await collaboration();
  const bob = await connect('bob');
  const created = await send({ type: 'work_item_action', action: { op: 'create', title: 'Replace the cyan cartridge' } });
  if (!created || typeof created !== 'object' || !('id' in created) || typeof created.id !== 'string') {
    throw new Error('Missing item ID');
  }
  const { id } = created;
  const queue = { type: 'get_rotation' } as const;
  expect(await bob.send({ type: 'get_backlog' })).toMatchObject({ items: [{ id, state: 'new', queued: false }] });
  const pull = { type: 'work_item_action', action: { op: 'pull', id } } as const;
  await send(pull);
  expect(await bob.request({ type: 'work_item_action', action: { op: 'state', id, state: 'done' } })).toMatchObject({ success: false });
  await bob.send(pull);
  await send({ type: 'work_item_action', action: { op: 'lock', id, locked: true } });
  await send({ type: 'work_item_action', action: { op: 'park', id, park: { kind: 'manual' } } });
  await bob.send({ type: 'work_item_action', action: { op: 'state', id, state: 'done' } });
  const common = { id, state: 'done', park: { kind: 'manual' } };
  expect(await send(queue)).toMatchObject({ rows: [], workItems: [{ ...common, locked: true }] });
  expect(await bob.send(queue)).toMatchObject({ rows: [], workItems: [{ ...common, locked: false }] });
  await bob.send({ type: 'work_item_action', action: { op: 'remove', id } });
  expect(await bob.send({ type: 'get_backlog' })).toMatchObject({ items: [{ ...common, queued: false }] });
  expect(await send(queue)).toMatchObject({ workItems: [common] });
});

it('keeps guest replies in the coding transcript, wakes only addressees and restricts autonomous invitations to affinity', async () => {
  const { directory, rotation, conversations, manager, project, fake, send, say, errors } = await collaboration();
  const id = await manager.openConversation(project);
  const slot = manager.getConversation(id)!;
  await slot.session.setModel(fake.getModel());
  await send({ type: 'open_conversation', conversationId: id });
  const prompts: Array<string> = [];
  fake.setResponses(
    ['@designer no affinity yet. @bob', 'Try a darker border, @alice.', 'Applied for @alice. @manager ask for approval.', 'Approved. @designer verify.', 'Verified.'].map(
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
  await vi.waitFor(() => expect(conversations.busy(id)).toBe(false), { timeout: 7000 });
  expect(rotation.workRows('alice')).toMatchObject([{ conversationId: id, phase: 'blocked' }]);
  expect(rotation.workRows('bob')).toHaveLength(0);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain(project);
  expect(prompts[1]).toContain('Coding chat: project');
  expect(prompts[1]).toContain('Suggest a design reviewer');
  expect(prompts[1].match(/what would you change/g)).toHaveLength(1);
  expect(slot.conversationSurface!.recentConversation().at(-1)).toMatchObject({ author: 'designer', message: 'Try a darker border, @alice.' });
  const {
    agents: [resident, designer],
  } = await directory.list('alice');
  expect(directory.members(id)).toEqual([designer.id]);
  await directory.saveAgentAffinity(resident.id, [project]);
  await say(id, '@bob heads up.');
  expect(rotation.workRows('bob')).toMatchObject([{ conversationId: id, phase: 'blocked' }]);
  expect(prompts).toHaveLength(2);
  await say(id, '@coding @bob please apply that.');
  await vi.waitFor(() => expect(slot.conversationSurface!.recentConversation().at(-1)?.message).toBe('Verified.'), { timeout: 7000 });
  expect(rotation.workRows('alice')).toMatchObject([{ conversationId: id, phase: 'blocked' }]);
  expect(prompts[2]).toContain('Try a darker border');
  expect(directory.members(id)).toContain(resident.id);
  expect(errors).not.toHaveBeenCalled();
}, 20_000);

it('lets a coding guest leave without a reply, then rejoin when mentioned again', async () => {
  const { conversations, directory, manager, project, fake, errors, send, say } = await collaboration();
  const conversationId = await manager.openConversation(project);
  const surface = manager.getConversation(conversationId)!.conversationSurface!;
  await send({ type: 'open_conversation', conversationId });
  const {
    agents: [, designer],
  } = await directory.list('alice');
  fake.setResponses([fauxAssistantMessage(fauxToolCall('leave_conversation', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('Back for another look.')]);
  await say(conversationId, '@designer you can leave now.');
  await vi.waitFor(() => expect(conversations.busy(conversationId)).toBe(false), { timeout: 7000 });
  expect(directory.members(conversationId)).toEqual([]);
  expect(surface.recentConversation().map((line) => line.message)).toEqual(['@designer you can leave now.', 'Designer left the chat.']);
  expect(fake.state.callCount).toBe(1);

  await say(conversationId, '@designer review the new layout.');
  await vi.waitFor(() => expect(surface.recentConversation().at(-1)?.message).toBe('Back for another look.'), { timeout: 7000 });
  expect(directory.members(conversationId)).toEqual([designer.id]);
  await vi.waitFor(() => expect(conversations.busy(conversationId)).toBe(false));
  await send({ type: 'archive_conversation', conversationIds: [conversationId], workspacePath: project, archived: true });
  expect(directory.members(conversationId)).toEqual([]);
  expect(errors).not.toHaveBeenCalled();
}, 20_000);

it('reopens an idle coding host to record a guest departure without starting a turn', async () => {
  const { conversations, directory, manager, project, fake, send, say } = await collaboration();
  const id = await manager.openConversation(project);
  await send({ type: 'open_conversation', conversationId: id });
  const {
    agents: [, designer],
  } = await directory.list('alice');
  fake.setResponses([fauxAssistantMessage('Here.')]);
  await say(id, '@designer hello');
  await vi.waitFor(() => expect(conversations.busy(id)).toBe(false));
  const file = manager.getConversation(id)!.session.sessionFile!;
  await manager.closeConversation(id);
  conversations.recover(async (host) => (await manager.openConversation(project, file)) === host);
  await conversations.removeGuest(id, designer.id);
  expect(manager.getConversation(id)?.conversationSurface?.recentConversation().at(-1)?.message).toBe('Designer left the chat.');
  expect(directory.members(id)).toEqual([]);
  expect(fake.state.callCount).toBe(1);
}, 20_000);

it('does not let a delayed invitation cross a removal and revokes guests when deleting the host', async () => {
  const { conversations, directory, manager, project, fake, send, say } = await collaboration();
  const conversationId = await manager.openConversation(project);
  await send({ type: 'open_conversation', conversationId });
  const {
    agents: [, designer],
  } = await directory.list('alice');
  fake.setResponses([fauxAssistantMessage('Here.'), fauxAssistantMessage('Back.')]);
  await say(conversationId, '@designer hello');
  await vi.waitFor(() => expect(conversations.busy(conversationId)).toBe(false));
  const stale = await conversations.address(conversationId, 'alice', '@designer old task');
  await send({ type: 'remove_guest', conversationId, agentId: designer.id });
  expect(directory.members(conversationId)).toEqual([]);
  await say(conversationId, '@designer new task');
  await vi.waitFor(() => expect(conversations.busy(conversationId)).toBe(false));
  expect(directory.members(conversationId)).toEqual([designer.id]);
  await stale!.accepted();
  expect(directory.relays()).toEqual([]);
  await send({ type: 'delete_conversation', conversationId, workspacePath: project });
  expect(directory.members(conversationId)).toEqual([]);
  expect(fake.state.callCount).toBe(2);
}, 20_000);

it('revokes running and queued mentions when a user removes a guest, even if immediately reinvited', async () => {
  const { conversations, directory, manager, project, fake, errors, send, say, connect, posts } = await collaboration();
  const conversationId = await manager.openConversation(project);
  const surface = manager.getConversation(conversationId)!.conversationSurface!;
  await send({ type: 'open_conversation', conversationId });
  const {
    agents: [, designer],
  } = await directory.list('alice');
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fake.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage('Old answer. @coding keep working.');
    },
    fauxAssistantMessage('New answer.'),
  ]);
  try {
    await say(conversationId, '@designer first question');
    await started.promise;
    const viewer = await connect('alice');
    expect(await viewer.send({ type: 'get_rotation' })).toMatchObject({
      guestRuns: [{ conversationId: expect.stringContaining(`~${conversationId}`), agentId: designer.id, name: designer.name }],
    });
    await say(conversationId, '@designer second question');
    await send({ type: 'remove_guest', conversationId, agentId: designer.id });
    expect(directory.members(conversationId)).toEqual([]);
    expect(directory.relays()).toEqual([]);
    expect(await viewer.send({ type: 'get_rotation' })).toMatchObject({ guestRuns: [] });
    await say(conversationId, '@designer new question');
  } finally {
    release.resolve();
  }
  await vi.waitFor(() => expect(conversations.busy(conversationId)).toBe(false), { timeout: 7000 });
  expect(
    surface
      .recentConversation()
      .filter(({ author }) => author === 'designer')
      .map(({ message }) => message),
  ).toEqual(['Designer left the chat.', 'New answer.']);
  expect(await send({ type: 'get_rotation' })).toMatchObject({ guestRuns: [] });
  expect(posts()).toEqual([
    {
      type: 'guest_reply',
      conversationId: expect.stringContaining(`~${conversationId}`),
      agentId: designer.id,
      name: designer.name,
      text: 'New answer.',
      entryId: surface.recentConversation().at(-1)?.id,
    },
  ]);
  expect(fake.state.callCount).toBe(2);
  expect(errors).not.toHaveBeenCalled();
}, 20_000);

it('reflects a guest woken by inner dialogue on an open coding host without publishing its private exchange', async () => {
  const { directory, manager, project, fake, send, connect, events, posts } = await collaboration();
  const conversationId = await manager.openConversation(project);
  await send({ type: 'open_conversation', conversationId });
  const outsider = await connect('bob');
  const {
    agents: [, designer],
  } = await directory.list('alice');
  await directory.invite(conversationId, [designer.id]);
  const chat = (await manager.openAgent(designer.workspacePath!))!;
  const thread = (await chat.joinGuest(conversationId, { name: 'Coding' }))!;
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const respond = async ({ messages }: TranscriptContext) => {
    if (messages.some((m) => m.role === 'system' && m.toolsAdded?.some((tool) => tool.name === 'pimote_request_done'))) {
      return fauxAssistantMessage('Direct reply.');
    }
    started.resolve();
    await release.promise;
    return fauxAssistantMessage('Private reply.');
  };
  fake.setResponses([fauxAssistantMessage(fauxToolCall('inner_dialogue_post', { to: [thread.id], message: 'Private request.' }), { stopReason: 'toolUse' }), respond, respond]);
  events.length = 0;
  try {
    await chat.submit('Notify coding.');
    await started.promise;
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'rotation_changed' }));
    expect(await send({ type: 'get_rotation' })).toMatchObject({
      guestRuns: [{ name: designer.name, agentId: designer.id, conversationId: expect.stringContaining(`~${conversationId}`) }],
    });
    expect(await outsider.send({ type: 'get_rotation' })).toMatchObject({ guestRuns: [] });
    events.length = 0;
  } finally {
    release.resolve();
  }
  await vi.waitFor(() => expect(events).toContainEqual({ type: 'rotation_changed' }));
  expect(await send({ type: 'get_rotation' })).toMatchObject({ guestRuns: [] });
  expect(posts()).toEqual([]);
  expect(outsider.posts()).toEqual([]);
}, 15_000);

it('resumes a guest in the original external conversation and delivers attributed context without rerunning the guest', async () => {
  const { conversations, createRouter, directory, project, fake, errors } = await collaboration();
  const prompts: Array<string> = [];
  const prepare = vi.fn(async () => {});
  const open = (router: Conversations) =>
    ExternalConversations.load({
      directory: join(project, 'external'),
      conversations: router,
      prepareExternalWorkspace: prepare,
      registerMcp: async () => ({ server: { name: 'pimote', url: 'http://localhost/mcp', headers: [] } }),
      harnesses: () => [
        {
          id: 'test',
          label: 'Test',
          open: async ({ emit }) => ({
            externalId: 'original',
            cancel: async () => {},
            dispose: async () => {},
            prompt: async (text) => {
              prompts.push(text);
              emit({ type: 'text', text: 'Done. @designer verify.' });
              return 'completed';
            },
          }),
        },
      ],
    });
  const external = await open(conversations);
  const slot = await external.create(project, 'test');
  const observer = { clientId: 'alice' };
  slot.attach(observer, () => true, 'alice');
  const text = '@designer review the navigation.';
  const address = (await conversations.address(slot.id, 'alice', text))!;
  await slot.postPassive({ text, author: address.author, requestId: address.requestId }, observer, 'alice');
  const seen: Array<string> = [];
  fake.setResponses([
    ({ messages }) => {
      seen.push(JSON.stringify(messages));
      conversations.stop();
      return fauxAssistantMessage('@coding fix the contrast.');
    },
    fauxAssistantMessage('Verified.'),
  ]);
  await address.accepted();
  await expect(external.archive(slot.id, project, true)).rejects.toThrow(/guest Agent/);
  await vi.waitFor(() => expect(conversations.busy(slot.id)).toBe(false), { timeout: 7000 });
  expect(directory.relays()).toHaveLength(1);
  expect(prompts).toEqual([]);
  expect(seen[0]).toContain(project);
  expect(seen[0].match(/review the navigation/g)).toHaveLength(1);
  await external.shutdown();

  const next = createRouter();
  const restarted = await open(next);
  onTestFinished(() => restarted.shutdown());
  next.recover(async () => false);
  await vi.waitFor(
    () => {
      expect(restarted.getLive(slot.id)?.recentConversation().at(-1)?.message).toBe('Verified.');
      expect(next.busy(slot.id)).toBe(false);
    },
    { timeout: 7000 },
  );
  expect(restarted.getRecord(slot.id)?.messages.map((message) => message.author?.handle ?? message.role)).toEqual(['alice', 'designer', 'assistant', 'designer']);
  expect(prepare).toHaveBeenCalledWith(project);
  expect(fake.state.callCount).toBe(2);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('review the navigation');
  expect(prompts[0]).toContain('From @designer:');
  expect(prompts[0]).toContain('@coding fix the contrast.');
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
  await send({ type: 'open_conversation', conversationId: team.id });
  expect(await send({ type: 'conversation_directory', conversationId: team.id })).toMatchObject({ members: team.members });
  await say(team.id, 'We changed the mobile layout. @manager @carol');
  expect(directory.posts(team.id)[0].mentions).toEqual([]);
  expect(fake.state.callCount).toBe(0);
  const seen: Array<string> = [];
  fake.setResponses([
    ({ messages }) => {
      seen.push(JSON.stringify(messages));
      return fauxAssistantMessage('Looks good. @manager @carol @bob please confirm.');
    },
  ]);
  await say(team.id, '@designer please review');
  await vi.waitFor(() => expect(rotation.workRows('bob')).toMatchObject([{ conversationId: team.id, phase: 'blocked' }]), { timeout: 7000 });
  expect(seen[0]).toContain('We changed the mobile layout.');
  expect(seen[0]).not.toContain('leave_conversation');
  expect(directory.posts(team.id).map((p) => p.author.handle)).toEqual(['alice', 'alice', 'designer']);
  expect(directory.posts(team.id).at(-1)?.mentions).toEqual([bob]);
  expect(rotation.workRows('carol')).toEqual([]);
  expect(await manager.getAgents()[0].recentConversation()).toEqual([]);
  expect(rotation.workRows('alice')).toEqual(rotation.workRows('bob'));
  expect((await rotation.snapshot('alice')).rows).toMatchObject([{ conversationId: team.id, phase: 'blocked' }]);
  expect(errors).not.toHaveBeenCalled();
}, 15_000);

it('shows queued and running Team work only to open members and clears it after delivery', async () => {
  const { directory, conversations, manager, fake, send, say, connect, events } = await collaboration();
  const {
    agents: [, designer],
    humans: [, bob, carol],
  } = await directory.list('alice');
  const team = await directory.saveTeam('alice', { name: 'Review', members: [designer, bob, carol], workspaces: [] });
  const board = { type: 'open_conversation', conversationId: team.id } as const;
  const rotation = { type: 'get_rotation' } as const;
  const removed = await connect('bob');
  const closed = await connect('carol');
  await send(board);
  await removed.send(board);
  const folder = Promise.withResolvers<string>();
  vi.spyOn(manager, 'resolveAgentFolder').mockReturnValueOnce(folder.promise);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fake.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage('Looks good.');
    },
  ]);
  events.length = 0;
  try {
    const post = await conversations.postTeam(team.id, 'alice', '@designer please review');
    const run = { conversationId: expect.stringContaining(`~${team.id}`), agentId: designer.id, name: designer.name, since: post.timestamp, requestId: post.id };
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'rotation_changed' }));
    expect(await send(rotation)).toMatchObject({ rows: [{ phase: 'active' }], guestRuns: [{ ...run, queued: true }] });
    expect(await removed.send(rotation)).toMatchObject({ guestRuns: [{ ...run, queued: true }] });
    expect(await closed.send(rotation)).toMatchObject({ guestRuns: [] });
    // Bypass the socket close to exercise a stale open profile after revocation.
    await directory.saveTeam('alice', { ...team, teamId: team.id, members: [designer, carol] });
    expect(await removed.send(rotation)).toMatchObject({ guestRuns: [] });
    events.length = 0;
    folder.resolve(designer.workspacePath!);
    await started.promise;
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'rotation_changed' }));
    expect(await send(rotation)).toMatchObject({ rows: [{ phase: 'active' }], guestRuns: [{ ...run, queued: false }] });
    expect(await removed.send(rotation)).toMatchObject({ guestRuns: [] });
    expect(await closed.send(rotation)).toMatchObject({ guestRuns: [] });
    events.length = 0;
  } finally {
    folder.resolve(designer.workspacePath!);
    release.resolve();
  }
  await vi.waitFor(() => expect(conversations.busy(team.id)).toBe(false));
  await vi.waitFor(() => expect(events).toContainEqual({ type: 'rotation_changed' }));
  expect(await send(rotation)).toMatchObject({ rows: [{ phase: 'blocked' }], guestRuns: [] });
  expect(directory.posts(team.id).at(-1)?.message).toBe('Looks good.');
  fake.setResponses([fauxAssistantMessage('The contrast is better.')]);
  await say(team.id, 'Why?');
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'message_end',
      message: expect.objectContaining({ content: [{ type: 'text', text: 'Why?' }], implicitTeamHandles: [designer.handle] }),
    }),
  );
  await vi.waitFor(() => expect(directory.posts(team.id).at(-1)).toMatchObject({ author: { id: designer.id }, message: 'The contrast is better.' }));
}, 15_000);

it('removes queued activity on Team roster changes even before the old relay drains', async () => {
  const { directory, conversations, manager, send, events } = await collaboration();
  const {
    agents: [, designer],
  } = await directory.list('alice');
  const team = await directory.saveTeam('alice', { name: 'Review', members: [designer], workspaces: [] });
  await send({ type: 'open_conversation', conversationId: team.id });
  const folder = Promise.withResolvers<string>();
  vi.spyOn(manager, 'resolveAgentFolder').mockReturnValueOnce(folder.promise);
  try {
    await conversations.postTeam(team.id, 'alice', '@designer please review');
    expect(await send({ type: 'get_rotation' })).toMatchObject({ guestRuns: [{ agentId: designer.id, queued: true }] });
    events.length = 0;
    await send({ type: 'save_team', teamId: team.id, revision: team.revision, name: team.name, members: [], workspaces: [] });
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'rotation_changed' }));
    expect(await send({ type: 'get_rotation' })).toMatchObject({ guestRuns: [] });
  } finally {
    folder.resolve(designer.workspacePath!);
  }
  await vi.waitFor(() => expect(conversations.busy(team.id)).toBe(false));
}, 15_000);

it('shows an autonomous Team thread without disclosing private input or attributing it to a post', async () => {
  const { directory, manager, fake, send } = await collaboration();
  const {
    agents: [, designer],
  } = await directory.list('alice');
  const team = await directory.saveTeam('alice', { name: 'Review', members: [designer], workspaces: [] });
  await send({ type: 'open_conversation', conversationId: team.id });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fake.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage('Private reply.');
    },
  ]);
  const reply = manager.getAgent(designer.id)!.participate(team.id, 'Private message.', 'private-id');
  try {
    await started.promise;
    expect(await send({ type: 'get_rotation' })).toEqual(
      expect.objectContaining({
        guestRuns: [{ conversationId: expect.stringContaining(`~${team.id}`), agentId: designer.id, name: designer.name, since: expect.any(Number) }],
      }),
    );
  } finally {
    release.resolve();
    await reply;
  }
  expect(await send({ type: 'get_rotation' })).toMatchObject({ guestRuns: [] });
}, 15_000);

it('shows only newly addressed Agent posts to open Team members, even while a revoked user still holds the board', async () => {
  const { directory, conversations, fake, send, connect, posts } = await collaboration();
  const {
    agents: [manager, designer],
    humans: [, bob, carol],
  } = await directory.list('alice');
  const team = await directory.saveTeam('alice', { name: 'Review', members: [manager, designer, bob, carol], workspaces: [] });
  const board = { type: 'open_conversation', conversationId: team.id } as const;
  const removed = await connect('bob');
  const closed = await connect('carol');
  await send(board);
  await removed.send(board);
  const lookup = { type: 'conversation_directory', conversationId: team.id } as const;
  expect(await removed.send(lookup)).toMatchObject({ members: expect.arrayContaining([expect.objectContaining({ id: designer.id })]) });
  await directory.saveTeam('alice', { ...team, teamId: team.id, members: [manager, designer, carol] });
  expect(await removed.request(lookup)).toMatchObject({ success: false, error: 'Team not found.' });
  await conversations.postAsAgent(team.id, manager.id, 'No call: `@designer`, @manager.');
  fake.setResponses([fauxAssistantMessage('Looks good.')]);
  const text = '@designer @designer check this, @alice.';
  const post = await conversations.postAsAgent(team.id, manager.id, text);
  await vi.waitFor(() => expect(conversations.busy(team.id)).toBe(false));
  expect(await send({ type: 'get_rotation' })).toMatchObject({ guestRuns: [] });
  expect(posts()).toEqual([
    {
      type: 'team_exchange',
      conversationId: expect.stringContaining(`~${team.id}`),
      boardName: team.name,
      agentId: manager.id,
      name: manager.name,
      entryId: post.id,
      text,
      recipients: [{ agentId: designer.id, name: designer.name }],
    },
  ]);
  const reconnected = await connect('alice');
  for (const client of [reconnected, removed, closed]) {
    await client.send({ type: 'get_rotation' });
    expect(client.posts()).toEqual([]);
  }
}, 15_000);

it('does not wake a rejoined Team member for a mention from its prior membership', async () => {
  const { directory, rotation, conversations, fake } = await collaboration();
  const {
    agents: [, designer],
  } = await directory.list('alice');
  const team = await directory.saveTeam('alice', { name: 'Review', members: [designer], workspaces: [] });
  vi.spyOn(rotation, 'messageSent').mockImplementationOnce(async () => {
    const removed = await directory.saveTeam('alice', { ...team, teamId: team.id, members: [] });
    await directory.saveTeam('alice', { ...removed, teamId: team.id, members: [designer] });
  });
  await conversations.postTeam(team.id, 'alice', '@designer review');
  expect(directory.isGuest(team.id, designer.id)).toBe(true);
  expect(directory.relays()).toEqual([]);
  expect(fake.state.callCount).toBe(0);
});

it('reattaches a completed durable guest turn after the relay stops without running it again', async () => {
  const { directory, fake, say, send, conversations, createRouter, errors } = await collaboration();
  const { agents } = await directory.list('alice');
  const team = await directory.saveTeam('alice', { name: 'Review', members: agents, workspaces: [] });
  await send({ type: 'open_conversation', conversationId: team.id });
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
  const [post] = directory.posts(team.id);
  const hosts = new Set([team.id]);
  expect(await next.guestRuns('alice', hosts)).toMatchObject([{ requestId: post.id, since: post.timestamp }]);
  await vi.waitFor(() => expect(directory.relays()).toEqual([]), { timeout: 7000 });
  expect(await next.guestRuns('alice', hosts)).toEqual([]);
  expect(directory.posts(team.id).at(-1)?.message).toBe('Recovered reply.');
  expect(errors).not.toHaveBeenCalled();
}, 15_000);

it('advances the sender’s queue for direct Agent requests and queued messages, but not human-only posts', async () => {
  const { directory, advances, fake, say, send } = await collaboration();
  const { agents } = await directory.list('alice');
  const conversationId = agents[0].id;
  await send({ type: 'open_conversation', conversationId });
  await say(conversationId, '@bob take a look.');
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
    await say(conversationId, 'Review the layout.');
    const receipt = { user: 'alice', sourceId: conversationId, reason: 'dispatch', phase: 'active' };
    expect(advances).toEqual([receipt]);
    await say(conversationId, 'Include mobile.');
    expect(advances).toEqual([receipt, receipt]);
  } finally {
    response.resolve();
  }
}, 15_000);

it('shares Done on a direct request with everyone who opened the chat', async () => {
  const { directory, rotation, fake, say, send } = await collaboration();
  const { agents } = await directory.list('alice');
  const conversationId = agents[0].id;
  await send({ type: 'open_conversation', conversationId });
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
    await say(conversationId, '@manager review the layout. FYI @bob');
    await answering.promise;
    expect(rows()).toMatchObject([{ conversationId, phase: 'active' }]);
  } finally {
    finish.resolve();
  }
  await vi.waitFor(() => expect(rows()).toMatchObject([{ conversationId, durable: true, phase: 'done' }]));
  await send({ type: 'detach_conversation', conversationId });
  expect(rows()).toEqual([]);
  expect(rotation.workRows('bob')).toMatchObject([{ conversationId, phase: 'done' }]);
  await send({ type: 'open_conversation', conversationId });
  expect(rows()).toMatchObject([{ conversationId, phase: 'done' }]);
  await say(conversationId, 'Try another size.');
  await vi.waitFor(() => expect(rows()).toMatchObject([{ conversationId, phase: 'blocked' }]));
}, 15_000);

it('keeps direct chats between the resident and humans even when another Agent has affinity', async () => {
  const { directory, rotation, fake, say, send, manager, errors } = await collaboration();
  const {
    agents: [resident, designer],
  } = await directory.list('alice');
  const conversationId = resident.id;
  await directory.saveAgentAffinity(designer.id, [resident.workspacePath!]);
  await send({ type: 'open_conversation', conversationId });
  const agent = manager.getAgent(conversationId)!;
  fake.setResponses([fauxAssistantMessage('Pick blue. @designer @bob @alice'), fauxAssistantMessage('Will do.')]);

  await say(conversationId, '@designer Which color?');
  await vi.waitFor(() => expect(rotation.workRows('alice')).toMatchObject([{ conversationId, phase: 'blocked' }]), { timeout: 7000 });
  expect((await agent.recentConversation()).at(-1)).toMatchObject({ author: 'assistant', message: 'Pick blue. @designer @bob @alice' });
  expect(rotation.workRows('bob')).toEqual([]);

  await say(conversationId, '@bob @designer take a look.');
  expect(rotation.workRows('bob')).toMatchObject([{ conversationId, phase: 'blocked' }]);
  expect(fake.state.callCount).toBe(1);
  await say(conversationId, '@manager @bob apply it.');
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
