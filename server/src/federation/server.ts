import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { WebSocket, WebSocketServer } from 'ws';
import type { ClientRegistry, WsHandler } from '../ws-handler.js';
import type { WebSocketHeartbeat } from '../ws-heartbeat.js';
import { Control, controlPath } from './control.js';
import { Gateway } from './gateway.js';
import { authorize } from './peer.js';
import { ProfileStore } from './profile.js';
import { Surfaces } from './surfaces.js';
import type { Topology } from './topology.js';

export class Federation {
  private readonly surfaces: Surfaces;
  private readonly profiles?: ProfileStore;
  private readonly control: Control;

  constructor(
    private readonly topology: Topology,
    clients: ClientRegistry,
  ) {
    this.surfaces = new Surfaces(topology);
    if (topology.aggregates) {
      this.profiles = new ProfileStore(join(topology.stateDir, 'federation-profiles.json'));
    }
    this.control = new Control(topology, async (id, user, read) => {
      const observer = clients.get(id);
      if (!observer) {
        throw new Error('Observer disconnected');
      }
      return observer.readContribution(read, user);
    });
  }

  start() {
    this.control.start();
  }

  gateway(ws: WebSocket, clientId: string, user: string, invites: boolean, local: WsHandler, autoAdvance: () => boolean) {
    if (this.profiles) {
      return new Gateway(this.topology, this.surfaces, this.profiles, this.control, ws, clientId, user, invites, local, autoAdvance);
    }
  }

  http(req: IncomingMessage, res: ServerResponse): boolean {
    if (req.url !== '/_federation/tree') {
      return this.surfaces.http(req, res);
    }
    if (req.method !== 'GET' || authorize(this.topology, req) === undefined) {
      res.writeHead(403).end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(this.topology.advertise()));
    }
    return true;
  }

  upgrade(wss: WebSocketServer, heartbeat: WebSocketHeartbeat, req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean {
    if (url.pathname === controlPath) {
      if (authorize(this.topology, req) === undefined) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return true;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        heartbeat.track(ws);
        this.control.accept(ws, req);
      });
      return true;
    }
    if (this.surfaces.upgrade(req, socket, head, url)) {
      return true;
    }
    if (url.pathname !== '/_federation/ws') {
      return false;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    return true;
  }

  close() {
    this.surfaces.close();
    this.control.close();
  }
}
