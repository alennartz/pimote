import { describe, it, expect, vi, afterAll } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Value } from 'typebox/value';
import type { FolderInfo } from '../../../shared/dist/index.js';
import { createManagerExtension } from './extension.js';
import * as spillModule from './spill.js';
import type { DiskSessionRecord, ManagerSessionSummary, ManagerToolContext, SessionResumeOutcome } from './types.js';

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
function makeFakePi(): { toolDefs: Array<any>; api: any } {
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

const MANAGER_TOOL_NAMES = [
  'pimote_find_folders',
  'pimote_find_sessions',
  'pimote_start_session',
  'pimote_resume_session',
  'pimote_archive_sessions',
  'pimote_create_folder',
  'pimote_update_folder',
  'pimote_update_hub_members',
  'pimote_disband_hub',
  'pimote_set_theme',
  'pimote_theme_demo',
];

function spyPorts() {
  return {
    sessions: {
      getAllSessions: vi.fn(() => [] as Array<ManagerSessionSummary>),
      listDiskSessions: vi.fn(async (_folderPath: string) => [] as Array<DiskSessionRecord>),
      openSession: vi.fn(async (_folderPath: string, _firstMessage?: string) => 'session-new'),
      archiveSessions: vi.fn(async (_sessionIds: Array<string>) => []),
      resumeSession: vi.fn(async (sessionId: string): Promise<SessionResumeOutcome> => ({ sessionId, outcome: 'not_found' })),
    },
    folders: {
      list: vi.fn(async () => [] as Array<FolderInfo>),
      update: vi.fn(async () => undefined),
      createHub: vi.fn(async () => ({ path: '/w/hub' }) as FolderInfo),
      addMember: vi.fn(async () => undefined),
      removeMember: vi.fn(async () => undefined),
      disbandHub: vi.fn(async (_hubPath: string) => ({ removedWorktreePaths: [] as Array<string> })),
    },
    repos: { invalidateListing: vi.fn() },
    creators: { create: vi.fn(async () => ({ folderPath: '/w/created' })) },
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
      prepareDemo: vi.fn(async () => ({ folderPath: '/tmp/theme-demo', title: 'Theme demo', themeIds: [], diagnostics: [] })),
    },
    notifyFoldersChanged: vi.fn(),
  };
}

function makeContext(ports: ReturnType<typeof spyPorts>, roots: Array<string> = ['/tmp']): ManagerToolContext {
  return { ...ports, config: { roots, managerRoot: '/srv/manager-home', idleTimeout: 1000, bufferSize: 10, port: 3000 } };
}

function makeFolder(path: string): FolderInfo {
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

function makePersonaFolder(path: string): FolderInfo {
  return { ...makeFolder(path), nature: 'persona', persona: { name: 'Ada', description: 'helpful agent' } };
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
    const folders = toolNamed(toolDefs, 'pimote_find_folders').parameters.properties.includeArchived;
    const sessions = toolNamed(toolDefs, 'pimote_find_sessions').parameters.properties;

    expect(folders.description).toContain('default false');
    expect(folders).not.toHaveProperty('default');
    expect(sessions.open.description).toContain('default false');
    expect(sessions.open).not.toHaveProperty('default');
    expect(sessions.includeArchived.description).toContain('default false');
    expect(sessions.includeArchived).not.toHaveProperty('default');
  });

  it('exposes every direct manager tool with a concise planner cue and named routing rules', () => {
    for (const tool of register(spyPorts()).filter((candidate) => candidate.exposure === 'direct')) {
      expect(tool.exposure).toBe('direct');
      expect(tool.promptSnippet).not.toMatch(/[\r\n]/);
      expect(tool.promptSnippet).not.toContain(tool.name);
      const words = tool.promptSnippet.trim().split(/\s+/);
      expect(words.length).toBeGreaterThanOrEqual(5);
      expect(words.length).toBeLessThanOrEqual(15);
      for (const rule of tool.promptGuidelines ?? []) {
        expect(rule).toMatch(/^(For|When|Before|After|If)\b/);
        expect(rule).toMatch(/\bpimote_\w+\b/);
        expect(rule).not.toMatch(/\b(?:folderPath|includeArchived|limit)\b|\b(?:open|fresh):/);
      }
    }
  });

  it.each(['pimote_find_folders', 'pimote_find_sessions'])('keeps removed arguments absent from %s', (name) => {
    const schema = toolNamed(register(spyPorts()), name).parameters;
    expect(schema.properties).not.toHaveProperty('fresh');
    expect(schema.properties).not.toHaveProperty('limit');
  });

  it.each([
    ['pimote_find_folders', 'folders'],
    ['pimote_find_sessions', 'sessions'],
  ])('declares byte-sized spill pointers on %s', (name, rowsKey) => {
    const schema = toolNamed(register(spyPorts()), name).outputSchema;
    const spill = { file: '/tmp/rows.jsonl', rows: 1, bytes: 10, hint: 'Search with jq.' };
    expect(Value.Check(schema, { [rowsKey]: [], spill })).toBe(true);
    expect(Value.Check(schema, { [rowsKey]: [], spill: { ...spill, bytes: -1 } })).toBe(false);
  });

  it('routes each listing tool through the injected context ports', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);
    const toolDefs = register(ports);

    await toolNamed(toolDefs, 'pimote_find_folders').execute('c', {}, undefined, undefined, {});
    expect(ports.folders.list).toHaveBeenCalledTimes(1);

    await toolNamed(toolDefs, 'pimote_find_sessions').execute('c', {}, undefined, undefined, {});
    expect(ports.sessions.listDiskSessions).toHaveBeenCalledWith('/w/alpha', undefined);
  });
});

