import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { isPimoteCommandEnvelope } from '../../../shared/dist/index.js';
import type { EventSocket } from '../session-manager.js';
import { destination, fromOrigin, isFrame, toOrigin } from './frames.js';
import { connectPeer } from './peer.js';
import { qualifyPath } from './identity.js';
import type { Peer } from './config.js';
import { Profile } from './profile.js';
import type { ProfileStore } from './profile.js';
import type { Surfaces } from './surfaces.js';
import type { Topology } from './topology.js';
import type { Frame, Request } from './wire.js';
import { Workspaces } from './workspaces.js';

const offline = { success: false, error: 'Origin server is unavailable' };

type Pending = { origin: string; finish: (response: Frame) => void };

/** One client connection. Each selected server gets exactly one native
 * observer, even if several upstreams advertise it. */
export class Gateway {
  private readonly workspaces: Workspaces;
  private readonly profile: Profile;
  private readonly pending = new Map<string, Pending>();
  private readonly peers = new Map<string, { route: Peer; socket: WebSocket; ready: Promise<boolean> }>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly unsubscribe: () => void;
  private readonly peerClientId: string;
  private readonly query: URLSearchParams;
  private closed = false;

  constructor(
    private readonly topology: Topology,
    private readonly surfaces: Surfaces,
    store: ProfileStore,
    private readonly ws: WebSocket,
    private readonly clientId: string,
    user: string,
    invites: boolean,
    private readonly local: (raw: string) => Promise<void>,
  ) {
    this.peerClientId = `${topology.id}:${clientId}`;
    this.query = new URLSearchParams({ clientId: this.peerClientId, user, sessionInvites: invites ? '1' : '0' });
    const origins = () => ['', ...this.peers.keys()];
    this.workspaces = new Workspaces(this.send, this.request, origins);
    this.profile = new Profile(this.send, this.request, origins, store, user);
    this.unsubscribe = topology.onChange(this.reconcile);
    this.reconcile();
    ws.once('close', () => this.close());
  }

  /** Keep local observers in the existing registry (including the browser
   * attachment check), with replies delivered through the same merge step. */
  localSocket(): EventSocket & { close(): void } {
    const ws = this.ws;
    return {
      get readyState() {
        return ws.readyState;
      },
      close: () => ws.close(),
      send: (data, cb) => {
        this.receive('', data);
        cb?.();
      },
    };
  }

  private readonly send = (frame: Frame) => {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
  };

  private readonly reconcile = () => {
    if (this.closed) {
      return;
    }
    for (const [origin, peer] of this.peers) {
      if (this.topology.next(origin) !== peer.route) {
        this.drop(origin, peer.socket);
      }
    }
    for (const origin of this.topology.routes()) {
      if (this.peers.has(origin) || this.retries.has(origin)) {
        continue;
      }
      const next = this.topology.next(origin);
      if (!next) {
        continue;
      }
      const socket = connectPeer(this.topology, origin, this.query);
      const ready = new Promise<boolean>((resolve) => {
        socket.once('open', () => resolve(true));
        socket.once('close', () => resolve(false));
      });
      this.peers.set(origin, { route: next, socket, ready });
      socket.on('error', () => socket.terminate());
      socket.on('message', (data) => {
        if (this.peers.get(origin)?.socket === socket) {
          this.receive(origin, data.toString());
        }
      });
      socket.once('close', () => {
        if (this.peers.get(origin)?.socket !== socket || this.closed) {
          return;
        }
        this.drop(origin, socket);
        this.retries.set(
          origin,
          setTimeout(() => {
            this.retries.delete(origin);
            this.reconcile();
          }, 1500).unref(),
        );
      });
    }
    this.workspaces.changed();
  };

  private drop(origin: string, socket: WebSocket) {
    this.peers.delete(origin);
    socket.terminate();
    for (const pending of this.pending.values()) {
      if (pending.origin === origin) {
        pending.finish(offline);
      }
    }
    this.profile.disconnected(origin);
    this.workspaces.changed();
  }

  private close() {
    this.closed = true;
    this.unsubscribe();
    this.profile.close();
    for (const retry of this.retries.values()) {
      clearTimeout(retry);
    }
    for (const { socket } of this.peers.values()) {
      socket.terminate();
    }
    this.peers.clear();
    for (const pending of this.pending.values()) {
      pending.finish(offline);
    }
  }

  private receive(origin: string, raw: string) {
    if (this.closed) {
      return;
    }
    try {
      const frame = fromOrigin(origin, raw, this.clientId, this.peerClientId);
      if (typeof frame.success === 'boolean' && typeof frame.id === 'string') {
        const pending = this.pending.get(frame.id);
        if (pending?.origin === origin) {
          pending.finish(frame);
        }
        return;
      }
      if (this.profile.event(origin, frame) || this.workspaces.event(origin, frame)) {
        return;
      }
      // A remote server's settings, Apps and version are never those of this client.
      if (
        origin &&
        !(
          'sessionId' in frame ||
          'oldSessionId' in frame ||
          'sourceId' in frame ||
          frame.type === 'event_batch' ||
          frame.type === 'rotation_changed' ||
          frame.type === 'rotation_error'
        )
      ) {
        return;
      }
      this.send(frame);
    } catch (error) {
      console.error('[pimote] Invalid federation reply', error);
    }
  }

  private readonly request: Request = async (origin, command) => {
    const peer = this.peers.get(origin);
    if (origin && (!peer || !(await peer.ready))) {
      return offline;
    }
    // Bash output and call acknowledgements also correlate by command id.
    const id = (command.type === 'bash' || command.type === 'call_bind') && command.id ? command.id : randomUUID();
    if (this.pending.has(id)) {
      return { success: false, error: 'Command already in progress' };
    }
    const native = toOrigin(origin, { ...command, id });
    if (origin && Array.isArray(native.images)) {
      await this.surfaces.upload(origin, native);
    }
    if (this.closed || (peer && peer.socket.readyState !== WebSocket.OPEN)) {
      return offline;
    }
    const raw = JSON.stringify(native);
    return new Promise<Frame>((resolve) => {
      const finish = (response: Frame) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (origin && (command.type === 'file_get' || command.type === 'file_put') && isFrame(response.data) && typeof response.data.path === 'string') {
          response.data.path = qualifyPath(origin, response.data.path);
        }
        resolve({ ...response, id: command.id });
      };
      const timer = setTimeout(() => finish({ success: false, error: 'Origin request timed out' }), 120_000).unref();
      this.pending.set(id, { origin, finish });
      if (peer) {
        peer.socket.send(raw, (error) => {
          if (error) {
            finish(offline);
          }
        });
      } else {
        void this.local(raw).catch(() => finish({ success: false, error: 'Local request failed' }));
      }
    });
  };

  async handleMessage(raw: string) {
    let id = 'unknown';
    try {
      const frame: unknown = JSON.parse(raw);
      if (!isFrame(frame)) {
        throw new Error('Invalid command');
      }
      if (typeof frame.id === 'string') {
        id = frame.id;
      }
      if (!isPimoteCommandEnvelope(frame)) {
        throw new Error('Invalid command');
      }
      if (frame.type === 'client_log') {
        await this.local(raw);
        return;
      }
      const result = await (this.profile.command(frame) ?? this.workspaces.command(frame) ?? this.request(destination(frame), frame));
      this.send({ ...result, id });
    } catch (error) {
      this.send({ id, success: false, error: error instanceof Error ? error.message : 'Invalid request' });
    }
  }
}
