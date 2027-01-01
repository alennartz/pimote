import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, test } from 'vitest';
import { createAppsExtension } from './apps/index.js';
import { AppService } from './apps/service.js';
import type { AppStoreFile, CaddyGatewayConfig } from './apps/types.js';
import { registerAppTools } from './pimote-mcp-apps.js';

interface AppFixture {
  service: AppService;
  gateway: { available: boolean };
  connect(overrides?: Partial<Parameters<typeof registerAppTools>[1]>): Promise<Client>;
}

const it = test.extend('apps', async ({ onTestFinished }): Promise<AppFixture> => {
  let file: AppStoreFile = { version: 1, apps: [] };
  let gateways: Array<CaddyGatewayConfig> = [];
  const gateway = { available: true };
  const service = new AppService({
    config: {
      publicUrlTemplate: 'https://{slug}.apps.example.com',
      caddyAdminUrl: 'http://127.0.0.1:2019',
      caddyListen: '127.0.0.1:8080',
      caddyServerName: 'pimote_apps',
    },
    pimotePort: 3000,
    now: () => new Date('2026-01-01T00:00:00Z'),
    store: {
      read: async () => file,
      write: async (next) => {
        file = next;
      },
    },
    gatewayStore: {
      read: async () => gateways,
      write: async (next) => {
        gateways = [...next];
      },
    },
    createReconciler: () => ({
      async reconcile() {
        if (!gateway.available) {
          throw new Error('Gateway unavailable');
        }
      },
      async closeServer() {},
    }),
  });
  const connections: Array<{ client: Client; server: McpServer }> = [];
  onTestFinished(async () => {
    service.stop();
    for (const { client, server } of connections) {
      await client.close();
      await server.close();
    }
  });
  await service.initialize();
  return {
    service,
    gateway,
    async connect(overrides) {
      const server = new McpServer({ name: 'pimote', version: '1' }, { capabilities: { tools: {} } });
      registerAppTools(server, {
        getService: () => service,
        conversationId: 'external-conversation',
        workspacePath: '/srv/project',
        signal: new AbortController().signal,
        acceptsToolCalls: () => true,
        ...overrides,
      });
      const client = new Client({ name: 'fixture', version: '1' });
      connections.push({ client, server });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      return client;
    },
  };
});

const appInput = { slug: 'planner', title: 'Planner', target: 'http://127.0.0.1:5173/' };

it('lists the three Apps tools only when the gateway is configured', async ({ apps }) => {
  const discover = async (client: Client) => {
    const { tools } = await client.listTools();
    return tools
      .map(({ name }) => name)
      .filter((name) => name.startsWith('pimote_app_'))
      .sort();
  };

  expect(await discover(await apps.connect())).toEqual(['pimote_app_list', 'pimote_app_register', 'pimote_app_remove']);
  expect(await discover(await apps.connect({ getService: () => undefined }))).toEqual([]);
  await apps.service.disable();
  expect(await discover(await apps.connect())).toEqual([]);
});

it('publishes the Pi App contracts with their prompt guidelines', async ({ apps }) => {
  const piTools: Array<ToolDefinition> = [];
  const pi = { registerTool: (tool: ToolDefinition) => piTools.push(tool) } as unknown as ExtensionAPI;
  await createAppsExtension({ service: apps.service })(pi);
  const client = await apps.connect();
  const { tools } = await client.listTools();
  for (const definition of piTools) {
    const tool = tools.find(({ name }) => name === definition.name);
    expect(tool?.description).toContain(definition.description);
    expect(tool?.inputSchema).toMatchObject(definition.parameters);
    expect(tool?.annotations).toEqual(definition.annotations);
  }
  const register = tools.find(({ name }) => name === 'pimote_app_register');
  expect(register?.description).toContain('<pimote-docs>');
  expect(register?.description).not.toContain('pimote_docs');
});

