import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { parseConfig } from '../config.js';
import { createAskManagerExtension } from '../manager/ask-manager.js';
import type { PushNotificationService } from '../push-notification.js';
import { PimoteConversationManager } from '../conversation-manager.js';
import { ConversationDelivery } from '../conversation-message.js';
import { ConversationRecords, resolveConversationAcrossWorkspaces } from '../conversation-records.js';
import { FileConversationMetadataStore } from '../conversation-metadata.js';
import { serverId } from './config.js';
import type { FederationConfig } from './config.js';
import { Control } from './control.js';
import { Topology } from './topology.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function pair(allowReplies: boolean) {
  const home = await mkdtemp(join(tmpdir(), 'pimote-delegation-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', join(home, 'agent'));
  const faux = fauxProvider();
  const runtime = await ModelRuntime.create({ authPath: join(home, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue(runtime);
  const listener = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(listener, 'listening');
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const token = randomUUID();
  const local = serverId(join(home, 'local'));
  const remote = serverId(join(home, 'remote'));
  const cleanup: Array<() => Promise<void>> = [];
  onTestFinished(async () => {
    listener.close();
    await Promise.all(cleanup.map((close) => close()));
    await rm(home, { recursive: true, force: true });
  });

  async function node(name: string, peers: FederationConfig['peers']) {
    const state = join(home, name);
    const managerRoot = join(state, 'manager');
    await mkdir(managerRoot);
    const topology = new Topology({ peers }, state);
    const requests: Array<string> = [];
    const records = new ConversationRecords();
    const metadata = new FileConversationMetadataStore(join(state, 'metadata.json'));
    const delivery: ConversationDelivery = new ConversationDelivery(
      topology.id,
      () => conversations,
      {
        find: (id) => resolveConversationAcrossWorkspaces(records, [state], managerRoot, id),
        isArchived: (path) => metadata.isArchived(path),
      },
      async (message) => {
        requests.push(message);
        return open(managerRoot);
      },
    );
    const conversations = await PimoteConversationManager.create(
      parseConfig(JSON.stringify({ roots: [state], managerRoot })),
      { notify: async () => {} } as unknown as PushNotificationService,
      {
        topology,
        delivery,
        managerExtensionFactory: () => {},
        askManagerFactory: createAskManagerExtension(delivery),
      },
    );
    async function open(path: string): Promise<string> {
      const id = await conversations.openConversation(path);
      await conversations.getSlot(id)!.session.setModel(faux.getModel());
      return id;
    }
    const control = new Control(
      topology,
      () => undefined,
      () => {},
      (request) => delivery.receive(request),
    );
    delivery.connect((origin, request) => control.dispatch(origin, request));
    cleanup.push(async () => {
      control.transport.close();
      await conversations.dispose();
    });
    return { topology, control, conversations, requests, metadata, openManager: () => open(managerRoot), openWorkspace: () => open(state) };
  }

  const front = await node('local', [{ id: remote, name: 'Laptop', token, import: true, allowMessages: allowReplies }]);
  const laptop = await node('remote', [{ id: local, token, url, share: 'local', shareManager: true }]);
  listener.on('connection', (ws) => front.control.transport.accept(ws));
  laptop.control.transport.start();
  await expect.poll(() => front.topology.routes()).toEqual([remote]);
  await expect.poll(() => laptop.topology.status().peers[0].online).toBe(true);
  return { front, laptop, local, remote, faux };
}

it('routes a message without a live sending slot and preserves the local return address across servers', async () => {
  const { front, laptop, local, remote, faux } = await pair(true);
  const sender = { conversationId: randomUUID(), conversationName: 'Designer', workspacePath: '/designer' };
  const id = await laptop.openWorkspace();
  const target = `${remote}~${id}`;
  faux.setResponses([fauxAssistantMessage('Received.')]);

  await expect(front.conversations.delivery.sendFrom(sender, target, 'Review the mockup.')).resolves.toEqual({ conversationId: target, outcome: 'started' });
  const recipient = laptop.conversations.getSlot(id)!.session;
  await recipient.waitForIdle();
  expect(recipient.messages).toContainEqual(expect.objectContaining({ role: 'custom', details: { ...sender, conversationId: `${local}~${sender.conversationId}` } }));
  expect(front.conversations.getAllConversations()).toHaveLength(0);
});

it.each([true, false])(
  'delegates to a shared Manager and respects blind replies without reverse sharing (allowMessages: %s)',
  async (replies) => {
    const { front, laptop, local, remote, faux } = await pair(replies);
    const id = await front.openManager();
    const sender = front.conversations.getSlot(id)!.session;
    const list = sender.state.tools.find((tool) => tool.name === 'pimote_list_managers')!;
    const ask = sender.state.tools.find((tool) => tool.name === 'pimote_ask_manager')!;
    await expect(list.execute('list', {})).resolves.toMatchObject({ structuredContent: { managers: [{ name: 'Laptop', serverId: remote }] } });
    const result = await ask.execute('ask', { serverId: remote, message: 'Check disk usage.' });
    const recipient = laptop.conversations.getAllConversations()[0];
    const remoteId = `${remote}~${recipient.conversationState.id}`;
    expect(result).toMatchObject({ structuredContent: { conversationId: remoteId, url: `/conversations/${remoteId}` } });
    const address = `${local}~${id}`;
    expect(laptop.requests).toEqual([expect.stringContaining(`(conversationId: ${address})`)]);
    expect(laptop.requests[0]).toContain('pimote_send_message');
    expect(laptop.requests[0]).toContain('Check disk usage.');
    expect(laptop.topology.routes()).toEqual([]);
    const reply = recipient.session.state.tools.find((tool) => tool.name === 'pimote_send_message')!;
    faux.setResponses([fauxAssistantMessage('Thanks.')]);
    const sent = reply.execute('reply', { conversationId: address, message: 'All clear.' });
    if (replies) {
      await expect(sent).resolves.toMatchObject({ structuredContent: { conversationId: address, outcome: 'started' } });
      await sender.waitForIdle();
      expect(sender.messages).toContainEqual(expect.objectContaining({ role: 'custom', details: expect.objectContaining({ conversationId: remoteId }) }));
      const original = sender.sessionFile!;
      await front.conversations.closeConversation(id);
      faux.setResponses([fauxAssistantMessage('Got it.')]);
      await expect(reply.execute('closed', { conversationId: address, message: 'Another check.' })).resolves.toMatchObject({
        structuredContent: { conversationId: address, outcome: 'started' },
      });
      const resumed = front.conversations.getSlot(id)!.session;
      await resumed.waitForIdle();
      expect(resumed.sessionFile).toBe(original);
      await front.conversations.closeConversation(id);
      await front.metadata.setArchived(original, true);
      await expect(reply.execute('archived', { conversationId: address, message: 'Late reply.' })).rejects.toThrow(/archived/);
      expect(front.conversations.getSlot(id)).toBeNull();
    } else {
      await expect(sent).rejects.toThrow(/unavailable/);
      expect(sender.messages).toEqual([]);
    }
    const ordinary = front.conversations.getSlot(await front.openWorkspace())!.session;
    expect(ordinary.state.tools.some((tool) => tool.name === 'pimote_list_managers')).toBe(false);
  },
  20_000,
);