describe('pimote_find_folders', () => {
  it('declares the complete FolderInfo schema: all fields, defaults on the defaulted ones', () => {
    const toolDefs = register(spyPorts());
    const schema = toolNamed(toolDefs, 'pimote_find_folders').outputSchema;

    // Every FolderInfo field is declared, and the defaulted fields are marked
    // `default` so the wire row is self-describing. The payload is the spill
    // envelope: `folders` rows plus the optional spill pointer.
    const properties = schema.properties.folders.items.properties;
    for (const field of [
      'path',
      'name',
      'nature',
      'persona',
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
      expect(properties, `missing FolderInfo field ${field}`).toHaveProperty(field);
    }
    expect(Value.Check(schema, { folders: [] })).toBe(true);
  });

  it('serves complete rows with defaults, hub membership, and own repo facts', async () => {
    const ports = spyPorts();
    const hubMembers = [{ path: '/w/api', name: 'api', branch: 'feature', dirty: true, ahead: 1, behind: 0, worktreePath: '/w/ada/api' }];
    const inventory = [{ path: '/w/api', name: 'api', nature: 'code' as const, representation: 'worktree' as const, worktreePath: '/w/ada/api' }];
    const ownRepo = { path: '/w/bare', name: 'bare', branch: 'main', dirty: false, ahead: 0, behind: 0 };
    ports.folders.list.mockResolvedValue([
      { ...makePersonaFolder('/w/ada'), hub: { representation: 'worktree' }, repos: hubMembers, members: inventory },
      { ...makeFolder('/w/bare'), repo: ownRepo },
    ]);

    const result = (await toolNamed(register(ports), 'pimote_find_folders').execute('c', {}, undefined, undefined, {})) as ToolResult;

    expect(result.isError ?? false).toBe(false);
    const [ada, bare] = result.structuredContent.folders;
    expect(ada.persona).toEqual({ name: 'Ada', description: 'helpful agent' });
    expect(ada.hub).toEqual({ representation: 'worktree' });
    expect(ada.repos).toEqual(hubMembers);
    expect(ada.members).toEqual(inventory);
    expect(bare.repo).toEqual(ownRepo);
    expect(Value.Check(toolNamed(register(ports), 'pimote_find_folders').outputSchema, result.structuredContent)).toBe(true);
    expect(bare).toMatchObject({ shortcutCount: 0, favorite: false, archived: false, tags: [], missing: false, activeSessionCount: 0, externalProcessCount: 0 });
  });

  it('returns lazy rows before requested git refresh settles', async () => {
    const ports = spyPorts();
    let resolveRefresh!: () => void;
    const refresh = new Promise<void>((resolve) => {
      resolveRefresh = resolve;
    });
    (ports.folders as any).listLazy = vi.fn(async () => [makeFolder('/w/alpha')]);
    (ports.folders as any).requestStatusRefresh = vi.fn(() => refresh);

    const response = (await toolNamed(register(ports), 'pimote_find_folders').execute('c', {}, undefined, undefined, {})) as ToolResult;

    expect(response.structuredContent.folders).toHaveLength(1);
    expect((ports.folders as any).requestStatusRefresh).toHaveBeenCalledTimes(1);
    resolveRefresh();
    await refresh;
  });

  it('enriches live session counts from the session port', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha'), makeFolder('/w/beta')]);
    ports.sessions.getAllSessions.mockReturnValue([
      { sessionId: 's1', folderPath: '/w/alpha', status: 'idle', needsAttention: false },
      { sessionId: 's2', folderPath: '/w/alpha', status: 'working', needsAttention: true },
    ]);

    const result = (await toolNamed(register(ports), 'pimote_find_folders').execute('c', {}, undefined, undefined, {})) as ToolResult;

    const byPath = new Map((result.structuredContent.folders as Array<FolderInfo>).map((folder) => [folder.path, folder]));
    expect(byPath.get('/w/alpha')!.activeSessionCount).toBe(2);
    expect(byPath.get('/w/beta')!.activeSessionCount).toBe(0);
  });

  it('filters by nature for the team and code views', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/app'), makePersonaFolder('/w/ada')]);

    const toolDefs = register(ports);
    const personas = (await toolNamed(toolDefs, 'pimote_find_folders').execute('c', { nature: 'persona' }, undefined, undefined, {})) as ToolResult;
    const code = (await toolNamed(toolDefs, 'pimote_find_folders').execute('c', { nature: 'code' }, undefined, undefined, {})) as ToolResult;

    expect((personas.structuredContent.folders as Array<FolderInfo>).map((folder) => folder.path)).toEqual(['/w/ada']);
    expect((code.structuredContent.folders as Array<FolderInfo>).map((folder) => folder.path)).toEqual(['/w/app']);
  });

  it('filters hub rows with the hub flag', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([
      makeFolder('/w/app'),
      { ...makeFolder('/w/hub'), shortcutCount: 2, hub: { representation: 'symlink' } },
      { ...makeFolder('/w/worktree'), shortcutCount: 0, hub: { representation: 'worktree' } },
    ]);

    const toolDefs = register(ports);
    const hubs = (await toolNamed(toolDefs, 'pimote_find_folders').execute('c', { hub: true }, undefined, undefined, {})) as ToolResult;
    const plain = (await toolNamed(toolDefs, 'pimote_find_folders').execute('c', { hub: false }, undefined, undefined, {})) as ToolResult;
    const both = (await toolNamed(toolDefs, 'pimote_find_folders').execute('c', {}, undefined, undefined, {})) as ToolResult;

    expect((hubs.structuredContent.folders as Array<FolderInfo>).map((folder) => folder.path)).toEqual(expect.arrayContaining(['/w/hub', '/w/worktree']));
    expect((plain.structuredContent.folders as Array<FolderInfo>).map((folder) => folder.path)).toEqual(['/w/app']);
    expect(both.structuredContent.folders).toHaveLength(3);
  });

  it('hides archived folders unless includeArchived is set', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/app'), { ...makeFolder('/w/old'), archived: true }]);

    const toolDefs = register(ports);
    const deflt = (await toolNamed(toolDefs, 'pimote_find_folders').execute('c', {}, undefined, undefined, {})) as ToolResult;
    const all = (await toolNamed(toolDefs, 'pimote_find_folders').execute('c', { includeArchived: true }, undefined, undefined, {})) as ToolResult;

    expect((deflt.structuredContent.folders as Array<FolderInfo>).map((folder) => folder.path)).toEqual(['/w/app']);
    expect(all.structuredContent.folders).toHaveLength(2);
  });

  it('matches the query on folder text only; session content belongs to find_sessions', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([{ ...makeFolder('/w/tagged'), tags: ['deploy'] }, makeFolder('/w/session-hit')]);
    ports.sessions.listDiskSessions.mockImplementation(async () => [makeRecord({ id: 's1', firstMessage: 'deploy the api' })]);

    const result = (await toolNamed(register(ports), 'pimote_find_folders').execute('c', { query: 'DEPLOY' }, undefined, undefined, {})) as ToolResult;

    expect((result.structuredContent.folders as Array<FolderInfo>).map((folder) => folder.path)).toEqual(['/w/tagged']);
    // The session tier is gone (revising DR-074): folder search never reads sessions.
    expect(ports.sessions.listDiskSessions).not.toHaveBeenCalled();
  });

  it('returns a tool error when the folder model fails', async () => {
    const ports = spyPorts();
    ports.folders.list.mockRejectedValue(new Error('listing failed'));

    const result = (await toolNamed(register(ports), 'pimote_find_folders').execute('c', {}, undefined, undefined, {})) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain('failed to list folders');
  });
});

