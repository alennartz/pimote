// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import { listWorkspacesData } from '../../test/workspace-fixtures.js';
import { userIdentity } from '#lib/stores/user-identity.svelte.js';
import type { HomeTarget } from '#lib/home/navigation.svelte.js';
import type { WorkspaceInfo, RepoInfo, ConversationInfo } from '@pimote/shared';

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
const { conversationRegistry } = await import('#lib/stores/conversation-registry.svelte.js');
const { serverCapabilities } = await import('#lib/stores/server-capabilities.svelte.js');

function makeWorkspace(overrides: Partial<WorkspaceInfo> & Pick<WorkspaceInfo, 'path' | 'name'>): WorkspaceInfo {
  return {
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

const alpha = makeWorkspace({ path: '/w/alpha', name: 'alpha', tags: ['web', 'ci'], userTags: ['web'] });

const activeConversation: ConversationInfo = {
  id: 'conv-active',
  name: 'Active conversation',
  created: '2026-01-01T00:00:00.000Z',
  modified: '2026-01-01T00:00:00.000Z',
  messageCount: 3,
};

const idleConversation: ConversationInfo = {
  id: 'conv-idle',
  name: 'Idle conversation',
  created: '2025-12-01T00:00:00.000Z',
  modified: '2025-12-01T00:00:00.000Z',
  messageCount: 1,
};

const memberRepo: RepoInfo = { path: '/w/one', name: 'one', branch: 'main', dirty: false, ahead: 0, behind: 0, missing: false };

// Registry/source hub: `repos` marks registry membership.
const hub = makeWorkspace({ path: '/w/stack', name: 'stack', shortcutCount: 2, repos: [memberRepo] });

// Generic shortcut-bearing workspace: hub icon, no registry membership.
const shortcutHub = makeWorkspace({ path: '/w/links', name: 'links', shortcutCount: 1 });

const agent = makeWorkspace({ path: '/w/agents/ada-dir', name: 'ada-dir', nature: 'agent', agent: { name: 'Ada', description: 'Research assistant' } });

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
  workspaceStore.conversations.clear();
  workspaceStore.conversations.set(alpha.path, [idleConversation, activeConversation]);
  // Only the active conversation is open on this client.
  conversationRegistry.addConversation(activeConversation.id, alpha.path, alpha.name);
});

let destroy: (() => void) | null = null;
afterEach(async () => {
  destroy?.();
  destroy = null;
  conversationRegistry.removeConversation(activeConversation.id);
  vi.mocked(connection.send).mockImplementation(async () => ({ id: '1', success: true, data: {} }));
  document.body.innerHTML = '';
  await drainBodyScrollLockCleanup();
});

