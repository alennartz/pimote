// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { TaskChoice, TaskIndexRequest, TaskRequest, TaskResult, WorkspaceInfo } from '@pimote/shared';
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
  const base = { status: 'connected', send: vi.fn(), onEvent: vi.fn(() => () => {}) };
  const connection = new Proxy<Record<string, unknown>>(base, {
    get(target, prop) {
      if (typeof prop !== 'string') {
        return undefined;
      }
      return (target[prop] ??= vi.fn());
    },
  });
  return { connection };
});

const { workspaceStore } = await import('#lib/stores/workspace-store.svelte.js');
const { connection } = await import('#lib/stores/connection.svelte.js');
const { default: HomeTasks } = await import('./HomeTasks.test.svelte');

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
const ready: Task = { ...task, id: 'voice', name: 'Voice reconnect', path: '/tasks/voice/stack', state: 'ready', conversations: [] };
const other: Task = { ...ready, primary: '/w/beta', id: 'cache', name: 'Cache files', path: '/tasks/cache/beta' };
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
  const cleanup = active.filter((row) => row.state === 'ready');
  const old = owned.filter((row) => row.state === 'archived');
  const matches = { all: request.includeArchived ? owned : active, active, ready: cleanup, archived: old }[request.tab];
  return {
    index: {
      rows: matches.slice(request.offset ?? 0, (request.offset ?? 0) + Math.min(8, request.limit ?? 8)).map(({ conversations, ...workspace }) => ({
        ...workspace,
        lastActivity: 1,
        openUsers: [...new Set(conversations.flatMap((conversation) => conversation.openUsers ?? []))],
        openConversationCount: conversations.filter((conversation) => conversation.openUsers?.length).length,
        matchedConversations: request.query ? conversations.filter((conversation) => conversation.name.toLowerCase().includes(term)) : undefined,
      })),
      counts: { active: active.length, ready: cleanup.length, archived: old.length },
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
      return {
        skipped: [
          { id: ready.id, reason: 'one has uncommitted changes' },
          { id: 'blocked', reason: 'Close active conversations and observers first' },
        ],
      };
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
  tasks = [task, ready, other, archived];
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
  it('shows ready tasks across primaries and only loads conversations for the inline expansion', async () => {
    render();
    await press(/^stack/);
    await press(/^beta/);
    await vi.waitFor(() => expect(control(/^Search filters/).getAttribute('aria-level')).toBe(control(/^Plan the release/).getAttribute('aria-level')));
    await vi.waitFor(() => expect(document.body.textContent).toContain(other.name));
    expect(document.body.textContent).toContain(ready.name);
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
    tasks[1] = { ...ready, conversations: [{ ...task.conversations[0], id: 'reconnect', name: 'Try again' }] };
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
    await press(/^More workspace actions$/);
    await press(/^Archived tasks$/);
    await vi.waitFor(() => control(/^Switch commands/));
    await press(/^Tasks\s*0$/);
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

  it('reveals an archived task and allows unarchiving from the menu without restoring it', async () => {
    const onHandled = vi.fn();
    render({ target: { kind: 'task', primary, id: archived.id }, onHandled });
    await vi.waitFor(() => expect(document.body.textContent).toContain('Switch commands'));
    expect(control(/^Quick switcher/).getAttribute('aria-expanded')).toBe('true');
    expect(onHandled).toHaveBeenCalledOnce();
    await press(/^Options for Switch commands$/);
    await press(/^Unarchive conversation$/);
    expect(connection.send).toHaveBeenCalledWith({ type: 'archive_conversation', workspacePath: archived.path, conversationIds: ['old-chat'], archived: false });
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

  it('scopes confirmation to one primary, warns who has conversations open and reports skips by name', async () => {
    tasks.push({ ...ready, id: 'blocked', name: 'Indexed files', conversations: [{ ...task.conversations[0], openUsers: ['Pat'] }] });
    render();
    await press(/^Cleanup\s*3$/);
    await press(/^Clean up all ready tasks in stack$/);
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Open: Rank results (Pat)'));
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain(other.name);
    expect(document.body.textContent).toContain('Git-ignored files');
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'archive' }));
    await press(/^Clean up 2 tasks$/);
    expect(requested).toHaveBeenCalledWith({ op: 'archive', primary, ids: [ready.id, 'blocked'] });
    await vi.waitFor(() => expect(document.body.textContent).toContain('one has uncommitted changes'));
    expect(document.body.textContent).toContain('Voice reconnect: one has uncommitted changes');
    expect(document.body.textContent).toContain('Indexed files: Close active conversations and observers first');
  });

  it('returns to All when the last ready mark is removed', async () => {
    tasks = [task, ready];
    render();
    await press(/^Cleanup\s*1$/);
    await press(/^Task actions for Voice reconnect/);
    tasks = [task, { ...ready, state: 'active' }];
    await press(/^Undo ready$/);
    await vi.waitFor(() => expect(control(/^All$/).getAttribute('aria-pressed')).toBe('true'));
    await vi.waitFor(() => control(/^Tasks\s*2$/));
    expect(document.body.textContent).toContain('Ready mark removed.');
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
    tasks.push({ ...ready, id: 'dirty', name: 'Dirty' });
    render();
    await press(/^Cleanup\s*3$/);
    await press(/^Clean up all ready tasks in stack$/);
    await vi.waitFor(() => control(/^Clean up 2 tasks$/));
    requested.mockReturnValueOnce({
      skipped: [
        { id: ready.id, reason: 'Unpublished commits', preserveToken: 'reviewed' },
        { id: 'dirty', reason: 'Untracked file' },
      ],
    });
    await press(/^Clean up 2 tasks$/);
    await vi.waitFor(() => control(/^Add Git refs and archive$/));
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ preserveToken: 'reviewed' }));
    requested.mockReturnValueOnce({ skipped: [] });
    await press(/^Add Git refs and archive$/);
    expect(requested).toHaveBeenCalledWith({ op: 'archive', primary, ids: [ready.id], preserveToken: 'reviewed' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('Archived 1. 1 skipped.'));
    expect(document.body.textContent).toContain('Dirty: Untracked file');
  });

  it('fast-forwards only the selected primary and refreshes before offering ordinary archive', async () => {
    render();
    await press(/^Cleanup\s*2$/);
    await press(/^Cleanup · Voice reconnect/);
    await vi.waitFor(() => control(/^Clean up 1 task$/));
    requested.mockReturnValueOnce({ skipped: [{ id: ready.id, reason: 'Unpublished', preserveToken: 'old' }] });
    await press(/^Clean up 1 task$/);
    await vi.waitFor(() => control(/^Fast-forward main$/));
    expect(document.body.textContent).toContain('Fix reconnect');
    requested.mockReturnValueOnce({}).mockReturnValueOnce({ review: { checkouts: [{ ...unmerged, containedBy: 'main', primary: unmerged.head, ahead: 0 }] } });
    await press(/^Fast-forward main$/);
    expect(requested).toHaveBeenCalledWith({ op: 'fast_forward', id: ready.id, name: 'stack', branch: 'main', from: landed, to: unmerged.head });
    await vi.waitFor(() => control(/^Archive task$/));
    expect(document.body.textContent).not.toContain('Add Git refs and archive');
    requested.mockReturnValueOnce({ skipped: [] });
    await press(/^Archive task$/);
    expect(requested).toHaveBeenLastCalledWith({ op: 'archive', primary, ids: [ready.id] });
  });

  it('warns about feature branches without offering unnecessary backup refs', async () => {
    render();
    await press(/^Cleanup\s*2$/);
    await press(/^Cleanup · Voice reconnect/);
    await vi.waitFor(() => control(/^Clean up 1 task$/));
    requested
      .mockReturnValueOnce({ skipped: [{ id: ready.id, reason: 'Unmerged', preserveToken: 'old' }] })
      .mockReturnValueOnce({ review: { token: 'fresh', checkouts: [{ ...unmerged, containedBy: 'feature', unmergedInto: 'main' }] } });
    await press(/^Clean up 1 task$/);
    await vi.waitFor(() => control(/^Archive without merging$/));
    expect(document.body.textContent).toContain('On feature, not merged into main');
    expect(document.body.textContent).not.toContain('Add Git refs and archive');
    control(/^Fast-forward main$/);
    requested.mockReturnValueOnce({ skipped: [] });
    await press(/^Archive without merging$/);
    expect(requested).toHaveBeenLastCalledWith({ op: 'archive', primary, ids: [ready.id], preserveToken: 'fresh' });
  });

  it('requires explicit confirmation to archive unmerged work without new Git refs', async () => {
    render();
    await press(/^Cleanup\s*2$/);
    await press(/^Cleanup · Voice reconnect/);
    await vi.waitFor(() => control(/^Clean up 1 task$/));
    requested.mockReturnValueOnce({ skipped: [{ id: ready.id, reason: 'Unpublished', preserveToken: 'old' }] });
    await press(/^Clean up 1 task$/);
    await press(/^Archive without new Git refs…$/);
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ discardToken: expect.anything() }));
    requested.mockReturnValueOnce({ skipped: [] });
    await press(/^Confirm archive without new Git refs$/);
    expect(requested).toHaveBeenCalledWith({ op: 'archive', primary, ids: [ready.id], discardToken: 'reviewed' });
  });

  it('does not clean up until a specific ready task is confirmed', async () => {
    render();
    await press(/^Cleanup\s*2$/);
    await press(/^Cleanup · Voice reconnect/);
    await press(/^Cancel$/);
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'archive' }));
    await press(/^Task actions for Voice reconnect/);
    await press(/^Undo ready$/);
    expect(requested).toHaveBeenCalledWith({ op: 'reopen', id: ready.id });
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

  it('unarchives and opens a conversation in an active task with one click', async () => {
    workspaceStore.showArchived = true;
    tasks = [{ ...task, conversations: archived.conversations }];
    render();
    await press(/^stack/);
    await press(/^Search filters/);
    await press(/^Switch commands/);
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: task.path, conversationId: 'old-chat' }));
    expect(connection.send).toHaveBeenCalledWith({ type: 'archive_conversation', workspacePath: task.path, conversationIds: ['old-chat'], archived: false });
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'transcript' }));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('resumes without changing the conversation flag after another client restores the task and conversation', async () => {
    render();
    await press(/^More workspace actions$/);
    await press(/^Archived tasks$/);
    await press(/^Quick switcher/);
    await press(/^Switch commands/);
    await vi.waitFor(() => control(/^Restore task$/));
    tasks = [{ ...archived, state: 'active', conversations: archived.conversations.map((conversation) => ({ ...conversation, archived: false })) }];
    const listener = vi.mocked(connection.onEvent).mock.calls.at(-1)?.[0];
    listener?.({ type: 'workspaces_changed', epoch: 2, changed: [{ path: primary } as WorkspaceInfo], removedPaths: [] });
    await press(/^Resume conversation$/);
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: archived.path, conversationId: 'old-chat' });
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_conversation' }));
  });

  it('goes straight to checkout selection for an archived task and resumes the conversation after restore', async () => {
    render();
    await press(/^More workspace actions$/);
    await press(/^Archived tasks$/);
    await press(/^Quick switcher/);
    await press(/^Switch commands/);
    await press(/^stack replacement:/);
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'transcript' }));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_conversation' }));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_conversation' }));
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'restore' }));
    await press(/^Landed commit/);
    await press(/^Restore task$/);
    expect(requested).toHaveBeenCalledWith({ op: 'restore', id: archived.id, replacements: { stack: landed } });
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: archived.path, conversationId: 'old-chat' }));
    expect(connection.send).toHaveBeenCalledWith({ type: 'archive_conversation', workspacePath: archived.path, conversationIds: ['old-chat'], archived: false });
  });
});
