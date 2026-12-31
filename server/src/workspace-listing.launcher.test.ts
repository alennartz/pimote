import { describe, expect, it, vi } from 'vitest';
import { basename } from 'node:path';
import { isTaskResult } from '../../shared/dist/index.js';
import type { TaskWorkspace, WorkspaceInfo } from '../../shared/dist/index.js';
import { WorkspaceListing } from './workspace-listing.js';
import { agentConversationId } from './agents/id.js';
import type { WorkspaceListingDeps, LiveConversationRef } from './workspace-listing.js';
import type { ConversationSummary } from './conversation-summaries.js';

function row(path: string, overrides: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
  return {
    path,
    name: basename(path),
    nature: 'code',
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeConversationCount: 0,
    externalProcessCount: 0,
    ...overrides,
  };
}

function summary(id: string, modified: string, opts: { name?: string; firstMessage?: string } = {}): ConversationSummary {
  const at = new Date(modified);
  return {
    path: `/conversations/${id}.jsonl`,
    id,
    cwd: '',
    name: opts.name,
    created: at,
    modified: at,
    messageCount: 1,
    firstMessage: opts.firstMessage ?? '(no messages)',
  };
}

interface SummariesByWorkspace {
  [workspacePath: string]: Array<ConversationSummary>;
}

function fakeDeps(
  init: {
    rows?: Array<WorkspaceInfo>;
    summaries?: SummariesByWorkspace;
    live?: Array<LiveConversationRef>;
    archived?: Array<string>;
    enrichRows?: (rows: Array<WorkspaceInfo>) => Promise<void>;
  } = {},
): WorkspaceListingDeps {
  const rows = init.rows ?? [];
  const summaries = new Map(Object.entries(init.summaries ?? {}));
  const live = init.live ?? [];
  const archived = new Set(init.archived ?? []);

  return {
    listRows: async () => rows,
    enrichRows: init.enrichRows ?? (async () => {}),
    conversationSummaries: {
      listMany: async (workspacePaths: Array<string>) => new Map(workspacePaths.map((p) => [p, summaries.get(p) ?? []])),
    },
    archivedLookup: (paths: Array<string>) => new Map(paths.map((p) => [p, archived.has(p)])),
    listLiveConversations: () => live,
  };
}

async function warm(service: WorkspaceListing): Promise<void> {
  await service.pin();
  await Promise.resolve();
  await Promise.resolve();
}

