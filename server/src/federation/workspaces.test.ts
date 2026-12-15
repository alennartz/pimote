import { expect, it } from 'vitest';
import type { TaskIndexRow, WorkspaceInfo } from '../../../shared/dist/index.js';
import { fromOrigin, toOrigin } from './frames.js';
import { qualifyId, qualifyPath } from './identity.js';
import type { Frame, Request } from './wire.js';
import { Workspaces } from './workspaces.js';

const peer = 'd6833da3-e37c-4778-b159-aa454cdbf65c';
const path = (value: string) => qualifyPath(peer, value);
const id = (value: string) => qualifyId(peer, value);

function row(name: string, fields: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
  return {
    name,
    path: `/work/${name}`,
    nature: 'code',
    favorite: false,
    archived: false,
    missing: false,
    tags: [],
    shortcutCount: 0,
    activeSessionCount: 0,
    externalProcessCount: 0,
    ...fields,
  };
}

function browser(read: Request) {
  const origins = ['', peer];
  const events: Array<Frame> = [];
  const service = new Workspaces(
    (event) => events.push(event),
    async (origin, command) => fromOrigin(origin, JSON.stringify(await read(origin, toOrigin(origin, command))), 'browser', 'forwarded'),
    () => origins,
  );
  return { service, origins, events };
}

function page(command: Frame, rows: Array<WorkspaceInfo>) {
  const offset = Number(command.offset);
  const end = offset + Number(command.limit);
  return {
    success: true,
    data: { workspaces: rows.slice(offset, end), roots: ['/work'], managerRoot: '/manager', more: rows.length > end, total: rows.length, orderToken: 'pin', epoch: 23 },
  };
}

it('merges pinned windows over identical paths, honors fresh facts without moving offsets, and reaches beyond the origin page cap', async () => {
  const remote = [row('a', { favorite: true }), ...Array.from({ length: 205 }, (_, n) => row(`repo-${n}`))];
  const { service } = browser(async (origin, command) => page(command, origin ? remote : [row('a', { lastActivity: 100 })]));
  const first = await service.command({ type: 'list_workspaces', limit: 1 });
  expect(first).toMatchObject({
    success: true,
    data: { total: 207, more: true, managerRoot: '/manager', roots: ['/work', path('/work')], workspaces: [{ path: path('/work/a') }] },
  });
  remote[0].favorite = false;
  const next = await service.command({ type: 'list_workspaces', limit: 1, offset: 1 });
  expect(next).toMatchObject({ data: { total: 207, more: true, workspaces: [{ path: '/work/a' }] } });
  expect(await service.command({ type: 'list_workspaces', limit: 1 })).toMatchObject({ data: { workspaces: [{ path: path('/work/a'), favorite: false }] } });
  expect(await service.command({ type: 'list_workspaces', offset: 206, limit: 20 })).toMatchObject({ data: { more: false, workspaces: [{ path: path('/work/repo-204') }] } });
  expect(await service.command({ type: 'list_workspaces', repin: true, limit: 1 })).toMatchObject({ data: { workspaces: [{ path: '/work/a' }] } });
});

it('ranks matches before limiting, projects hub checkouts, and routes launcher/session hits to the same origin', async () => {
  const member = { name: 'lib', path: '/work/lib', worktreePath: '/work/project/lib', nature: 'code', representation: 'worktree' } as const;
  const { service } = browser(async (origin, command) => {
    const workspace = origin ? row('project', { members: [member] }) : row('my-project', { favorite: true });
    if (command.type === 'list_workspaces') {
      if (command.query !== 'db') {
        return page(command, command.query === workspace.path ? [workspace] : []);
      }
      return page(command, origin ? [row('project', { matchedSessionIds: ['session'] })] : [row('db')]);
    }
    if (command.type === 'list_sessions') {
      expect(origin).toBe(peer);
      expect(command.workspacePath).toBe('/work/project');
      return { success: true, data: { sessions: [{ id: 'session', cwd: '/work/project/lib' }] } };
    }
    const session = { sessionId: 'session', name: workspace.name, workspacePath: workspace.path, modified: 1, firstMessage: '' };
    return { success: true, data: { workspaces: [workspace], sessions: [session], tasks: [{ name: workspace.name, primary: workspace.path, id: 'task', path: '/tasks/task' }] } };
  });
  expect(await service.command({ type: 'list_workspaces', query: 'db' })).toMatchObject({ data: { workspaces: [{ name: 'db' }, { matchedSessionIds: [id('session')] }] } });
  expect(await service.command({ type: 'list_workspaces', query: path('/work/project') })).toMatchObject({ data: { workspaces: [{ path: path('/work/project') }] } });
  expect(await service.command({ type: 'search_launcher', query: 'project', limit: 1 })).toMatchObject({
    data: {
      workspaces: [{ path: path('/work/project'), members: [{ path: path('/work/lib'), worktreePath: path('/work/project/lib') }] }],
      sessions: [{ sessionId: id('session'), workspacePath: path('/work/project') }],
      tasks: [{ id: id('task'), primary: path('/work/project'), path: path('/tasks/task') }],
    },
  });
  expect(await service.command({ type: 'list_sessions', workspacePath: path('/work/project') })).toMatchObject({
    data: { sessions: [{ id: id('session'), cwd: path('/work/project/lib') }] },
  });
});

