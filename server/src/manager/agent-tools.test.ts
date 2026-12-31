import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorkspaceGit } from '../git-process.js';
import { classifyWorkspace, nodeWorkspaceFs } from '../workspace-model/index.js';
import type { WorkspaceInfo } from '../../../shared/dist/index.js';
import { createManagerExtension } from './extension.js';
import type { ManagerToolContext } from './types.js';

interface FakeToolDef {
  name: string;
  execute: (...args: Array<unknown>) => Promise<{ details?: any; structuredContent: any; isError?: boolean }>;
}

function makeFakePi() {
  const toolDefs: Array<FakeToolDef> = [];
  const api = {
    registerTool(def: FakeToolDef) {
      toolDefs.push(def);
    },
    on() {},
    events: { emit() {}, on: () => () => {} },
  };
  return { toolDefs, api: api as any };
}

function toolNamed(toolDefs: Array<FakeToolDef>, name: string): FakeToolDef {
  const def = toolDefs.find((tool) => tool.name === name);
  if (!def) {
    throw new Error(`${name} not registered`);
  }
  return def;
}

function makePorts(overrides: Partial<ManagerToolContext> = {}): ManagerToolContext {
  return {
    conversations: {
      getAllConversations: vi.fn(() => []),
      listDiskConversations: vi.fn(async () => []),
      openConversation: vi.fn(async () => 'conversation-new'),
      archiveConversations: vi.fn(async () => []),
      resumeConversation: vi.fn(async (conversationId: string) => ({ conversationId, outcome: 'not_found' as const })),
    },
    workspaces: {
      list: vi.fn(async () => [] as Array<WorkspaceInfo>),
      update: vi.fn(async () => undefined),
      createHub: vi.fn(async () => ({}) as WorkspaceInfo),
      addMember: vi.fn(async () => undefined),
      removeMember: vi.fn(async () => undefined),
    },
    repos: { runOpenHooks: vi.fn(), invalidateListing: vi.fn() },
    creators: { create: vi.fn(async () => ({ workspacePath: '/unused' })) },
    notifyWorkspacesChanged: vi.fn(),
    config: { roots: ['/tmp'], managerRoot: '/srv/manager-home', idleTimeout: 1000, bufferSize: 10, port: 3000 },
    ...overrides,
  };
}

