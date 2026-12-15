import { WebSocket } from 'ws';
import { isPimoteServerMessageEnvelope } from '../../../shared/dist/index.js';
import type { PimoteCommand, PimoteEvent } from '../../../shared/dist/index.js';
import type { WsHandler } from '../ws-handler.js';
import { catalogReader } from './catalog.js';
import type { Peer } from './config.js';
import type { Control } from './control.js';
import { destination, fromOrigin, projectReply, toOrigin } from './frames.js';
import { connectPeer, Requests, offline } from './peer.js';
import { Profile } from './profile.js';
import type { ProfileStore } from './profile.js';
import type { Surfaces } from './surfaces.js';
import type { Topology } from './topology.js';
import type { Read, Reply, Request, Send } from './wire.js';
import { Workspaces } from './workspaces.js';

type Observer = { route: Peer; requests: Requests; ready: Promise<boolean> };

/** One browser's effective context. The native handler keeps local commands,
 * responses and session events unless composition or delegation is needed. */
export class Gateway {
  private readonly workspaces: Workspaces;
  private readonly profile: Profile;
  private readonly peers = new Map<string, Observer>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly peerClientId: string;
  private readonly query: URLSearchParams;
  private readonly send: Send;

  constructor(
    private readonly topology: Topology,
    private readonly surfaces: Surfaces,
    store: ProfileStore,
    private readonly control: Control,
    ws: WebSocket,
    private readonly clientId: string,
    private readonly user: string,
    invites: boolean,
    private readonly local: Pick<WsHandler, 'readContribution' | 'viewSession'>,
    autoAdvance: () => boolean,
  ) {
    this.peerClientId = `${topology.id}:${clientId}`;
    this.query = new URLSearchParams({ clientId: this.peerClientId, user, sessionInvites: invites ? '1' : '0' });
    const origins = () => ['', ...this.peers.keys()];
    this.send = (event) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(event));
      }
    };
    this.workspaces = new Workspaces(
      this.send,
      this.request,
      origins,
      catalogReader((origin, query) => this.read(origin, query)),
    );
    this.profile = new Profile(this.send, this.request, origins, store, user, autoAdvance);
    const unsubscribe = topology.onChange(this.reconcile);
    this.reconcile();
    ws.once('close', () => {
      unsubscribe();
      this.profile.close();
      for (const retry of this.retries.values()) {
        clearTimeout(retry);
      }
      for (const { requests } of this.peers.values()) {
        requests.socket.terminate();
      }
      this.peers.clear();
    });
  }

  private readonly reconcile = () => {
    for (const [origin, peer] of this.peers) {
      if (this.topology.next(origin) !== peer.route) {
        this.drop(origin, peer);
      }
    }
    for (const origin of this.topology.routes()) {
      if (this.peers.has(origin) || this.retries.has(origin)) {
        continue;
      }
      const route = this.topology.next(origin);
      if (!route) {
        continue;
      }
      const socket = connectPeer(this.topology, origin, this.query);
      const ready = new Promise<boolean>((resolve) => {
        socket.once('open', () => resolve(true));
        socket.once('close', () => resolve(false));
      });
      const requests = new Requests(socket, 120_000);
      const peer = { route, requests, ready };
      this.peers.set(origin, peer);
      socket.on('message', (data) => {
        if (this.peers.get(origin) !== peer) {
          return;
        }
        try {
          this.receive(origin, requests, data.toString());
        } catch (error) {
          console.error('[pimote] Invalid observer reply', error);
          socket.terminate();
        }
      });
      socket.once('close', () => {
        if (this.peers.get(origin) !== peer) {
          return;
        }
        this.drop(origin, peer);
        this.retries.set(
          origin,
          setTimeout(() => {
            this.retries.delete(origin);
            this.reconcile();
          }, this.topology.retryMs).unref(),
        );
      });
    }
    this.workspaces.changed();
  };

  private drop(origin: string, peer: Observer) {
    this.peers.delete(origin);
    peer.requests.socket.terminate();
    this.profile.disconnected(origin);
    this.workspaces.changed();
  }

  event(event: PimoteEvent, origin = '') {
    return this.profile.event(origin, event) || this.workspaces.event(origin, event);
  }

  private receive(origin: string, requests: Requests, raw: string) {
    const message: unknown = JSON.parse(raw);
    if (!isPimoteServerMessageEnvelope(message)) {
      return;
    }
    if (!('type' in message)) {
      requests.receive(message);
      return;
    }
    if (this.event(message, origin)) {
      return;
    }
    // Global settings, capabilities and Apps are always local.
    if (
      'sessionId' in message ||
      'oldSessionId' in message ||
      'sourceId' in message ||
      message.type === 'event_batch' ||
      message.type === 'rotation_changed' ||
      message.type === 'rotation_error'
    ) {
      this.send(fromOrigin(origin, message, this.clientId, this.peerClientId));
    }
  }

  private async read(origin: string, read: Read): Promise<Reply> {
    if (!origin) {
      try {
        return { success: true, data: await this.local.readContribution(read) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Local read failed' };
      }
    }
    const peer = this.peers.get(origin);
    if (!peer || !(await peer.ready)) {
      return offline;
    }
    const result = await this.control.read({ origin, clientId: this.peerClientId, user: this.user }, read);
    return peer === this.peers.get(origin) ? result : offline;
  }

  private readonly request: Request = async (origin, command) => {
    if (command.type === 'get_rotation' || command.type === 'list_repos' || command.type === 'list_workspace_parents') {
      return this.read(origin, command);
    }
    if (!origin && command.type === 'view_session') {
      await this.local.viewSession(command);
      return { success: true };
    }
    const peer = this.peers.get(origin);
    if (!peer || !(await peer.ready)) {
      return offline;
    }
    const native = toOrigin(origin, command);
    await this.surfaces.upload(origin, native);
    const reply = await peer.requests.send(native, command.id);
    return projectReply(origin, command, reply);
  };

  command(command: PimoteCommand): Promise<Reply> | undefined {
    const aggregate = this.profile.command(command) ?? this.workspaces.command(command);
    if (aggregate || command.type === 'rotation_action') {
      return aggregate;
    }
    const origin = destination(command);
    return origin ? this.request(origin, command) : undefined;
  }
}
