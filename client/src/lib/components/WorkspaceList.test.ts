// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import { listWorkspacesData } from '../../test/workspace-fixtures.js';
import type { WorkspaceInfo, RepoInfo, SessionInfo, TaskChoice, TaskRequest, TaskResult } from '@pimote/shared';

// bits-ui popper layers expect browser APIs jsdom doesn't ship.
class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

vi.mock('#lib/stores/connection.svelte.js', () => {
  // Module-scope stores register listeners (onEvent/onDisconnect/…) at import
  // time; answer any such call with a no-op spy.
  const base = { status: 'connected', send: vi.fn(async () => ({ success: true, data: {} })) };
  const connection = new Proxy<Record<string, unknown>>(base, {
    get(target, prop) {
      if (typeof prop !== 'string') {
        return undefined;
      }
      if (prop in target) {
        return target[prop];
      }
      const fn = vi.fn();
      target[prop] = fn;
      return fn;
    },
  });
  return { connection };
});

const { connection } = await import('#lib/stores/connection.svelte.js');
const { default: WorkspaceList } = await import('./WorkspaceList.svelte');
const { workspaceStore } = await import('#lib/stores/workspace-store.svelte.js');
const { sessionRegistry } = await import('#lib/stores/session-registry.svelte.js');
const { fileEditorStore } = await import('#lib/stores/file-editor.svelte.js');

function makeWorkspace(overrides: Partial<WorkspaceInfo> & Pick<WorkspaceInfo, 'path' | 'name'>): WorkspaceInfo {
  return {
    nature: 'code',
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeSessionCount: 0,
    externalProcessCount: 0,
    ...overrides,
  };
}

const alpha = makeWorkspace({ path: '/w/alpha', name: 'alpha', tags: ['web', 'ci'], userTags: ['web'] });

const activeSession: SessionInfo = {
  id: 'sess-active',
  name: 'Active session',
  created: '2026-01-01T00:00:00.000Z',
  modified: '2026-01-01T00:00:00.000Z',
  messageCount: 3,
};

const idleSession: SessionInfo = {
  id: 'sess-idle',
  name: 'Idle session',
  created: '2025-12-01T00:00:00.000Z',
  modified: '2025-12-01T00:00:00.000Z',
  messageCount: 1,
};

const memberRepo: RepoInfo = { path: '/w/one', name: 'one', branch: 'main', dirty: false, ahead: 0, behind: 0, missing: false };

// Registry/source hub: `repos` marks registry membership.
const hub = makeWorkspace({ path: '/w/stack', name: 'stack', shortcutCount: 2, repos: [memberRepo] });

// Generic shortcut-bearing workspace: hub icon, no registry membership.
const shortcutHub = makeWorkspace({ path: '/w/links', name: 'links', shortcutCount: 1 });

const persona = makeWorkspace({
  path: '/w/personas/ada-dir',
  name: 'ada-dir',
  nature: 'persona',
  persona: { name: 'Ada', description: 'Research assistant' },
});

const team = makeWorkspace({
  path: '/w/personas/team',
  name: 'team',
  nature: 'persona',
  persona: { name: 'Team personas' },
  shortcutCount: 3,
});

let target: HTMLDivElement;

function render(props: { search?: string } = {}) {
  target = document.createElement('div');
  target.style.height = '800px';
  target.style.overflowY = 'auto';
  Object.defineProperties(target, {
    offsetHeight: { value: 800 },
    offsetWidth: { value: 600 },
    clientHeight: { value: 800 },
    clientWidth: { value: 600 },
  });
  document.body.append(target);
  const component = mount(WorkspaceList, { target, props: { ...props, scrollElement: target } });
  return () => unmount(component);
}

function nameButton(path: string): HTMLButtonElement {
  const button = target.querySelector(`[data-workspace-path="${path}"]`)?.closest('button');
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`workspace row button not found: ${path}`);
  }
  return button;
}

