import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Value } from 'typebox/value';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runToolCall } from '@earendil-works/pi-agent-core';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { AppService, createAppsExtension, FileAppGatewayStore, FileAppStore } from './index.js';
import type { AppRouteReconciler } from './index.js';

function createMockContext(conversationId = 'sess-123', cwd = '/srv/project'): ExtensionContext {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => conversationId,
    },
  } as unknown as ExtensionContext;
}

async function callThroughPi(tool: ToolDefinition<any, any>, args: any) {
  const ctx = createMockContext();
  const wrapped = {
    ...tool,
    execute: (id: string, input: any, signal: AbortSignal | undefined, onUpdate: any) => tool.execute(id, input, signal, onUpdate, ctx),
  };
  return runToolCall(
    { type: 'toolCall', id: 'call', name: tool.name, arguments: args },
    { tools: [wrapped], assistantMessage: {} as never, context: { systemPrompt: '', messages: [] } },
  );
}

describe('createAppsExtension', () => {
  let dir: string;
  let service: AppService;
  let tools: Map<string, ToolDefinition<any, any>>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pimote-apps-ext-'));
    const reconciler: AppRouteReconciler = { reconcile: async () => undefined, closeServer: async () => undefined };
    service = new AppService({
      config: {
        publicUrlTemplate: 'https://{slug}.apps.example.com',
        caddyAdminUrl: 'http://127.0.0.1:2019',
        caddyListen: '127.0.0.1:8080',
        caddyServerName: 'pimote_apps',
      },
      pimotePort: 3000,
      store: new FileAppStore(join(dir, 'apps.json')),
      gatewayStore: new FileAppGatewayStore(join(dir, 'gateways.json')),
      createReconciler: () => reconciler,
    });
    await service.initialize();

    tools = new Map();
    const api = {
      registerTool: (def: ToolDefinition<any, any>) => {
        tools.set(def.name, def);
      },
    } as unknown as ExtensionAPI;

    void createAppsExtension({ service })(api);
  });

  afterEach(async () => {
    service.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('registers direct register, list, and remove tools with valid output schemas', async () => {
    expect([...tools.keys()].sort()).toEqual(['pimote_app_list', 'pimote_app_register', 'pimote_app_remove']);

    const registerTool = tools.get('pimote_app_register')!;
    const listTool = tools.get('pimote_app_list')!;
    const removeTool = tools.get('pimote_app_remove')!;

    expect(registerTool.exposure).toBe('direct');
    expect(listTool.exposure).toBe('direct');
    expect(removeTool.exposure).toBe('direct');

    const ctx = createMockContext();
    const regResult = await registerTool.execute('call-1', { slug: 'calc', title: 'Calculator', target: 'http://127.0.0.1:5173' }, undefined, undefined, ctx);
    expect(regResult.isError).toBeUndefined();
    expect(Value.Check(registerTool.outputSchema!, regResult.structuredContent)).toBe(true);
    expect(regResult.structuredContent).toMatchObject({
      app: {
        slug: 'calc',
        url: 'https://calc.apps.example.com',
        createdByConversationId: 'sess-123',
        workspacePath: '/srv/project',
      },
      sync: { status: 'synced' },
    });

    const listResult = await listTool.execute('call-2', {}, undefined, undefined, ctx);
    expect(Value.Check(listTool.outputSchema!, listResult.structuredContent)).toBe(true);
    expect((listResult.structuredContent as { apps: Array<unknown> }).apps).toHaveLength(1);

    const removeResult = await removeTool.execute('call-3', { slug: 'calc' }, undefined, undefined, ctx);
    expect(Value.Check(removeTool.outputSchema!, removeResult.structuredContent)).toBe(true);
    expect(removeResult.structuredContent).toMatchObject({ removed: true, sync: { status: 'synced' } });
  });

  it('omits blank optional fields while Pi coerces the other arguments', async () => {
    const tool = tools.get('pimote_app_register')!;
    const args = {
      slug: 'demo',
      title: 'Demo',
      target: 'http://127.0.0.1:5173',
      description: '   ',
      icon: '',
      overwrite: 'false',
    };
    const registered = await callThroughPi(tool, args);
    expect(registered.isError).toBe(false);
    expect(registered.result.structuredContent).toMatchObject({ app: { slug: 'demo' } });
    expect(registered.result.structuredContent).not.toHaveProperty('app.description');
    expect(registered.result.structuredContent).not.toHaveProperty('app.icon');

    const nullable = await callThroughPi(tool, { ...args, slug: 'nullable', description: null, icon: null });
    expect(nullable.isError).toBe(false);
    expect(nullable.result.structuredContent).not.toHaveProperty('app.description');
    expect(nullable.result.structuredContent).not.toHaveProperty('app.icon');

    const duplicate = await callThroughPi(tool, args);
    expect(duplicate.isError).toBe(true);
    expect(duplicate.result.content[0]).toMatchObject({ text: expect.stringContaining('already registered') });
  });

  it.each([null, [], { slug: 'demo', title: {}, target: 'http://127.0.0.1:5173', description: '' }])('leaves invalid arguments %j for Pi validation', async (args) => {
    const result = await callThroughPi(tools.get('pimote_app_register')!, args);
    expect(result.isError).toBe(true);
    expect(result.result.content[0]).toMatchObject({ text: expect.stringContaining('Validation failed') });
  });

  it('returns the same JSON snapshot on both result channels', async () => {
    const snapshot = service.snapshot();
    const shared = { note: 'available' };
    Reflect.set(snapshot.sync, 'example', {
      first: shared,
      second: shared,
      date: new Date('2025-01-01T00:00:00Z'),
      custom: { toJSON: () => 'encoded' },
      notFinite: Number.NaN,
      sparse: new Array(1),
      omitted: undefined,
    });
    vi.spyOn(service, 'snapshot').mockReturnValue(snapshot);

    const list = tools.get('pimote_app_list')!;
    const result = await list.execute('call', {}, undefined, undefined, createMockContext());
    expect(result.structuredContent).toMatchObject({
      sync: {
        example: {
          first: { note: 'available' },
          second: { note: 'available' },
          date: '2025-01-01T00:00:00.000Z',
          custom: 'encoded',
          notFinite: null,
          sparse: [null],
        },
      },
    });
    expect(result.structuredContent).not.toHaveProperty('sync.example.omitted');
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  it.each([
    ['a bigint', 1n],
    [
      'a circular reference',
      (() => {
        const value = {};
        Reflect.set(value, 'self', value);
        return value;
      })(),
    ],
  ])('rejects %s in a structured result', async (_name, invalid) => {
    const snapshot = service.snapshot();
    Reflect.set(snapshot.sync, 'unexpected', invalid);
    vi.spyOn(service, 'snapshot').mockReturnValue(snapshot);
    const list = tools.get('pimote_app_list')!;
    await expect(list.execute('call', {}, undefined, undefined, createMockContext())).rejects.toThrow(TypeError);
  });

  it('returns isError for validation failures and throws AbortError when cancelled', async () => {
    const registerTool = tools.get('pimote_app_register')!;
    const ctx = createMockContext();

    const blocked = await registerTool.execute('call-1', { slug: 'bad', title: 'Bad', target: 'http://127.0.0.1:3000' }, undefined, undefined, ctx);
    expect(blocked.isError).toBe(true);

    const controller = new AbortController();
    controller.abort();
    await expect(registerTool.execute('call-2', { slug: 'ok', title: 'Ok', target: 'http://127.0.0.1:5173' }, controller.signal, undefined, ctx)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
