import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isTaskResult } from '../../shared/dist/index.js';
import { TaskWorkspaces } from './task-workspaces.js';
import { WorkspaceListing } from './workspace-listing.js';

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
      discover: async () => [...[primary, other, join(root, 'hub')].map((path) => ({ path, nature: 'code' as const })), { path: join(root, 'ada'), nature: 'agent' }],
      closeIdle: async () => (occupied ? ['busy'] : []),
      conversations: async (path) => [{ id: 'history', name: basename(path), updatedAt: 1, archived: false }],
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
    expect((await service.request({ op: 'list', primary, id: a.id })).tasks).toMatchObject([{ id: a.id, conversations: [{ id: 'history' }] }]);
    expect((await service.request({ op: 'list', primary: other, id: a.id })).tasks).toEqual([]);
    await expect(service.request({ op: 'create', primary: other, name: 'Cross', basedOn: a.id, overrides: [] })).rejects.toThrow();
    await expect(create('outside', join(root, 'unknown'))).rejects.toThrow();
  });
  it('shares Agent homes without offering isolation and reopens older task records without rewriting them', async () => {
    const hub = await repo(join(root, 'hub'), { '.gitignore': '/ada\n' });
    const home = join(root, 'ada');
    await mkdir(home);
    await writeFile(join(home, 'SOUL.md'), 'Design.');
    await symlink(home, join(hub, 'ada'));
    const task = await create('Design', hub);
    expect(task.checkouts).toMatchObject([{ mode: 'worktree' }, { mode: 'agent', source: home }]);
    expect(await realpath(join(task.path, 'ada'))).toBe(home);
    const record = join(root, 'state', 'records', task.id + '.json');
    const previous = JSON.stringify({ ...task, checkouts: [task.checkouts[0], { ...task.checkouts[1], mode: 'persona' }] });
    await writeFile(record, previous);
    const reopened = await start();
    await reopened.verify(task.path);
    expect(reopened.getByPath(task.path)?.checkouts).toEqual(task.checkouts);
    await expect(reopened.request({ op: 'isolate', id: task.id, name: 'ada', branch: 'main' })).rejects.toThrow();
    expect(await readFile(record, 'utf8')).toBe(previous);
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
  it('allows goal edits with active conversations but rejects stale editors', async () => {
    const { id, path } = await create('Search');
    occupied = true;
    const added = await service.request({ op: 'set_goal', id, goal: 'Search' });
    const edited = await service.request({ op: 'set_goal', id, goal: 'Search by tag', expectedUpdatedAt: added.task!.goalUpdatedAt });
    await expect(service.request({ op: 'set_goal', id, goal: null, expectedUpdatedAt: added.task!.goalUpdatedAt })).rejects.toThrow(/goal changed/);
    expect(service.getByPath(path)?.goal).toBe('Search by tag');
    await service.request({ op: 'set_goal', id, goal: null, expectedUpdatedAt: edited.task!.goalUpdatedAt });
    expect(service.getByPath(path)?.goal).toBeUndefined();
  });
  it('treats a legacy ready task as active after restart', async () => {
    const task = await create('Legacy');
    await writeFile(join(root, 'state', 'records', task.id + '.json'), JSON.stringify({ ...task, state: 'ready' }));
    service = await start();
    expect((await service.request({ op: 'list', primary })).tasks).toMatchObject([{ id: task.id, state: 'active' }]);
    await service.verify(task.path);
  });

  it('keeps an empty task in its starter’s Mine after another user archives it, without publishing the starter', async () => {
    const result = await service.request({ op: 'create', primary, name: 'Experiment', overrides: [] }, 'starter');
    expect(isTaskResult('create', result)).toBe(true);
    const id = result.task!.id;
    service = await start();
    expect((await service.request({ op: 'archive', primary, ids: [id] }, 'archiver')).skipped).toEqual([]);
    service = await start();
    const listing = new WorkspaceListing({
      listRows: async () => [
        {
          path: primary,
          name: 'Project',
          nature: 'code',
          shortcutCount: 0,
          favorite: false,
          archived: false,
          tags: [],
          missing: false,
          activeConversationCount: 0,
          externalProcessCount: 0,
        },
      ],
      listTasks: () => service.listTasks(),
      startedTask: (user, taskId) => service.startedTask(user, taskId),
      conversationSummaries: { listMany: async () => new Map() },
      archivedLookup: () => new Map(),
      listLiveConversations: () => [],
      enrichRows: async () => {},
    });
    const request = { op: 'archives', scope: 'mine' } as const;
    const archives = await listing.archiveIndex(request, 'starter');
    expect(archives).toMatchObject({ total: 1, rows: [{ task: { id }, conversations: [] }] });
    expect(isTaskResult('archives', { archives })).toBe(true);
    expect(await listing.archiveIndex(request, 'observer')).toEqual({ total: 0, rows: [] });
  });

  it('archives active tasks independently and restores the same conversation location after restart', async () => {
    const good = await create('Done'),
      dirty = await create('Still working');
    const archive = () => service.request({ op: 'archive', primary, ids: [good.id, dirty.id] }, 'Alice');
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
    expect(service.getByPath(good.path)).toMatchObject({ state: 'archived', archivedBy: 'Alice', archivedAt: expect.any(Number) });
    expect(service.getByPath(dirty.path)).not.toHaveProperty('archivedAt');
    expect(service.paths()).toContain(good.path);
    expect(() => service.beginOpen(good.path)).toThrow();
    const history = await service.request({ op: 'transcript', id: good.id, conversationId: 'history' });
    expect(history.transcript?.[0].text).toBe('original conversation');
    const restored = (await service.request({ op: 'restore', id: good.id, replacements: {} })).task;
    expect(restored).toMatchObject({ path: good.path, state: 'active' });
    expect(restored).not.toHaveProperty('archivedAt');
    expect(restored).not.toHaveProperty('archivedBy');
    await service.verify(good.path);
    expect((await service.request({ op: 'list', primary })).tasks?.find((t) => t.id === good.id)?.conversations[0].id).toBe('history');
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
    await expect(service.verify(task.path)).rejects.toThrow();
    expect((await service.request({ op: 'archive', primary, ids: [task.id] })).skipped).toHaveLength(1);
    expect(await realpath(task.path)).toEqual(task.path);
  });
  it('guards detached commits and declines an unverified landed commit', async () => {
    const t = await create('Unpublished');
    await writeFile(join(t.path, 'file'), 'new');
    git(t.path, 'commit', '-qam', 'detached');
    const result = await service.request({ op: 'archive', primary, ids: [t.id], landed: { example: git(primary, 'rev-parse', 'HEAD') } });
    expect(result.skipped).toHaveLength(1);
    expect(await readFile(join(t.path, 'file'), 'utf8')).toBe('new');
  });
  it('requires review for a detached tip on a feature branch and invalidates approval if that branch disappears', async () => {
    const { id, path } = await create('Feature');
    git(path, 'commit', '--allow-empty', '-qm', 'detached');
    git(path, 'branch', 'feature');
    const archive = (preserveToken?: string) => service.request({ op: 'archive', primary, ids: [id], preserveToken });
    expect((await archive()).skipped?.[0].reason).toMatch(/feature.*not merged into main/);
    const { review } = await service.request({ op: 'archive_review', id });
    expect(review?.checkouts).toMatchObject([{ containedBy: 'feature', unmergedInto: 'main' }]);
    git(primary, 'branch', '-D', 'feature');
    expect((await archive(review?.token)).skipped?.[0].reason).toMatch(/not on any local or remote-tracking branch/);
    expect(git(primary, 'for-each-ref', 'refs/pimote/archived')).toBe('');
    await service.verify(path);
  });

  it('archives a reviewed feature branch without merging or creating backup refs', async () => {
    const { id, path } = await create('Feature');
    git(path, 'switch', '-qc', 'feature');
    git(path, 'commit', '--allow-empty', '-qm', 'work');
    const head = git(path, 'rev-parse', 'HEAD');
    const base = git(primary, 'rev-parse', 'main');
    const { review } = await service.request({ op: 'archive_review', id });
    expect(review?.token).toBeTruthy();
    expect((await service.request({ op: 'archive', primary, ids: [id], preserveToken: review!.token })).skipped).toEqual([]);
    expect(git(primary, 'rev-parse', 'main')).toBe(base);
    expect(git(primary, 'rev-parse', 'feature')).toBe(head);
    expect(git(primary, 'for-each-ref', 'refs/pimote/archived')).toBe('');
  });

  it('archives a reset task without backing up abandoned commits', async () => {
    const t = await create('Reset');
    git(t.path, 'commit', '--allow-empty', '-qm', 'abandoned');
    git(t.path, 'reset', '--hard', 'main');
    expect((await service.request({ op: 'archive', primary, ids: [t.id] })).skipped).toEqual([]);
    expect(git(primary, 'for-each-ref', 'refs/pimote/archived')).toBe('');
  });

  it('rechecks a fast-forward against both checkouts and never archives as a side effect', async () => {
    const { id, path } = await create('Fast-forward');
    const from = git(primary, 'rev-parse', 'HEAD');
    await writeFile(join(path, 'file'), 'finished');
    git(path, 'commit', '-qam', 'work');
    const to = git(path, 'rev-parse', 'HEAD');
    const review = async () => (await service.request({ op: 'archive_review', id })).review;
    const merge = () => service.request({ op: 'fast_forward', id, name: 'example', branch: 'main', from, to });
    expect(await review()).toMatchObject({ checkouts: [{ name: 'example', branch: 'main', primary: from, head: to, ahead: 1, behind: 0 }], token: expect.any(String) });
    await writeFile(join(primary, 'file'), 'private');
    expect((await review())?.checkouts[0].blocked).toMatch(/uncommitted/i);
    await expect(merge()).rejects.toThrow();
    expect(await readFile(join(primary, 'file'), 'utf8')).toBe('private');
    git(primary, 'restore', 'file');
    git(primary, 'switch', '-qc', 'different');
    await expect(merge()).rejects.toThrow();
    git(primary, 'switch', '-q', 'main');
    git(path, 'commit', '--allow-empty', '-qm', 'later');
    await expect(merge()).rejects.toThrow();
    git(path, 'reset', '--hard', to);
    git(primary, 'commit', '--allow-empty', '-qm', 'divergence');
    expect((await review())?.checkouts[0]).toMatchObject({ ahead: 1, behind: 1 });
    await expect(merge()).rejects.toThrow();
    git(primary, 'reset', '--hard', from);
    await merge();
    expect(git(primary, 'rev-parse', 'HEAD')).toBe(to);
    expect(await readFile(join(primary, 'file'), 'utf8')).toBe('finished');
    expect((await review())?.token).toBeUndefined();
    expect((await service.request({ op: 'archive', primary, ids: [id] })).skipped).toEqual([]);
    expect(git(primary, 'for-each-ref', 'refs/pimote/archived')).toBe('');
  });

  it('only discards the reviewed detached history and never uncommitted files', async () => {
    const { id, path } = await create('Discard');
    const discard = (discardToken?: string) => service.request({ op: 'archive', primary, ids: [id], discardToken });
    git(path, 'commit', '--allow-empty', '-qm', 'first');
    const token = (await service.request({ op: 'archive_review', id })).review?.token;
    expect(token).toBeTruthy();
    git(path, 'commit', '--allow-empty', '-qm', 'second');
    const changed = (await discard(token)).skipped?.[0].preserveToken;
    expect(changed).toBeTruthy();
    expect(changed).not.toBe(token);
    await writeFile(join(path, 'extra'), 'not committed');
    expect((await discard(changed)).skipped).toHaveLength(1);
    await rm(join(path, 'extra'));
    expect((await discard(changed)).skipped).toEqual([]);
    expect(git(primary, 'for-each-ref', 'refs/pimote/archived')).toBe('');
    await expect(realpath(path)).rejects.toThrow();
  });

  it('preserves only reviewed work, including abandoned tips, across garbage collection and restore', async () => {
    const t = await create('Keep history');
    const archive = (preserveToken?: string) => service.request({ op: 'archive', primary, ids: [t.id], preserveToken });
    git(t.path, 'commit', '--allow-empty', '-qm', 'abandoned');
    const abandoned = git(t.path, 'rev-parse', 'HEAD');
    git(t.path, 'switch', '--detach', '-q', 'main');
    git(t.path, 'commit', '--allow-empty', '-qm', 'unpublished');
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
  async function createHub() {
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
    return hub;
  }

  it('reviews a mixed hub and archives after fast-forwarding only the remaining member', async () => {
    const hub = await createHub();
    const { id, path } = await create('Hub', hub);
    const api = join(path, 'api');
    const web = join(path, 'web');
    for (const member of [api, web]) {
      await writeFile(join(member, 'file'), 'draft');
      git(member, 'commit', '-qam', 'draft');
      await writeFile(join(member, 'file'), 'final');
      git(member, 'commit', '--amend', '-qam', 'final');
    }
    git(api, 'branch', 'feature');
    git(primary, 'merge', '--squash', git(api, 'rev-parse', 'HEAD'));
    git(primary, 'commit', '-qm', 'squashed');
    const squash = git(primary, 'rev-parse', 'HEAD');
    const landed = { api: squash };
    const { review } = await service.request({ op: 'archive_review', id, landed });
    expect(review?.checkouts).toMatchObject([
      { name: 'hub', containedBy: 'main' },
      { name: 'api', squash },
      { name: 'web', ahead: 1, behind: 0, abandoned: [expect.any(String)] },
    ]);
    const { primary: from, head: to } = review!.checkouts[2];
    await service.request({ op: 'fast_forward', id, name: 'web', branch: 'main', from, to });
    expect(git(primary, 'rev-parse', 'HEAD')).toBe(squash);
    expect(git(other, 'rev-parse', 'HEAD')).toBe(to);
    expect((await service.request({ op: 'archive', primary: hub, ids: [id], landed })).skipped).toEqual([]);
    for (const repo of [primary, other]) {
      expect(git(repo, 'for-each-ref', 'refs/pimote/archived')).toBe('');
    }
  });

  it('uses a root worktree even with all shared members, isolates late and protects symlinks', async () => {
    const hub = await createHub();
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
