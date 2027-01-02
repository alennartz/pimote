// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { encodeReply, passageChip } from '#lib/rich/interactive/replies.js';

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

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const ROW_HEIGHT = 40;
const VIEWPORT_HEIGHT = 800;
/** The edge the reader must never reach: the frame catches up here. */
const NEAR_TOP_PX = 100;
/** Parked inside the prepared buffer, away from the edge. */
const INSIDE_BUFFER_PX = 1000;

let component: ReturnType<typeof mount> | undefined;
let target: HTMLDivElement;
let container: HTMLElement;
interface ScrollPosition {
  top: number;
}
let scrollPosition: ScrollPosition;
let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;

let frameTime: number;
function paint(): void {
  frameTime += 16;
  const callbacks = [...frames.values()];
  frames.clear();
  for (const callback of callbacks) {
    callback(frameTime);
  }
  flushSync();
}

const settle = (ms = 0) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

function mountList(): void {
  target = document.createElement('div');
  document.body.append(target);
  component = mount(MessageList, { target });
  container = target.querySelector<HTMLElement>('.message-list')!;
  // jsdom computes no layout: rows have a fixed height, so the scroll extent
  // follows the mounted row count the way a real transcript's would.
  scrollPosition = { top: 0 };
  const position = scrollPosition;
  Object.defineProperty(container, 'clientHeight', { configurable: true, get: () => VIEWPORT_HEIGHT });
  Object.defineProperty(container, 'scrollHeight', { configurable: true, get: () => rowKeys().length * ROW_HEIGHT });
  Object.defineProperty(container, 'scrollTop', {
    configurable: true,
    get: () => position.top,
    set: (value: number) => {
      position.top = Math.min(0, Math.max(value, VIEWPORT_HEIGHT - container.scrollHeight));
    },
  });
}

function seedConversation(id: string, count: number, text: (index: number) => string = (index) => `message ${index}`): void {
  conversationRegistry.addConversation(id, `/work/${id}`, id);
  const conversation = conversationRegistry.conversations[id];
  conversation.messages = Array.from({ length: count }, (_, index) => ({
    role: 'assistant' as const,
    entryId: `${id}-entry-${index}`,
    content: [{ type: 'text' as const, text: text(index) }],
  }));
  conversation.messageKeys = conversation.messages.map((_, index) => `m${index}`);
}

function rowKeys(): Array<string> {
  return [...target.querySelectorAll<HTMLElement>('.transcript-row')].map((row) => row.dataset.messageKey ?? '');
}

function distanceFromStart(): number {
  return container.scrollHeight - VIEWPORT_HEIGHT + container.scrollTop;
}

function scrollTo(top: number, settled = true): void {
  container.scrollTop = top - (container.scrollHeight - VIEWPORT_HEIGHT);
  container.dispatchEvent(new Event('scroll'));
  if (settled) {
    container.dispatchEvent(new Event('scrollend'));
  }
}

/** Record the visible offset before older rows join the mounted window. */
async function readerScrollsToWindowTop(): Promise<{ top: number; height: number }> {
  paint();
  scrollTo(NEAR_TOP_PX);
  await settle(5);
  const before = { top: distanceFromStart(), height: container.scrollHeight };
  paint();
  await settle(40);
  flushSync();
  return before;
}

beforeEach(() => {
  frames = new Map();
  nextFrame = 0;
  frameTime = performance.now();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
});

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

