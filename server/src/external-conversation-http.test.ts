import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ExternalHarness, ExternalMcpServer } from '@pimote/sdk/pimote';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { PimoteCommand, PimoteEvent, TaskWorkspace } from '../../shared/dist/index.js';
import { bootstrapFileDownloads } from './file-download/bootstrap.js';
import { FileStaticHostStore, InMemoryStaticHostRegistry } from './static-host/index.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import { ConversationDelivery } from './conversation-message.js';
import { serverId } from './federation/config.js';
import { PIMOTE_STATE_DIR } from './paths.js';
import { qualifyId } from './federation/identity.js';
import { pimoteDocsSection } from './pimote-docs/index.js';
import { createServer } from './server.js';

function fixtureConfig(workspacePath: string, managerRoot = join(workspacePath, 'manager')) {
  return {
    roots: [workspacePath],
    managerRoot,
    defaultModel: { harnessId: 'fixture', modelId: 'test-model', thinkingLevel: 'deep' },
    idleTimeout: 60_000,
    bufferSize: 20,
    port: 0,
  };
}

async function browser(port: number) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const messages = onMessages(socket);
  await once(socket, 'open');
  return { socket, ...messages };
}

function onMessages(socket: WebSocket) {
  const frames: Array<any> = [];
  socket.on('message', (raw) => {
    const frame = JSON.parse(raw.toString());
    frames.push(...(frame.type === 'event_batch' ? frame.events : [frame]));
  });
  return {
    frame: (type: string, matches?: (event: PimoteEvent) => boolean) =>
      vi.waitFor(() => {
        const frame = frames.find((message) => message.type === type && (!matches || matches(message)));
        expect(frame).toBeDefined();
        return frame;
      }),
    async send(command: PimoteCommand) {
      const id = crypto.randomUUID();
      socket.send(JSON.stringify({ ...command, id }));
      return vi.waitFor(() => {
        const response = frames.find((message) => message.id === id && typeof message.success === 'boolean');
        expect(response).toBeDefined();
        return response;
      });
    },
  };
}

it('keeps both harnesses in the workspace count across sidebar updates and clears viewed attention', async () => {
  const workspacePath = await mkdtemp(join(await realpath(tmpdir()), 'pimote-mixed-sidebar-'));
  const workspace = { path: workspacePath, name: 'Test', nature: 'code', tags: [], missing: false, activeConversationCount: 0 };
  const native = { workspacePath, conversationState: { id: 'native', status: 'idle', needsAttention: false }, session: { messages: [], sessionManager: { getEntries: () => [] } } };
  const manager = {
    getAllConversations: () => [native],
    getConversation: (id: string) => (id === 'native' ? native : undefined),
    getLastKnownGitBranch: () => null,
    onStatusChange: (_id: string, _workspace: string) => {},
  };
  const harness: ExternalHarness = {
    id: 'fixture',
    label: 'Fixture',
    async open(options) {
      expect(options).toMatchObject({ modelId: 'test-model', thinkingLevel: 'deep' });
      return { externalId: 'mixed-fixture', prompt: async () => 'completed', cancel: async () => {}, dispose: async () => {} };
    },
  };
  const server = await createServer(
    fixtureConfig(workspacePath),
    manager as any,
    { listConversationRecords: async () => [] } as any,
    { notify: async () => {} } as any,
    { getArchivedLookup: () => new Map() } as any,
    undefined,
    {} as any,
    {} as any,
    undefined,
    undefined,
    { onChange() {}, listLazy: async () => [workspace], requestStatusRefresh: async () => {} } as unknown as WorkspaceRegistry,
    undefined,
    { getExternalHarnesses: () => [harness], externalConversationsDirectory: join(workspacePath, 'state') },
  );
  let socket: WebSocket | undefined;
  try {
    const observer = await browser(await server.start(0, '127.0.0.1'));
    socket = observer.socket;
    const opened = await observer.send({ type: 'open_conversation', workspacePath, harnessId: 'pi' });
    expect(opened).toMatchObject({ success: true, data: { workspace: { activeConversationCount: 2 } } });
    const conversationId = opened.data.conversationId;
    expect(await observer.send({ type: 'prompt', conversationId, message: 'Finish a turn' })).toMatchObject({ success: true });
    expect(await observer.frame('conversation_state_changed', (event) => event.type === 'conversation_state_changed' && event.workspaceActiveStatus === 'attention')).toMatchObject(
      {
        conversationId,
        workspaceActiveConversationCount: 2,
      },
    );
    const nativeId = qualifyId((await observer.frame('server_capabilities')).serverId, 'native');
    const listing = await observer.send({ type: 'list_conversations', workspacePath });
    expect(listing.data.conversations).toHaveLength(2);
    expect(listing.data.conversations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: nativeId, features: expect.arrayContaining(['voice']), liveStatus: 'idle' }),
        expect.objectContaining({ id: conversationId, harnessId: 'fixture', features: expect.not.arrayContaining(['voice']), liveStatus: 'idle', firstMessage: 'Finish a turn' }),
      ]),
    );
    manager.onStatusChange('native', workspacePath);
    expect(await observer.frame('conversation_state_changed', (event) => event.type === 'conversation_state_changed' && event.conversationId === nativeId)).toMatchObject({
      workspaceActiveConversationCount: 2,
      workspaceActiveStatus: 'attention',
    });

    expect(await observer.send({ type: 'view_conversation', conversationId, workspacePath })).toMatchObject({ success: true });
    expect(
      await observer.frame(
        'conversation_state_changed',
        (event) => event.type === 'conversation_state_changed' && event.conversationId === conversationId && event.messageCount === 1 && event.workspaceActiveStatus === 'idle',
      ),
    ).toMatchObject({
      workspaceActiveConversationCount: 2,
    });
  } finally {
    socket?.terminate();
    await server.close();
    await rm(workspacePath, { recursive: true, force: true });
  }
});

