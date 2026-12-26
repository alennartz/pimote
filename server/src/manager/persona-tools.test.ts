import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorkspaceGit } from '../git-process.js';
import { parsePersonaFrontMatter } from '../workspace-model/marker.js';
import type { WorkspaceInfo } from '../../../shared/dist/index.js';
import { createManagerExtension } from './extension.js';
import type { ManagerToolContext } from './types.js';

// The persona creation path of pimote_create_workspace (DR-062): kind "persona"
// creates <parentPath>/<name>/ with a persona AGENTS.md and a memory.md stub
// and then invalidates workspace-model discovery so workspaces_changed fires.
// Driven through the registered tool surface — what goes in, what comes out,
// what lands on disk.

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
    sessions: {
      getAllSessions: vi.fn(() => []),
      listDiskSessions: vi.fn(async () => []),
      openSession: vi.fn(async () => 'session-new'),
      archiveSessions: vi.fn(async () => []),
      resumeSession: vi.fn(async (sessionId: string) => ({ sessionId, outcome: 'not_found' as const })),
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

describe('pimote_create_workspace (kind: persona)', () => {
  async function makeSandbox(): Promise<{
    root: string;
    parentPath: string;
    ports: ManagerToolContext;
    run: (params: unknown) => Promise<{ details?: any; structuredContent: any; isError?: boolean }>;
    cleanup: () => Promise<void>;
  }> {
    const root = await mkdtemp(join(tmpdir(), 'persona-create-'));
    const parentPath = join(root, 'personas');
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

  it('creates a Git-backed persona with AGENTS.md and memory.md and returns its canonical path', async () => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({
        kind: 'persona',
        name: 'ada',
        parentPath: sandbox.parentPath,
        description: 'helpful agent',
        prompt: 'You are Ada, the debugging specialist.',
      });

      expect(result.isError ?? false).toBe(false);
      const workspacePath = result.structuredContent.workspacePath as string;
      await expect(realpath(join(sandbox.parentPath, 'ada'))).resolves.toBe(workspacePath);
      expect((await runWorkspaceGit(workspacePath, ['rev-parse', '--show-toplevel'])).trim()).toBe(workspacePath);

      // AGENTS.md front matter carries the persona name and description —
      // parseable by the workspace model's persona marker.
      const agents = await readFile(join(workspacePath, 'AGENTS.md'), 'utf8');
      expect(parsePersonaFrontMatter(agents)).toEqual({ name: 'ada', description: 'helpful agent' });
      // The body folds in the caller prompt and keeps the maintain-memory.md
      // instruction of the persona prompt template.
      expect(agents).toContain('You are Ada, the debugging specialist.');
      expect(agents).toContain('memory.md');

      await expect(stat(join(workspacePath, 'memory.md'))).resolves.toBeTruthy();
    } finally {
      await sandbox.cleanup();
    }
  });

  it('invalidates workspace-model discovery after creation so workspaces_changed fires', async () => {
    const sandbox = await makeSandbox();
    try {
      await sandbox.run({ kind: 'persona', name: 'ada', parentPath: sandbox.parentPath, description: 'helpful agent' });

      expect(sandbox.ports.repos.invalidateListing).toHaveBeenCalled();
      expect(sandbox.ports.notifyWorkspacesChanged).toHaveBeenCalledWith([await realpath(join(sandbox.parentPath, 'ada'))]);
    } finally {
      await sandbox.cleanup();
    }
  });

  it('uses the persona template when prompt is omitted', async () => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({ kind: 'persona', name: 'ada', parentPath: sandbox.parentPath, description: 'helpful agent' });
      expect(result.isError ?? false).toBe(false);
      const agents = await readFile(join(result.structuredContent.workspacePath, 'AGENTS.md'), 'utf8');
      expect(parsePersonaFrontMatter(agents)).toEqual({ name: 'ada', description: 'helpful agent' });
      expect(agents).toContain('memory.md');
      await expect(stat(join(result.structuredContent.workspacePath, 'memory.md'))).resolves.toBeTruthy();
    } finally {
      await sandbox.cleanup();
    }
  });

  it('returns an error and creates nothing when parentPath is not under any scan root', async () => {
    const sandbox = await makeSandbox();
    try {
      const outside = await mkdtemp(join(tmpdir(), 'persona-outside-'));
      try {
        const result = await sandbox.run({ kind: 'persona', name: 'ada', parentPath: outside, description: 'helpful agent' });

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
      const result = await sandbox.run({ kind: 'persona', name: 'ada', parentPath: sibling, description: 'helpful agent' });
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
      const result = await sandbox.run({ kind: 'persona', name: 'ada', parentPath: sandbox.root, description: 'helpful agent' });
      expect(result.isError ?? false).toBe(false);
      await expect(realpath(join(sandbox.root, 'ada'))).resolves.toBe(result.structuredContent.workspacePath);
    } finally {
      await sandbox.cleanup();
    }
  });

  it.each(['', '/', '.', '..', '../escape', 'nested/ada'])('rejects invalid basename %j without creating files', async (name) => {
    const sandbox = await makeSandbox();
    try {
      const result = await sandbox.run({ kind: 'persona', name, parentPath: sandbox.parentPath, description: 'helpful agent' });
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
    const outside = await mkdtemp(join(tmpdir(), 'persona-escape-'));
    try {
      const alias = join(sandbox.root, 'escape');
      await symlink(outside, alias);
      const result = await sandbox.run({ kind: 'persona', name: 'ada', parentPath: alias, description: 'helpful agent' });
      expect(result.isError).toBe(true);
      await expect(readdir(outside)).resolves.toEqual([]);
      expect(sandbox.ports.repos.invalidateListing).not.toHaveBeenCalled();
      expect(sandbox.ports.notifyWorkspacesChanged).not.toHaveBeenCalled();
    } finally {
      await sandbox.cleanup();
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('accepts a canonical scan-root alias and returns the real persona path', async () => {
    const sandbox = await makeSandbox();
    try {
      const alias = join(sandbox.root, 'alias');
      await symlink(sandbox.parentPath, alias);
      sandbox.ports.config.roots = [alias];
      const result = await sandbox.run({ kind: 'persona', name: 'ada', parentPath: sandbox.parentPath, description: 'helpful agent' });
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

      const result = await sandbox.run({ kind: 'persona', name: 'ada', parentPath: sandbox.parentPath, description: 'helpful agent' });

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

      const result = await sandbox.run({ kind: 'persona', name: 'ada', parentPath: fileParent, description: 'helpful agent' });

      expect(result.isError).toBe(true);
      expect(sandbox.ports.repos.invalidateListing).not.toHaveBeenCalled();
      expect(sandbox.ports.notifyWorkspacesChanged).not.toHaveBeenCalled();
    } finally {
      await sandbox.cleanup();
    }
  });
});
