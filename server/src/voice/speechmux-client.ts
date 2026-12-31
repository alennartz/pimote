// Speechmux LlmBackend WS protocol — minimal interface the voice extension
// consumes.  Full protocol: speechmux/docs/llm-ws-protocol.md.
import type { WebSocket as WsWebSocket } from 'ws';
//
// The voice extension uses this as the seam between itself and speechmux so
// tests can substitute an in-memory fake without running a real WebSocket.

/** `speak_id` attributes a speech block for rollback; `abort_id` identifies a producer stop. */
export type OutgoingFrame =
  | { type: 'token'; text: string; speak_id?: string }
  | { type: 'end'; speak_id?: string }
  | { type: 'floor_released'; speak_id?: string }
  | { type: 'error'; message: string; speak_id?: string }
  | { type: 'abort_ack'; abort_id: number; ok: true };

export type IncomingFrame =
  | { type: 'user'; text: string }
  | { type: 'abort'; abort_id: number; reason: 'user_speaking' | 'barge_in' | 'session_closed' }
  | { type: 'rollback'; heard_text: string; speak_id?: string };

export interface SpeechmuxClient {
  /** Throws if closed; an asynchronous writer resolves when the frame drains. */
  send(frame: OutgoingFrame): void | Promise<void>;

  /** Register a listener for incoming frames. Returns an unsubscribe fn. */
  onFrame(listener: (frame: IncomingFrame) => void): () => void;

  /** Register a listener for post-open socket disconnects. Returns an unsubscribe fn. */
  onDisconnect(listener: () => void): () => void;

  /** Closes the socket. Idempotent. */
  close(): void;
}

export interface SpeechmuxClientFactoryOptions {
  wsUrl: string;
  /** Optional connect timeout in milliseconds. Defaults to 5000. If the
   *  WebSocket `open` event hasn't fired by then we tear the socket
   *  down and reject — keeps a wedged speechmux from hanging the call
   *  in `activating` forever. */
  connectTimeoutMs?: number;
}

/** Factory the extension uses to open a new speechmux WS session. Tests
 *  inject a fake factory that returns an in-memory SpeechmuxClient. */
export type SpeechmuxClientFactory = (opts: SpeechmuxClientFactoryOptions) => Promise<SpeechmuxClient>;

/**
 * Default `SpeechmuxClient` factory backed by the `ws` package. Opens a
 * WebSocket to `wsUrl` and routes incoming JSON text frames to registered
 * listeners. The LLM-WS protocol has no hello frame — the harness simply
 * connects and exchanges `user` / `token` / `end` / `floor_released` /
 * `error` / `abort` / `abort_ack` / `rollback` frames (see
 * speechmux/docs/llm-ws-protocol.md).
 *
 * Resolves once the socket is open. Rejects if the socket errors or closes
 * before opening.
 */
export function createDefaultSpeechmuxClientFactory(): SpeechmuxClientFactory {
  // Dynamic import so consumers that never call the factory (e.g. tests)
  // don't pay the `ws` resolution cost. Cached after first load.
  let WsCtor: typeof WsWebSocket | null = null;
  return async (opts) => {
    const { wsUrl } = opts;
    if (!WsCtor) {
      const mod = await import('ws');
      WsCtor = mod.WebSocket;
    }
    const ws = new WsCtor(wsUrl);
    const listeners = new Set<(frame: IncomingFrame) => void>();
    const disconnectListeners = new Set<() => void>();
    const pending: Array<IncomingFrame> = [];
    let closed = false;
    let opened = false;
    let disconnectNotified = false;

    // Install the message handler before resolving so frames sent between
    // open and the caller's first onFrame attach are buffered instead of dropped.
    ws.on('message', (raw: Buffer | ArrayBuffer | Array<Buffer>, isBinary: boolean) => {
      if (isBinary) {
        return;
      }
      let text: string;
      if (typeof raw === 'string') {
        text = raw;
      } else if (Buffer.isBuffer(raw)) {
        text = raw.toString('utf8');
      } else if (Array.isArray(raw)) {
        text = Buffer.concat(raw).toString('utf8');
      } else {
        text = Buffer.from(raw).toString('utf8');
      }
      let frame: unknown;
      try {
        frame = JSON.parse(text);
      } catch {
        return; // ignore non-JSON
      }
      if (!isIncomingFrame(frame)) {
        return;
      }
      if (listeners.size === 0) {
        pending.push(frame);
        return;
      }
      for (const listener of listeners) {
        listener(frame);
      }
    });

    const notifyDisconnect = () => {
      if (!opened || disconnectNotified) {
        return;
      }
      disconnectNotified = true;
      for (const listener of disconnectListeners) {
        listener();
      }
    };

    const connectTimeoutMs = opts.connectTimeoutMs ?? 5000;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        ws.off('open', onOpen);
        ws.off('close', onConnectClose);
      };
      const onOpen = () => {
        if (settled) {
          return;
        }
        settled = true;
        opened = true;
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        if (opened) {
          console.error('[voice] speechmux WebSocket error:', err);
          return;
        }
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      };
      const onConnectClose = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(new Error('SpeechmuxClient: socket closed before opening'));
      };
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        reject(new Error(`SpeechmuxClient: connect timeout after ${connectTimeoutMs}ms (${wsUrl})`));
      }, connectTimeoutMs);
      ws.on('error', onError);
      ws.once('open', onOpen);
      ws.once('close', onConnectClose);
    });

    ws.on('close', () => {
      closed = true;
      notifyDisconnect();
    });

    return {
      send(frame) {
        if (closed || ws.readyState !== ws.OPEN) {
          throw new Error('SpeechmuxClient: socket is not open');
        }
        return new Promise<void>((resolve, reject) => {
          ws.send(JSON.stringify(frame), (error) => (error ? reject(error) : resolve()));
        });
      },
      onFrame(listener) {
        const firstListener = listeners.size === 0;
        listeners.add(listener);
        if (firstListener && pending.length > 0) {
          // Drain any frames that arrived before the listener attached.
          const drained = pending.splice(0, pending.length);
          for (const frame of drained) {
            listener(frame);
          }
        }
        return () => listeners.delete(listener);
      },
      onDisconnect(listener) {
        disconnectListeners.add(listener);
        if (disconnectNotified) {
          listener();
        }
        return () => disconnectListeners.delete(listener);
      },
      close() {
        if (closed) {
          return;
        }
        closed = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
      },
    };
  };
}

function isIncomingFrame(value: unknown): value is IncomingFrame {
  if (!value || typeof value !== 'object' || !('type' in value)) {
    return false;
  }
  switch (value.type) {
    case 'user':
      return 'text' in value && typeof value.text === 'string';
    case 'abort': {
      if (!('abort_id' in value) || typeof value.abort_id !== 'number' || !Number.isSafeInteger(value.abort_id) || value.abort_id < 0) {
        return false;
      }
      return 'reason' in value && (value.reason === 'user_speaking' || value.reason === 'barge_in' || value.reason === 'session_closed');
    }
    case 'rollback':
      return 'heard_text' in value && typeof value.heard_text === 'string' && (!('speak_id' in value) || typeof value.speak_id === 'string');
    default:
      return false;
  }
}