describe('MessageList rendered window', () => {
  async function pinPreviousPrompt() {
    seedConversation('s1', 200);
    const conversation = conversationRegistry.conversations.s1;
    conversation.messages[0] = { role: 'user', entryId: 'u0', content: [{ type: 'text', text: 'old prompt' }] };
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    await settle();
    paint();
    container.dispatchEvent(new Event('scroll'));
    paint();

    expect(rowKeys()).not.toContain('m0');
    return target.querySelector<HTMLElement>('.sticky-preview')!;
  }

  it('jumps from the pinned excerpt even without message navigation actions', async () => {
    const pin = await pinPreviousPrompt();
    conversationRegistry.conversations.s1.features = ['forkConversation'];
    flushSync();
    expect(pin.querySelector('button[aria-label="Message actions"]')).toBeNull();
    const jump = pin.querySelector<HTMLButtonElement>('button[aria-label="Jump to previous message"]')!;
    expect(jump.textContent).toContain('old prompt');

    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    jump.click();
    await settle();
    flushSync();

    const prompt = container.querySelector('[data-message-key="m0"]');
    expect(prompt).not.toBeNull();
    expect(scrollIntoView.mock.contexts).toContain(prompt);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'auto', block: 'center' });
  });

  it('opens message actions from the author chip without jumping to the original', async () => {
    const pin = await pinPreviousPrompt();
    const author = pin.querySelector<HTMLButtonElement>('button[aria-label="Message actions"]')!;
    expect(author.textContent).toContain('You');
    author.click();
    flushSync();
    pin.querySelector<HTMLButtonElement>('button[aria-label="Rewind with compaction"]')!.click();
    flushSync();
    await settle();
    expect(pin.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector('textarea[aria-label="Compaction prompt"]')).not.toBeNull();
    expect(rowKeys()).not.toContain('m0');
  });

  it('highlights a human handle in a person’s post but not in coding or guest Agent replies', async ({ onTestFinished }) => {
    const { conversationDirectory } = await import('#lib/stores/conversation-directory.svelte.js');
    const guest = { kind: 'agent' as const, id: 'iris', name: 'Iris', handle: 'iris' };
    seedConversation('s1', 3);
    conversationRegistry.switchTo('s1');
    conversationRegistry.conversations.s1.messages = [
      { role: 'user', username: 'alice', content: [{ type: 'text', text: '@sam take a look' }] },
      { role: 'assistant', content: [{ type: 'text', text: '@sam asked for @iris' }] },
      { role: 'user', author: guest, content: [{ type: 'text', text: '@sam agreed' }] },
    ];
    onTestFinished(() => {
      conversationDirectory.conversationId = undefined;
      conversationDirectory.members = [];
    });
    conversationDirectory.conversationId = 's1';
    conversationDirectory.members = [{ kind: 'coding', id: 's1', name: 'Coding agent', handle: 'coding' }, { kind: 'human', id: 'sam', name: 'Sam', handle: 'sam' }, guest];
    mountList();
    flushSync();
    expect(container.textContent).toContain('@sam agreed');
    expect([...container.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual(['@sam', '@iris']);
  });

  it('mounts the tail of a long transcript, not every row', () => {
    seedConversation('s1', 200);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();

    const keys = rowKeys();
    expect(keys.length).toBeLessThan(200);
    // The reader lands at the bottom, so the newest row must be there.
    expect(keys.at(-1)).toBe('m199');
    // A window that cannot overflow the viewport would strand the older rows.
    expect(keys.length * ROW_HEIGHT).toBeGreaterThan(VIEWPORT_HEIGHT);
  });

  it('mounts older rows when the reader reaches the top, without moving what they read', async () => {
    seedConversation('s1', 200);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    const mountedBefore = rowKeys();
    const firstBefore = mountedBefore[0];

    const before = await readerScrollsToWindowTop();

    const mountedAfter = rowKeys();
    expect(mountedAfter.length).toBeGreaterThan(mountedBefore.length);
    // Older rows joined above the window, and the newest row is still mounted.
    expect(mountedAfter).toContain(firstBefore);
    expect(mountedAfter.at(-1)).toBe('m199');
    // The rows above push the offset down by exactly the height they add, so
    // the line the reader was on does not move.
    expect(distanceFromStart() - before.top).toBe(container.scrollHeight - before.height);
  });

  it('glides only the requested wheel distance when an older page mounts between wheel notches', () => {
    seedConversation('s1', 200);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    const height = container.scrollHeight;
    scrollTo(NEAR_TOP_PX + 240, false);
    const start = container.scrollTop;
    const notch = () => {
      const event = new WheelEvent('wheel', { deltaY: -120, cancelable: true });
      container.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    };
    notch();
    paint();
    container.dispatchEvent(new Event('scroll'));
    notch();
    paint();
    expect(container.scrollHeight).toBeGreaterThan(height);
    expect(start - container.scrollTop).toBeGreaterThan(0);
    expect(start - container.scrollTop).toBeLessThan(240);

    for (let i = 0; i < 60 && frames.size; i++) {
      const previous = container.scrollTop;
      paint();
      expect(container.scrollTop).toBeLessThanOrEqual(previous);
      expect(start - container.scrollTop).toBeLessThanOrEqual(240);
    }
    expect(start - container.scrollTop).toBe(240);
  });

  it('leaves a nested scroll region in control until it reaches its edge and cancels the glide on jump to latest', () => {
    seedConversation('s1', 200);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    scrollTo(INSIDE_BUFFER_PX);
    paint();
    const panel = document.createElement('div');
    panel.style.overflowY = 'auto';
    Object.defineProperties(panel, { clientHeight: { value: 100 }, scrollHeight: { value: 600 } });
    container.querySelector('.transcript-row')!.append(panel);
    const notch = () => panel.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 }));
    panel.scrollTop = 100;
    expect(notch()).toBe(true);
    panel.scrollTop = 0;
    expect(notch()).toBe(false);
    paint();
    target.querySelector<HTMLButtonElement>('button.scroll-to-bottom')!.click();
    paint();
    expect(container.scrollTop).toBe(0);
  });

  it('keeps the range fixed across native scroll frames, then pages at the final position', async () => {
    seedConversation('s1', 200);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    const height = container.scrollHeight;

    scrollTo(INSIDE_BUFFER_PX, false);
    await settle(40);
    paint();
    expect(container.scrollHeight).toBe(height);
    scrollTo(NEAR_TOP_PX, false);
    paint();
    expect(container.scrollHeight).toBe(height);

    const readingOffset = container.scrollTop;
    container.dispatchEvent(new Event('scrollend'));
    paint();
    expect(container.scrollHeight).toBeGreaterThan(height);
    expect(container.scrollTop).toBe(readingOffset);
  });

  it('keeps the scroll range fixed during a scrollbar drag and prepares older rows on release', async () => {
    seedConversation('s1', 200);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    const height = container.scrollHeight;
    Object.defineProperties(container, { offsetWidth: { value: 600 }, clientWidth: { value: 585 } });
    container.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', clientX: 592 }));
    await readerScrollsToWindowTop();
    expect(container.scrollHeight).toBe(height);

    const readingOffset = container.scrollTop;
    window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse' }));
    paint();
    expect(container.scrollHeight).toBeGreaterThan(height);
    expect(container.scrollTop).toBe(readingOffset);
  });

  it('keeps rows prepared ahead of the reader, out of the scroll frame', async () => {
    seedConversation('s1', 400);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    paint();
    const rowsBefore = rowKeys().length;

    // A reader who stops inside the buffer has already scrolled past the point
    // where more rows were needed, so the preparation runs on its own.
    scrollTo(INSIDE_BUFFER_PX);
    await settle(5);
    const topBefore = distanceFromStart();
    await settle(40);
    flushSync();

    expect(rowKeys().length).toBeGreaterThan(rowsBefore);
    // Room above the reader, or the whole transcript, is mounted.
    expect(distanceFromStart() >= 2400 || rowKeys()[0] === 'm0').toBe(true);
    expect(distanceFromStart()).toBeGreaterThan(topBefore);
  });

  it('holds the mounted rows when the agent appends while the reader is above them', async () => {
    seedConversation('s1', 200);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    const tailStartKey = rowKeys()[0];
    await readerScrollsToWindowTop();
    const firstAfterExtending = rowKeys()[0];
    expect(firstAfterExtending).not.toBe(tailStartKey);

    const conversation = conversationRegistry.conversations.s1;
    conversation.messages = [...conversation.messages, { role: 'assistant', entryId: 's1-entry-new', content: [{ type: 'text', text: 'appended' }] }];
    conversation.messageKeys = [...(conversation.messageKeys ?? []), 'm-new'];
    flushSync();

    expect(rowKeys()[0]).toBe(firstAfterExtending);
    expect(rowKeys().at(-1)).toBe('m-new');
  });

  it('renders the tail of the next conversation after a switch', async () => {
    seedConversation('s1', 200);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    const tailRows = rowKeys().length;
    await readerScrollsToWindowTop();
    expect(rowKeys().length).toBeGreaterThan(tailRows);

    seedConversation('s2', 150);
    conversationRegistry.switchTo('s2');
    flushSync();

    const keys = rowKeys();
    expect(keys.at(-1)).toBe('m149');
    expect(keys.length).toBeLessThan(150);
    expect(keys.length * ROW_HEIGHT).toBeGreaterThan(VIEWPORT_HEIGHT);
  });

  it('resets the mounted window back to the tail when returning to the bottom', async () => {
    seedConversation('s1', 200);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    const initialCount = rowKeys().length;

    await readerScrollsToWindowTop();
    expect(rowKeys().length).toBeGreaterThan(initialCount);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle(10);
    paint();

    expect(rowKeys().length).toBe(initialCount);
    expect(rowKeys().at(-1)).toBe('m199');
  });
});

