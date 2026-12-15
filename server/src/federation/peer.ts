import { WebSocket } from 'ws';
import type { Topology } from './topology.js';

export function connectPeer(topology: Topology, origin: string, query: URLSearchParams): WebSocket {
  const peer = topology.next(origin);
  if (!peer) {
    throw new Error('Origin is offline');
  }
  const url = new URL('/_federation/ws', peer.url);
  url.search = query.toString();
  // Polls can briefly disagree while two machines change links.
  url.searchParams.append('via', topology.id);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new WebSocket(url, {
    headers: { authorization: `Bearer ${peer.token}`, 'x-pimote-origin': origin },
    handshakeTimeout: 5000,
    perMessageDeflate: false,
  });
}

// Only the two endpoints interpret the session protocol. Intermediate
// servers authenticate, map the user and forward exactly one origin.
export function relay(topology: Topology, origin: string, client: WebSocket, query: URLSearchParams) {
  const upstream = connectPeer(topology, origin, query);
  const peer = topology.next(origin);
  const unsubscribe = topology.onChange(() => {
    if (peer !== topology.next(origin)) {
      upstream.terminate();
    }
  });
  client.pause();
  upstream.once('open', () => client.resume());
  client.on('message', (data, binary) => {
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.send(data, { binary });
    }
  });
  upstream.on('message', (data, binary) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data, { binary });
    }
  });
  client.on('error', () => client.terminate());
  upstream.on('error', () => upstream.terminate());
  client.once('close', () => {
    unsubscribe();
    upstream.terminate();
  });
  upstream.once('close', () => {
    unsubscribe();
    client.terminate();
  });
}
