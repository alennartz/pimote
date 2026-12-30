import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorkspaceGit } from '../git-process.js';
import { classifyWorkspace, nodeWorkspaceFs } from '../workspace-model/index.js';
import { seedManagerRoot } from './seed.js';

describe('seedManagerRoot', () => {
  it('provisions a Git-backed Manager with private local state and preserves custom instructions across boots', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'manager-seed-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await seedManagerRoot(root);
    expect(await classifyWorkspace(nodeWorkspaceFs, root)).toMatchObject({ nature: 'agent', agent: { name: 'manager' } });
    expect(await readFile(join(root, 'SOUL.md'), 'utf8')).toContain('Pimote');
    await expect(stat(join(root, 'AGENTS.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(root, 'memory.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await runWorkspaceGit(root, ['check-ignore', '.pimote/agent/private.db', '.pimote/agent.json'])).trim()).toBe('.pimote/agent/private.db');
    await writeFile(join(root, 'SOUL.md'), 'Custom instructions');
    await seedManagerRoot(root);
    expect(await readFile(join(root, 'SOUL.md'), 'utf8')).toBe('Custom instructions');
  });

  it('leaves legacy Manager files untouched without importing them', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'manager-seed-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'AGENTS.md'), 'Legacy instructions');
    await writeFile(join(root, 'memory.md'), 'Legacy notes');
    await seedManagerRoot(root);
    expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toBe('Legacy instructions');
    expect(await readFile(join(root, 'memory.md'), 'utf8')).toBe('Legacy notes');
    expect(await readFile(join(root, 'SOUL.md'), 'utf8')).not.toContain('Legacy');
  });
});