describe('pimote_find_sessions', () => {
  function listTool(ports: ReturnType<typeof spyPorts>) {
    return toolNamed(register(ports), 'pimote_find_sessions');
  }

  it('matches name and firstMessage across every folder, newest first, with open state and excerpts', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha'), makeFolder('/w/beta')]);
    ports.sessions.listDiskSessions.mockImplementation(async (folderPath: string) => {
      if (folderPath === '/w/alpha') {
        return [
          makeRecord({ id: 's1', name: 'Fix login bug', firstMessage: 'the login page 500s', modified: '2025-06-02T10:00:00.000Z', messageCount: 4 }),
          makeRecord({ id: 's2', firstMessage: 'unrelated work', modified: '2025-06-04T10:00:00.000Z' }),
        ];
      }
      return [makeRecord({ id: 's3', firstMessage: `login refactor discussion — ${'context '.repeat(60)}`, modified: '2025-06-03T10:00:00.000Z', archived: true })];
    });
    ports.sessions.getAllSessions.mockReturnValue([{ sessionId: 's1', folderPath: '/w/alpha', status: 'idle', needsAttention: false }]);

    const result = (await listTool(ports).execute('call-1', { query: 'LOGIN', includeArchived: true }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.listDiskSessions).toHaveBeenCalledTimes(2);
    expect(ports.sessions.listDiskSessions).toHaveBeenCalledWith('/w/alpha', undefined);
    expect(ports.sessions.listDiskSessions).toHaveBeenCalledWith('/w/beta', undefined);
    // Newest first: s3 (06-03) before s1 (06-02); s2 never matched.
    const rows = result.structuredContent.sessions as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.id)).toEqual(['s3', 's1']);
    const [first, second] = rows;
    expect(first.open).toBe(false);
    expect(first.archived).toBe(true);
    expect(first.status).toBeUndefined();
    expect(second.open).toBe(true);
    expect(second.status).toBe('idle');
    expect(second.needsAttention).toBe(false);
    expect(second.folderPath).toBe('/w/alpha');
    // Excerpted firstMessage: collapsed whitespace, capped at 200 chars + ellipsis.
    expect((first.firstMessage as string).length).toBe(201);
    expect((first.firstMessage as string).endsWith('…')).toBe(true);
  });

  it('lists without a query, newest first', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);
    ports.sessions.listDiskSessions.mockResolvedValue(['a', 'b', 'c'].map((id) => makeRecord({ id, modified: `2025-06-0${id.charCodeAt(0) - 96}T10:00:00.000Z` })));

    const all = (await listTool(ports).execute('c', {}, undefined, undefined, {})) as ToolResult;

    expect((all.structuredContent.sessions as Array<unknown>).map((row: any) => row.id)).toEqual(['c', 'b', 'a']);
  });

  it('hides archived sessions unless includeArchived is set', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);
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
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);
    ports.sessions.listDiskSessions.mockResolvedValue([
      makeRecord({ id: 's1', name: 'live one', modified: '2025-06-02T10:00:00.000Z' }),
      makeRecord({ id: 's2', name: 'closed one', modified: '2025-06-03T10:00:00.000Z' }),
    ]);
    ports.sessions.getAllSessions.mockReturnValue([{ sessionId: 's1', folderPath: '/w/alpha', status: 'working', needsAttention: true }]);

    const result = (await listTool(ports).execute('c', { open: true }, undefined, undefined, {})) as ToolResult;

    const rows = result.structuredContent.sessions as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.id)).toEqual(['s1']);
    expect(rows[0].status).toBe('working');
    expect(rows[0].needsAttention).toBe(true);
  });

  it.each([{}, { open: false }])('includes open and closed sessions with filters %j', async (filters) => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);
    ports.sessions.listDiskSessions.mockResolvedValue([makeRecord({ id: 'live' }), makeRecord({ id: 'closed' })]);
    ports.sessions.getAllSessions.mockReturnValue([{ sessionId: 'live', folderPath: '/w/alpha', status: 'idle', needsAttention: false }]);

    const result = (await listTool(ports).execute('c', filters, undefined, undefined, {})) as ToolResult;

    expect(result.structuredContent.sessions.map((row: any) => [row.id, row.open])).toEqual([
      ['live', true],
      ['closed', false],
    ]);
  });

  it.each(['', '   ', '\n\t'])('normalizes optional blank folderPath %j before validation without changing other filters', async (folderPath) => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha'), makePersonaFolder('/w/ada')]);
    ports.sessions.listDiskSessions.mockImplementation(async (path) => [makeRecord({ id: path, firstMessage: 'login work' })]);
    const tool = listTool(ports);
    const args = Object.freeze({ folderPath, query: 'login', open: false, includeArchived: true });

    const prepared = tool.prepareArguments(args);

    expect(prepared).toEqual({ query: 'login', open: false, includeArchived: true });
    expect(prepared).not.toHaveProperty('folderPath');
    expect(args.folderPath).toBe(folderPath);
    expect(Value.Check(tool.parameters, prepared)).toBe(true);
    const result = (await tool.execute('c', prepared, undefined, undefined, {})) as ToolResult;
    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent.sessions).toHaveLength(2);
    expect(ports.sessions.listDiskSessions).toHaveBeenCalledTimes(2);
  });

  it('preserves a nonblank folderPath and false filters during argument preparation', () => {
    const tool = listTool(spyPorts());
    const args = Object.freeze({ folderPath: '/w/alpha', open: false, includeArchived: false });
    expect(tool.prepareArguments(args)).toBe(args);
  });

  it.each([{ folderPath: null }, { folderPath: 42 }, { folderPath: [] }, { folderPath: {} }])('preserves invalid folderPath arguments %j for schema validation', (args) => {
    const tool = listTool(spyPorts());
    expect(tool.prepareArguments(args)).toBe(args);
    expect(Value.Check(tool.parameters, args)).toBe(false);
  });

  it('searches only the given folderPath when provided, including persona folders', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha'), makePersonaFolder('/w/personas/ada')]);
    ports.sessions.listDiskSessions.mockResolvedValue([makeRecord({ id: 's1', name: 'login bug' })]);

    const result = (await listTool(ports).execute('call-1', { query: 'login', folderPath: '/w/personas/ada' }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.listDiskSessions).toHaveBeenCalledTimes(1);
    expect(ports.sessions.listDiskSessions).toHaveBeenCalledWith('/w/personas/ada', undefined);
    expect(result.structuredContent.sessions[0].folderPath).toBe('/w/personas/ada');
  });

  it('rejects an unknown folderPath without touching the session port', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);

    const result = (await listTool(ports).execute('call-1', { query: 'login', folderPath: '/w/unknown' }, undefined, undefined, {})) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain('unknown folder');
    expect(result.structuredContent.error).toContain('use pimote_find_folders to see known folders');
    expect(ports.sessions.listDiskSessions).not.toHaveBeenCalled();
  });

  it('treats a whitespace-only query as absent', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);
    ports.sessions.listDiskSessions.mockResolvedValue([makeRecord({ id: 's1', name: 'login bug' })]);

    const result = (await listTool(ports).execute('call-1', { query: '   ' }, undefined, undefined, {})) as ToolResult;

    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent.sessions).toHaveLength(1);
  });
});