describe('WorkspaceListing.taskIndex', () => {
  const tasks: Array<TaskWorkspace> = [
    { id: 'a', path: '/tasks/a', primary: '/w/api', name: 'Sync', state: 'ready', createdAt: 10, checkouts: [] },
    { id: 'b', path: '/tasks/b', primary: '/w/api', name: 'Offline', state: 'active', createdAt: 20, basedOn: 'a', checkouts: [] },
    { id: 'c', path: '/tasks/c', primary: '/w/ui', name: 'Themes', state: 'active', createdAt: 30, checkouts: [] },
    { id: 'd', path: '/tasks/d', primary: '/w/ui', name: 'Colors', state: 'archived', createdAt: 40, checkouts: [] },
    { id: 'e', path: '/tasks/e', primary: '/w/gone', name: 'Missing', state: 'active', createdAt: 50, checkouts: [] },
  ];
  function listing() {
    const enrichRows = vi.fn(async () => {});
    const deps = fakeDeps({
      rows: [row('/w/ui'), row('/w/api', { name: 'Backend' }), row('/w/empty'), row('/w/gone', { missing: true }), row('/w/agent', { nature: 'agent' })],
      summaries: {
        '/tasks/a': [summary('first', '2026-03-10', { firstMessage: 'Implement retries' }), summary('hidden', '2026-03-11', { name: 'Retries' })],
        '/tasks/d': [summary('preview', '2026-03-12', { name: 'Retry colors' })],
      },
      archived: ['/conversations/hidden.jsonl', '/conversations/preview.jsonl'],
      enrichRows,
    });
    const scans = vi.spyOn(deps.conversationSummaries, 'listMany');
    const service = new WorkspaceListing({ ...deps, listTasks: () => tasks });
    return { service, scans, enrichRows };
  }

  it('counts before paging, ranks by latest activity and keeps the whole primary filter available', async () => {
    const { service } = listing();
    const first = await service.taskIndex({ op: 'index', tab: 'active', limit: 1 });
    expect(isTaskResult('index', { index: first })).toBe(true);
    expect(first).toMatchObject({
      rows: [{ id: 'a', lastActivity: Date.parse('2026-03-11') }],
      primaries: [{ path: '/w/api' }, { path: '/w/empty' }, { path: '/w/ui' }],
      counts: { active: 3, ready: 1, archived: 1 },
      total: 3,
    });
    const rest = await service.taskIndex({ op: 'index', tab: 'active', offset: 1 });
    expect(rest.rows).toMatchObject([{ id: 'c' }, { id: 'b', basedOnName: 'Sync' }]);
    const filtered = await service.taskIndex({ op: 'index', tab: 'ready', primary: '/w/api' });
    expect(filtered).toMatchObject({ rows: [{ id: 'a' }], counts: { active: 2, ready: 1, archived: 0 }, total: 1, primaries: first.primaries });
    expect((await service.taskIndex({ op: 'index', tab: 'archived' })).rows).toMatchObject([{ id: 'd' }]);
  });

  it('searches the complete cached conversation tier, task names and owner names without probing Git on keystrokes', async () => {
    const { service, scans, enrichRows } = listing();
    const search = (query: string, includeArchived = false) => service.taskIndex({ op: 'index', tab: 'all', query, includeArchived });
    expect((await search(' RETR ')).rows).toMatchObject([
      { id: 'a', matchedConversationIds: ['first'], matchedConversations: [{ id: 'first', name: 'Implement retries', messageCount: 1 }] },
    ]);
    expect((await search('retr', true)).rows).toMatchObject([
      { id: 'd', matchedConversationIds: ['preview'] },
      { id: 'a', matchedConversationIds: ['first', 'hidden'] },
    ]);
    expect((await search('backend')).rows.map((task) => task.id)).toEqual(['a', 'b']);
    expect((await search('offline')).rows.map((task) => task.id)).toEqual(['b']);
    expect((await search('preview')).rows).toEqual([]);
    expect(scans).toHaveBeenCalledTimes(1);
    expect(enrichRows).not.toHaveBeenCalled();
  });
});