function iconKind(path: string): string | null {
  return nameButton(path).querySelector('[data-workspace-icon]')?.getAttribute('data-workspace-icon') ?? null;
}

function menuItem(label: string): HTMLElement | null {
  return [...document.querySelectorAll<HTMLElement>('[data-slot="context-menu-item"]')].find((item) => item.textContent?.trim() === label) ?? null;
}

function shows(text: string): boolean {
  return (target.textContent ?? '').includes(text);
}

function openMenu(path: string) {
  nameButton(path).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
}

beforeEach(() => {
  workspaceStore.workspaces = [alpha];
  workspaceStore.loading = false;
  workspaceStore.showArchived = false;
  workspaceStore.roots = [];
  workspaceStore.sessions.clear();
  workspaceStore.sessions.set(alpha.path, [idleSession, activeSession]);
  // Only the active session is open on this client.
  sessionRegistry.addSession(activeSession.id, alpha.path, alpha.name);
});

let destroy: (() => void) | null = null;
afterEach(async () => {
  destroy?.();
  destroy = null;
  fileEditorStore.close();
  sessionRegistry.removeSession(activeSession.id);
  vi.mocked(connection.send).mockImplementation(async () => ({ id: '1', success: true, data: {} }));
  document.body.innerHTML = '';
  await drainBodyScrollLockCleanup();
});