describe('MessageList find across the window', () => {
  it('mounts an older row before jumping to its match', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    seedConversation('s1', 200, (index) => (index === 5 ? 'needle in an old row' : `message ${index}`));
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    expect(rowKeys()).not.toContain('m5');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true }));
    flushSync();
    const input = target.querySelector<HTMLInputElement>('input[aria-label="Find in conversation"]')!;
    input.value = 'needle';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(200);
    flushSync();

    target.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!.click();
    await settle();
    flushSync();

    expect(rowKeys()).toContain('m5');
  });
});

describe('durable conversation history', () => {
  function openTail(team: boolean, text = 'Live message') {
    seedConversation('durable', 1, () => text);
    conversationRegistry.switchTo('durable');
    const conversation = conversationRegistry.viewed!;
    conversation.durable = true;
    if (team) {
      conversation.team = true;
    }
    conversation.hasOlder = true;
    conversation.messages[0].entryId = 'tail';
    mountList();
    flushSync();
    Element.prototype.scrollIntoView = vi.fn();
    vi.mocked(connection.send).mockClear();
    return conversation;
  }

  function find(text: string) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true }));
    flushSync();
    const input = target.querySelector<HTMLInputElement>('input[aria-label="Find in conversation"]')!;
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
  }

  function page(id: string, text: string, hasOlder = true, deferred = false) {
    const message = { role: 'assistant', entryId: id, content: [{ type: 'text', text }], deferred };
    return { id, success: true, data: { entries: [{ message }], hasOlder, hasNewer: true } };
  }

  it('searches beyond the Agent tail, hydrates previews and leaves the live conversation intact', async () => {
    const conversation = openTail(false);
    const send = vi.mocked(connection.send);
    send
      .mockResolvedValueOnce(page('middle', 'Intervening message'))
      .mockResolvedValueOnce(page('old', 'Long preview…', true, true))
      .mockResolvedValueOnce(page('old', 'Long preview with a needle'));
    find('needle');
    expect(target.textContent).not.toContain('No matches');
    await vi.waitFor(() => expect(target.querySelector('.find-active')?.textContent).toContain('needle'));
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'get_transcript_window', query: expect.objectContaining({ anchor: { kind: 'before', entryId: 'middle' } }) }),
    );
    expect(conversation.messages).toHaveLength(1);
    expect(container.textContent).not.toContain('Intervening message');
    conversation.messages = [...conversation.messages, { role: 'user', entryId: 'new', content: [{ type: 'text', text: 'New arrival' }] }];
    conversation.messageKeys = [...conversation.messageKeys, 'new'];
    flushSync();
    expect(container.textContent).not.toContain('New arrival');
    expect(send).toHaveBeenCalledTimes(3);
    target.querySelector<HTMLButtonElement>('[aria-label="Jump to latest"]')!.click();
    flushSync();
    expect(container.textContent).toContain('New arrival');
  });

  it('renders Team mentions in Agent Markdown when the roster arrives after the messages', async ({ onTestFinished }) => {
    const { conversationDirectory } = await import('#lib/stores/conversation-directory.svelte.js');
    const team = openTail(true);
    const iris = { kind: 'agent' as const, id: 'iris', name: 'Iris', handle: 'iris' };
    const sam = { kind: 'human' as const, id: 'Sam', name: 'Sam', handle: 'sam' };
    team.messages = [
      {
        role: 'assistant',
        author: iris,
        entryId: 'tail',
        content: [{ type: 'text', text: '@Sam, ask **@iris**. Not `@sam`, [@sam](https://example.org), or @other.\n\n> @sam' }],
      },
    ];
    flushSync();
    onTestFinished(() => {
      conversationDirectory.conversationId = undefined;
      conversationDirectory.members = [];
    });
    conversationDirectory.conversationId = team.conversationId;
    conversationDirectory.members = [iris, sam];
    flushSync();
    const marks = [...container.querySelectorAll('mark')];
    expect(marks.map((mark) => mark.textContent)).toEqual(['@Sam', '@iris']);
    expect(marks.every((mark) => mark.querySelector('svg'))).toBe(true);
    expect(container.querySelector('strong mark')?.textContent).toBe('@iris');
  });

  it('shows the original recipients below a Team follow-up without repeating explicit mentions', () => {
    const team = openTail(true);
    team.messages = [
      {
        role: 'user',
        username: 'user',
        entryId: 'first',
        content: [{ type: 'text', text: '@iris @sam Review this' }],
        teamRecipients: [
          { kind: 'agent', id: 'iris', name: 'Iris', handle: 'iris' },
          { kind: 'human', id: 'sam', name: 'Sam', handle: 'sam' },
        ],
      },
      { role: 'user', username: 'user', entryId: 'tail', content: [{ type: 'text', text: 'Why?' }], implicitTeamHandles: ['iris', 'sam'] },
    ];
    team.messageKeys = ['first', 'tail'];
    flushSync();
    expect(container.querySelector('mark[title="Sam"]')?.textContent).toBe('@sam');
    expect(container.textContent).toContain('To @iris @sam');
    expect(container.textContent?.match(/@iris/g)).toHaveLength(2);
  });

  it('shows only activity on this Team and clears it when delivery settles', async ({ onTestFinished }) => {
    const { rotation } = await import('#lib/stores/rotation.svelte.js');
    const previous = rotation.snapshot;
    onTestFinished(() => {
      rotation.snapshot = previous;
    });
    const team = openTail(true);
    const run = { conversationId: team.conversationId, agentId: 'iris', name: 'Iris' };
    rotation.snapshot = { ...previous, guestRuns: [run, { ...run, agentId: 'tom', name: 'Tom', queued: true }, { ...run, name: 'Sam', conversationId: 'other' }] };
    flushSync();
    expect(target.textContent).toContain('Iris is working… Tom is queued…');
    expect(target.textContent).not.toContain('Sam');
    rotation.snapshot = { ...previous, guestRuns: [] };
    flushSync();
    expect(target.textContent).not.toContain('Iris is working');
  });

  it('can keep searching earlier Team posts after a recent match and navigate back to it', async () => {
    openTail(true, 'Recent needle');
    find('needle');
    await vi.waitFor(() => expect(target.querySelector('.find-active')?.textContent).toContain('Recent needle'));
    expect(connection.send).not.toHaveBeenCalled();
    vi.mocked(connection.send).mockResolvedValueOnce(page('old', 'Earlier needle', false));
    [...target.querySelectorAll('button')].find((button) => button.textContent === 'Find earlier')!.click();
    await vi.waitFor(() => expect(target.querySelector('.find-active')?.textContent).toContain('Earlier needle'));
    target.querySelector<HTMLButtonElement>('[aria-label="Next match"]')!.click();
    await vi.waitFor(() => expect(target.querySelector('.find-active')?.textContent).toContain('Recent needle'));
  });

  it('stops paging and ignores a late result when Find is closed', async () => {
    openTail(false);
    const reply = Promise.withResolvers<ReturnType<typeof page>>();
    vi.mocked(connection.send).mockReturnValueOnce(reply.promise);
    find('needle');
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledOnce());
    target.querySelector<HTMLButtonElement>('[aria-label="Close find"]')!.click();
    flushSync();
    reply.resolve(page('old', 'Needle'));
    await settle();
    expect(container.textContent).toContain('Live message');
    expect(container.textContent).not.toContain('Needle');
    expect(connection.send).toHaveBeenCalledOnce();
  });

  it('distinguishes failed history from an exhausted search and allows retry', async () => {
    openTail(true);
    vi.mocked(connection.send).mockResolvedValueOnce({ id: 'failed', success: false, error: 'Offline' });
    find('needle');
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain('Offline'));
    expect(target.textContent).not.toContain('No matches');
    vi.mocked(connection.send).mockResolvedValueOnce(page('first', 'Unrelated', false));
    [...target.querySelectorAll('button')].find((button) => button.textContent === 'Find earlier')!.click();
    await vi.waitFor(() => expect(target.textContent).toContain('No matches'));
  });

  it('opens a saved Team reply directly around the quoted post and highlights the passage', async () => {
    Range.prototype.getBoundingClientRect ??= () => new DOMRect();
    const conversation = openTail(true);
    const passage = passageChip({ conversationId: conversation.conversationId, message: 'entry:original', block: 'text:0', start: 4, end: 11, excerpt: 'passage' });
    conversation.messages[0] = { role: 'user', entryId: 'tail', content: [{ type: 'text', text: encodeReply([passage], 'Reply') }] };
    flushSync();
    vi.mocked(connection.send).mockResolvedValueOnce(page('original', 'The **passage** I quoted'));
    target.querySelector<HTMLButtonElement>('button[aria-label="passage"]')!.click();
    await vi.waitFor(() => expect(window.getSelection()?.toString()).toBe('passage'));
    expect(connection.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'get_transcript_window', conversationId: 'durable', query: expect.objectContaining({ anchor: { kind: 'around', entryId: 'original' } }) }),
    );
    expect(conversation.messages[0].entryId).toBe('tail');
  });
});