describe('pimote_start_session', () => {
  function startTool(ports: ReturnType<typeof spyPorts>) {
    return toolNamed(register(ports), 'pimote_start_session');
  }

  it('opens a session in a known folder and forwards the firstMessage', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);
    ports.sessions.openSession.mockResolvedValue('sess-42');

    const result = (await startTool(ports).execute('call-1', { folderPath: '/w/alpha', firstMessage: ' fix the flaky test ' }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.openSession).toHaveBeenCalledWith('/w/alpha', 'fix the flaky test');
    expect(result.structuredContent).toEqual({ sessionId: 'sess-42', folderPath: '/w/alpha', firstMessageSent: true });
  });

  it('opens a session without a firstMessage when none is given', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);
    ports.sessions.openSession.mockResolvedValue('sess-43');

    const result = (await startTool(ports).execute('call-1', { folderPath: '/w/alpha' }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.openSession).toHaveBeenCalledWith('/w/alpha', undefined);
    expect(result.structuredContent.firstMessageSent).toBe(false);
  });

  it.each(['', '   '])('does not request first-message dispatch for blank text %j', async (firstMessage) => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);

    const result = (await startTool(ports).execute('c', { folderPath: '/w/alpha', firstMessage }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.openSession).toHaveBeenCalledWith('/w/alpha', undefined);
    expect(result.structuredContent.firstMessageSent).toBe(false);
  });

  it('opens a session in a persona folder', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makePersonaFolder('/w/personas/ada')]);
    ports.sessions.openSession.mockResolvedValue('sess-44');

    const result = (await startTool(ports).execute('call-1', { folderPath: '/w/personas/ada' }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.openSession).toHaveBeenCalledWith('/w/personas/ada', undefined);
    expect(result.structuredContent).toEqual({ sessionId: 'sess-44', folderPath: '/w/personas/ada', firstMessageSent: false });
  });

  it('rejects an unknown folder without opening a session', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);

    const result = (await startTool(ports).execute('call-1', { folderPath: '/w/unknown' }, undefined, undefined, {})) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain('unknown folder');
    expect(ports.sessions.openSession).not.toHaveBeenCalled();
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
    expect(tool.parameters.properties.sessionIds).not.toHaveProperty('minItems');

    const result = (await tool.execute('call-1', { sessionIds: [] }, undefined, undefined, {})) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain('one or more session identifiers');
    expect(ports.sessions.archiveSessions).not.toHaveBeenCalled();
  });
});

