import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { WebSocket } from 'ws';
import { startWebSocketHeartbeat } from '../ws-heartbeat.js';
import type { Peer } from './config.js';
import { Streams } from './streams.js';
import type { Topology } from './topology.js';

export const controlPath = '/_federation/control/v4';
type Incoming = (peer: Peer, stream: Duplex, path: ReadonlyArray<string>) => void;
type Connected = (peer: Peer, socket: WebSocket) => void;

function proof(token: string, signer: string, nonce: string, receiver: string, challenge: string) {
  return createHmac('sha256', token)
    .update(JSON.stringify([controlPath, signer, nonce, receiver, challenge]))
    .digest();
}

/** Both peers prove posconversation of the pairing secret before either advertises a route. */
function authenticate(socket: WebSocket, topology: Topology, dialed: Peer | undefined, connected: Connected) {
  const nonce = randomUUID();
  socket.send(JSON.stringify({ server: topology.id, nonce }));
  socket.once('message', (raw, binary) => {
    try {
      if (binary || !Buffer.isBuffer(raw) || raw.length > 1024) {
        throw new Error('Invalid greeting');
      }
      const hello: unknown = JSON.parse(raw.toString());
      if (!hello || typeof hello !== 'object' || !('server' in hello) || !('nonce' in hello) || typeof hello.nonce !== 'string' || hello.nonce.length !== 36) {
        throw new Error('Invalid greeting');
      }
      const peer = topology.peers.find((p) => p.id === hello.server);
      if (!peer || (dialed ? dialed !== peer : !!peer.url)) {
        throw new Error('Unexpected peer');
      }
      const expected = proof(peer.token, peer.id, hello.nonce, topology.id, nonce);
      socket.send(proof(peer.token, topology.id, nonce, peer.id, hello.nonce).toString('base64url'));
      socket.once('message', (data, isBinary) => {
        const received = !isBinary && Buffer.isBuffer(data) && data.length === 43 ? Buffer.from(data.toString(), 'base64url') : undefined;
        if (!received || received.length !== expected.length || !timingSafeEqual(received, expected)) {
          socket.terminate();
          return;
        }
        connected(peer, socket);
      });
    } catch {
      socket.terminate();
    }
  });
}

export class Transport {
  private readonly pending = new Set<WebSocket>();
  private readonly clients = new Set<WebSocket>();
  private readonly heartbeat = startWebSocketHeartbeat({ clients: this.clients }, 20_000);
  private readonly retries = new Set<NodeJS.Timeout>();
  private readonly streams = new Map<Peer, Streams>();
  private readonly failures = new Set<Peer>();
  private closed = false;

  constructor(
    private readonly topology: Topology,
    private readonly connected: Connected,
    private readonly incoming: Incoming,
  ) {}

  start() {
    for (const peer of this.topology.peers) {
      if (peer.url) {
        this.dial(peer, peer.url);
      }
    }
  }

  issues() {
    return [...this.failures].map((peer) => `${this.topology.displayName(peer.id)}: disconnected. Check the URL, server IDs and pairing token.`);
  }

  open(peer: Peer, path: ReadonlyArray<string>): Duplex {
    const streams = this.streams.get(peer);
    if (!streams) {
      throw new Error('Peer disconnected');
    }
    return streams.open(path);
  }

  private dial(peer: Peer, url: string) {
    const socket = new WebSocket(new URL(controlPath, url), { headers: peer.headers, handshakeTimeout: 5000, perMessageDeflate: false });
    socket.on('error', () => socket.terminate());
    this.pending.add(socket);
    socket.once('open', () => {
      this.pending.delete(socket);
      this.accept(socket, peer);
    });
    socket.once('close', () => {
      this.pending.delete(socket);
      if (this.closed) {
        return;
      }
      this.failures.add(peer);
      const timer = setTimeout(() => {
        this.retries.delete(timer);
        this.dial(peer, url);
      }, this.topology.retryMs).unref();
      this.retries.add(timer);
    });
  }

  accept(socket: WebSocket, dialed?: Peer) {
    if (this.closed) {
      socket.terminate();
      return;
    }
    if (!dialed) {
      socket.on('error', () => socket.terminate());
    }
    const timeout = setTimeout(() => socket.terminate(), 6000).unref();
    socket.once('close', () => {
      clearTimeout(timeout);
      this.clients.delete(socket);
    });
    this.clients.add(socket);
    this.heartbeat.track(socket);
    authenticate(socket, this.topology, dialed, (peer, ws) => {
      clearTimeout(timeout);
      if (this.streams.has(peer) || this.closed) {
        ws.terminate();
        return;
      }
      this.failures.delete(peer);
      this.streams.set(peer, new Streams(ws, !!dialed, (stream, path) => this.incoming(peer, stream, path)));
      ws.once('close', () => this.streams.delete(peer));
      this.connected(peer, ws);
    });
  }

  close() {
    this.closed = true;
    this.heartbeat.stop();
    for (const timer of this.retries) {
      clearTimeout(timer);
    }
    for (const socket of this.pending) {
      socket.terminate();
    }
    for (const socket of this.clients) {
      socket.terminate();
    }
  }
}
