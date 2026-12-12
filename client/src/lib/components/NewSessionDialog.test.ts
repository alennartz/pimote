// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import { listWorkspacesData } from '../../test/workspace-fixtures.js';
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
const { default: NewSessionDialog } = await import('./NewSessionDialog.svelte');
const { workspaceStore } = await import('#lib/stores/workspace-store.svelte.js');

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
const persona = makeWorkspace({
  path: '/w/personas/ada-dir',
  name: 'ada-dir',
  nature: 'persona',
  persona: { name: 'Ada', description: 'Research assistant' },
});

let destroy: (() => void) | null = null;

function render() {
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(NewSessionDialog, { target, props: { open: true } });
  return () => unmount(component);
}

function shows(text: string): boolean {
  return (document.body.textContent ?? '').includes(text);
}

function button(text: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  if (!(found instanceof HTMLButtonElement)) {
    throw new Error(`button not found: ${text}`);
  }
  return found;
}

/** Picker rows carry the name plus the path — match on contained text. */
function rowButton(text: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
  if (!(found instanceof HTMLButtonElement)) {
    throw new Error(`row not found: ${text}`);
  }
  return found;
}

beforeEach(() => {
  vi.mocked(connection.send).mockClear();
  workspaceStore.workspaces = [alpha, persona];
  workspaceStore.roots = ['/roots'];
});

afterEach(async () => {
  destroy?.();
  destroy = null;
  vi.mocked(connection.send).mockImplementation(async () => ({ id: '1', success: true, data: {} }));
  document.body.innerHTML = '';
  await drainBodyScrollLockCleanup();
});

describe('workspace picker', () => {
  it('does not log the expected placeholder cancellation', async () => {
    vi.mocked(connection.send).mockImplementation(async (command: any) => {
      if (command.type === 'open_session') {
        return { id: '1', success: false, error: 'session_open_cancelled' };
      }
      return { id: '1', success: true, data: {} };
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    destroy = render();
    await tick();

    rowButton('alpha').click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/w/alpha' }));
    expect(error).not.toHaveBeenCalledWith('Failed to create new session:', 'session_open_cancelled');
    error.mockRestore();
  });

  it('lists discovered workspaces and opens a session on selection', async () => {
    destroy = render();
    await tick();

    expect(shows('alpha')).toBe(true);
    expect(shows('Ada')).toBe(true);
    expect(rowButton('alpha').querySelector('[data-workspace-icon="repository"]')).not.toBeNull();
    expect(rowButton('Ada').querySelector('[data-workspace-icon="persona"]')).not.toBeNull();

    rowButton('alpha').click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/w/alpha' }));
  });

  it('persona display names are discoverable in the picker search', async () => {
    vi.mocked(connection.send).mockImplementation(async (command) => {
      if (command.type === 'list_workspaces') {
        return { id: '1', success: true, data: listWorkspacesData([persona]) };
      }
      return { id: '1', success: true, data: {} };
    });
    destroy = render();
    await tick();

    const input = document.body.querySelector('input[placeholder="Search workspaces"]') as HTMLInputElement;
    input.value = 'ada';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    await vi.waitFor(() => expect(shows('Ada')).toBe(true));
    expect(shows('alpha')).toBe(false);
    expect(shows('No matching workspaces.')).toBe(false);
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'list_workspaces', query: 'ada', includeArchived: true }));
  });

  it('searches the server and offers workspaces that are not on disk yet', async () => {
    // Not in workspaceStore.workspaces — reachable only through the server search.
    const virtual = makeWorkspace({ path: '/w/virtual', name: 'virtual', missing: true });
    vi.mocked(connection.send).mockImplementation(async (command) => {
      if (command.type === 'list_workspaces') {
        return { id: '1', success: true, data: listWorkspacesData([virtual]) };
      }
      return { id: '1', success: true, data: {} };
    });
    destroy = render();
    await tick();

    const input = document.body.querySelector('input[placeholder="Search workspaces"]') as HTMLInputElement;
    input.value = 'virt';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.waitFor(() => expect(shows('virtual')).toBe(true));
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'list_workspaces', query: 'virt', includeArchived: true }));

    rowButton('virtual').click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/w/virtual' }));
  });
});

describe('workspace creation', () => {
  it('sends create_workspace with the chosen root and name, then opens the session', async () => {
    vi.mocked(connection.send).mockImplementation(async (command) => {
      if (command.type === 'list_workspace_parents') {
        return { id: '1', success: true, data: { paths: ['/roots'] } };
      }
      if (command.type === 'create_workspace') {
        return { id: '1', success: true, data: { workspacePath: '/roots/beta' } };
      }
      if (command.type === 'list_workspaces') {
        return { id: '1', success: true, data: listWorkspacesData([alpha, persona], { roots: ['/roots'] }) };
      }
      return { id: '1', success: true, data: {} };
    });
    destroy = render();
    await tick();

    button('Repository').click();
    await tick();

    const input = document.body.querySelector('input[placeholder="Workspace name"]') as HTMLInputElement;
    input.value = 'beta';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    button('Next').click();
    await tick();
    button('Create').click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'create_workspace', root: '/roots', name: 'beta' })));
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/roots/beta' }));
  });

  it('falls back to workspace vocabulary on creation failure', async () => {
    vi.mocked(connection.send).mockImplementation(async (command) => {
      if (command.type === 'list_workspace_parents') {
        return { id: '1', success: true, data: { paths: ['/roots'] } };
      }
      if (command.type === 'create_workspace') {
        return { id: '1', success: false };
      }
      if (command.type === 'list_workspaces') {
        return { id: '1', success: true, data: listWorkspacesData([alpha, persona], { roots: ['/roots'] }) };
      }
      return { id: '1', success: true, data: {} };
    });
    destroy = render();
    await tick();

    button('Repository').click();
    await tick();

    const input = document.body.querySelector('input[placeholder="Workspace name"]') as HTMLInputElement;
    input.value = 'beta';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    button('Next').click();
    await tick();
    button('Create').click();
    await vi.waitFor(() => expect(shows('Failed to create workspace')).toBe(true));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
  });
});

describe('creation hosting', () => {
  it('presents the four-kind creation icon row at the top of the pick mode', async () => {
    destroy = render();
    await tick();

    const firstIcon = button('Repository');
    for (const kind of ['Repository', 'Persona', 'Hub', 'Team']) {
      expect(button(kind).querySelector('[data-workspace-icon]')?.getAttribute('data-workspace-icon')).toBe(kind.toLowerCase());
    }
    // Creation sits above the workspace picker — no scrolling to reach it.
    const search = document.body.querySelector('input[placeholder="Search workspaces"]');
    expect(firstIcon.compareDocumentPosition(search!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
