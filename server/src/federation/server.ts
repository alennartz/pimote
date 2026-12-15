import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { WebSocket, WebSocketServer } from 'ws';
import { Gateway } from './gateway.js';
import { relay } from './peer.js';
import { ProfileStore } from './profile.js';
import { Surfaces } from './surfaces.js';
import type { Topology } from './topology.js';

export class Federation {
  private readonly surfaces: Surfaces;
  private readonly profiles?: ProfileStore;

  constructor(private readonly topology: Topology) {
    this.surfaces = new Surfaces(topology);
    if (topology.aggregates) {
      this.profiles = new ProfileStore(join(topology.stateDir, 'federation-profiles.json'));
    }
  }

  gateway(ws: WebSocket, clientId: string, user: string, invites: boolean, local: (raw: string) => Promise<void>) {
    if (this.profiles) {
      return new Gateway(this.topology, this.surfaces, this.profiles, ws, clientId, user, invites, local);
    }
  }

  private authorize(req: IncomingMessage, user: string) {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      return;
    }
    return this.topology.accept(header.slice(7), user);
  }

  http(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.surfaces.http(req, res)) {
      return true;
    }
    if (req.url !== '/_federation/tree') {
      return false;
    }
    if (req.method !== 'GET' || this.authorize(req, '') === undefined) {
      res.writeHead(403).end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(this.topology.advertise()));
    }
    return true;
  }

  upgrade(wss: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean {
    if (url.pathname === '/ws/browser') {
      return this.surfaces.upgrade(req, socket, head, url);
    }
    if (url.pathname !== '/_federation/ws') {
      return false;
    }
    if (url.searchParams.getAll('via').includes(this.topology.id)) {
      socket.end('HTTP/1.1 508 Loop Detected\r\nConnection: close\r\n\r\n');
      return true;
    }
    const origin = req.headers['x-pimote-origin'];
    const user = this.authorize(req, url.searchParams.get('user') ?? 'default');
    if (typeof origin !== 'string' || user === undefined || (origin !== this.topology.id && !this.topology.next(origin))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return true;
    }
    url.searchParams.set('user', user);
    req.url = url.pathname + url.search;
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (origin === this.topology.id) {
        wss.emit('connection', ws, req);
      } else {
        relay(this.topology, origin, ws, url.searchParams);
      }
    });
    return true;
  }

  close() {
    this.surfaces.close();
    this.topology.close();
  }
}
