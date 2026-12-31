// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';

vi.mock('#lib/stores/connection.svelte.js', () => ({
  connection: new Proxy(
    { status: 'connected', managerRoot: null, send: vi.fn(async () => ({ success: true, data: {} })) },
    {
      get(target, property) {
        return property in target ? target[property as keyof typeof target] : vi.fn();
      },
    },
  ),
}));

const { default: MessageList } = await import('./MessageList.svelte');
let component: ReturnType<typeof mount> | undefined;

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it('bounds streaming transcript geometry work to one refresh per display frame', async () => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const paint = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) {
      callback(16);
    }
    flushSync();
  };
  const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      targets = new Set<Element>();
      constructor(public callback: ResizeObserverCallback) {
        observers.push(this);
      }
      observe(target: Element) {
        this.targets.add(target);
      }
      unobserve(target: Element) {
        this.targets.delete(target);
      }
      disconnect() {
        this.targets.clear();
      }
    },
  );
  conversationRegistry.addConversation('s1', '/workspace/project', 'project');
  conversationRegistry.switchTo('s1');
  const conversation = conversationRegistry.viewed!;
  conversation.messages = Array.from({ length: 100 }, (_, index) => ({
    role: index >= 50 && index % 10 === 0 ? ('user' as const) : ('assistant' as const),
    entryId: `entry-${index}`,
    content: [{ type: 'text' as const, text: `message ${index}` }],
  }));
  conversation.messageKeys = conversation.messages.map((_, index) => `m${index}`);
  conversation.isStreaming = true;
  conversation.streamingKey = 'stream';
  conversation.streamingMessage = { role: 'assistant', content: [{ type: 'text', text: 'answer' }] };
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(MessageList, { target });
  flushSync();
  const settle = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  await settle();
  paint();
  const rows = [...target.querySelectorAll<HTMLElement>('.transcript-row')];
  let measurements = 0;
  let firstVisibleRow = 0;
  for (const [index, row] of rows.entries()) {
    row.getBoundingClientRect = () => {
      measurements++;
      return { bottom: index < firstVisibleRow ? -100 : 100 } as DOMRect;
    };
  }
  const container = target.querySelector<HTMLElement>('.message-list')!;
  container.dispatchEvent(new Event('scroll'));
  paint();
  expect(target.querySelector('.sticky-preview')).toBeNull();

  measurements = 0;
  firstVisibleRow = 50;
  for (const observer of observers) {
    if (observer.targets.has(rows.at(-1)!)) {
      observer.callback([{ target: rows.at(-1)! } as unknown as ResizeObserverEntry], observer as unknown as ResizeObserver);
    }
  }
  paint();
  expect(target.querySelector('.sticky-preview')?.textContent).toContain('message 90');

  measurements = 0;
  for (let delta = 0; delta < 20; delta++) {
    conversation.streamingMessage.content[0].text += '.';
    flushSync();
    for (const observer of observers) {
      if (observer.targets.has(rows.at(-1)!)) {
        observer.callback([], observer as unknown as ResizeObserver);
      }
    }
    container.dispatchEvent(new Event('scroll'));
    await settle();
  }
  paint();
  // Sticky navigation only needs user-row geometry, even after many layout notifications.
  const userRows = conversation.messages.filter((message) => message.role === 'user').length;
  expect(measurements).toBeLessThanOrEqual(userRows);
  // The preview names the last user row above the fold, among the rows the
  // transcript mounts. The mounted set is the tail window, so read the expected
  // label from the rows rather than from the conversation length.
  const mountedPositions = new Map(rows.map((row, position) => [Number(row.dataset.messageKey?.slice(1)), position]));
  const stickyLabelFor = (fold: number) =>
    [...mountedPositions.keys()]
      .filter((index) => index % 10 === 0 && mountedPositions.get(index)! < fold)
      .sort((a, b) => mountedPositions.get(a)! - mountedPositions.get(b)!)
      .at(-1);
  expect(target.querySelector('.sticky-preview')?.textContent).toContain(`message ${stickyLabelFor(50)}`);
  firstVisibleRow = 30;
  container.dispatchEvent(new Event('scroll'));
  paint();
  expect(target.querySelector('.sticky-preview')?.textContent).toContain(`message ${stickyLabelFor(30)}`);
});
