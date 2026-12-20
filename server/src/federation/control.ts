import { Value } from 'typebox/value';
import { WebSocket } from 'ws';
import type { Duplex } from 'node:stream';
import { isPimoteServerMessageEnvelope } from '../../../shared/dist/index.js';
import { isCatalogRead } from './catalog.js';
import { projectUser } from './config.js';
import type { Peer } from './config.js';
import { resolveUserName } from '../user-profiles.js';
import { offline, Requests } from './peer.js';
import { validTree } from './topology.js';
import type { Topology } from './topology.js';
import { Transport } from './transport.js';
import { originOf } from './identity.js';
import { dispatchSchema, watchSchema } from './wire.js';
import type { Dispatch, Notice, Notify, Read, ReceiveDispatch, Reply, Subscription, Watch } from './wire.js';

export { controlPath } from './transport.js';
type Link = { requests: Requests; watches: Map<string, Notify> };
type Served = { spec: Watch; subscription: Subscription };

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

/** Every hop binds a watch to one immutable source route. Reads, events and
 * release stay on that link; changing even a remote suffix retires the watch. */
export class Control {
  private readonly connections = new Map<Peer, Link>();
  readonly transport: Transport;

  constructor(
    private readonly topology: Topology,
    private readonly local: (spec: Watch, notify: Notify) => Subscription | undefined,
    incoming: (peer: Peer, stream: Duplex, path: ReadonlyArray<string>) => void,
    private readonly receive?: ReceiveDispatch,
  ) {
    this.transport = new Transport(topology, (peer, socket) => this.connect(peer, socket), incoming);
  }

  open(peer: Peer, path: ReadonlyArray<string>) {
    return this.transport.open(peer, path);
  }

  watch(spec: Watch, notify: Notify): Subscription | undefined {
    const { origin, watch } = spec;
    const next = this.topology.next(origin);
    const link = next && this.connections.get(next);
    if (!link || link.requests.socket.readyState !== WebSocket.OPEN || link.watches.has(watch)) {
      return;
    }
    const { requests, watches } = link;
    watches.set(watch, notify);
    requests.socket.send(JSON.stringify(spec));
    return {
      read: (read) => requests.send({ watch, read }),
      close: () => {
        if (watches.delete(watch) && requests.socket.readyState === WebSocket.OPEN) {
          requests.socket.send(JSON.stringify({ watch, close: true }));
        }
      },
    };
  }

  dispatch(origin: string, request: Dispatch): Promise<Reply> {
    const path = request.type === 'sendMessage' ? this.topology.messageRoute(origin)?.path : this.topology.sharesManager(origin) && this.topology.route(origin);
    return path ? this.forward(path, request) : Promise.resolve(offline);
  }

  private forward(path: ReadonlyArray<string>, dispatch: Dispatch): Promise<Reply> {
    const next = path[path.indexOf(this.topology.id) + 1];
    const peer = this.topology.peers.find(({ id }) => id === next);
    return (peer && this.connections.get(peer)?.requests.send({ path, dispatch })) ?? Promise.resolve(offline);
  }

  private async deliver(peer: Peer, path: ReadonlyArray<string>, request: Dispatch): Promise<Reply> {
    const origin = path.at(-1);
    if (
      !this.topology.accept(peer, path, request.type === 'sendMessage' ? 'messages' : 'manager') ||
      originOf(request.sender.sessionId) !== path[0] ||
      !request.message.trim() ||
      (request.type === 'sendMessage' && originOf(request.sessionId) !== origin)
    ) {
      return offline;
    }
    if (origin !== this.topology.id) {
      return this.forward(path, request);
    }
    return this.receive?.(request) ?? offline;
  }

  private serve(peer: Peer, spec: Watch, notify: Notify) {
    const { path, origin, clientId, user } = spec;
    if (
      path.at(-1) !== origin ||
      !this.topology.accept(peer, path, spec.shareManager ? 'manager' : 'data') ||
      !clientId.startsWith(`${path[0]}:`) ||
      resolveUserName(user) !== user
    ) {
      return;
    }
    if (origin !== this.topology.id) {
      return this.watch(spec, notify);
    }
    return this.local({ ...spec, user: projectUser(this.topology.users, path[0], user) }, notify);
  }

  private connect(peer: Peer, socket: WebSocket) {
    const served = new Map<string, Served>();
    const watches = new Map<string, Notify>();
    const requests = new Requests(socket, 15_000);
    this.connections.set(peer, { requests, watches });
    const send = (message: unknown) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(message));
      }
    };
    const release = (watch: string) => {
      const entry = served.get(watch);
      served.delete(watch);
      entry?.subscription.close();
    };
    const publish = () => {
      send(this.topology.advertise(peer));
      for (const [watch, { spec }] of served) {
        if (!this.topology.accept(peer, spec.path, spec.shareManager ? 'manager' : 'data')) {
          release(watch);
          send({ watch, status: 'closed' });
        }
      }
    };
    const unsubscribe = this.topology.onChange(publish);
    const firstTree = setTimeout(() => socket.terminate(), 6000).unref();
    socket.once('close', () => {
      clearTimeout(firstTree);
      unsubscribe();
      this.connections.delete(peer);
      this.topology.update(peer);
      for (const watch of served.keys()) {
        release(watch);
      }
      for (const notify of watches.values()) {
        notify({ status: 'closed' });
      }
    });
    publish();
    socket.on('message', (data, binary) => {
      if (binary) {
        return;
      }
      try {
        const message: unknown = JSON.parse(data.toString());
        if (isNotice(message)) {
          watches.get(message.watch)?.(message);
          return;
        }
        if (validTree(message) && message.id === peer.id) {
          clearTimeout(firstTree);
          this.topology.update(peer, message);
          return;
        }
        if (Value.Check(dispatchSchema, message)) {
          void this.deliver(peer, message.path, message.dispatch).then(
            (reply) => send({ ...reply, id: message.id }),
            () => send({ success: false, id: message.id, error: 'Remote dispatch failed' }),
          );
          return;
        }
        if (isPimoteServerMessageEnvelope(message) && !('type' in message)) {
          requests.receive(message);
          return;
        }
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
          const result = served.get(watch)?.subscription.read(message.read) ?? offline;
          void Promise.resolve(result).then((reply) => send({ ...reply, id: message.id }));
          return;
        }
        if (!Value.Check(watchSchema, message) || served.has(watch)) {
          socket.close(1008);
          return;
        }
        const notify: Notify = (notice) => {
          if ('status' in notice && notice.status === 'closed') {
            if (!served.has(watch)) {
              return;
            }
            release(watch);
          }
          send({ ...notice, watch });
        };
        const subscription = this.serve(peer, message, notify);
        if (subscription) {
          served.set(watch, { spec: message, subscription });
        } else {
          send({ watch, status: 'closed' });
        }
      } catch {
        socket.close(1008);
      }
    });
  }
}
