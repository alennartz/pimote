import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { expect, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { parseConfig } from '../src/config.js';
import { createExternalConversationManagement } from '../src/external-conversation-management.js';
import { ExternalConversations } from '../src/external-conversations.js';
import { serverId } from '../src/federation/config.js';
import { Control } from '../src/federation/control.js';
import { QueueLink } from '../src/federation/queue-link.js';
import { serveWorkQueue } from '../src/federation/queue.js';
import { Topology } from '../src/federation/topology.js';
import { Rotation } from '../src/rotation.js';
import { RotationFacts } from '../src/rotation-facts.js';
import { RotationSubscriptions } from '../src/rotation-subscriptions.js';
import { UserProfiles } from '../src/user-profiles.js';
import { AgentResources } from '../src/agents/models.js';
import { agentConversationId, AgentService } from '../src/agents/runtime.js';
import { ConversationRecords } from '../src/conversation-records.js';
import type { ManagerToolContext } from '../src/manager/types.js';
import { PushNotificationService } from '../src/push-notification.js';
import { PimoteConversationManager } from '../src/conversation-manager.js';
import { ConversationDelivery } from '../src/conversation-message.js';
import { createAgentMessagingExtension, createQueueExtension } from '../src/manager/durable.js';
import { QueueMonitor } from '../src/manager/queue-monitor.js';

async function queue(dir: string, id: string, config: ReturnType<typeof parseConfig>, model: Parameters<AgentSession['setModel']>[0]) {
  const profiles = new UserProfiles(join(dir, 'profiles.json'));
  const facts = new RotationFacts(join(dir, 'rotation.json'), (id) => rotation.changed(id));
  let external: ReturnType<typeof createExternalConversationManagement> | undefined;
  const rotation: Rotation = new Rotation({
    profiles,
    facts: { get: (id) => facts.get(id) ?? external?.rotationFact(id) },
    tasks: () => [],
    participants: () => [],
    hasPeer: (username) => subscriptions.hasPeer(username),
    emit: (user, event) => {
      subscriptions.onRotation(user, event);
    },
    cleanup: { summary: async () => undefined, affected: async () => [], commit: async () => {} },
  });
  let service!: AgentService;
  const push = new PushNotificationService({ sendNotification: vi.fn() }, { load: vi.fn(), save: vi.fn() }, profiles);
  const manager = await PimoteConversationManager.create(config, push, {
    agents: () => {
      service = new AgentService({
        config: () => config,
        voiceAuthor: async (username) => ({ kind: 'human', id: username, name: username, handle: username.toLowerCase() }),
        managerExtensions: (folder, conversationId) => [createAgentMessagingExtension({ folder, conversationId, manager: tools(''), delivery, monitor })],
        directExtensions: (folder) => (folder === config.managerRoot ? [createQueueExtension(monitor)] : []),
      });
      return service;
    },
    rotationFacts: facts,
    rotationDispatch: (conversationId, users) => void rotation.dispatch(conversationId, users),
  });
  const subscriptions = new RotationSubscriptions(id, profiles, rotation, facts, manager, new ConversationRecords(), () => external);
  const delivery = new ConversationDelivery(
    id,
    () => manager,
    undefined,
    undefined,
    (root, target) => subscriptions.sent(root, target),
    () => external,
  );
  const taskPath = join(dir, 'task');
  const tasks: ManagerToolContext['taskWorkspaces'] = {
    primaryFor: (path: string) => (path === taskPath ? dir : undefined),
    paths: () => [],
    decorate: (workspaces) => workspaces,
    request: async (request) => {
      if (request.op !== 'create') {
        throw new Error('Expected a task creation');
      }
      const { primary, name } = request;
      await mkdir(taskPath);
      return { task: { id: 'task', primary, path: taskPath, name, state: 'active', createdAt: Date.now(), checkouts: [] } };
    },
  };
  const administration: Pick<ManagerToolContext, 'agents'> = {};
  const tools = (user: string): ManagerToolContext => ({
    ...administration,
    config,
    serverId: id,
    queue: {
      subscriptions,
      rotation,
      close: (user, id) => profiles.unlink(user, id),
      listUsers: () => profiles.summaries().map(({ name }) => ({ username: name, connected: true })),
    },
    conversations: {
      getAllConversations: () =>
        manager
          .getAllConversations()
          .map((slot) => ({ conversationId: slot.session.sessionId, name: slot.session.sessionName, workspacePath: slot.workspacePath, status: 'idle', needsAttention: false })),
      resumeConversation: vi.fn(),
      listDiskConversations: async () => [],
      archiveConversations: vi.fn(),
      openConversation: async (path, message, harnessId) =>
        harnessId && external ? external.openConversation(path, message, harnessId, user) : (await open(user, path)).session.sessionId,
    },
    taskWorkspaces: tasks,
    taskIndex: vi.fn(),
    workspaces: {
      list: async () => [
        {
          path: dir,
          name: 'Project',
          nature: 'code',
          shortcutCount: 0,
          favorite: false,
          archived: false,
          tags: [],
          missing: false,
          activeConversationCount: 0,
          externalProcessCount: 0,
        },
      ],
      update: vi.fn(),
      createHub: vi.fn(),
      addMember: vi.fn(),
      removeMember: vi.fn(),
      disbandHub: vi.fn(),
    },
    themes: { listKnownUsers: vi.fn(), setKnownUserTheme: vi.fn(), prepareDemo: vi.fn() },
    repos: { runOpenHooks: vi.fn(), invalidateListing: vi.fn() },
    creators: { create: vi.fn() },
    notifyWorkspacesChanged: vi.fn(),
  });
  async function open(username: string, workspacePath = dir) {
    const conversationId = await manager.openConversation(workspacePath);
    const slot = manager.getConversation(conversationId);
    if (!slot) {
      throw new Error('Expected a Pi session');
    }
    await slot.session.setModel(model);
    slot.session.setSessionName(username + ' queue item');
    await profiles.link(username, { conversationId, workspacePath });
    return slot;
  }
  profiles.onOpenConversationsChange = () => subscriptions.refresh();
  const conversationId = agentConversationId(config.managerRoot);
  const monitor = new QueueMonitor({ conversationId, subscriptions, getChat: () => manager.getAgent(conversationId), tools });
  async function installFixtureHarness() {
    const conversations = await ExternalConversations.load({
      directory: join(dir, 'external'),
      harnesses: () => [
        {
          id: 'fixture',
          label: 'Fixture',
          supportsDefaultModel: true,
          open: async (options) => ({
            externalId: options.externalId ?? randomUUID(),
            async prompt(text) {
              options.emit({ type: 'text', text: `Reviewed: ${text}` });
              return 'completed';
            },
            async cancel() {},
            async dispose() {},
          }),
        },
      ],
      registerMcp: async () => ({ server: { name: 'pimote', url: 'http://localhost/mcp', headers: [] } }),
    });
    onTestFinished(() => conversations.shutdown());
    external = createExternalConversationManagement(conversations, {
      prepare: async () => {},
      opened: async (slot, username) => {
        if (username) {
          await profiles.link(username, { conversationId: slot.id, workspacePath: slot.workspacePath });
        }
      },
      archived: async () => {},
    });
    return conversations;
  }
  return { dir, id, config, profiles, rotation, manager, delivery, subscriptions, tools, open, service, monitor, installFixtureHarness, administration };
}

export async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'pimote-manager-'));
  const folder = join(dir, 'manager');
  await mkdir(folder);
  await writeFile(join(folder, 'SOUL.md'), 'Your custom Manager instructions.');
  vi.stubEnv('PI_CODING_AGENT_DIR', join(dir, 'agent'));
  const faux = fauxProvider();
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue(runtime);
  const model = faux.getModel();
  const config = parseConfig(JSON.stringify({ roots: [dir], managerRoot: folder }));
  const local = await queue(dir, serverId(dir), config, model);
  const { manager, monitor, profiles, service } = local;
  const alice = await local.open('Alice');
  const bob = await local.open('Bob');
  const resident = fauxProvider();
  const models = createModels();
  models.setProvider(resident.provider);
  const { provider, id: modelId } = resident.getModel();
  vi.spyOn(AgentResources.prototype, 'prepare').mockResolvedValue({
    models,
    global: {},
    local: {},
    settings: { model: { provider, modelId }, thinkingLevel: 'high', brain: false },
  });
  onTestFinished(async () => {
    await local.manager.dispose();
    local.rotation.dispose();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  async function openChat() {
    const chat = await manager.openAgent(folder);
    if (!chat) {
      throw new Error('Expected a Manager chat');
    }
    return chat;
  }
  let chat = await openChat();
  await profiles.link('Alice', { conversationId: chat.id, workspacePath: folder });
  const act = async (tool: string, args: Parameters<typeof fauxToolCall>[1] = {}, user = 'Alice') => {
    const prompts: Array<string> = [];
    resident.setResponses([
      ({ messages }) => {
        prompts.push(getCurrentSystemPrompt(messages));
        return fauxAssistantMessage(fauxToolCall('pimote_' + tool, args), { stopReason: 'toolUse' });
      },
      ({ messages }) => {
        prompts.push(getCurrentSystemPrompt(messages));
        return fauxAssistantMessage('Noted.');
      },
    ]);
    let off: (() => void) | undefined;
    const settled = new Promise<void>((resolve) => {
      off = chat.subscribe((event) => {
        if (event.type === 'agent_settled') {
          resolve();
        }
      });
    });
    try {
      await chat.submit('Bob asks for ' + tool, randomUUID(), 'followUp', user ? { kind: 'human', id: user, name: user, handle: user.toLowerCase() } : undefined);
      await settled;
      const result = (await chat.historyPage()).entries.reverse().find(({ message }) => message.role === 'toolResult')?.message;
      if (!result || result.role !== 'toolResult') {
        throw new Error('No tool result');
      }
      return { error: result.isError, output: JSON.stringify(result.content), prompts };
    } finally {
      off?.();
    }
  };
  return {
    ...local,
    alice,
    bob,
    faux,
    model,
    resident,
    act,
    chat,
    start: (user = 'Alice', signal?: AbortSignal) => monitor.start(user, signal),
    async restart() {
      await service.unload(folder);
      chat = await openChat();
    },
  };
}

export async function federate(local: Awaited<ReturnType<typeof setup>>) {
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