describe('pimote_resume_session', () => {
  it('resumes an existing id through the session port without inventing a new id', async () => {
    const ports = spyPorts();
    ports.sessions.resumeSession.mockResolvedValue({ sessionId: 's1', folderPath: '/w/alpha', outcome: 'resumed' });

    const result = (await toolNamed(register(ports), 'pimote_resume_session').execute('call-1', { sessionId: 's1' }, undefined, undefined, {})) as ToolResult;

    expect(ports.sessions.resumeSession).toHaveBeenCalledWith('s1');
    expect(result.structuredContent).toEqual({ sessionId: 's1', folderPath: '/w/alpha', outcome: 'resumed' });
  });

  it('surfaces already-open and missing outcomes without creating a session', async () => {
    const ports = spyPorts();
    const tool = toolNamed(register(ports), 'pimote_resume_session');
    ports.sessions.resumeSession.mockResolvedValueOnce({ sessionId: 's1', folderPath: '/w/alpha', outcome: 'already_open' });
    ports.sessions.resumeSession.mockResolvedValueOnce({ sessionId: 'ghost', outcome: 'not_found' });

    const open = (await tool.execute('call-1', { sessionId: 's1' }, undefined, undefined, {})) as ToolResult;
    const missing = (await tool.execute('call-2', { sessionId: 'ghost' }, undefined, undefined, {})) as ToolResult;

    expect(open.structuredContent.outcome).toBe('already_open');
    expect(missing.structuredContent).toEqual({ sessionId: 'ghost', outcome: 'not_found' });
    expect(ports.sessions.openSession).not.toHaveBeenCalled();
  });
});

