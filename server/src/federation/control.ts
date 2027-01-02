import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Value } from 'typebox/value';
import { WebSocket } from 'ws';
import type { Duplex } from 'node:stream';
import { isPimoteServerMessageEnvelope, MAX_AGENT_ICON_BYTES, resolveUserName } from '../../../shared/dist/index.js';
import { isCatalogRead } from './catalog.js';
import { projectUser } from './config.js';
import type { Peer } from './config.js';
import { offline, Requests } from './peer.js';
import { validTree } from './topology.js';
import type { Topology } from './topology.js';
import { Transport } from './transport.js';
import { originOf } from './identity.js';
import type { ServeQueue } from './queue-link.js';
import { dispatchSchema, queueWatchSchema, watchSchema } from './wire.js';
import type { Dispatch, Notice, Notify, QueueNotice, QueueSubscription, QueueWatch, Read, ReceiveDispatch, Reply, Subscription, Watch } from './wire.js';

export { controlPath } from './transport.js';
type Frame = Notice | QueueNotice;
type Publish = (frame: Frame) => void;
type Link = { requests: Requests; watches: Map<string, Publish> };
type HomeIcon = (svg: string | null) => void;
type BrowserSubscription = Subscription & { homeIcon?: HomeIcon };
type Served = { spec: Watch | QueueWatch; subscription: BrowserSubscription | QueueSubscription };

function isMessage(command: unknown) {
  return (
    !!command &&
    typeof command === 'object' &&
    'type' in command &&
    (command.type === 'message' || (command.type === 'start' && 'firstMessage' in command && !!command.firstMessage))
  );
}

function isRead(value: unknown): value is Read {
  return (
    isCatalogRead(value) ||
    (!!value && typeof value === 'object' && 'type' in value && (value.type === 'get_rotation' || value.type === 'list_repos' || value.type === 'list_workspace_parents'))
  );
}

function isNotice(value: unknown): value is Frame & { watch: string } {
  return (
    !!value &&
    typeof value === 'object' &&
    'watch' in value &&
    typeof value.watch === 'string' &&
    ('queueEvent' in value ||
      ('event' in value && typeof value.event === 'string') ||
      ('status' in value && (value.status === 'ready' || value.status === 'active' || value.status === 'closed')))
  );
}

/** Every hop binds a watch to one immutable source route. Reads, events and
 * release stay on that link; changing even a remote suffix retires the watch. */
export class Control {
  private readonly connections = new Map<Peer, Link>();
  readonly transport: Transport;

  constructor(
    private readonly topology: Topology,
    private readonly local: (spec: Watch, notify: Notify, source: string) => BrowserSubscription | undefined,
    incoming: (peer: Peer, stream: Duplex, path: ReadonlyArray<string>) => void,
    private readonly receive?: ReceiveDispatch,
    private readonly serveQueue?: ServeQueue,
    private readonly watchLocalIcon?: (user: string, send: HomeIcon) => () => void,
  ) {
    this.transport = new Transport(topology, (peer, socket) => this.connect(peer, socket), incoming);
  }

  open(peer: Peer, path: ReadonlyArray<string>) {
    return this.transport.open(peer, path);
  }

