import { describe, it, expect, vi, afterAll } from 'vitest';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Value } from 'typebox/value';
import { runToolCall } from '@earendil-works/pi-agent-core';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
import { createRegistry, defineTool, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { createAgentMessagingExtension } from './durable.js';
import { SessionDelivery } from '../session-message.js';
import type { PimoteSessionManager } from '../session-manager.js';
import { agentSessionId } from '../agents/id.js';
import type { WorkspaceInfo, SessionHarnessDescriptor, TaskRequest, TaskResult, TaskWorkspace } from '../../../shared/dist/index.js';
import { createInterpreterExtension, createManagerChildExtension, createManagerExtension, interpreterToolNames } from './index.js';
import { serveQueueAction } from './queue-actions.js';
import { RepoIndex } from '../repo-index.js';
import { WorkspaceRegistry } from '../workspace-registry.js';
import { Rotation } from '../rotation.js';
import { UserProfiles } from '../user-profiles.js';
import * as spillModule from './spill.js';
import type { DiskSessionRecord, ManagedSessionSummary, ManagerToolContext, SessionResumeOutcome } from './types.js';

// Spill files land in a per-process temp dir: the guard's real fs behavior
// (JSONL write, inline prefix) is under test; the shared state dir is not.
// vi.hoisted runs before import bindings initialize, so path helpers come
// from a dynamic import; the mock factory awaits the same promise.
const spillDirPromise = vi.hoisted(async () => {
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  return join(tmpdir(), `pimote-spill-test-${process.pid}`);
});
vi.mock('../paths.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  PIMOTE_TOOL_SPILL_DIR: await spillDirPromise,
}));
afterAll(async () => {
  await rm(await spillDirPromise, { recursive: true, force: true });
});

// Minimal fake ExtensionAPI: records registerTool defs and hands back
// observable port-routing behavior when the tests drive `execute` directly.
function makeFakePi() {
  const toolDefs: Array<any> = [];
  const api = {
    registerTool(def: any) {
      toolDefs.push(def);
    },
    on() {},
    events: { emit() {}, on: () => () => {} },
  };
  return { toolDefs, api: api as any };
}

const serverId = '11111111-1111-4111-8111-111111111111';
const foreignId = '22222222-2222-4222-8222-222222222222~saved';

const MANAGER_DIRECT_TOOL_NAMES = [
  'pimote_find_workspaces',
  'pimote_list_users',
  'pimote_get_rotation',
  'pimote_subscribe_work_queue',
  'pimote_peek_session',
  'pimote_switch_session',
  'pimote_read_session',
  'pimote_unsubscribe_work_queue',
  'pimote_answer_question',
  'pimote_close_sessions',
  'pimote_park_sessions',
  'pimote_unpark_sessions',
  'pimote_set_session_lock',
  'pimote_schedule_follow_up',
  'pimote_find_sessions',
  'pimote_touch_workspace',
  'pimote_start_session',
  'pimote_resume_session',
  'pimote_archive_sessions',
  'pimote_find_tasks',
  'pimote_task_choices',
  'pimote_create_task',
  'pimote_search_tasks',
  'pimote_task_transcript',
  'pimote_isolate_task_checkout',
  'pimote_mark_task_ready',
  'pimote_reopen_task',
  'pimote_archive_tasks',
  'pimote_restore_task',
  'pimote_inspect_completion',
  'pimote_accept_completion',
  'pimote_unarchive_session',
  'pimote_create_workspace',
  'pimote_update_workspace',
  'pimote_update_hub_members',
  'pimote_disband_hub',
];
const MANAGER_TOOL_NAMES = [...MANAGER_DIRECT_TOOL_NAMES, 'pimote_set_theme', 'pimote_theme_demo'];

function spyPorts() {
  return {
    queue: {
      subscriptions: { subscribe: vi.fn(), view: vi.fn(), unsubscribe: vi.fn(), readSession: vi.fn(), answer: vi.fn() },
      listUsers: vi.fn(() => []),
      close: vi.fn(),
      rotation: { workRows: vi.fn(), snapshot: vi.fn(), action: vi.fn(), scheduleFollowUp: vi.fn(), archiveOpenSession: vi.fn() },
    },
    completion: { inspect: vi.fn(), accept: vi.fn(), unarchive: vi.fn() },
    taskIndex: vi.fn(),
    taskWorkspaces: {
      request: vi.fn(async (_request: TaskRequest): Promise<TaskResult> => ({})),
      paths: (): Array<string> => [],
      decorate: (workspaces: Array<WorkspaceInfo>) => workspaces,
      primaryFor: (_path: string): string | undefined => undefined,
    },
    sessions: {
      getAllSessions: vi.fn(() => [] as Array<ManagedSessionSummary>),
      listHarnesses: vi.fn((): ReadonlyArray<SessionHarnessDescriptor> => []),
      listDiskSessions: vi.fn(async (_workspacePath: string) => [] as Array<DiskSessionRecord>),
      openSession: vi.fn(async (_workspacePath: string, _firstMessage?: string, _harnessId?: string) => 'session-new'),
      archiveSessions: vi.fn(async (_sessionIds: Array<string>) => []),
      resumeSession: vi.fn(async (sessionId: string): Promise<SessionResumeOutcome> => ({ sessionId, outcome: 'not_found' })),
    },
    workspaces: {
      list: vi.fn(async () => [] as Array<WorkspaceInfo>),
      update: vi.fn(async () => undefined),
      createHub: vi.fn(async () => ({ path: '/w/hub' }) as WorkspaceInfo),
      addMember: vi.fn(async () => undefined),
      removeMember: vi.fn(async () => undefined),
      disbandHub: vi.fn(async (_hubPath: string) => ({ removedWorktreePaths: [] as Array<string> })),
    },
    repos: { runOpenHooks: vi.fn(), invalidateListing: vi.fn() },
    creators: { create: vi.fn(async () => ({ workspacePath: '/w/created' })) },
    themes: {
      listKnownUsers: vi.fn(() => []),
      setKnownUserTheme: vi.fn(async (user: string, themeId: string | null) => ({
        user,
        selectedThemeId: themeId,
        activeThemeId: themeId ?? 'pimote/light',
        themeName: 'Pimote Light',
        colorScheme: 'light' as const,
        source: 'builtin' as const,
      })),
      prepareDemo: vi.fn(async () => ({ workspacePath: '/tmp/theme-demo', title: 'Theme demo', themeIds: [], diagnostics: [] })),
    },
    notifyWorkspacesChanged: vi.fn(),
  };
}

function makeContext(ports: ReturnType<typeof spyPorts>, roots: Array<string> = ['/tmp']): ManagerToolContext {
  return { ...ports, config: { roots, managerRoot: '/srv/manager-home', idleTimeout: 1000, bufferSize: 10, port: 3000 } };
}

it('routes requests to the pinned Manager and reserves privileged durable tools for its exact folder', async () => {
  const ports = spyPorts();
  const manager = makeContext(ports);
  const root = manager.config.managerRoot;
  const child = join(root, 'child');
  const start = vi.fn(async () => agentSessionId(root));
  const delivery = new SessionDelivery(
    '',
    () => {
      throw new Error('No Pi session');
    },
    undefined,
    start,
  );
  const entry = {
    ...makeAgentWorkspace(child),
    folderPath: [root],
  };
  ports.workspaces.list.mockResolvedValue([entry]);
  for (const folder of [child, root]) {
    const extension = createAgentMessagingExtension({ folder, sessionId: agentSessionId(folder), manager, delivery });
    const registry = createRegistry();
    const lookup = defineTool({
      name: 'list_through_tool',
      description: 'List through a nested call.',
      replay: 'safe',
      parameters: obj({}),
      async execute(_args, api, context) {
        const result = await api.executeTool('pimote_find_workspaces', {}, context);
        return { output: [{ type: 'text', text: JSON.stringify(result.structuredOutput) }], isError: result.isError };
      },
    });
    const nested = { name: 'nested', tools: [lookup] };
    registry.install(extension);
    registry.install(nested);
    const fake = fauxProvider();
    const models = createModels();
    models.setProvider(fake.provider);
    const ctx = BACKGROUND_CONTEXT;
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
    try {
      const { provider, id: modelId } = fake.getModel();
      const thread = await harness.root(ctx, { agent: { model: { provider, modelId }, cwd: folder, extensions: [extension, nested] } });
      const calls =
        folder === root
          ? [fauxToolCall('list_through_tool', {}), fauxToolCall('pimote_start_session', { workspacePath: child, firstMessage: 'Hello' })]
          : [fauxToolCall('pimote_ask_manager', { message: 'Help' })];
      fake.setResponses([fauxAssistantMessage(calls, { stopReason: 'toolUse' }), fauxAssistantMessage('Done')]);
      const submission = await thread.submit({ type: 'input', content: 'Coordinate' }, ctx);
      expect((await submission.wait(ctx)).status).toBe('done');
      const results = (await thread.context(ctx)).contributions.flat().filter((message) => message.role === 'toolResult');
      expect(results.map((message) => message.isError)).toEqual(calls.map(() => false));
      expect(extension.tools?.some(({ name }) => name === 'pimote_subscribe_work_queue')).toBe(false);
      if (folder === child) {
        expect(extension.tools?.some(({ name }) => name === 'pimote_start_session')).toBe(false);
        expect(start).toHaveBeenCalledWith(expect.stringContaining(agentSessionId(child)));
        expect(JSON.stringify(results)).toContain(agentSessionId(root));
      } else {
        expect(JSON.stringify(results)).toContain('folderPath');
        expect(ports.sessions.openSession).toHaveBeenCalledWith(child, 'Hello');
      }
    } finally {
      await harness.close(ctx);
    }
  }
});

it('delivers a follow-up to an unloaded Agent, then steers the same conversation while busy', async () => {
  const folder = '/w/agent';
  const id = agentSessionId(folder);
  const chat = { id, isStreaming: false, submit: vi.fn().mockResolvedValueOnce({ outcome: 'started' }).mockResolvedValue({ outcome: 'queued' }) };
  let loaded: typeof chat | undefined;
  const sessions = {
    withSessionOperation: <T>(_id: string, send: () => Promise<T>) => send(),
    getAgent: (target: string) => (target === loaded?.id ? loaded : undefined),
    resolveAgentFolder: async (target: string) => (target === id ? folder : undefined),
    openAgent: vi.fn(async () => (loaded = chat)),
  };
  const delivery = new SessionDelivery('', () => sessions as unknown as PimoteSessionManager);
  const sender = { sessionId: 'review', workspacePath: '/w/project' };
  await expect(delivery.sendFrom(sender, id, 'Initial question')).resolves.toEqual({ sessionId: id, outcome: 'started' });
  await expect(delivery.sendFrom(sender, id, 'Behind a held message')).resolves.toEqual({ sessionId: id, outcome: 'queued' });
  chat.isStreaming = true;
  await expect(delivery.sendFrom(sender, id, 'Correction')).resolves.toEqual({ sessionId: id, outcome: 'queued' });
  expect(sessions.openAgent).toHaveBeenCalledExactlyOnceWith(folder);
  expect(chat.submit).toHaveBeenLastCalledWith(expect.stringMatching(/sessionId: review[\s\S]*Correction/), undefined, 'steer');
  await expect(delivery.sendFrom(sender, agentSessionId('/missing'), 'Wrong agent')).rejects.toThrow('unavailable');
  expect(chat.submit).toHaveBeenCalledTimes(3);
});