function fixtureManager(delivery?: ConversationDelivery) {
  return {
    getAllConversations: () => [],
    getConversation: () => undefined,
    withConversationOperation: <T>(_id: string, fn: () => Promise<T>) => fn(),
    delivery,
  };
}

function fixtureServer(workspacePath: string, harness: ExternalHarness, delivery?: ConversationDelivery) {
  const workspace = { path: workspacePath, name: 'Test', nature: 'code', tags: [], missing: false, activeConversationCount: 0 };
  return createServer(
    fixtureConfig(workspacePath),
    fixtureManager(delivery) as any,
    { listConversationRecords: async () => [] } as any,
    { notify: async () => {} } as any,
    { getArchivedLookup: () => new Map() } as any,
    undefined,
    {} as any,
    {} as any,
    undefined,
    undefined,
    { onChange() {}, listLazy: async () => [workspace], requestStatusRefresh: async () => {} } as unknown as WorkspaceRegistry,
    undefined,
    { getExternalHarnesses: () => [harness], externalConversationsDirectory: join(workspacePath, 'state') },
  );
}

it('delivers a scoped agent message after the active external turn without impersonating a user', async () => {
  const workspacePath = await mkdtemp(join(await realpath(tmpdir()), 'pimote-external-messages-'));
  const release = Promise.withResolvers<void>();
  const result = Promise.withResolvers<Awaited<ReturnType<Client['callTool']>>>();
  const received: Array<string> = [];
  let target: string;
  const delivery: ConversationDelivery = new ConversationDelivery(
    serverId(PIMOTE_STATE_DIR),
    () => fixtureManager() as any,
    undefined,
    undefined,
    undefined,
    () => server.externalConversationManagement,
  );
  const server = await fixtureServer(
    workspacePath,
    {
      id: 'fixture',
      label: 'Fixture',
      async open({ mcpServers }) {
        return {
          externalId: crypto.randomUUID(),
          async prompt(text) {
            if (text === 'Send') {
              const client = await connectMcp(mcpServers[0]);
              try {
                result.resolve(await client.callTool({ name: 'pimote_send_message', arguments: { conversationId: target, message: 'Check status' } }));
              } finally {
                await client.close();
              }
            } else if (text === 'Work') {
              await release.promise;
            } else {
              received.push(text);
            }
            return 'completed';
          },
          async cancel() {},
          async dispose() {},
        };
      },
    },
    delivery,
  );
  const observer = await browser(await server.start(0, '127.0.0.1'));
  try {
    const open = async () => (await observer.send({ type: 'open_conversation', workspacePath, harnessId: 'fixture' })).data.conversationId;
    target = await open();
    const sender = await open();
    expect(await observer.send({ type: 'prompt', conversationId: target, message: 'Work' })).toMatchObject({ success: true });
    expect(await observer.send({ type: 'prompt', conversationId: sender, message: 'Send' })).toMatchObject({ success: true });
    expect(await result.promise).toMatchObject({ structuredContent: { conversationId: target, outcome: 'queued' } });
    expect(received).toEqual([]);
    release.resolve();
    await observer.frame('agent_settled', (event) => 'conversationId' in event && event.conversationId === target);
    expect(received).toEqual([expect.stringContaining(sender)]);
    const history = await observer.send({ type: 'get_messages', conversationId: target });
    expect(history.data.messages).toContainEqual(
      expect.objectContaining({
        role: 'custom',
        customType: 'pimote:conversation-message',
        details: expect.objectContaining({ conversationId: sender }),
        content: [expect.anything(), { type: 'text', text: 'Check status' }],
      }),
    );
  } finally {
    release.resolve();
    observer.socket.terminate();
    await server.close();
    await rm(workspacePath, { recursive: true, force: true });
  }
});

