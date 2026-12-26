// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { flushSync } from 'svelte';
import type { PimoteAgentMessage } from '@pimote/shared';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';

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

const { default: MessageList } = await import('./MessageList.svelte');

globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

let component: ReturnType<typeof mount> | undefined;
let target: HTMLDivElement;
let container: HTMLElement;
let inner: HTMLElement;
beforeEach(async () => {
  sessionRegistry.addSession('s1', '/workspace/project', 'project');
  sessionRegistry.switchTo('s1');
  const session = sessionRegistry.viewed!;
  session.messages = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }];
  session.messageKeys = ['m1'];
  target = document.createElement('div');
  document.body.append(target);
  component = mount(MessageList, { target });
  container = target.querySelector<HTMLElement>('.message-list')!;
  inner = target.querySelector<HTMLElement>('.message-list-inner')!;
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  vi.unstubAllGlobals();
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  document.body.replaceChildren();
});

function settle() {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe('MessageList streaming menus', () => {
  it('waits for tool results and stable history before allowing a fork', () => {
    const session = sessionRegistry.viewed!;
    session.isStreaming = true;
    session.messages = [{ role: 'assistant', entryId: 'call', content: [{ type: 'tool_call', toolCallId: 't1', toolName: 'read', args: {} }] }];
    session.messageKeys = ['m1'];
    flushSync();
    target.querySelector<HTMLButtonElement>('button[aria-label="Assistant message actions"]')!.click();
    flushSync();
    const fork = target.querySelector<HTMLButtonElement>('button[aria-label="Fork from this message"]')!;
    expect(fork.disabled).toBe(true);
    session.toolExecutions.t1 = { name: 'read', status: 'completed', args: {}, partialResult: '', result: 'Read.' };
    flushSync();
    expect(fork.disabled).toBe(false);
    session.isCompacting = true;
    flushSync();
    expect(fork.disabled).toBe(true);
    session.isCompacting = false;
    session.isNavigatingTree = true;
    flushSync();
    expect(fork.disabled).toBe(true);
  });

  it.each([true, false])('keeps finalized message menus open while streaming, pinned=%s', async (pinned) => {
    const session = sessionRegistry.viewed!;
    session.messages = [
      { role: 'user', entryId: 'u1', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', entryId: 'a1', content: [{ type: 'text', text: 'finished answer' }] },
    ];
    session.messageKeys = ['m1', 'm2'];
    session.isStreaming = true;
    session.streamingKey = 'm3';
    session.streamingMessage = { role: 'assistant', content: [{ type: 'text', text: 'live' }] };
    flushSync();
    await settle();
    container.scrollTop = pinned ? 0 : -200;
    container.dispatchEvent(new Event('scroll'));
    flushSync();

    for (const selector of ['.user-icon', '[aria-label="Assistant message actions"]']) {
      const icon = target.querySelector<HTMLButtonElement>(`button${selector}`)!;
      const message = icon.closest('.message')!;
      icon.click();
      flushSync();
      expect(message.querySelector('[role="menu"]')).not.toBeNull();
      expect(message.querySelector<HTMLButtonElement>('button[aria-label="Fork from this message"]')?.disabled).toBe(false);
      for (const action of ['Redo from here', 'Rewind with compaction']) {
        expect(message.querySelector<HTMLButtonElement>(`button[aria-label="${action}"]`)?.disabled).toBe(true);
      }
      for (let i = 0; i < 30; i++) {
        session.streamingMessage.content[0].text += ' delta';
        flushSync();
        await settle();
        expect(message.querySelector('[role="menu"]')).not.toBeNull();
      }
      icon.click();
      flushSync();
    }
  });
});

describe('MessageList reasoning bodies', () => {
  it('keeps an open reasoning body across the streaming handoff', async () => {
    sessionRegistry.handleEvent({ type: 'message_start', sessionId: 's1', cursor: 1, role: 'assistant' });
    sessionRegistry.handleEvent({ type: 'message_update', sessionId: 's1', cursor: 2, subtype: 'start', contentIndex: 0, content: { type: 'thinking', text: '' } });
    sessionRegistry.handleEvent({ type: 'message_update', sessionId: 's1', cursor: 3, subtype: 'delta', contentIndex: 0, content: { type: 'text', text: 'weighing the options' } });
    flushSync();
    await tick();

    expect(target.querySelector('.thinking-content')).not.toBeNull();

    sessionRegistry.handleEvent({
      type: 'message_end',
      sessionId: 's1',
      cursor: 4,
      message: { role: 'assistant', content: [{ type: 'thinking', text: 'weighing the options' }] },
    });
    flushSync();
    await tick();

    expect(target.querySelector('.thinking-content')).not.toBeNull();
  });

  it('keeps the TextBlock DOM element mounted across the streaming -> message_end handoff', async () => {
    sessionRegistry.handleEvent({ type: 'message_start', sessionId: 's1', cursor: 1, role: 'assistant' });
    sessionRegistry.handleEvent({ type: 'message_update', sessionId: 's1', cursor: 2, subtype: 'start', contentIndex: 0, content: { type: 'text', text: '' } });
    sessionRegistry.handleEvent({ type: 'message_update', sessionId: 's1', cursor: 3, subtype: 'delta', contentIndex: 0, content: { type: 'text', text: 'Hello streamed world' } });
    flushSync();
    await tick();

    const textBlockEl = target.querySelector('.text-block');
    expect(textBlockEl).not.toBeNull();
    expect(textBlockEl?.textContent).toContain('Hello streamed');

    sessionRegistry.handleEvent({
      type: 'message_end',
      sessionId: 's1',
      cursor: 4,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Hello streamed world' }] },
    });
    flushSync();
    await tick();

    expect(target.querySelector('.text-block')).toBe(textBlockEl);
    expect(textBlockEl?.textContent).toContain('Hello streamed world');
  });

  it('keeps the compaction dialog mounted after closing the row menu when triggered', async () => {
    const session = sessionRegistry.viewed!;
    session.messages = [{ role: 'user', entryId: 'u1', content: [{ type: 'text', text: 'hello' }] }];
    session.messageKeys = ['m1'];
    flushSync();
    await tick();

    // Closed rows do not mount dormant MessageActionMenu / Dialog nodes.
    expect(target.querySelector('.message-action-menu')).toBeNull();
    expect(document.querySelector('.compaction-dialog')).toBeNull();

    target.querySelector<HTMLButtonElement>('button.user-icon')!.click();
    flushSync();
    await tick();

    target.querySelector<HTMLButtonElement>('button[aria-label="Rewind with compaction"]')!.click();
    flushSync();
    await tick();

    // Menu closes, compaction dialog opens and stays mounted.
    expect(target.querySelector('.message-action-menu')).toBeNull();
    expect(document.querySelector('textarea[aria-label="Compaction prompt"]')).not.toBeNull();
  });
});

describe('MessageList turn token usage', () => {
  const reply: PimoteAgentMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: 'Final reply' }],
    turnTokenUsage: { input: 137, output: 14, total: 151 },
  };
  const turnDisclosure = 'button[aria-label^="Turn: 151 tokens"][aria-label*="Show token breakdown"]';

  it('discloses a live turn meter once the harness advertises usage', async () => {
    sessionRegistry.viewed!.features = [];
    sessionRegistry.handleEvent({ type: 'message_start', sessionId: 's1', cursor: 1, role: 'assistant' });
    sessionRegistry.handleEvent({ type: 'message_end', sessionId: 's1', cursor: 2, message: reply });
    await tick();
    expect(target.textContent).toContain('Final reply');
    expect(target.querySelector(turnDisclosure)).toBeNull();

    sessionRegistry.handleEvent({
      type: 'session_settings_changed',
      sessionId: 's1',
      features: ['usage'],
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      autoCompactionEnabled: false,
    });
    await tick();
    const trigger = target.querySelector<HTMLButtonElement>(turnDisclosure);
    expect(trigger?.textContent?.trim()).toBe('151 tok');
    trigger?.click();
    await tick();
    await tick();

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Turn token usage');
    expect(dialog?.textContent).toContain('137 tok');
    expect(dialog?.textContent).not.toMatch(/Cost|[$¢]/);
  });

  it('restores the meter on the final reply without adding it to earlier rows', async () => {
    sessionRegistry.handleEvent({
      type: 'full_resync',
      sessionId: 's1',
      state: {
        sessionId: 's1',
        sessionFile: undefined,
        features: ['usage'],
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: 2,
      },
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Earlier reply' }] }, reply],
    });
    await tick();
    expect(target.textContent).toContain('Earlier reply');
    expect(target.textContent).toContain('Final reply');
    expect(target.querySelectorAll(turnDisclosure)).toHaveLength(1);
  });
});

