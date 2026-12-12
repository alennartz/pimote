// @vitest-environment jsdom
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { StubResizeObserver } from '../../test/dom-fixtures.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import ActiveSessionBar from './ActiveSessionBar.svelte';

vi.stubGlobal('ResizeObserver', StubResizeObserver);
vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));

let component: ReturnType<typeof mount> | undefined;

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  for (const sessionId of Object.keys(sessionRegistry.sessions)) {
    sessionRegistry.removeSession(sessionId);
    connection.removeSubscribedSession(sessionId);
  }
  sessionRegistry.applyUserSessionFacts({ order: [], selectedSessionId: null, orderVersion: 0 });
  document.body.replaceChildren();
  vi.restoreAllMocks();
  await drainBodyScrollLockCleanup();
});

afterAll(() => vi.unstubAllGlobals());

describe('session bar New action', () => {
  it('opens a new session in the viewed session workspace without closing the existing session', async () => {
    sessionRegistry.addSession('alpha', '/w/alpha', 'alpha');
    sessionRegistry.addSession('beta', '/w/beta', 'beta');
    sessionRegistry.switchTo('beta');
    const openSessions = new Set(['alpha', 'beta']);
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'open_session') {
        openSessions.add('new-beta');
        return { id: 'open', success: true, data: { sessionId: 'new-beta', workspacePath: '/w/beta' } };
      }
      if ((command.type === 'detach_session' || command.type === 'close_session' || command.type === 'delete_session') && command.sessionId) {
        openSessions.delete(command.sessionId);
      }
      if (command.type === 'archive_session' && command.archived) {
        for (const sessionId of command.sessionIds) {
          openSessions.delete(sessionId);
        }
      }
      return { id: 'ack', success: true, data: {} };
    });
    const target = document.createElement('div');
    document.body.append(target);
    component = mount(ActiveSessionBar, { target });
    await tick();

    const newButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === 'New');
    expect(newButton).toBeDefined();
    newButton!.click();

    await vi.waitFor(() => expect(sessionRegistry.viewedSessionId).toBe('new-beta'));
    expect(send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/w/beta' });
    expect(openSessions.has('beta')).toBe(true);
    expect(sessionRegistry.sessions.beta).toBeDefined();
    expect(sessionRegistry.viewed?.workspacePath).toBe('/w/beta');
  });
});