  private subscribe(spec: Watch | QueueWatch, notify: Publish) {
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
      requests,
      close: () => {
        if (watches.delete(watch) && requests.socket.readyState === WebSocket.OPEN) {
          requests.socket.send(JSON.stringify({ watch, close: true }));
        }
      },
    };
  }

  watch(spec: Watch, notify: Notify): BrowserSubscription | undefined {
    const link = this.subscribe(spec, (frame) => {
      if (!('queueEvent' in frame)) {
        notify(frame);
      }
    });
    if (!link) {
      return;
    }
    const { watch, path, user, origin } = spec;
    const { socket } = link.requests;
    const homeIcon: HomeIcon = (svg) => {
      if (socket.readyState === WebSocket.OPEN && this.topology.supportsHomeIcons(origin) && (svg === null || Buffer.byteLength(svg) <= MAX_AGENT_ICON_BYTES)) {
        socket.send(JSON.stringify({ watch, homeIcon: svg }));
      }
    };
    // Only a browser's home supplies an icon. Relays forward updates on the
    // same subscription without consulting their own profiles.
    const stop = path[0] === this.topology.id && this.topology.supportsHomeIcons(origin) ? this.watchLocalIcon?.(user, homeIcon) : undefined;
    return {
      read: (read) => link.requests.send({ watch, read }),
      homeIcon,
      close: () => {
        stop?.();
        link.close();
      },
    };
  }

  watchQueue(spec: QueueWatch, notify: (notice: QueueNotice) => void): QueueSubscription | undefined {
    const path = this.topology.queueRoute(spec.origin);
    if (!path) {
      return;
    }
    const link = this.subscribe(spec, (frame) => {
      if ('queueEvent' in frame) {
        notify(frame);
      } else if ('status' in frame && frame.status === 'closed') {
        notify({ status: 'closed' });
      }
    });
    if (!link) {
      return;
    }
    const pending = new Set<string>();
    return {
      request: async (command) => {
        if (isMessage(command) && !isDeepStrictEqual(path, this.topology.messageRoute(spec.origin)?.path)) {
          return offline;
        }
        const id = randomUUID();
        pending.add(id);
        try {
          return await link.requests.send({ watch: spec.watch, command: command ?? null }, id);
        } finally {
          pending.delete(id);
        }
      },
      close: () => {
        link.close();
        for (const id of pending) {
          link.requests.receive({ ...offline, id });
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
      originOf(request.sender.conversationId) !== path[0] ||
      !request.message.trim() ||
      (request.type === 'sendMessage' && originOf(request.conversationId) !== origin)
    ) {
      return offline;
    }
    if (origin !== this.topology.id) {
      return this.forward(path, request);
    }
    return this.receive?.(request) ?? offline;
  }

  private serve(peer: Peer, spec: Watch | QueueWatch, notify: Publish) {
    const { path, origin, user } = spec;
    if (path.at(-1) !== origin || !this.topology.accept(peer, path, spec.shareManager ? 'manager' : 'data') || resolveUserName(user) !== user) {
      return;
    }
    if ('interpreterId' in spec) {
      if (origin !== this.topology.id) {
        return this.watchQueue(spec, notify);
      }
      return this.serveQueue?.(
        { user: projectUser(this.topology.users, path[0], user), origin: path[0], interpreterId: spec.interpreterId, shareManager: spec.shareManager },
        (event) => notify({ queueEvent: event ?? null }),
      );
    }
    if (!spec.clientId.startsWith(`${path[0]}:`)) {
      return;
    }
    if (origin !== this.topology.id) {
      return this.watch(spec, notify);
    }
    return this.local({ ...spec, user: projectUser(this.topology.users, path[0], user) }, notify, `${path[0]}:${user}`);
  }

  private connect(peer: Peer, socket: WebSocket) {
    const served = new Map<string, Served>();
    const watches = new Map<string, Publish>();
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
      send(this.topology.advertise(peer, !!this.serveQueue));
      for (const [watch, { spec }] of served) {
        const lostQueue = 'interpreterId' in spec && spec.origin !== this.topology.id && !this.topology.queueRoute(spec.origin);
        if (lostQueue || !this.topology.accept(peer, spec.path, spec.shareManager ? 'manager' : 'data')) {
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
        if ('homeIcon' in message) {
          const subscription = served.get(watch)?.subscription;
          if (subscription && 'homeIcon' in subscription && (message.homeIcon === null || typeof message.homeIcon === 'string')) {
            subscription.homeIcon?.(message.homeIcon);
          }
          return;
        }
        if ('id' in message && typeof message.id === 'string') {
          const entry = served.get(watch);
          if ('command' in message) {
            const { command, id } = message;
            if (!entry || !('request' in entry.subscription) || (isMessage(command) && !this.topology.accept(peer, entry.spec.path, 'messages'))) {
              send({ ...offline, id });
              return;
            }
            void entry.subscription.request(command).then(
              (reply) => send({ ...reply, id }),
              () => send({ success: false, id, error: 'Remote queue request failed' }),
            );
            return;
          }
          if ('read' in message && isRead(message.read)) {
            const result = entry && 'read' in entry.subscription ? entry.subscription.read(message.read) : offline;
            void Promise.resolve(result).then((reply) => send({ ...reply, id: message.id }));
            return;
          }
        }
        if ((!Value.Check(watchSchema, message) && !Value.Check(queueWatchSchema, message)) || served.has(watch)) {
          socket.close(1008);
          return;
        }
        const notify: Publish = (notice) => {
          if ('queueEvent' in notice) {
            queueMicrotask(() => {
              if (served.get(watch)?.spec === message) {
                send({ watch, queueEvent: notice.queueEvent });
              }
            });
            return;
          }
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