describe('pimote_create_folder', () => {
  it.each([
    { kind: 'code' },
    { kind: 'code', description: '', memberPaths: [] },
    { kind: 'persona', description: 'helpful agent' },
    { kind: 'persona', description: 'helpful agent', memberPaths: [] },
    { kind: 'code-hub', memberPaths: ['/w/api'] },
    { kind: 'code-hub', memberPaths: ['/w/api'], memberRepresentation: 'worktree' },
    { kind: 'persona-hub', description: 'crew lead', memberPaths: ['/w/ada'], memberRepresentation: 'worktree' },
    { kind: 'persona-hub', description: 'crew lead', memberPaths: ['/w/ada'] },
  ])('accepts valid creation arguments %j', (params) => {
    const schema = toolNamed(register(spyPorts()), 'pimote_create_folder').parameters;
    expect(schema.type).toBe('object');
    expect(Value.Check(schema, { name: 'new-folder', parentPath: '/tmp', ...params })).toBe(true);
  });

  it('keeps per-kind requirements out of the exposed schema', () => {
    const toolDefs = register(spyPorts());
    const schema = toolNamed(toolDefs, 'pimote_create_folder').parameters;
    const serialized = JSON.stringify(schema);

    expect(schema).not.toHaveProperty('allOf');
    expect(serialized).not.toMatch(/"(?:if|then|else)"\s*:/);
    expect(schema.properties.kind.enum).toEqual(['code', 'persona', 'code-hub', 'persona-hub']);
    expect(schema.properties.memberRepresentation.enum).toEqual(['symlink', 'worktree']);
    expect(schema.properties.memberPaths).not.toHaveProperty('minItems');
    expect(schema.properties.description).not.toHaveProperty('pattern');
    expect(schema.required).toEqual(['kind', 'name', 'parentPath']);
    expect(toolNamed(toolDefs, 'pimote_find_folders').parameters.properties.nature.enum).toEqual(['code', 'persona']);
    expect(Value.Check(schema, { kind: 'persona', name: 'new-folder', parentPath: '/tmp' })).toBe(true);
    expect(Value.Check(schema, { kind: 'code-hub', name: 'new-folder', parentPath: '/tmp' })).toBe(true);
  });

  it('rejects an unknown hub member representation in the schema', () => {
    const schema = toolNamed(register(spyPorts()), 'pimote_create_folder').parameters;
    expect(Value.Check(schema, { kind: 'code-hub', name: 'h', parentPath: '/tmp', memberPaths: ['/w/api'], memberRepresentation: 'copy' })).toBe(false);
  });

  /** Sandbox with a real scan root so parentPath resolution runs for real. */
  async function makeSandbox() {
    const root = await mkdtemp(join(tmpdir(), 'create-folder-'));
    const ports = spyPorts();
    const toolDefs = register(ports, [root]);
    return {
      root,
      ports,
      run: (params: Record<string, unknown>) => toolNamed(toolDefs, 'pimote_create_folder').execute('c', params, undefined, undefined, {}) as Promise<ToolResult>,
      cleanup: () => rm(root, { recursive: true, force: true }),
    };
  }

  it('routes kind code through the creators seam, then invalidates and broadcasts', async () => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({ kind: 'code', name: 'app', parentPath: sandbox.root, body: 'vision text' });

      expect(result.isError ?? false).toBe(false);
      expect(sandbox.ports.creators.create).toHaveBeenCalledWith({ root: sandbox.root, name: 'app', body: 'vision text' });
      expect(result.structuredContent.folderPath).toBe('/w/created');
      expect(sandbox.ports.repos.invalidateListing).toHaveBeenCalledTimes(1);
      expect(sandbox.ports.notifyFoldersChanged).toHaveBeenCalledWith(['/w/created']);
    } finally {
      await sandbox.cleanup();
    }
  });

  it('appends the nesting hint when the creators seam reports a collision', async () => {
    const sandbox = await makeSandbox();
    try {
      sandbox.ports.creators.create.mockRejectedValue(new Error('Directory already exists: /w/app'));

      const result = await sandbox.run({ kind: 'code', name: 'app', parentPath: sandbox.root });

      expect(result.isError).toBe(true);
      expect(result.structuredContent.error).toContain('Directory already exists');
      expect(result.structuredContent.error).toContain('leaves');
    } finally {
      await sandbox.cleanup();
    }
  });

  it('routes code-hub through the registry; the registry owns invalidation and broadcast', async () => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({ kind: 'code-hub', name: 'platform', parentPath: sandbox.root, memberPaths: ['/w/api', '/w/web'], body: 'hub vision' });

      expect(result.isError ?? false).toBe(false);
      expect(sandbox.ports.folders.createHub).toHaveBeenCalledWith({ name: 'platform', root: sandbox.root, memberPaths: ['/w/api', '/w/web'], body: 'hub vision' });
      expect(result.structuredContent.folderPath).toBe('/w/hub');
      // The registry owns both effects; the tool adds neither.
      expect(sandbox.ports.repos.invalidateListing).not.toHaveBeenCalled();
      expect(sandbox.ports.notifyFoldersChanged).not.toHaveBeenCalled();
    } finally {
      await sandbox.cleanup();
    }
  });

  it('passes the worktree representation to hub creation', async () => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({ kind: 'code-hub', name: 'platform', parentPath: sandbox.root, memberPaths: ['/w/api'], memberRepresentation: 'worktree' });

      expect(result.isError ?? false).toBe(false);
      expect(result.structuredContent.folderPath).toBe('/w/hub');
      expect(sandbox.ports.folders.createHub).toHaveBeenCalledWith(expect.objectContaining({ memberRepresentation: 'worktree', memberPaths: ['/w/api'] }));
    } finally {
      await sandbox.cleanup();
    }
  });

  it('routes persona-hub with description and defaults an omitted prompt to empty personaText', async () => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({ kind: 'persona-hub', name: 'crew', parentPath: sandbox.root, description: 'crew lead', memberPaths: ['/w/rusty'] });

      expect(result.isError ?? false).toBe(false);
      expect(sandbox.ports.folders.createHub).toHaveBeenCalledWith({ name: 'crew', root: sandbox.root, memberPaths: ['/w/rusty'], description: 'crew lead', personaText: '' });
    } finally {
      await sandbox.cleanup();
    }
  });

  it('passes the persona-hub prompt directly without adding the plain-persona template', async () => {
    const sandbox = await makeSandbox();
    try {
      const prompt = 'You are the crew lead.';
      const result = await sandbox.run({
        kind: 'persona-hub',
        name: 'crew',
        parentPath: sandbox.root,
        description: 'crew lead',
        prompt,
        memberPaths: ['/w/rusty'],
      });

      expect(result.isError ?? false).toBe(false);
      expect(sandbox.ports.folders.createHub).toHaveBeenCalledWith({
        name: 'crew',
        root: sandbox.root,
        memberPaths: ['/w/rusty'],
        description: 'crew lead',
        personaText: prompt,
      });
    } finally {
      await sandbox.cleanup();
    }
  });

  it('rejects hub kinds without members and persona kinds without description, before any port call', async () => {
    const sandbox = await makeSandbox();
    try {
      const noMembers = await sandbox.run({ kind: 'code-hub', name: 'h', parentPath: sandbox.root });
      const emptyMembers = await sandbox.run({ kind: 'code-hub', name: 'eh', parentPath: sandbox.root, memberPaths: [] });
      const noDescription = await sandbox.run({ kind: 'persona', name: 'p', parentPath: sandbox.root });
      const blankDescription = await sandbox.run({ kind: 'persona', name: 'bp', parentPath: sandbox.root, description: ' \n\t ' });
      const noDescriptionHub = await sandbox.run({ kind: 'persona-hub', name: 'ph', parentPath: sandbox.root, memberPaths: ['/w/x'] });

      for (const result of [noMembers, emptyMembers, noDescription, blankDescription, noDescriptionHub]) {
        expect(result.isError).toBe(true);
      }
      expect(noMembers.structuredContent.error).toContain('memberPaths is required');
      expect(emptyMembers.structuredContent.error).toContain('memberPaths is required');
      expect(noDescription.structuredContent.error).toContain('description is required');
      expect(blankDescription.structuredContent.error).toContain('description is required');
      expect(noDescriptionHub.structuredContent.error).toContain('description is required');
      expect(sandbox.ports.folders.createHub).not.toHaveBeenCalled();
      expect(sandbox.ports.creators.create).not.toHaveBeenCalled();
    } finally {
      await sandbox.cleanup();
    }
  });

  it('rejects an invalid name and a parentPath outside every scan root', async () => {
    const sandbox = await makeSandbox();
    const outside = await mkdtemp(join(tmpdir(), 'create-outside-'));
    try {
      const badName = await sandbox.run({ kind: 'code', name: '../escape', parentPath: sandbox.root });
      const badParent = await sandbox.run({ kind: 'code', name: 'app', parentPath: outside });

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
      sandbox.ports.folders.createHub.mockRejectedValue(new Error('Unknown folder: /w/ghost'));

      const result = await sandbox.run({ kind: 'code-hub', name: 'h', parentPath: sandbox.root, memberPaths: ['/w/ghost'] });

      expect(result.isError).toBe(true);
      expect(result.structuredContent.error).toContain('Unknown folder: /w/ghost');
      expect(result.structuredContent.error).toContain('pimote_find_folders');
    } finally {
      await sandbox.cleanup();
    }
  });
});

