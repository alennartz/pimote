import { expect, it } from 'vitest';
import type { ListWorkspacesResponseData, PimoteCommand, TaskWorkspace, WorkspaceInfo, WorkspacesChangedEvent } from '../../../shared/dist/index.js';
import { WorkspaceListing } from '../workspace-listing.js';
import { isCatalogRead, catalogReader, readCatalog } from './catalog.js';
import { projectData } from './frames.js';
import { qualifyId, qualifyPath } from './identity.js';
import type { Request } from './wire.js';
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
    activeConversationCount: 0,
    externalProcessCount: 0,
    ...fields,
  };
}

function task(primary: string, fields: Partial<TaskWorkspace> = {}): TaskWorkspace {
  return { id: 't', name: 'build', state: 'active', primary, path: '/tasks/t', createdAt: 1, checkouts: [{ name: 'a', source: primary, mode: 'worktree' }], ...fields };
}

function listing(
  rows: Array<WorkspaceInfo>,
  { tasks = [], conversations = [], live = [] }: { tasks?: Array<TaskWorkspace>; conversations?: Array<[string, string, number]>; live?: Array<string> } = {},
) {
  return new WorkspaceListing({
    listRows: async () => rows,
    listTasks: () => tasks,
    listLiveConversations: () => live.map((workspacePath) => ({ workspacePath })),
    enrichRows: async () => {},
    conversationSummaries: {
      listMany: async () =>
        new Map(
          conversations.map(([cwd, name, time]) => [cwd, [{ cwd, name, id: 's', path: '/s', created: new Date(1), modified: new Date(time), firstMessage: '', messageCount: 1 }]]),
        ),
    },
    archivedLookup: () => new Map(),
  });
}

function browser(
  local: WorkspaceListing,
  remote: WorkspaceListing,
  request: Request = async () => {
    throw new Error('Unexpected command');
  },
) {
  const origins = ['', peer];
  const events: Array<WorkspacesChangedEvent> = [];
  const service = new Workspaces(
    (event) => {
      if (event.type === 'workspaces_changed') {
        events.push(event);
      }
    },
    request,
    () => origins,
    catalogReader(async (origin, query) => {
      if (!isCatalogRead(query)) {
        throw new Error('Invalid catalog read');
      }
      return { success: true, data: await readCatalog(origin ? remote : local, 'client', ['/work'], '/manager', query, 'alice') };
    }),
  );
  return { service, origins, events };
}

