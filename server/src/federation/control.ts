import { Value } from 'typebox/value';
import { WebSocket } from 'ws';
import { isPimoteServerMessageEnvelope } from '../../../shared/dist/index.js';
import { startWebSocketHeartbeat } from '../ws-heartbeat.js';
import { isCatalogRead } from './catalog.js';
import { projectUser } from './config.js';
import type { Peer } from './config.js';
import { resolveUserName } from '../user-profiles.js';
import { offline, Requests } from './peer.js';
import { validTree } from './topology.js';
import type { Topology } from './topology.js';
import { watchSchema } from './wire.js';
import type { Notice, Notify, Read, Subscription, Watch } from './wire.js';

type Link = { requests: Requests; watches: Map<string, Notify> };

function isRead(value: unknown): value is Read {
  return (
    isCatalogRead(value) ||
    (!!value && typeof value === 'object' && 'type' in value && (value.type === 'get_rotation' || value.type === 'list_repos' || value.type === 'list_workspace_parents'))
  );
}

function isNotice(value: unknown): value is Notice & { watch: string } {
  return (
    !!value &&
    typeof value === 'object' &&
    'watch' in value &&
    typeof value.watch === 'string' &&
    (('event' in value && typeof value.event === 'string') || ('status' in value && (value.status === 'ready' || value.status === 'active' || value.status === 'closed')))
  );
}

export const controlPath = '/_federation/control/v2';

/** A watch binds reads and passive events to one tab on one route. Opening,
 * reading and releasing travel in order on the same link at every hop. */
export class Control {
  private readonly connections = new Map<Peer, Link>();
  private readonly clients = new Set<WebSocket>();
  private readonly heartbeat = startWebSocketHeartbeat({ clients: this.clients }, 20_000);
  private readonly retries = new Set<NodeJS.Timeout>();
  private closed = false;

  constructor(
    private readonly topology: Topology,
    private readonly local: (spec: Watch, notify: Notify) => Subscription | undefined,
  ) {}

  start() {
    for (const peer of this.topology.peers) {
      this.connect(peer);
    }
  }

  private connect(peer: Peer) {
    const url = new URL(controlPath, peer.url);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url, { headers: peer.headers, handshakeTimeout: 5000, perMessageDeflate: false });
    const requests = new Requests(socket, 15_000);
    const watches = new Map<string, Notify>();
    this.connections.set(peer, { requests, watches });
    const firstTree = setTimeout(() => socket.terminate(), 6000).unref();
    socket.on('open', () => {
      this.clients.add(socket);
      this.heartbeat.track(socket);
    });
    socket.on('message', (data) => {
      try {
        const message: unknown = JSON.parse(data.toString());
        if (isNotice(message)) {
          watches.get(message.watch)?.(message);
        } else if (validTree(message)) {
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
      if (!this.closed) {
        this.topology.update(peer);
        const timer = setTimeout(() => {
          this.retries.delete(timer);
          this.connect(peer);
        }, this.topology.retryMs).unref();
        this.retries.add(timer);
      }
      for (const notify of watches.values()) {
        notify({ status: 'closed' });
      }
    });
  }

  watch(spec: Watch, notify: Notify): Subscription | undefined {
    const { origin, watch } = spec;
    const next = this.topology.next(origin);
    const link = next && this.connections.get(next);
    if (!next || !link || link.requests.socket.readyState !== WebSocket.OPEN || link.watches.has(watch)) {
      return;
    }
    const { requests, watches } = link;
    watches.set(watch, notify);
    const user = projectUser(next, this.topology.id, spec.user);
    requests.socket.send(JSON.stringify({ ...spec, user, via: [...spec.via, this.topology.id] }));
    return {
      read: (read) => requests.send({ watch, read }),
      close: () => {
        if (watches.delete(watch) && requests.socket.readyState === WebSocket.OPEN) {
          requests.socket.send(JSON.stringify({ watch, close: true }));
        }
      },
    };
  }

  accept(socket: WebSocket) {
    const watches = new Map<string, Subscription>();
    const send = (message: unknown) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(message));
      }
    };
    const release = (watch: string) => {
      const subscription = watches.get(watch);
      watches.delete(watch);
      subscription?.close();
    };
    socket.on('error', () => socket.terminate());
    socket.once(
      'close',
      this.topology.onChange(() => send(this.topology.advertise())),
    );
    socket.once('close', () => {
      for (const watch of watches.keys()) {
        release(watch);
      }
    });
    send(this.topology.advertise());
    socket.on('message', (data) => {
      try {
        const message: unknown = JSON.parse(data.toString());
        if (!message || typeof message !== 'object' || !('watch' in message) || typeof message.watch !== 'string') {
          socket.close(1008);
          return;
        }
        const { watch } = message;
        if ('close' in message && message.close === true) {
          release(watch);
          return;
        }
        if ('id' in message && typeof message.id === 'string' && 'read' in message && isRead(message.read)) {
          const result = watches.get(watch)?.read(message.read) ?? offline;
          void Promise.resolve(result).then((reply) => send({ ...reply, id: message.id }));
          return;
        }
        if (!Value.Check(watchSchema, message) || watches.has(watch)) {
          socket.close(1008);
          return;
        }
        if (message.via.includes(this.topology.id)) {
          send({ watch, status: 'closed' });
          return;
        }
        const notify: Notify = (notice) => {
          if ('status' in notice && notice.status === 'closed') {
            release(watch);
          }
          send({ ...notice, watch });
        };
        const spec = { ...message, user: resolveUserName(message.user) };
        const subscription = spec.origin === this.topology.id ? this.local(spec, notify) : this.watch(spec, notify);
        if (subscription) {
          watches.set(watch, subscription);
        } else {
          notify({ status: 'closed' });
        }
      } catch {
        socket.close(1008);
      }
    });
  }

  close() {
    this.closed = true;
    this.heartbeat.stop();
    for (const timer of this.retries) {
      clearTimeout(timer);
    }
    for (const { requests } of this.connections.values()) {
      requests.socket.terminate();
    }
  }
}