function makeWorkspace(path: string): WorkspaceInfo {
  return {
    path,
    name: path.split('/').pop() ?? path,
    nature: 'code',
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeSessionCount: 0,
    externalProcessCount: 0,
  };
}

function makeAgentWorkspace(path: string): WorkspaceInfo {
  return { ...makeWorkspace(path), nature: 'agent', agent: { name: 'Ada', description: 'helpful agent' } };
}

function makeRecord(overrides: Partial<DiskSessionRecord> & { id: string }): DiskSessionRecord {
  return { name: undefined, firstMessage: '', created: '2025-01-01T00:00:00.000Z', modified: '2025-01-01T00:00:00.000Z', messageCount: 1, archived: false, ...overrides };
}

type ToolResult = { content: [{ type: 'text'; text: string }]; details?: any; structuredContent: any; isError?: boolean };

function register(ports: ReturnType<typeof spyPorts>, roots?: Array<string>) {
  const { toolDefs, api } = makeFakePi();
  void createManagerExtension(makeContext(ports, roots))(api);
  return toolDefs;
}

function toolNamed(toolDefs: Array<any>, name: string) {
  const def = toolDefs.find((t) => t.name === name);
  if (!def) {
    throw new Error(`${name} not registered`);
  }
  return def;
}

async function callThroughPi(tool: any, args: any) {
  return runToolCall(
    { type: 'toolCall', id: 'call', name: tool.name, arguments: args },
    { tools: [tool], assistantMessage: {} as never, context: { systemPrompt: '', messages: [] } },
  );
}

describe('Voice Interpreter', () => {
  it('registers only the restricted orchestration tools and delegates administration to a Manager session', async () => {
    const { api, toolDefs } = makeFakePi();
    const ports = spyPorts();
    const context = makeContext(ports);
    await createInterpreterExtension(context, 'Alice')(api);
    const names = toolDefs.map((tool) => tool.name);
    expect(new Set(names)).toEqual(new Set(interpreterToolNames));
    expect(names).toEqual(
      expect.arrayContaining(['pimote_search_tasks', 'pimote_task_transcript', 'pimote_create_task', 'pimote_peek_session', 'pimote_switch_session', 'pimote_answer_question']),
    );
    for (const name of [
      'pimote_create_workspace',
      'pimote_touch_workspace',
      'pimote_archive_tasks',
      'pimote_unarchive_session',
      'pimote_set_theme',
      'pimote_list_users',
      'pimote_subscribe_work_queue',
      'pimote_unsubscribe_work_queue',
    ]) {
      expect(names).not.toContain(name);
    }
    const start = toolNamed(toolDefs, 'pimote_start_session');
    const message = 'Create the new hub.';
    expect((await callThroughPi(start, { workspacePath: '/unknown', firstMessage: message })).isError).toBe(true);
    expect((await callThroughPi(start, { workspacePath: context.config.managerRoot, firstMessage: message })).result.structuredContent).toMatchObject({
      sessionId: 'session-new',
      firstMessageSent: true,
    });
    expect(ports.sessions.openSession).toHaveBeenCalledExactlyOnceWith(context.config.managerRoot, message);
  });
});

describe('createManagerExtension()', () => {
  it('registers exactly the pinned pimote toolset on the extension API', () => {
    const toolDefs = register(spyPorts());
    expect(toolDefs.map((def) => def.name).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))).toEqual([...MANAGER_TOOL_NAMES].sort());
  });

  it('uses closed input objects for every manager tool', () => {
    const toolDefs = register(spyPorts());
    for (const tool of toolDefs) {
      expect(tool.parameters.type).toBe('object');
      expect(tool.parameters.additionalProperties).toBe(false);
    }
    const resume = toolNamed(toolDefs, 'pimote_resume_session');
    expect(Value.Check(resume.parameters, { sessionId: 's1', extra: true })).toBe(false);
  });

  it('documents defaults without emitting default annotations', () => {
    const toolDefs = register(spyPorts());
    const workspaces = toolNamed(toolDefs, 'pimote_find_workspaces').parameters.properties.includeArchived;
    const sessions = toolNamed(toolDefs, 'pimote_find_sessions').parameters.properties;

    expect(workspaces.description).toContain('default false');
    expect(workspaces).not.toHaveProperty('default');
    expect(sessions.open.description).toContain('default false');
    expect(sessions.open).not.toHaveProperty('default');
    expect(sessions.includeArchived.description).toContain('default false');
    expect(sessions.includeArchived).not.toHaveProperty('default');
  });

  it('exposes every direct manager tool with a concise planner cue and named routing rules', () => {
    const toolDefs = register(spyPorts());
    for (const name of MANAGER_DIRECT_TOOL_NAMES) {
      const tool = toolNamed(toolDefs, name);
      expect(tool.exposure).toBe('direct');
      expect(tool.promptSnippet).not.toMatch(/[\r\n]/);
      expect(tool.promptSnippet).not.toContain(tool.name);
      const words = tool.promptSnippet.trim().split(/\s+/);
      expect(words.length).toBeGreaterThanOrEqual(5);
      expect(words.length).toBeLessThanOrEqual(15);
      for (const rule of tool.promptGuidelines ?? []) {
        expect(rule).toMatch(/^(For|When|Before|After|If)\b/);
        expect(rule).toMatch(/\bpimote_\w+\b/);
        expect(rule).not.toMatch(/\b(?:workspacePath|includeArchived|limit)\b|\b(?:open|fresh):/);
      }
    }
  });

  it.each(['pimote_find_workspaces', 'pimote_find_sessions'])('keeps removed arguments absent from %s', (name) => {
    const schema = toolNamed(register(spyPorts()), name).parameters;
    expect(schema.properties).not.toHaveProperty('fresh');
    expect(schema.properties).not.toHaveProperty('limit');
  });

  it.each([
    ['pimote_find_workspaces', 'workspaces'],
    ['pimote_find_sessions', 'sessions'],
  ])('declares byte-sized spill pointers on %s', (name, rowsKey) => {
    const schema = toolNamed(register(spyPorts()), name).outputSchema;
    const spill = { file: '/tmp/rows.jsonl', rows: 1, bytes: 10, hint: 'Search with jq.' };
    expect(Value.Check(schema, { [rowsKey]: [], spill })).toBe(true);
    expect(Value.Check(schema, { [rowsKey]: [], spill: { ...spill, bytes: -1 } })).toBe(false);
  });
});

describe('createManagerChildExtension()', () => {
  it('inherits the Manager toolset except for live queue subscription and theme preview', async () => {
    const { api, toolDefs } = makeFakePi();
    await createManagerChildExtension(makeContext(spyPorts()))(api);
    const rootOnly = new Set([
      'pimote_subscribe_work_queue',
      'pimote_unsubscribe_work_queue',
      'pimote_peek_session',
      'pimote_switch_session',
      'pimote_read_session',
      'pimote_answer_question',
      'pimote_theme_demo',
    ]);
    expect(new Set(toolDefs.map((tool) => tool.name))).toEqual(new Set(MANAGER_TOOL_NAMES.filter((name) => !rootOnly.has(name))));
  });
});

describe('pimote_find_workspaces', () => {
  it('declares the complete WorkspaceInfo schema', () => {
    const toolDefs = register(spyPorts());
    const schema = toolNamed(toolDefs, 'pimote_find_workspaces').outputSchema;

    const properties = schema.properties.workspaces.items.properties;
    for (const field of [
      'path',
      'name',
      'nature',
      'agent',
      'shortcutCount',
      'favorite',
      'archived',
      'tags',
      'missing',
      'hub',
      'repos',
      'members',
      'repo',
      'lastActivity',
      'userTags',
      'activeSessionCount',
      'externalProcessCount',
    ]) {
      expect(properties, `missing WorkspaceInfo field ${field}`).toHaveProperty(field);
    }
    expect(Value.Check(schema, { workspaces: [] })).toBe(true);
  });

  it('serves complete rows with defaults, hub membership, and own repo facts', async () => {
    const ports = spyPorts();
    const hubMembers = [{ path: '/w/api', name: 'api', branch: 'feature', dirty: true, ahead: 1, behind: 0, worktreePath: '/w/hub/api' }];
    const inventory = [{ path: '/w/api', name: 'api', nature: 'code' as const, representation: 'worktree' as const, worktreePath: '/w/hub/api' }];
    const ownRepo = { path: '/w/bare', name: 'bare', branch: 'main', dirty: false, ahead: 0, behind: 0 };
    ports.workspaces.list.mockResolvedValue([
      makeAgentWorkspace('/w/ada'),
      { ...makeWorkspace('/w/hub'), hub: { representation: 'worktree' }, repos: hubMembers, members: inventory },
      { ...makeWorkspace('/w/bare'), repo: ownRepo },
    ]);

    const result = (await toolNamed(register(ports), 'pimote_find_workspaces').execute('c', {}, undefined, undefined, {})) as ToolResult;

    expect(result.isError ?? false).toBe(false);
    const [ada, hub, bare] = result.structuredContent.workspaces;
    expect(ada.agent).toEqual({ name: 'Ada', description: 'helpful agent' });
    expect(hub.hub).toEqual({ representation: 'worktree' });
    expect(hub.repos).toEqual(hubMembers);
    expect(hub.members).toEqual(inventory);
    expect(bare.repo).toEqual(ownRepo);
    expect(Value.Check(toolNamed(register(ports), 'pimote_find_workspaces').outputSchema, result.structuredContent)).toBe(true);
    expect(bare).toMatchObject({ shortcutCount: 0, favorite: false, archived: false, tags: [], missing: false, activeSessionCount: 0, externalProcessCount: 0 });
  });

  it('returns lazy rows before requested git refresh settles', async () => {
    const ports = spyPorts();
    let resolveRefresh!: () => void;
    const refresh = new Promise<void>((resolve) => {
      resolveRefresh = resolve;
    });
    (ports.workspaces as any).listLazy = vi.fn(async () => [makeWorkspace('/w/alpha')]);
    (ports.workspaces as any).requestStatusRefresh = vi.fn(() => refresh);

    const response = (await toolNamed(register(ports), 'pimote_find_workspaces').execute('c', {}, undefined, undefined, {})) as ToolResult;

    expect(response.structuredContent.workspaces).toHaveLength(1);
    expect((ports.workspaces as any).requestStatusRefresh).toHaveBeenCalledTimes(1);
    resolveRefresh();
    await refresh;
  });

  it('enriches live session counts from the session port', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha'), makeWorkspace('/w/beta')]);
    ports.sessions.getAllSessions.mockReturnValue([
      { sessionId: 's1', workspacePath: '/w/alpha', status: 'idle', needsAttention: false },
      { sessionId: 's2', workspacePath: '/w/alpha', status: 'working', needsAttention: true },
    ]);

    const result = (await toolNamed(register(ports), 'pimote_find_workspaces').execute('c', {}, undefined, undefined, {})) as ToolResult;

    const byPath = new Map((result.structuredContent.workspaces as Array<WorkspaceInfo>).map((workspace) => [workspace.path, workspace]));
    expect(byPath.get('/w/alpha')!.activeSessionCount).toBe(2);
    expect(byPath.get('/w/beta')!.activeSessionCount).toBe(0);
  });

  it('filters by Agent display name and workspace nature', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/app'), makeAgentWorkspace('/w/research')]);

    const find = toolNamed(register(ports), 'pimote_find_workspaces');
    const agents = (await find.execute('c', { nature: 'agent', query: 'ADA' }, undefined, undefined, {})) as ToolResult;
    const code = (await find.execute('c', { nature: 'code' }, undefined, undefined, {})) as ToolResult;

    expect((agents.structuredContent.workspaces as Array<WorkspaceInfo>).map((workspace) => workspace.path)).toEqual(['/w/research']);
    expect((code.structuredContent.workspaces as Array<WorkspaceInfo>).map((workspace) => workspace.path)).toEqual(['/w/app']);
  });

  it('filters hub rows with the hub flag', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([
      makeWorkspace('/w/app'),
      { ...makeWorkspace('/w/hub'), shortcutCount: 2, hub: { representation: 'symlink' } },
      { ...makeWorkspace('/w/worktree'), shortcutCount: 0, hub: { representation: 'worktree' } },
    ]);

    const toolDefs = register(ports);
    const hubs = (await toolNamed(toolDefs, 'pimote_find_workspaces').execute('c', { hub: true }, undefined, undefined, {})) as ToolResult;
    const plain = (await toolNamed(toolDefs, 'pimote_find_workspaces').execute('c', { hub: false }, undefined, undefined, {})) as ToolResult;
    const both = (await toolNamed(toolDefs, 'pimote_find_workspaces').execute('c', {}, undefined, undefined, {})) as ToolResult;

    expect((hubs.structuredContent.workspaces as Array<WorkspaceInfo>).map((workspace) => workspace.path)).toEqual(expect.arrayContaining(['/w/hub', '/w/worktree']));
    expect((plain.structuredContent.workspaces as Array<WorkspaceInfo>).map((workspace) => workspace.path)).toEqual(['/w/app']);
    expect(both.structuredContent.workspaces).toHaveLength(3);
  });

  it('hides archived workspaces unless includeArchived is set', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/app'), { ...makeWorkspace('/w/old'), archived: true }]);

    const toolDefs = register(ports);
    const deflt = (await toolNamed(toolDefs, 'pimote_find_workspaces').execute('c', {}, undefined, undefined, {})) as ToolResult;
    const all = (await toolNamed(toolDefs, 'pimote_find_workspaces').execute('c', { includeArchived: true }, undefined, undefined, {})) as ToolResult;

    expect((deflt.structuredContent.workspaces as Array<WorkspaceInfo>).map((workspace) => workspace.path)).toEqual(['/w/app']);
    expect(all.structuredContent.workspaces).toHaveLength(2);
  });

  it('matches the query on workspace text only; session content belongs to find_sessions', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([{ ...makeWorkspace('/w/tagged'), tags: ['deploy'] }, makeWorkspace('/w/session-hit')]);
    ports.sessions.listDiskSessions.mockImplementation(async () => [makeRecord({ id: 's1', firstMessage: 'deploy the api' })]);

    const result = (await toolNamed(register(ports), 'pimote_find_workspaces').execute('c', { query: 'DEPLOY' }, undefined, undefined, {})) as ToolResult;

    expect((result.structuredContent.workspaces as Array<WorkspaceInfo>).map((workspace) => workspace.path)).toEqual(['/w/tagged']);
    // The session tier is gone (revising DR-074): workspace search never reads sessions.
    expect(ports.sessions.listDiskSessions).not.toHaveBeenCalled();
  });

  it('returns a tool error when the workspace model fails', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockRejectedValue(new Error('listing failed'));

    const result = (await toolNamed(register(ports), 'pimote_find_workspaces').execute('c', {}, undefined, undefined, {})) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain('failed to list workspaces');
  });
});