it('merges pinned windows over identical paths, honors fresh facts without moving offsets, and reaches beyond the origin page cap', async () => {
  const remote = [row('a', { favorite: true }), ...Array.from({ length: 205 }, (_, n) => row(`repo-${String(n).padStart(3, '0')}`))];
  const { service } = browser(listing([row('a')], { live: ['/work/a'] }), listing(remote));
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

it('restarts a checked window when the same native path from another origin replaces its prefix', async () => {
  const local = row('a');
  const remote = row('a', { archived: true });
  const { service } = browser(listing([local, row('b')]), listing([remote]));
  const first = await service.command({ type: 'list_workspaces', limit: 1, prefixToken: '' });
  expect(first).toMatchObject({ success: true, data: { total: 2, workspaces: [{ path: local.path }], window: { offset: 0, prefixToken: expect.any(String) } } });
  const data = first?.data as ListWorkspacesResponseData;
  local.archived = true;
  remote.archived = false;

  const second = await service.command({ type: 'list_workspaces', limit: 1, offset: 1, orderToken: data.orderToken, prefixToken: data.window!.prefixToken });
  expect(second).toMatchObject({ success: true, data: { total: 2, more: true, orderToken: data.orderToken, workspaces: [{ path: path(remote.path) }], window: { offset: 0 } } });
});

it('qualifies only the remote navigation root on listing windows and deltas', async () => {
  const app = row('a', { folderPath: ['/work', 'team'] });
  const { service, events } = browser(listing([app]), listing([app]));
  expect(await service.command({ type: 'list_workspaces' })).toMatchObject({
    data: {
      workspaces: expect.arrayContaining([
        expect.objectContaining({ path: app.path, folderPath: ['/work', 'team'] }),
        expect.objectContaining({ path: path(app.path), folderPath: [path('/work'), 'team'] }),
      ]),
    },
  });
  service.event(peer, { type: 'workspaces_changed', epoch: 1, changed: [app, row('b', { folderPath: [] })], removedPaths: [] });
  expect(events[0].changed).toMatchObject([{ folderPath: [path('/work'), 'team'] }, { folderPath: [] }]);
});

it('uses the original pin for previously unseen rows and keeps additions at the tail across origins', async () => {
  const remote = [row('a'), row('z')];
  const peerListing = listing(remote);
  const { service } = browser(listing([row('b'), row('c')]), peerListing);
  expect(await service.command({ type: 'list_workspaces', limit: 1 })).toMatchObject({ data: { workspaces: [{ name: 'a' }] } });
  remote[1].favorite = true;
  remote.push(row('new', { favorite: true }));
  service.event(peer, await peerListing.buildDelta(['/work/z', '/work/new'], []));
  expect(await service.command({ type: 'list_workspaces', offset: 1 })).toMatchObject({
    data: { workspaces: [{ name: 'b' }, { name: 'c' }, { name: 'z', favorite: true }, { name: 'new' }] },
  });
  expect(await service.command({ type: 'list_workspaces', repin: true, limit: 1 })).toMatchObject({ data: { workspaces: [{ name: 'new' }] } });
});

it('ranks by native primary name and conversation metadata, projects hub checkouts and routes launcher hits to the same origin', async () => {
  const member = { name: 'lib', path: '/work/lib', worktreePath: '/work/project/lib', nature: 'code', representation: 'worktree' } as const;
  const remote = row('project', { path: '/work/alias', members: [member] });
  const { service } = browser(
    listing([row('my-project', { favorite: true }), row('db')], { tasks: [task('/work/my-project', { name: 'project build' })] }),
    listing([remote], {
      tasks: [task(remote.path), task(remote.path, { state: 'archived', path: '/tasks/old', id: 'old' })],
      conversations: [
        [remote.path, 'db', 1],
        ['/tasks/t', 'project', 2],
      ],
    }),
  );
  expect(await service.command({ type: 'search_launcher', query: 'project', limit: 1, includeArchived: true })).toMatchObject({
    data: {
      workspaces: [{ path: path(remote.path), members: [{ path: path('/work/lib'), worktreePath: path('/work/project/lib') }] }],
      conversations: [{ conversationId: id('s'), workspacePath: path('/tasks/t'), taskId: id('t'), primary: path(remote.path) }],
      tasks: [{ id: id('t'), primary: path(remote.path), path: path('/tasks/t') }],
      archivedTasks: [{ id: id('old'), primary: path(remote.path) }],
    },
  });
  expect(await service.command({ type: 'list_workspaces', query: 'db' })).toMatchObject({ data: { workspaces: [{ name: 'db' }, { matchedConversationIds: [id('s')] }] } });
  expect(await service.command({ type: 'list_workspaces', query: path(remote.path) })).toMatchObject({ data: { workspaces: [{ path: path(remote.path) }] } });
});

it('includes every primary and task across origins on an empty search without expanding conversation results', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => row('app-' + i));
  const tasks = rows.map(({ path }, i) => task(path, { id: String(i), path: '/tasks/' + i }));
  const { service } = browser(listing([row('local')]), listing(rows, { tasks, conversations: rows.map(({ path }, i) => [path, 'conversation-' + i, i]) }));
  const result = await service.command({ type: 'search_launcher', query: '' });
  const destinations = ['/work/local', ...[...rows, ...tasks].map((row) => path(row.path))];
  expect(result?.data).toMatchObject({ workspaceOrder: expect.arrayContaining(destinations), conversations: { length: 10 } });
});