describe('pimote_update_folder', () => {
  it('applies a curation patch through the registry', async () => {
    const ports = spyPorts();
    const result = (await toolNamed(register(ports), 'pimote_update_folder').execute(
      'c',
      { folderPath: '/w/app', favorite: true, addTags: ['work'] },
      undefined,
      undefined,
      {},
    )) as ToolResult;

    expect(ports.folders.update).toHaveBeenCalledWith({ folderPath: '/w/app', favorite: true, addTags: ['work'] });
    expect(result.structuredContent).toEqual({ folderPath: '/w/app' });
  });

  it('restores an archived folder with archived: false', async () => {
    const ports = spyPorts();
    await toolNamed(register(ports), 'pimote_update_folder').execute('c', { folderPath: '/w/app', archived: false }, undefined, undefined, {});

    expect(ports.folders.update).toHaveBeenCalledWith({ folderPath: '/w/app', archived: false });
  });

  it('preserves false curation flags and omits empty tag edits', async () => {
    const ports = spyPorts();
    const result = (await toolNamed(register(ports), 'pimote_update_folder').execute(
      'c',
      { folderPath: '/w/app', favorite: false, archived: false, addTags: [], removeTags: [] },
      undefined,
      undefined,
      {},
    )) as ToolResult;

    expect(ports.folders.update).toHaveBeenCalledWith({ folderPath: '/w/app', favorite: false, archived: false });
    expect(result.structuredContent).toEqual({ folderPath: '/w/app' });
  });

  it('rejects empty tag arrays without any curation flags', async () => {
    const ports = spyPorts();
    const result = (await toolNamed(register(ports), 'pimote_update_folder').execute(
      'c',
      { folderPath: '/w/app', addTags: [], removeTags: [] },
      undefined,
      undefined,
      {},
    )) as ToolResult;

    expect(result.isError).toBe(true);
    expect(ports.folders.update).not.toHaveBeenCalled();
  });

  it('rejects an empty patch and surfaces registry validation errors', async () => {
    const ports = spyPorts();
    const tool = toolNamed(register(ports), 'pimote_update_folder');

    const empty = (await tool.execute('c', { folderPath: '/w/app' }, undefined, undefined, {})) as ToolResult;
    expect(empty.isError).toBe(true);
    expect(empty.structuredContent.error).toContain('nothing to update');

    ports.folders.update.mockRejectedValue(new Error('Unknown folder: /w/ghost'));
    const unknown = (await tool.execute('c', { folderPath: '/w/ghost', favorite: true }, undefined, undefined, {})) as ToolResult;
    expect(unknown.isError).toBe(true);
    expect(unknown.structuredContent.error).toContain('use pimote_find_folders');
  });
});

describe('pimote_update_hub_members', () => {
  it('runs removals before additions and reports one outcome per member', async () => {
    const ports = spyPorts();
    const calls: Array<string> = [];
    ports.folders.removeMember.mockImplementation(async (_hub: string, member: string) => {
      calls.push(`remove:${member}`);
    });
    ports.folders.addMember.mockImplementation(async (_hub: string, member: string) => {
      calls.push(`add:${member}`);
      if (member === '/w/ghost') {
        throw new Error('Unknown folder: /w/ghost');
      }
    });

    const result = (await toolNamed(register(ports), 'pimote_update_hub_members').execute(
      'c',
      { hubPath: '/w/hub', add: ['/w/api', '/w/ghost'], remove: ['/w/old'] },
      undefined,
      undefined,
      {},
    )) as ToolResult;

    // Removals first, then additions — a same-name swap works in one call.
    expect(calls).toEqual(['remove:/w/old', 'add:/w/api', 'add:/w/ghost']);
    expect(result.structuredContent.results).toEqual([
      { memberPath: '/w/old', action: 'remove', outcome: 'removed' },
      { memberPath: '/w/api', action: 'add', outcome: 'added' },
      { memberPath: '/w/ghost', action: 'add', outcome: 'error', error: 'Unknown folder: /w/ghost' },
    ]);
  });

  it.each([{}, { add: [] }, { remove: [] }, { add: [], remove: [] }])('rejects an omitted or empty membership batch %j', async (batch) => {
    const ports = spyPorts();
    const result = (await toolNamed(register(ports), 'pimote_update_hub_members').execute('c', { hubPath: '/w/hub', ...batch }, undefined, undefined, {})) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain('nothing to update');
    expect(ports.folders.addMember).not.toHaveBeenCalled();
    expect(ports.folders.removeMember).not.toHaveBeenCalled();
  });
});

describe('pimote_disband_hub', () => {
  it('returns the removed worktree paths from the registry', async () => {
    const ports = spyPorts();
    ports.folders.disbandHub.mockResolvedValue({ removedWorktreePaths: ['/w/hub/api', '/w/hub/web'] });
    const tool = toolNamed(register(ports), 'pimote_disband_hub');

    expect(Value.Check(tool.parameters, { hubPath: '/w/hub' })).toBe(true);
    const result = (await tool.execute('c', { hubPath: '/w/hub' }, undefined, undefined, {})) as ToolResult;

    expect(ports.folders.disbandHub).toHaveBeenCalledWith('/w/hub');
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
    ports.folders.disbandHub.mockRejectedValue(new Error(message));
    const result = (await toolNamed(register(ports), 'pimote_disband_hub').execute('c', { hubPath: '/w/hub' }, undefined, undefined, {})) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain(message);
  });
});