describe('pimote_find_sessions', () => {
  function listTool(ports: ReturnType<typeof spyPorts>) {
    return toolNamed(register(ports), 'pimote_find_sessions');
  }

  it('matches name and firstMessage across every workspace, newest first, with open state and excerpts', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha'), makeWorkspace('/w/beta')]);
    ports.sessions.listDiskSessions.mockImplementation(async (workspacePath: string) => {
      if (workspacePath === '/w/alpha') {
        return [
          makeRecord({ id: 's1', name: 'Fix login bug', firstMessage: 'the login page 500s', modified: '2025-06-02T10:00:00.000Z', messageCount: 4 }),
          makeRecord({ id: 's2', firstMessage: 'unrelated work', modified: '2025-06-04T10:00:00.000Z' }),
        ];
      }
      return [makeRecord({ id: 's3', firstMessage: `login refactor discussion — ${'context '.repeat(60)}`, modified: '2025-06-03T10:00:00.000Z', archived: true })];
    });
    ports.sessions.getAllSessions.mockReturnValue([{ sessionId: 's1', workspacePath: '/w/alpha', status: 'idle', needsAttention: false }]);

    const result = (await listTool(ports).execute('call-1', { query: 'LOGIN', includeArchived: true }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.listDiskSessions).toHaveBeenCalledTimes(2);
    expect(ports.sessions.listDiskSessions).toHaveBeenCalledWith('/w/alpha', undefined);
    expect(ports.sessions.listDiskSessions).toHaveBeenCalledWith('/w/beta', undefined);
    // Newest first: s3 (06-03) before s1 (06-02); s2 never matched.
    const rows = result.structuredContent.sessions as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.id)).toEqual(['s3', 's1']);
    const [first, second] = rows;
    expect(first).not.toHaveProperty('name');
    expect(JSON.parse(result.content[0].text).sessions[0]).toEqual(first);
    expect(first.open).toBe(false);
    expect(first.archived).toBe(true);
    expect(first.status).toBeUndefined();
    expect(second.open).toBe(true);
    expect(second.status).toBe('idle');
    expect(second.needsAttention).toBe(false);
    expect(second.workspacePath).toBe('/w/alpha');
    // Excerpted firstMessage: collapsed whitespace, capped at 200 chars + ellipsis.
    expect((first.firstMessage as string).length).toBe(201);
    expect((first.firstMessage as string).endsWith('…')).toBe(true);
  });

  it('lists without a query, newest first, and omits the catalog when Pi is the only harness', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);
    ports.sessions.listHarnesses.mockReturnValue([{ id: 'pi', label: 'Pi', default: true }]);
    ports.sessions.listDiskSessions.mockResolvedValue(['a', 'b', 'c'].map((id) => makeRecord({ id, modified: `2025-06-0${id.charCodeAt(0) - 96}T10:00:00.000Z` })));

    const all = (await listTool(ports).execute('c', {}, undefined, undefined, {})) as ToolResult;

    expect((all.structuredContent.sessions as Array<unknown>).map((row: any) => row.id)).toEqual(['c', 'b', 'a']);
    expect(all.structuredContent).not.toHaveProperty('harnesses');
    expect(JSON.parse(all.content[0].text)).not.toHaveProperty('harnesses');
  });

  it('shows registered harness choices and identifies external sessions', async () => {
    const ports = spyPorts();
    const pi = { id: 'pi', label: 'Pi', default: true };
    const external = { id: 'fixture', label: 'Fixture' };
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);
    ports.sessions.listHarnesses.mockReturnValue([pi, external]);
    ports.sessions.listDiskSessions.mockResolvedValue([makeRecord({ id: 'saved', harnessId: external.id, harnessLabel: external.label }), makeRecord({ id: 'native' })]);

    const tool = listTool(ports);
    const { isError, result } = await callThroughPi(tool, {});

    expect(isError).toBe(false);
    expect(Value.Check(tool.outputSchema, result.structuredContent)).toBe(true);
    for (const view of [result.structuredContent, JSON.parse(result.content[0].text)]) {
      expect(view.harnesses).toEqual([pi, external]);
      expect(view.sessions).toContainEqual(expect.objectContaining({ id: 'saved', harnessId: external.id, harnessLabel: external.label }));
      expect(view.sessions.find((row: { id: string }) => row.id === 'native')).not.toHaveProperty('harnessId');
    }
  });

  it('hides archived sessions unless includeArchived is set', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);
    ports.sessions.listDiskSessions.mockResolvedValue([
      makeRecord({ id: 's1', modified: '2025-06-02T10:00:00.000Z' }),
      makeRecord({ id: 's2', modified: '2025-06-03T10:00:00.000Z', archived: true }),
    ]);

    const tool = listTool(ports);
    const deflt = (await tool.execute('c', {}, undefined, undefined, {})) as ToolResult;
    const all = (await tool.execute('c', { includeArchived: true }, undefined, undefined, {})) as ToolResult;

    expect((deflt.structuredContent.sessions as Array<unknown>).map((row: any) => row.id)).toEqual(['s1']);
    expect((all.structuredContent.sessions as Array<unknown>).map((row: any) => row.id)).toEqual(['s2', 's1']);
  });

  it('keeps only live sessions when open: true, with live status and attention', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);
    ports.sessions.listDiskSessions.mockResolvedValue([
      makeRecord({ id: 's1', name: 'live one', modified: '2025-06-02T10:00:00.000Z' }),
      makeRecord({ id: 's2', name: 'closed one', modified: '2025-06-03T10:00:00.000Z' }),
    ]);
    ports.sessions.getAllSessions.mockReturnValue([{ sessionId: 's1', workspacePath: '/w/alpha', status: 'working', needsAttention: true }]);

    const result = (await listTool(ports).execute('c', { open: true }, undefined, undefined, {})) as ToolResult;

    const rows = result.structuredContent.sessions as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.id)).toEqual(['s1']);
    expect(rows[0].status).toBe('working');
    expect(rows[0].needsAttention).toBe(true);
  });

  it.each([{}, { open: false }])('includes open and closed sessions with filters %j', async (filters) => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);
    ports.sessions.listDiskSessions.mockResolvedValue([makeRecord({ id: 'live' }), makeRecord({ id: 'closed' })]);
    ports.sessions.getAllSessions.mockReturnValue([{ sessionId: 'live', workspacePath: '/w/alpha', status: 'idle', needsAttention: false }]);

    const result = (await listTool(ports).execute('c', filters, undefined, undefined, {})) as ToolResult;

    expect(result.structuredContent.sessions.map((row: any) => [row.id, row.open])).toEqual([
      ['live', true],
      ['closed', false],
    ]);
  });

  it.each(['', '   ', '\n\t'])('treats blank workspacePath %j as omitted while Pi coerces other filters', async (workspacePath) => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha'), makeAgentWorkspace('/w/ada')]);
    ports.sessions.listDiskSessions.mockImplementation(async (path) => [makeRecord({ id: path, firstMessage: 'login work', archived: true })]);
    const result = await callThroughPi(listTool(ports), { workspacePath, query: 'login', open: 'false', includeArchived: 'true' });

    expect(result.isError).toBe(false);
    expect(result.result.structuredContent).toMatchObject({ sessions: [{ id: '/w/alpha' }, { id: '/w/ada' }] });
  });

  it('lets Pi coerce null and numeric workspace paths', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('42'), makeWorkspace('/w/alpha')]);
    ports.sessions.listDiskSessions.mockImplementation(async (path) => [makeRecord({ id: path })]);
    const tool = listTool(ports);

    const all = await callThroughPi(tool, { workspacePath: null });
    const one = await callThroughPi(tool, { workspacePath: 42 });
    expect(all.isError).toBe(false);
    expect(all.result.structuredContent).toMatchObject({ sessions: [{ id: '42' }, { id: '/w/alpha' }] });
    expect(one.isError).toBe(false);
    expect(one.result.structuredContent).toMatchObject({ sessions: [{ id: '42' }] });
  });

  it.each([null, [], { workspacePath: [] }, { workspacePath: {} }])('leaves invalid arguments %j for Pi validation', async (args) => {
    const result = await callThroughPi(listTool(spyPorts()), args);
    expect(result.isError).toBe(true);
    expect(result.result.content[0]).toMatchObject({ text: expect.stringContaining('Validation failed') });
  });

  it('searches only the given workspacePath when provided, including Agents', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha'), makeAgentWorkspace('/w/agents/ada')]);
    ports.sessions.listDiskSessions.mockResolvedValue([makeRecord({ id: 's1', name: 'login bug' })]);

    const result = (await listTool(ports).execute('call-1', { query: 'login', workspacePath: '/w/agents/ada' }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.listDiskSessions).toHaveBeenCalledTimes(1);
    expect(ports.sessions.listDiskSessions).toHaveBeenCalledWith('/w/agents/ada', undefined);
    expect(result.structuredContent.sessions[0].workspacePath).toBe('/w/agents/ada');
  });

  it('rejects an unknown workspacePath without touching the session port', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);

    const result = (await listTool(ports).execute('call-1', { query: 'login', workspacePath: '/w/unknown' }, undefined, undefined, {})) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain('unknown workspace');
    expect(result.structuredContent.error).toContain('use pimote_find_workspaces to see known workspaces');
    expect(ports.sessions.listDiskSessions).not.toHaveBeenCalled();
  });

  it('treats a whitespace-only query as absent', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);
    ports.sessions.listDiskSessions.mockResolvedValue([makeRecord({ id: 's1', name: 'login bug' })]);

    const result = (await listTool(ports).execute('call-1', { query: '   ' }, undefined, undefined, {})) as ToolResult;

    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent.sessions).toHaveLength(1);
  });
});

