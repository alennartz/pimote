// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';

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
const { serverCapabilities } = await import('#lib/stores/server-capabilities.svelte.js');
const { newSessionDialog, startSessionInWorkspace } = await import('#lib/stores/new-session-dialog.svelte.js');

const defaultHarness = { id: 'built-in', label: 'Built-in Agent', default: true };
const registeredHarness = { id: 'registered-tool', label: 'Registered Tool' };
const claudeHarness = {
  id: 'claude',
  label: 'Claude',
  icon: 'claude',
  models: [{ provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
};

const alpha = { path: '/w/alpha' };

let destroy: (() => void) | null = null;

function render(workspacePath: string) {
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(NewSessionDialog, { target, props: { onClose: vi.fn(), workspacePath } });
  return () => unmount(component);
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
  serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, tagSnippets: [] });
  newSessionDialog.workspacePath = '';
});

afterEach(async () => {
  destroy?.();
  destroy = null;
  vi.mocked(connection.send).mockImplementation(async () => ({ id: '1', success: true, data: {} }));
  document.body.innerHTML = '';
  await drainBodyScrollLockCleanup();
});

describe('unified model and harness picker', () => {
  it('defaults to the default harness and sends the normal open command without overriding model', async () => {
    serverCapabilities.handleEvent({
      type: 'server_capabilities',
      voice: false,
      tagSnippets: [],
      harnesses: [registeredHarness, defaultHarness],
    });
    destroy = render(alpha.path);
    await tick();

    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Model"]');
    expect(trigger?.textContent?.trim()).toBe(defaultHarness.label);

    button('Start session').click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: alpha.path }));
  });

  it('picks a harness and model in one dropdown and passes harnessId, provider, and modelId on open_session', async () => {
    serverCapabilities.handleEvent({
      type: 'server_capabilities',
      voice: false,
      tagSnippets: [],
      harnesses: [defaultHarness, claudeHarness],
    });
    destroy = render(alpha.path);
    await tick();

    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Model"]')!;
    trigger.click();
    const findOption = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === 'Claude Opus 4.6');
    await vi.waitFor(() => expect(findOption()).toBeDefined());
    findOption()!.click();
    await tick();

    expect(trigger.textContent?.trim()).toBe('Claude · Claude Opus 4.6');

    button('Start session').click();
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith({
        type: 'open_session',
        workspacePath: alpha.path,
        harnessId: 'claude',
        provider: 'anthropic',
        modelId: 'claude-opus-4-6',
      }),
    );
  });

  it('offers no picker when the server lists only its default harness with no models', async () => {
    serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, tagSnippets: [], harnesses: [defaultHarness] });
    destroy = render(alpha.path);
    await tick();
    expect(document.querySelector('button[aria-label="Model"]')).toBeNull();

    button('Start session').click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: alpha.path }));
  });

  it('starts directly from a workspace unless the server offers multiple harnesses', async () => {
    serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, tagSnippets: [], harnesses: [defaultHarness] });
    await startSessionInWorkspace(alpha.path);
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: alpha.path });
    expect(newSessionDialog.workspacePath).toBe('');

    vi.mocked(connection.send).mockClear();
    serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, tagSnippets: [], harnesses: [defaultHarness, registeredHarness] });
    await startSessionInWorkspace(alpha.path);
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
    expect(newSessionDialog.workspacePath).toBe(alpha.path);
  });
});
