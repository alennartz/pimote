import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRecorderGit } from './git-process.js';
import { addWorktree, checkRemoval, inspectRepo, readHead, removeWorktree, resolveBranch, resolveCommit } from './task-git.js';

async function git(cwd: string, ...args: Array<string>) {
  return (await runRecorderGit(cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { isolateEnvironment: true })).toString().trim();
}

let root: string;
let source: string;
let task: string;
let base: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'task-git-')));
  source = join(root, 'primary');
  task = join(root, 'task checkout');
  await git(root, 'init', '-q', '-b', 'main', source);
  await writeFile(join(source, 'file'), 'original');
  await writeFile(join(source, '.gitignore'), '/api\n/web\n*.local\n');
  await git(source, 'add', '.');
  await git(source, 'commit', '-qm', 'baseline');
  base = await git(source, 'rev-parse', 'HEAD');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('task starting points', () => {
  it('prefers the origin default, then main, master and the checked-out branch without contacting a remote', async () => {
    await git(source, 'switch', '-qc', 'working');
    await git(source, 'branch', 'master');
    await git(source, 'commit', '--allow-empty', '-qm', 'remote tip');
    const tip = await git(source, 'rev-parse', 'HEAD');
    await git(source, 'update-ref', 'refs/remotes/origin/trunk', tip);
    await git(source, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    const choices = await inspectRepo(source);
    expect(choices.defaultBranch).toBe('origin/trunk');
    expect(choices.branches).toEqual(expect.arrayContaining(['main', 'master', 'working', 'origin/trunk']));
    expect(choices.branches).not.toContain('origin/HEAD');
    expect(await resolveBranch(source, choices.defaultBranch)).toBe(tip);
    await git(source, 'branch', 'trunk', base);
    expect((await inspectRepo(source)).defaultBranch).toBe('trunk');
    expect(await resolveBranch(source, 'trunk')).toBe(base);
    await git(source, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
    expect((await inspectRepo(source)).defaultBranch).toBe('main');
    await git(source, 'branch', '-d', 'main');
    expect((await inspectRepo(source)).defaultBranch).toBe('master');
    await git(source, 'branch', '-d', 'master');
    expect((await inspectRepo(source)).defaultBranch).toBe('working');
  });

  it('resolves exact branch names and full commit IDs, not options, rev expressions, tags or non-commits', async () => {
    await git(source, 'tag', '-a', 'release', '-m', 'tag');
    for (const name of ['HEAD', '@{-1}', 'main^{commit}', '--help', 'refs/heads/main', 'release', base]) {
      await expect(resolveBranch(source, name)).rejects.toThrow();
    }
    expect(await resolveCommit(source, base)).toBe(base);
    for (const id of ['HEAD', base.slice(0, 10), `${base}^0`, '0'.repeat(base.length), await git(source, 'rev-parse', 'release'), await git(source, 'rev-parse', 'HEAD:file')]) {
      await expect(resolveCommit(source, id)).rejects.toThrow();
      await expect(addWorktree(source, task, id)).rejects.toThrow();
    }
    await expect(lstat(task)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('checks out only the requested commit detached, preserving primary edits and all user branches', async () => {
    await writeFile(join(source, 'file'), 'next');
    await git(source, 'commit', '-qam', 'next');
    await writeFile(join(source, 'file'), 'private');
    vi.stubEnv('GIT_DIR', join(root, 'elsewhere'));
    vi.stubEnv('GIT_WORK_TREE', source);
    vi.stubEnv('GIT_INDEX_FILE', join(root, 'index'));
    expect(await readHead(source, source)).toEqual({ commit: await git(source, 'rev-parse', 'HEAD'), branch: 'main' });
    await addWorktree(source, task, base);
    expect(await readHead(source, task)).toEqual({ commit: base });
    expect(await readFile(join(task, 'file'), 'utf8')).toBe('original');
    await git(task, 'switch', '-qc', 'feature');
    expect(await readHead(source, task)).toEqual({ commit: base, branch: 'feature' });
    await removeWorktree(source, task, base);
    await expect(lstat(task)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await git(source, 'branch', '--list', '--format=%(refname:short)')).toBe('feature\nmain');
    expect(await readFile(join(source, 'file'), 'utf8')).toBe('private');
  });
});

describe('task checkout identity', () => {
  it('rejects existing destinations, symlinked parents and sources merely inside another repository', async () => {
    await mkdir(task);
    await expect(addWorktree(source, task, base)).rejects.toThrow();
    const alias = join(root, 'alias');
    await symlink(task, alias);
    await expect(addWorktree(source, join(alias, 'new'), base)).rejects.toThrow();
    await expect(lstat(join(task, 'new'))).rejects.toThrow();
    const nested = join(source, 'nested');
    await mkdir(nested);
    await expect(inspectRepo(nested)).rejects.toThrow();
    await expect(readHead(nested, nested)).rejects.toThrow();
    await expect(removeWorktree(source, source)).rejects.toThrow();
  });

  it('rejects a different repository, symlink substitution and crossed worktree registrations', async () => {
    const other = join(root, 'second');
    const sibling = join(root, 'sibling');
    const alias = join(root, 'alias');
    await git(root, 'clone', '-q', source, other);
    await addWorktree(source, task, base);
    await addWorktree(source, sibling, base);
    await symlink(task, alias);
    await expect(readHead(other, task)).rejects.toThrow();
    await expect(removeWorktree(other, task)).rejects.toThrow();
    await expect(removeWorktree(source, alias)).rejects.toThrow();
    await writeFile(join(task, '.git'), await readFile(join(sibling, '.git')));
    await expect(readHead(source, task)).rejects.toThrow();
    await expect(removeWorktree(source, task)).rejects.toThrow();
    expect(await readFile(join(task, 'file'), 'utf8')).toBe('original');
  });
});

describe('safe task retirement', () => {
  beforeEach(async () => {
    await addWorktree(source, task, base);
  });

  it.each(['staged', 'unstaged', 'untracked', 'assume-unchanged', 'skip-worktree'])('preserves %s edits even after an earlier clean check', async (kind) => {
    await git(task, 'config', 'status.showUntrackedFiles', 'no');
    const expected = await checkRemoval(source, task);
    if (kind === 'assume-unchanged' || kind === 'skip-worktree') {
      await git(task, 'update-index', `--${kind}`, 'file');
    }
    const name = kind === 'untracked' ? 'new\nfile' : 'file';
    await writeFile(join(task, name), 'important');
    if (kind === 'staged') {
      await git(task, 'add', name);
    }
    await expect(checkRemoval(source, task)).rejects.toThrow();
    await expect(removeWorktree(source, task, expected)).rejects.toThrow();
    expect(await readFile(join(task, name), 'utf8')).toBe('important');
  });

  it('removes a worktree with ignored files and directories', async () => {
    await mkdir(join(task, 'build.local'));
    await writeFile(join(task, 'build.local', 'output'), 'generated');
    await writeFile(join(task, 'cache.local'), 'generated');
    await removeWorktree(source, task, await checkRemoval(source, task));
    await expect(readFile(join(task, 'file'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('distinguishes ignored output from hub members and their replacements', async () => {
    await symlink(source, join(task, 'web'));
    await addWorktree(source, join(task, 'api'), base);
    const check = () => checkRemoval(source, task, undefined, ['api', 'web']);
    expect(await check()).toBe(base);
    await expect(removeWorktree(source, task)).rejects.toThrow();
    await mkdir(join(task, 'other'));
    await writeFile(join(task, 'other', 'secret.local'), 'ignored nested file');
    await writeFile(join(task, 'api.local'), 'ignored sibling');
    expect(await check()).toBe(base);
    await rm(join(task, 'web'));
    await writeFile(join(task, 'web'), 'ignored replacement');
    await expect(check()).rejects.toThrow();
    await rm(join(task, 'web'));
    await writeFile(join(task, 'extra'), 'untracked');
    await expect(checkRemoval(source, task, undefined, ['api', 'web', 'extra'])).rejects.toThrow();
    await rm(join(task, 'extra'));
    await writeFile(join(task, 'file'), 'tracked');
    await expect(checkRemoval(source, task, undefined, ['api', 'web', 'file'])).rejects.toThrow();
  });

  it('leaves locked checkouts and in-progress Git operations intact even with clean files', async () => {
    await git(source, 'worktree', 'lock', task);
    await expect(checkRemoval(source, task)).rejects.toThrow();
    await git(source, 'worktree', 'unlock', task);
    await git(source, 'commit', '--allow-empty', '-qm', 'next');
    await git(task, 'merge', '--no-commit', '--no-ff', 'main');
    expect(await git(task, 'status', '--porcelain')).toBe('');
    await expect(removeWorktree(source, task)).rejects.toThrow();
    await git(task, 'merge', '--abort');
    expect(await checkRemoval(source, task)).toBe(base);
  });

  it('requires branch protection even if another task or tag retains the detached tip, and rejects a changed tip', async () => {
    await git(task, 'commit', '--allow-empty', '-qm', 'detached');
    const head = await git(task, 'rev-parse', 'HEAD');
    await git(task, 'tag', 'copy');
    await addWorktree(source, join(root, 'stacked'), head);
    await expect(checkRemoval(source, task)).rejects.toThrow();
    await expect(removeWorktree(source, task)).rejects.toThrow();
    await git(source, 'update-ref', 'refs/remotes/origin/feature', head);
    await expect(checkRemoval(source, task)).rejects.toThrow(/origin\/feature.*not merged into main/);
    await git(source, 'merge', '--ff-only', head);
    expect(await checkRemoval(source, task)).toBe(head);
    await expect(removeWorktree(source, task, base)).rejects.toThrow();
    await removeWorktree(source, task, head);
  });

  it('archives a rebased and fast-forwarded tip without backing up the old history', async () => {
    await writeFile(join(task, 'file'), 'finished');
    await git(task, 'commit', '-qam', 'work');
    await git(source, 'commit', '--allow-empty', '-qm', 'concurrent work');
    await git(task, 'rebase', 'main');
    await git(source, 'merge', '--ff-only', await git(task, 'rev-parse', 'HEAD'));
    await removeWorktree(source, task);
    expect(await git(source, 'for-each-ref', 'refs/pimote/archived')).toBe('');
  });

  it('archives a verified squash even after amending the original commit', async () => {
    await writeFile(join(task, 'file'), 'draft');
    await git(task, 'commit', '-qam', 'draft');
    await writeFile(join(task, 'file'), 'finished');
    await git(task, 'commit', '--amend', '-qam', 'finished');
    await git(source, 'merge', '--squash', await git(task, 'rev-parse', 'HEAD'));
    await git(source, 'commit', '-qm', 'squashed');
    const landed = await git(source, 'rev-parse', 'HEAD');
    await removeWorktree(source, task, undefined, landed);
    expect(await git(source, 'for-each-ref', 'refs/pimote/archived')).toBe('');
  });

  it('rejects partial squashes and conflict resolutions even when the resolved tree matches HEAD', async () => {
    await writeFile(join(task, 'file'), 'task');
    await git(task, 'commit', '-qam', 'task');
    const first = await git(task, 'rev-parse', 'HEAD');
    await git(source, 'merge', '--squash', first);
    await git(source, 'commit', '-qm', 'partial');
    const partial = await git(source, 'rev-parse', 'HEAD');
    await writeFile(join(task, 'file'), 'finished');
    await git(task, 'commit', '-qam', 'more work');
    await expect(checkRemoval(source, task, partial)).rejects.toThrow(/could not verify.*squash/i);
    await writeFile(join(source, 'file'), 'finished');
    await git(source, 'commit', '-qam', 'manual resolution');
    await expect(checkRemoval(source, task, await git(source, 'rev-parse', 'HEAD'))).rejects.toThrow();
  });

  it('accepts a verified squash, not an unrelated or dangling landed ID, and returns the actual final commit', async () => {
    await writeFile(join(task, 'file'), 'finished');
    await git(task, 'commit', '-qam', 'finished');
    const head = await git(task, 'rev-parse', 'HEAD');
    await expect(checkRemoval(source, task, base)).rejects.toThrow();
    await expect(checkRemoval(source, task, head)).rejects.toThrow();
    await git(source, 'switch', '-qc', 'integration');
    await writeFile(join(source, 'unrelated'), 'another task');
    await git(source, 'add', 'unrelated');
    await git(source, 'commit', '-qm', 'concurrent work');
    await git(source, 'merge', '--squash', head);
    await git(source, 'commit', '-qm', 'squashed');
    const landed = await git(source, 'rev-parse', 'HEAD');
    await git(source, 'commit', '--allow-empty', '-qm', 'later work');
    expect(landed).not.toBe(head);
    await expect(checkRemoval(source, task, landed)).rejects.toThrow(/could not verify.*squash/i);
    await git(source, 'switch', '-q', 'main');
    await git(source, 'merge', '--ff-only', 'integration');
    await expect(checkRemoval(source, task)).rejects.toThrow();
    expect(await checkRemoval(source, task, landed)).toBe(head);
    await removeWorktree(source, task, head, landed);
    await addWorktree(source, task, head);
    expect(await readHead(source, task)).toEqual({ commit: head });
  });
});