it('replays live external selects to late observers and shares the first valid response', async () => {
  const workspacePath = await mkdtemp(join(await realpath(tmpdir()), 'pimote-external-dialogs-'));
  const answers: Array<string | undefined> = [];
  const server = await fixtureServer(workspacePath, {
    id: 'fixture',
    label: 'Fixture',
    async open({ askQuestion }) {
      return {
        externalId: 'dialog-conversation',
        async prompt() {
          if (!askQuestion) {
            throw new Error('Questions unavailable');
          }
          const custom = askQuestion({ title: 'Where?', options: ['Here — In this file', 'Elsewhere'], allowCustomAnswer: true });
          const strict = askQuestion({ title: 'Format?', options: ['JSON', 'YAML'] });
          answers.push(await custom, await strict);
          return 'completed';
        },
        async cancel() {},
        async dispose() {},
      };
    },
  });
  const sockets: Array<WebSocket> = [];
  try {
    const port = await server.start(0, '127.0.0.1');
    const first = await browser(port);
    sockets.push(first.socket);
    const { conversationId } = (await first.send({ type: 'open_conversation', workspacePath, harnessId: 'fixture' })).data;
    expect(await first.send({ type: 'prompt', conversationId, message: 'Update the documentation' })).toMatchObject({ success: true });
    const customQuestion = await first.frame('extension_ui_request');
    expect(customQuestion).toMatchObject({ method: 'select', title: 'Where?', options: ['Here — In this file', 'Elsewhere'], allowCustomAnswer: true });
    const isStrict = (event: PimoteEvent) => event.type === 'extension_ui_request' && event.title === 'Format?';
    const strictQuestion = await first.frame('extension_ui_request', isStrict);
    expect(strictQuestion).toMatchObject({ method: 'select', options: ['JSON', 'YAML'] });

    const late = await browser(port);
    sockets.push(late.socket);
    const reply = { type: 'extension_ui_response' as const, conversationId, requestId: customQuestion.requestId };
    expect(await late.send({ ...reply, value: 'Elsewhere' })).toMatchObject({ success: false });
    expect(await late.send({ type: 'open_conversation', conversationId })).toMatchObject({ success: true });
    expect(await late.frame('extension_ui_request')).toEqual(customQuestion);
    expect(await late.frame('extension_ui_request', isStrict)).toEqual(strictQuestion);

    expect(await first.send({ ...reply, confirmed: true })).toMatchObject({ success: false });
    expect(await late.send({ ...reply, value: '  ' })).toMatchObject({ success: false });
    const value = 'Here — In this file\nAnnotation: Only the introduction';
    expect(await late.send({ ...reply, value })).toMatchObject({ success: true });
    expect(await first.send({ ...reply, value: 'Elsewhere' })).toMatchObject({ success: true });
    expect(await first.send({ ...reply, requestId: strictQuestion.requestId, value: 'JSON\nAnnotation: note' })).toMatchObject({ success: false });
    expect(await first.send({ ...reply, requestId: strictQuestion.requestId, cancelled: true })).toMatchObject({ success: true });
    for (const observer of [first, late]) {
      for (const { requestId } of [customQuestion, strictQuestion]) {
        await observer.frame('extension_ui_resolved', (event) => event.type === 'extension_ui_resolved' && event.requestId === requestId);
      }
      await observer.frame('agent_settled');
    }
    expect(answers).toEqual([value, undefined]);
  } finally {
    for (const socket of sockets) {
      socket.terminate();
    }
    await server.close();
    await rm(workspacePath, { recursive: true, force: true });
  }
});