describe('WorkspaceListing.searchLauncher contract', () => {
  it('brings the current task and its primary into the window ahead of favorites and other queued work', async () => {
    const primary = '/w/zeta';
    const task: TaskWorkspace = { id: 'current', primary, path: '/tasks/z', name: 'Late', createdAt: 1, state: 'active', checkouts: [] };
    const recent = new Date().toISOString();
    const service = new WorkspaceListing({
      ...fakeDeps({
        rows: [row('/w/favorite', { favorite: true }), row('/w/waiting'), row(primary)],
        summaries: { '/w/waiting': Array.from({ length: 12 }, (_, i) => summary('w' + i, recent)) },
      }),
      listTasks: () => [task, { ...task, id: 'other', path: '/tasks/a', name: 'Early' }],
    });
    const context = [
      { workspacePath: task.path, conversationId: 's', phase: 'current', since: 0 },
      { workspacePath: '/w/waiting', conversationId: 'w0', phase: 'waiting', since: 1 },
    ] as const;
    const result = await service.searchLauncher({ query: '', context: [...context], limit: 1 });
    expect(result.workspaceOrder).toEqual([task.path, primary]);
    expect((await service.searchLauncher({ query: '', context: [...context], taskCapableOnly: true, limit: 1 })).workspaceOrder).toEqual([primary]);
    expect((await service.searchLauncher({ query: '', context: [...context], scope: 'workspaces' })).workspaceOrder?.slice(0, 3)).toEqual([task.path, primary, '/w/waiting']);
  });

  it('gives archived conversations half weight in both kinds of workspace without exposing them', async () => {
    const task: TaskWorkspace = { id: 't', primary: '/w/app', path: '/tasks/t', name: 'Fix', createdAt: 1, state: 'active', checkouts: [] };
    const recent = new Date().toISOString();
    const archived = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
    const service = new WorkspaceListing({
      ...fakeDeps({
        rows: [row('/w/app'), row('/w/old'), row('/w/retired'), row('/w/busy')],
        summaries: {
          '/w/app': [summary('a', recent), summary('b', recent)],
          '/w/retired': archived.map((id) => summary(id, recent)),
          '/w/old': [summary('today', recent), ...Array.from({ length: 100 }, (_, i) => summary('old-' + i, '2020-01-01'))],
          '/w/busy': [summary('x', recent), summary('y', recent), summary('z', recent), summary('more', recent)],
          [task.path]: [summary('one', recent), summary('two', recent), summary('hidden', recent)],
        },
        archived: ['/conversations/hidden.jsonl', ...archived.map((id) => '/conversations/' + id + '.jsonl')],
      }),
      listTasks: () => [task],
    });
    const hits = await service.searchLauncher({ query: '' });
    expect(hits.workspaceOrder).toEqual(['/w/busy', '/w/retired', task.path, '/w/app', '/w/old']);
    expect(hits.tasks).toMatchObject([{ unarchivedConversationCount: 2 }]);
    expect(hits.workspaces.find((workspace) => workspace.path === '/w/retired')?.unarchivedConversationCount).toBe(0);
    expect(hits.conversations.some((hit) => hit.archived)).toBe(false);
  });

  it('halves each conversation’s weight every six hours and ages cached activity against favorites', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const hour = 3_600_000;
      const pair = (age: number) => ['a', 'b'].map((id) => summary(id + age, new Date(now - age * hour).toISOString()));
      const service = new WorkspaceListing(
        fakeDeps({
          rows: [row('/w/favorite', { favorite: true }), row('/w/now'), row('/w/five'), row('/w/seven')],
          summaries: {
            '/w/now': [summary('now', new Date(now).toISOString())],
            '/w/five': pair(5),
            '/w/seven': pair(7),
          },
        }),
      );
      const order = async () => (await service.searchLauncher({ query: '' })).workspaceOrder;
      expect(await order()).toEqual(['/w/five', '/w/now', '/w/seven', '/w/favorite']);
      vi.setSystemTime(now + 24 * hour);
      expect(await order()).toEqual(['/w/favorite', '/w/five', '/w/now', '/w/seven']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('combines cached Pi activity with current external activity while counting only non-archived conversations', async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const at = new Date(start).toISOString();
      const service = new WorkspaceListing({
        ...fakeDeps({ rows: [row('/mixed'), row('/external')], summaries: { '/mixed': [summary('pi', at)] } }),
        listExternalConversations: () => {
          const modified = new Date().toISOString();
          return [
            { id: 'retired', cwd: '/mixed', archived: true, messageCount: 1, created: at, modified },
            { id: 'current', cwd: '/external', messageCount: 1, created: at, modified },
          ];
        },
      });
      const opening = await service.searchLauncher({ query: '' });
      expect(opening.workspaces).toMatchObject([
        { path: '/mixed', unarchivedConversationCount: 1 },
        { path: '/external', unarchivedConversationCount: 1 },
      ]);
      expect(opening.conversations.map((hit) => hit.conversationId).sort()).toEqual(['current', 'pi']);

      vi.setSystemTime(start + 12 * 3_600_000);
      expect((await service.searchLauncher({ query: '' })).workspaceOrder).toEqual(['/external', '/mixed']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts frequent use today above stale waiting work, but a busy week ago below one conversation today', async () => {
    const today = new Date().toISOString();
    const lastWeek = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const service = new WorkspaceListing(
      fakeDeps({
        rows: ['waiting', 'busy', 'done', 'once', 'past'].map((name) => row('/w/' + name)),
        summaries: {
          '/w/waiting': [summary('waiting', '2020-01-01')],
          '/w/done': [summary('done', '2020-01-01')],
          '/w/busy': Array.from({ length: 40 }, (_, i) => summary('new-' + i, today)),
          '/w/once': [summary('once', today)],
          '/w/past': Array.from({ length: 40 }, (_, i) => summary('past-' + i, lastWeek)),
        },
      }),
    );
    const hits = await service.searchLauncher({
      query: '',
      context: [
        { workspacePath: '/w/waiting', conversationId: 'waiting', phase: 'waiting', since: 1 },
        { workspacePath: '/w/done', conversationId: 'done', phase: 'done', since: 1 },
      ],
    });
    expect(hits.workspaceOrder).toEqual(['/w/done', '/w/busy', '/w/waiting', '/w/once', '/w/past']);
  });

  it('ranks parked work below working but above ordinary history for both workspaces and conversations', async () => {
    const rows = (['current', 'parked', 'draft', 'done', 'waiting', 'waiting', 'working'] as const).map((phase, i) => ({
      phase,
      workspacePath: '/w/' + i,
      conversationId: 's' + i,
      since: 10 - i,
    }));
    const service = new WorkspaceListing(
      fakeDeps({
        rows: [...rows.map(({ workspacePath }) => row(workspacePath)), row('/w/history')],
        summaries: {
          ...Object.fromEntries(rows.map(({ workspacePath, conversationId }) => [workspacePath, [summary(conversationId, '2026-01-01')]])),
          '/w/history': [summary('history', '2026-01-02')],
        },
      }),
    );
    const hits = await service.searchLauncher({ query: '', context: rows });
    expect(hits.conversations.map((hit) => hit.conversationId)).toEqual(['s3', 's5', 's4', 's2', 's6', 's1', 'history']);
    expect(hits.conversations[0].phase).toBe('done');
    expect(hits.workspaceOrder?.[0]).toBe('/w/0');
    expect(hits.workspaceOrder?.slice(-3)).toEqual(['/w/6', '/w/1', '/w/history']);
  });

  it('ranks primary names above incidental root matches before paging and only fans out task matches from named owners or deliberate paths', async () => {
    const root = '/tmp/pimote-preview';
    const api = row(root + '/api', { favorite: true });
    const app = row(root + '/pimote');
    const task: TaskWorkspace = { id: 'a', path: root + '/tasks/a', primary: api.path, name: 'Alpha', createdAt: 1, checkouts: [], state: 'active' };
    const service = new WorkspaceListing({
      ...fakeDeps({
        rows: [api, app, row(root + '/pimote-next'), row(root + '/my-pimote'), row(root + '/tools', { tags: ['pimote'] }), row(root + '/web')],
        summaries: {
          [root + '/web']: [summary('web', '2026-03-10', { name: 'Pimote docs' })],
          [task.path]: [summary('unused', '2026-03-10')],
        },
      }),
      listTasks: () => [task, { ...task, id: 'b', path: root + '/tasks/b', primary: app.path, name: 'Beta' }],
    });
    const hits = await service.searchLauncher({ query: 'Pimote', limit: 1 });
    expect(hits).toMatchObject({ workspaces: [{ path: app.path }], tasks: [{ id: 'b' }], conversations: [{ conversationId: 'web' }] });
    expect((await service.searchLauncher({ query: 'Pimote' })).workspaceOrder?.slice(0, 3)).toEqual([app.path, root + '/tasks/b', root + '/pimote-next']);
    expect((await service.searchLauncher({ query: 'pimote-preview/api' })).tasks).toMatchObject([{ id: 'a' }]);
    const page = await service.query({ query: 'Pimote', limit: 5 });
    expect(page.rows.map((row) => row.name)).toEqual(['pimote', 'pimote-next', 'my-pimote', 'tools', 'web']);
    expect(page.rows.at(-1)?.matchedConversationIds).toEqual(['web']);
    expect((await service.query({ query: 'Pimote', offset: 5 })).rows).toMatchObject([{ path: api.path }]);
  });

  it('limits task destinations only after removing unavailable, retired, agent and legacy worktree hub rows', async () => {
    const service = new WorkspaceListing(
      fakeDeps({
        rows: [
          row('/w/agent', { nature: 'agent' }),
          row('/w/archive', { archived: true }),
          row('/w/hub', { hub: { representation: 'worktree' } }),
          row('/w/missing', { missing: true }),
          row('/w/repo', { taskCount: 0 }),
        ],
      }),
    );
    const hits = await service.searchLauncher({ query: '', taskCapableOnly: true, includeArchived: true, limit: 1 });
    expect(hits).toMatchObject({ workspaces: [{ path: '/w/repo' }], tasks: [], conversations: [] });
  });

  it('matches named primaries through to ready tasks and conversations without offering retired checkouts as destinations', async () => {
    const primary = '/w/a';
    const ready: TaskWorkspace = { id: 'ready', primary, path: '/tasks/1', name: 'Isolate', state: 'ready', createdAt: 1, checkouts: [] };
    const service = new WorkspaceListing({
      ...fakeDeps({
        rows: [row(primary, { name: 'Project' })],
        summaries: { '/tasks/1': [summary('live', '2026-03-10')], '/tasks/2': [summary('history', '2026-03-11')] },
      }),
      listTasks: () => [ready, { ...ready, id: 'old', path: '/tasks/2', state: 'archived' }],
    });
    const hits = await service.searchLauncher({ query: 'project' });
    expect(hits).toMatchObject({ tasks: [{ id: 'ready', ready: true }], conversations: [{ conversationId: 'live', taskId: 'ready', primary }] });
    expect((await service.searchLauncher({ query: 'Isolate', scope: 'conversations' })).conversations).toEqual(hits.conversations);
    const all = await service.searchLauncher({ query: 'project', includeArchived: true });
    expect(all.tasks).toEqual(hits.tasks);
    expect(hits.archivedTasks).toBeUndefined();
    expect(all.archivedTasks).toEqual([{ id: 'old', name: 'Isolate', primary }]);
    expect((await service.searchLauncher({ query: '', scope: 'workspaces', includeArchived: true })).archivedTasks).toBeUndefined();
    expect(all.conversations[0]).toMatchObject({ conversationId: 'history', taskId: 'old', taskArchived: true, primary });
  });

  it('finds the Manager and its pinned conversation only in the launcher, excluding old Pi conversations', async () => {
    const managerPath = '/pimote/manager-root';
    const service = new WorkspaceListing({
      ...fakeDeps({
        rows: [row('/w/project')],
        summaries: {
          [managerPath]: [summary('manager-conversation', '2026-01-02T00:00:00Z', { name: 'Manager planning' })],
        },
      }),
      launcherOnlyRows: [row(managerPath, { nature: 'agent', agent: { name: 'Manager' } })],
    });
    await warm(service);

    const results = await service.searchLauncher({ query: 'manager' });
    expect(results.workspaces.map((workspace) => workspace.path)).toEqual([managerPath]);
    expect(results.conversations).toMatchObject([
      { conversationId: agentConversationId(managerPath), workspacePath: managerPath, workspace: { nature: 'agent', agent: { name: 'Manager' } } },
    ]);

    const dashboard = await service.query({ query: 'manager' });
    expect(dashboard.rows).toEqual([]);
    expect((await service.query({})).rows.map((workspace) => workspace.path)).toEqual(['/w/project']);
  });

  it('searches task checkouts and their conversations without displacing primaries or changing Home', async () => {
    const primary = '/w/alpha';
    const task = { id: 'release', primary, name: 'Release notes', path: '/tasks/release' };
    const service = new WorkspaceListing({
      ...fakeDeps({
        rows: [row(primary)],
        summaries: {
          [task.path]: [summary('live', '2026-01-01', { name: 'Write notes' }), summary('old', '2026-01-02', { name: 'Old notes' })],
        },
        archived: ['/conversations/old.jsonl'],
      }),
      listTasks: () => [{ ...task, createdAt: 1, state: 'active', checkouts: [] }],
    });

    const hits = await service.searchLauncher({ query: 'alpha', scope: 'workspaces', limit: 1 });
    expect(hits.workspaces.map((workspace) => workspace.path)).toEqual([primary]);
    expect(hits.tasks).toEqual([task]);
    expect((await service.searchLauncher({ query: 'RELEASE' })).tasks).toEqual([task]);
    expect((await service.searchLauncher({ query: 'unrelated' })).tasks).toEqual([]);
    const conversations = await service.searchLauncher({ query: 'notes', scope: 'conversations' });
    expect(conversations.tasks ?? []).toEqual([]);
    expect(conversations.conversations).toMatchObject([{ conversationId: 'live', workspaceName: task.name, workspacePath: task.path }]);
    expect((await service.query({})).rows.map((workspace) => workspace.path)).toEqual([primary]);
  });

  it('honors scope isolation across all, workspaces, and conversations', async () => {
    const service = new WorkspaceListing(
      fakeDeps({
        rows: [row('/w/alpha', { name: 'alpha' })],
        summaries: {
          '/w/alpha': [summary('s1', '2026-01-02T00:00:00Z', { name: 'alpha release', firstMessage: 'ship it' })],
        },
      }),
    );
    await warm(service);

    const all = await service.searchLauncher({ query: 'alpha' });
    expect(all.workspaces.map((f) => f.path)).toEqual(['/w/alpha']);
    expect(all.conversations.map((s) => s.conversationId)).toEqual(['s1']);

    const workspacesOnly = await service.searchLauncher({ query: 'alpha', scope: 'workspaces' });
    expect(workspacesOnly.workspaces.map((f) => f.path)).toEqual(['/w/alpha']);
    expect(workspacesOnly.conversations).toEqual([]);

    const conversationsOnly = await service.searchLauncher({ query: 'alpha', scope: 'conversations' });
    expect(conversationsOnly.workspaces).toEqual([]);
    expect(conversationsOnly.conversations.map((s) => s.conversationId)).toEqual(['s1']);
  });

  it('clamps limit to [1, 25] per category with default 10', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(`/w/item-${String(i).padStart(2, '0')}`));
    const summaries: SummariesByWorkspace = {
      '/w/item-00': Array.from({ length: 30 }, (_, i) =>
        summary(`s-${String(i).padStart(2, '0')}`, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), {
          name: `item conversation ${i}`,
        }),
      ),
    };
    const service = new WorkspaceListing(fakeDeps({ rows, summaries }));
    await warm(service);

    const defaulted = await service.searchLauncher({ query: 'item' });
    expect(defaulted.workspaces).toHaveLength(10);
    expect(defaulted.conversations).toHaveLength(10);

    const tooLow = await service.searchLauncher({ query: 'item', limit: 0 });
    expect(tooLow.workspaces).toHaveLength(1);
    expect(tooLow.conversations).toHaveLength(1);

    const tooHigh = await service.searchLauncher({ query: 'item', limit: 200 });
    expect(tooHigh.workspaces).toHaveLength(25);
    expect(tooHigh.conversations).toHaveLength(25);

    const nonFinite = await service.searchLauncher({ query: 'item', limit: Number.NaN });
    expect(nonFinite.workspaces).toHaveLength(10);
    expect(nonFinite.conversations).toHaveLength(10);
  });

  it('excludes archived workspaces and archived conversations unless includeArchived is true', async () => {
    const service = new WorkspaceListing(
      fakeDeps({
        rows: [row('/w/active-app', { name: 'active-app' }), row('/w/old-app', { name: 'old-app', archived: true })],
        summaries: {
          '/w/active-app': [summary('live-s', '2026-01-02T00:00:00Z', { name: 'app refactor' }), summary('arch-s', '2026-01-03T00:00:00Z', { name: 'app archived refactor' })],
        },
        archived: ['/conversations/arch-s.jsonl'],
      }),
    );
    await warm(service);

    const gated = await service.searchLauncher({ query: 'app' });
    expect(gated.workspaces.map((f) => f.path)).toEqual(['/w/active-app']);
    expect(gated.conversations.map((s) => s.conversationId)).toEqual(['live-s']);

    const open = await service.searchLauncher({ query: 'app', includeArchived: true });
    expect(open.workspaces.map((f) => f.path)).toEqual(['/w/active-app', '/w/old-app']);
    expect(open.conversations.map((s) => s.conversationId)).toEqual(['arch-s', 'live-s']);
  });

  it('matches indexed workspace and conversation fields case-insensitively and returns displayable conversation hits', async () => {
    const service = new WorkspaceListing(
      fakeDeps({
        rows: [
          row('/w/agents/ada', { name: 'ada', nature: 'agent', agent: { name: 'Architect' }, tags: ['design'] }),
          row('/w/deep/api-service', { name: 'api-service', tags: ['backend'] }),
        ],
        summaries: {
          '/w/deep/api-service': [
            summary('s-name', '2026-02-01T10:00:00Z', { name: 'Webhook Retry Spec', firstMessage: 'hello' }),
            summary('s-msg', '2026-02-02T10:00:00Z', { firstMessage: 'Investigate flaky CI timeout' }),
          ],
        },
      }),
    );
    await warm(service);

    expect((await service.searchLauncher({ query: 'ARCHITECT', scope: 'workspaces' })).workspaces.map((f) => f.path)).toEqual(['/w/agents/ada']);
    expect((await service.searchLauncher({ query: 'deep/api', scope: 'workspaces' })).workspaces.map((f) => f.path)).toEqual(['/w/deep/api-service']);
    expect((await service.searchLauncher({ query: 'BACKEND', scope: 'workspaces' })).workspaces.map((f) => f.path)).toEqual(['/w/deep/api-service']);

    const byName = await service.searchLauncher({ query: 'WEBHOOK', scope: 'conversations' });
    expect(byName.conversations).toEqual([
      {
        conversationId: 's-name',
        workspacePath: '/w/deep/api-service',
        workspaceName: 'api-service',
        workspace: { nature: 'code', shortcutCount: 0 },
        name: 'Webhook Retry Spec',
        firstMessage: 'hello',
        modified: new Date('2026-02-01T10:00:00Z').getTime(),
        archived: false,
        features: expect.arrayContaining(['treeNavigation']),
      },
    ]);

    const byFirstMessage = await service.searchLauncher({ query: 'FLAKY CI', scope: 'conversations' });
    expect(byFirstMessage.conversations.map((s) => s.conversationId)).toEqual(['s-msg']);
    expect(byFirstMessage.conversations[0].firstMessage).toBe('Investigate flaky CI timeout');
  });

  it('keeps a saved conversation’s advertised controls in launcher results', async () => {
    const cwd = '/w/app';
    const at = '2026-02-01T10:00:00Z';
    const service = new WorkspaceListing({
      ...fakeDeps({ rows: [row('/w/project')] }),
      listTasks: () => [{ id: 'task', primary: '/w/project', name: 'Design', path: cwd, state: 'active', createdAt: 1, checkouts: [] }],
      listExternalConversations: () => [{ id: 'external', harnessId: 'acp', name: 'Inspect images', cwd, created: at, modified: at, messageCount: 0, features: ['imageInput'] }],
    });
    const result = await service.searchLauncher({ query: 'inspect', scope: 'conversations' });
    expect(result.conversations).toMatchObject([{ conversationId: 'external', taskId: 'task', harnessId: 'acp', features: ['imageInput'] }]);
    const index = await service.taskIndex({ op: 'index', tab: 'active', query: 'inspect' });
    expect(index.rows).toMatchObject([{ id: 'task', matchedConversations: [{ id: 'external', harnessId: 'acp', features: ['imageInput'] }] }]);
  });

  it('includes workspace identity and only other open users in conversation-only searches, without coloring closed history', async () => {
    const path = '/w/team';
    const service = new WorkspaceListing({
      ...fakeDeps({
        rows: [row(path, { nature: 'code', shortcutCount: 1 })],
        summaries: { [path]: [summary('shared', '2026-03-02'), summary('closed', '2026-03-01')] },
      }),
      openConversations: () => ({
        users: (workspace, id) => (workspace === path && id === 'shared' ? ['Alex', 'Lee', 'Sam'] : []),
        summary: () => ({ openConversationCount: 1, openUsers: ['Alex', 'Lee', 'Sam'] }),
      }),
      conversationPhase: () => 'done',
    });
    const search = (viewer: string) => service.searchLauncher({ query: 'team', scope: 'conversations', viewer });
    const { conversations } = await search('Lee');
    expect(conversations).toMatchObject([
      { conversationId: 'shared', workspace: { nature: 'code', shortcutCount: 1 }, open: { phase: 'done', otherUsers: ['Alex', 'Sam'] } },
      { conversationId: 'closed', workspace: { nature: 'code', shortcutCount: 1 } },
    ]);
    expect(conversations[1].open).toBeUndefined();
    expect((await search('Pat')).conversations[0].open?.otherUsers).toEqual(['Alex', 'Lee', 'Sam']);
  });

  it('balances favorites and history on opening but gives explicit name matches priority when typing', async () => {
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const service = new WorkspaceListing(
      fakeDeps({
        rows: [row('/w/my-pimote-tools', { name: 'my-pimote-tools', favorite: true }), row('/w/pimote', { name: 'pimote' }), row('/w/zeta', { name: 'zeta' })],
        summaries: {
          '/w/pimote': [
            summary('s-msg-newer', daysAgo(15), { firstMessage: 'fix auth bug' }),
            summary('s-name-older', daysAgo(16), { name: 'auth migration', firstMessage: 'start' }),
          ],
          '/w/zeta': [summary('s-latest', daysAgo(14), { name: 'other work' })],
        },
      }),
    );
    await warm(service);

    const empty = await service.searchLauncher({ query: '' });
    expect(empty.workspaces.map((f) => f.path)).toEqual(['/w/my-pimote-tools', '/w/zeta', '/w/pimote']);
    expect(empty.conversations.map((s) => s.conversationId)).toEqual(['s-latest', 's-msg-newer', 's-name-older']);

    // Non-empty workspace query: display-name prefix match ('pimote') beats substring match ('my-pimote-tools').
    const workspaceRank = await service.searchLauncher({ query: 'pimote', scope: 'workspaces' });
    expect(workspaceRank.workspaces.map((f) => f.path)).toEqual(['/w/pimote', '/w/my-pimote-tools']);

    // Non-empty conversation query: name match beats newer firstMessage-only match.
    const conversationRank = await service.searchLauncher({ query: 'auth', scope: 'conversations' });
    expect(conversationRank.conversations.map((s) => s.conversationId)).toEqual(['s-name-older', 's-msg-newer']);
  });

  it('never mutates active connection pins, order tokens, or epochs and enriches only the bounded slice', async () => {
    const enrichRows = vi.fn(async () => {});
    const rows = Array.from({ length: 15 }, (_, i) => row(`/w/repo-${String(i).padStart(2, '0')}`));
    const service = new WorkspaceListing(fakeDeps({ rows, enrichRows }));

    const pin = await service.pin('conn-1');
    const before = await service.query({ connectionId: 'conn-1', offset: 0, limit: 5 });
    enrichRows.mockClear();

    const hit = await service.searchLauncher({ query: 'repo', limit: 3 });
    expect(hit.workspaces).toHaveLength(3);
    expect(enrichRows).toHaveBeenCalledTimes(1);
    expect(enrichRows.mock.calls[0][0]).toHaveLength(3);

    const after = await service.query({ connectionId: 'conn-1', offset: 0, limit: 5 });
    expect(after.orderToken).toBe(pin.token);
    expect(after.epoch).toBe(before.epoch);
    expect(after.rows.map((r) => r.path)).toEqual(before.rows.map((r) => r.path));
  });

  it('populates conversation hits on a cold server without requiring a prior pin()', async () => {
    const service = new WorkspaceListing(
      fakeDeps({
        rows: [row('/w/pimote', { name: 'pimote' })],
        summaries: {
          '/w/pimote': [summary('cold-s', '2026-04-01T00:00:00Z', { name: 'Cold start conversation' })],
        },
      }),
    );

    const result = await service.searchLauncher({ query: 'cold' });
    expect(result.conversations.map((s) => s.conversationId)).toEqual(['cold-s']);
  });

  it('returns cached results immediately without blocking on slow git status probes', async () => {
    const pending = Promise.withResolvers<void>();
    const requestStatusRefresh = vi.fn(() => pending.promise);
    const service = new WorkspaceListing({
      ...fakeDeps({ rows: [row('/w/pimote', { name: 'pimote' })] }),
      requestStatusRefresh,
    });
    await warm(service);

    const result = await service.searchLauncher({ query: 'pimote', scope: 'workspaces' });
    expect(result.workspaces.map((f) => f.path)).toEqual(['/w/pimote']);
    expect(requestStatusRefresh).toHaveBeenCalledTimes(1);
    pending.resolve();
  });
});
