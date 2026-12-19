// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { domRect, queryHtml, StubResizeObserver } from '../../test/dom-fixtures';
import BrowserViewer from './BrowserViewer.svelte';

class Socket {
  static OPEN = 1;
  readyState = 1;
  close = vi.fn();
  send = vi.fn<(data: string) => void>();
  onmessage?: (event: MessageEvent) => void;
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('starts on the linked browser and allows switching to another agent in the same tree', async () => {
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
  vi.stubGlobal('WebSocket', Socket);
  const connect = vi.fn((_name: string) => new WebSocket('ws://test'));
  const instance = mount(BrowserViewer, {
    target: document.body,
    props: { sessionId: 'root', names: ['alice', 'bob', 'root'], preferred: 'bob', connect, deliver: vi.fn() },
  });
  try {
    await tick();
    expect(connect).toHaveBeenCalledWith('bob');
    const menu = document.querySelector<HTMLSelectElement>('select[aria-label="Browser session"]')!;
    expect(menu.value).toBe('bob');
    menu.value = 'alice';
    menu.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(connect).toHaveBeenLastCalledWith('alice');
  } finally {
    await unmount(instance);
  }
});

it('fits the first frame to the viewer, picks a parent and an area from different live frames and retries the original annotated captures', async () => {
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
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
  vi.stubGlobal('WebSocket', Socket);
  const socket = new WebSocket('ws://test');
  if (!(socket instanceof Socket)) {
    throw new Error('Missing socket fixture');
  }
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
  const instance = mount(BrowserViewer, { target: document.body, props: { sessionId: 's', names: ['demo'], connect: () => socket, deliver } });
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
