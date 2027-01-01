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
const { default: CreateWorkspaceDialog } = await import('./CreateWorkspaceDialog.svelte');
const { workspaceStore } = await import('#lib/stores/workspace-store.svelte.js');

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

const alpha = makeWorkspace({ path: '/w/alpha', name: 'alpha' });
const agent = makeWorkspace({
  path: '/w/agents/ada-dir',
  name: 'ada-dir',
  nature: 'agent',
  agent: { name: 'Ada', description: 'Research assistant' },
});

let destroy: (() => void) | null = null;

function render(kind?: 'agent') {
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(CreateWorkspaceDialog, { target, props: { kind, onClose: vi.fn() } });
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

beforeEach(() => {
  vi.mocked(connection.send).mockClear();
  workspaceStore.workspaces = [alpha, agent];
  workspaceStore.roots = ['/roots'];
});

afterEach(async () => {
  destroy?.();
  destroy = null;
  vi.mocked(connection.send).mockImplementation(async () => ({ id: '1', success: true, data: {} }));
  document.body.innerHTML = '';
  await drainBodyScrollLockCleanup();
});

describe('workspace creation', () => {
  it('keeps the mobile keyboard closed when opening and leaving the dialog', async () => {
    const viewport = vi.spyOn(await import('#lib/mobile-viewport.svelte.js'), 'isMobileViewport').mockReturnValue(true);
    try {
      const composer = document.createElement('textarea');
      document.body.append(composer);
      composer.focus();
      destroy = render();
      await vi.waitFor(() => expect(document.activeElement).toBe(document.querySelector('[role="dialog"]')));
      button('Repository').click();
      await tick();
      const name = document.querySelector<HTMLInputElement>('input[placeholder="Workspace name"]')!;
      expect(document.activeElement).not.toBe(name);
      name.focus();
      expect(document.activeElement).toBe(name);
      destroy();
      destroy = null;
      await tick();
      expect(document.activeElement).not.toBe(composer);
    } finally {
      viewport.mockRestore();
    }
  });

  it('sends create_workspace with the chosen root and name, then opens the conversation', async () => {
    vi.mocked(connection.send).mockImplementation(async (command) => {
      if (command.type === 'list_workspace_parents') {
        return { id: '1', success: true, data: { paths: ['/roots'] } };
      }
      if (command.type === 'create_workspace') {
        return { id: '1', success: true, data: { workspacePath: '/roots/beta' } };
      }
      if (command.type === 'list_workspaces') {
        return { id: '1', success: true, data: listWorkspacesData([alpha, agent], { roots: ['/roots'] }) };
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
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: '/roots/beta' }));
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
        return { id: '1', success: true, data: listWorkspacesData([alpha, agent], { roots: ['/roots'] }) };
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
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_conversation' }));
  });
});

describe('creation hosting', () => {
  it('offers only repositories and hubs when creating a workspace', async () => {
    destroy = render();
    await tick();

    expect(document.querySelectorAll('[data-workspace-icon]')).toHaveLength(2);
    for (const kind of ['Repository', 'Hub']) {
      expect(button(kind).querySelector('[data-workspace-icon]')).not.toBeNull();
    }
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Create workspace');
  });

  it('opens the Agent identity form directly from New agent', async () => {
    vi.mocked(connection.send).mockResolvedValueOnce({ id: '1', success: true, data: { paths: ['/roots'] } });
    destroy = render('agent');
    await vi.waitFor(() => expect(button('Next').disabled).toBe(false));
    expect(shows('New agent')).toBe(true);
    expect(document.querySelector('input[placeholder="Agent name"]')).toBeTruthy();
    expect(document.querySelector('[data-workspace-icon]')).toBeNull();
  });
});
