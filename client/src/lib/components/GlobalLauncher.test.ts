// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { groupColor } from './rotation-view.js';
import { appsStore } from '#lib/stores/apps-store.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import type { WorkspaceInfo, LauncherSessionHit } from '@pimote/shared';
import type { GlobalLauncherActions, LauncherCommand, LauncherSearchTransport } from '#lib/launcher/contracts.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

const { default: GlobalLauncher } = await import('./GlobalLauncher.svelte');

function makeWorkspace(path: string, name: string): WorkspaceInfo {
  return {
    path,
    name,
    nature: 'code',
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeSessionCount: 0,
    externalProcessCount: 0,
  };
}

function makeSession(sessionId: string, name: string, workspacePath = '/w/pimote'): LauncherSessionHit {
  return {
    sessionId,
    workspacePath,
    workspaceName: 'pimote',
    name,
    firstMessage: name,
    modified: 1_700_000_000_000,
    archived: false,
  };
}

let destroy: (() => void) | null = null;

afterEach(async () => {
  destroy?.();
  destroy = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  await drainBodyScrollLockCleanup();
});

function renderLauncher(
  opts: {
    transport?: LauncherSearchTransport;
    commands?: Array<LauncherCommand>;
    actions?: GlobalLauncherActions;
  } = {},
) {
  const target = document.createElement('div');
  document.body.append(target);
  const actions: GlobalLauncherActions = opts.actions ?? {
    startSessionInWorkspace: vi.fn(),
    openSession: vi.fn(),
  };
  const transport: LauncherSearchTransport = opts.transport ?? {
    search: vi.fn(async () => ({
      workspaces: [makeWorkspace('/w/pimote', 'pimote')],
      sessions: [makeSession('sess-1', 'Fix retry backoff')],
    })),
  };
  const commands: Array<LauncherCommand> = opts.commands ?? [{ id: 'settings', label: 'Open Settings', keywords: ['config'], group: 'app', run: vi.fn() }];

  const component = mount(GlobalLauncher, {
    target,
    props: {
      transport,
      getCommands: () => commands,
      actions,
      debounceMs: 0,
    },
  });
  flushSync();
  destroy = () => unmount(component);
  return { actions, transport, commands };
}

function findLauncherInput(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>('[role="dialog"] input');
}

async function settle(): Promise<void> {
  await tick();
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  flushSync();
  await tick();
}