describe('Manager session identities', () => {
  it('round-trips a public ID and accepts bare IDs without forwarding foreign IDs or partially archiving a batch', async () => {
    const ports = { ...spyPorts(), serverId };
    const workspacePath = '/w/alpha';
    ports.workspaces.list.mockResolvedValue([makeWorkspace(workspacePath)]);
    ports.sessions.openSession.mockResolvedValue('saved');
    ports.sessions.archiveSessions.mockResolvedValue([{ sessionId: 'saved', outcome: 'archived' }]);
    const tools = register(ports);
    const start = await toolNamed(tools, 'pimote_start_session').execute('start', { workspacePath });
    const { sessionId } = start.structuredContent;
    expect(sessionId).toBe(`${serverId}~saved`);
    const resume = toolNamed(tools, 'pimote_resume_session');
    expect((await resume.execute('foreign', { sessionId: foreignId })).isError).toBe(true);
    expect(ports.sessions.resumeSession).not.toHaveBeenCalled();
    expect((await resume.execute('resume', { sessionId })).structuredContent.sessionId).toBe(sessionId);
    expect(ports.sessions.resumeSession).toHaveBeenCalledWith('saved');
    const archive = toolNamed(tools, 'pimote_archive_sessions');
    expect((await archive.execute('mixed', { sessionIds: [sessionId, foreignId] })).isError).toBe(true);
    expect(ports.sessions.archiveSessions).not.toHaveBeenCalled();
    expect((await archive.execute('archive', { sessionIds: ['saved'] })).structuredContent.results).toEqual([{ sessionId, outcome: 'archived' }]);
    expect(ports.sessions.archiveSessions).toHaveBeenCalledWith(['saved']);
  });

  it('keeps task IDs and completion review tokens intact while accepting a local session', async () => {
    const ports = { ...spyPorts(), serverId };
    const tools = register(ports);
    const choice = { scope: 'task', reviewToken: 'review-token' };
    const sessionId = `${serverId}~saved`;
    ports.completion.inspect.mockResolvedValue({ sessionId: 'saved', task: { id: 'task' }, options: [choice] });
    ports.completion.accept.mockResolvedValue({ sessionId: 'saved', taskId: 'task', archivedCount: 1, scope: 'task' });
    const inspected = await toolNamed(tools, 'pimote_inspect_completion').execute('inspect', { sessionId: 'saved' });
    expect(inspected.structuredContent).toMatchObject({ sessionId, task: { id: 'task' }, options: [choice] });
    const accept = toolNamed(tools, 'pimote_accept_completion');
    expect((await accept.execute('foreign', { ...choice, sessionId: foreignId })).isError).toBe(true);
    expect(ports.completion.accept).not.toHaveBeenCalled();
    const accepted = await accept.execute('accept', { ...inspected.structuredContent.options[0], sessionId: inspected.structuredContent.sessionId });
    expect(ports.completion.accept).toHaveBeenCalledWith({ ...choice, sessionId: 'saved' }, undefined);
    expect(accepted.structuredContent).toMatchObject({ sessionId, taskId: 'task' });
  });
});

describe('managed task workspaces', () => {
  const primary = '/w/alpha';
  const task: TaskWorkspace = {
    id: 't1',
    path: '/tasks/1/alpha',
    name: 'Feature',
    goal: 'Ship search.\nPreserve bookmarks.',
    state: 'active',
    primary,
    checkouts: [],
    createdAt: 1,
  };
  const archived = '/tasks/2/alpha';

  function setup(serverId?: string) {
    const ports = { ...spyPorts(), serverId };
    ports.workspaces.list.mockResolvedValue([makeWorkspace(primary)]);
    ports.taskWorkspaces.paths = () => [task.path, archived];
    ports.taskWorkspaces.decorate = (workspaces) => workspaces.map((workspace) => ({ ...workspace, taskCount: 1, archivedTaskCount: 1 }));
    ports.taskWorkspaces.primaryFor = (path) => (path === task.path ? primary : undefined);
    return { ports, request: ports.taskWorkspaces.request, tools: register(ports) };
  }

  it('uses the same public session ID for task matches, listings and transcript requests without changing the task ID', async () => {
    const { ports, request, tools } = setup(serverId);
    const session = { id: 'saved', name: 'Needle', updatedAt: 1, archived: false, harnessId: 'fixture', harnessLabel: 'Fixture' };
    const sessionId = `${serverId}~saved`;
    ports.taskIndex.mockResolvedValue({ rows: [{ ...task, matchedSessions: [session], matchedSessionIds: ['saved'] }], total: 1 });
    request.mockResolvedValueOnce({ tasks: [{ ...task, sessions: [session] }] });
    const found = await toolNamed(tools, 'pimote_search_tasks').execute('search', { query: 'Needle' });
    expect(found.structuredContent.rows).toMatchObject([{ id: task.id, matchedSessions: [{ id: sessionId }], matchedSessionIds: [sessionId] }]);
    const list = await toolNamed(tools, 'pimote_find_tasks').execute('list', { primary });
    expect(list.structuredContent.tasks).toMatchObject([{ id: task.id, sessions: [{ ...session, id: sessionId }] }]);
    const transcript = toolNamed(tools, 'pimote_task_transcript');
    request.mockClear();
    expect((await transcript.execute('foreign', { taskId: task.id, sessionId: foreignId })).isError).toBe(true);
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce({ transcript: [] });
    await transcript.execute('read', { taskId: task.id, sessionId });
    expect(request).toHaveBeenCalledWith({ op: 'transcript', id: task.id, sessionId: 'saved' });
  });

  it('searches active and archived task conversations but starts only at the exact active root', async () => {
    const { ports, tools } = setup();
    ports.sessions.listDiskSessions.mockImplementation(async (workspace) => [makeRecord({ id: workspace })]);
    const find = toolNamed(tools, 'pimote_find_sessions');
    const all = await find.execute('list', {});
    expect(all.structuredContent.sessions.map((session: { workspacePath: string }) => session.workspacePath).sort()).toEqual([primary, task.path, archived].sort());
    const filtered = await find.execute('list', { workspacePath: archived });
    expect(filtered.structuredContent.sessions).toMatchObject([{ id: archived }]);
    const start = toolNamed(tools, 'pimote_start_session');
    for (const workspacePath of [archived, task.path + '/member', '/unregistered']) {
      expect((await start.execute('bad', { workspacePath })).isError).toBe(true);
    }
    expect(ports.sessions.openSession).not.toHaveBeenCalled();
    const started = await start.execute('start', { workspacePath: task.path, firstMessage: 'hello' });
    expect(started.structuredContent).toMatchObject({ sessionId: 'session-new', workspacePath: task.path });
    expect(ports.sessions.openSession).toHaveBeenCalledWith(task.path, 'hello');
  });

  it('creates an external conversation in the new task and returns its public ID', async () => {
    const { ports, request, tools } = setup(serverId);
    request.mockResolvedValueOnce({ task });
    const { result, isError } = await callThroughPi(toolNamed(tools, 'pimote_create_task'), { primary, name: task.name, harnessId: 'fixture', firstMessage: 'Implement' });
    expect(isError).toBe(false);
    expect(ports.sessions.openSession).toHaveBeenCalledWith(task.path, 'Implement', 'fixture');
    expect(result.structuredContent).toMatchObject({ task, sessionId: `${serverId}~session-new` });
  });

  it('lists tasks, inspects choices and starts a fresh session in the task returned by creation', async () => {
    const { ports, request, tools } = setup(serverId);
    const workspaces = await toolNamed(tools, 'pimote_find_workspaces').execute('list', {});
    expect(workspaces.structuredContent.workspaces).toMatchObject([{ path: primary, taskCount: 1, archivedTaskCount: 1 }]);
    const list = toolNamed(tools, 'pimote_find_tasks');
    const choices = toolNamed(tools, 'pimote_task_choices');
    const create = toolNamed(tools, 'pimote_create_task');
    request.mockResolvedValueOnce({ tasks: [{ ...task, sessions: [] }] });
    const found = await list.execute('list', { primary });
    expect(found.structuredContent.tasks).toMatchObject([{ id: task.id, goal: task.goal, sessions: [] }]);
    expect(Value.Check(list.outputSchema, found.structuredContent)).toBe(true);
    request.mockResolvedValueOnce({ choices: [] });
    await choices.execute('choices', { primary, basedOn: task.id, rootBranch: 'release' });
    expect(request).toHaveBeenCalledWith({ op: 'choices', primary, basedOn: task.id, rootBranch: 'release' });
    request.mockResolvedValueOnce({ task });
    const overrides = [
      { name: 'web', mode: 'shared' },
      { name: 'api', mode: 'worktree', branch: 'release' },
    ];
    const params = { primary, name: task.name, goal: task.goal, basedOn: 'parent', overrides };
    expect(Value.Check(create.parameters, params)).toBe(true);
    const created = await create.execute('new', { ...params, firstMessage: 'Implement' });
    expect(request).toHaveBeenCalledWith({ op: 'create', ...params });
    expect(ports.sessions.openSession).toHaveBeenCalledWith(task.path, 'Implement');
    expect(created.structuredContent).toMatchObject({ task, sessionId: `${serverId}~session-new` });
    expect(Value.Check(create.outputSchema, created.structuredContent)).toBe(true);
    expect(Value.Check(create.parameters, { ...params, overrides: [{ name: 'web', mode: 'shared', path: '/arbitrary' }] })).toBe(false);
    expect(Value.Check(create.parameters, { ...params, overrides: [{ name: 'web', mode: 'worktree' }] })).toBe(false);
  });
});

