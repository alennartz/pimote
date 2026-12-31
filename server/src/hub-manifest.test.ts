import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceRegistry } from './workspace-registry.js';
import { RepoIndex } from './repo-index.js';
import { runWorkspaceGit } from './git-process.js';
import { readHubMembers } from './hub-manifest.js';
import { seedLegacyWorktreeHub } from '../test-utils/legacy-worktree-hub.js';

const manifest = '.pimote-hub.json';
const generated = ['.gitignore', manifest, 'AGENTS.md'];
let temp: string;
let root: string;
let api: string;
let web: string;
let registry: WorkspaceRegistry;

function git(path: string, ...args: Array<string>) {
  return runWorkspaceGit(path, ['-c', 'user.name=Tester', '-c', 'user.email=test@example.com', ...args]);
}

async function repo(path: string) {
  await mkdir(path, { recursive: true });
  await git(path, 'init', '-b', 'main');
  await git(path, 'commit', '--allow-empty', '-m', 'seed');
  return path;
}

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'primary-hub-'));
  root = join(temp, 'scan');
  api = await repo(join(root, 'api'));
  web = await repo(join(root, 'other projects', 'web'));
  const index = new RepoIndex([root]);
  registry = new WorkspaceRegistry(index, join(temp, 'registry'), index);
});

afterEach(async () => {
  await rm(temp, { recursive: true, force: true });
});

async function create() {
  return (await registry.createHub({ root, name: 'product', memberPaths: [api], body: 'Custom instructions.' })).path;
}