it('uses the shared catalog and returns the app with trusted conversation attribution', async ({ apps }) => {
  await apps.service.register({ ...appInput, slug: 'notes', title: 'Notes', createdByConversationId: 'other-conversation' });
  const client = await apps.connect({ serverId: 'home' });
  const registered = await client.callTool({ name: 'pimote_app_register', arguments: { ...appInput, description: ' ', icon: '' } });
  expect(registered.isError).not.toBe(true);
  expect(registered.structuredContent).toMatchObject({
    app: {
      slug: 'planner',
      title: 'Planner',
      target: 'http://127.0.0.1:5173',
      url: 'https://planner.apps.example.com',
      createdByConversationId: 'home~external-conversation',
      workspacePath: '/srv/project',
    },
    sync: { status: 'synced' },
  });
  expect(registered.structuredContent).not.toHaveProperty('app.description');
  expect(registered.structuredContent).not.toHaveProperty('app.icon');
  const text = CallToolResultSchema.parse(registered).content.find((block) => block.type === 'text');
  expect(JSON.parse(text?.text ?? 'null')).toEqual(registered.structuredContent);

  const listed = await client.callTool({ name: 'pimote_app_list' });
  expect(listed.structuredContent).toMatchObject({
    apps: [
      { slug: 'notes', createdByConversationId: 'home~other-conversation' },
      { slug: 'planner', createdByConversationId: 'home~external-conversation' },
    ],
    sync: { status: 'synced' },
  });
  expect(apps.service.get('planner')?.createdByConversationId).toBe('external-conversation');

  const removed = await client.callTool({ name: 'pimote_app_remove', arguments: { slug: 'notes' } });
  expect(removed.structuredContent).toMatchObject({ removed: true, sync: { status: 'synced' } });
  expect(apps.service.get('notes')).toBeUndefined();
  const missing = await client.callTool({ name: 'pimote_app_remove', arguments: { slug: 'notes' } });
  expect(missing.structuredContent).toMatchObject({ removed: false });
});

it('rejects blocked targets and untrusted attribution without changing the catalog', async ({ apps }) => {
  const client = await apps.connect();
  const blocked = await client.callTool({ name: 'pimote_app_register', arguments: { ...appInput, target: 'http://127.0.0.1:3000' } });
  expect(blocked.isError).toBe(true);
  expect(blocked.structuredContent).toMatchObject({ error: expect.stringContaining('Pimote server port') });

  const forged = await client.callTool({ name: 'pimote_app_register', arguments: { ...appInput, createdByConversationId: 'forged', workspacePath: '/forged' } });
  expect(forged.isError).toBe(true);
  expect(apps.service.list()).toEqual([]);
});

it('requires explicit overwrite and returns gateway outages as sync errors', async ({ apps }) => {
  await apps.service.register(appInput);
  const client = await apps.connect();
  const changed = { ...appInput, title: 'New Planner' };
  const mistyped = await client.callTool({ name: 'pimote_app_register', arguments: { ...changed, overwrite: 'true' } });
  expect(mistyped.isError).toBe(true);
  const duplicate = await client.callTool({ name: 'pimote_app_register', arguments: changed });
  expect(duplicate.isError).toBe(true);
  expect(duplicate.structuredContent).toMatchObject({ error: expect.stringContaining('already registered') });
  expect(apps.service.get('planner')?.title).toBe('Planner');

  apps.gateway.available = false;
  const overwritten = await client.callTool({ name: 'pimote_app_register', arguments: { ...changed, overwrite: true } });
  expect(overwritten.isError).not.toBe(true);
  expect(overwritten.structuredContent).toMatchObject({ app: { title: 'New Planner' }, sync: { status: 'error', error: 'Gateway unavailable' } });
  expect(apps.service.get('planner')?.title).toBe('New Planner');
});

interface ScopeState {
  service: AppService | undefined;
  acceptsToolCalls: boolean;
}

it.for(['disabled gateway', 'missing service', 'inactive conversation', 'aborted grant'] as const)(
  'rejects calls from a cached catalog after %s',
  async (restriction, { apps }) => {
    await apps.service.register(appInput);
    const scope: ScopeState = { service: apps.service, acceptsToolCalls: true };
    const controller = new AbortController();
    const client = await apps.connect({ getService: () => scope.service, signal: controller.signal, acceptsToolCalls: () => scope.acceptsToolCalls });

    switch (restriction) {
      case 'disabled gateway':
        await apps.service.disable();
        break;
      case 'missing service':
        scope.service = undefined;
        break;
      case 'inactive conversation':
        scope.acceptsToolCalls = false;
        break;
      case 'aborted grant':
        controller.abort();
        break;
    }

    const listed = await client.callTool({ name: 'pimote_app_list' });
    expect(listed.isError).toBe(true);
    const removed = await client.callTool({ name: 'pimote_app_remove', arguments: { slug: 'planner' } });
    expect(removed.isError).toBe(true);
    expect(apps.service.get('planner')).toBeDefined();
  },
);