describe('pimote_create_workspace (kind: agent)', () => {
  async function makeSandbox(): Promise<{
    root: string;
    parentPath: string;
    ports: ManagerToolContext;
    run: (params: unknown) => Promise<{ details?: any; structuredContent: any; isError?: boolean }>;
    cleanup: () => Promise<void>;
  }> {
    const root = await mkdtemp(join(tmpdir(), 'agent-create-'));
    const parentPath = join(root, 'agents');
    await mkdir(parentPath);
    const ports = makePorts({ config: { roots: [root], managerRoot: join(root, 'manager-home'), idleTimeout: 1000, bufferSize: 10, port: 3000 } });
    const { toolDefs, api } = makeFakePi();
    void createManagerExtension(ports)(api);
    const tool = toolNamed(toolDefs, 'pimote_create_workspace');
    return {
      root,
      parentPath,
      ports,
      run: (params: unknown) => tool.execute('call-1', params, undefined, undefined, {}),
      cleanup: () => rm(root, { recursive: true, force: true }),
    };
  }

  it('creates a Git-backed Agent and returns its canonical path', async () => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({
        kind: 'agent',
        name: 'ada',
        parentPath: sandbox.parentPath,
        description: 'helpful agent',
        prompt: 'You are Ada, the debugging specialist.',
      });

      expect(result.isError ?? false).toBe(false);
      const workspacePath = result.structuredContent.workspacePath as string;
      await expect(realpath(join(sandbox.parentPath, 'ada'))).resolves.toBe(workspacePath);
      expect((await runWorkspaceGit(workspacePath, ['rev-parse', '--show-toplevel'])).trim()).toBe(workspacePath);

      expect(await classifyWorkspace(nodeWorkspaceFs, workspacePath)).toEqual({ nature: 'agent', agent: { name: 'ada', description: 'helpful agent' } });
      expect(await readFile(join(workspacePath, 'SOUL.md'), 'utf8')).toBe('You are Ada, the debugging specialist.');
    } finally {
      await sandbox.cleanup();
    }
  });

  it('invalidates workspace-model discovery after creation so workspaces_changed fires', async () => {
    const sandbox = await makeSandbox();
    try {
      await sandbox.run({ kind: 'agent', name: 'ada', parentPath: sandbox.parentPath, description: 'helpful agent' });

      expect(sandbox.ports.repos.invalidateListing).toHaveBeenCalled();
      expect(sandbox.ports.notifyWorkspacesChanged).toHaveBeenCalledWith([await realpath(join(sandbox.parentPath, 'ada'))]);
    } finally {
      await sandbox.cleanup();
    }
  });

  it('writes an empty SOUL.md when prompt is omitted', async () => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({ kind: 'agent', name: 'ada', parentPath: sandbox.parentPath, description: 'helpful agent' });
      expect(result.isError ?? false).toBe(false);
      expect(await readFile(join(result.structuredContent.workspacePath, 'SOUL.md'), 'utf8')).toBe('');
    } finally {
      await sandbox.cleanup();
    }
  });

  it('returns an error and creates nothing when parentPath is not under any scan root', async () => {
    const sandbox = await makeSandbox();
    try {
      const outside = await mkdtemp(join(tmpdir(), 'agent-outside-'));
      try {
        const result = await sandbox.run({ kind: 'agent', name: 'ada', parentPath: outside, description: 'helpful agent' });

        expect(result.isError).toBe(true);
        await expect(stat(join(outside, 'ada'))).rejects.toThrow();
        expect(sandbox.ports.repos.invalidateListing).not.toHaveBeenCalled();
        expect(sandbox.ports.notifyWorkspacesChanged).not.toHaveBeenCalled();
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    } finally {
      await sandbox.cleanup();
    }
  });

  it('rejects a sibling whose path only shares the scan-root prefix', async () => {
    const sandbox = await makeSandbox();
    const sibling = `${sandbox.root}-sibling`;
    try {
      await mkdir(sibling);
      const result = await sandbox.run({ kind: 'agent', name: 'ada', parentPath: sibling, description: 'helpful agent' });
      expect(result.isError).toBe(true);
      await expect(readdir(sibling)).resolves.toEqual([]);
      expect(sandbox.ports.repos.invalidateListing).not.toHaveBeenCalled();
      expect(sandbox.ports.notifyWorkspacesChanged).not.toHaveBeenCalled();
    } finally {
      await sandbox.cleanup();
      await rm(sibling, { recursive: true, force: true });
    }
  });

  it('permits creation directly under a scan root', async () => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({ kind: 'agent', name: 'ada', parentPath: sandbox.root, description: 'helpful agent' });
      expect(result.isError ?? false).toBe(false);
      await expect(realpath(join(sandbox.root, 'ada'))).resolves.toBe(result.structuredContent.workspacePath);
    } finally {
      await sandbox.cleanup();
    }
  });

  it.each(['', '/', '.', '..', '../escape', 'nested/ada'])('rejects invalid basename %j without creating files', async (name) => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({ kind: 'agent', name, parentPath: sandbox.parentPath, description: 'helpful agent' });
      expect(result.isError).toBe(true);
      await expect(readdir(sandbox.parentPath)).resolves.toEqual([]);
      expect(sandbox.ports.repos.invalidateListing).not.toHaveBeenCalled();
      expect(sandbox.ports.notifyWorkspacesChanged).not.toHaveBeenCalled();
    } finally {
      await sandbox.cleanup();
    }
  });

  it('rejects a parent symlink that escapes the canonical scan root', async () => {
    const sandbox = await makeSandbox();
    const outside = await mkdtemp(join(tmpdir(), 'agent-escape-'));
    try {
      const alias = join(sandbox.root, 'escape');
      await symlink(outside, alias);
      const result = await sandbox.run({ kind: 'agent', name: 'ada', parentPath: alias, description: 'helpful agent' });
      expect(result.isError).toBe(true);
      await expect(readdir(outside)).resolves.toEqual([]);
      expect(sandbox.ports.repos.invalidateListing).not.toHaveBeenCalled();
      expect(sandbox.ports.notifyWorkspacesChanged).not.toHaveBeenCalled();
    } finally {
      await sandbox.cleanup();
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('accepts a canonical scan-root alias and returns the real Agent path', async () => {
    const sandbox = await makeSandbox();
    try {
      const alias = join(sandbox.root, 'alias');
      await symlink(sandbox.parentPath, alias);
      sandbox.ports.config.roots = [alias];
      const result = await sandbox.run({ kind: 'agent', name: 'ada', parentPath: sandbox.parentPath, description: 'helpful agent' });
      expect(result.isError ?? false).toBe(false);
      await expect(realpath(join(sandbox.parentPath, 'ada'))).resolves.toBe(result.structuredContent.workspacePath);
    } finally {
      await sandbox.cleanup();
    }
  });

  it('returns an error and leaves the existing workspace untouched on a name collision', async () => {
    const sandbox = await makeSandbox();
    try {
      const existing = join(sandbox.parentPath, 'ada');
      await mkdir(existing);
      await writeFile(join(existing, 'notes.txt'), 'user-owned\n', 'utf8');

      const result = await sandbox.run({ kind: 'agent', name: 'ada', parentPath: sandbox.parentPath, description: 'helpful agent' });

      expect(result.isError).toBe(true);
      // The collision error carries the structural hint (DR-062): the leaf
      // rule and the symlink alternative, at the error site.
      expect(result.structuredContent.error).toContain('leaves');
      expect(result.structuredContent.error).toContain('never nested');
      await expect(readdir(existing)).resolves.toEqual(['notes.txt']);
      await expect(readFile(join(existing, 'notes.txt'), 'utf8')).resolves.toBe('user-owned\n');
      expect(sandbox.ports.repos.invalidateListing).not.toHaveBeenCalled();
      expect(sandbox.ports.notifyWorkspacesChanged).not.toHaveBeenCalled();
    } finally {
      await sandbox.cleanup();
    }
  });

  it('returns an error when creation fails on the filesystem', async () => {
    const sandbox = await makeSandbox();
    try {
      // parentPath is a plain file under the scan root: the workspace cannot be
      // created below it.
      const fileParent = join(sandbox.root, 'a-file');
      await writeFile(fileParent, 'not a directory\n', 'utf8');

      const result = await sandbox.run({ kind: 'agent', name: 'ada', parentPath: fileParent, description: 'helpful agent' });

      expect(result.isError).toBe(true);
      expect(sandbox.ports.repos.invalidateListing).not.toHaveBeenCalled();
      expect(sandbox.ports.notifyWorkspacesChanged).not.toHaveBeenCalled();
    } finally {
      await sandbox.cleanup();
    }
  });
});