it('lets the manager start, archive, and resume the same external conversation on the normal conversation surface', async () => {
  const workspacePath = await mkdtemp(join(await realpath(tmpdir()), 'pimote-manager-external-'));
  const openedIds: Array<string | undefined> = [];
  const harness: ExternalHarness = {
    id: 'fixture',
    label: 'Fixture',
    async open({ externalId, emit }) {
      openedIds.push(externalId);
      return {
        externalId: externalId ?? 'managed-provider-id',
        async prompt(text) {
          emit({ type: 'text', text: text.toUpperCase() });
          return 'completed';
        },
        async cancel() {},
        async dispose() {},
      };
    },
  };
  const server = await fixtureServer(workspacePath, harness);
  let socket: WebSocket | undefined;
  try {
    const observer = await browser(await server.start(0, '127.0.0.1'));
    socket = observer.socket;
    const manager = server.externalConversationManagement;
    if (!manager) {
      throw new Error('Expected manager access to configured external conversations');
    }
    const conversationId = await manager.openConversation(workspacePath, 'manager first prompt', 'fixture');
    const publicId = qualifyId((await observer.frame('server_capabilities')).serverId, conversationId);
    expect(await observer.frame('conversation_opened')).toMatchObject({ conversationId: publicId, harnessId: 'fixture', workspace: { path: workspacePath } });
    expect(await observer.send({ type: 'open_conversation', conversationId })).toMatchObject({ success: true });
    expect(await observer.send({ type: 'call_bind', conversationId })).toMatchObject({ success: false, error: 'call_bind_failed_unsupported_conversation' });
    await vi.waitFor(() =>
      expect(manager.listDiskConversations(workspacePath)).toContainEqual(expect.objectContaining({ id: conversationId, harnessId: 'fixture', messageCount: 2 })),
    );
    expect(manager.getAllConversations()).toContainEqual(expect.objectContaining({ conversationId, status: 'idle' }));
    expect(await manager.archiveConversation(conversationId)).toEqual({ conversationId, outcome: 'open_slot_evicted' });
    expect(await observer.frame('conversation_closed')).toMatchObject({ conversationId: publicId, reason: 'archived' });
    expect(manager.listDiskConversations(workspacePath)).toContainEqual(expect.objectContaining({ id: conversationId, archived: true }));
    expect(await observer.send({ type: 'open_conversation', conversationId })).toMatchObject({ success: false, error: 'conversation_archived' });

    expect(await manager.resumeConversation(conversationId)).toEqual({ conversationId, workspacePath, outcome: 'resumed' });
    expect(await observer.frame('conversation_archived', (event) => event.type === 'conversation_archived' && !event.archived)).toMatchObject({
      conversationId: publicId,
      archived: false,
    });
    const reopened = await observer.send({
      type: 'open_conversation',
      conversationId: publicId,
      transcript: { initial: { anchor: { kind: 'previous', role: 'assistant' }, count: 1 } },
    });
    expect(reopened).toMatchObject({ success: true, data: { conversationId: publicId, restoreMode: 'transcript_sync' } });
    const { window } = await observer.frame('transcript_sync');
    expect(window.entries).toMatchObject([{ message: { role: 'assistant' } }]);
    const older = await observer.send({ type: 'get_transcript_window', conversationId: publicId, query: { anchor: { kind: 'before', entryId: window.entries[0].id }, count: 1 } });
    expect(older.data.entries).toMatchObject([{ message: { role: 'user' } }]);
    const content = await observer.send({ type: 'get_entry_content', conversationId: publicId, entryIds: [window.entries[0].id] });
    expect(content.data.entries).toMatchObject([{ message: { content: [{ text: 'MANAGER FIRST PROMPT' }] } }]);
    const messages = await observer.send({ type: 'get_messages', conversationId: publicId });
    expect(messages.data.messages).toMatchObject([
      { role: 'user', content: [{ text: 'manager first prompt' }] },
      { role: 'assistant', content: [{ text: 'MANAGER FIRST PROMPT' }] },
    ]);
    expect(openedIds).toEqual([undefined, 'managed-provider-id']);
  } finally {
    socket?.terminate();
    await server.close();
    await rm(workspacePath, { recursive: true, force: true });
  }
});

async function connectMcp(grant: ExternalMcpServer): Promise<Client> {
  const client = new Client({ name: 'fixture', version: '1' });
  const headers = Object.fromEntries(grant.headers.map(({ name, value }) => [name, value]));
  await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers } }));
  return client;
}

