/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { appsStore } from '#lib/stores/apps-store.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import Dashboard from './Dashboard.svelte';

let destroy: (() => Promise<void>) | undefined;

async function renderDashboard(): Promise<HTMLDivElement> {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(Dashboard, { target });
  destroy = () => unmount(component);
  await tick();
  return target;
}

afterEach(async () => {
  await destroy?.();
  destroy = undefined;
  appsStore.reset();
  for (const sessionId of Object.keys(sessionRegistry.sessions)) {
    sessionRegistry.removeSession(sessionId);
    connection.removeSubscribedSession(sessionId);
  }
  sessionRegistry.applyUserSessionFacts({ order: [], selectedSessionId: null, orderVersion: 0 });
  connection.ready = false;
  connection.freshProfile = false;
  connection.managerRoot = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('Dashboard Manager', () => {
  it('invites a fresh profile to get started without filling the search box', async () => {
    connection.ready = true;
    connection.managerRoot = '/w/manager';
    connection.freshProfile = true;
    const target = await renderDashboard();
    const search = target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Search or ask Manager"]')!;
    expect(search.placeholder).toContain('how to get started');
    expect(search.value).toBe('');

    connection.freshProfile = false;
    await tick();
    expect(search.placeholder).toBe('Search or ask Manager…');
  });
  it.each(['server rejection', 'transport error'])('keeps the draft after a %s and retries in the opened Manager session', async (failure) => {
    const managerRoot = '/w/manager';
    const sessionId = `manager-${failure.replace(' ', '-')}`;
    connection.ready = true;
    connection.managerRoot = managerRoot;
    let failed = false;
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'open_session') {
        return { id: 'open', success: true, data: { sessionId, workspacePath: managerRoot } };
      }
      if (command.type === 'submit_chat_message' && !failed) {
        failed = true;
        if (failure === 'transport error') {
          throw new Error('Connection lost');
        }
        return { id: 'rejected', success: false, error: 'Message rejected' };
      }
      return { id: 'ack', success: true, data: {} };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const target = await renderDashboard();
    const draft = target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Search or ask Manager"]')!;
    draft.value = '  Check release notes  ';
    draft.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    const sendButton = () => target.querySelector<HTMLButtonElement>('button[aria-label="Ask Manager"]');
    const chatCommand = { type: 'submit_chat_message', sessionId, message: 'Check release notes', delivery: 'steer' };
    sendButton()!.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining(chatCommand)));
    await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
    expect(send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: managerRoot });
    expect(sessionRegistry.viewedSessionId).toBe(sessionId);
    expect(draft.value).toBe('  Check release notes  ');

    send.mockClear();
    sendButton()!.click();
    await vi.waitFor(() => expect(draft.value).toBe(''));
    expect(send).toHaveBeenCalledWith(expect.objectContaining(chatCommand));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
  });
});

describe('Dashboard Apps cleanup warning', () => {
  it('warns while disabled routes are pending and removes the warning after cleanup', async () => {
    serverCapabilities.handleEvent({ type: 'server_capabilities', apps: false, voice: false, tagSnippets: [] });
    appsStore.handleEvent({
      type: 'apps_changed',
      apps: [{ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4173', url: 'https://demo.example.com', createdAt: '2026-06-01', updatedAt: '2026-06-01' }],
      sync: { status: 'error', error: 'Caddy offline' },
    });
    const target = await renderDashboard();

    expect(target.querySelector('[role="alert"]')?.textContent).toMatch(/disabled.*routes.*reachable/is);
    expect(target.querySelector('a[href="https://demo.example.com"]')).toBeNull();
    expect(target.textContent).not.toMatch(/add app|resync/i);

    serverCapabilities.handleEvent({ type: 'server_capabilities', apps: true, voice: false, tagSnippets: [] });
    await tick();
    expect(target.querySelector('[role="alert"]')).toBeNull();
    const apps = target.querySelector<HTMLButtonElement>('button[aria-label="Apps"]');
    expect(apps).not.toBeNull();
    apps!.click();
    await vi.waitFor(() => expect(document.querySelector('a[href="https://demo.example.com"]')).not.toBeNull());

    serverCapabilities.handleEvent({ type: 'server_capabilities', apps: false, voice: false, tagSnippets: [] });
    appsStore.handleEvent({ type: 'apps_changed', apps: [], sync: { status: 'synced' } });
    await tick();
    expect(target.querySelector('[role="alert"]')).toBeNull();
  });
});
