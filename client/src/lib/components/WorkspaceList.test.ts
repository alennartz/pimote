// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import { listWorkspacesData } from '../../test/workspace-fixtures.js';
import { userIdentity } from '#lib/stores/user-identity.svelte.js';
import type { HomeTarget } from '#lib/home/navigation.svelte.js';
import type { WorkspaceInfo, RepoInfo, SessionInfo } from '@pimote/shared';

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
const { WorkspaceStore, workspaceStore } = await import('#lib/stores/workspace-store.svelte.js');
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

function render(props: { search?: string; target?: HomeTarget; onHandled?: () => void; onSearchState?: (state: { loading: boolean; count: number }) => void } = {}) {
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
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === label) ?? null;
}

async function openWorkspaceActions() {
  target
    .querySelector<HTMLButtonElement>('button[title="More workspace actions"]')!
    .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
  await tick();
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
  it('collapses a nested folder independently and preserves the expansion of its descendants', async () => {
    workspaceStore.workspaces = [
      { ...alpha, folderPath: ['/w', 'tools'] },
      { ...team, folderPath: ['/w', 'personas'] },
    ];
    destroy = render();
    await tick();
    nameButton(alpha.path).click();
    await tick();
    const tools = target.querySelector<HTMLButtonElement>('button[title="tools"]')!;
    expect(tools.getAttribute('aria-level')).toBe('2');
    expect(nameButton(alpha.path).getAttribute('aria-level')).toBe('3');
    expect(shows('Idle session')).toBe(true);
    tools.click();
    await tick();
    expect(shows('alpha')).toBe(false);
    expect(shows('Team personas')).toBe(true);
    tools.click();
    await tick();
    expect(shows('Idle session')).toBe(true);
  });

  it('resolves a launcher target outside the loaded window and opens management on the matching row', async () => {
    const handled = vi.fn();
    vi.mocked(connection.send).mockImplementation(async (command) => ({
      id: '1',
      success: true,
      data: command.type === 'list_workspaces' ? listWorkspacesData(command.query === team.path ? [team] : [alpha]) : {},
    }));
    destroy = render({ target: { kind: 'primary', path: team.path, action: 'manage' }, onHandled: handled });
    await vi.waitFor(() => expect(handled).toHaveBeenCalledTimes(1));
    expect(nameButton(team.path).getAttribute('aria-expanded')).toBe('true');
    expect(menuItem('Manage members…')).not.toBeNull();
    expect(nameButton(alpha.path).getAttribute('aria-expanded')).toBe('false');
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
  it('removes session matches when the next search narrows the directory', async () => {
    vi.mocked(connection.send).mockImplementation(async (command) => ({
      id: '1',
      success: true,
      data:
        command.type === 'list_workspaces'
          ? listWorkspacesData(command.query === 'ada' ? [persona] : [persona, { ...alpha, matchedSessionIds: [idleSession.id] }])
          : { sessions: [idleSession] },
    }));
    destroy = render({ search: 'a' });
    await vi.waitFor(() => expect(shows('Idle session')).toBe(true));
    await workspaceStore.search('ada');
    await tick();
    expect(shows('Idle session')).toBe(false);
    expect(shows('Ada')).toBe(true);
  });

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

  it('preserves the server search ranking over favorite and live rows that match by path', async () => {
    const folderHit = makeWorkspace({ path: '/alpha/api', name: 'api', favorite: true, activeSessionCount: 3 });
    const named = { ...alpha, openSessionCount: 1, openUsers: ['Sam', 'Lee'], activeSessionCount: 0 };
    workspaceStore.workspaces = [folderHit, alpha];
    vi.mocked(connection.send).mockImplementation(async (command) => ({
      id: '1',
      success: true,
      data: command.type === 'list_workspaces' ? listWorkspacesData([named, folderHit]) : {},
    }));
    destroy = render({ search: 'alpha' });
    await vi.waitFor(() => expect(target.querySelector('[data-workspace-path]')?.textContent).toBe('alpha'));
    expect(shows('1 open')).toBe(false);
    expect(shows('api')).toBe(true);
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
    const report = vi.fn();
    destroy = render({ search: 'idle', onSearchState: report });

    await vi.waitFor(() => {
      expect(shows('alpha')).toBe(true);
      expect(shows('Idle session')).toBe(true);
      expect(shows('Active session')).toBe(false);
      expect(report).toHaveBeenLastCalledWith({ count: 1, loading: false });
    });
    expect(target.querySelectorAll('button[data-home-result]')).toHaveLength(2);
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Idle session')).toBe(false);
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Idle session')).toBe(true);
    expect(shows('Active session')).toBe(false);
  });
});

describe('workspace rows', () => {
  it('orders all sessions by who has them open, then recency, with archived sessions last when enabled', async () => {
    const closed = Array.from({ length: 10 }, (_, i) => ({ ...idleSession, id: String(i), name: 'Past ' + i }));
    const shared = { ...activeSession, openUsers: ['Lee', userIdentity.connectionName] };
    const other = { ...idleSession, id: 'other', name: 'Other session', openUsers: ['Sam'] };
    const recent = { ...other, id: 'recent', name: 'Recent', modified: '2026-02-01T00:00:00Z' };
    const archived = { ...recent, id: 'archive', name: 'Old work', archived: true };
    workspaceStore.sessions.set(alpha.path, [archived, ...closed, other, recent, shared]);
    destroy = render();
    await tick();
    nameButton(alpha.path).click();
    await tick();
    const rows = () => [...target.querySelectorAll('button[data-home-result]')].slice(1).map((row) => row.textContent);
    expect(rows()).toHaveLength(13);
    expect(rows()[0]).toContain('Active session');
    expect(rows()[0]).toContain('You, Lee');
    expect(rows()[1]).toContain('Recent');
    expect(rows()[2]).toContain('Other session');
    expect(rows()[2]).toContain('Sam');
    expect(shows('Old work')).toBe(false);
    workspaceStore.showArchived = true;
    await tick();
    expect(rows().at(-1)).toContain('Old work');
    nameButton(alpha.path).click();
    await tick();
    expect(rows()).toHaveLength(0);
  });

  it('starts a session from the collapsed header without expanding it', async () => {
    workspaceStore.workspaces = [{ ...alpha, taskCount: 2, archivedTaskCount: 3 }];
    destroy = render();
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="New session in alpha"]')!.click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: alpha.path }));
    expect(nameButton(alpha.path).getAttribute('aria-expanded')).toBe('false');
    nameButton(alpha.path).click();
    await tick();
    expect(shows('New task')).toBe(false);
    expect(target.querySelectorAll('button[aria-label="New session in alpha"]')).toHaveLength(1);
  });

  it('expands when clicking the row, not just the name', async () => {
    destroy = render();
    await tick();

    (target.querySelector('.chips') as HTMLElement).click();
    await tick();
    expect(shows('Idle session')).toBe(true);
    expect(shows('Active session')).toBe(true);
  });

  it('row controls handle their action without expanding the row', async () => {
    destroy = render();
    await tick();

    openMenu(alpha.path);
    await vi.waitFor(() => expect(menuItem('Favorite')).not.toBeNull());
    menuItem('Favorite')!.click();
    await tick();
    expect(shows('Idle session')).toBe(false);
    expect(shows('Active session')).toBe(false);
    expect(connection.send).toHaveBeenCalledWith({ type: 'update_workspace', workspacePath: '/w/alpha', favorite: true });

    nameButton(alpha.path).click();
    await tick();
    expect(shows('New task')).toBe(false);
    (target.querySelector('button[title="New session in alpha"]') as HTMLElement).click();
    await tick();
    expect(shows('Idle session')).toBe(true);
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
    nameButton(alpha.path).click();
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

    // Emulate a physical release, not a keyboard activation (detail = 0).
    nameButton(alpha.path).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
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
  it('hides missing workspaces and their empty folders until shown again', async () => {
    workspaceStore.workspaces = [alpha, makeWorkspace({ path: '/w/gone', name: 'gone', missing: true, folderPath: ['Virtual'] })];
    destroy = render();
    await tick();
    expect(shows('gone')).toBe(true);

    await openWorkspaceActions();
    menuItem('Hide missing workspaces')!.click();
    await tick();
    expect(shows('gone')).toBe(false);
    expect(shows('Virtual')).toBe(false);
    expect(shows('alpha')).toBe(true);
    expect(new WorkspaceStore().hideMissing).toBe(true);

    await openWorkspaceActions();
    menuItem('Show missing workspaces')!.click();
    await tick();
    expect(shows('Virtual')).toBe(true);
    expect(shows('gone')).toBe(true);
    expect(new WorkspaceStore().hideMissing).toBe(false);
  });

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

describe('workspace metadata', () => {
  it('keeps Git details out of repository and hub rows even when expanded', async () => {
    workspaceStore.workspaces = [
      { ...alpha, repo: { ...memberRepo, path: alpha.path, name: alpha.name, branch: 'feature/search', dirty: true, ahead: 2, behind: 1 } },
      { ...hub, repos: [memberRepo, { ...memberRepo, path: '/w/two', name: 'missing-member', missing: true }] },
    ];
    destroy = render();
    await tick();
    nameButton(alpha.path).click();
    nameButton(hub.path).click();
    await tick();
    expect(shows('feature/search')).toBe(false);
    expect(shows('main')).toBe(false);
    expect(shows('missing-member')).toBe(false);
    expect(shows('web')).toBe(true);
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
  it('can archive inactive sessions but excludes opened and live conversations', async () => {
    workspaceStore.sessions.set(alpha.path, [
      idleSession,
      activeSession,
      { ...idleSession, id: 'other', openUsers: ['Sam'] },
      { ...idleSession, id: 'live', liveStatus: 'working' },
    ]);
    destroy = render();
    await tick();
    await openWorkspaceActions();
    menuItem('Archive all inactive…')!.click();
    await tick();
    const archive = [...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')].find((button) => button.textContent?.trim() === 'Archive 1 session');
    archive!.click();
    expect(connection.send).toHaveBeenCalledWith({ type: 'archive_session', workspacePath: alpha.path, sessionIds: [idleSession.id], archived: true });
  });

  it('does not offer the legacy create-hub action', async () => {
    destroy = render();
    await tick();

    await openWorkspaceActions();
    expect(menuItem('Show archived')).not.toBeNull();
    expect(menuItem('Create hub')).toBeNull();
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
  it('offers the Agent conversation and edits SOUL.md rather than legacy instructions', async () => {
    workspaceStore.workspaces = [{ ...persona, persona: { name: 'Ada', durable: true } }];
    vi.mocked(connection.send).mockImplementation(async (command) => ({
      id: '1',
      success: true,
      data: command.type === 'file_get' ? { path: command.path, exists: true, content: 'Ada' } : {},
    }));
    destroy = render();
    await tick();
    expect(document.querySelector('[aria-label="Open conversation with Ada"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="New session in Ada"]')).toBeNull();
    openMenu(persona.path);
    await tick();
    menuItem('Edit SOUL.md…')!.click();
    await vi.waitFor(() => expect(fileEditorStore.path).toBe('/w/personas/ada-dir/SOUL.md'));
  });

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
