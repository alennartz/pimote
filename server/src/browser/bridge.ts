import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Static } from 'typebox';
import { WebSocket } from 'ws';
import { inspect, pageEndpoint } from './inspection.js';
import { browserEnv, listBrowsers } from './runtime.js';
import type { SecurityKeys } from './security-key/index.js';
import { CliResponse, decode, PreviewMessage, StreamMessage, ViewerMessage } from './wire.js';

const run = promisify(execFile);
type PickRequest = Extract<Static<typeof ViewerMessage>, { type: 'inspect' }>;

export function attachBrowser(ws: WebSocket, namespace: string, name: string, preview = false, keys?: SecurityKeys): void {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  ws.once('error', () => ws.terminate());
  ws.once('close', () => lifetime.abort());

  async function cli(...args: Array<string>) {
    const { stdout } = await run('agent-browser', ['--session', name, '--json', ...args], {
      env: browserEnv(namespace),
      timeout: 15_000,
      signal,
    });
    const response = decode(CliResponse, stdout);
    if (!response) {
      throw new Error('Browser unavailable');
    }
    return response.data;
  }

  async function connect() {
    // Even `stream status` creates a daemon for an absent name.
    if (!(await listBrowsers(namespace)).includes(name)) {
      return ws.close(1008);
    }
    const { port, enabled, connected } = await cli('stream', 'status');
    if (!connected || !enabled || !port) {
      return ws.close(1013);
    }
    if (signal.aborted) {
      return;
    }
    const stream = new WebSocket(`ws://127.0.0.1:${port}/?pacing=ack${preview ? '&maxFps=2' : ''}`, { handshakeTimeout: 3000 });
    signal.addEventListener('abort', () => stream.terminate(), { once: true });
    stream.once('error', () => ws.close(1011));
    stream.once('close', () => ws.close());
    const state = { target: '', tabs: new Set<string>(), busy: false, picking: false, cdpUrl: '', pending: undefined as PickRequest | undefined };

    function send<Response extends { type: string }>(message: Response) {
      if (ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (ws.bufferedAmount > 8 * 1024 * 1024) {
        return ws.close(1013);
      }
      ws.send(JSON.stringify(message));
    }

    async function getCdpUrl() {
      if (!state.cdpUrl) {
        const { cdpUrl } = await cli('get', 'cdp-url');
        if (!cdpUrl) {
          throw new Error('No local browser');
        }
        state.cdpUrl = cdpUrl;
      }
      return state.cdpUrl;
    }

    const forwarding = preview ? undefined : keys?.viewer({ namespace, name, signal, send, getCdpUrl });

    stream.on('message', (data) => {
      try {
        const message = decode(StreamMessage, data.toString());
        if (!message) {
          return;
        }
        if (message.type === 'status' && !message.connected) {
          return ws.close(1013);
        }
        if (message.type === 'tabs') {
          const active = message.tabs.find((tab) => tab.active);
          state.target = active?.targetId ?? '';
          forwarding?.page(state.target, active?.url ?? '');
          state.tabs = new Set(message.tabs.map((tab) => tab.tabId));
          const tabs = message.tabs.map(({ tabId, active, title, url }) => ({ tabId, active, title, url }));
          return send({ type: 'tabs', tabs });
        }
        if (message.type === 'url') {
          forwarding?.page(undefined, message.url);
        }
        send(message);
      } catch {
        ws.close(1011);
      }
    });

    async function pick(request: PickRequest) {
      const { target } = state;
      if (state.picking) {
        state.pending = request;
        return;
      }
      const { id, x, y } = request;
      if (!target) {
        return send({ type: 'error', id, message: 'Page not ready' });
      }
      state.picking = true;
      try {
        const cdpUrl = await getCdpUrl();
        signal.throwIfAborted();
        const result = await inspect(pageEndpoint(cdpUrl, target), x, y, signal);
        if (target === state.target) {
          send({ type: 'inspection', id, ...result });
        }
      } catch {
        send({ type: 'error', id, message: 'Could not inspect this page' });
      } finally {
        state.picking = false;
        const next = state.pending;
        state.pending = undefined;
        if (next && !signal.aborted && target === state.target) {
          void pick(next);
        }
      }
    }

    function act(...args: Array<string>) {
      if (state.busy) {
        return send({ type: 'error', message: 'Browser is busy' });
      }
      state.busy = true;
      void cli(...args)
        .catch(() => send({ type: 'error', message: 'Browser action failed' }))
        .finally(() => {
          state.busy = false;
        });
    }

    ws.on('message', (data, binary) => {
      if (binary || !Buffer.isBuffer(data) || data.length > 65_536) {
        return ws.close(1008);
      }
      if (stream.readyState !== WebSocket.OPEN || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      try {
        const request = decode(preview ? PreviewMessage : ViewerMessage, data.toString());
        if (request) {
          switch (request.type) {
            case 'security_key':
              if (forwarding) {
                return forwarding.enable(request.enabled);
              }
              break;
            case 'inspect':
              return void pick(request);
            case 'back':
            case 'forward':
            case 'reload':
              return act(request.type);
            case 'viewport':
              return act('set', 'viewport', String(request.width), String(request.height));
            case 'switch_tab':
              if (state.tabs.has(request.tabId)) {
                return act('tab', request.tabId);
              }
              break;
            case 'navigate':
              if (URL.canParse(request.url)) {
                const url = new URL(request.url);
                if (url.protocol === 'http:' || url.protocol === 'https:') {
                  return act('open', url.href);
                }
              }
              break;
            case 'config':
            case 'ack':
            case 'input_mouse':
            case 'input_keyboard':
            case 'input_touch':
            case 'input_insert_text':
              return stream.send(JSON.stringify(request));
          }
        }
        send({ type: 'error', message: 'Unsupported browser action' });
      } catch {
        ws.close(1007);
      }
    });
  }
  void connect().catch(() => ws.close(1011));
}
