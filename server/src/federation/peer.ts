import { randomUUID } from 'node:crypto';
import { Agent } from 'node:http';
import { WebSocket } from 'ws';
import type { Control } from './control.js';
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

type Routes = Pick<Topology, 'next' | 'route' | 'onChange'>;

/** HTTP and ws both accept a connection factory. A route change cancels
 * the stream rather than replaying a request on a different path. */
export function peerConnection(topology: Routes, control: Pick<Control, 'open'>, origin: string) {
  const peer = topology.next(origin);
  const path = topology.route(origin);
  if (!peer || !path) {
    return;
  }
  return () => {
    const stream = control.open(peer, path);
    const unsubscribe = topology.onChange(() => {
      if (topology.route(origin) !== path) {
        stream.destroy();
      }
    });
    stream.once('close', unsubscribe);
    return stream;
  };
}

export function connectPeer(topology: Routes, control: Pick<Control, 'open'>, origin: string, query: URLSearchParams): WebSocket {
  const createConnection = peerConnection(topology, control, origin);
  if (!createConnection) {
    throw new Error('Origin is offline');
  }
  const agent = new Agent();
  agent.createConnection = createConnection;
  return new WebSocket(`ws://peer.invalid/_federation/ws?${query}`, {
    agent,
    finishRequest: (req) => req.setTimeout(5000, () => req.destroy(new Error('Peer handshake timed out'))).end(),
    perMessageDeflate: false,
  });
}