it('orders deltas on one clock, retires lost origins and announces workspaces on reconnect', async () => {
  const { service, events, origins } = browser(async (_, command) => page(command, [row('a')]));
  const pending = service.command({ type: 'list_workspaces' });
  service.event('', { type: 'workspaces_changed', epoch: 858, changed: [], removedPaths: ['/work/old'] });
  service.event(peer, { type: 'workspaces_changed', epoch: 1, changed: [row('b')], removedPaths: ['/work/old'] });
  expect(events[1]).toMatchObject({ removedPaths: [path('/work/old')], changed: [{ path: path('/work/b') }] });
  expect(events[1].epoch).toBeGreaterThan(Number(events[0].epoch));
  const stale = (await pending)?.data;
  expect(stale && typeof stale === 'object' && 'epoch' in stale && stale.epoch).toBeLessThan(Number(events[0].epoch));
  expect(await service.command({ type: 'list_workspaces' })).toMatchObject({ data: { epoch: events[1].epoch } });
  origins.pop();
  service.changed();
  expect(events.at(-1)).toMatchObject({ removedPaths: expect.arrayContaining([path('/work/b'), path('/work/a')]) });
  origins.push(peer);
  service.changed();
  await expect.poll(() => events.at(-1)).toMatchObject({ changed: [{ path: path('/work/a') }] });
});

it('refuses cross-server hubs and tasks, and sends same-server mutations with native identifiers', async () => {
  const calls: Array<Frame> = [];
  const { service } = browser(async (origin, command) => {
    expect(origin).toBe(peer);
    calls.push(command);
    if (command.type === 'create_hub') {
      return { success: true, data: { workspacePath: '/work/hub' } };
    }
    return { success: true, data: { skipped: [{ id: 't', reason: 'keep' }] } };
  });
  const hub = { type: 'create_hub', name: 'hub', root: path('/work') };
  expect(await service.command({ ...hub, memberPaths: ['/work/a'] })).toMatchObject({ success: false });
  const archive = { op: 'archive', primary: path('/work/a') };
  expect(await service.command({ type: 'task_workspace', request: { ...archive, ids: ['t'] } })).toMatchObject({ success: false });
  expect(calls).toHaveLength(0);
  expect(await service.command({ ...hub, memberPaths: [path('/work/a')] })).toMatchObject({ data: { workspacePath: path('/work/hub') } });
  expect(await service.command({ type: 'task_workspace', request: { ...archive, ids: [id('t')] } })).toMatchObject({ data: { skipped: [{ id: id('t') }] } });
  expect(calls).toMatchObject([{ root: '/work', memberPaths: ['/work/a'] }, { request: { primary: '/work/a', ids: ['t'] } }]);
});

it('merges task counts and primary choices independently of task pagination and selection', async () => {
  const { service } = browser(async (origin) => {
    const task: TaskIndexRow = {
      id: 't',
      primary: '/work/a',
      path: '/tasks/t',
      name: 'build',
      state: 'active',
      createdAt: 1,
      lastActivity: origin ? 2 : 1,
      checkouts: [{ name: 'a', source: '/work/a', mode: 'worktree' }],
      openUsers: [],
      openSessionCount: 0,
      matchedSessions: [{ id: 's', name: 'test', updatedAt: 1, archived: false }],
      matchedSessionIds: ['s'],
    };
    return { success: true, data: { index: { rows: [task], total: 1, counts: { active: 1, ready: 0, archived: 0 }, primaries: [{ name: 'a', path: '/work/a' }] } } };
  });
  const request = { op: 'index', tab: 'active', limit: 1, query: 'test' };
  const first = await service.command({ type: 'task_workspace', request });
  expect(first).toMatchObject({
    data: {
      index: {
        total: 2,
        counts: { active: 2 },
        rows: [{ id: id('t'), primary: path('/work/a'), matchedSessionIds: [id('s')], matchedSessions: [{ id: id('s') }], checkouts: [{ source: path('/work/a') }] }],
      },
    },
  });
  const filtered = await service.command({ type: 'task_workspace', request: { ...request, primary: '/work/a' } });
  expect(filtered).toMatchObject({
    data: {
      index: {
        total: 1,
        counts: { active: 1 },
        rows: [{ id: 't' }],
        primaries: expect.arrayContaining([
          { name: 'a', path: path('/work/a') },
          { name: 'a', path: '/work/a' },
        ]),
      },
    },
  });
});