describe('GlobalLauncher contract', () => {
  it.each([true, false])('autofocuses New session search only on desktop (mobile: %s)', async (mobile) => {
    const viewport = vi.spyOn(await import('#lib/mobile-viewport.svelte.js'), 'isMobileViewport').mockReturnValue(mobile);
    try {
      renderLauncher();
      const { openRotationLauncher } = await import('#lib/launcher/rotation-launcher.js');
      openRotationLauncher();
      await settle();
      const input = findLauncherInput();
      expect(input).not.toBeNull();
      expect(document.activeElement === input).toBe(!mobile);
      input?.focus();
      expect(document.activeElement).toBe(input);
    } finally {
      viewport.mockRestore();
    }
  });

  it('opens on Mod+K even from inside a text-entry field and focuses its search input', async () => {
    renderLauncher();
    const textarea = document.createElement('textarea');
    textarea.value = 'keep my draft';
    document.body.append(textarea);
    textarea.focus();

    const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
    textarea.dispatchEvent(event);
    await settle();

    expect(event.defaultPrevented).toBe(true);
    const input = findLauncherInput();
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
    expect(textarea.value).toBe('keep my draft');

    expect(document.body.textContent).toContain('# workspaces');
    expect(document.body.textContent).toContain('@ sessions');
    expect(document.body.textContent).toContain('> commands');
  });

  it('selects the first session on @ and moves directly to the second with Down, keeping focus in search', async () => {
    const sessions = [makeSession('a', 'First review'), makeSession('b', 'Second review')];
    const { actions } = renderLauncher({ transport: { search: async () => ({ workspaces: [], sessions }) } });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    const input = findLauncherInput()!;
    input.value = '@';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    const selected = () => document.querySelector('[role="option"][aria-selected="true"]');
    expect(selected()?.textContent).toContain('First review');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await tick();
    expect(selected()?.textContent).toContain('Second review');
    expect(document.activeElement).toBe(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(actions.openSession).toHaveBeenCalledWith(sessions[1]);
  });

  it('closes on Escape and marks the event defaultPrevented so underlying listeners do not fire', async () => {
    renderLauncher();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(findLauncherInput()).not.toBeNull();

    const windowListener = vi.fn((e: KeyboardEvent) => {
      if (!e.defaultPrevented && e.key === 'Escape') {
        // Simulates InputBar's window Escape streaming-abort guard.
        return 'leaked';
      }
      return 'blocked';
    });
    window.addEventListener('keydown', windowListener);

    try {
      const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      (findLauncherInput() ?? document.body).dispatchEvent(esc);
      await settle();

      await vi.waitFor(() => expect(findLauncherInput()).toBeNull());
      expect(esc.defaultPrevented).toBe(true);
      for (const result of windowListener.mock.results) {
        expect(result.value).not.toBe('leaked');
      }
    } finally {
      window.removeEventListener('keydown', windowListener);
    }
  });

  it('opens matching apps in a separate tab only when Apps are available', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const app = { title: 'Build status', slug: 'ci-runs', url: 'https://apps.example/ci-runs/', target: 'http://localhost:3456', createdAt: '', updatedAt: '' };
    appsStore.handleEvent({ type: 'apps_changed', apps: [app], sync: { status: 'synced' } });
    const capabilities = { type: 'server_capabilities' as const, voice: false, tagSnippets: [] };
    try {
      renderLauncher();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
      await settle();
      const input = findLauncherInput()!;
      input.value = 'ci-runs';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
      expect(document.body.textContent).not.toContain(app.title);
      serverCapabilities.handleEvent({ ...capabilities, apps: true });
      await tick();
      const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes(app.title));
      item!.click();
      expect(open).toHaveBeenCalledWith(app.url, '_blank', 'noopener,noreferrer');
    } finally {
      serverCapabilities.handleEvent({ ...capabilities, apps: false });
      appsStore.reset();
    }
  });

  it('shows the workspace type icon on each workspace search result', async () => {
    const workspaces = [
      makeWorkspace('/w/app', 'app'),
      { ...makeWorkspace('/w/stack', 'stack'), hub: { representation: 'worktree' } },
      { ...makeWorkspace('/w/ada', 'ada'), nature: 'persona' },
      { ...makeWorkspace('/w/team', 'team'), nature: 'persona', shortcutCount: 1 },
    ] satisfies Array<WorkspaceInfo>;
    renderLauncher({ transport: { search: async () => ({ workspaces, sessions: [] }) } });

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();

    const input = findLauncherInput()!;
    input.value = '#';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    const options = [...document.querySelectorAll('[role="option"]')];
    const iconFor = (path: string) =>
      options
        .find((option) => option.textContent?.includes(path))
        ?.querySelector('[data-workspace-icon]')
        ?.getAttribute('data-workspace-icon');
    expect(iconFor('/w/app')).toBe('repository');
    expect(iconFor('/w/stack')).toBe('hub');
    expect(iconFor('/w/ada')).toBe('persona');
    expect(iconFor('/w/team')).toBe('team');
  });

  it('shows workspace icons, open state and other users even when a session search has no workspace results', async () => {
    const sessions: Array<LauncherSessionHit> = [
      { ...makeSession('a', 'Review'), workspace: { nature: 'persona', shortcutCount: 1 }, open: { phase: 'waiting', otherUsers: ['Lee', 'Sam'] } },
      { ...makeSession('b', 'Build'), taskId: 't', open: { phase: 'working', otherUsers: [] } },
      { ...makeSession('c', 'History'), workspace: { nature: 'code', shortcutCount: 0, hub: { representation: 'worktree' } } },
    ];
    renderLauncher({ transport: { search: async () => ({ workspaces: [], sessions }) } });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    const input = findLauncherInput()!;
    input.value = '@pimote';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    const [team, task, history] = document.querySelectorAll('[role="option"]');
    expect(team.querySelector('[data-workspace-icon="team"]')?.classList.contains(groupColor.waiting)).toBe(true);
    expect(team.textContent).toContain('Lee, Sam');
    expect(task.querySelector('svg')?.classList.contains(groupColor.working)).toBe(true);
    expect(task.textContent).not.toContain('Open by');
    expect(history.querySelector('[data-workspace-icon="hub"]')?.classList.contains('text-muted-foreground')).toBe(true);
  });

  it('activates workspaces, sessions, and commands through the injected actions and resets query on reopen', async () => {
    const runCommand = vi.fn();
    const startSessionInWorkspace = vi.fn();
    const openSession = vi.fn();
    const session = makeSession('sess-1', 'Fix retry backoff');

    renderLauncher({
      actions: { startSessionInWorkspace, openSession },
      commands: [{ id: 'settings', label: 'Open Settings', group: 'app', run: runCommand }],
      transport: {
        search: vi.fn(async () => ({
          workspaces: [makeWorkspace('/w/pimote', 'pimote')],
          sessions: [session],
        })),
      },
    });

    // 1. Open and activate workspace hit.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    const workspaceItem = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes('pimote'));
    expect(workspaceItem).toBeDefined();
    workspaceItem!.click();
    await settle();
    expect(startSessionInWorkspace).toHaveBeenCalledWith('/w/pimote');
    await vi.waitFor(() => expect(findLauncherInput()).toBeNull());

    // 2. Reopen, narrow with '>' to commands, activate command.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    const input = findLauncherInput()!;
    expect(input.value).toBe('');
    input.value = '> settings';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    const commandItem = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes('Open Settings'));
    expect(commandItem).toBeDefined();
    commandItem!.click();
    await settle();
    expect(runCommand).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(findLauncherInput()).toBeNull());

    // 3. Reopen and activate session hit; query must start empty again.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(findLauncherInput()!.value).toBe('');
    const sessionItem = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes('Fix retry backoff'));
    expect(sessionItem).toBeDefined();
    sessionItem!.click();
    await settle();
    expect(openSession).toHaveBeenCalledWith(session);
  });
});
