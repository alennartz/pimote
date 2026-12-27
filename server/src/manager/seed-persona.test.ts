import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { seedAgentWorkspace } from './seed.js';

describe('seedAgentWorkspace', () => {
  it('returns the canonical Agent path and preserves its exact SOUL.md on a creation collision', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'seed-agent-test-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const aliasRoot = join(root, 'alias');
    await symlink(root, aliasRoot);
    const soul = '\n  You are Ada.\r\n';
    const canonical = await seedAgentWorkspace(aliasRoot, 'ada', 'Research assistant', soul);
    expect(canonical).toBe(await realpath(join(root, 'ada')));
    await expect(seedAgentWorkspace(root, 'ada', 'Other assistant', 'Other instructions')).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(join(canonical, 'SOUL.md'), 'utf8')).toBe(soul);
  });
});
