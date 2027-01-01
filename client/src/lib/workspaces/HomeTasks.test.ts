// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { ArchiveRow, TaskChoice, TaskIndexRequest, TaskRequest, TaskResult, WorkspaceInfo } from '@pimote/shared';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import { onRotationLauncherRequest } from '#lib/launcher/rotation-launcher.js';

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

vi.mock('#lib/stores/connection.svelte.js', () => {
  const base = { status: 'connected', managers: [], send: vi.fn(), onEvent: vi.fn(() => () => {}) };
  const connection = new Proxy<Record<string, unknown>>(base, {
    get(target, prop) {
      if (typeof prop !== 'string') {
        return undefined;
      }
      return (target[prop] ??= vi.fn());
    },
  });
  return { connection, isConversationNotFoundError: () => false };
});

const { homeNavigation } = await import('#lib/home/navigation.svelte.js');
const { workspaceStore } = await import('#lib/stores/workspace-store.svelte.js');
const { connection } = await import('#lib/stores/connection.svelte.js');
const { default: HomeTasks } = await import('./HomeTasks.test.svelte');
const { default: WorkspacePane } = await import('#lib/components/WorkspacePane.svelte');

type Task = NonNullable<TaskResult['tasks']>[number];
const primary = '/w/stack';
const landed = 'b'.repeat(40);
const unmerged = { name: 'stack', head: 'c'.repeat(40), primary: landed, branch: 'main', subject: 'Fix reconnect', ahead: 1, behind: 0, abandoned: [] };
const task: Task = {
  id: 'filters',
  name: 'Search filters',
  primary,
  path: '/tasks/filters/stack',
  state: 'active',
  createdAt: 1,
  checkouts: [
    { name: 'stack', source: primary, mode: 'worktree', startBranch: 'main' },
    { name: 'one', source: '/w/one', mode: 'shared' },
  ],
  conversations: [{ id: 'chat', name: 'Rank results', updatedAt: 1, archived: false }],
};
const voice: Task = { ...task, id: 'voice', name: 'Voice reconnect', path: '/tasks/voice/stack', conversations: [] };
const other: Task = { ...voice, primary: '/w/beta', id: 'cache', name: 'Cache files', path: '/tasks/cache/beta' };
const archived: Task = {
  ...task,
  id: 'old',
  name: 'Quick switcher',
  path: '/tasks/old/stack',
  state: 'archived',
  checkouts: [{ ...task.checkouts[0], finalCommit: 'a'.repeat(40), landedCommit: landed }],
  conversations: [{ id: 'old-chat', name: 'Switch commands', updatedAt: 1, archived: true }],
};
let tasks: Array<Task>;

function index(request: TaskIndexRequest): TaskResult {
  const term = request.query?.toLowerCase() ?? '';
  const owned = tasks.filter((row) => row.name.toLowerCase().includes(term) || row.conversations.some((conversation) => conversation.name.toLowerCase().includes(term)));
  const active = owned.filter((row) => row.state !== 'archived');
  const old = owned.filter((row) => row.state === 'archived');
  const matches = { all: request.includeArchived ? owned : active, active, archived: old }[request.tab];
  return {
    index: {
      rows: matches.slice(request.offset ?? 0, (request.offset ?? 0) + Math.min(8, request.limit ?? 8)).map(({ conversations, ...workspace }) => ({
        ...workspace,
        lastActivity: 1,
        openUsers: [...new Set(conversations.flatMap((conversation) => conversation.openUsers ?? []))],
        openConversationCount: conversations.filter((conversation) => conversation.openUsers?.length).length,
        matchedConversations: request.query ? conversations.filter((conversation) => conversation.name.toLowerCase().includes(term)) : undefined,
      })),
      counts: { active: active.length, archived: old.length },
      total: matches.length,
      primaries: [
        { path: primary, name: 'stack' },
        { path: '/w/beta', name: 'beta' },
      ],
    },
  };
}