describe('pimote_touch_workspace', () => {
  it('runs source hooks without a session and makes provisioned workspaces discoverable immediately', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'manager-touch-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const workspacePath = join(root, 'api');
    const repos = new RepoIndex([]);
    repos.registerSource({
      id: 'virtual',
      list: async () => [{ kind: 'repo', path: workspacePath, name: 'api', branch: null, dirty: false, ahead: 0, behind: 0 }],
      async onWorkspaceOpen(path) {
        await mkdir(join(path, '.git'), { recursive: true });
      },
    });
    const workspaces = new WorkspaceRegistry(repos, join(root, 'store'), repos);
    const context = { ...makeContext(spyPorts()), repos, workspaces };
    const { api, toolDefs } = makeFakePi();
    await createManagerExtension(context)(api);

    expect(await workspaces.listLazy()).toMatchObject([{ path: workspacePath, missing: true }]);
    const { result } = await callThroughPi(toolNamed(toolDefs, 'pimote_touch_workspace'), { workspacePath });
    expect(result.structuredContent).toEqual({ workspacePath });
    expect(await workspaces.listLazy()).toMatchObject([{ path: workspacePath, missing: false }]);
    expect(context.sessions.openSession).not.toHaveBeenCalled();
  });

  it('allows hooks to leave a workspace virtual and reports hook failures', async () => {
    const ports = spyPorts();
    const workspacePath = '/w/virtual';
    ports.workspaces.list.mockResolvedValue([{ ...makeWorkspace(workspacePath), missing: true }]);
    const touch = toolNamed(register(ports), 'pimote_touch_workspace');
    expect((await touch.execute('touch', { workspacePath })).structuredContent).toEqual({ workspacePath });

    ports.repos.runOpenHooks.mockRejectedValueOnce(new Error('source unavailable'));
    const failure = await touch.execute('retry', { workspacePath });
    expect(failure.isError).toBe(true);
    expect(failure.structuredContent.error).toContain('source unavailable');
    expect(ports.sessions.openSession).not.toHaveBeenCalled();
  });

  it('rejects unknown paths and task checkouts before invoking hooks', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/api')]);
    ports.taskWorkspaces.paths = () => ['/tasks/api'];
    ports.taskWorkspaces.primaryFor = (path) => (path === '/tasks/api' ? '/w/api' : undefined);
    const touch = toolNamed(register(ports), 'pimote_touch_workspace');
    for (const workspacePath of ['/w', '/tasks/api']) {
      expect((await touch.execute('bad', { workspacePath })).isError).toBe(true);
    }
    expect(ports.repos.runOpenHooks).not.toHaveBeenCalled();
  });
});

describe('pimote_start_session', () => {
  function startTool(ports: ReturnType<typeof spyPorts>) {
    return toolNamed(register(ports), 'pimote_start_session');
  }

  it('opens a session in a known workspace and forwards the firstMessage', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);
    ports.sessions.openSession.mockResolvedValue('sess-42');

    const result = (await startTool(ports).execute('call-1', { workspacePath: '/w/alpha', firstMessage: ' fix the flaky test ' }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.openSession).toHaveBeenCalledWith('/w/alpha', 'fix the flaky test');
    expect(result.structuredContent).toEqual({ sessionId: 'sess-42', workspacePath: '/w/alpha', firstMessageSent: true });
  });

  it('starts a session in the explicit harness and dispatches the first message', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);
    ports.sessions.listHarnesses.mockReturnValue([
      { id: 'pi', label: 'Pi', default: true },
      { id: 'fixture', label: 'Fixture' },
    ]);

    const { isError, result } = await callThroughPi(startTool(ports), { workspacePath: '/w/alpha', firstMessage: ' Continue the review ', harnessId: 'fixture' });

    expect(isError).toBe(false);
    expect(ports.sessions.openSession).toHaveBeenCalledWith('/w/alpha', 'Continue the review', 'fixture');
    expect(result.structuredContent).toMatchObject({ sessionId: 'session-new', firstMessageSent: true });
  });

  it('uses the default harness without a first message or an explicit harness', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);
    ports.sessions.listHarnesses.mockReturnValue([
      { id: 'pi', label: 'Pi', default: true },
      { id: 'fixture', label: 'Fixture' },
    ]);
    ports.sessions.openSession.mockResolvedValue('sess-43');

    const result = (await startTool(ports).execute('call-1', { workspacePath: '/w/alpha' }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.openSession).toHaveBeenCalledWith('/w/alpha', undefined);
    expect(result.structuredContent.firstMessageSent).toBe(false);
  });

  it.each(['', '   '])('does not request first-message dispatch for blank text %j', async (firstMessage) => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);

    const result = (await startTool(ports).execute('c', { workspacePath: '/w/alpha', firstMessage }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.openSession).toHaveBeenCalledWith('/w/alpha', undefined);
    expect(result.structuredContent.firstMessageSent).toBe(false);
  });

  it('rejects an unknown workspace without opening a session', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);

    const result = (await startTool(ports).execute('call-1', { workspacePath: '/w/unknown' }, undefined, undefined, {})) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain('unknown workspace');
    expect(ports.sessions.openSession).not.toHaveBeenCalled();
  });
});