it('keeps one MCP grant across observers and rotates it on cold reopen of the same conversation', async () => {
  const workspacePath = await mkdtemp(join(await realpath(tmpdir()), 'pimote-external-http-'));
  const workspace = { path: workspacePath, name: 'Test', nature: 'code', tags: [], missing: false, activeConversationCount: 0 };
  const grants: Array<ExternalMcpServer> = [];
  const receivedInstructions: Array<string | undefined> = [];
  const openedConversations: Array<string | undefined> = [];
  const exits: Array<(message: string) => void> = [];
  const harness: ExternalHarness = {
    id: 'fixture',
    label: 'Fixture',
    async open(options) {
      const [grant] = options.mcpServers;
      grants.push(grant);
      receivedInstructions.push(options.instructions);
      openedConversations.push(options.externalId);
      exits.push(options.onExit);
      return {
        externalId: options.externalId ?? 'fixture-conversation',
        async prompt(text) {
          options.emit({ type: 'text', text: text.toUpperCase() });
          return 'completed';
        },
        async cancel() {},
        async dispose() {},
      };
    },
  };
  const start = () =>
    createServer(
      fixtureConfig(workspacePath),
      fixtureManager() as any,
      { listConversationRecords: async () => [] } as any,
      {} as any,
      { getArchivedLookup: () => new Map() } as any,
      undefined,
      {} as any,
      {} as any,
      undefined,
      undefined,
      { onChange() {}, listLazy: async () => [workspace], requestStatusRefresh: async () => {} } as unknown as WorkspaceRegistry,
      undefined,
      { getExternalHarnesses: () => [harness], externalConversationsDirectory: join(workspacePath, 'state') },
    );
  let server = await start();
  const sockets: Array<WebSocket> = [];
  const mcp = new Client({ name: 'fixture', version: '1' });
  try {
    const port = await server.start(0, '127.0.0.1');
    const first = await browser(port);
    sockets.push(first.socket);
    expect(await first.frame('server_capabilities')).toMatchObject({
      harnesses: expect.arrayContaining([
        expect.objectContaining({ id: 'pi', label: 'Pi', default: true }),
        expect.objectContaining({ id: 'fixture', label: 'Fixture', features: expect.arrayContaining(['cancel', 'queuedPrompts', 'pimoteNewConversation']) }),
      ]),
    });
    const opened = await first.send({ type: 'open_conversation', workspacePath, harnessId: 'fixture' });
    expect(opened).toMatchObject({ success: true, data: { initialSnapshot: { state: { harnessId: 'fixture', features: expect.arrayContaining(['cancel', 'queuedPrompts']) } } } });
    const conversationId = opened.data.conversationId;
    const [grant] = grants;
    expect(grant.url).toBe(`http://127.0.0.1:${port}/mcp`);
    const headers = Object.fromEntries(grant.headers.map(({ name, value }) => [name, value]));
    expect((await fetch(grant.url, { method: 'POST' })).status).toBe(401);
    expect((await fetch(grant.url, { method: 'POST', headers: { ...headers, Origin: 'https://example.invalid' } })).status).toBe(403);
    await mcp.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers } }));

    const disconnected = once(first.socket, 'close');
    first.socket.close();
    await disconnected;
    const { tools } = await mcp.listTools();
    expect(tools.map(({ name }) => name)).not.toContain('pimote_docs');
    expect(receivedInstructions[0]).toContain(`<pimote-docs>\n${pimoteDocsSection()}\n</pimote-docs>`);

    const second = await browser(port);
    sockets.push(second.socket);
    expect(await second.send({ type: 'open_conversation', conversationId })).toMatchObject({ success: true, data: { conversationId } });
    expect(await second.send({ type: 'steer', conversationId, message: 'Unsupported' })).toMatchObject({ success: false });
    expect(await second.send({ type: 'submit_chat_message', delivery: 'steer', conversationId, message: 'Also unsupported' })).toMatchObject({ success: false });
    expect(await second.send({ type: 'prompt', conversationId, message: 'one prompt' })).toMatchObject({ success: true });
    await second.frame('agent_settled');
    expect(grants).toHaveLength(1);
    await mcp.close();
    second.socket.terminate();
    await server.close();

    server = await start();
    const restartedPort = await server.start(0, '127.0.0.1');
    const third = await browser(restartedPort);
    sockets.push(third.socket);
    expect(await third.send({ type: 'open_conversation', conversationId })).toMatchObject({ success: true, data: { conversationId, restoreMode: 'disk_full_resync' } });
    expect((await third.frame('full_resync')).messages).toEqual([
      expect.objectContaining({ role: 'user', content: [expect.objectContaining({ text: 'one prompt' })] }),
      expect.objectContaining({ role: 'assistant', content: [expect.objectContaining({ text: 'ONE PROMPT' })] }),
    ]);
    expect(grants).toHaveLength(2);
    expect((await fetch(grants[1].url, { method: 'POST', headers })).status).toBe(401);

    exits[1]('The fixture process exited while idle');
    const unrelated = await browser(restartedPort);
    sockets.push(unrelated.socket);
    expect(await unrelated.send({ type: 'prompt', conversationId, message: 'Not subscribed' })).toMatchObject({ success: false });
    expect(openedConversations).toEqual([undefined, 'fixture-conversation']);

    expect(await third.send({ type: 'prompt', conversationId, message: 'new prompt after exit' })).toMatchObject({ success: true });
    await third.frame('message_end', (event) => event.type === 'message_end' && event.message.content.some((block) => block.text === 'NEW PROMPT AFTER EXIT'));
    expect(openedConversations).toEqual([undefined, 'fixture-conversation', 'fixture-conversation']);
    const history = await third.send({ type: 'get_messages', conversationId });
    expect(
      history.data.messages.filter((message: { role: string }) => message.role === 'user').map((message: { content: Array<{ text: string }> }) => message.content[0].text),
    ).toEqual(['one prompt', 'new prompt after exit']);
  } finally {
    for (const socket of sockets) {
      socket.terminate();
    }
    await mcp.close();
    await server.close();
    await rm(workspacePath, { recursive: true, force: true });
  }
});