function respond(request: TaskRequest): TaskResult {
  switch (request.op) {
    case 'archives': {
      const archivedAt = Date.now() - 3_600_000;
      const { conversations, ...retired } = archived;
      const { conversations: _active, ...active } = task;
      const rows: Array<ArchiveRow> = [
        {
          kind: 'task',
          primary,
          primaryName: 'stack',
          archivedAt,
          task: retired,
          conversations: conversations.map((conversation) => ({ ...conversation, archived: false, cwd: archived.path, archivedAt })),
        },
        {
          kind: 'conversation',
          primary: '/elsewhere',
          primaryName: 'Unlisted project',
          archivedAt,
          conversation: { id: 'direct-old', name: 'Switch branches', cwd: '/elsewhere', updatedAt: 1, archivedAt, archived: true },
        },
      ];
      if (request.scope === 'all') {
        rows.unshift({
          kind: 'conversation',
          primary,
          primaryName: 'stack',
          archivedAt,
          task: active,
          conversation: { id: 'third', name: 'Switch colors', cwd: task.path, updatedAt: 1, archivedAt, archived: true },
        });
      }
      const offset = request.offset ?? 0;
      const term = request.query?.toLowerCase() ?? '';
      const matches = rows.filter((row) => {
        const names = row.kind === 'task' ? [row.task.name, ...row.conversations.map((item) => item.name)] : [row.conversation.name];
        return names.some((name) => name.toLowerCase().includes(term));
      });
      return { archives: { rows: matches.slice(offset, offset + 1), total: matches.length } };
    }
    case 'index':
      return index(request);
    case 'list':
      return { tasks: tasks.filter((row) => row.primary === request.primary && (!request.id || row.id === request.id)) };
    case 'choices': {
      const choice: TaskChoice = { name: 'stack', source: primary, agent: false, branches: ['main', 'next'], defaultBranch: 'main', inherited: 'main', sharing: [] };
      return { choices: [choice, { ...choice, name: 'one', source: '/w/one' }] };
    }
    case 'archive_review':
      return { review: { token: 'reviewed', checkouts: [unmerged] } };
    case 'archive':
      return { skipped: [{ id: voice.id, reason: 'one has uncommitted changes' }] };
    default: {
      const { id, name, path, checkouts } = request.op === 'restore' ? archived : task;
      return { task: { id, name, path, primary, state: 'active', createdAt: 1, checkouts } };
    }
  }
}

const requested = vi.fn(respond);
const launch = vi.fn();
let cleanup: () => Promise<void>;
function render(props: Parameters<typeof HomeTasks>[1] = {}) {
  const target = document.createElement('div');
  document.body.append(target);
  Object.defineProperties(target, { offsetHeight: { value: 900 }, offsetWidth: { value: 640 }, clientHeight: { value: 900 }, clientWidth: { value: 640 } });
  const component = mount(HomeTasks, { target, props: { ...props, scrollElement: target } });
  const stop = onRotationLauncherRequest(launch);
  cleanup = async () => {
    stop();
    await unmount(component);
  };
}

function control(name: RegExp) {
  const match = [...document.querySelectorAll<HTMLElement>('button,[role="menuitem"]')].find((b) =>
    name.test((b.getAttribute('aria-label') || b.textContent || '').trim().replaceAll(/\s+/g, ' ')),
  );
  if (!match) {
    throw new Error(`Missing control ${name} in ${document.body.textContent}`);
  }
  return match;
}
async function press(name: RegExp) {
  const button = await vi.waitFor(() => control(name));
  expect(button.matches(':disabled')).toBe(false);
  if (button.getAttribute('aria-haspopup') === 'menu') {
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  } else {
    button.click();
  }
  await tick();
}