it('keeps launch context on the originating server and combines task and primary paths after qualification', async () => {
  const primary = row('app');
  const checkout = task(primary.path);
  const listingWithTask = () => listing([primary], { tasks: [checkout] });
  const { service } = browser(listingWithTask(), listingWithTask());
  const result = await service.command({
    type: 'search_launcher',
    query: '',
    context: [{ workspacePath: path(checkout.path), conversationId: id('s'), phase: 'current', since: 0 }],
    limit: 1,
  });
  expect(result).toMatchObject({ data: { workspaceOrder: [path(checkout.path), path(primary.path)] } });
});

it('orders deltas on one clock, retires lost origins and announces workspaces on reconnect', async () => {
  const { service, events, origins } = browser(listing([row('a')]), listing([row('a')]));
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
  const calls: Array<PimoteCommand> = [];
  const { service } = browser(listing([]), listing([]), async (origin, command) => {
    expect(origin).toBe(peer);
    calls.push(command);
    if (command.type === 'create_hub') {
      return { success: true, data: { workspacePath: '/work/hub' } };
    }
    return { success: true, data: { skipped: [{ id: 't', reason: 'keep' }] } };
  });
  const hub = { type: 'create_hub', name: 'hub', root: path('/work') } as const;
  expect(await service.command({ ...hub, memberPaths: ['/work/a'] })).toMatchObject({ success: false });
  const archive = { op: 'archive', primary: path('/work/a') } as const;
  expect(await service.command({ type: 'task_workspace', request: { ...archive, ids: ['t'] } })).toMatchObject({ success: false });
  expect(calls).toHaveLength(0);
  expect(await service.command({ ...hub, memberPaths: [path('/work/a')] })).toMatchObject({ data: { workspacePath: path('/work/hub') } });
  expect(await service.command({ type: 'task_workspace', request: { ...archive, ids: [id('t')] } })).toMatchObject({ data: { skipped: [{ id: id('t') }] } });
  expect(calls).toMatchObject([{ root: '/work', memberPaths: ['/work/a'] }, { request: { primary: '/work/a', ids: ['t'] } }]);
});

it('searches archived task children before cutting a global page and preserves restore and preview addresses', async () => {
  const localId = 'd54c1015-22cc-4d66-aa90-6067b5218a6a';
  const primary = row('app', { archived: true });
  const source = (archivedAt: number, archivedBy: string) =>
    listing([primary], {
      tasks: [task(primary.path, { state: 'archived', archivedAt, archivedBy })],
      conversations: [['/tasks/t', 'Needle', 1]],
    });
  const { service } = browser(source(20, 'bob'), source(10, 'alice'));
  const archives = async (scope: 'mine' | 'all', offset = 0) => {
    const response = await service.command({ type: 'task_workspace', request: { op: 'archives', query: 'needle', scope, offset, limit: 1 } });
    expect(response).toMatchObject({ success: true });
    return projectData({ localId }, 'task_workspace', response?.data);
  };
  const remote = {
    kind: 'task',
    primary: path(primary.path),
    task: { id: id('t'), primary: path(primary.path), path: path('/tasks/t'), checkouts: [{ source: path(primary.path) }] },
    conversations: [{ id: id('s'), cwd: path('/tasks/t') }],
  };
  expect(await archives('all')).toMatchObject({
    archives: { total: 2, rows: [{ task: { id: 't', primary: primary.path }, conversations: [{ id: `${localId}~s`, cwd: '/tasks/t' }] }] },
  });
  expect(await archives('all', 1)).toMatchObject({ archives: { total: 2, rows: [remote] } });
  expect(await archives('mine')).toMatchObject({ archives: { total: 1, rows: [remote] } });
});

it('merges task counts and primary choices independently of task pagination and selection', async () => {
  const source = (activity: number) => listing([row('a')], { tasks: [task('/work/a')], conversations: [['/tasks/t', 'test', activity]] });
  const { service } = browser(source(1), source(2));
  const request = { op: 'index', tab: 'active', limit: 1, query: 'test' } as const;
  const first = await service.command({ type: 'task_workspace', request });
  expect(first).toMatchObject({
    data: {
      index: {
        total: 2,
        counts: { active: 2 },
        rows: [{ id: id('t'), primary: path('/work/a'), matchedConversationIds: [id('s')], matchedConversations: [{ id: id('s') }], checkouts: [{ source: path('/work/a') }] }],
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
