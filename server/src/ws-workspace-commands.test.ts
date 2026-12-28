import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WsHandler } from './ws-handler.js';
import type { ClientRegistry } from './ws-handler.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import { RepoIndex } from './repo-index.js';
import type { PimoteResponse } from '../../shared/dist/index.js';
import type * as SeedModule from './manager/seed.js';

const { seedPersonaWorkspaceMock } = vi.hoisted(() => ({
  seedPersonaWorkspaceMock: vi.fn(async () => '/w/ada'),
}));

vi.mock('./manager/seed.js', async (importOriginal) => ({
  ...(await importOriginal<typeof SeedModule>()),
  seedAgentWorkspace: seedPersonaWorkspaceMock,
}));

function createMockWs() {
  const sent: Array<PimoteResponse> = [];
  const ws = {
    readyState: 1, // OPEN
    send: (data: string) => {
      sent.push(JSON.parse(data));
    },
  };
  return { ws, sent };
}

interface TestContext {
  handler: WsHandler;
  sent: Array<PimoteResponse>;
  workspaceRegistry: { createHub: ReturnType<typeof vi.fn>; addMember: ReturnType<typeof vi.fn>; removeMember: ReturnType<typeof vi.fn>; disbandHub: ReturnType<typeof vi.fn> };
}

function createHandler(roots: Array<string>): TestContext {
  const { ws, sent } = createMockWs();
  const workspaceRegistry = {
    createHub: vi.fn(),
    addMember: vi.fn(async () => undefined),
    removeMember: vi.fn(async () => undefined),
    disbandHub: vi.fn(async (_hubPath: string) => ({ removedWorktreePaths: [] as Array<string> })),
    list: vi.fn(async () => []),
  };
  const repoIndex = new RepoIndex(roots);
  const handler = new WsHandler(
    '/srv/manager-home',
    {} as any,
    {} as any,
    ws,
    {} as any,
    {} as any,
    'client-1',
    new Map() as ClientRegistry,
    undefined,
    repoIndex,
    workspaceRegistry as unknown as WorkspaceRegistry,
    undefined,
  );
  return { handler, sent, workspaceRegistry };
}

function findResponse(sent: Array<PimoteResponse>, id: string): PimoteResponse | undefined {
  return sent.find((m) => 'id' in m && m.id === id);
}

let tempDir: string;
let rootDir: string;