beforeEach(() => {
  homeNavigation.target = undefined;
  workspaceStore.showArchived = false;
  workspaceStore.workspaces = [primary, other.primary].map((path) => ({
    path,
    name: path.split('/').at(-1)!,
    folderPath: ['/w', 'tools'],
    nature: 'code',
    shortcutCount: 0,
    tags: [],
    archived: false,
    missing: false,
    favorite: false,
    activeConversationCount: 0,
    externalProcessCount: 0,
  }));
  workspaceStore.conversations.set(primary, [{ id: 'direct', name: 'Plan the release', created: '2026-01-02', modified: '2026-01-02', messageCount: 1 }]);
  tasks = [task, voice, other, archived];
  requested.mockClear();
  launch.mockClear();
  vi.mocked(connection.send)
    .mockClear()
    .mockImplementation(async (command) => {
      if (command.type === 'open_conversation') {
        return { id: '1', success: false, error: command.conversationId ? 'conversation_not_found' : 'conversation_open_cancelled' };
      }
      const data = command.type === 'task_workspace' ? requested(command.request) : {};
      return { id: '1', success: true, data };
    });
});

afterEach(async () => {
  await cleanup();
  document.body.innerHTML = '';
  await drainBodyScrollLockCleanup();
});

describe('Home tasks', () => {
  it('shows active tasks across primaries and only loads conversations for the inline expansion', async () => {
    render();
    await press(/^stack/);
    await press(/^beta/);
    await vi.waitFor(() => expect(control(/^Search filters/).getAttribute('aria-level')).toBe(control(/^Plan the release/).getAttribute('aria-level')));
    await vi.waitFor(() => expect(document.body.textContent).toContain(other.name));
    expect(document.body.textContent).toContain(voice.name);
    expect(document.body.textContent).not.toContain(archived.name);
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'list' }));
    await press(/^Search filters/);
    await press(/^Rank results/);
    expect(requested).toHaveBeenCalledWith({ op: 'list', primary, id: task.id });
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: task.path, conversationId: 'chat' });
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'choices' }));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps independently expanded tasks open and loads conversations only for newly expanded tasks', async () => {
    const goal = 'Find results by tag.\nAllow multiple filters.';
    tasks[0] = { ...task, goal };
    tasks[1] = { ...voice, conversations: [{ ...task.conversations[0], id: 'reconnect', name: 'Try again' }] };
    render();
    await press(/^stack/);
    await press(/^Search filters/);
    await vi.waitFor(() => control(/^Rank results/));
    expect(document.body.textContent).toContain(goal);
    await press(/^Voice reconnect/);
    await vi.waitFor(() => control(/^Try again/));
    expect(control(/^Rank results/)).toBeTruthy();
    expect(requested.mock.calls.filter(([request]) => request.op === 'list')).toHaveLength(2);
    await press(/^Search filters/);
    expect(document.body.textContent).not.toContain('Rank results');
    expect(document.body.textContent).not.toContain(goal);
    expect(control(/^Try again/)).toBeTruthy();
  });

  it('collapses to the root and expands the tree with both kinds of conversation', async () => {
    render();
    await press(/^stack/);
    await vi.waitFor(() => control(/^Search filters/));
    control(/^Search filters/).focus();
    await press(/^Collapse all$/);
    expect(document.querySelectorAll('[role=treeitem]')).toHaveLength(1);
    expect(control(/^\/w/).tabIndex).toBe(0);
    await press(/^Expand all$/);
    await vi.waitFor(() => control(/^Rank results/));
    expect(control(/^Plan the release/)).toBeTruthy();
    await press(/^Tasks\s*3$/);
    await vi.waitFor(() => control(/^Search filters/));
    expect(document.body.textContent).not.toContain('Plan the release');
    await press(/^All$/);
    await vi.waitFor(() => control(/^Rank results/));
    expect(control(/^Plan the release/)).toBeTruthy();
  });

  it('starts conversations in the existing task and stacks work under its primary', async () => {
    render();
    await press(/^stack/);
    await press(/^Task actions for Search filters/);
    await press(/^Stack task/);
    expect(launch).toHaveBeenCalledWith({ view: 'create', primary, stack: task.id });
    expect(control(/^Search filters/).getAttribute('aria-expanded')).toBe('false');
    await press(/^New conversation in Search filters$/);
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: task.path });
  });

  it('loads every page and keeps an expanded task in place across live updates', async () => {
    tasks = Array.from({ length: 12 }, (_, i) => ({ ...task, id: String(i), name: `Task number ${i}`, path: `/tasks/${i}` }));
    render();
    await press(/^stack/);
    await press(/^Task number 0/);
    await vi.waitFor(() => expect(document.body.textContent).toContain('Task number 11'));
    expect(requested).toHaveBeenCalledWith(expect.objectContaining({ op: 'index', offset: 8 }));
    const listener = vi.mocked(connection.onEvent).mock.calls.at(-1)?.[0];
    tasks = [...tasks.slice(1), { ...tasks[0], name: 'Newest title' }];
    listener?.({ type: 'workspaces_changed', epoch: 2, changed: [{ path: primary } as WorkspaceInfo], removedPaths: [] });
    await vi.waitFor(() => expect(document.querySelector('[data-task-id]')?.textContent).toContain('Newest title'));
    expect(control(/^Newest title/).getAttribute('aria-expanded')).toBe('true');
  });

  it('returns matching conversations without loading the entire history', async () => {
    const onSearchState = vi.fn();
    render({ search: 'rank', onSearchState });
    await vi.waitFor(() => expect(control(/^Rank results/).hasAttribute('data-home-result')).toBe(true));
    expect(onSearchState).toHaveBeenCalledWith({ loading: false, count: 1 });
    expect(requested).toHaveBeenCalledWith(expect.objectContaining({ op: 'index', tab: 'all', query: 'rank' }));
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'list' }));
  });

  it('keeps search within the selected task scope', async () => {
    const onSearchState = vi.fn();
    render({ search: 'switch', onSearchState });
    await vi.waitFor(() => expect(onSearchState).toHaveBeenLastCalledWith({ loading: false, count: 0 }));
    await press(/^Archived$/);
    await vi.waitFor(() => control(/^Switch commands/));
    expect(requested).toHaveBeenCalledWith(expect.objectContaining({ op: 'archives', scope: 'mine', query: 'switch' }));
    await vi.waitFor(() => expect(onSearchState).toHaveBeenLastCalledWith({ loading: false, count: 2 }));
    await press(/^All archives$/);
    await vi.waitFor(() => control(/^Switch colors/));
    expect(requested).toHaveBeenCalledWith(expect.objectContaining({ op: 'archives', scope: 'all', query: 'switch' }));
    expect(document.body.textContent).toContain('Search filters');
    await press(/^Tasks$/);
    await vi.waitFor(() => expect(onSearchState).toHaveBeenLastCalledWith({ loading: false, count: 0 }));
    expect(document.body.textContent).not.toContain(archived.name);
    expect(requested).toHaveBeenCalledWith(expect.objectContaining({ op: 'index', tab: 'active', query: 'switch' }));
  });

  it('reports an unavailable navigation target instead of attempting to reveal it', async () => {
    const onHandled = vi.fn();
    render({ target: { kind: 'task', primary, id: 'removed' }, onHandled });
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('no longer available'));
    expect(onHandled).toHaveBeenCalledOnce();
  });

  it('reveals an archived task from the launcher and offers restore without changing its state', async () => {
    const onHandled = vi.fn();
    render({ target: { kind: 'task', primary, id: archived.id }, onHandled });
    await vi.waitFor(() => expect(document.body.textContent).toContain('Switch commands'));
    expect(control(/^Quick switcher/).getAttribute('aria-expanded')).toBe('true');
    expect(onHandled).toHaveBeenCalledOnce();
    expect(control(/^Restore task/)).toBeTruthy();
    expect(workspaceStore.showArchived).toBe(false);
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_conversation' }));
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'restore' }));
  });

  it('keeps checkout information in the task menu and shows who has each conversation open', async () => {
    tasks[0] = {
      ...task,
      conversations: [
        ...task.conversations,
        { id: 'theirs', name: 'Feedback', updatedAt: 2, archived: false, openUsers: ['Sam'] },
        { id: 'mine', name: 'Design', updatedAt: 1, archived: false, openUsers: ['default', 'Lee'] },
      ],
    };
    render();
    await press(/^stack/);
    await vi.waitFor(() => expect(control(/^Search filters/).textContent).toContain('2 open'));
    expect(control(/^Search filters/).textContent).not.toContain('stack');
    await press(/^Search filters/);
    await vi.waitFor(() => control(/^Rank results/));
    const text = document.body.textContent;
    expect(text).toContain('You, Lee');
    expect(text).toContain('Sam');
    expect(text).not.toContain('Worktree');
    await press(/^Task actions for Search filters/);
    await press(/^Checkout details/);
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain('main'));
  });

  it('edits the shared goal while a conversation is open without starting another', async () => {
    tasks[0] = { ...task, goal: 'Add filters', conversations: [{ ...task.conversations[0], openUsers: ['Sam'] }] };
    render();
    await press(/^stack/);
    await press(/^Task actions for Search filters/);
    await press(/^Edit task goal/);
    const field = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Task goal"]')!;
    expect(field.value).toBe('Add filters');
    field.value = '  Filter by tag  ';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    await press(/^Save goal$/);
    expect(requested).toHaveBeenCalledWith(expect.objectContaining({ op: 'set_goal', id: task.id, goal: 'Filter by tag' }));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_conversation' }));
  });

  it('creates a worktree for just the chosen shared member', async () => {
    render();
    await press(/^stack/);
    await press(/^Task actions for Search filters/);
    await press(/^Isolate one/);
    await press(/^Starting branch:/);
    await press(/^next$/);
    await press(/^Create worktree$/);
    expect(requested).toHaveBeenCalledWith({ op: 'isolate', id: task.id, name: 'one', branch: 'next' });
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_conversation' }));
  });

  async function archiveVoice() {
    await press(/^stack/);
    await press(/^Task actions for Voice reconnect/);
    await press(/^Archive task…$/);
    await vi.waitFor(() => control(/^Archive task$/));
  }

  it('warns who has conversations open before archiving one active task and reports a refused archive', async () => {
    tasks[1] = { ...voice, conversations: [{ ...task.conversations[0], openUsers: ['Pat'] }] };
    render();
    await archiveVoice();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Open: Rank results (Pat)'));
    expect(document.body.textContent).toContain('Git-ignored files');
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'archive' }));
    await press(/^Archive task$/);
    expect(requested).toHaveBeenCalledWith({ op: 'archive', primary, ids: [voice.id] });
    await vi.waitFor(() => expect(document.body.textContent).toContain('one has uncommitted changes'));
  });

  it('dispatches the reviewed Done task once when the archive dialog closes', async () => {
    const { rotation } = await import('#lib/stores/rotation.svelte.js');
    const { default: RotationArchiveDialog } = await import('./RotationArchiveDialog.svelte');
    const action = { op: 'archive', conversationId: 'chat', scope: 'task', revision: '1', token: 'membership' } as const;
    rotation.preservation = {
      type: 'rotation_error',
      message: 'Unpublished',
      retry: { taskId: task.id, taskName: task.name, landed: { one: landed }, action: { ...action, preserveToken: 'old' } },
    };
    requested.mockReturnValueOnce({ review: { token: 'fresh', checkouts: [unmerged, { ...unmerged, name: 'one', squash: landed }] } });
    const dialog = mount(RotationArchiveDialog, { target: document.body });
    cleanup = async () => {
      rotation.preservation = undefined;
      await unmount(dialog);
    };
    await vi.waitFor(() => control(/^Add Git refs and archive$/));
    expect(requested).toHaveBeenCalledWith({ op: 'archive_review', id: task.id, landed: { one: landed } });
    expect(document.body.textContent).toContain('Verified squash');
    expect(document.body.textContent).toContain('Not on a branch');
    await press(/^Add Git refs and archive$/);
    expect(rotation.preservation).toBeUndefined();
    expect(vi.mocked(connection.send).mock.calls.filter(([cmd]) => cmd.type === 'rotation_action')).toEqual([
      [{ type: 'rotation_action', action: { ...action, preserveToken: 'fresh' } }],
    ]);
  });

  it('offers preservation only for the affected task and waits for a second confirmation', async () => {
    render();
    await archiveVoice();
    requested.mockReturnValueOnce({ skipped: [{ id: voice.id, reason: 'Unpublished commits', preserveToken: 'reviewed' }] });
    await press(/^Archive task$/);
    await vi.waitFor(() => control(/^Add Git refs and archive$/));
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ preserveToken: 'reviewed' }));
    requested.mockReturnValueOnce({ skipped: [] });
    await press(/^Add Git refs and archive$/);
    expect(requested).toHaveBeenCalledWith({ op: 'archive', primary, ids: [voice.id], preserveToken: 'reviewed' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('Archived Voice reconnect.'));
  });

  it('fast-forwards only the selected primary and refreshes before offering ordinary archive', async () => {
    render();
    await archiveVoice();
    requested.mockReturnValueOnce({ skipped: [{ id: voice.id, reason: 'Unpublished', preserveToken: 'old' }] });
    await press(/^Archive task$/);
    await vi.waitFor(() => control(/^Fast-forward main$/));
    expect(document.body.textContent).toContain('Fix reconnect');
    requested.mockReturnValueOnce({}).mockReturnValueOnce({ review: { checkouts: [{ ...unmerged, containedBy: 'main', primary: unmerged.head, ahead: 0 }] } });
    await press(/^Fast-forward main$/);
    expect(requested).toHaveBeenCalledWith({ op: 'fast_forward', id: voice.id, name: 'stack', branch: 'main', from: landed, to: unmerged.head });
    await vi.waitFor(() => control(/^Archive task$/));
    expect(document.body.textContent).not.toContain('Add Git refs and archive');
    requested.mockReturnValueOnce({ skipped: [] });
    await press(/^Archive task$/);
    expect(requested).toHaveBeenLastCalledWith({ op: 'archive', primary, ids: [voice.id] });
  });

  it('warns about feature branches without offering unnecessary backup refs', async () => {
    render();
    await archiveVoice();
    requested
      .mockReturnValueOnce({ skipped: [{ id: voice.id, reason: 'Unmerged', preserveToken: 'old' }] })
      .mockReturnValueOnce({ review: { token: 'fresh', checkouts: [{ ...unmerged, containedBy: 'feature', unmergedInto: 'main' }] } });
    await press(/^Archive task$/);
    await vi.waitFor(() => control(/^Archive without merging$/));
    expect(document.body.textContent).toContain('On feature, not merged into main');
    expect(document.body.textContent).not.toContain('Add Git refs and archive');
    control(/^Fast-forward main$/);
    requested.mockReturnValueOnce({ skipped: [] });
    await press(/^Archive without merging$/);
    expect(requested).toHaveBeenLastCalledWith({ op: 'archive', primary, ids: [voice.id], preserveToken: 'fresh' });
  });

  it('requires explicit confirmation to archive unmerged work without new Git refs', async () => {
    render();
    await archiveVoice();
    requested.mockReturnValueOnce({ skipped: [{ id: voice.id, reason: 'Unpublished', preserveToken: 'old' }] });
    await press(/^Archive task$/);
    await press(/^Archive without new Git refs…$/);
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ discardToken: expect.anything() }));
    requested.mockReturnValueOnce({ skipped: [] });
    await press(/^Confirm archive without new Git refs$/);
    expect(requested).toHaveBeenCalledWith({ op: 'archive', primary, ids: [voice.id], discardToken: 'reviewed' });
  });

  it('does not archive an active task until confirmed', async () => {
    render();
    await archiveVoice();
    await press(/^Cancel$/);
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'archive' }));
  });

  it('shows a new conversation started in the same task from a second connection', async () => {
    render();
    await press(/^stack/);
    await press(/^Search filters/);
    await vi.waitFor(() => expect(document.body.textContent).toContain('Rank results'));
    const listener = vi.mocked(connection.onEvent).mock.calls.at(-1)?.[0];
    const chat = { id: 'new-chat', name: 'Second opinion', updatedAt: 2, archived: false };
    tasks[0] = { ...task, conversations: [chat, ...task.conversations] };
    listener?.({ type: 'conversation_opened', conversationId: chat.id, workspace: { path: task.path } as WorkspaceInfo });
    await vi.waitFor(() => expect(document.body.textContent).toContain('Second opinion'));
  });

  it('reads an archived conversation in an active task without changing its archive flag', async () => {
    workspaceStore.showArchived = true;
    tasks = [{ ...task, conversations: archived.conversations }];
    render();
    await press(/^stack/);
    await press(/^Search filters/);
    await press(/^Switch commands/);
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: task.path, conversationId: 'old-chat', archived: true }));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_conversation' }));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('pages Mine across unlisted workspaces without showing the tree or changing Show archived', async () => {
    render();
    await press(/^Archived$/);
    await vi.waitFor(() => control(/^Quick switcher/));
    expect(control(/^Mine/).getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[role=tree]')).toBeNull();
    expect(document.body.textContent).toContain('stack');
    expect(document.body.textContent).toContain('1h ago');
    expect(document.body.textContent).not.toContain('Switch commands');
    await press(/^Load more/);
    await vi.waitFor(() => control(/^Switch branches/));
    expect(requested).toHaveBeenCalledWith(expect.objectContaining({ op: 'archives', scope: 'mine', offset: 1 }));
    expect(document.body.textContent).toContain('Unlisted project');
    expect(workspaceStore.showArchived).toBe(false);
    await press(/^Switch branches/);
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: '/elsewhere', conversationId: 'direct-old', archived: true });
  });

  it('searches beyond loaded archives with the Home toolbar without changing the workspace query', async () => {
    const pane = mount(WorkspacePane, { target: document.body });
    cleanup = () => unmount(pane);
    await press(/^Archived$/);
    await vi.waitFor(() => control(/^Quick switcher/));
    expect(document.body.textContent).not.toContain('Switch branches');
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search archived"]')!;
    search.value = 'branches';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => control(/^Switch branches/));
    expect(requested).toHaveBeenCalledWith(expect.objectContaining({ op: 'archives', scope: 'mine', query: 'branches', offset: 0 }));
    expect(workspaceStore.query).toBe('');
    expect(document.body.textContent).not.toContain('Quick switcher');
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: '/elsewhere', conversationId: 'direct-old', archived: true });
  });

  it('keeps explicit unarchive available for a standalone conversation', async () => {
    render();
    await press(/^Archived$/);
    await press(/^Load more/);
    await press(/^Options for Switch branches$/);
    await press(/^Unarchive conversation$/);
    expect(connection.send).toHaveBeenCalledWith({ type: 'archive_conversation', workspacePath: '/elsewhere', conversationIds: ['direct-old'], archived: false });
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_conversation' }));
  });

  it('reads nested conversations without implicitly restoring or unarchiving', async () => {
    render();
    await press(/^Archived$/);
    await press(/^Quick switcher/);
    await press(/^Switch commands/);
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: archived.path, conversationId: 'old-chat', archived: true });
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_conversation' }));
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'restore' }));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('restores a task explicitly with a replacement checkout without reopening a conversation', async () => {
    render();
    await press(/^Archived$/);
    await press(/^Quick switcher/);
    await press(/^Restore task/);
    await press(/^stack replacement:/);
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'restore' }));
    await press(/^Landed commit/);
    await press(/^Restore task$/);
    expect(requested).toHaveBeenCalledWith({ op: 'restore', id: archived.id, replacements: { stack: landed } });
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_conversation' }));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_conversation' }));
  });
});