describe('Manager work queue', () => {
  async function queueFixture(serverId?: string) {
    const profiles = new UserProfiles(join(await spillDirPromise, `profiles-${crypto.randomUUID()}.json`));
    await profiles.load();
    const workspacePath = '/repo';
    for (const sessionId of ['saved', 'shared', 'draft']) {
      await profiles.link('Alice', { sessionId, workspacePath });
    }
    await profiles.link('Bob', { sessionId: 'shared', workspacePath });
    const rotation = new Rotation({
      profiles,
      teamName: () => 'Platform',
      facts: { get: (id) => (id === 'draft' ? undefined : { phase: id === 'saved' ? 'done' : 'waiting', revision: id, since: 1 }) },
      tasks: () => [],
      participants: (ids) => profiles.holders(new Set(ids)),
      emit: () => {},
      async scheduleFollowUp(user, source, path, message) {
        await profiles.linkFollowUp(user, { sessionId: 'next', workspacePath: path }, source, message);
        return 'next';
      },
      cleanup: {
        summary: async () => undefined,
        affected: async (_, action) => [action.sessionId],
        commit: async (_, action, admit) => {
          admit();
          await profiles.unlinkAll(action.sessionId, 'archive');
        },
      },
    });
    const context = { ...makeContext(spyPorts()), serverId };
    context.queue = {
      listUsers: () => profiles.summaries().map(({ name }) => ({ username: name, connected: true })),
      close: (user, id) => profiles.unlink(user, id),
      rotation,
    };
    context.sessions.getAllSessions = () => [{ sessionId: 'shared', name: 'Live', workspacePath, status: 'idle', needsAttention: false }];
    context.sessions.listDiskSessions = async () => [makeRecord({ id: 'saved', name: 'Saved' })];
    const { api, toolDefs } = makeFakePi();
    await createManagerExtension(context)(api);
    const call = async (name: string, args: Record<string, unknown>) => {
      const { result, isError } = await callThroughPi(toolNamed(toolDefs, `pimote_${name}`), args);
      return { structuredContent: result.structuredContent, isError };
    };
    const rows = async (username: string) => (await call('get_rotation', { username })).structuredContent.rows;
    return { call, rows, rotation, context };
  }

  it('reports unanswered Team mentions and moves answered boards behind ready work', async ({ onTestFinished }) => {
    const { rotation, rows } = await queueFixture();
    onTestFinished(() => rotation.dispose());
    const id = crypto.randomUUID();
    const sessionId = 'team-' + id;
    await rotation.mention('Alice', sessionId, 'team:' + id);
    expect(await rows('Alice')).toContainEqual(expect.objectContaining({ sessionId, name: 'Platform', phase: 'waiting', mentioned: true }));
    await rotation.messageSent('Alice', sessionId);
    expect((await rows('Alice')).at(-1)).toMatchObject({ sessionId, name: 'Platform', phase: 'active' });
    expect(await rows('Bob')).not.toContainEqual(expect.objectContaining({ sessionId }));
  });

  it('lets a Manager child park a session for the explicitly named user', async ({ onTestFinished }) => {
    const { context, rows, rotation } = await queueFixture();
    onTestFinished(() => rotation.dispose());
    const { api, toolDefs } = makeFakePi();
    await createManagerChildExtension(context)(api);
    const park = toolNamed(toolDefs, 'pimote_park_sessions');
    expect((await callThroughPi(park, { username: 'Bob', sessionIds: ['shared'] })).isError).toBe(false);
    expect(await rows('Bob')).toMatchObject([{ sessionId: 'shared', park: { kind: 'manual' } }]);
    expect((await rows('Alice')).find((row) => row.sessionId === 'shared')?.park).toBeUndefined();
  });

  it('binds interpreter queue actions to the caller even when a tool is invoked with another username', async ({ onTestFinished }) => {
    const { context, rows, rotation } = await queueFixture();
    onTestFinished(() => rotation.dispose());
    const { api, toolDefs } = makeFakePi();
    await createInterpreterExtension(context, 'Bob')(api);
    const call = (name: string, args: Record<string, unknown>) => callThroughPi(toolNamed(toolDefs, `pimote_${name}`), args);
    expect((await call('get_rotation', {})).result.structuredContent).toMatchObject({ username: 'Bob', rows: [{ sessionId: 'shared' }] });
    const park = toolNamed(toolDefs, 'pimote_park_sessions');
    expect(park.parameters.properties).not.toHaveProperty('username');
    await park.execute('call', { username: 'Alice', sessionIds: ['shared'] });
    expect(await rows('Bob')).toMatchObject([{ sessionId: 'shared', park: { kind: 'manual' } }]);
    expect((await rows('Alice')).find((row) => row.sessionId === 'shared')?.park).toBeUndefined();
    expect((await call('archive_sessions', { sessionIds: ['saved'] })).isError).toBe(true);
    expect(context.sessions.archiveSessions).not.toHaveBeenCalled();
    expect((await call('inspect_completion', { sessionId: 'saved' })).isError).toBe(true);
    expect((await call('accept_completion', { sessionId: 'saved', scope: 'session', reviewToken: 'token' })).isError).toBe(true);
    expect(context.completion?.inspect).not.toHaveBeenCalled();
    expect(context.completion?.accept).not.toHaveBeenCalled();
    expect((await call('close_sessions', { sessionIds: ['shared'] })).isError).toBe(false);
    expect(await rows('Bob')).toEqual([]);
    expect(await rows('Alice')).toContainEqual(expect.objectContaining({ sessionId: 'shared' }));
  });

  async function federatedQueue() {
    const local = await queueFixture(serverId);
    const origin = foreignId.split('~')[0];
    const remote = await queueFixture(origin);
    const dispose = () => {
      local.rotation.dispose();
      remote.rotation.dispose();
    };
    const { api, toolDefs } = makeFakePi();
    await createInterpreterExtension(local.context, 'Bob')(api);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const { result, isError } = await callThroughPi(toolNamed(toolDefs, `pimote_${name}`), args);
      expect(isError, JSON.stringify(result.structuredContent)).toBe(false);
      return result.structuredContent;
    };
    const visible = (id: string) => id !== 'draft' && remote.rotation.workRows('Alice').some((row) => row.sessionId === id);
    local.context.queue!.peers = {
      origins: () => [origin],
      request: async (_, command) => ({ success: true, data: await serveQueueAction(remote.context, 'Alice', command, visible) }),
      close: () => {},
    };
    return { local, remote, origin, toolDefs, call, dispose };
  }

  it('routes interpreter actions to the mapped profile and keeps same-named local sessions separate', async ({ onTestFinished }) => {
    const { local, remote, origin, toolDefs, call, dispose } = await federatedQueue();
    onTestFinished(dispose);
    const shared = `${origin}~shared`;
    const batch = { sessionIds: [shared] };
    expect((await call('get_rotation')).rows.map((row) => row.sessionId)).toEqual([foreignId, `${serverId}~shared`, shared]);
    expect(await local.rows('Bob')).toHaveLength(1);
    expect((await local.call('close_sessions', { ...batch, username: 'Alice' })).isError).toBe(true);
    const park = toolNamed(toolDefs, 'pimote_park_sessions');
    for (const dependency of [`${origin}~draft`, `${serverId}~shared`]) {
      expect((await callThroughPi(park, { ...batch, afterSessionIds: [dependency] })).isError).toBe(true);
    }
    await call('park_sessions', { ...batch, afterSessionIds: [foreignId] });
    await call('set_session_lock', { sessionId: shared, locked: true });
    expect((await call('get_rotation')).rows.at(-1)).toMatchObject({
      sessionId: shared,
      workspacePath: `/.pimote/${origin}/repo`,
      locked: true,
      park: { kind: 'sessions', sessionIds: [foreignId] },
    });
    await call('unpark_sessions', batch);
    expect((await remote.rows('Alice')).find((row) => row.sessionId === shared)?.park).toBeUndefined();
    const draft = await call('schedule_follow_up', { sessionId: shared, message: 'Review' });
    expect(draft.sessionId).toBe(`${origin}~next`);
    await call('close_sessions', { sessionIds: [draft.sessionId] });
    expect((await remote.rows('Alice')).some((row) => row.sessionId === draft.sessionId)).toBe(false);
    const { results } = await call('archive_sessions', batch);
    expect(results).toEqual([{ sessionId: shared, outcome: 'pending', archiveId: expect.stringMatching(`^${origin}~`) }]);
    expect((await call('get_rotation')).rows).toContainEqual(
      expect.objectContaining({ sessionId: shared, archive: expect.objectContaining({ id: results[0].archiveId, by: 'Alice' }) }),
    );
    expect(await local.rows('Bob')).toMatchObject([{ sessionId: `${serverId}~shared`, locked: false }]);
  });

  it('reviews and accepts completion on the origin using the original review token', async ({ onTestFinished }) => {
    const { local, remote, origin, call, dispose } = await federatedQueue();
    onTestFinished(dispose);
    remote.context.completion!.inspect = async (sessionId) => ({
      sessionId,
      workspacePath: '/repo',
      phase: 'done',
      since: 1,
      task: { id: 'work', name: 'Work', remaining: 1, allDone: true },
      options: [{ scope: 'task', reviewToken: 'review' }],
    });
    remote.context.completion!.accept = vi.fn(async ({ sessionId, scope }) => ({ sessionId, scope, archivedCount: 1, taskId: 'work' }));
    const review = await call('inspect_completion', { sessionId: foreignId });
    expect(review).toMatchObject({ sessionId: foreignId, workspacePath: `/.pimote/${origin}/repo`, task: { id: `${origin}~work` } });
    expect(await call('accept_completion', { sessionId: foreignId, ...review.options[0] })).toMatchObject({ sessionId: foreignId, taskId: `${origin}~work` });
    expect(remote.context.completion!.accept).toHaveBeenCalledWith({ sessionId: 'saved', scope: 'task', reviewToken: 'review' });
    expect(local.context.completion!.accept).not.toHaveBeenCalled();
  });

  it('rejects non-native commands and hides private park dependencies on the origin', async ({ onTestFinished }) => {
    const { context, rotation } = await queueFixture(serverId);
    onTestFinished(() => rotation.dispose());
    const serve = (action: Record<string, unknown>) => serveQueueAction(context, 'Alice', { type: 'queue_action', ...action }, (id) => id === 'saved');
    await rotation.action('Alice', { op: 'park', sessionId: 'saved', park: { kind: 'sessions', sessionIds: ['draft'] } });
    expect(await serve({ action: 'rotation' })).toMatchObject({ rows: [{ sessionId: 'saved', park: { kind: 'manual' } }] });
    for (const command of [
      { action: 'close', sessionId: `${serverId}~saved` },
      { action: 'close', sessionId: 'saved', username: 'Bob' },
      { action: 'lock', sessionId: 'saved', locked: 'false' },
      { action: 'unarchive', sessionId: 'saved' },
      { action: 'inspect', sessionId: 'draft' },
      { action: 'accept', sessionId: 'draft', scope: 'session', reviewToken: 'review' },
    ]) {
      await expect(serve(command)).rejects.toThrow();
    }
    expect(context.completion!.inspect).not.toHaveBeenCalled();
    expect(context.completion!.accept).not.toHaveBeenCalled();
  });

  it('resolves parked dependencies locally and publishes the same IDs in rotation and mutation results', async ({ onTestFinished }) => {
    const { call, rows, rotation } = await queueFixture(serverId);
    onTestFinished(() => rotation.dispose());
    const username = 'Alice';
    const saved = `${serverId}~saved`;
    const shared = `${serverId}~shared`;
    const batch = { username, sessionIds: [shared, 'shared'] };
    expect((await call('park_sessions', { ...batch, afterSessionIds: [foreignId] })).isError).toBe(true);
    expect((await call('close_sessions', { username, sessionIds: [shared, foreignId] })).isError).toBe(true);
    const parked = await call('park_sessions', { ...batch, afterSessionIds: [saved] });
    expect(parked.structuredContent.results).toEqual([{ sessionId: shared, outcome: 'parked' }]);
    expect((await rotation.snapshot(username)).rows.find((row) => row.sessionId === 'shared')?.park).toEqual({ kind: 'sessions', sessionIds: ['saved'] });
    expect((await rows(username)).at(-1)).toMatchObject({ sessionId: shared, name: 'Live', park: { kind: 'sessions', sessionIds: [saved] } });
    const draft = await call('schedule_follow_up', { username, sessionId: saved, message: 'Check' });
    expect(draft.structuredContent.sessionId).toBe(`${serverId}~next`);
  });

  it('manages one user’s queue including drafts, reaped records, and shared sessions', async () => {
    const { call, rows, rotation } = await queueFixture();
    const alice = { username: 'Alice' };
    const shared = { ...alice, sessionIds: ['shared'] };
    expect((await call('list_users', {})).structuredContent.users).toEqual([
      { username: 'Alice', connected: true },
      { username: 'Bob', connected: true },
    ]);
    expect((await call('get_rotation', { username: 'Nobody' })).isError).toBe(true);
    expect(await rows('Alice')).toMatchObject([
      { sessionId: 'saved', phase: 'done', name: 'Saved' },
      { sessionId: 'shared', phase: 'waiting', name: 'Live' },
      { sessionId: 'draft', phase: 'draft' },
    ]);
    await call('set_session_lock', { ...alice, sessionId: 'shared', locked: true });
    await call('park_sessions', { ...shared, afterSessionIds: ['saved'] });
    expect((await rows('Alice')).at(-1)).toMatchObject({ sessionId: 'shared', locked: true, park: { kind: 'sessions', sessionIds: ['saved'] } });
    expect(await rows('Bob')).toMatchObject([{ sessionId: 'shared', locked: false }]);
    expect((await rows('Bob'))[0].park).toBeUndefined();
    const next = await call('schedule_follow_up', { ...alice, sessionId: 'saved', message: 'Run review' });
    expect(await rows('Alice')).toContainEqual(expect.objectContaining({ sessionId: next.structuredContent.sessionId, followUp: 'Run review' }));
    await call('unpark_sessions', { ...alice, sessionIds: [next.structuredContent.sessionId] });
    expect((await rotation.snapshot('Alice')).rows.some((row) => !!row.followUp)).toBe(false);
    await call('close_sessions', shared);
    expect(await rows('Alice')).not.toContainEqual(expect.objectContaining({ sessionId: 'shared' }));
    expect(await rows('Bob')).toMatchObject([{ sessionId: 'shared' }]);
    rotation.dispose();
  });

  it('archives from a named queue only, reporting a shared countdown as pending until peers respond', async () => {
    const { call, rows, rotation } = await queueFixture();
    const result = await call('archive_sessions', { username: 'Alice', sessionIds: ['saved', 'shared', 'not-in-queue'] });
    expect(result.structuredContent.results).toMatchObject([
      { sessionId: 'saved', outcome: 'archived' },
      { sessionId: 'shared', outcome: 'pending' },
      { sessionId: 'not-in-queue', outcome: 'error' },
    ]);
    const id = result.structuredContent.results[1].archiveId;
    expect(await rows('Bob')).toMatchObject([{ sessionId: 'shared', archive: { id, by: 'Alice' } }]);
    await rotation.action('Bob', { op: 'control', action: 'cancel', id });
    expect((await rows('Bob'))[0].archive).toBeUndefined();
    rotation.dispose();
  });
});