describe('primary hub history', () => {
  it('starts with only generated files committed and records each membership change without committing links or unrelated staged edits', async () => {
    const hub = await create();
    expect((await git(hub, 'ls-tree', '--name-only', 'HEAD')).trim().split('\n')).toEqual(generated);
    expect(await git(hub, 'status', '--porcelain')).toBe('');
    expect(await git(hub, 'show', 'HEAD:AGENTS.md')).toContain('Custom instructions.');
    expect(JSON.parse(await git(hub, 'show', `HEAD:${manifest}`)).members).toEqual([{ name: 'api', source: '../api' }]);

    const notes = join(hub, 'notes.txt');
    await writeFile(notes, 'staged');
    await git(hub, 'add', '--', 'notes.txt');
    await writeFile(notes, 'unstaged');
    await registry.addMember(hub, web);
    expect(JSON.parse(await git(hub, 'show', `HEAD:${manifest}`)).members).toContainEqual({ name: 'web', source: '../other projects/web' });
    expect(await git(hub, 'show', 'HEAD:.gitignore')).toContain('/web\n');
    expect(await git(hub, 'show', 'HEAD:AGENTS.md')).toContain('web (code)');
    await registry.removeMember(hub, api);
    expect(JSON.parse(await git(hub, 'show', `HEAD:${manifest}`)).members).toEqual([{ name: 'web', source: '../other projects/web' }]);
    expect(await git(hub, 'show', 'HEAD:AGENTS.md')).not.toContain('api (code)');
    expect(await git(hub, 'show', 'HEAD:.gitignore')).not.toContain('/api\n');
    expect((await git(hub, 'rev-list', '--count', 'HEAD')).trim()).toBe('3');
    expect((await git(hub, 'ls-tree', '--name-only', 'HEAD')).trim().split('\n')).toEqual(generated);
    expect(await git(hub, 'status', '--porcelain')).toBe('AM notes.txt\n');
    expect(await git(hub, 'show', ':notes.txt')).toBe('staged');
    expect(await readFile(notes, 'utf8')).toBe('unstaged');
  });

  it('retains the hub after removing its last member and can add an Agent', async () => {
    const agent = join(root, 'designer');
    await mkdir(agent);
    await writeFile(join(agent, 'SOUL.md'), 'Design.');
    const hub = await create();
    await registry.removeMember(hub, api);
    expect((await registry.listLazy()).find((row) => row.path === hub)?.hub?.representation).toBe('symlink');
    await registry.addMember(hub, agent);
    expect(await readlink(join(hub, 'designer'))).toBe(agent);
    expect(await git(hub, 'show', 'HEAD:AGENTS.md')).toContain('designer (Agent)');
    expect(await git(hub, 'status', '--porcelain')).toBe('');
  });

  it('removes only the obsolete managed line when a former member is now a code repository', async () => {
    const hub = await create();
    const file = join(hub, 'AGENTS.md');
    const obsolete = '- api (persona): always spin a sub-agent in this workspace to interact with it.';
    const edited = obsolete + ' Keep this note.';
    const markdown = (await readFile(file, 'utf8')).replace(/^- api .*$/m, obsolete + '\n' + edited) + obsolete + '\n';
    await writeFile(file, markdown);
    await git(hub, 'commit', '-am', 'Existing instructions');
    await writeFile(join(api, 'AGENTS.md'), '---\nkind: persona\n---\n');
    await registry.removeMember(hub, api);
    expect(await readFile(file, 'utf8')).toBe(markdown.replace(obsolete + '\n', ''));
    expect(await readFile(join(api, 'AGENTS.md'), 'utf8')).toContain('kind: persona');
  });

  it.each(generated)('refuses to overwrite or commit user edits to %s before touching links', async (file) => {
    const hub = await create();
    const path = join(hub, file);
    const edited = `${await readFile(path, 'utf8')}\n`;
    await writeFile(path, edited);
    if (file === '.gitignore') {
      await git(hub, 'add', '--', file);
    }
    await expect(registry.addMember(hub, web)).rejects.toThrow();
    await expect(registry.removeMember(hub, api)).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(edited);
    expect(await readlink(join(hub, 'api'))).toBe(api);
    await expect(readlink(join(hub, 'web'))).rejects.toThrow();
  });

  it('does not follow replaced instruction files or remove a member whose link now points elsewhere', async () => {
    const hub = await create();
    const instructions = join(hub, 'AGENTS.md');
    const external = join(temp, 'instructions');
    const before = await readFile(instructions, 'utf8');
    await writeFile(external, before);
    await rm(instructions);
    await symlink(external, instructions);
    await expect(registry.addMember(hub, web)).rejects.toThrow();
    expect(await readFile(external, 'utf8')).toBe(before);
    await rm(instructions);
    await writeFile(instructions, before);
    const link = join(hub, 'api');
    await rm(link);
    await symlink(web, link);
    await expect(registry.removeMember(hub, web)).rejects.toThrow();
    expect(await readlink(link)).toBe(web);
  });

  it('does not commit through a gitfile pointing into another repository', async () => {
    const hub = await create();
    const other = join(temp, 'other');
    await git(root, 'clone', hub, other);
    const before = await git(other, 'rev-parse', 'HEAD');
    await rm(join(hub, '.git'), { recursive: true });
    await writeFile(join(hub, '.git'), `gitdir: ${join(other, '.git')}\n`);
    await expect(registry.addMember(hub, web)).rejects.toThrow();
    expect(await git(other, 'rev-parse', 'HEAD')).toBe(before);
    await expect(readlink(join(hub, 'web'))).rejects.toThrow();
  });

  it('keeps committed custom prose and refuses hidden edits even when Git status is clean', async () => {
    const hub = await create();
    const instructions = join(hub, 'AGENTS.md');
    await writeFile(instructions, 'Shared custom instructions.\n');
    await git(hub, 'commit', '-am', 'customize instructions');
    await git(hub, 'update-index', '--assume-unchanged', 'AGENTS.md');
    await writeFile(instructions, 'Private draft.\n');
    await expect(registry.removeMember(hub, api)).rejects.toThrow();
    expect(await readFile(instructions, 'utf8')).toBe('Private draft.\n');
    await git(hub, 'update-index', '--no-assume-unchanged', 'AGENTS.md');
    await git(hub, 'restore', '--', 'AGENTS.md');
    await registry.addMember(hub, web);
    expect(await git(hub, 'show', 'HEAD:AGENTS.md')).toContain('Shared custom instructions.\n');
  });

  it('rolls back both kinds of membership edit if the Git commit fails', async () => {
    const hub = await create();
    const hook = join(hub, '.git', 'hooks', 'pre-commit');
    await writeFile(hook, '#!/bin/sh\nexit 1\n');
    await chmod(hook, 0o755);
    await git(hub, 'config', 'core.hooksPath', join(hub, '.git', 'hooks'));
    await expect(registry.addMember(hub, web)).rejects.toThrow();
    await expect(registry.removeMember(hub, api)).rejects.toThrow();
    expect(await readlink(join(hub, 'api'))).toBe(api);
    await expect(readlink(join(hub, 'web'))).rejects.toThrow();
    expect(await git(hub, 'status', '--porcelain')).toBe('');
  });

  it('does not reinterpret a tracked manifest as authorization for worktree management', async () => {
    const hub = await create();
    await writeFile(join(hub, manifest), '{"memberRepresentation":"worktree"}');
    await expect(registry.addMember(hub, web)).rejects.toThrow();
    await expect(registry.disbandHub(hub)).rejects.toThrow();
    expect(await readlink(join(hub, 'api'))).toBe(api);
  });

  it('will not disband a legacy hub while another checkout depends on its Git repository', async () => {
    const hub = join(root, 'legacy');
    await seedLegacyWorktreeHub(hub, [api]);
    const dependent = join(temp, 'dependent');
    await git(hub, 'worktree', 'add', '--detach', dependent, 'HEAD');
    await expect(registry.disbandHub(hub)).rejects.toThrow(/worktree|checkout/i);
    expect((await git(dependent, 'rev-parse', 'HEAD')).trim()).toBe((await git(hub, 'rev-parse', 'HEAD')).trim());
  });
});