describe('MessageList transcript bottom shortcut contract', () => {
  function detachTranscript(top = 200): void {
    scrollTo(top);
    flushSync();
  }

  it.each([8, 200])('walks adjacent prompts without taking composer focus in a %i-row transcript', async (count) => {
    seedConversation('s1', count);
    for (const index of [5, 6]) {
      conversationRegistry.conversations.s1.messages[index] = { role: 'user', entryId: 'u' + index, content: [{ type: 'text', text: 'Prompt ' + index }] };
    }
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    await settle();
    paint();
    const composer = document.createElement('textarea');
    document.body.append(composer);
    composer.focus();
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    for (const key of ['m6', 'm5']) {
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }));
      await settle();
      paint();
      expect(scroll.mock.contexts.at(-1)).toBe(container.querySelector('[data-message-key="' + key + '"]'));
      expect(document.activeElement).toBe(composer);
    }
  });

  it('Mod+End scrolls a detached transcript to the bottom even when a textarea is focused', async () => {
    seedConversation('s1', 40);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    paint();

    detachTranscript(200);
    expect(target.querySelector('button.scroll-to-bottom')).not.toBeNull();

    const composer = document.createElement('textarea');
    document.body.append(composer);
    composer.focus();

    const event = new KeyboardEvent('keydown', { key: 'End', ctrlKey: true, bubbles: true, cancelable: true });
    composer.dispatchEvent(event);
    await settle(10);
    paint();

    expect(event.defaultPrevented).toBe(true);
    expect(target.querySelector('button.scroll-to-bottom')).toBeNull();
  });

  it('plain End is native everywhere: no transcript scroll inside or outside a textarea', async () => {
    seedConversation('s1', 40);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    paint();

    detachTranscript(200);
    expect(target.querySelector('button.scroll-to-bottom')).not.toBeNull();

    const composer = document.createElement('textarea');
    document.body.append(composer);
    composer.focus();

    const inField = new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true });
    composer.dispatchEvent(inField);
    await settle(10);
    expect(inField.defaultPrevented).toBe(false);
    expect(target.querySelector('button.scroll-to-bottom')).not.toBeNull();

    composer.blur();
    const outside = new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true });
    document.body.dispatchEvent(outside);
    await settle(10);
    expect(outside.defaultPrevented).toBe(false);
    expect(target.querySelector('button.scroll-to-bottom')).not.toBeNull();
  });

  it('ignores Mod+F and Mod+End while focus is inside an open dialog', async () => {
    seedConversation('s1', 40);
    conversationRegistry.switchTo('s1');
    mountList();
    flushSync();
    paint();

    detachTranscript(200);
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const dialogInput = document.createElement('input');
    dialog.append(dialogInput);
    document.body.append(dialog);
    dialogInput.focus();

    const modF = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
    dialogInput.dispatchEvent(modF);
    const modEnd = new KeyboardEvent('keydown', { key: 'End', ctrlKey: true, bubbles: true, cancelable: true });
    dialogInput.dispatchEvent(modEnd);
    await settle(10);

    expect(modF.defaultPrevented).toBe(false);
    expect(modEnd.defaultPrevented).toBe(false);
    expect(target.querySelector('input[aria-label="Find in conversation"]')).toBeNull();
    expect(document.activeElement).toBe(dialogInput);
    expect(target.querySelector('button.scroll-to-bottom')).not.toBeNull();
  });
});
