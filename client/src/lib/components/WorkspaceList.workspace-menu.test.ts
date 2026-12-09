// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import type { WorkspaceInfo } from '@pimote/shared';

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

const alpha = makeWorkspace({ path: '/w/alpha', name: 'alpha' });
const archivedRow = makeWorkspace({ path: '/w/old', name: 'old', archived: true });

const memberRepo = { path: '/w/one', name: 'one', branch: null, dirty: false, ahead: 0, behind: 0, missing: false };
const hub = makeWorkspace({
  path: '/w/stack',
  name: 'stack',
  shortcutCount: 1,
  repos: [memberRepo],
  members: [{ path: '/w/one', name: 'one', nature: 'code', representation: 'symlink' }],
});
const shortcutHub = makeWorkspace({ path: '/w/shortcuts', name: 'shortcuts', shortcutCount: 1 });
const emptyHub = makeWorkspace({ path: '/w/empty', name: 'empty', members: [], repos: [] });

let target: HTMLDivElement;

function render() {
  target = document.createElement('div');
  target.style.height = '800px';
  Object.defineProperties(target, {
    offsetHeight: { value: 800 },
    offsetWidth: { value: 600 },
    clientHeight: { value: 800 },
    clientWidth: { value: 600 },
  });
  document.body.append(target);
  const component = mount(WorkspaceList, { target, props: { scrollElement: target } });
  return () => unmount(component);
}

function nameButton(path: string): HTMLButtonElement {
  const button = target.querySelector(`[data-workspace-path="${path}"]`)?.closest('button');
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`workspace row button not found: ${path}`);
  }
  return button;
}

function menuItem(label: string): HTMLElement | null {
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === label) ?? null;
}

function requireMenuItem(label: string): HTMLElement {
  const item = menuItem(label);
  if (!item) {
    throw new Error(`menu item not found: ${label}`);
  }
  return item;
}

function openMenu(path: string) {
  nameButton(path).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
}

let destroy: (() => void) | null = null;

beforeEach(() => {
  workspaceStore.workspaces = [alpha];
  workspaceStore.loading = false;
  workspaceStore.showArchived = false;
  workspaceStore.roots = [];
  workspaceStore.sessions.clear();
});

afterEach(async () => {
  destroy?.();
  destroy = null;
  vi.mocked(connection.send).mockClear();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  await drainBodyScrollLockCleanup();
});

it('links the selected folder to Antigravity only when advertised', async () => {
  const folder = makeFolder({ path: '/w/space & #hash', name: 'example' });
  folderStore.folders = [folder];
  serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, tagSnippets: [] });
  destroy = render();
  await tick();
  openMenu(folder.path);
  await tick();
  expect(menuItem('Open in Antigravity')).toBeNull();

  serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, antigravity: true, tagSnippets: [] });
  await tick();
  const url = new URL((requireMenuItem('Open in Antigravity') as HTMLAnchorElement).href);
  expect(url.pathname).toBe('/antigravity');
  expect(url.searchParams.get('folder')).toBe(folder.path);
});

describe('row context menu — hub membership', () => {
  it.each([shortcutHub, emptyHub])('offers member management on $name without relying on repos', async (workspace) => {
    workspaceStore.workspaces = [workspace];
    destroy = render();
    await tick();
    openMenu(workspace.path);
    await tick();
    expect(menuItem('Manage members…')).not.toBeNull();
    expect(menuItem('Disband hub')).toBeNull();
  });
  it('offers "Manage members…" on hub rows only', async () => {
    workspaceStore.workspaces = [hub, alpha];
    destroy = render();
    await tick();

    openMenu(hub.path);
    await tick();
    requireMenuItem('Manage members…');

    openMenu(alpha.path);
    await vi.waitFor(() => {
      expect(menuItem('Manage members…')).toBeNull();
      expect(menuItem('Add tag…')).not.toBeNull();
    });
  });

  it('selecting "Manage members…" opens the hub members dialog', async () => {
    workspaceStore.workspaces = [hub];
    destroy = render();
    await tick();

    openMenu(hub.path);
    await tick();
    requireMenuItem('Manage members…').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await tick();

    expect((document.body.textContent ?? '').includes('a hub is a workspace composed of shortcuts to its members')).toBe(true);
  });
});

describe('row context menu — workspace editor', () => {
  it('opens instructions for the selected workspace, not global instructions', async () => {
    const open = vi.spyOn(fileEditorStore, 'openWorkspaceInstructions').mockResolvedValue();
    destroy = render();
    await tick();
    openMenu(alpha.path);
    await tick();
    requireMenuItem('Edit AGENTS.md…').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await tick();
    expect(open).toHaveBeenCalledWith(alpha.path, alpha.name);
  });
});

describe('row context menu — archive and restore', () => {
  it('"Archive workspace" archives the workspace through update_workspace', async () => {
    const sessions = [{ id: 's1', name: 'Session', created: '2026-01-01T00:00:00.000Z', modified: '2026-01-01T00:00:00.000Z', messageCount: 1, archived: false }];
    workspaceStore.sessions.set(alpha.path, sessions);
    destroy = render();
    await tick();

    openMenu(alpha.path);
    await tick();
    requireMenuItem('Archive workspace').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await tick();

    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'update_workspace', workspacePath: '/w/alpha', archived: true }));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_session' }));
    expect(workspaceStore.sessions.get(alpha.path)).toEqual(sessions);
    expect(sessions[0].archived).toBe(false);
  });

  it('archived rows offer "Restore workspace" which restores through update_workspace', async () => {
    workspaceStore.workspaces = [archivedRow];
    workspaceStore.showArchived = true;
    destroy = render();
    await tick();

    openMenu(archivedRow.path);
    await tick();
    requireMenuItem('Restore workspace').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await tick();

    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'update_workspace', workspacePath: '/w/old', archived: false }));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_session' }));
  });
});
