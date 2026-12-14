// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import StatusBar from './StatusBar.svelte';
import SessionPaneSettings from './SessionPaneSettings.svelte';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  sessionRegistry.addSession('s1', '/workspace/ada', 'ada');
  sessionRegistry.switchTo('s1');
  connection.ready = true;
  connection.status = 'connected';
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  connection.ready = false;
  connection.status = 'disconnected';
  await drainBodyScrollLockCleanup();
});

async function renderControl(surface: string, onExit = () => {}): Promise<HTMLButtonElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = surface === 'desktop' ? mount(StatusBar, { target }) : mount(SessionPaneSettings, { target, props: { details: true, onExit } });
  await tick();
  if (surface === 'desktop') {
    target.querySelector<HTMLButtonElement>('button[aria-label="Session actions"]')!.click();
    await tick();
  }
  const button =
    surface === 'desktop'
      ? document.querySelector<HTMLButtonElement>('button[aria-label="Edit workspace AGENTS.md"]')
      : [...target.querySelectorAll('button')].find((button) => button.textContent?.includes('Edit AGENTS.md'));
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error('workspace instructions control not found');
  }
  return button;
}

describe.each(['desktop', 'mobile'])('%s workspace instructions control', (surface) => {
  it('opens instructions for the viewed session workspace', async () => {
    const onExit = vi.fn();
    let exitedBeforeOpen = false;
    const open = vi.spyOn(fileEditorStore, 'openWorkspaceInstructions').mockImplementation(async () => {
      exitedBeforeOpen = onExit.mock.calls.length > 0;
    });
    const button = await renderControl(surface, onExit);
    button.click();
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith('/workspace/ada'));
    if (surface === 'mobile') {
      expect(button.textContent).toContain('Workspace instructions');
      expect(exitedBeforeOpen).toBe(true);
    }
  });

  it.each(['disconnected', 'no workspace', 'restoring', 'pending'])('blocks editing while %s', async (state) => {
    const open = vi.spyOn(fileEditorStore, 'openWorkspaceInstructions').mockResolvedValue();
    const session = sessionRegistry.viewed!;
    if (state === 'disconnected') {
      connection.status = 'disconnected';
    }
    if (state === 'no workspace') {
      session.workspacePath = '';
    }
    if (state === 'restoring') {
      session.isRestoring = true;
    }
    if (state === 'pending') {
      session.sessionId = 'pending-1';
    }
    const button = await renderControl(surface);
    expect(button.disabled).toBe(true);
    button.click();
    await tick();
    expect(open).not.toHaveBeenCalled();
  });
});
