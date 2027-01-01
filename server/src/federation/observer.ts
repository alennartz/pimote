import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import type { EventSocket } from '../conversation-manager.js';
import type { ClientRegistry, WsHandler } from '../ws-handler.js';
import { isPimoteServerMessageEnvelope } from '../../../shared/dist/index.js';
import type { PimoteCommand, PimoteEvent } from '../../../shared/dist/index.js';
import { isDeepStrictEqual } from 'node:util';
import type { Control } from './control.js';
import { connectPeer, offline, Requests } from './peer.js';
import type { Topology } from './topology.js';
import type { Notice, Notify, Read, Subscription, Watch } from './wire.js';

export type Register = (socket: EventSocket & { close(): void }, spec: Watch) => WsHandler;

/** The handler and its identity outlive the switch from passive to interactive
 * delivery. Losing either transport releases this tab, not the shared link. */
export class OriginObserver implements Subscription, EventSocket {
  private readonly handler: WsHandler;
  private socket?: WebSocket;
  private closed = false;

  constructor(
    private readonly spec: Watch,
    private readonly notify: Notify,
    private readonly clients: ClientRegistry,
    register: Register,
    private readonly remove: () => void,
  ) {
    this.handler = register(this, spec);
    if (spec.resume.length || spec.protectedArchives?.length) {
      void this.handler.resumePeerConversations(spec.resume, spec.protectedArchives).then(() => {
        if (!this.closed) {
          notify({ status: 'ready' });
        }
      }, this.close);
    } else {
      notify({ status: 'ready' });
    }
  }

  get readyState() {
    return this.closed ? WebSocket.CLOSED : (this.socket?.readyState ?? WebSocket.OPEN);
  }

  send(event: string, callback?: (error?: Error) => void) {
    if (this.socket) {
      this.socket.send(event, callback);
    } else if (!this.closed) {
      this.notify({ event });
      callback?.();
    }
  }

  canAttach(query: URLSearchParams, path: ReadonlyArray<string>) {
    return !this.closed && !this.socket && isDeepStrictEqual(this.spec.path, path) && this.spec.clientId === query.get('clientId');
  }

  attach(socket: WebSocket) {
    this.socket = socket;
    this.notify({ status: 'active' });
    socket.on('error', this.close);
    socket.once('close', this.close);
    socket.on('message', (data) => {
      void this.handler.handleMessage(data.toString()).catch(this.close);
    });
  }

  async read(read: Read) {
    try {
      return { success: true, data: await this.handler.readContribution(read, this.spec.user) };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Peer read failed' };
    }
  }

  readonly close = () => {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.remove();
    this.socket?.terminate();
    if (this.clients.get(this.spec.clientId) === this.handler) {
      this.clients.delete(this.spec.clientId);
      this.handler.cleanup();
    }
    this.notify({ status: 'closed' });
  };
}

class Signal {
  resolve!: (ok: boolean) => void;
  readonly promise = new Promise<boolean>((resolve) => {
    this.resolve = resolve;
  });
}

/** Reads and live membership require only the control link. The first native
 * command upgrades this same observer, including its existing listing pin. */
export class Observer {
  private readonly ready = new Signal();
  private readonly active = new Signal();
  private readonly subscription?: Subscription;
  private connection?: Promise<Requests | undefined>;
  private requests?: Requests;
  private closed = false;
  private readonly watch = randomUUID();

  constructor(
    readonly route: ReadonlyArray<string>,
    private readonly topology: Topology,
    private readonly control: Control,
    private readonly address: Omit<Watch, 'path' | 'watch'>,
    private readonly event: (event: PimoteEvent) => void,
    private readonly lost: () => void,
  ) {
    this.subscription = control.watch({ ...address, path: [...route], watch: this.watch }, (notice) => this.receive(notice));
    if (!this.subscription) {
      queueMicrotask(lost);
    }
  }

  private receive(notice: Notice) {
    if ('event' in notice) {
      this.frame(notice.event);
    } else if (notice.status === 'closed') {
      this.lost();
    } else if (notice.status === 'ready') {
      this.ready.resolve(true);
    } else {
      this.active.resolve(true);
    }
  }

  private frame(raw: string) {
    if (this.closed) {
      return;
    }
    try {
      const message: unknown = JSON.parse(raw);
      if (isPimoteServerMessageEnvelope(message)) {
        if ('type' in message) {
          this.event(message);
        } else {
          this.requests?.receive(message);
        }
      }
    } catch {
      this.lost();
    }
  }

  private async connect() {
    if (!(await this.ready.promise) || this.closed) {
      return;
    }
    const { origin, clientId } = this.address;
    if (this.topology.route(origin) !== this.route) {
      return;
    }
    const socket = connectPeer(this.topology, this.control, origin, new URLSearchParams({ clientId, watch: this.watch }));
    this.requests = new Requests(socket, 120_000);
    const opened = new Signal();
    socket.once('open', () => {
      // Drain all pre-upgrade pushes before processing any dedicated frames.
      socket.pause();
      opened.resolve(true);
    });
    socket.once('close', () => {
      opened.resolve(false);
      this.lost();
    });
    socket.on('message', (data) => this.frame(data.toString()));
    if ((await opened.promise) && (await this.active.promise) && !this.closed) {
      socket.resume();
      return this.requests;
    }
  }

  async read(read: Read) {
    const reply = await this.subscription?.read(read);
    return this.closed || !reply ? offline : reply;
  }

  async send(command: PimoteCommand, id?: string) {
    if (!this.connection) {
      const timer = setTimeout(this.lost, 15_000).unref();
      this.connection = this.connect()
        .catch(() => {
          this.lost();
          return undefined;
        })
        .finally(() => clearTimeout(timer));
    }
    const requests = await this.connection;
    return !this.closed && requests ? requests.send(command, id) : offline;
  }

  close() {
    this.closed = true;
    this.ready.resolve(false);
    this.active.resolve(false);
    this.subscription?.close();
    this.requests?.socket.terminate();
  }
}