it('publishes MCP reports and one-shot downloads on normal conversation surfaces and restores both without navigating', async () => {
  const workspacePath = await mkdtemp(join(await realpath(tmpdir()), 'pimote-external-delivery-'));
  const workspace = { path: workspacePath, name: 'Test', nature: 'code', tags: [], missing: false, activeConversationCount: 0 };
  const report = join(workspacePath, 'report');
  const artifact = 'Test artifact bytes';
  const grants: Array<ExternalMcpServer> = [];
  const calls = Promise.withResolvers<Array<Awaited<ReturnType<Client['callTool']>>>>();
  const harness: ExternalHarness = {
    id: 'fixture',
    label: 'Fixture',
    async open(options) {
      const [grant] = options.mcpServers;
      grants.push(grant);
      return {
        externalId: options.externalId ?? 'fixture-delivery-conversation',
        async prompt() {
          const client = await connectMcp(grant);
          try {
            calls.resolve([
              await client.callTool({ name: 'pimote_static_host', arguments: { folder: report, slug: 'mcp-test', title: 'MCP test' } }),
              await client.callTool({ name: 'pimote_send_file', arguments: { path: 'artifact.txt' } }),
            ]);
            return 'completed';
          } finally {
            await client.close();
          }
        },
        async cancel() {},
        async dispose() {},
      };
    },
  };
  const start = async () => {
    const downloads = await bootstrapFileDownloads({ storeDir: join(workspacePath, 'downloads'), validConversationIds: null });
    return createServer(
      fixtureConfig(workspacePath),
      fixtureManager() as any,
      { listConversationRecords: async () => [] } as any,
      { notify: async () => {} } as any,
      { getArchivedLookup: () => new Map() } as any,
      undefined,
      new InMemoryStaticHostRegistry(),
      downloads.manager,
      undefined,
      undefined,
      { onChange() {}, listLazy: async () => [workspace], requestStatusRefresh: async () => {} } as unknown as WorkspaceRegistry,
      undefined,
      {
        getExternalHarnesses: () => [harness],
        externalConversationsDirectory: join(workspacePath, 'state'),
        externalReportStore: new FileStaticHostStore(join(workspacePath, 'reports')),
      },
    );
  };
  const sockets: Array<WebSocket> = [];
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    await mkdir(report);
    await writeFile(join(report, 'index.html'), '<h1>External report</h1>');
    await writeFile(join(workspacePath, 'artifact.txt'), artifact);
    server = await start();
    const port = await server.start(0, '127.0.0.1');
    const observer = await browser(port);
    sockets.push(observer.socket);
    const opened = await observer.send({ type: 'open_conversation', workspacePath, harnessId: 'fixture' });
    expect(opened.success).toBe(true);
    const conversationId = opened.data.conversationId;
    const idle = await connectMcp(grants[0]);
    try {
      expect((await idle.listTools()).tools.map(({ name }) => name)).toContain('pimote_send_file');
      expect(await idle.callTool({ name: 'pimote_send_file', arguments: { path: 'artifact.txt' } })).toMatchObject({ isError: true });
    } finally {
      await idle.close();
    }
    expect(await observer.send({ type: 'prompt', conversationId, message: 'Deliver both files' })).toMatchObject({ success: true });
    await observer.frame('agent_settled');
    for (const result of await calls.promise) {
      expect(result.isError).not.toBe(true);
    }
    expect(await observer.frame('panel_update', (event) => event.type === 'panel_update' && event.cards.length > 0)).toMatchObject({
      cards: [expect.objectContaining({ href: '/s/mcp-test/', header: { title: 'MCP test' } })],
    });
    expect(await observer.frame('pimote_navigate')).toMatchObject({ url: '/s/mcp-test/' });
    const offer = await observer.frame('download_update', (event) => event.type === 'download_update' && event.cause === 'offered');
    expect(offer.downloads).toEqual([expect.objectContaining({ filename: 'artifact.txt' })]);

    observer.socket.terminate();
    await server.close();
    server = await start();
    const reopenedPort = await server.start(0, '127.0.0.1');
    const reopened = await browser(reopenedPort);
    sockets.push(reopened.socket);
    expect(await reopened.send({ type: 'open_conversation', conversationId })).toMatchObject({ success: true });
    expect(await reopened.frame('panel_update')).toMatchObject({ cards: [expect.objectContaining({ href: '/s/mcp-test/' })] });
    expect(await reopened.frame('download_update')).toMatchObject({ cause: 'restored', downloads: offer.downloads });
    const reportResponse = await fetch(`http://127.0.0.1:${reopenedPort}/s/mcp-test/`);
    expect(await reportResponse.text()).toContain('External report');
    const downloadUrl = `http://127.0.0.1:${reopenedPort}${offer.downloads[0].href}`;
    expect(await (await fetch(downloadUrl)).text()).toBe(artifact);
    expect((await fetch(downloadUrl)).status).toBe(404);
  } finally {
    for (const socket of sockets) {
      socket.terminate();
    }
    await server?.close();
    await rm(workspacePath, { recursive: true, force: true });
  }
});

