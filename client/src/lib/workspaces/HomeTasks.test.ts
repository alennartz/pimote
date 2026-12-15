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

const { connection } = await import('#lib/stores/connection.svelte.js');
const { default: HomeTasks } = await import('./HomeTasks.svelte');

type Task = NonNullable<TaskResult['tasks']>[number];
const primary = '/w/stack';
const landed = 'b'.repeat(40);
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
  sessions: [{ id: 'chat', name: 'Rank results', updatedAt: 1, archived: false }],
};
const ready: Task = { ...task, id: 'voice', name: 'Voice reconnect', path: '/tasks/voice/stack', state: 'ready', sessions: [] };
const other: Task = { ...ready, primary: '/w/beta', id: 'cache', name: 'Cache files', path: '/tasks/cache/beta' };
const archived: Task = {
  ...task,
  id: 'old',
  name: 'Quick switcher',
  path: '/tasks/old/stack',
  state: 'archived',
  checkouts: [{ ...task.checkouts[0], finalCommit: 'a'.repeat(40), landedCommit: landed }],
  sessions: [{ id: 'old-chat', name: 'Switch commands', updatedAt: 1, archived: true }],
};
let tasks: Array<Task>;

function index(request: TaskIndexRequest): TaskResult {
  const owned = tasks.filter((row) => !request.primary || row.primary === request.primary);
  const active = owned.filter((row) => row.state !== 'archived');
  const cleanup = active.filter((row) => row.state === 'ready');
  const old = owned.filter((row) => row.state === 'archived');
  const matches = request.tab === 'all' ? [task] : { active, ready: cleanup, archived: old }[request.tab];
  return {
    index: {
      rows: matches.slice(request.offset ?? 0, (request.offset ?? 0) + Math.min(8, request.limit ?? 8)).map(({ sessions, ...workspace }) => ({
        ...workspace,
        lastActivity: 1,
        openUsers: [],
        openSessionCount: 0,
        matchedSessions: request.query ? sessions : undefined,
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
      const choice: TaskChoice = { name: 'stack', source: primary, persona: false, branches: ['main', 'next'], defaultBranch: 'main', inherited: 'main', sharing: [] };
      return { choices: [choice, { ...choice, name: 'one', source: '/w/one' }] };
    }
    case 'archive':
      return {
        skipped: [
          { id: ready.id, reason: 'one has uncommitted changes' },
          { id: 'blocked', reason: 'Close active sessions and observers first' },
        ],
      };
    case 'transcript':
      return { transcript: [{ role: 'assistant', text: 'Keyboard shortcuts shipped.' }] };
    default:
      return { task: { id: task.id, name: task.name, path: task.path, primary, state: 'active', createdAt: 1, checkouts: task.checkouts } };
  }
}

const requested = vi.fn(respond);
const launch = vi.fn();
let cleanup: () => Promise<void>;
function render(props: Parameters<typeof HomeTasks>[1] = {}) {
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(HomeTasks, { target, props });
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
  tasks = [task, ready, other, archived];
  requested.mockClear();
  launch.mockClear();
  vi.mocked(connection.send)
    .mockClear()
    .mockImplementation(async (command) => {
      if (command.type === 'open_session') {
        return { id: '1', success: false, error: command.sessionId ? 'session_not_found' : 'session_open_cancelled' };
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
  it('shows ready tasks across primaries and only loads sessions for the inline expansion', async () => {
    render();
    await vi.waitFor(() => expect(document.body.textContent).toContain(other.name));
    expect(document.body.textContent).toContain(ready.name);
    expect(document.body.textContent).not.toContain(archived.name);
    expect(document.body.textContent).not.toContain('Archived');
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'list' }));
    await press(/^Search filters/);
    await press(/^Rank results/);
    expect(requested).toHaveBeenCalledWith({ op: 'list', primary, id: task.id });
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: task.path, sessionId: 'chat' });
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'choices' }));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('starts sessions in the existing task and sends new and stacked work to the correct primary', async () => {
    render();
    await press(/^New task$/);
    expect(launch).toHaveBeenCalledWith({ view: 'task' });
    await press(/^Filter by workspace$/);
    await press(/^stack/);
    await vi.waitFor(() => expect(document.body.textContent).not.toContain(other.name));
    await press(/^New task$/);
    expect(launch).toHaveBeenCalledWith({ view: 'create', primary });
    await press(/^Task actions for Search filters/);
    await press(/^Stack task/);
    expect(launch).toHaveBeenCalledWith({ view: 'create', primary, stack: task.id });
    expect(control(/^Search filters/).getAttribute('aria-expanded')).toBe('false');
    await press(/^New session in Search filters$/);
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: task.path });
  });

  it('previews six tasks, fetches the rest on demand and keeps an expanded task in place across live updates', async () => {
    tasks = Array.from({ length: 12 }, (_, i) => ({ ...task, id: String(i), name: `Task number ${i}`, path: `/tasks/${i}` }));
    render();
    await press(/^Task number 0/);
    expect(document.body.textContent).not.toContain('Task number 6');
    await press(/^Show all 12 tasks$/);
    await vi.waitFor(() => expect(document.body.textContent).toContain('Task number 11'));
    expect(requested).toHaveBeenCalledWith(expect.objectContaining({ op: 'index', offset: 8 }));
    const listener = vi.mocked(connection.onEvent).mock.calls.at(-1)?.[0];
    tasks = [...tasks.slice(1), { ...tasks[0], name: 'Newest title' }];
    listener?.({ type: 'workspaces_changed', epoch: 2, changed: [{ path: primary } as WorkspaceInfo], removedPaths: [] });
    await vi.waitFor(() => expect(document.querySelector('[data-home-result]')?.textContent).toContain('Newest title'));
    expect(control(/^Newest title/).getAttribute('aria-expanded')).toBe('true');
  });

  it('shows matching conversations in place without expansion', async () => {
    const onSearchState = vi.fn();
    render({ search: 'rank', onSearchState });
    await vi.waitFor(() => expect(control(/^Rank results/).hasAttribute('data-home-result')).toBe(true));
    expect(onSearchState).toHaveBeenCalledWith({ loading: false, count: 1 });
    expect(requested).toHaveBeenCalledWith(expect.objectContaining({ op: 'index', tab: 'all', query: 'rank' }));
    expect(control(/^Search filters/).getAttribute('aria-expanded')).toBe('false');
  });

  it('reveals an archived task on request and keeps history read only', async () => {
    const onHandled = vi.fn();
    render({ target: { kind: 'task', primary, id: archived.id }, onHandled });
    await vi.waitFor(() => expect(document.body.textContent).toContain('Switch commands'));
    expect(control(/^Quick switcher/).getAttribute('aria-expanded')).toBe('true');
    expect(onHandled).toHaveBeenCalledTimes(1);
    await press(/^Options for Switch commands$/);
    await press(/^Unarchive session$/);
    expect(connection.send).toHaveBeenCalledWith({ type: 'archive_session', workspacePath: archived.path, sessionIds: ['old-chat'], archived: false });
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'restore' }));
  });

  it('keeps checkout information in the task menu and orders sessions by who has them open', async () => {
    tasks[0] = {
      ...task,
      sessions: [
        ...task.sessions,
        { id: 'theirs', name: 'Feedback', updatedAt: 2, archived: false, openUsers: ['Sam'] },
        { id: 'mine', name: 'Design', updatedAt: 1, archived: false, openUsers: ['default', 'Lee'] },
      ],
    };
    render();
    await press(/^Search filters/);
    await vi.waitFor(() => control(/^Rank results/));
    const text = document.body.textContent;
    expect(text).toContain('You, Lee');
    expect(text.indexOf('Design')).toBeLessThan(text.indexOf('Feedback'));
    expect(text.indexOf('Feedback')).toBeLessThan(text.indexOf('Rank results'));
    expect(text).not.toContain('Worktree');
    await press(/^Task actions for Search filters/);
    await press(/^Checkout details/);
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain('main'));
  });

  it('creates a worktree for just the chosen shared member', async () => {
    render();
    await press(/^Task actions for Search filters/);
    await press(/^Isolate one/);
    await press(/^Starting branch:/);
    await press(/^next$/);
    await press(/^Create worktree$/);
    expect(requested).toHaveBeenCalledWith({ op: 'isolate', id: task.id, name: 'one', branch: 'next' });
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
  });

  it('scopes confirmation to one primary, warns who has sessions open and reports skips by name', async () => {
    tasks.push({ ...ready, id: 'blocked', name: 'Indexed files', sessions: [{ ...task.sessions[0], openUsers: ['Pat'] }] });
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
    expect(document.body.textContent).toContain('Indexed files: Close active sessions and observers first');
  });

  it('returns to Active and hides Cleanup when the last ready mark is removed', async () => {
    tasks = [task, ready];
    render();
    await press(/^Cleanup\s*1$/);
    await press(/^Task actions for Voice reconnect/);
    tasks = [task, { ...ready, state: 'active' }];
    await press(/^Undo ready$/);
    await vi.waitFor(() => expect(control(/^Active\s*2$/).getAttribute('aria-pressed')).toBe('true'));
    expect(document.body.textContent).not.toContain('Cleanup');
    expect(document.body.textContent).toContain('Ready mark removed.');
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
    await vi.waitFor(() => control(/^Archive and preserve commits$/));
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ preserveToken: 'reviewed' }));
    requested.mockReturnValueOnce({ skipped: [] });
    await press(/^Archive and preserve commits$/);
    expect(requested).toHaveBeenCalledWith({ op: 'archive', primary, ids: [ready.id], preserveToken: 'reviewed' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('Archived 1. 1 skipped.'));
    expect(document.body.textContent).toContain('Dirty: Untracked file');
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
    await press(/^Search filters/);
    await vi.waitFor(() => expect(document.body.textContent).toContain('Rank results'));
    const listener = vi.mocked(connection.onEvent).mock.calls.at(-1)?.[0];
    const chat = { id: 'new-chat', name: 'Second opinion', updatedAt: 2, archived: false };
    tasks[0] = { ...task, sessions: [chat, ...task.sessions] };
    listener?.({ type: 'session_opened', sessionId: chat.id, workspace: { path: task.path } as WorkspaceInfo });
    await vi.waitFor(() => expect(document.body.textContent).toContain('Second opinion'));
  });

  it('resumes without changing the session flag after another client restores the task and conversation', async () => {
    render();
    await vi.waitFor(() => control(/^Active\s*3$/));
    await press(/^Filter by workspace$/);
    await press(/^Archived tasks$/);
    await press(/^Quick switcher/);
    await press(/^Switch commands/);
    await vi.waitFor(() => expect(document.body.textContent).toContain('Keyboard shortcuts shipped.'));
    tasks = [{ ...archived, state: 'active', sessions: archived.sessions.map((session) => ({ ...session, archived: false })) }];
    const listener = vi.mocked(connection.onEvent).mock.calls.at(-1)?.[0];
    listener?.({ type: 'workspaces_changed', epoch: 2, changed: [{ path: primary } as WorkspaceInfo], removedPaths: [] });
    await press(/^Resume session$/);
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: archived.path, sessionId: 'old-chat' });
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_session' }));
  });

  it('reads archived conversations without opening or restoring, then explicitly chooses a landed commit', async () => {
    render();
    await vi.waitFor(() => control(/^Active\s*3$/));
    await press(/^Filter by workspace$/);
    await press(/^Archived tasks$/);
    await press(/^Quick switcher/);
    await press(/^Switch commands/);
    await vi.waitFor(() => expect(document.body.textContent).toContain('Keyboard shortcuts shipped.'));
    expect(requested).toHaveBeenCalledWith({ op: 'transcript', id: archived.id, sessionId: 'old-chat' });
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'restore' }));
    await press(/^Restore to continue$/);
    await press(/^stack replacement:/);
    await press(/^Landed commit/);
    await press(/^Restore task$/);
    expect(requested).toHaveBeenCalledWith({ op: 'restore', id: archived.id, replacements: { stack: landed } });
  });
});
