import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import type { Topology } from './topology.js';
import type { Reply, Query } from './wire.js';
import type { PimoteCommand, PimoteResponse } from '../../../shared/dist/index.js';

export const offline = { success: false, error: 'Origin server is unavailable' };

/** Correlation belongs to a single socket. Closing it fails outstanding
 * requests; a replacement never retries a possibly executed command. */
export class Requests {
  private readonly pending = new Map<string, (reply: Reply) => void>();

  constructor(
    readonly socket: WebSocket,
    private readonly timeoutMs: number,
  ) {
    socket.on('error', () => socket.terminate());
    socket.once('close', () => {
      for (const finish of this.pending.values()) {
        finish(offline);
      }
    });
  }

  receive(reply: PimoteResponse) {
    this.pending.get(reply.id)?.(reply);
  }

  send(message: PimoteCommand | Query, id: string = randomUUID()): Promise<Reply> {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return Promise.resolve(offline);
    }
    if (this.pending.has(id)) {
      return Promise.resolve({ success: false, error: 'Command already in progress' });
    }
    const raw = JSON.stringify({ ...message, id });
    return new Promise((resolve) => {
      const finish = (reply: Reply) => {
        if (this.pending.get(id) !== finish) {
          return;
        }
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(reply);
      };
      const timer = setTimeout(() => finish({ success: false, error: 'Origin request timed out' }), this.timeoutMs).unref();
      this.pending.set(id, finish);
      this.socket.send(raw, (error) => {
        if (error) {
          finish(offline);
        }
      });
    });
  }
}

export function authorize(topology: Pick<Topology, 'accept'>, req: IncomingMessage, user = ''): string | undefined {
  const auth = req.headers.authorization;
  return auth?.startsWith('Bearer ') ? topology.accept(auth.slice(7), user) : undefined;
}

export function connectPeer(topology: Pick<Topology, 'next' | 'id'>, origin: string, query: URLSearchParams): WebSocket {
  const peer = topology.next(origin);
  if (!peer) {
    throw new Error('Origin is offline');
  }
  const url = new URL('/_federation/ws', peer.url);
  url.search = query.toString();
  return new WebSocket(url, {
    headers: { authorization: `Bearer ${peer.token}`, 'x-pimote-origin': origin, 'x-pimote-via': topology.id },
    handshakeTimeout: 5000,
    perMessageDeflate: false,
  });
}
