import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { EventSocket } from '../conversation-manager.js';
import { OriginObserver } from './observer.js';
import type { Register } from './observer.js';
import type { ClientRegistry, WsHandler } from '../ws-handler.js';
import type { UserProfiles } from '../user-profiles.js';
import type { WebSocketHeartbeat } from '../ws-heartbeat.js';
import { QueueLink } from './queue-link.js';
import type { ServeQueue } from './queue-link.js';
import { Control, controlPath } from './control.js';
import { Gateway } from './gateway.js';
import { ProfileStore } from './profile.js';
import { Surfaces } from './surfaces.js';
import type { ConversationDelivery } from '../conversation-message.js';
import type { Topology } from './topology.js';

type ServeAsset = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
type BrowserUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer, query: URLSearchParams) => void;

export class Federation {
  private readonly observers = new Map<string, OriginObserver>();
  private readonly surfaces: Surfaces;
  private readonly profiles?: ProfileStore;
  private readonly control: Control;
  private readonly links = new WebSocketServer({ noServer: true, clientTracking: false });
  private readonly internal = createServer();
  private readonly paths = new WeakMap<Duplex, ReadonlyArray<string>>();

  constructor(
    private readonly topology: Topology,
    clients: ClientRegistry,
    register: Register,
    delivery: ConversationDelivery,
    workQueue?: { serve: ServeQueue; connect: (link: QueueLink) => void },
    userProfiles?: UserProfiles,
    directoryChanged?: () => void,
  ) {
    if (topology.aggregates) {
      this.profiles = new ProfileStore(join(topology.stateDir, 'federation-profiles.json'));
    }
    this.control = new Control(
      topology,
      (spec, notify, source) => {
        if (this.observers.has(spec.watch)) {
          return;
        }
        const observer = new OriginObserver(spec, notify, clients, register, () => this.observers.delete(spec.watch));
        this.observers.set(spec.watch, observer);
        return {
          read: (query) => observer.read(query),
          close: observer.close,
          homeIcon: (svg) => {
            void userProfiles
              ?.saveProjectedIcon(spec.user, source, svg)
              .then((changed) => {
                if (changed) {
                  directoryChanged?.();
                }
              })
              .catch((error: unknown) => {
                console.warn('[federation] Failed to save projected icon:', error instanceof Error ? error.message : error);
              });
          },
        };
      },
      (peer, stream, path) =>
        this.surfaces.incoming(peer, stream, path, () => {
          this.paths.set(stream, path);
          this.internal.emit('connection', stream);
        }),
      (request) => delivery.receive(request),
      workQueue?.serve,
      userProfiles?.watchLocalIcon.bind(userProfiles),
    );
    if (topology.aggregates) {
      workQueue?.connect(new QueueLink(topology, this.control));
    }
    delivery.connect((origin, request) => this.control.dispatch(origin, request));
    this.surfaces = new Surfaces(topology, this.control);
  }

  /** Internal streams never enter the public router, even on keep-alive or upgrade. */
  start(wss: WebSocketServer, heartbeat: WebSocketHeartbeat, asset: ServeAsset, browser: BrowserUpgrade) {
    this.internal.on('request', (req, res) => {
      const path = this.paths.get(req.socket);
      if (!path) {
        res.writeHead(403).end();
        return;
      }
      if (this.surfaces.http(req, res, path)) {
        return;
      }
      void asset(req, res)
        .then((handled) => {
          if (!handled) {
            res.writeHead(404).end();
          }
        })
        .catch(() => res.destroy());
    });
    this.internal.on('upgrade', (req, socket, head) => {
      const path = this.paths.get(socket);
      const url = URL.parse(req.url ?? '/', 'http://localhost');
      if (!path || !url) {
        socket.destroy();
        return;
      }
      if (this.surfaces.upgrade(req, socket, head, url, path)) {
        return;
      }
      if (url.pathname === '/ws/browser') {
        browser(req, socket, head, url.searchParams);
        return;
      }
      const pending = this.observers.get(url.searchParams.get('watch') ?? '');
      if (url.pathname !== '/_federation/ws' || !pending?.canAttach(url.searchParams, path)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        heartbeat.track(ws);
        pending.attach(ws);
      });
    });
    this.control.transport.start();
  }

  gateway(ws: EventSocket, clientId: string, user: string, invites: boolean, local: WsHandler, autoAdvance: () => boolean) {
    if (this.profiles) {
      return new Gateway(this.topology, this.surfaces, this.profiles, this.control, ws, clientId, user, invites, local, autoAdvance);
    }
  }

  http(req: IncomingMessage, res: ServerResponse): boolean {
    if (req.url !== '/_federation/status') {
      return this.surfaces.http(req, res);
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' }).end();
    } else {
      const status = this.topology.status();
      const issues = [...status.issues, ...this.control.transport.issues()];
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({ ...status, issues }));
    }
    return true;
  }

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean {
    if (url.pathname !== controlPath) {
      return this.surfaces.upgrade(req, socket, head, url);
    }
    this.links.handleUpgrade(req, socket, head, (ws) => this.control.transport.accept(ws));
    return true;
  }

  close() {
    this.surfaces.close();
    this.control.transport.close();
    this.links.close();
    this.internal.close();
  }
}
