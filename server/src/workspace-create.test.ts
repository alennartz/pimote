import { describe, expect, it } from 'vitest';
import { mkdir, readFile, realpath, rm, symlink, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceInfo } from '../../shared/dist/index.js';
import { WorkspaceListing } from './workspace-listing.js';
import { createCodeWorkspace } from './workspace-create.js';
import { ConversationRecords } from './conversation-records.js';
import { ConversationSummaryIndex, sessionDirFor } from './conversation-summaries.js';

function row(path: string): WorkspaceInfo {
  return {
    path,
    name: path.split('/').at(-1) ?? path,
    nature: 'code',
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeConversationCount: 0,
    externalProcessCount: 0,
  };
}

describe('createCodeWorkspace()', () => {
  it('canonicalizes the built-in workspace path reached through a root alias', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'workspace-create-test-'));
    try {
      const actualRoot = join(tempDir, 'root');
      const aliasRoot = join(tempDir, 'root-alias');
      await mkdir(actualRoot);
      await symlink(actualRoot, aliasRoot);

      const created = await createCodeWorkspace(aliasRoot, 'custom', 'Created by the test.');
      const canonical = await realpath(join(aliasRoot, 'custom'));

      expect(created.workspacePath).toBe(canonical);
      expect(created.workspacePath).toBe(join(actualRoot, 'custom'));
      await expect(readFile(join(canonical, 'AGENTS.md'), 'utf8')).resolves.toContain('Created by the test.');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('hands the canonical core-created path to the delta boundary', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'workspace-delta-test-'));
    try {
      const actualRoot = join(tempDir, 'root');
      const aliasRoot = join(tempDir, 'root-alias');
      await mkdir(actualRoot);
      await symlink(actualRoot, aliasRoot);

      const created = await createCodeWorkspace(aliasRoot, 'custom');
      const canonical = await realpath(join(aliasRoot, 'custom'));
      const listing = new WorkspaceListing({
        listRows: async () => [row(canonical)],
        enrichRows: async () => {},
        conversationSummaries: { listMany: async () => new Map() },
        archivedLookup: () => new Map(),
        listLiveConversations: () => [],
      });

      const delta = await listing.buildDelta([created.workspacePath], []);

      expect(delta.changed.map((workspace) => workspace.path)).toEqual([canonical]);
      expect(delta.removedPaths).toEqual([]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('makes conversation records available through the canonical creation path', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'workspace-record-test-'));
    try {
      const actualRoot = join(tempDir, 'root');
      const aliasRoot = join(tempDir, 'root-alias');
      const agentDir = join(tempDir, 'agent');
      await mkdir(actualRoot);
      await symlink(actualRoot, aliasRoot);

      const created = await createCodeWorkspace(aliasRoot, 'custom');
      const aliasPath = join(aliasRoot, 'custom');
      const canonicalPath = await realpath(aliasPath);
      const sessionDir = sessionDirFor(canonicalPath, agentDir);
      const aliasSessionDir = sessionDirFor(aliasPath, agentDir);
      const sessionPath = join(sessionDir, 'conversation-1.jsonl');
      expect(aliasPath).not.toBe(canonicalPath);
      expect(aliasSessionDir).not.toBe(sessionDir);
      expect(created.workspacePath).toBe(canonicalPath);
      await mkdir(sessionDir, { recursive: true });
      await writeFile(sessionPath, JSON.stringify({ type: 'session', id: 'conversation-1', timestamp: '2026-01-01T00:00:00.000Z', cwd: canonicalPath }) + '\n', 'utf8');

      const records = new ConversationRecords(new ConversationSummaryIndex(agentDir));

      await expect(records.resolveConversationPath(canonicalPath, 'conversation-1')).resolves.toBe(sessionPath);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
