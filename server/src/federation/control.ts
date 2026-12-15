import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import { isPimoteServerMessageEnvelope } from '../../../shared/dist/index.js';
import { startWebSocketHeartbeat } from '../ws-heartbeat.js';
import { isCatalogRead } from './catalog.js';
import type { WsHandler } from '../ws-handler.js';
import type { Peer } from './config.js';
import { authorize, offline, Requests } from './peer.js';
import { validTree } from './topology.js';
import type { Topology } from './topology.js';
import type { Address, Read, Query, Reply } from './wire.js';

type LocalRead = (clientId: string, user: string, read: Read) => ReturnType<WsHandler['readContribution']>;

function isQuery(value: unknown): value is Query & { id: string } {
  return (
    !!value &&
    typeof value === 'object' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'user' in value &&
    typeof value.user === 'string' &&
    'clientId' in value &&
    typeof value.clientId === 'string' &&
    'origin' in value &&
    typeof value.origin === 'string' &&
    'via' in value &&
    Array.isArray(value.via) &&
    value.via.every((item) => typeof item === 'string') &&
    'read' in value &&
    (isCatalogRead(value.read) ||
      (!!value.read &&
        typeof value.read === 'object' &&
        'type' in value.read &&
        (value.read.type === 'get_rotation' || value.read.type === 'list_repos' || value.read.type === 'list_workspace_parents')))
  );
}

export const controlPath = '/_federation/control/v1';

/** One subscription per configured edge, independent of browsers. Only
 * read-only operations share this socket; mutations are never queued here. */
export class Control {
  private readonly connections = new Map<Peer, Requests>();
  private readonly clients = new Set<WebSocket>();
  private readonly heartbeat = startWebSocketHeartbeat({ clients: this.clients }, 20_000);
  private readonly retries = new Set<NodeJS.Timeout>();
  private closed = false;

  constructor(
    private readonly topology: Topology,
    private readonly local: LocalRead,
  ) {}

  start() {
    for (const peer of this.topology.peers) {
      this.connect(peer);
    }
  }

  private connect(peer: Peer) {
    const url = new URL(controlPath, peer.url);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${peer.token}` }, handshakeTimeout: 5000, perMessageDeflate: false });
    const requests = new Requests(socket, 15_000);
    this.connections.set(peer, requests);
    const firstTree = setTimeout(() => socket.terminate(), 6000).unref();
    socket.on('open', () => {
      this.clients.add(socket);
      this.heartbeat.track(socket);
    });
    socket.on('message', (data) => {
      try {
        const message: unknown = JSON.parse(data.toString());
        if (validTree(message)) {
          clearTimeout(firstTree);
          this.topology.update(peer, message);
        } else if (isPimoteServerMessageEnvelope(message) && !('type' in message)) {
          requests.receive(message);
        } else {
          socket.terminate();
        }
      } catch {
        socket.terminate();
      }
    });
    socket.once('close', () => {
      clearTimeout(firstTree);
      this.clients.delete(socket);
      this.connections.delete(peer);
      if (this.closed) {
        return;
      }
      this.topology.update(peer);
      const timer = setTimeout(() => {
        this.retries.delete(timer);
        this.connect(peer);
      }, this.topology.retryMs).unref();
      this.retries.add(timer);
    });
  }

  accept(socket: WebSocket, req: IncomingMessage) {
    socket.on('error', () => socket.terminate());
    const publish = () => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(this.topology.advertise()));
      }
    };
    socket.once('close', this.topology.onChange(publish));
    publish();
    socket.on('message', (data) => {
      try {
        const query: unknown = JSON.parse(data.toString());
        if (!isQuery(query)) {
          socket.close(1008);
          return;
        }
        const user = authorize(this.topology, req, query.user);
        if (!user || query.via.includes(this.topology.id)) {
          socket.send(JSON.stringify({ ...offline, id: query.id }));
          return;
        }
        void this.read({ ...query, user }, query.read, query.via).then((reply) => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ ...reply, id: query.id }));
          }
        });
      } catch {
        socket.close(1008);
      }
    });
  }

  async read({ origin, clientId, user }: Address, read: Read, via: Array<string> = []): Promise<Reply> {
    if (origin === this.topology.id) {
      try {
        return { success: true, data: await this.local(clientId, user, read) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Peer read failed' };
      }
    }
    const next = this.topology.next(origin);
    const requests = next && this.connections.get(next);
    return requests ? requests.send({ origin, user, clientId, read, via: [...via, this.topology.id] }) : offline;
  }

  close() {
    this.closed = true;
    this.heartbeat.stop();
    for (const timer of this.retries) {
      clearTimeout(timer);
    }
    for (const { socket } of this.connections.values()) {
      socket.terminate();
    }
  }
}