describe('list tool spill guard', () => {
  async function executeFolders(ports: ReturnType<typeof spyPorts>, params: Record<string, unknown> = {}) {
    return (await toolNamed(register(ports), 'pimote_find_folders').execute('c', params, undefined, undefined, {})) as ToolResult;
  }

  function bulkFolders(count: number, tagLength = 500): Array<FolderInfo> {
    return Array.from({ length: count }, (_, i) => ({ ...makeFolder(`/w/bulk-${i}`), tags: ['x'.repeat(tagLength)] }));
  }

  it('keeps small results fully inline with no spill pointer', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);

    const result = await executeFolders(ports);

    expect(result.structuredContent.folders).toHaveLength(1);
    // Under budget: no spill pointer on the model view; details still reports the row counts.
    expect(JSON.parse(result.content[0].text).spill).toBeUndefined();
    expect(result.details).toEqual({ totalRows: 1, inlineRows: 1 });
    expect(Value.Check(toolNamed(register(ports), 'pimote_find_folders').outputSchema, result.structuredContent)).toBe(true);
  });

  it('spills rows past the inline budget: inline prefix, JSONL remainder, path and jq hint in the payload', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue(bulkFolders(30));

    const result = await executeFolders(ports);

    // Codemode channel carries every row; the guard bounds only the model view.
    expect(result.structuredContent.folders).toHaveLength(30);
    const view = JSON.parse(result.content[0].text) as { folders: Array<FolderInfo>; spill?: { file: string; rows: number; hint: string } };
    const inline = view.folders;
    expect(inline.length).toBeGreaterThanOrEqual(1);
    expect(inline.length).toBeLessThan(30);
    const spill = view.spill!;
    expect(spill.file).toContain('pimote_find_folders');
    expect(spill.rows).toBe(30 - inline.length);
    expect(spill.hint).toContain('jq');
    expect(spill.hint).toContain(spill.file);
    const contents = await readFile(spill.file, 'utf8');
    expect(spill).toHaveProperty('bytes', Buffer.byteLength(contents));
    const lines = contents.trim().split('\n');
    expect(lines).toHaveLength(spill.rows);
    // The remainder continues exactly where the inline prefix stopped.
    expect(JSON.parse(lines[0]).path).toBe(`/w/bulk-${inline.length}`);
    // details carries the truncation metadata, never a row copy.
    expect(result.details).toEqual({ totalRows: 30, inlineRows: inline.length, spill: { file: spill.file, rows: spill.rows } });
    expect(Value.Check(toolNamed(register(ports), 'pimote_find_folders').outputSchema, result.structuredContent)).toBe(true);
  });

  it('spills the sessions view the same way once rows pass the inline budget', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);
    ports.sessions.listDiskSessions.mockResolvedValue(Array.from({ length: 60 }, (_, i) => makeRecord({ id: `s${i}`, firstMessage: 'x'.repeat(300) })));

    const result = (await toolNamed(register(ports), 'pimote_find_sessions').execute('c', {}, undefined, undefined, {})) as ToolResult;

    expect(result.structuredContent.sessions).toHaveLength(60);
    const view = JSON.parse(result.content[0].text) as { sessions: Array<unknown>; spill?: { file: string; rows: number } };
    expect(view.sessions.length).toBeLessThan(60);
    expect(view.spill!.rows).toBe(60 - view.sessions.length);
    const lines = (await readFile(view.spill!.file, 'utf8')).trim().split('\n');
    expect(JSON.parse(lines[0]).id).toBe(`s${view.sessions.length}`);
    expect(result.details).toEqual({ totalRows: 60, inlineRows: view.sessions.length, spill: { file: view.spill!.file, rows: view.spill!.rows } });
  });

  it.each([
    ['pimote_find_folders', 'folders'],
    ['pimote_find_sessions', 'sessions'],
  ])('keeps spill failure warnings out of the full structured payload for %s', async (name, rowsKey) => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha'), makeFolder('/w/beta')]);
    ports.sessions.listDiskSessions.mockImplementation(async (folderPath) => [makeRecord({ id: folderPath })]);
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

  it('keeps a single oversized row inline with no spill file', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue(bulkFolders(1, 20_000));

    const result = await executeFolders(ports);

    expect(result.structuredContent.folders).toHaveLength(1);
    // A single monster row stays fully inline: no spill pointer; details reports the counts.
    expect(JSON.parse(result.content[0].text).spill).toBeUndefined();
    expect(result.details).toEqual({ totalRows: 1, inlineRows: 1 });
  });
});

describe('list tool interruption', () => {
  it('threads the tool signal into the folder listing port', async () => {
    const ports = spyPorts();
    const controller = new AbortController();

    await toolNamed(register(ports), 'pimote_find_folders').execute('c', {}, controller.signal, undefined, {});

    expect(ports.folders.list).toHaveBeenCalledWith(controller.signal);
  });

  it('threads the tool signal into the per-folder session reads', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);
    const controller = new AbortController();

    await toolNamed(register(ports), 'pimote_find_sessions').execute('c', {}, controller.signal, undefined, {});

    expect(ports.sessions.listDiskSessions).toHaveBeenCalledWith('/w/alpha', controller.signal);
  });

  it('rejects before touching the ports when the signal is already aborted', async () => {
    const ports = spyPorts();
    const controller = new AbortController();
    controller.abort();

    const run = toolNamed(register(ports), 'pimote_find_folders').execute('c', {}, controller.signal, undefined, {});

    await expect(run).rejects.toThrow();
    expect(ports.folders.list).not.toHaveBeenCalled();
  });

  it('rejects promptly when the signal aborts mid-fill; the shared fill still completes', async () => {
    const ports = spyPorts();
    ports.folders.list.mockResolvedValue([makeFolder('/w/alpha')]);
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
