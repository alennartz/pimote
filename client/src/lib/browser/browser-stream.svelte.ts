import type { DrawnFrame } from './agent-browser/viewport-pointer';
import type { Inspection } from './feedback';

type Tab = { tabId: string; title: string; url: string; active: boolean };
type Frame = {
  type: 'frame';
  data: string;
  seq: number;
  metadata?: { deviceWidth: number; deviceHeight: number; pageScaleFactor: number; scrollOffsetX: number; scrollOffsetY: number };
};
type SecurityKey = { state: 'available' | 'starting' | 'ready' | 'pending'; url?: string; origin?: string };
type Message =
  | Frame
  | Inspection
  | { type: 'frame_clear' }
  | { type: 'status'; connected: boolean; viewportWidth: number; viewportHeight: number }
  | { type: 'tabs'; tabs: Array<Tab> }
  | { type: 'url'; url: string }
  | ({ type: 'security_key' } & SecurityKey)
  | { type: 'error'; message: string; id?: number };

function httpsUrl(value?: string) {
  if (typeof value !== 'string') {
    return;
  }
  const url = URL.parse(value);
  if (url?.protocol === 'https:' && !url.username && !url.password) {
    return url;
  }
}

// The bridge validates and strips daemon fields before sending these events.
function isStreamEvent(value: unknown): value is Message {
  return !!value && typeof value === 'object' && 'type' in value && typeof value.type === 'string';
}

export type InspectionReply = Inspection | { type: 'error'; id: number; message: string };

export class BrowserStream {
  frame = $state.raw<(DrawnFrame & { scrollX: number; scrollY: number }) | null>(null);
  tabs = $state.raw<Array<Tab>>([]);
  active = $derived(this.tabs.find((tab) => tab.active));
  url = $state('');
  error = $state('');
  status = $state('');
  securityKey = $state.raw<SecurityKey>();
  #socket?: WebSocket;
  #revision = 0;
  #viewport = { width: 0, height: 0 };

  send<T extends { type: string }>(message: T) {
    if (this.#socket?.readyState === WebSocket.OPEN) {
      const json = JSON.stringify(message);
      if (message.type === 'input_insert_text' && new TextEncoder().encode(json).byteLength > 65_536) {
        this.error = 'Paste a shorter selection of text.';
        return;
      }
      this.#socket.send(json);
    }
  }

  #clear() {
    this.#revision++;
    this.frame = null;
  }

  async #paint(canvas: HTMLCanvasElement, frame: Frame, socket: WebSocket) {
    const revision = ++this.#revision;
    const image = new Image();
    image.src = `data:image/jpeg;base64,${frame.data}`;
    try {
      await image.decode();
      if (revision !== this.#revision) {
        return;
      }
      if (canvas.width !== image.naturalWidth) {
        canvas.width = image.naturalWidth;
      }
      if (canvas.height !== image.naturalHeight) {
        canvas.height = image.naturalHeight;
      }
      const context = canvas.getContext('2d');
      if (!context) {
        throw new Error('Canvas unavailable');
      }
      context.drawImage(image, 0, 0);
      const metadata = frame.metadata;
      this.frame = {
        width: metadata?.deviceWidth || this.#viewport.width || canvas.width,
        height: metadata?.deviceHeight || this.#viewport.height || canvas.height,
        pageScaleFactor: metadata?.pageScaleFactor || 1,
        scrollX: metadata?.scrollOffsetX ?? 0,
        scrollY: metadata?.scrollOffsetY ?? 0,
      };
    } catch {
      if (revision === this.#revision) {
        this.error = 'Could not draw browser frame';
      }
    } finally {
      if (socket === this.#socket) {
        this.send({ type: 'ack', seq: frame.seq });
      }
    }
  }

  open(canvas: HTMLCanvasElement, name: string, connect: (name: string) => WebSocket, inspect?: (result: InspectionReply) => void) {
    this.error = '';
    this.status = name ? 'Connecting…' : 'Waiting for a browser…';
    if (!name) {
      return;
    }
    let retry: ReturnType<typeof setTimeout>;
    let delay = 1000;
    const start = () => {
      const socket = connect(name);
      this.#socket = socket;
      socket.onclose = () => {
        if (this.#socket !== socket) {
          return;
        }
        this.#socket = undefined;
        this.securityKey = undefined;
        this.#clear();
        this.status = 'Reconnecting…';
        retry = setTimeout(start, delay);
        delay = Math.min(delay * 2, 15_000);
      };
      socket.onmessage = (event) => {
        if (this.#socket !== socket) {
          return;
        }
        if (typeof event.data !== 'string') {
          return;
        }
        const message: unknown = JSON.parse(event.data);
        if (!isStreamEvent(message)) {
          return;
        }
        switch (message.type) {
          case 'frame':
            delay = 1000;
            void this.#paint(canvas, message, socket);
            break;
          case 'frame_clear':
            this.#clear();
            this.status = 'Waiting for page…';
            break;
          case 'status':
            this.#viewport = { width: message.viewportWidth, height: message.viewportHeight };
            this.status = message.connected ? 'Waiting for page…' : 'Waiting for a browser…';
            if (!message.connected) {
              this.#clear();
            }
            break;
          case 'tabs':
            this.tabs = message.tabs;
            this.url = this.active?.url ?? '';
            break;
          case 'url':
            this.url = message.url;
            break;
          case 'security_key':
            this.securityKey = { state: message.state, origin: httpsUrl(message.origin)?.origin, url: httpsUrl(message.url)?.href };
            break;
          case 'inspection':
            inspect?.(message);
            break;
          case 'error':
            if (message.id === undefined) {
              this.error = message.message;
            } else {
              inspect?.({ ...message, id: message.id });
            }
            break;
        }
      };
    };
    start();
    return () => {
      clearTimeout(retry);
      const socket = this.#socket;
      this.#socket = undefined;
      socket?.close();
      this.#clear();
      this.securityKey = undefined;
      this.tabs = [];
      this.url = '';
    };
  }
}