describe('task hub membership', () => {
  it('reads the selected checkout commit, not dirty files, and resolves members relative to the primary', async () => {
    const hub = await create();
    const checkout = join(temp, 'tasks', 'product');
    await git(hub, 'worktree', 'add', '--detach', checkout, 'HEAD');
    await registry.addMember(hub, web);
    await writeFile(join(checkout, manifest), '{}');
    expect(await readHubMembers(hub, checkout)).toEqual([{ name: 'api', source: api }]);
    expect(await readHubMembers(hub, hub, (await git(checkout, 'rev-parse', 'HEAD')).trim())).toEqual([{ name: 'api', source: api }]);
    await expect(readHubMembers(hub, hub, '--help')).rejects.toThrow();
    expect(await readHubMembers(hub, hub)).toEqual([
      { name: 'api', source: api },
      { name: 'web', source: web },
    ]);
  });

  it('uses live legacy shortcuts, including aliases outside managed prose, without writing to either checkout', async () => {
    const hub = await repo(join(root, 'legacy'));
    await writeFile(join(hub, 'AGENTS.md'), '# My hub\n- custom link\n');
    await symlink(api, join(hub, 'backend'));
    await symlink(join(hub, 'AGENTS.md'), join(hub, 'notes'));
    await symlink('loop', join(hub, 'loop'));
    const checkout = join(temp, 'task');
    await git(hub, 'worktree', 'add', '--detach', checkout, 'HEAD');
    const before = await git(hub, 'status', '--porcelain');
    expect(await readHubMembers(hub, checkout)).toEqual([{ name: 'backend', source: api }]);
    expect(await git(hub, 'status', '--porcelain')).toBe(before);
    expect(await git(checkout, 'status', '--porcelain')).toBe('');
    expect(await readHubMembers(api, api)).toBeUndefined();
    const old = join(root, 'old');
    await seedLegacyWorktreeHub(old, [api]);
    await expect(readHubMembers(old, old)).rejects.toThrow(/worktree/i);
    await rm(join(old, manifest));
    await expect(readHubMembers(old, old)).rejects.toThrow(/worktree/i);
  });

  it('rejects unsafe committed manifest data rather than falling back to live links', async () => {
    const hub = await create();
    for (const members of [
      [{ name: '../escape', source: '../api' }],
      [{ name: '.git', source: '../api' }],
      [{ name: 'api', source: api }],
      [{ name: 'api', source: '.' }],
      [
        { name: 'api', source: '../api' },
        { name: 'api', source: '../other projects/web' },
      ],
    ]) {
      await writeFile(join(hub, manifest), JSON.stringify({ version: 1, members }));
      await git(hub, 'commit', '-am', 'edited manifest');
      await expect(readHubMembers(hub, hub)).rejects.toThrow();
    }
  });
});