describe('pimote_archive_sessions', () => {
  it('routes the ids through the session port and surfaces per-id outcomes', async () => {
    const ports = spyPorts();
    ports.sessions.archiveSessions.mockResolvedValue([
      { sessionId: 's1', outcome: 'archived' },
      { sessionId: 's2', outcome: 'not_found' },
      { sessionId: 's3', outcome: 'open_slot_evicted' },
    ]);

    const result = (await toolNamed(register(ports), 'pimote_archive_sessions').execute('call-1', { sessionIds: ['s1', 's2', 's3'] }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.archiveSessions).toHaveBeenCalledWith(['s1', 's2', 's3']);
    expect(result.structuredContent.results).toEqual([
      { sessionId: 's1', outcome: 'archived' },
      { sessionId: 's2', outcome: 'not_found' },
      { sessionId: 's3', outcome: 'open_slot_evicted' },
    ]);
  });

  it('rejects an empty id list before calling the session port', async () => {
    const ports = spyPorts();
    const tool = toolNamed(register(ports), 'pimote_archive_sessions');
    expect(Value.Check(tool.parameters, { sessionIds: [] })).toBe(false);

    const result = (await tool.execute('call-1', { sessionIds: [] }, undefined, undefined, {})) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain('one or more session identifiers');
    expect(ports.sessions.archiveSessions).not.toHaveBeenCalled();
  });
});

describe('pimote_resume_session', () => {
  it('resumes an existing id through the session port without inventing a new id', async () => {
    const ports = spyPorts();
    ports.sessions.resumeSession.mockResolvedValue({ sessionId: 's1', workspacePath: '/w/alpha', outcome: 'resumed' });

    const result = (await toolNamed(register(ports), 'pimote_resume_session').execute('call-1', { sessionId: 's1' }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.resumeSession).toHaveBeenCalledWith('s1');
    expect(result.structuredContent).toEqual({ sessionId: 's1', workspacePath: '/w/alpha', outcome: 'resumed' });
  });

  it('surfaces already-open and missing outcomes without creating a session', async () => {
    const ports = spyPorts();
    const tool = toolNamed(register(ports), 'pimote_resume_session');
    ports.sessions.resumeSession.mockResolvedValueOnce({ sessionId: 's1', workspacePath: '/w/alpha', outcome: 'already_open' });
    ports.sessions.resumeSession.mockResolvedValueOnce({ sessionId: 'ghost', outcome: 'not_found' });

    const open = (await tool.execute('call-1', { sessionId: 's1' }, undefined, undefined, {})) as ToolResult;
    const missing = (await tool.execute('call-2', { sessionId: 'ghost' }, undefined, undefined, {})) as ToolResult;

    expect(open.structuredContent.outcome).toBe('already_open');
    expect(missing.structuredContent).toEqual({ sessionId: 'ghost', outcome: 'not_found' });
    expect(ports.sessions.openSession).not.toHaveBeenCalled();
  });
});

describe('pimote_create_workspace', () => {
  it.each([
    { kind: 'repository' },
    { kind: 'repository', description: '', memberPaths: [] },
    { kind: 'agent', description: 'helpful agent' },
    { kind: 'agent', description: 'helpful agent', memberPaths: [] },
    { kind: 'hub', memberPaths: ['/w/api'] },
  ])('accepts valid creation arguments %j', (params) => {
    const schema = toolNamed(register(spyPorts()), 'pimote_create_workspace').parameters;
    expect(schema.type).toBe('object');
    expect(Value.Check(schema, { name: 'new-workspace', parentPath: '/tmp', ...params })).toBe(true);
  });

  it('keeps per-kind requirements out of the exposed schema', () => {
    const toolDefs = register(spyPorts());
    const schema = toolNamed(toolDefs, 'pimote_create_workspace').parameters;
    const serialized = JSON.stringify(schema);

    expect(schema).not.toHaveProperty('allOf');
    expect(serialized).not.toMatch(/"(?:if|then|else)"\s*:/);
    expect(schema.properties.kind.enum).toEqual(['repository', 'agent', 'hub']);
    expect(schema.properties.memberPaths).not.toHaveProperty('minItems');
    expect(schema.properties.description).not.toHaveProperty('pattern');
    expect(schema.required).toEqual(['kind', 'name', 'parentPath']);
    expect(toolNamed(toolDefs, 'pimote_find_workspaces').parameters.properties.nature.enum).toEqual(['code', 'agent']);
    expect(Value.Check(schema, { kind: 'agent', name: 'new-workspace', parentPath: '/tmp' })).toBe(true);
    expect(Value.Check(schema, { kind: 'hub', name: 'new-workspace', parentPath: '/tmp' })).toBe(true);
  });

  it('rejects requests to create legacy worktree hubs', () => {
    const schema = toolNamed(register(spyPorts()), 'pimote_create_workspace').parameters;
    expect(Value.Check(schema, { kind: 'hub', name: 'h', parentPath: '/tmp', memberPaths: ['/w/api'], memberRepresentation: 'worktree' })).toBe(false);
  });

  /** Sandbox with a real scan root so parentPath resolution runs for real. */
  async function makeSandbox() {
    const root = await mkdtemp(join(tmpdir(), 'create-workspace-'));
    const ports = spyPorts();
    const toolDefs = register(ports, [root]);
    return {
      root,
      ports,
      run: (params: Record<string, unknown>) => toolNamed(toolDefs, 'pimote_create_workspace').execute('c', params, undefined, undefined, {}) as Promise<ToolResult>,
      cleanup: () => rm(root, { recursive: true, force: true }),
    };
  }

  it('routes kind code through the creators seam, then invalidates and broadcasts', async () => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({ kind: 'repository', name: 'app', parentPath: sandbox.root, body: 'vision text' });

      expect(result.isError ?? false).toBe(false);
      expect(sandbox.ports.creators.create).toHaveBeenCalledWith({ root: sandbox.root, name: 'app', body: 'vision text' });
      expect(result.structuredContent.workspacePath).toBe('/w/created');
      expect(sandbox.ports.repos.invalidateListing).toHaveBeenCalledTimes(1);
      expect(sandbox.ports.notifyWorkspacesChanged).toHaveBeenCalledWith(['/w/created']);
    } finally {
      await sandbox.cleanup();
    }
  });

  it('appends the nesting hint when the creators seam reports a collision', async () => {
    const sandbox = await makeSandbox();
    try {
      sandbox.ports.creators.create.mockRejectedValue(new Error('Directory already exists: /w/app'));

      const result = await sandbox.run({ kind: 'repository', name: 'app', parentPath: sandbox.root });

      expect(result.isError).toBe(true);
      expect(result.structuredContent.error).toContain('Directory already exists');
      expect(result.structuredContent.error).toContain('leaves');
    } finally {
      await sandbox.cleanup();
    }
  });

  it('routes hub through the registry; the registry owns invalidation and broadcast', async () => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({ kind: 'hub', name: 'platform', parentPath: sandbox.root, memberPaths: ['/w/api', '/w/web'], body: 'hub vision' });

      expect(result.isError ?? false).toBe(false);
      expect(sandbox.ports.workspaces.createHub).toHaveBeenCalledWith({ name: 'platform', root: sandbox.root, memberPaths: ['/w/api', '/w/web'], body: 'hub vision' });
      expect(result.structuredContent.workspacePath).toBe('/w/hub');
      // The registry owns both effects; the tool adds neither.
      expect(sandbox.ports.repos.invalidateListing).not.toHaveBeenCalled();
      expect(sandbox.ports.notifyWorkspacesChanged).not.toHaveBeenCalled();
    } finally {
      await sandbox.cleanup();
    }
  });

  it('rejects attempts to mix Agent instructions and hub membership', async () => {
    const sandbox = await makeSandbox();
    try {
      for (const kind of ['team', 'agent', 'hub']) {
        const result = await sandbox.run({ kind, name: 'crew', parentPath: sandbox.root, description: 'crew lead', prompt: 'Coordinate.', memberPaths: ['/w/ada'] });
        expect(result.isError).toBe(true);
      }
      expect(sandbox.ports.workspaces.createHub).not.toHaveBeenCalled();
      expect(sandbox.ports.notifyWorkspacesChanged).not.toHaveBeenCalled();
    } finally {
      await sandbox.cleanup();
    }
  });

  it('rejects hubs without members and Agents without description, before any port call', async () => {
    const sandbox = await makeSandbox();
    try {
      const noMembers = await sandbox.run({ kind: 'hub', name: 'h', parentPath: sandbox.root });
      const emptyMembers = await sandbox.run({ kind: 'hub', name: 'eh', parentPath: sandbox.root, memberPaths: [] });
      const noDescription = await sandbox.run({ kind: 'agent', name: 'p', parentPath: sandbox.root });
      const blankDescription = await sandbox.run({ kind: 'agent', name: 'bp', parentPath: sandbox.root, description: ' \n\t ' });

      for (const result of [noMembers, emptyMembers, noDescription, blankDescription]) {
        expect(result.isError).toBe(true);
      }
      expect(noMembers.structuredContent.error).toContain('memberPaths is required');
      expect(emptyMembers.structuredContent.error).toContain('memberPaths is required');
      expect(noDescription.structuredContent.error).toContain('description is required');
      expect(blankDescription.structuredContent.error).toContain('description is required');
      expect(sandbox.ports.workspaces.createHub).not.toHaveBeenCalled();
      expect(sandbox.ports.creators.create).not.toHaveBeenCalled();
    } finally {
      await sandbox.cleanup();
    }
  });

  it('rejects an invalid name and a parentPath outside every scan root', async () => {
    const sandbox = await makeSandbox();
    const outside = await mkdtemp(join(tmpdir(), 'create-outside-'));
    try {
      const badName = await sandbox.run({ kind: 'repository', name: '../escape', parentPath: sandbox.root });
      const badParent = await sandbox.run({ kind: 'repository', name: 'app', parentPath: outside });

      expect(badName.isError).toBe(true);
      expect(badName.structuredContent.error).toContain('invalid name');
      expect(badParent.isError).toBe(true);
      expect(badParent.structuredContent.error).toContain('not under any scan root');
    } finally {
      await sandbox.cleanup();
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('surfaces hub creation errors with the member hint', async () => {
    const sandbox = await makeSandbox();
    try {
      sandbox.ports.workspaces.createHub.mockRejectedValue(new Error('Unknown workspace: /w/ghost'));

      const result = await sandbox.run({ kind: 'hub', name: 'h', parentPath: sandbox.root, memberPaths: ['/w/ghost'] });

      expect(result.isError).toBe(true);
      expect(result.structuredContent.error).toContain('Unknown workspace: /w/ghost');
      expect(result.structuredContent.error).toContain('pimote_find_workspaces');
    } finally {
      await sandbox.cleanup();
    }
  });
});

describe('pimote_update_workspace', () => {
  it('applies a curation patch through the registry', async () => {
    const ports = spyPorts();
    const result = (await toolNamed(register(ports), 'pimote_update_workspace').execute(
      'c',
      { workspacePath: '/w/app', favorite: true, addTags: ['work'] },
      undefined,
      undefined,
      {},
    )) as ToolResult;

    expect(ports.workspaces.update).toHaveBeenCalledWith({ workspacePath: '/w/app', favorite: true, addTags: ['work'] });
    expect(result.structuredContent).toEqual({ workspacePath: '/w/app' });
  });

  it('restores an archived workspace with archived: false', async () => {
    const ports = spyPorts();
    await toolNamed(register(ports), 'pimote_update_workspace').execute('c', { workspacePath: '/w/app', archived: false }, undefined, undefined, {});

    expect(ports.workspaces.update).toHaveBeenCalledWith({ workspacePath: '/w/app', archived: false });
  });

  it('preserves false curation flags and omits empty tag edits', async () => {
    const ports = spyPorts();
    const result = (await toolNamed(register(ports), 'pimote_update_workspace').execute(
      'c',
      { workspacePath: '/w/app', favorite: false, archived: false, addTags: [], removeTags: [] },
      undefined,
      undefined,
      {},
    )) as ToolResult;

    expect(ports.workspaces.update).toHaveBeenCalledWith({ workspacePath: '/w/app', favorite: false, archived: false });
    expect(result.structuredContent).toEqual({ workspacePath: '/w/app' });
  });

  it('rejects empty tag arrays without any curation flags', async () => {
    const ports = spyPorts();
    const result = (await toolNamed(register(ports), 'pimote_update_workspace').execute(
      'c',
      { workspacePath: '/w/app', addTags: [], removeTags: [] },
      undefined,
      undefined,
      {},
    )) as ToolResult;

    expect(result.isError).toBe(true);
    expect(ports.workspaces.update).not.toHaveBeenCalled();
  });

  it('rejects an empty patch and surfaces registry validation errors', async () => {
    const ports = spyPorts();
    const tool = toolNamed(register(ports), 'pimote_update_workspace');

    const empty = (await tool.execute('c', { workspacePath: '/w/app' }, undefined, undefined, {})) as ToolResult;
    expect(empty.isError).toBe(true);
    expect(empty.structuredContent.error).toContain('nothing to update');

    ports.workspaces.update.mockRejectedValue(new Error('Unknown workspace: /w/ghost'));
    const unknown = (await tool.execute('c', { workspacePath: '/w/ghost', favorite: true }, undefined, undefined, {})) as ToolResult;
    expect(unknown.isError).toBe(true);
    expect(unknown.structuredContent.error).toContain('use pimote_find_workspaces');
  });
});

describe('pimote_update_hub_members', () => {
  it('runs removals before additions and reports one outcome per member', async () => {
    const ports = spyPorts();
    const calls: Array<string> = [];
    ports.workspaces.removeMember.mockImplementation(async (_hub: string, member: string) => {
      calls.push(`remove:${member}`);
    });
    ports.workspaces.addMember.mockImplementation(async (_hub: string, member: string) => {
      calls.push(`add:${member}`);
      if (member === '/w/ghost') {
        throw new Error('Unknown workspace: /w/ghost');
      }
    });

    const result = (await toolNamed(register(ports), 'pimote_update_hub_members').execute(
      'c',
      { hubPath: '/w/hub', add: ['/w/api', '/w/ghost'], remove: ['/w/old'] },
      undefined,
      undefined,
      {},
    )) as ToolResult;

    expect(result.isError).toBe(true);
    // Removals first, then additions — a same-name swap works in one call.
    expect(calls).toEqual(['remove:/w/old', 'add:/w/api', 'add:/w/ghost']);
    expect(result.structuredContent.results).toEqual([
      { memberPath: '/w/old', action: 'remove', outcome: 'removed' },
      { memberPath: '/w/api', action: 'add', outcome: 'added' },
      { memberPath: '/w/ghost', action: 'add', outcome: 'error', error: 'Unknown workspace: /w/ghost' },
    ]);
  });

  it.each([{}, { add: [] }, { remove: [] }, { add: [], remove: [] }])('rejects an omitted or empty membership batch %j', async (batch) => {
    const ports = spyPorts();
    const result = (await toolNamed(register(ports), 'pimote_update_hub_members').execute('c', { hubPath: '/w/hub', ...batch }, undefined, undefined, {})) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain('nothing to update');
    expect(ports.workspaces.addMember).not.toHaveBeenCalled();
    expect(ports.workspaces.removeMember).not.toHaveBeenCalled();
  });
});

describe('pimote_disband_hub', () => {
  it('returns the removed worktree paths from the registry', async () => {
    const ports = spyPorts();
    ports.workspaces.disbandHub.mockResolvedValue({ removedWorktreePaths: ['/w/hub/api', '/w/hub/web'] });
    const tool = toolNamed(register(ports), 'pimote_disband_hub');

    expect(Value.Check(tool.parameters, { hubPath: '/w/hub' })).toBe(true);
    const result = (await tool.execute('c', { hubPath: '/w/hub' }, undefined, undefined, {})) as ToolResult;

    expect(ports.workspaces.disbandHub).toHaveBeenCalledWith('/w/hub');
    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent).toMatchObject({ removedWorktreePaths: ['/w/hub/api', '/w/hub/web'] });
  });

  it.each([
    'Hub is not a worktree hub: /w/hub',
    'Hub is busy: /w/hub/api',
    'Worktree has uncommitted changes: /w/hub/api',
    'Detached HEAD is not reachable from a branch: /w/hub/api',
  ])('surfaces the registry guard error: %s', async (message) => {
    const ports = spyPorts();
    ports.workspaces.disbandHub.mockRejectedValue(new Error(message));
    const result = (await toolNamed(register(ports), 'pimote_disband_hub').execute('c', { hubPath: '/w/hub' }, undefined, undefined, {})) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain(message);
  });
});