beforeEach(async () => {
  seedPersonaWorkspaceMock.mockClear();
  tempDir = await mkdtemp(join(tmpdir(), 'ws-workspace-commands-test-'));
  rootDir = join(tempDir, 'root');
  await mkdir(rootDir);
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('add_hub_member / remove_hub_member routing', () => {
  it('routes add_hub_member to the registry membership seam and responds success', async () => {
    const ctx = createHandler([rootDir]);

    await ctx.handler.handleMessage(JSON.stringify({ id: 'r1', type: 'add_hub_member', hubPath: '/w/hub', memberPath: '/w/ada' }));

    expect(ctx.workspaceRegistry.addMember).toHaveBeenCalledWith('/w/hub', '/w/ada');
    expect(findResponse(ctx.sent, 'r1')?.success).toBe(true);
  });

  it('routes remove_hub_member to the registry membership seam and responds success', async () => {
    const ctx = createHandler([rootDir]);

    await ctx.handler.handleMessage(JSON.stringify({ id: 'r1', type: 'remove_hub_member', hubPath: '/w/hub', memberPath: '/w/ada' }));

    expect(ctx.workspaceRegistry.removeMember).toHaveBeenCalledWith('/w/hub', '/w/ada');
    expect(findResponse(ctx.sent, 'r1')?.success).toBe(true);
  });

  it('surfaces a membership validation failure as an error response with the user-presentable message', async () => {
    const ctx = createHandler([rootDir]);
    ctx.workspaceRegistry.addMember.mockRejectedValueOnce(new Error('Duplicate member name: ada'));

    await ctx.handler.handleMessage(JSON.stringify({ id: 'r1', type: 'add_hub_member', hubPath: '/w/hub', memberPath: '/w/ada' }));

    const response = findResponse(ctx.sent, 'r1');
    expect(response?.success).toBe(false);
    expect(response?.error).toContain('Duplicate member name: ada');
  });
});

describe('disband_hub routing', () => {
  it('returns the registry removal summary', async () => {
    const ctx = createHandler([rootDir]);
    ctx.workspaceRegistry.disbandHub.mockResolvedValue({ removedWorktreePaths: ['/w/hub/api', '/w/hub/web'] });

    await ctx.handler.handleMessage(JSON.stringify({ id: 'r1', type: 'disband_hub', hubPath: '/w/hub' }));

    expect(ctx.workspaceRegistry.disbandHub).toHaveBeenCalledWith('/w/hub');
    expect(findResponse(ctx.sent, 'r1')).toMatchObject({ success: true, data: { removedWorktreePaths: ['/w/hub/api', '/w/hub/web'] } });
  });

  it.each([
    'Hub is not a worktree hub: /w/hub',
    'Hub is busy: /w/hub/api',
    'Worktree has uncommitted changes: /w/hub/api',
    'Detached HEAD is not reachable from a branch: /w/hub/api',
  ])('surfaces the registry guard error: %s', async (message) => {
    const ctx = createHandler([rootDir]);
    ctx.workspaceRegistry.disbandHub.mockRejectedValue(new Error(message));

    await ctx.handler.handleMessage(JSON.stringify({ id: 'r1', type: 'disband_hub', hubPath: '/w/hub' }));

    expect(findResponse(ctx.sent, 'r1')).toMatchObject({ success: false, error: message });
  });
});

it('rejects a filesystem Team request without silently creating a code hub', async () => {
  const ctx = createHandler([rootDir]);
  await ctx.handler.handleMessage(
    JSON.stringify({ id: 'old', type: 'create_hub', root: rootDir, name: 'crew', memberPaths: ['/w/ada'], description: 'Crew lead', personaText: '' }),
  );
  expect(findResponse(ctx.sent, 'old')).toMatchObject({ success: false });
  expect(ctx.workspaceRegistry.createHub).not.toHaveBeenCalled();
  expect(seedPersonaWorkspaceMock).not.toHaveBeenCalled();
});

describe('workspace creation locations', () => {
  it('lists the scanned parents and creates a sibling under the selected branch', async () => {
    const branch = join(rootDir, 'team');
    await mkdir(join(branch, 'current', '.git'), { recursive: true });
    const ctx = createHandler([rootDir]);

    await ctx.handler.handleMessage(JSON.stringify({ id: 'parents', type: 'list_workspace_parents' }));
    expect(findResponse(ctx.sent, 'parents')?.data).toEqual({ paths: [rootDir, branch] });

    await ctx.handler.handleMessage(JSON.stringify({ id: 'create', type: 'create_workspace', root: branch, name: 'next' }));
    expect(findResponse(ctx.sent, 'create')).toMatchObject({ success: true, data: { workspacePath: join(branch, 'next') } });
    expect(await readFile(join(branch, 'next', 'AGENTS.md'), 'utf8')).toContain('next');
  });

  it.each(['create_workspace', 'create_persona_workspace', 'create_hub'])('rejects an unlisted parent for %s', async (type) => {
    const parent = join(rootDir, 'empty');
    await mkdir(parent);
    const ctx = createHandler([rootDir]);
    await ctx.handler.handleMessage(JSON.stringify({ id: 'create', type, root: parent, name: 'new', memberPaths: [] }));
    expect(findResponse(ctx.sent, 'create')).toMatchObject({ success: false, error: expect.stringMatching(/location/i) });
  });
});

describe('create_persona_workspace routing', () => {
  it('routes to the persona seeding seam and responds with the created workspace path', async () => {
    const ctx = createHandler([rootDir]);

    await ctx.handler.handleMessage(
      JSON.stringify({ id: 'r1', type: 'create_persona_workspace', root: rootDir, name: 'ada', description: 'Research assistant', personaText: 'You are Ada.' }),
    );

    expect(seedPersonaWorkspaceMock).toHaveBeenCalledWith(rootDir, 'ada', 'Research assistant', 'You are Ada.');
    const response = findResponse(ctx.sent, 'r1');
    expect(response?.success).toBe(true);
    expect(response?.data).toEqual({ workspacePath: '/w/ada' });
  });
});

describe('create_workspace with a seeded body', () => {
  it('returns the canonical path when the configured root is a symlink alias', async () => {
    const aliasRoot = join(tempDir, 'root-alias');
    await symlink(rootDir, aliasRoot);
    const ctx = createHandler([aliasRoot]);

    await ctx.handler.handleMessage(JSON.stringify({ id: 'r1', type: 'create_workspace', root: aliasRoot, name: 'proj' }));

    const response = findResponse(ctx.sent, 'r1');
    expect(response?.success).toBe(true);
    expect(response?.data).toEqual({ workspacePath: await realpath(join(aliasRoot, 'proj')) });
    expect(response?.data).toEqual({ workspacePath: join(rootDir, 'proj') });
  });

  it('seeds the new workspace AGENTS.md with the given body', async () => {
    const ctx = createHandler([rootDir]);

    await ctx.handler.handleMessage(JSON.stringify({ id: 'r1', type: 'create_workspace', root: rootDir, name: 'proj', body: 'We build the widget.' }));

    expect(findResponse(ctx.sent, 'r1')?.success).toBe(true);
    expect(await readFile(join(rootDir, 'proj', 'AGENTS.md'), 'utf8')).toContain('We build the widget.');
  });

  it('seeds an AGENTS.md stub even when the body is omitted', async () => {
    const ctx = createHandler([rootDir]);

    await ctx.handler.handleMessage(JSON.stringify({ id: 'r1', type: 'create_workspace', root: rootDir, name: 'proj' }));

    expect(findResponse(ctx.sent, 'r1')?.success).toBe(true);
    expect(await readFile(join(rootDir, 'proj', 'AGENTS.md'), 'utf8')).toEqual(expect.any(String));
  });
});