describe('MessageList transcript preservation', () => {
  it('keeps the previous answer visible after a presented row changes and the next user echo', () => {
    sessionRegistry.addSession('s1', '/workspace/project', 'project');
    sessionRegistry.handleEvent({ type: 'message_start', sessionId: 's1', cursor: 1, role: 'user' });
    sessionRegistry.handleEvent({ type: 'message_end', sessionId: 's1', cursor: 2, message: { role: 'user', content: [{ type: 'text', text: 'Initial question.' }] } });
    sessionRegistry.handleEvent({ type: 'message_start', sessionId: 's1', cursor: 3, role: 'assistant' });
    sessionRegistry.handleEvent({
      type: 'message_end',
      sessionId: 's1',
      cursor: 4,
      message: { role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'send-call', toolName: 'send' }] },
    });
    sessionRegistry.handleEvent({
      type: 'presentation_update',
      sessionId: 's1',
      toolCallId: 'send-call',
      presentation: {
        kind: 'send',
        state: 'active',
        path: [],
        data: { operation: 'send', parameters: { to: 'worker', message: 'Check the result.', expectResponse: false }, result: { phase: 'sending' } },
      },
    });
    const answer = 'The previous answer must remain readable.';
    sessionRegistry.handleEvent({ type: 'message_start', sessionId: 's1', cursor: 5, role: 'assistant' });
    sessionRegistry.handleEvent({ type: 'message_end', sessionId: 's1', cursor: 6, message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
    flushSync();
    expect(inner.textContent).toContain(answer);

    const prompt = 'The next question.';
    sessionRegistry.addOptimisticUserMessage('s1', prompt, 'prompt-1');
    flushSync();
    expect(inner.textContent).toContain(answer);
    sessionRegistry.handleEvent({ type: 'message_start', sessionId: 's1', cursor: 7, role: 'user', clientMessageId: 'prompt-1' });
    sessionRegistry.handleEvent({
      type: 'message_end',
      sessionId: 's1',
      cursor: 8,
      message: { role: 'user', content: [{ type: 'text', text: prompt }] },
      clientMessageId: 'prompt-1',
    });
    flushSync();

    expect(inner.textContent).toContain(answer);
    expect([...inner.querySelectorAll('.user-message')].filter((row) => row.textContent?.includes(prompt))).toHaveLength(1);
  });
});

