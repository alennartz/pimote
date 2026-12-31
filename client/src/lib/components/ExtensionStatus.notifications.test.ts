// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { PimoteEvent } from '@pimote/shared';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { cssColor, renderedColor, tokenElement } from '../../test/rendering-fixtures.js';

// Listeners registered on the (mocked) connection store, so tests can
// dispatch server events into the component under test.
const { eventListeners, unavailableListeners } = vi.hoisted(() => ({
  eventListeners: new Set<(event: unknown) => void>(),
  unavailableListeners: new Set<(conversationId: string) => void>(),
}));

vi.mock('#lib/stores/connection.svelte.js', () => {
  const base = {
    status: 'connected',
    onEvent: (listener: (event: unknown) => void) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onConversationUnavailable: (listener: (conversationId: string) => void) => {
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

const ROOT = 'root-conversation';
const BACKGROUND = 'background-conversation';
const CHILD_PATH = ['worker'];

function childSnapshot(): PimoteEvent {
  return {
    type: 'subagent_view_snapshot',
    conversationId: ROOT,
    childConversationId: 'child-conversation',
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
      conversationId: 'child-conversation',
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

function notify(conversationId: string, message: string): void {
  dispatch({ type: 'extension_ui_request', conversationId, requestId: `req-${message}`, method: 'notify', message, notifyType: 'info' });
}

function setStatus(conversationId: string, text: string): void {
  dispatch({ type: 'extension_ui_request', conversationId, requestId: `status-${text}`, method: 'setStatus', key: 'build', text });
}

beforeEach(() => {
  conversationRegistry.addConversation(ROOT, '/workspace/project', 'project');
});

afterEach(() => {
  destroy?.();
  destroy = null;
  conversationRegistry.selectSubagentView(ROOT, null);
  conversationRegistry.removeConversation(ROOT);
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  document.body.replaceChildren();
});

describe('extension notify banners are scoped to their conversation', () => {
  it('shows a notification only while its conversation is viewed', () => {
    conversationRegistry.switchTo(ROOT);
    render();

    notify(BACKGROUND, 'Background ping');
    flushSync();
    expect(document.body.textContent).not.toContain('Background ping');

    notify(ROOT, 'Foreground ping');
    flushSync();
    expect(document.body.textContent).toContain('Foreground ping');
  });

  it('shows nothing when no conversation is viewed', () => {
    render();

    notify(BACKGROUND, 'Background ping');
    flushSync();
    expect(document.body.textContent).not.toContain('Background ping');
  });

  it('drops pending notifications when their conversation closes', () => {
    conversationRegistry.switchTo(ROOT);
    render();

    notify(ROOT, 'Foreground ping');
    flushSync();
    expect(document.body.textContent).toContain('Foreground ping');

    dispatch({ type: 'conversation_closed', conversationId: ROOT });
    flushSync();
    expect(document.body.textContent).not.toContain('Foreground ping');
  });

  it('hides a parent notification while a subagent child surface is viewed', () => {
    conversationRegistry.switchTo(ROOT);
    conversationRegistry.handleEvent(childSnapshot());
    conversationRegistry.selectSubagentView(ROOT, CHILD_PATH);
    render();

    notify(ROOT, 'Parent ping');
    flushSync();
    expect(document.body.textContent).not.toContain('Parent ping');

    conversationRegistry.selectSubagentView(ROOT, null);
    flushSync();
    expect(document.body.textContent).toContain('Parent ping');
  });

  it('renders ANSI styles in status text without interpreting input as HTML', () => {
    conversationRegistry.switchTo(ROOT);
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
    conversationRegistry.switchTo(ROOT);
    conversationRegistry.handleEvent(childSnapshot());
    conversationRegistry.selectSubagentView(ROOT, CHILD_PATH);
    render();

    setStatus(ROOT, 'Parent status');
    flushSync();
    expect(document.body.textContent).not.toContain('Parent status');

    conversationRegistry.selectSubagentView(ROOT, null);
    flushSync();
    expect(document.body.textContent).toContain('Parent status');
  });

  it('drops statuses and notifications when a conversation is replaced or becomes unavailable', () => {
    conversationRegistry.switchTo(ROOT);
    render();

    setStatus(ROOT, 'Status before replace');
    notify(ROOT, 'Notice before replace');
    flushSync();
    expect(document.body.textContent).toContain('Status before replace');
    expect(document.body.textContent).toContain('Notice before replace');

    dispatch({ type: 'conversation_replaced', oldConversationId: ROOT, newConversationId: 'replacement-conversation' });
    flushSync();
    expect(document.body.textContent).not.toContain('Status before replace');
    expect(document.body.textContent).not.toContain('Notice before replace');

    // conversationRegistry switched the viewed conversation to 'replacement-conversation' on conversation_replaced.
    const activeId = conversationRegistry.viewedConversationId ?? ROOT;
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