describe('task workspaces', () => {
  const primary = { ...hub, taskCount: 2, archivedTaskCount: 1 };
  const landed = 'b'.repeat(40);
  const workspace: NonNullable<TaskResult['task']> = {
    id: 'filters',
    name: 'Search filters',
    primary: primary.path,
    path: '/tasks/filters/stack',
    state: 'active',
    createdAt: 1,
    checkouts: [
      { name: 'stack', source: primary.path, mode: 'worktree', startBranch: 'main' },
      { name: 'one', source: memberRepo.path, mode: 'shared' },
    ],
  };
  const task = {
    ...workspace,
    sessions: [{ id: 'chat', name: 'Rank results', updatedAt: 1, archived: false }],
  };
  const ready = { ...task, id: 'voice', name: 'Voice reconnect', path: '/tasks/voice/stack', state: 'ready' as const, sessions: [] };
  const archived = {
    ...task,
    id: 'old',
    name: 'Quick switcher',
    path: '/tasks/old/stack',
    state: 'archived' as const,
    checkouts: [{ ...task.checkouts[0], finalCommit: 'a'.repeat(40), landedCommit: landed }],
    sessions: [{ id: 'old-chat', name: 'Switch commands', updatedAt: 1, archived: true }],
  };
  const requested = vi.fn<(request: TaskRequest) => TaskResult>();
  function button(name: RegExp) {
    const match = [...document.querySelectorAll('button')].find((b) => name.test((b.getAttribute('aria-label') || b.textContent || '').trim().replaceAll(/\s+/g, ' ')));
    if (!match) {
      throw new Error(`Missing button ${name}`);
    }
    return match;
  }
  async function press(name: RegExp) {
    const control = await vi.waitFor(() => button(name));
    expect(control.disabled).toBe(false);
    control.click();
    await tick();
  }

  beforeEach(async () => {
    requested.mockReset().mockImplementation((request) => {
      switch (request.op) {
        case 'list':
          return { tasks: [task, ready, archived] };
        case 'choices': {
          const choice: TaskChoice = {
            name: 'stack',
            source: primary.path,
            persona: false,
            branches: ['main', 'next'],
            defaultBranch: 'main',
            inherited: request.basedOn ? '1234abc' : 'main',
            sharing: [],
          };
          return { choices: [choice, { ...choice, name: 'one', source: memberRepo.path, inherited: 'main', sharing: ['Release notes', 'API changes'] }] };
        }
        case 'create':
          return { task: { ...workspace, id: 'polish', path: '/tasks/polish/stack', name: request.name } };
        case 'archive':
          return { skipped: [{ id: ready.id, reason: 'one has uncommitted changes' }] };
        case 'transcript':
          return { transcript: [{ role: 'assistant', text: 'Keyboard shortcuts shipped.' }] };
        default:
          return { task: workspace };
      }
    });
    workspaceStore.workspaces = [primary, persona];
    vi.mocked(connection.send)
      .mockClear()
      .mockImplementation(async (command) => {
        if (command.type === 'open_session') {
          return { id: '1', success: false, error: command.sessionId ? 'session_not_found' : 'session_open_cancelled' };
        }
        const data = command.type === 'task_workspace' ? requested(command.request) : command.type === 'list_sessions' ? { sessions: [idleSession] } : {};
        return { id: '1', success: true, data };
      });
    destroy = render();
    await tick();
    button(/^Tasks in stack/).click();
    await tick();
  });

  it('resumes by task path and session ID without choosing branches', async () => {
    await press(/^Rank results/);
    expect(requested).toHaveBeenCalledWith({ op: 'list', primary: primary.path });
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: task.path, sessionId: 'chat' });
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'choices' }));
  });

  it('keeps primary sessions and ready tasks visible and starts another session directly in an existing task', async () => {
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Idle session'));
    expect(document.body.textContent).toContain('Voice reconnect');
    expect(document.body.textContent).toContain('0 of 1 repo in worktrees');
    expect(document.body.textContent).not.toContain('Quick switcher');
    await press(/^New session in Search filters$/);
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: task.path });
  });

  it('stacks from committed tips using a custom picker, showing only exceptions before creating and starting the new task', async () => {
    await press(/^New task$/);
    const input = [...document.querySelectorAll('input')].find((field) => field.labels?.[0]?.textContent === 'Task name')!;
    input.value = 'Polish';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await press(/^Start from:/);
    await press(/^Stack on Search filters/);
    await press(/^Customize members$/);
    await press(/^one checkout: Worktree/);
    expect(document.querySelectorAll('select')).toHaveLength(0);
    expect(document.body.textContent?.match(/Inherited/g)).toHaveLength(1);
    await press(/^Shared/);
    expect(document.body.textContent).toContain('Override');
    await press(/^Done$/);
    expect(button(/^one checkout:/).textContent).toContain('Shared');
    const sharing = [...document.querySelectorAll('summary')].find((summary) => summary.textContent?.trim() === '2 sessions');
    expect(sharing).toBeDefined();
    expect(sharing?.closest('details')?.open).toBe(false);
    sharing!.click();
    const expanded = document.querySelector('details[open]');
    expect(expanded?.textContent).toContain('Release notes');
    expect(expanded?.textContent).toContain('API changes');
    expect(document.querySelector('[aria-label^="stack checkout:"]')).toBeNull();
    await press(/^Create & start session/);
    expect(requested).toHaveBeenCalledWith({ op: 'create', primary: primary.path, name: 'Polish', basedOn: task.id, overrides: [{ name: 'one', mode: 'shared' }] });
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/tasks/polish/stack' }));
  });

  it('previews membership from a changed hub branch and can return to the inherited checkout', async () => {
    await press(/^New task$/);
    await press(/^Customize members$/);
    await press(/^stack checkout: Worktree/);
    await press(/^next$/);
    await vi.waitFor(() => expect(requested).toHaveBeenCalledWith({ op: 'choices', primary: primary.path, rootBranch: 'next' }));
    await press(/^stack checkout: Worktree · next$/);
    await press(/^main/);
    await press(/^Done$/);
    expect(document.querySelector('[aria-label^="stack checkout:"]')).toBeNull();
  });

  it('creates a worktree for just the chosen shared member', async () => {
    await press(/^Search filters/);
    await press(/^Create worktree$/);
    await press(/^Starting branch:/);
    await press(/^next$/);
    await press(/^Create worktree$/);
    expect(requested).toHaveBeenCalledWith({ op: 'isolate', id: task.id, name: 'one', branch: 'next' });
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
  });

  it('unarchives a session independently of the archived workspace', async () => {
    await press(/^Archived 1$/);
    await press(/^Unarchive session Switch commands$/);
    expect(connection.send).toHaveBeenCalledWith({ type: 'archive_session', workspacePath: archived.path, sessionIds: ['old-chat'], archived: false });
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'restore' }));
  });

  it('reviews only ready tasks before archiving and reports skipped checkouts by name', async () => {
    await press(/^Ready 1$/);
    await press(/^Archive all ready$/);
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'archive' }));
    await press(/^Archive 1 task$/);
    expect(requested).toHaveBeenCalledWith({ op: 'archive', primary: primary.path, ids: [ready.id] });
    await vi.waitFor(() => expect(document.body.textContent).toContain('one has uncommitted changes'));
    expect(document.body.textContent).toContain(ready.name);
  });

  it('shows a new conversation started in the same task from a second connection', async () => {
    const listener = vi.mocked(connection.onEvent).mock.calls.at(-1)?.[0];
    const chat = { id: 'new-chat', name: 'Second opinion', updatedAt: 2, archived: false };
    requested.mockReturnValueOnce({ tasks: [{ ...task, sessions: [chat, ...task.sessions] }, ready, archived] });
    listener?.({ type: 'session_opened', sessionId: chat.id, workspace: { ...primary, path: task.path } });
    await vi.waitFor(() => expect(document.body.textContent).toContain('Second opinion'));
  });

  it('resumes without changing the session flag after another client restores the task and conversation', async () => {
    await press(/^Archived 1$/);
    await press(/^Switch commands/);
    await vi.waitFor(() => expect(document.body.textContent).toContain('Keyboard shortcuts shipped.'));
    requested.mockReturnValueOnce({ tasks: [{ ...archived, state: 'active', sessions: archived.sessions.map((s) => ({ ...s, archived: false })) }] });
    const listener = vi.mocked(connection.onEvent).mock.calls.at(-1)?.[0];
    listener?.({ type: 'workspaces_changed', epoch: 2, changed: [primary], removedPaths: [] });
    await press(/^Resume session$/);
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: archived.path, sessionId: 'old-chat' });
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_session' }));
  });

  it('reads archived conversations without opening or restoring, then explicitly chooses a landed commit', async () => {
    await press(/^Archived 1$/);
    await press(/^Switch commands/);
    await vi.waitFor(() => expect(document.body.textContent).toContain('Keyboard shortcuts shipped.'));
    expect(requested).toHaveBeenCalledWith({ op: 'transcript', id: archived.id, sessionId: 'old-chat' });
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
    expect(requested).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'restore' }));
    await press(/^Restore to continue$/);
    await press(/^stack replacement:/);
    await press(/^Landed commit/);
    await press(/^Restore workspace$/);
    expect(requested).toHaveBeenCalledWith({ op: 'restore', id: archived.id, replacements: { stack: landed } });
  });
});