describe('MessageList jump to latest', () => {
  it('offers a return from history without moving the reader as messages arrive', async () => {
    container.scrollTop = -200;
    container.dispatchEvent(new Event('scroll'));
    const session = sessionRegistry.viewed!;
    session.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'New reply' }] });
    await tick();
    expect(container.scrollTop).toBe(-200);
    target.querySelector<HTMLButtonElement>('button[aria-label="Jump to latest"]')!.click();
    await tick();
    expect(container.scrollTop).toBe(0);
    expect(target.querySelector('button[aria-label="Jump to latest"]')).toBeNull();
  });
});

describe('MessageList hidden messages', () => {
  it('renders no row for a display:false message, saved or streaming', async () => {
    const session = sessionRegistry.viewed!;
    session.messages = [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'custom', customType: 'session-resumed', display: false, content: [{ type: 'text', text: '[session resumed]' }] } as never,
    ];
    session.messageKeys = ['m1', 'm2'];
    session.isStreaming = true;
    session.streamingKey = 'm3';
    session.streamingMessage = {
      role: 'custom',
      customType: 'session-resumed',
      display: false,
      content: [{ type: 'text', text: '[session resumed]' }],
    } as never;
    flushSync();
    await settle();

    const text = target.textContent ?? '';
    expect(text).not.toContain('[session resumed]');
    expect(text).not.toContain('session-resumed');
  });

  it('keeps the streaming indicator while the in-flight message is hidden', async () => {
    const session = sessionRegistry.viewed!;
    session.isStreaming = true;
    session.streamingKey = 'm2';
    session.streamingMessage = {
      role: 'custom',
      customType: 'session-resumed',
      display: false,
      content: [{ type: 'text', text: '[session resumed]' }],
    } as never;
    flushSync();
    await settle();

    expect(target.querySelector('.streaming-indicator-row')).not.toBeNull();
    expect(target.textContent).not.toContain('[session resumed]');
  });

  it('still renders a custom message whose display is true', async () => {
    const session = sessionRegistry.viewed!;
    session.messages = [{ role: 'custom', customType: 'agent-complete', display: true, content: [{ type: 'text', text: 'worker finished' }] } as never];
    session.messageKeys = ['m1'];
    flushSync();
    await settle();

    expect(target.textContent).toContain('worker finished');
  });
});