describe('workspace row icons', () => {
  it('distinguishes repositories and hubs', async () => {
    workspaceStore.workspaces = [alpha, hub];
    destroy = render();
    await tick();

    expect(iconKind(alpha.path)).toBe('repository');
    expect(iconKind(hub.path)).toBe('hub');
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
      { ...hub, folderPath: ['/w', 'services'] },
    ];
    destroy = render();
    await tick();
    nameButton(alpha.path).click();
    await tick();
    const tools = target.querySelector<HTMLButtonElement>('button[title="tools"]')!;
    expect(tools.getAttribute('aria-level')).toBe('2');
    expect(nameButton(alpha.path).getAttribute('aria-level')).toBe('3');
    expect(shows('Idle conversation')).toBe(true);
    tools.click();
    await tick();
    expect(shows('alpha')).toBe(false);
    expect(shows('stack')).toBe(true);
    tools.click();
    await tick();
    expect(shows('Idle conversation')).toBe(true);
  });

  it('resolves a launcher target outside the loaded window and opens management on the matching row', async () => {
    const handled = vi.fn();
    vi.mocked(connection.send).mockImplementation(async (command) => ({
      id: '1',
      success: true,
      data: command.type === 'list_workspaces' ? listWorkspacesData(command.query === hub.path ? [hub] : [alpha]) : {},
    }));
    destroy = render({ target: { kind: 'primary', path: hub.path, action: 'manage' }, onHandled: handled });
    await vi.waitFor(() => expect(handled).toHaveBeenCalledTimes(1));
    expect(nameButton(hub.path).getAttribute('aria-expanded')).toBe('true');
    expect(menuItem('Manage members…')).not.toBeNull();
    expect(nameButton(alpha.path).getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps agents out of the workspace tree even when they have shortcuts or no display metadata', async () => {
    workspaceStore.workspaces = [alpha, agent, { ...hub, nature: 'agent' }];
    destroy = render();
    await tick();

    expect(shows('alpha')).toBe(true);
    expect(shows('Ada')).toBe(false);
    expect(shows('ada-dir')).toBe(false);
    expect(shows('stack')).toBe(false);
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
  it('removes conversation matches when the next search narrows the directory', async () => {
    vi.mocked(connection.send).mockImplementation(async (command) => ({
      id: '1',
      success: true,
      data:
        command.type === 'list_workspaces'
          ? listWorkspacesData(command.query === 'sta' ? [hub] : [hub, { ...alpha, matchedConversationIds: [idleConversation.id] }])
          : { conversations: command.type === 'list_conversations' && command.workspacePath === alpha.path ? [idleConversation] : [] },
    }));
    destroy = render({ search: 'a' });
    await vi.waitFor(() => expect(shows('Idle conversation')).toBe(true));
    await workspaceStore.search('sta');
    await tick();
    expect(shows('Idle conversation')).toBe(false);
    expect(shows('stack')).toBe(true);
  });

  it('excludes agent hits from workspace search results and counts', async () => {
    vi.mocked(connection.send).mockResolvedValue({ id: '1', success: true, data: listWorkspacesData([agent], { orderToken: 'search-ada' }) });
    const report = vi.fn();
    destroy = render({ search: 'ada', onSearchState: report });

    await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ count: 0, loading: false }));
    expect(shows('Ada')).toBe(false);
    expect(shows('ada-dir')).toBe(false);
  });

  it('preserves the server search ranking over favorite and live rows that match by path', async () => {
    const folderHit = makeWorkspace({ path: '/alpha/api', name: 'api', favorite: true, activeConversationCount: 3 });
    const named = { ...alpha, openConversationCount: 1, openUsers: ['Sam', 'Lee'], activeConversationCount: 0 };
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

  it('conversation-level matches show only the matching conversations (semantics unchanged)', async () => {
    vi.mocked(connection.send).mockImplementation(async (command) => ({
      id: '1',
      success: true,
      data:
        command.type === 'list_workspaces'
          ? listWorkspacesData([{ ...alpha, matchedConversationIds: [idleConversation.id] }], { orderToken: 'search-idle' })
          : command.type === 'list_conversations'
            ? { conversations: [idleConversation, activeConversation] }
            : {},
    }));
    const report = vi.fn();
    destroy = render({ search: 'idle', onSearchState: report });

    await vi.waitFor(() => {
      expect(shows('alpha')).toBe(true);
      expect(shows('Idle conversation')).toBe(true);
      expect(shows('Active conversation')).toBe(false);
      expect(report).toHaveBeenLastCalledWith({ count: 1, loading: false });
    });
    expect(target.querySelectorAll('button[data-home-result]')).toHaveLength(2);
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Idle conversation')).toBe(false);
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Idle conversation')).toBe(true);
    expect(shows('Active conversation')).toBe(false);
  });
});

describe('workspace rows', () => {
  it('orders all conversations by who has them open, then recency, with archived conversations last when enabled', async () => {
    const closed = Array.from({ length: 10 }, (_, i) => ({ ...idleConversation, id: String(i), name: 'Past ' + i }));
    const shared = { ...activeConversation, openUsers: ['Lee', userIdentity.connectionName] };
    const other = { ...idleConversation, id: 'other', name: 'Other conversation', openUsers: ['Sam'] };
    const recent = { ...other, id: 'recent', name: 'Recent', modified: '2026-02-01T00:00:00Z' };
    const archived = { ...recent, id: 'archive', name: 'Old work', archived: true };
    workspaceStore.conversations.set(alpha.path, [archived, ...closed, other, recent, shared]);
    destroy = render();
    await tick();
    nameButton(alpha.path).click();
    await tick();
    const rows = () => [...target.querySelectorAll('button[data-home-result]')].slice(1).map((row) => row.textContent);
    expect(rows()).toHaveLength(13);
    expect(rows()[0]).toContain('Active conversation');
    expect(rows()[0]).toContain('You, Lee');
    expect(rows()[1]).toContain('Recent');
    expect(rows()[2]).toContain('Other conversation');
    expect(rows()[2]).toContain('Sam');
    expect(shows('Old work')).toBe(false);
    workspaceStore.showArchived = true;
    await tick();
    expect(rows().at(-1)).toContain('Old work');
    nameButton(alpha.path).click();
    await tick();
    expect(rows()).toHaveLength(0);
  });

  it('starts a conversation directly from the collapsed header even with multiple harnesses', async ({ onTestFinished }) => {
    const harnesses = vi.spyOn(serverCapabilities, 'harnesses', 'get').mockReturnValue([
      { id: 'pi', label: 'Pi' },
      { id: 'external', label: 'External', default: true },
    ]);
    onTestFinished(() => harnesses.mockRestore());
    workspaceStore.workspaces = [{ ...alpha, taskCount: 2, archivedTaskCount: 3 }];
    destroy = render();
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="New conversation in alpha"]')!.click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: alpha.path }));
    expect(nameButton(alpha.path).getAttribute('aria-expanded')).toBe('false');
    nameButton(alpha.path).click();
    await tick();
    expect(shows('New task')).toBe(false);
    expect(target.querySelectorAll('button[aria-label="New conversation in alpha"]')).toHaveLength(1);
  });

  it('expands when clicking the row, not just the name', async () => {
    destroy = render();
    await tick();

    (target.querySelector('.chips') as HTMLElement).click();
    await tick();
    expect(shows('Idle conversation')).toBe(true);
    expect(shows('Active conversation')).toBe(true);
  });

  it('row controls handle their action without expanding the row', async () => {
    destroy = render();
    await tick();

    openMenu(alpha.path);
    await vi.waitFor(() => expect(menuItem('Favorite')).not.toBeNull());
    menuItem('Favorite')!.click();
    await tick();
    expect(shows('Idle conversation')).toBe(false);
    expect(shows('Active conversation')).toBe(false);
    expect(connection.send).toHaveBeenCalledWith({ type: 'update_workspace', workspacePath: '/w/alpha', favorite: true });

    nameButton(alpha.path).click();
    await tick();
    expect(shows('New task')).toBe(false);
    (target.querySelector('button[title="New conversation in alpha"]') as HTMLElement).click();
    await tick();
    expect(shows('Idle conversation')).toBe(true);
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: '/w/alpha' });
  });

  it('does not log the expected placeholder cancellation for a new conversation', async () => {
    vi.mocked(connection.send).mockImplementation(async (command: any) => {
      if (command.type === 'open_conversation') {
        return { id: '1', success: false, error: 'conversation_open_cancelled' };
      }
      return { id: '1', success: true, data: {} };
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    destroy = render();
    await tick();
    nameButton(alpha.path).click();
    await tick();
    (target.querySelector('button[title="New conversation in alpha"]') as HTMLElement).click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: '/w/alpha' }));
    expect(error).not.toHaveBeenCalledWith('Failed to create new conversation:', 'conversation_open_cancelled');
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
    expect(shows('Idle conversation')).toBe(false);

    // The suppression is one-shot: the next, deliberate tap works.
    nameButton(alpha.path).click();
    await tick();
    expect(shows('Idle conversation')).toBe(true);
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
    expect(shows('Idle conversation')).toBe(false);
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
      if (command.type === 'open_conversation') {
        return { id: '1', success: false, error: 'conversation_open_cancelled' };
      }
      return { id: '1', success: true, data: {} };
    });
    const missingWorkspace = makeWorkspace({ path: '/w/gone', name: 'gone', missing: true });
    workspaceStore.workspaces = [missingWorkspace];
    destroy = render();
    await tick();

    nameButton(missingWorkspace.path).click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: '/w/gone' }));
    expect(shows('conversation_open_cancelled')).toBe(false);
  });

  it('a missing workspace offers open-with-materialization instead of expanding', async () => {
    const missingWorkspace = makeWorkspace({ path: '/w/gone', name: 'gone', missing: true });
    workspaceStore.workspaces = [missingWorkspace];
    workspaceStore.conversations.set(missingWorkspace.path, [idleConversation]);
    destroy = render();
    await tick();

    const button = nameButton(missingWorkspace.path);
    expect(button.getAttribute('title')).toBe('Open — its source will create this workspace');

    button.click();
    await tick();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: '/w/gone' }));
    expect(shows('Idle conversation')).toBe(false);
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
  it('can archive inactive conversations but excludes opened and live conversations', async () => {
    workspaceStore.conversations.set(alpha.path, [
      idleConversation,
      activeConversation,
      { ...idleConversation, id: 'other', openUsers: ['Sam'] },
      { ...idleConversation, id: 'live', liveStatus: 'working' },
    ]);
    destroy = render();
    await tick();
    await openWorkspaceActions();
    menuItem('Archive all inactive…')!.click();
    await tick();
    const archive = [...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')].find((button) => button.textContent?.trim() === 'Archive 1 conversation');
    archive!.click();
    expect(connection.send).toHaveBeenCalledWith({ type: 'archive_conversation', workspacePath: alpha.path, conversationIds: [idleConversation.id], archived: true });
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

describe('global settings entry', () => {
  it('does not render a global Agent instructions header button', async () => {
    destroy = render();
    await tick();
    expect(target.querySelector<HTMLButtonElement>('button[aria-label="Agent instructions"]')).toBeNull();
  });
});
