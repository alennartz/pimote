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
const { default: HubMembersDialog } = await import('./HubMembersDialog.svelte');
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

const adaWorkspace = makeWorkspace({ path: '/w/ada', name: 'ada', nature: 'persona', persona: { name: 'Ada' } });
const otherWorkspace = makeWorkspace({ path: '/w/other', name: 'other', nature: 'persona' });

// Registry hub with one persona member.
const hub = makeWorkspace({
  path: '/w/stack',
  name: 'stack',
  shortcutCount: 1,
  members: [{ path: '/w/ada', name: 'ada', nature: 'persona', representation: 'symlink' }],
});

const worktreeHub = makeWorkspace({
  path: '/w/platform',
  name: 'platform',
  hub: { representation: 'worktree' },
  members: [
    { path: '/w/one', name: 'one', nature: 'code', representation: 'worktree', worktreePath: '/w/platform/one' },
    { path: '/w/ada', name: 'ada', nature: 'persona', representation: 'symlink' },
  ],
});
const web = makeWorkspace({ path: '/w/web', name: 'web' });

function shows(text: string): boolean {
  return (document.body.textContent ?? '').includes(text);
}

function checkboxRows(): Array<HTMLElement> {
  return [...document.querySelectorAll<HTMLElement>('button, label')].filter((el) => el.querySelector('input[type="checkbox"]'));
}

function checkboxRow(name: string): HTMLElement {
  const found = checkboxRows().find((el) => el.textContent?.includes(name));
  if (!found) {
    throw new Error(`picker row not found: ${name}`);
  }
  return found;
}

function removeButton(name: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll('button')].find((button) => button.getAttribute('aria-label') === `Remove ${name}`);
  if (!(found instanceof HTMLButtonElement)) {
    throw new Error(`remove button not found: ${name}`);
  }
  return found;
}

function memberRow(name: string, path: string): HTMLElement {
  let row = removeButton(name).parentElement;
  while (row && !(row.textContent?.includes(name) && row.textContent.includes(path))) {
    row = row.parentElement;
  }
  if (!row || row.querySelectorAll('button[aria-label^="Remove "]').length !== 1) {
    throw new Error(`member row not found: ${name}`);
  }
  return row;
}

function render(hubRow: WorkspaceInfo = hub) {
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(HubMembersDialog, { target, props: { hub: hubRow } });
  return () => unmount(component);
}

let destroy: (() => void) | null = null;

beforeEach(() => {
  workspaceStore.workspaces = [adaWorkspace, otherWorkspace];
  vi.mocked(connection.send).mockReset();
  vi.mocked(connection.send).mockResolvedValue({ id: '1', success: true, data: {} });
});

afterEach(async () => {
  destroy?.();
  destroy = null;
  document.body.innerHTML = '';
  await drainBodyScrollLockCleanup();
});

describe('HubMembersDialog — member representation display', () => {
  it('lists a code worktree member with its nested checkout path', async () => {
    destroy = render(worktreeHub);
    await tick();

    const text = memberRow('one', '/w/one').textContent ?? '';
    expect(text).toContain('/w/platform/one');
    expect(text).toMatch(/worktree/i);
  });

  it('distinguishes a persona symlink member from a code worktree member', async () => {
    destroy = render(worktreeHub);
    await tick();

    const text = memberRow('ada', '/w/ada').textContent ?? '';
    expect(text).toMatch(/symlink/i);
    expect(text).not.toMatch(/worktree/i);
  });

  it('shows the representation a new code member will use in this hub', async () => {
    destroy = render(worktreeHub);
    await tick();

    expect(document.body.textContent).toContain('Code members join as detached worktrees.');
  });

  it('still adds and removes members by their canonical paths', async () => {
    workspaceStore.workspaces = [web];
    destroy = render(worktreeHub);
    await tick();

    checkboxRow('web').click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'add_hub_member', hubPath: '/w/platform', memberPath: '/w/web' })));
    removeButton('one').click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'remove_hub_member', hubPath: '/w/platform', memberPath: '/w/one' })));
  });
});

describe('HubMembersDialog', () => {
  it('opens with the one comprehension header line', () => {
    destroy = render();

    expect(shows('a hub is a workspace composed of shortcuts to its members')).toBe(true);
  });

  it('lists current members with remove buttons that remove by path', async () => {
    destroy = render();
    await tick();

    expect(shows('ada')).toBe(true);
    removeButton('ada').click();
    await tick();

    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'remove_hub_member', hubPath: '/w/stack', memberPath: '/w/ada' }));
  });

  it('offers discovered workspaces minus current members as checkbox candidates', () => {
    destroy = render();

    expect(checkboxRow('other')).toBeTruthy();
    expect(checkboxRows().some((el) => el.textContent?.includes('ada'))).toBe(false);
  });

  it('offers workspaces that are not on disk yet — every discovered workspace is a member candidate', async () => {
    const virtual = makeWorkspace({ path: '/w/virtual', name: 'virtual', missing: true });
    workspaceStore.workspaces = [adaWorkspace, otherWorkspace, virtual];
    destroy = render();
    await tick();

    checkboxRow('virtual').click();
    await tick();
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'add_hub_member', hubPath: '/w/stack', memberPath: '/w/virtual' }));
  });

  it('search reaches server-listed workspaces that are not on disk yet', async () => {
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
  });

  it.each(['add_hub_member', 'remove_hub_member'])('shows a server rejection from %s', async (type) => {
    vi.mocked(connection.send).mockResolvedValue({ id: '1', success: false, error: 'Member change refused' });
    destroy = render();
    await tick();
    if (type === 'add_hub_member') {
      checkboxRow('other').click();
    } else {
      removeButton('ada').click();
    }
    await vi.waitFor(() => expect(shows('Member change refused')).toBe(true));
  });

  it('adds a picked persona candidate by path', async () => {
    destroy = render();
    await tick();

    checkboxRow('other').click();
    await tick();

    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'add_hub_member', hubPath: '/w/stack', memberPath: '/w/other' }));
  });
});