it('supports invite_to_conversation, get_conversation_browsers, pimote_ask_manager and pimote_conversation_done for external conversations', async () => {
  const workspacePath = await mkdtemp(join(await realpath(tmpdir()), 'pimote-ext-parity-'));
  const managerRoot = await mkdtemp(join(await realpath(tmpdir()), 'pimote-ext-manager-'));
  const workspace = { path: workspacePath, name: 'Test', nature: 'code', tags: [], missing: false, activeConversationCount: 0 };
  const asked: Array<string> = [];
  const task: TaskWorkspace = {
    id: 'migration',
    name: 'Migration',
    path: workspacePath,
    primary: workspacePath,
    state: 'active',
    createdAt: 1,
    checkouts: [],
    goal: 'Plan the migration',
    goalUpdatedAt: 2,
  };
  const { RotationFacts } = await import('./rotation-facts.js');
  const rotationFacts = new RotationFacts(join(workspacePath, 'facts.json'), () => {});
  const localId = serverId(PIMOTE_STATE_DIR);
  const delivery = new ConversationDelivery(
    localId,
    () => fixtureManager() as any,
    undefined,
    async (message) => {
      asked.push(message);
      return 'manager-1';
    },
  );
  const manager = { ...fixtureManager(delivery), getLastKnownGitBranch: () => null };
  let doneDescription: string | undefined;
  const harness: ExternalHarness = {
    id: 'fixture',
    label: 'Fixture',
    async open(options) {
      expect(options.instructions).toContain('Plan the migration');
      return {
        externalId: 'parity-ext',
        acceptsPromptContext: true,
        async prompt() {
          const client = await connectMcp(options.mcpServers[0]);
          try {
            const askRes = await client.callTool({ name: 'pimote_ask_manager', arguments: { message: 'Need triage' } });
            expect(askRes.isError).not.toBe(true);
            const { tools } = await client.listTools();
            doneDescription = tools.find((tool) => tool.name === 'pimote_conversation_done')?.description;
            const doneRes = await client.callTool({ name: 'pimote_conversation_done', arguments: { taskGoalComplete: true } });
            expect(doneRes.isError).not.toBe(true);
          } finally {
            await client.close();
          }
          return 'completed';
        },
        async cancel() {},
        async dispose() {},
      };
    },
  };
  const server = await createServer(
    fixtureConfig(workspacePath, managerRoot),
    manager as any,
    { listConversationRecords: async () => [] } as any,
    { notify: async () => {} } as any,
    { getArchivedLookup: () => new Map() } as any,
    undefined,
    {} as any,
    {} as any,
    undefined,
    undefined,
    { onChange() {}, listLazy: async () => [workspace], requestStatusRefresh: async () => {} } as unknown as WorkspaceRegistry,
    undefined,
    {
      getExternalHarnesses: () => [harness],
      externalConversationsDirectory: join(workspacePath, 'state'),
      rotationFacts,
      taskWorkspaces: {
        getByPath: (path) => (path === workspacePath ? task : undefined),
        paths: () => [workspacePath],
        beginOpen: () => () => {},
        verify: async () => {},
        request: vi.fn(),
      },
    },
  );
  let aliceSocket: WebSocket | undefined;
  let bobSocket: WebSocket | undefined;
  try {
    const port = await server.start(0, '127.0.0.1');
    aliceSocket = new WebSocket(`ws://127.0.0.1:${port}/ws?user=Alice`);
    const alice = onMessages(aliceSocket);
    await once(aliceSocket, 'open');
    bobSocket = new WebSocket(`ws://127.0.0.1:${port}/ws?user=Bob&conversationInvites=1`);
    const bob = onMessages(bobSocket);
    await once(bobSocket, 'open');

    const opened = await alice.send({ type: 'open_conversation', workspacePath });
    expect(opened.success).toBe(true);
    const conversationId = opened.data.conversationId;

    const invitees = await alice.send({ type: 'list_conversation_invitees', conversationId });
    expect(invitees).toMatchObject({ success: true, data: { users: ['Bob'] } });
    expect(await alice.send({ type: 'invite_to_conversation', conversationId, user: 'Bob' })).toMatchObject({ success: true });
    expect(await bob.frame('conversation_invitation')).toMatchObject({ conversationId, workspacePath, fromUser: 'Alice' });

    const browsers = await alice.send({ type: 'get_conversation_browsers', conversationId });
    expect(browsers).toMatchObject({ success: true, data: { names: expect.any(Array), key: expect.any(String) } });

    task.goal = 'Ship the migration';
    task.goalUpdatedAt = 3;
    expect(await alice.send({ type: 'prompt', conversationId, message: 'Run MCP tools' })).toMatchObject({ success: true });
    await alice.frame('agent_settled');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('Need triage');
    expect(doneDescription).toContain('Plan the migration');
    const localConversation = conversationId.includes('~') ? conversationId.split('~')[1] : conversationId;
    expect(rotationFacts.get(localConversation)).toMatchObject({ phase: 'done', taskGoalComplete: true, assessedGoalVersion: 2 });
  } finally {
    aliceSocket?.terminate();
    bobSocket?.terminate();
    await server.close();
    await rotationFacts.flush();
    await rm(workspacePath, { recursive: true, force: true });
    await rm(managerRoot, { recursive: true, force: true });
  }
});