describe('list tool spill guard', () => {
  async function executeWorkspaces(ports: ReturnType<typeof spyPorts>, params: Record<string, unknown> = {}) {
    return (await toolNamed(register(ports), 'pimote_find_workspaces').execute('c', params, undefined, undefined, {})) as ToolResult;
  }

  function bulkWorkspaces(count: number, tagLength = 500): Array<WorkspaceInfo> {
    return Array.from({ length: count }, (_, i) => ({ ...makeWorkspace(`/w/bulk-${i}`), tags: ['x'.repeat(tagLength)] }));
  }

  it('keeps small results fully inline with no spill pointer', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);

    const result = await executeWorkspaces(ports);

    expect(result.structuredContent.workspaces).toHaveLength(1);
    // Under budget: no spill pointer on the model view; details still reports the row counts.
    expect(JSON.parse(result.content[0].text).spill).toBeUndefined();
    expect(result.details).toEqual({ totalRows: 1, inlineRows: 1 });
    expect(Value.Check(toolNamed(register(ports), 'pimote_find_workspaces').outputSchema, result.structuredContent)).toBe(true);
  });

  it('spills rows past the inline budget: inline prefix, complete JSONL, path and jq hint in the payload', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue(bulkWorkspaces(30));

    const result = await executeWorkspaces(ports);

    // Codemode channel carries every row; the guard bounds only the model view.
    expect(result.structuredContent.workspaces).toHaveLength(30);
    const view = JSON.parse(result.content[0].text) as { workspaces: Array<WorkspaceInfo>; spill?: { file: string; rows: number; hint: string } };
    const inline = view.workspaces;
    expect(inline.length).toBeGreaterThanOrEqual(1);
    expect(inline.length).toBeLessThan(30);
    const spill = view.spill!;
    expect(spill.file).toContain('pimote_find_workspaces');
    expect(spill.rows).toBe(30);
    expect(spill.hint).toContain('jq');
    expect(spill.hint).toContain(spill.file);
    const contents = await readFile(spill.file, 'utf8');
    expect(spill).toHaveProperty('bytes', Buffer.byteLength(contents));
    const lines = contents.trim().split('\n');
    expect(lines).toHaveLength(spill.rows);
    expect(lines.map((line) => JSON.parse(line))).toEqual(result.structuredContent.workspaces);
    // details carries the truncation metadata, never a row copy.
    expect(result.details).toEqual({ totalRows: 30, inlineRows: inline.length, spill: { file: spill.file, rows: spill.rows } });
    expect(Value.Check(toolNamed(register(ports), 'pimote_find_workspaces').outputSchema, result.structuredContent)).toBe(true);
  });

  it('uses the same public IDs for live matches, structured results and spilled session rows', async () => {
    const ports = { ...spyPorts(), serverId };
    ports.sessions.getAllSessions.mockReturnValue([{ sessionId: 's0', workspacePath: '/w/alpha', status: 'working', needsAttention: false }]);
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);
    ports.sessions.listDiskSessions.mockResolvedValue(Array.from({ length: 60 }, (_, i) => makeRecord({ id: `s${i}`, firstMessage: 'x'.repeat(300) })));

    const result = (await toolNamed(register(ports), 'pimote_find_sessions').execute('c', {}, undefined, undefined, {})) as ToolResult;

    expect(result.structuredContent.sessions).toHaveLength(60);
    const view = JSON.parse(result.content[0].text) as { sessions: Array<unknown>; spill?: { file: string; rows: number } };
    expect(view.sessions.length).toBeLessThan(60);
    expect(view.sessions).toEqual(result.structuredContent.sessions.slice(0, view.sessions.length));
    expect(result.structuredContent.sessions).toContainEqual(expect.objectContaining({ id: `${serverId}~s0`, open: true, status: 'working' }));
    expect(result.structuredContent.sessions.map(({ id }: { id: string }) => id)).toEqual(expect.arrayContaining(Array.from({ length: 60 }, (_, i) => `${serverId}~s${i}`)));
    expect(view.spill!.rows).toBe(60);
    const lines = (await readFile(view.spill!.file, 'utf8')).trim().split('\n');
    expect(lines.map((line) => JSON.parse(line))).toEqual(result.structuredContent.sessions);
    expect(result.details).toEqual({ totalRows: 60, inlineRows: view.sessions.length, spill: { file: view.spill!.file, rows: view.spill!.rows } });
  });

  it.each([
    ['pimote_find_workspaces', 'workspaces'],
    ['pimote_find_sessions', 'sessions'],
  ])('keeps spill failure warnings out of the full structured payload for %s', async (name, rowsKey) => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha'), makeWorkspace('/w/beta')]);
    ports.sessions.listDiskSessions.mockImplementation(async (workspacePath) => [makeRecord({ id: workspacePath })]);
    const warning = 'Remaining rows could not be saved.';
    const spill = vi.spyOn(spillModule, 'spillRows').mockImplementationOnce(async (_tool, rows) => ({ rows: rows.slice(0, 1), warning }));
    try {
      const tool = toolNamed(register(ports), name);
      const result = (await tool.execute('c', {}, undefined, undefined, {})) as ToolResult;
      const view = JSON.parse(result.content[0].text);

      expect(result.isError ?? false).toBe(false);
      expect(result.structuredContent[rowsKey]).toHaveLength(2);
      expect(result.structuredContent).not.toHaveProperty('warning');
      expect(result.structuredContent).not.toHaveProperty('spill');
      expect(view[rowsKey]).toHaveLength(1);
      expect(view.warning).toBe(warning);
      expect(view.spill).toBeUndefined();
      expect(result.details).toEqual({ totalRows: 2, inlineRows: 1, warning });
      expect(Value.Check(tool.outputSchema, view)).toBe(true);
    } finally {
      spill.mockRestore();
    }
  });

  it('bounds even a single oversized row while preserving the full result', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue(bulkWorkspaces(1, 20_000));

    const result = await executeWorkspaces(ports);

    expect(result.structuredContent.workspaces).toHaveLength(1);
    const view = JSON.parse(result.content[0].text);
    expect(view.workspaces).toEqual([]);
    expect(JSON.parse(await readFile(view.spill.file, 'utf8'))).toEqual(result.structuredContent.workspaces[0]);
    expect(result.details).toMatchObject({ totalRows: 1, inlineRows: 0 });
  });
});

describe('list tool interruption', () => {
  it('does not start a mutation after the caller cancels', async () => {
    const ports = spyPorts();
    const tools = register(ports);
    const cancelled = AbortSignal.abort();
    await expect(toolNamed(tools, 'pimote_archive_sessions').execute('c', { sessionIds: ['s1'] }, cancelled)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(toolNamed(tools, 'pimote_update_workspace').execute('c', { workspacePath: '/w/a', archived: true }, cancelled)).rejects.toMatchObject({ name: 'AbortError' });
    expect(ports.sessions.archiveSessions).not.toHaveBeenCalled();
    expect(ports.workspaces.update).not.toHaveBeenCalled();
  });

  it('threads the tool signal into the workspace listing port', async () => {
    const ports = spyPorts();
    const controller = new AbortController();

    await toolNamed(register(ports), 'pimote_find_workspaces').execute('c', {}, controller.signal, undefined, {});

    expect(ports.workspaces.list).toHaveBeenCalledWith(controller.signal);
  });

  it('threads the tool signal into the per-workspace session reads', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);
    const controller = new AbortController();

    await toolNamed(register(ports), 'pimote_find_sessions').execute('c', {}, controller.signal, undefined, {});

    expect(ports.sessions.listDiskSessions).toHaveBeenCalledWith('/w/alpha', controller.signal);
  });

  it('rejects before touching the ports when the signal is already aborted', async () => {
    const ports = spyPorts();
    const controller = new AbortController();
    controller.abort();

    const run = toolNamed(register(ports), 'pimote_find_workspaces').execute('c', {}, controller.signal, undefined, {});

    await expect(run).rejects.toThrow();
    expect(ports.workspaces.list).not.toHaveBeenCalled();
  });

  it('rejects promptly when the signal aborts mid-fill; the shared fill still completes', async () => {
    const ports = spyPorts();
    ports.workspaces.list.mockResolvedValue([makeWorkspace('/w/alpha')]);
    ports.sessions.listDiskSessions.mockImplementation(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      return [makeRecord({ id: 's1' })];
    });
    const controller = new AbortController();
    const run = toolNamed(register(ports), 'pimote_find_sessions').execute('c', {}, controller.signal, undefined, {});
    controller.abort();

    // The shared fill runs to completion, but the caller rejects instead of
    // consuming its result.
    await expect(run).rejects.toThrow();
  });
});
