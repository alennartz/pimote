import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { TaskWorkspaces } from '../task-workspaces.js';
import type { JsonToolResult } from '../tool-result.js';
import { registerTaskLifecycle } from './task-lifecycle.js';

function git(cwd: string, ...args: Array<string>) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function repo(dir: string, files: Record<string, string>) {
  await mkdir(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.org');
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(dir, name), text);
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'initial');
  return dir;
}

function register(tasks: TaskWorkspaces) {
  type Tool = { name: string; execute: (id: string, args: unknown, signal?: AbortSignal) => Promise<JsonToolResult> };
  const tools = new Map<string, Tool>();
  registerTaskLifecycle({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as unknown as ExtensionAPI, tasks);
  return (name: string, args: unknown, signal?: AbortSignal) => tools.get(name)!.execute('call', args, signal);
}

it('isolates a hub member, records and clears landed revisions, and restores only the task that passed archive guards', async ({ onTestFinished }) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'manager-tasks-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const api = await repo(join(root, 'api'), { file: 'initial' });
  const primary = await repo(join(root, 'hub'), {
    '.gitignore': '/api\n',
    '.pimote-hub.json': JSON.stringify({ version: 1, members: [{ name: 'api', source: '../api' }] }),
  });
  await symlink(api, join(primary, 'api'));
  const tasks = await TaskWorkspaces.load(join(root, 'state'), {
    discover: async () => [primary, api].map((path) => ({ path, nature: 'code' as const })),
    closeIdle: async () => [],
    conversations: async () => [],
    transcript: async () => [],
    sharing: () => [],
  });
  const call = register(tasks);
  const create = async (name: string) => (await tasks.request({ op: 'create', name, primary, overrides: [{ name: 'api', mode: 'shared' }] })).task!;
  const { id: taskId, path } = await create('done');
  const dirty = await create('unfinished');
  const member = join(path, 'api');
  expect(await realpath(member)).toBe(api);
  await expect(call('pimote_isolate_task_checkout', { taskId, name: 'api', branch: 'main' }, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  expect(await realpath(member)).toBe(api);
  expect(await call('pimote_isolate_task_checkout', { taskId, name: 'api', branch: 'main' })).toMatchObject({ structuredContent: { task: { state: 'active' } } });
  expect(await realpath(member)).toBe(member);

  const commit = git(api, 'rev-parse', 'HEAD');
  const landed = [{ name: 'api', commit }];
  expect(await call('pimote_mark_task_ready', { taskId, landed: [...landed, ...landed] })).toMatchObject({ isError: true });
  expect(await call('pimote_mark_task_ready', { taskId, landed })).toMatchObject({
    structuredContent: { task: { state: 'ready', checkouts: expect.arrayContaining([expect.objectContaining({ name: 'api', landedCommit: commit })]) } },
  });
  const reopened = await call('pimote_reopen_task', { taskId });
  expect(reopened.structuredContent).toMatchObject({ task: { state: 'active' } });
  expect(reopened.structuredContent).not.toMatchObject({ task: { checkouts: expect.arrayContaining([expect.objectContaining({ landedCommit: commit })]) } });
  await call('pimote_mark_task_ready', { taskId });
  await call('pimote_mark_task_ready', { taskId: dirty.id });
  await writeFile(join(dirty.path, 'unsaved'), 'preserve');
  expect(await call('pimote_archive_tasks', { primary, taskIds: [dirty.id, taskId, taskId] })).toMatchObject({
    isError: true,
    structuredContent: {
      skippedCount: 1,
      results: [
        { id: dirty.id, outcome: 'skipped', reason: expect.any(String) },
        { id: taskId, outcome: 'archived' },
      ],
    },
  });
  await expect(realpath(path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await realpath(dirty.path)).toBe(dirty.path);
  git(api, 'commit', '--allow-empty', '-qm', 'new base');
  expect(await call('pimote_restore_task', { taskId, replacements: [{ name: 'api', ref: 'missing' }] })).toMatchObject({ isError: true });
  expect(await call('pimote_restore_task', { taskId, replacements: [{ name: 'api', ref: 'main' }] })).toMatchObject({
    structuredContent: { task: { id: taskId, path, state: 'active' } },
  });
  expect(git(member, 'rev-parse', 'HEAD')).toBe(git(api, 'rev-parse', 'HEAD'));
});