describe('workspace row icons', () => {
  it('distinguishes repositories, hubs, personas and teams', async () => {
    workspaceStore.workspaces = [alpha, hub, persona, team];
    destroy = render();
    await tick();

    expect(iconKind(alpha.path)).toBe('repository');
    expect(iconKind(hub.path)).toBe('hub');
    expect(iconKind(persona.path)).toBe('persona');
    expect(iconKind(team.path)).toBe('team');
  });

  it('a shortcut-bearing workspace shows the hub icon even without registry membership', async () => {
    workspaceStore.workspaces = [shortcutHub];
    destroy = render();
    await tick();

    expect(iconKind(shortcutHub.path)).toBe('hub');
  });
});

describe('workspace row identity', () => {
  it('identifies the selected workspace in the browser and follows the selection', async () => {
    workspaceStore.workspaces = [alpha, team];
    destroy = render();
    await tick();
    const browse = [...target.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Browse')!;
    browse.click();
    await tick();
    const browser = document.querySelector('[role="dialog"]')!;
    for (const [path, breadcrumb] of [
      [alpha.path, 'w / Repository'],
      [team.path, 'personas / Team'],
    ]) {
      browser.querySelector<HTMLButtonElement>(`nav button[title="${path}"]`)!.click();
      await tick();
      expect(browser.textContent).toContain(breadcrumb);
    }
  });

  it('persona rows show the persona name with the description as subtitle', async () => {
    workspaceStore.workspaces = [persona];
    destroy = render();
    await tick();

    expect(shows('Ada')).toBe(true);
    expect(shows('Research assistant')).toBe(true);
    // The row name is the persona display name, not the workspace basename.
    expect(shows('ada-dir')).toBe(false);
  });

  it('persona rows without a description show no subtitle line', async () => {
    workspaceStore.workspaces = [team];
    destroy = render();
    await tick();

    expect(shows('Team personas')).toBe(true);
  });

  it('repository rows keep the basename', async () => {
    workspaceStore.workspaces = [alpha];
    destroy = render();
    await tick();

    expect(shows('alpha')).toBe(true);
  });

  it('archived rows carry the Archived badge', async () => {
    workspaceStore.workspaces = [makeWorkspace({ path: '/w/old', name: 'old', archived: true })];
    workspaceStore.showArchived = true;
    destroy = render();
    await tick();

    expect(shows('Archived')).toBe(true);
  });
});

describe('workspace search', () => {
  it('persona display names are discoverable in the homepage search', async () => {
    workspaceStore.workspaces = [persona, alpha];
    workspaceStore.sessions.set(persona.path, [idleSession]);
    vi.mocked(connection.send).mockImplementation(async (command) => ({
      id: '1',
      success: true,
      data: command.type === 'list_workspaces' ? listWorkspacesData([persona], { orderToken: 'search-ada' }) : command.type === 'list_sessions' ? { sessions: [idleSession] } : {},
    }));
    destroy = render({ search: 'ada' });

    await vi.waitFor(() => {
      expect(shows('Ada')).toBe(true);
      expect(shows('alpha')).toBe(false);
    });
  });

  it('session-level matches show only the matching sessions (semantics unchanged)', async () => {
    vi.mocked(connection.send).mockImplementation(async (command) => ({
      id: '1',
      success: true,
      data:
        command.type === 'list_workspaces'
          ? listWorkspacesData([{ ...alpha, matchedSessionIds: [idleSession.id] }], { orderToken: 'search-idle' })
          : command.type === 'list_sessions'
            ? { sessions: [idleSession, activeSession] }
            : {},
    }));
    destroy = render({ search: 'idle' });

    await vi.waitFor(() => {
      expect(shows('alpha')).toBe(true);
      expect(shows('Idle session')).toBe(true);
      expect(shows('Active session')).toBe(false);
    });
  });
});

describe('workspace rows', () => {
  it('updates the open-session badge when another client starts a session in a listed workspace', async () => {
    const workspace = makeWorkspace({ path: '/w/live', name: 'live' });
    workspaceStore.applyWorkspacesChanged({ type: 'workspaces_changed', changed: [workspace], removedPaths: [], epoch: 1 });
    destroy = render();
    await tick();
    expect(target.querySelector('[title="1 open session"]')).toBeNull();

    workspaceStore.applySessionStateChange(
      {
        type: 'session_state_changed',
        workspacePath: workspace.path,
        sessionId: 'other-session',
        liveStatus: 'idle',
        connectedClientId: 'other-client',
        workspaceActiveSessionCount: 1,
        workspaceActiveStatus: 'idle',
      },
      'local-client',
    );
    await tick();
    expect(target.querySelector('[title="1 open session"]')).not.toBeNull();
  });

  it('starts half-open and cycles through all, closed, then half-open on tap', async () => {
    destroy = render();
    await tick();

    expect(shows('Active session')).toBe(true);
    expect(shows('Idle session')).toBe(false);

    // half-open → all
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Active session')).toBe(true);
    expect(shows('Idle session')).toBe(true);

    // all → closed
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Active session')).toBe(false);
    expect(shows('Idle session')).toBe(false);

    // closed → half-open
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Active session')).toBe(true);
    expect(shows('Idle session')).toBe(false);
  });

  it('skips the empty half-open state when cycling from closed', async () => {
    sessionRegistry.removeSession(activeSession.id);
    destroy = render();
    await tick();

    expect(shows('Active session')).toBe(false);
    expect(shows('Idle session')).toBe(false);

    // active (empty) → all → closed
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Idle session')).toBe(true);
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Idle session')).toBe(false);

    // closed → straight to all: half-open would render identical to closed.
    // Every workspace session shows — open/closed state only gates half-open.
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Idle session')).toBe(true);
    expect(shows('Active session')).toBe(true);
  });

  it('expands when clicking the row, not just the name', async () => {
    destroy = render();
    await tick();

    // The second row (git status + tags) is inside the trigger but outside
    // the name button — a dead zone before the row carried the click handler.
    (target.querySelector('.chips') as HTMLElement).click();
    await tick();
    expect(shows('Idle session')).toBe(true);
    expect(shows('Active session')).toBe(true);
  });

  it('row controls handle their action without expanding the row', async () => {
    destroy = render();
    await tick();

    (target.querySelector('button[title="Favorite"]') as HTMLElement).click();
    await tick();
    expect(shows('Idle session')).toBe(false);
    expect(shows('Active session')).toBe(true);
    expect(connection.send).toHaveBeenCalledWith({ type: 'update_workspace', workspacePath: '/w/alpha', favorite: true });

    (target.querySelector('button[title="New session in alpha"]') as HTMLElement).click();
    await tick();
    expect(shows('Idle session')).toBe(false);
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/w/alpha' });
  });

  it('does not log the expected placeholder cancellation for a new session', async () => {
    vi.mocked(connection.send).mockImplementation(async (command: any) => {
      if (command.type === 'open_session') {
        return { id: '1', success: false, error: 'session_open_cancelled' };
      }
      return { id: '1', success: true, data: {} };
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    destroy = render();
    await tick();

    (target.querySelector('button[title="New session in alpha"]') as HTMLElement).click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/w/alpha' }));
    expect(error).not.toHaveBeenCalledWith('Failed to create new session:', 'session_open_cancelled');
    error.mockRestore();
  });

  it('swallows the release click that follows a long-press, then behaves normally', async () => {
    destroy = render();
    await tick();

    openMenu(alpha.path);
    await tick();
    expect(menuItem('Edit AGENTS.md…')).not.toBeNull();

    // The long-press fires while the finger is down; the release still emits a
    // click on the row. It must not advance the workspace behind the open menu.
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Idle session')).toBe(false);

    // The suppression is one-shot: the next, deliberate tap works.
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Idle session')).toBe(true);
  });

  it('opens the Add tag dialog from the menu item', async () => {
    destroy = render();
    await tick();

    openMenu(alpha.path);
    await tick();
    const item = menuItem('Add tag…');
    expect(item).not.toBeNull();

    item!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await tick();
    expect(document.body.textContent).toContain('Tag the workspace');
    expect(document.body.textContent).toContain('alpha');
    expect(shows('Idle session')).toBe(false);
  });
});

describe('missing rows', () => {
  it('does not show the expected placeholder cancellation as an open error', async () => {
    vi.mocked(connection.send).mockImplementation(async (command: any) => {
      if (command.type === 'open_session') {
        return { id: '1', success: false, error: 'session_open_cancelled' };
      }
      return { id: '1', success: true, data: {} };
    });
    const missingWorkspace = makeWorkspace({ path: '/w/gone', name: 'gone', missing: true });
    workspaceStore.workspaces = [missingWorkspace];
    destroy = render();
    await tick();

    nameButton(missingWorkspace.path).click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/w/gone' }));
    expect(shows('session_open_cancelled')).toBe(false);
  });

  it('a missing workspace offers open-with-materialization instead of expanding', async () => {
    const missingWorkspace = makeWorkspace({ path: '/w/gone', name: 'gone', missing: true });
    workspaceStore.workspaces = [missingWorkspace];
    workspaceStore.sessions.set(missingWorkspace.path, [idleSession]);
    destroy = render();
    await tick();

    const button = nameButton(missingWorkspace.path);
    expect(button.getAttribute('title')).toBe('Open — its source will create this workspace');

    button.click();
    await tick();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/w/gone' }));
    expect(shows('Idle session')).toBe(false);
  });
});

describe('chips and tags', () => {
  it('hub rows render member chips, including missing members', async () => {
    const missingMember: RepoInfo = { ...memberRepo, path: '/w/two', name: 'two', missing: true };
    workspaceStore.workspaces = [makeWorkspace({ ...hub, repos: [memberRepo, missingMember] })];
    destroy = render();
    await tick();

    expect(shows('one')).toBe(true);
    expect(shows('main')).toBe(true);
    expect(shows('two')).toBe(true);
    expect(shows('missing')).toBe(true);
  });

  it('repository rows render their git chip from the repo index', async () => {
    workspaceStore.workspaces = [makeWorkspace({ ...alpha, repo: { path: alpha.path, name: 'alpha', branch: 'main', dirty: true, ahead: 2, behind: 1 } })];
    destroy = render();
    await tick();

    expect(shows('main')).toBe(true);
    expect(shows('↑2↓1')).toBe(true);
  });

  it('user tags are removable, source tags are not', async () => {
    destroy = render();
    await tick();

    expect(target.querySelector('button[aria-label="Remove tag web"]')).not.toBeNull();
    expect(target.querySelector('button[aria-label="Remove tag ci"]')).toBeNull();

    (target.querySelector('button[aria-label="Remove tag web"]') as HTMLElement).click();
    await tick();
    expect(connection.send).toHaveBeenCalledWith({ type: 'update_workspace', workspacePath: '/w/alpha', removeTags: ['web'] });
  });
});

describe('workspace actions menu', () => {
  it('does not offer the legacy create-hub action', async () => {
    destroy = render();
    await tick();

    (target.querySelector('button[title="More workspace actions"]') as HTMLElement).click();
    await tick();

    expect([...document.querySelectorAll('[data-slot="dropdown-menu-item"]')].some((item) => item.textContent?.includes('Create hub'))).toBe(false);
  });
});

describe('hub menu eligibility', () => {
  it('a generic shortcut hub has no disband action', async () => {
    workspaceStore.workspaces = [shortcutHub];
    destroy = render();
    await tick();

    openMenu(shortcutHub.path);
    await tick();
    expect(menuItem('Disband hub')).toBeNull();
  });
});

describe('workspace instructions entry', () => {
  it('opens the selected persona AGENTS.md', async () => {
    workspaceStore.workspaces = [persona];
    vi.mocked(connection.send).mockImplementation(async (command) => {
      if (command.type === 'file_get') {
        return { id: '1', success: true, data: { path: command.path, exists: false, content: '' } };
      }
      return { id: '1', success: true, data: {} };
    });
    destroy = render();
    await tick();

    openMenu(persona.path);
    await tick();
    const item = menuItem('Edit AGENTS.md…');
    expect(item).not.toBeNull();
    item!.click();

    await vi.waitFor(() => expect(fileEditorStore.open).toBe(true));
    expect(fileEditorStore.path).toBe('/w/personas/ada-dir/AGENTS.md');
    expect(fileEditorStore.title).toBe('AGENTS.md — Ada');
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'file_get', path: '/w/personas/ada-dir/AGENTS.md' }));
  });
});

describe('global settings entry', () => {
  it('does not render a global Agent instructions header button', async () => {
    destroy = render();
    await tick();
    expect(target.querySelector<HTMLButtonElement>('button[aria-label="Agent instructions"]')).toBeNull();
  });
});
