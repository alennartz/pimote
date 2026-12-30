import { describe, it, expect } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { seedAgentWorkspace } from './seed.js';
import { runWorkspaceGit } from '../git-process.js';

describe('seedAgentWorkspace', () => {
  it('keeps private Agent state out of Git without hiding the Agent definition', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'seed-agent-test-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const path = await seedAgentWorkspace(root, 'ada', 'Research assistant', 'You are Ada.');
    await mkdir(join(path, '.pimote', 'agent'));
    await writeFile(join(path, '.pimote', 'agent', 'memory.db'), 'private');
    await runWorkspaceGit(path, ['add', '.']);
    const staged = (await runWorkspaceGit(path, ['ls-files'])).trim().split('\n');
    expect(staged).toEqual(['.gitignore', '.pimote/agent.json', 'SOUL.md']);
  });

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
