import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkspaceRegistry } from './workspace-registry.js';
import { getGitBranch, getGitScope } from './git-branch.js';

const exec = promisify(execFile);
const tempDirs: Array<string> = [];
const git = (cwd: string, args: Array<string>) => exec('git', args, { cwd });

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('Git branch scope', () => {
  it('confirms a detached HEAD rather than inferring it from a missing branch name', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'git-detached-scope-'));
    tempDirs.push(cwd);
    await git(cwd, ['-c', 'init.defaultBranch=main', 'init']);
    await git(cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'initial']);
    expect(await getGitScope(cwd)).toBe('checkout');
    await git(cwd, ['checkout', '--detach']);
    expect(await getGitScope(cwd)).toBe('detached');
  });

  it('distinguishes named and detached checkouts, hubs, non-Git workspaces, and unavailable Git', async () => {
    const root = await mkdtemp(join(tmpdir(), 'git-branch-scope-'));
    tempDirs.push(root);
    const repo = join(root, 'repo');
    const plain = join(root, 'plain');
    const hub = join(root, 'hub');
    const broken = join(root, 'broken');
    await Promise.all([repo, plain, hub, broken].map((path) => mkdir(path)));
    await git(repo, ['-c', 'init.defaultBranch=main', 'init']);
    await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'initial']);
    await symlink(repo, join(hub, 'member'));
    await writeFile(join(broken, '.git'), `gitdir: ${join(root, 'missing')}\n`);
    const workspaces = {
      readHistoryWorkspace: async () => ({ kind: 'found', value: { path: hub, members: [{ name: 'member', path: repo, representation: 'symlink' }] } }),
    } as unknown as Pick<WorkspaceRegistry, 'readHistoryWorkspace'>;
    expect(await getGitBranch(repo)).toBe('main');
    expect(await getGitScope(repo)).toBe('checkout');
    await git(repo, ['checkout', '--detach']);
    expect(await getGitBranch(repo)).toBeNull();
    expect(await getGitScope(repo)).toBe('detached');
    expect(await getGitScope(hub, workspaces)).toBe('hub');
    expect(await getGitScope(plain)).toBe('none');
    expect(await getGitScope(broken)).toBe('unavailable');
  });
});
