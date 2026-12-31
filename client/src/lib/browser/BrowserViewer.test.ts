// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { domRect, queryHtml, StubResizeObserver } from '../../test/dom-fixtures';
import BrowserViewer from './BrowserViewer.svelte';

class Socket {
  static OPEN = 1;
  readyState = 1;
  close = vi.fn();
  send = vi.fn<(data: string) => void>();
  onmessage?: (event: MessageEvent) => void;
  onclose?: () => void;
  get inputs() {
    return this.send.mock.calls.map(([data]) => {
      const input: unknown = JSON.parse(data);
      if (!input || typeof input !== 'object' || !('type' in input)) {
        throw new Error('Invalid browser input');
      }
      return input;
    });
  }
  get lastInput() {
    const input = this.inputs.at(-1);
    if (!input) {
      throw new Error('Missing browser input');
    }
    return input;
  }
  async receive<Message extends { type: string }>(message: Message) {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(message) }));
    await tick();
  }
}

function openSocket() {
  const socket = new WebSocket('ws://test');
  if (!(socket instanceof Socket)) {
    throw new Error('Missing socket fixture');
  }
  return socket;
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
  vi.stubGlobal('WebSocket', Socket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('starts on the linked browser and allows switching to another agent in the same tree', async () => {
  const connect = vi.fn((_name: string) => openSocket());
  const instance = mount(BrowserViewer, {
    target: document.body,
    props: { conversationId: 'root', names: ['alice', 'bob', 'root'], preferred: 'bob', connect, deliver: vi.fn() },
  });
  try {
    await tick();
    expect(connect).toHaveBeenCalledWith('bob');
    const bob = connect.mock.results[0].value;
    await bob.receive({ type: 'security_key', state: 'ready' });
    expect(document.body.textContent).toContain('Security key ready');
    const menu = document.querySelector<HTMLSelectElement>('select[aria-label="Browser session"]')!;
    expect(menu.value).toBe('bob');
    menu.value = 'alice';
    menu.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(connect).toHaveBeenLastCalledWith('alice');
    await bob.receive({ type: 'security_key', state: 'available' });
    expect(document.body.textContent).not.toMatch(/security key/i);
  } finally {
    await unmount(instance);
  }
});

it('forwards a security key for one sign-in and leaves approval to the user', async () => {
  const socket = openSocket();
  const open = vi.spyOn(window, 'open');
  const instance = mount(BrowserViewer, { target: document.body, props: { conversationId: 's', names: ['demo'], connect: () => socket, deliver: vi.fn() } });
  try {
    await tick();
    expect(document.body.textContent).not.toMatch(/security key/i);
    await socket.receive({ type: 'security_key', state: 'available' });
    expect(socket.inputs).toEqual([]);
    queryHtml(document, 'button[title*="security key"]').click();
    expect(socket.lastInput).toEqual({ type: 'security_key', enabled: true });
    await socket.receive({ type: 'security_key', state: 'starting' });
    expect(document.body.textContent).toContain('Connecting security key');
    await socket.receive({ type: 'security_key', state: 'ready' });
    expect(document.body.textContent).toContain('Security key ready');
    expect(document.querySelector('a')).toBeNull();

    const origin = 'https://login.example.org:8443';
    const url = 'https://approval.example.org/#request';
    await socket.receive({ type: 'security_key', state: 'pending', origin, url });
    expect(open).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(origin);
    const link = queryHtml(document, 'a[target="_blank"][rel~="noopener"][rel~="noreferrer"]');
    expect(link.getAttribute('href')).toBe(url);
    queryHtml(document, 'button[aria-label="Cancel security key forwarding"]').click();
    expect(socket.lastInput).toEqual({ type: 'security_key', enabled: false });
    await socket.receive({ type: 'security_key', state: 'available' });
    expect(document.querySelector('a')).toBeNull();
    expect(document.body.textContent).not.toContain(origin);
    expect(document.body.textContent).toContain('Use security key');
  } finally {
    await unmount(instance);
  }
});

it('rejects unsafe approval links and origins and drops pending requests on disconnect', async () => {
  vi.useFakeTimers();
  const connect = vi.fn(openSocket);
  const instance = mount(BrowserViewer, { target: document.body, props: { conversationId: 's', names: ['demo'], connect, deliver: vi.fn() } });
  try {
    await tick();
    const socket = connect.mock.results[0].value;
    const pending = { type: 'security_key', state: 'pending', url: 'https://approval.example.org/#request', origin: 'https://login.example.org' };
    for (const unsafe of ['http://example.org', 'https://user:pass@example.org', 'javascript:alert(1)', '/relative']) {
      await socket.receive({ ...pending, url: unsafe });
      expect(document.querySelector('a')).toBeNull();
      await socket.receive({ ...pending, origin: unsafe });
      expect(document.querySelector('a')).toBeNull();
    }
    await socket.receive(pending);
    expect(document.querySelector('a')).not.toBeNull();
    socket.onclose?.();
    await tick();
    expect(document.querySelector('a')).toBeNull();
    await vi.advanceTimersToNextTimerAsync();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toMatch(/security key/i);
  } finally {
    await unmount(instance);
  }
});

it('fits the first frame to the viewer, picks a parent and an area from different live frames and retries the original annotated captures', async () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(400);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(300);
  vi.stubGlobal(
    'Image',
    class {
      src = '';
      naturalWidth = 800;
      naturalHeight = 600;
      decode = () => Promise.resolve();
    },
  );
  const socket = openSocket();
  const pixels = new WeakMap<HTMLCanvasElement, string>();
  const proto = HTMLCanvasElement.prototype;
  const previous = Object.getOwnPropertyDescriptor(proto, 'getContext');
  Object.defineProperty(proto, 'getContext', {
    configurable: true,
    value(this: HTMLCanvasElement) {
      return {
        drawImage: (source: HTMLCanvasElement | HTMLImageElement) => pixels.set(this, source instanceof HTMLCanvasElement ? (pixels.get(source) ?? '') : source.src),
        fillText: (number: string) => pixels.set(this, `${pixels.get(this)}:${number}`),
        strokeRect() {},
        beginPath() {},
        arc() {},
        fill() {},
        stroke() {},
      };
    },
  });
  vi.spyOn(proto, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
    return pixels.get(this) ?? '';
  });
  const deliver = vi.fn<(text: string, images: Array<string>) => Promise<void>>().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue(undefined);
  const instance = mount(BrowserViewer, { target: document.body, props: { conversationId: 's', names: ['demo'], connect: () => socket, deliver } });
  try {
    await tick();
    const canvas = queryHtml(document, 'canvas');
    canvas.setPointerCapture = vi.fn();
    canvas.getBoundingClientRect = () => domRect({ width: 400, height: 300 });
    const pointer = (type: string, x: number, y: number) => canvas.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, isPrimary: true, bubbles: true }));
    async function click(label: string) {
      const button = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent.trim()) === label);
      if (!button) {
        throw new Error(`Missing button ${label}`);
      }
      button.click();
      await tick();
    }
    async function type(text: string) {
      const box = document.querySelector('textarea');
      if (!box) {
        throw new Error('Missing comment editor');
      }
      box.value = text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
      await tick();
    }
    const url = 'https://example.org';
    await socket.receive({ type: 'url', url });
    await socket.receive({ type: 'frame', seq: 1, data: 'first' });
    expect(socket.inputs).toContainEqual({ type: 'ack', seq: 1 });
    expect(socket.inputs).toContainEqual({ type: 'viewport', width: 400, height: 300 });
    pointer('pointerdown', 100, 75);
    pointer('pointerup', 100, 75);
    expect(socket.lastInput).toMatchObject({ type: 'input_mouse', x: 200, y: 150 });
    await click('Feedback');
    pointer('pointerdown', 100, 75);
    pointer('pointerup', 100, 75);
    const request = socket.lastInput;
    expect(request).toMatchObject({ type: 'inspect', x: 200, y: 150 });
    if (!('id' in request)) {
      throw new Error('Missing inspection id');
    }
    await socket.receive({ type: 'frame', seq: 2, data: 'next' });
    expect(socket.inputs.filter((input) => input.type === 'viewport')).toHaveLength(1);
    const box = { x: 150, y: 120, width: 120, height: 85 };
    await socket.receive({
      type: 'inspection',
      id: request.id,
      url,
      elements: [
        { ...box, selector: 'span' },
        { ...box, selector: 'article' },
      ],
    });
    await click('Select parent');
    await type('More padding');
    await click('Add comment');
    await click('Select area');
    pointer('pointerdown', 180, 130);
    pointer('pointerup', 30, 50);
    await tick();
    await type('Simplify');
    const editor = queryHtml(document, 'textarea');
    const enter = (shiftKey: boolean) => editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true }));
    expect(enter(true)).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
    expect(enter(false)).toBe(false);
    await tick();
    await tick();
    expect(document.body.textContent).toContain('Offline');
    await click('Send 2');
    expect(deliver.mock.calls[1]).toEqual(deliver.mock.calls[0]);
    const [text, images] = deliver.mock.calls[1];
    expect(text).toContain('1. More padding');
    expect(text).toContain('article');
    expect(text).toContain('demo');
    expect(text).toContain('2. Simplify');
    expect(text).toContain('"width":300');
    expect(images).toEqual(['data:image/jpeg;base64,first:1', 'data:image/jpeg;base64,next:2']);
  } finally {
    if (previous) {
      Object.defineProperty(proto, 'getContext', previous);
    }
    await unmount(instance);
  }
});