it('routes WebSocket steer and submit_chat_message(delivery: steer) mid-turn when the external harness supports steer', async () => {
  const workspacePath = await mkdtemp(join(await realpath(tmpdir()), 'pimote-ext-steer-ws-'));
  const running = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const steered: Array<string> = [];
  const server = await fixtureServer(workspacePath, {
    id: 'fixture',
    label: 'Fixture',
    async open({ emit }) {
      return {
        externalId: 'steerable-ws',
        acceptsPromptContext: true,
        async prompt(text) {
          emit({ type: 'text', text: `Start:${text}` });
          running.resolve();
          await finish.promise;
          emit({ type: 'text', text: `End:${steered.join(',')}` });
          return 'completed';
        },
        async steer(text) {
          steered.push(text);
        },
        async cancel() {},
        async dispose() {},
      };
    },
  });
  let socket: WebSocket | undefined;
  try {
    const observer = await browser(await server.start(0, '127.0.0.1'));
    socket = observer.socket;
    const opened = await observer.send({ type: 'open_conversation', workspacePath, harnessId: 'fixture' });
    expect(opened).toMatchObject({
      success: true,
      data: { initialSnapshot: { state: { features: expect.arrayContaining(['promptWhileRunning', 'sharedChat', 'queuedPrompts']) } } },
    });
    const conversationId = opened.data.conversationId;
    expect(await observer.send({ type: 'prompt', conversationId, message: 'Begin' })).toMatchObject({ success: true });
    await running.promise;

    expect(await observer.send({ type: 'steer', conversationId, message: 'Direct steer' })).toMatchObject({ success: true, data: { outcome: 'queued' } });
    expect(await observer.send({ type: 'submit_chat_message', conversationId, delivery: 'steer', message: 'Chat steer', clientMessageId: 'ws-steer-1' })).toMatchObject({
      success: true,
      data: { outcome: 'queued' },
    });
    await observer.frame('message_end', (event) => event.type === 'message_end' && event.clientMessageId === 'ws-steer-1');

    finish.resolve();
    await observer.frame('agent_settled');
    const history = await observer.send({ type: 'get_messages', conversationId });
    expect(history.data.messages.map((m: { role: string; content: Array<{ text?: string }> }) => [m.role, m.content[0]?.text])).toEqual([
      ['user', 'Begin'],
      ['assistant', 'Start:Begin'],
      ['user', 'Direct steer'],
      ['user', 'Chat steer'],
      ['assistant', 'End:Direct steer,Chat steer'],
    ]);
  } finally {
    finish.resolve();
    socket?.terminate();
    await server.close();
    await rm(workspacePath, { recursive: true, force: true });
  }
});