describe('MessageList harness switch and handoff banner', () => {
  it('renders harnessSwitch labels inside collapsible compactionSummary chips', async () => {
    const session = sessionRegistry.viewed!;
    session.messages = [
      {
        role: 'compactionSummary',
        content: [{ type: 'text', text: 'Switched summary body' }],
        harnessSwitch: {
          fromHarnessId: 'pi',
          toHarnessId: 'claude',
          toHarnessLabel: 'Claude',
          toModel: 'Claude Opus 4.6',
        },
      },
      {
        role: 'compactionSummary',
        content: [{ type: 'text', text: 'Fresh session body' }],
        harnessSwitch: {
          fromHarnessId: 'claude',
          toHarnessId: 'claude',
          toHarnessLabel: 'Claude',
          freshSessionOnly: true,
        },
      },
    ];
    session.messageKeys = ['c1', 'c2'];
    flushSync();
    await settle();

    const chips = [...target.querySelectorAll<HTMLButtonElement>('.system-chip-header')];
    expect(chips).toHaveLength(2);
    expect(chips[0].textContent?.replaceAll(/\s+/g, ' ').trim()).toBe('switched to Claude · Claude Opus 4.6 · context compacted');
    expect(chips[1].textContent?.replaceAll(/\s+/g, ' ').trim()).toBe('fresh Claude session · context compacted');

    chips[0].click();
    flushSync();
    expect(target.textContent).toContain('Switched summary body');
  });

  it('renders the handoff origin banner and opens the source conversation', async () => {
    sessionRegistry.addSession('source-1', '/workspace/project', 'project');
    const session = sessionRegistry.sessions['s1'];
    session.handedOffFrom = { sessionId: 'source-1', title: 'Initial design' };
    flushSync();
    await settle();

    const banner = target.querySelector('.handoff-banner');
    expect(banner?.textContent).toContain('Handed off from "Initial design"');
    const openBtn = banner?.querySelector<HTMLButtonElement>('button');
    expect(openBtn?.textContent?.trim()).toBe('Open source');
    openBtn!.click();
    flushSync();
    expect(sessionRegistry.viewedSessionId).toBe('source-1');
  });

  it('uses fallback label when handedOffFrom has no title', async () => {
    const session = sessionRegistry.viewed!;
    session.handedOffFrom = { sessionId: 'source-2' };
    flushSync();
    await settle();

    expect(target.querySelector('.handoff-banner')?.textContent).toContain('Handed off from "previous conversation"');
  });
});
