import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TaskWorkspaces } from './task-workspaces.js';

function git(cwd: string, ...args: Array<string>) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}
async function repo(dir: string, files: Record<string, string> = { file: 'committed' }) {
  await mkdir(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.org');
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(dir, name), body);
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'baseline');
  return dir;
}

describe('task workspace lifecycle', () => {
  let root: string, primary: string, other: string, service: TaskWorkspaces, occupied: boolean;
  const start = () =>
    TaskWorkspaces.load(join(root, 'state'), {
      discover: async () => [primary, other, join(root, 'hub')].map((path) => ({ path, nature: 'code' as const })),
      closeIdle: async () => (occupied ? ['busy'] : []),
      sessions: async (path) => [{ id: 'history', name: basename(path), updatedAt: 1, archived: false }],
      transcript: async () => [{ role: 'user' as const, text: 'original conversation' }],
      sharing: () => [],
    });
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'tasks-')));
    occupied = false;
    primary = await repo(join(root, 'a', 'example'));
    other = await repo(join(root, 'b', 'example'));
    service = await start();
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const create = async (name: string, source = primary) => (await service.request({ op: 'create', primary: source, name, overrides: [] })).task!;
  it('separates concurrent tasks, stacks on actual committed tips, and never moves primary edits', async () => {
    await writeFile(join(primary, 'file'), 'private');
    const [a, b] = await Promise.all([create('Alpha'), create('Beta')]);
    expect(a.path).not.toBe(b.path);
    expect(await readFile(join(a.path, 'file'), 'utf8')).toBe('committed');
    git(a.path, 'checkout', '-qb', 'feature');
    await writeFile(join(a.path, 'file'), 'base');
    git(a.path, 'commit', '-qam', 'feature');
    await writeFile(join(a.path, 'file'), 'not yet committed');
    const child = (await service.request({ op: 'create', primary, name: 'Stack', basedOn: a.id, overrides: [] })).task!;
    expect(await readFile(join(child.path, 'file'), 'utf8')).toBe('base');
    expect(git(child.path, 'branch', '--show-current')).toBe('');
    expect(await readFile(join(primary, 'file'), 'utf8')).toBe('private');
    expect((await service.request({ op: 'list', primary: other })).tasks).toEqual([]);
    expect((await service.request({ op: 'list', primary, id: a.id })).tasks).toMatchObject([{ id: a.id, sessions: [{ id: 'history' }] }]);
    expect((await service.request({ op: 'list', primary: other, id: a.id })).tasks).toEqual([]);
    await expect(service.request({ op: 'create', primary: other, name: 'Cross', basedOn: a.id, overrides: [] })).rejects.toThrow();
    await expect(create('outside', join(root, 'unknown'))).rejects.toThrow();
  });
  it('keeps a multiline goal across restarts without copying it to a stacked task', async () => {
    const goal = 'Add saved searches.\nRetain existing bookmarks.';
    const task = (await service.request({ op: 'create', primary, name: 'Search', goal: `  ${goal}\n`, overrides: [] })).task!;
    expect(task.goal).toBe(goal);
    service = await start();
    expect((await service.request({ op: 'list', primary, id: task.id })).tasks).toMatchObject([{ goal }]);
    const child = await service.request({ op: 'create', primary, name: 'Polish', basedOn: task.id, overrides: [] });
    expect(child.task).not.toHaveProperty('goal');
  });
  it('allows goal edits with active sessions but rejects stale editors', async () => {
    const { id, path } = await create('Search');
    occupied = true;
    const added = await service.request({ op: 'set_goal', id, goal: 'Search' });
    const edited = await service.request({ op: 'set_goal', id, goal: 'Search by tag', expectedUpdatedAt: added.task!.goalUpdatedAt });
    await expect(service.request({ op: 'set_goal', id, goal: null, expectedUpdatedAt: added.task!.goalUpdatedAt })).rejects.toThrow(/goal changed/);
    expect(service.getByPath(path)?.goal).toBe('Search by tag');
    await service.request({ op: 'set_goal', id, goal: null, expectedUpdatedAt: edited.task!.goalUpdatedAt });
    expect(service.getByPath(path)?.goal).toBeUndefined();
  });
  it('rejects unsafe cleanup independently and restores the same session location after restart', async () => {
    const good = await create('Done'),
      dirty = await create('Still working');
    for (const t of [good, dirty]) {
      await service.request({ op: 'ready', id: t.id });
    }
    const archive = () => service.request({ op: 'archive', primary, ids: [good.id, dirty.id] });
    occupied = true;
    expect((await archive()).skipped).toHaveLength(2);
    occupied = false;
    const release = service.beginOpen(good.path);
    await writeFile(join(dirty.path, 'uncommitted'), 'important');
    expect((await archive()).skipped).toHaveLength(2);
    release();
    expect((await archive()).skipped?.map((s) => s.id)).toEqual([dirty.id]);
    expect(await readFile(join(dirty.path, 'uncommitted'), 'utf8')).toBe('important');
    await expect(realpath(good.path)).rejects.toThrow();
    service = await start();
    expect(service.paths()).toContain(good.path);
    expect(() => service.beginOpen(good.path)).toThrow();
    const history = await service.request({ op: 'transcript', id: good.id, sessionId: 'history' });
    expect(history.transcript?.[0].text).toBe('original conversation');
    expect((await service.request({ op: 'restore', id: good.id, replacements: {} })).task?.path).toBe(good.path);
    await service.verify(good.path);
    expect((await service.request({ op: 'list', primary })).tasks?.find((t) => t.id === good.id)?.sessions[0].id).toBe('history');
  });
  it('does not expose managed paths through symlinks or file URLs', async () => {
    const t = await create('Alias');
    const alias = join(root, 'alias');
    await symlink(t.path, alias);
    await expect(service.verify(alias)).rejects.toThrow();
    await expect(service.verify('file://' + t.path)).rejects.toThrow();
  });
  it('never claims a substitute checkout registered by the same repository', async () => {
    const task = await create('Moved');
    git(primary, 'worktree', 'move', task.path, join(root, 'moved'));
    git(primary, 'worktree', 'add', '--quiet', '--detach', task.path, 'main');
    await service.request({ op: 'ready', id: task.id });
    await expect(service.verify(task.path)).rejects.toThrow();
    expect((await service.request({ op: 'archive', primary, ids: [task.id] })).skipped).toHaveLength(1);
    expect(await realpath(task.path)).toEqual(task.path);
  });
  it('guards detached commits and declines an unverified landed commit', async () => {
    const t = await create('Unpublished');
    await writeFile(join(t.path, 'file'), 'new');
    git(t.path, 'commit', '-qam', 'detached');
    await service.request({ op: 'ready', id: t.id, landed: { example: git(primary, 'rev-parse', 'HEAD') } });
    const result = await service.request({ op: 'archive', primary, ids: [t.id] });
    expect(result.skipped).toHaveLength(1);
    expect(await readFile(join(t.path, 'file'), 'utf8')).toBe('new');
  });
  it('preserves only reviewed work, including abandoned tips, across garbage collection and restore', async () => {
    const t = await create('Keep history');
    const archive = (preserveToken?: string) => service.request({ op: 'archive', primary, ids: [t.id], preserveToken });
    await service.request({ op: 'ready', id: t.id });
    git(t.path, 'commit', '--allow-empty', '-qm', 'abandoned');
    const abandoned = git(t.path, 'rev-parse', 'HEAD');
    git(t.path, 'switch', '--detach', '-q', 'main');
    const initial = (await archive()).skipped?.[0].preserveToken;
    expect(initial).toBeTruthy();
    await writeFile(join(t.path, 'file'), 'unpublished');
    git(t.path, 'commit', '-qam', 'final');
    const final = git(t.path, 'rev-parse', 'HEAD');
    const review = (await archive(initial)).skipped?.[0];
    expect(review?.reason).toMatch(/final commit is not on.*branch.*earlier commits/i);
    const updated = review?.preserveToken;
    expect(updated).toBeTruthy();
    expect(updated).not.toBe(initial);
    await writeFile(join(t.path, 'extra'), 'not committed');
    expect((await archive(updated)).skipped?.[0]).toMatchObject({ reason: expect.stringMatching(/untracked/i) });
    expect(git(primary, 'for-each-ref', 'refs/pimote/archived')).toBe('');
    await rm(join(t.path, 'extra'));
    expect((await archive(updated)).skipped).toEqual([]);
    git(primary, 'reflog', 'expire', '--expire=now', '--all');
    git(primary, 'gc', '--prune=now');
    expect(git(primary, 'cat-file', '-t', abandoned)).toBe('commit');
    expect(git(primary, 'branch', '--contains', final)).toBe('');
    await service.request({ op: 'restore', id: t.id, replacements: {} });
    expect(git(t.path, 'rev-parse', 'HEAD')).toBe(final);
  });
  it('uses a root worktree even with all shared members, isolates late and protects symlinks', async () => {
    const hub = await repo(join(root, 'hub'), {
      '.gitignore': '/api\n/web\n',
      'AGENTS.md': 'primary',
      '.pimote-hub.json': JSON.stringify({
        version: 1,
        members: [
          { name: 'api', source: '../a/example' },
          { name: 'web', source: '../b/example' },
        ],
      }),
    });
    await symlink(primary, join(hub, 'api'));
    await symlink(other, join(hub, 'web'));
    const a = (
      await service.request({
        op: 'create',
        primary: hub,
        name: 'Hub',
        overrides: [
          { name: 'api', mode: 'shared' },
          { name: 'web', mode: 'shared' },
        ],
      })
    ).task!;
    expect(git(a.path, 'branch', '--show-current')).toBe('');
    expect(await realpath(join(a.path, 'api'))).toBe(primary);
    await service.request({ op: 'isolate', id: a.id, name: 'api', branch: 'main' });
    expect(await realpath(join(a.path, 'api'))).not.toBe(primary);
    expect(await realpath(join(hub, 'api'))).toBe(primary);
    await service.request({ op: 'ready', id: a.id });
    await rm(join(a.path, 'web'));
    await symlink(primary, join(a.path, 'web'));
    const archive = () => service.request({ op: 'archive', primary: hub, ids: [a.id] });
    expect((await archive()).skipped).toHaveLength(1);
    await rm(join(a.path, 'web'));
    await symlink(other, join(a.path, 'web'));
    expect((await archive()).skipped).toEqual([]);
    expect(await readFile(join(other, 'file'), 'utf8')).toBe('committed');
    await service.request({ op: 'restore', id: a.id, replacements: {} });
    expect(await realpath(join(a.path, 'web'))).toBe(other);
  });
});
