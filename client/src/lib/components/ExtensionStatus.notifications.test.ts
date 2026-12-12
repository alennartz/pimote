// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { PimoteEvent } from '@pimote/shared';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { cssColor, renderedColor, tokenElement } from '../../test/rendering-fixtures.js';

// Listeners registered on the (mocked) connection store, so tests can
// dispatch server events into the component under test.
const { eventListeners, unavailableListeners } = vi.hoisted(() => ({
  eventListeners: new Set<(event: unknown) => void>(),
  unavailableListeners: new Set<(sessionId: string) => void>(),
}));

vi.mock('#lib/stores/connection.svelte.js', () => {
  const base = {
    status: 'connected',
    onEvent: (listener: (event: unknown) => void) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onSessionUnavailable: (listener: (sessionId: string) => void) => {
      unavailableListeners.add(listener);
      return () => unavailableListeners.delete(listener);
    },
  };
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

const { default: ExtensionStatus } = await import('./ExtensionStatus.svelte');

const ROOT = 'root-session';
const BACKGROUND = 'background-session';
const CHILD_PATH = ['worker'];

function childSnapshot(): PimoteEvent {
  return {
    type: 'subagent_view_snapshot',
    sessionId: ROOT,
    childSessionId: 'child-session',
    path: CHILD_PATH,
    incarnation: 'inc-1',
    viewCursor: 1,
    state: {
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      sessionFile: undefined,
      sessionId: 'child-session',
      autoCompactionEnabled: true,
      messageCount: 0,
    },
    messages: [],
  } as unknown as PimoteEvent;
}

let destroy: (() => void) | null = null;

function render(): void {
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(ExtensionStatus, { target });
  flushSync();
  destroy = () => unmount(component);
}

function dispatch(event: Record<string, unknown>): void {
  for (const listener of eventListeners) {
    listener(event);
  }
}

function notify(sessionId: string, message: string): void {
  dispatch({ type: 'extension_ui_request', sessionId, requestId: `req-${message}`, method: 'notify', message, notifyType: 'info' });
}

function setStatus(sessionId: string, text: string): void {
  dispatch({ type: 'extension_ui_request', sessionId, requestId: `status-${text}`, method: 'setStatus', key: 'build', text });
}

beforeEach(() => {
  sessionRegistry.addSession(ROOT, '/workspace/project', 'project');
});

afterEach(() => {
  destroy?.();
  destroy = null;
  sessionRegistry.selectSubagentView(ROOT, null);
  sessionRegistry.removeSession(ROOT);
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  document.body.replaceChildren();
});

describe('extension notify banners are scoped to their session', () => {
  it('shows a notification only while its session is viewed', () => {
    sessionRegistry.switchTo(ROOT);
    render();

    notify(BACKGROUND, 'Background ping');
    flushSync();
    expect(document.body.textContent).not.toContain('Background ping');

    notify(ROOT, 'Foreground ping');
    flushSync();
    expect(document.body.textContent).toContain('Foreground ping');
  });

  it('shows nothing when no session is viewed', () => {
    render();

    notify(BACKGROUND, 'Background ping');
    flushSync();
    expect(document.body.textContent).not.toContain('Background ping');
  });

  it('drops pending notifications when their session closes', () => {
    sessionRegistry.switchTo(ROOT);
    render();

    notify(ROOT, 'Foreground ping');
    flushSync();
    expect(document.body.textContent).toContain('Foreground ping');

    dispatch({ type: 'session_closed', sessionId: ROOT });
    flushSync();
    expect(document.body.textContent).not.toContain('Foreground ping');
  });

  it('hides a parent notification while a subagent child surface is viewed', () => {
    sessionRegistry.switchTo(ROOT);
    sessionRegistry.handleEvent(childSnapshot());
    sessionRegistry.selectSubagentView(ROOT, CHILD_PATH);
    render();

    notify(ROOT, 'Parent ping');
    flushSync();
    expect(document.body.textContent).not.toContain('Parent ping');

    sessionRegistry.selectSubagentView(ROOT, null);
    flushSync();
    expect(document.body.textContent).toContain('Parent ping');
  });

  it('renders ANSI styles in status text without interpreting input as HTML', () => {
    sessionRegistry.switchTo(ROOT);
    render();

    setStatus(ROOT, '\u001b[31mred\u001b[0m <img src=x onerror=alert(1)>');
    flushSync();
    expect(renderedColor(tokenElement(document.body, 'red'))).toBe(cssColor('#aa0000'));
    expect(document.body.textContent).toContain('red <img src=x onerror=alert(1)>');
    expect(document.body.querySelector('img')).toBeNull();

    setStatus(ROOT, '\u001b[32mgreen\u001b[0m <svg onload=alert(1)>');
    flushSync();
    expect(renderedColor(tokenElement(document.body, 'green'))).toBe(cssColor('#00aa00'));
    expect(document.body.textContent).toContain('green <svg onload=alert(1)>');
    expect(document.body.querySelector('svg[onload]')).toBeNull();
  });

  it('hides a parent status entry while a subagent child surface is viewed', () => {
    sessionRegistry.switchTo(ROOT);
    sessionRegistry.handleEvent(childSnapshot());
    sessionRegistry.selectSubagentView(ROOT, CHILD_PATH);
    render();

    setStatus(ROOT, 'Parent status');
    flushSync();
    expect(document.body.textContent).not.toContain('Parent status');

    sessionRegistry.selectSubagentView(ROOT, null);
    flushSync();
    expect(document.body.textContent).toContain('Parent status');
  });

  it('drops statuses and notifications when a session is replaced or becomes unavailable', () => {
    sessionRegistry.switchTo(ROOT);
    render();

    setStatus(ROOT, 'Status before replace');
    notify(ROOT, 'Notice before replace');
    flushSync();
    expect(document.body.textContent).toContain('Status before replace');
    expect(document.body.textContent).toContain('Notice before replace');

    dispatch({ type: 'session_replaced', oldSessionId: ROOT, newSessionId: 'replacement-session' });
    flushSync();
    expect(document.body.textContent).not.toContain('Status before replace');
    expect(document.body.textContent).not.toContain('Notice before replace');

    // sessionRegistry switched the viewed session to 'replacement-session' on session_replaced.
    const activeId = sessionRegistry.viewedSessionId ?? ROOT;
    setStatus(activeId, 'Status before unavailable');
    notify(activeId, 'Notice before unavailable');
    flushSync();
    expect(document.body.textContent).toContain('Status before unavailable');
    expect(document.body.textContent).toContain('Notice before unavailable');

    for (const listener of unavailableListeners) {
      listener(activeId);
    }
    flushSync();
    expect(document.body.textContent).not.toContain('Status before unavailable');
    expect(document.body.textContent).not.toContain('Notice before unavailable');
  });
});
