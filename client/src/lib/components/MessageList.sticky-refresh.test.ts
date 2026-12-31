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

class TestResizeObserver {
  static instances: Array<TestResizeObserver> = [];
  targets = new Set<Element>();

  constructor(public callback: ResizeObserverCallback) {
    TestResizeObserver.instances.push(this);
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
}

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  TestResizeObserver.instances = [];
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it('refreshes the sticky target after a pinned stream moves the viewport', async () => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
  const paint = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) {
      callback(16);
    }
    flushSync();
  };
  const settle = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

  conversationRegistry.addConversation('s1', '/workspace/project', 'project');
  conversationRegistry.switchTo('s1');
  const conversation = conversationRegistry.viewed!;
  conversation.messages = Array.from({ length: 100 }, (_, index) => ({
    role: index === 50 || index === 91 ? ('user' as const) : ('assistant' as const),
    entryId: `entry-${index}`,
    content: [{ type: 'text' as const, text: `message ${index}` }],
  }));
  conversation.messageKeys = conversation.messages.map((_, index) => `m${index}`);
  conversation.isStreaming = true;
  conversation.streamingKey = 'stream';
  conversation.streamingMessage = { role: 'assistant', content: [{ type: 'text', text: 'answer', streaming: true }] };

  const target = document.createElement('div');
  document.body.append(target);
  component = mount(MessageList, { target });
  flushSync();
  await settle();
  paint();

  const container = target.querySelector<HTMLElement>('.message-list')!;
  const rows = [...target.querySelectorAll<HTMLElement>('.transcript-row')];
  let distanceFromStart = rows.length * 40 - 400;
  container.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  for (const [index, row] of rows.entries()) {
    row.getBoundingClientRect = () => ({ top: index * 40 - distanceFromStart, bottom: (index + 1) * 40 - distanceFromStart }) as DOMRect;
  }

  container.dispatchEvent(new Event('scroll'));
  paint();
  expect(target.querySelector('.sticky-preview')?.textContent).toContain('message 50');

  const rowObserver = TestResizeObserver.instances.find((observer) => observer.targets.has(rows.at(-1)!))!;
  distanceFromStart += 800;
  rowObserver.callback([{ target: rows.at(-1)! } as unknown as ResizeObserverEntry], rowObserver);
  paint();
  expect(target.querySelector('.sticky-preview')?.textContent).toContain('message 91');
});
