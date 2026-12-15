import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream';
import type { Duplex } from 'node:stream';
import { sameOrigin } from '../browser/sockets.js';
import { getRegisteredImage } from '../image-registry.js';
import { originOf, unqualify } from './identity.js';
import type { Topology } from './topology.js';
import type { Frame } from './wire.js';

const PEER_ASSETS = '/_federation/assets/';
const IMAGE = /^\/i\/([a-f0-9]{64})$/;

// Keep /s/ for mobile report navigation. The extra segment is outside the
// report bundle, so relative references (including CSS URLs) need no rewriting.
function qualifyUrl(origin: string, url: string): string {
  if (url.startsWith('/api/images/file?')) {
    return `/i/~${origin}/file${url.slice('/api/images/file'.length)}`;
  }
  return url.replace(/^\/([sdi])\/(?!~)/, `/$1/~${origin}/`);
}

export function surfaceUrl(origin: string, key: string, value: string): string {
  if (!origin) {
    return value;
  }
  if (key === 'href' || key === 'url' || key === 'src' || key === 'images') {
    return qualifyUrl(origin, value);
  }
  if (key !== 'text' || !value.includes('](')) {
    return value;
  }
  return value.replaceAll(/\]\((file:\/\/\/[^\s)]+|\/(?:[sdi]\/|api\/images\/file\?)[^\s)]+)/gi, (_, target: string) => {
    const url = /^file:/i.test(target) ? `/api/images/file?${new URLSearchParams({ url: target })}` : target;
    return `](${qualifyUrl(origin, url)}`;
  });
}

function destination(path: string, method: string | undefined, peer: boolean) {
  const match = peer ? /^\/_federation\/assets\/([^/]+)(\/.*)$/.exec(path) : /^\/([sdi])\/~([^/]+)\/(.*)$/.exec(path);
  if (!match) {
    return;
  }
  const origin = peer ? match[1] : match[2];
  const local = peer ? match[2] : `/${match[1]}/${match[3]}`;
  const asset = local === '/i/file' ? '/api/images/file' : local;
  if (method === 'GET' || method === 'HEAD') {
    if (IMAGE.test(asset) || asset === '/api/images/file' || /^\/s\/[a-z0-9-]+(?:\/|$)/.test(asset)) {
      return { origin, asset };
    }
    if (method === 'GET' && /^\/d\/[a-zA-Z0-9_-]+$/.test(asset)) {
      return { origin, asset };
    }
  }
  if (peer && method === 'POST' && asset === '/api/images') {
    return { origin, asset };
  }
}

function via(req: http.IncomingMessage, self: string) {
  const hops = String(req.headers['x-pimote-via'] ?? '')
    .split(',')
    .filter(Boolean);
  return hops.includes(self) ? undefined : [...hops, self].join(',');
}

function reject(res: http.ServerResponse, status: number) {
  if (res.headersSent) {
    res.destroy();
  } else {
    res.writeHead(status, { 'Cache-Control': 'no-store' }).end();
  }
}

function deny(socket: Duplex, status: number) {
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
}

function forwardHeaders(req: http.IncomingMessage, names: Array<string>): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const name of names) {
    const value = req.headers[name];
    if (value !== undefined) {
      headers[name] = value;
    }
  }
  return headers;
}

const ASSET_HEADERS = [
  'content-type',
  'content-length',
  'content-disposition',
  'content-encoding',
  'cache-control',
  'etag',
  'vary',
  'content-security-policy',
  'cross-origin-resource-policy',
  'x-content-type-options',
];

function sendUpgrade(socket: Duplex, head: Buffer, response: http.IncomingMessage, upstream: Duplex, upstreamHead: Buffer) {
  const headers = forwardHeaders(response, ['sec-websocket-accept', 'sec-websocket-protocol']);
  const handshake = Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join('');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${handshake}\r\n`);
  if (upstreamHead.length) {
    socket.write(upstreamHead);
  }
  if (head.length) {
    upstream.write(head);
  }
  upstream.on('error', () => upstream.destroy());
  upstream.once('close', () => socket.destroy());
  socket.once('close', () => upstream.destroy());
  socket.pipe(upstream).pipe(socket);
}

export class Surfaces {
  private readonly lifetime = new AbortController();
  private readonly browsers = new Set<Duplex>();

  constructor(private readonly topology: Pick<Topology, 'next' | 'id' | 'accept'>) {}

  private authorized(req: http.IncomingMessage) {
    const auth = req.headers.authorization;
    return auth?.startsWith('Bearer ') && this.topology.accept(auth.slice(7), '') !== undefined;
  }

  http(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const raw = req.url ?? '';
    const peer = raw.startsWith(PEER_ASSETS);
    if (!peer && !/^\/[sdi]\/~/.test(raw)) {
      return false;
    }
    if (peer && !this.authorized(req)) {
      reject(res, 403);
      return true;
    }
    const trail = via(req, this.topology.id);
    if (!trail) {
      reject(res, 508);
      return true;
    }
    const url = new URL(raw, 'http://localhost');
    const route = destination(url.pathname, req.method, peer);
    if (!route) {
      reject(res, 404);
      return true;
    }
    const { origin, asset } = route;
    if (peer && origin === this.topology.id) {
      req.url = asset + url.search;
      return false;
    }
    const next = this.topology.next(origin);
    if (!next) {
      reject(res, 503);
      return true;
    }
    const headers = forwardHeaders(req, req.method === 'POST' ? ['content-type', 'content-length'] : ['accept-encoding', 'if-none-match']);
    headers.authorization = `Bearer ${next.token}`;
    headers['x-pimote-via'] = trail;
    const request = next.url.startsWith('https:') ? https.request : http.request;
    const target = `${next.url}${PEER_ASSETS}${origin}${asset}${url.search}`;
    const upstream = request(target, { method: req.method, headers, signal: this.lifetime.signal }, (response) => {
      const out = forwardHeaders(response, ASSET_HEADERS);
      const location = response.headers.location;
      if (location?.startsWith('/s/')) {
        out.location = peer ? location : qualifyUrl(origin, location);
      }
      res.writeHead(response.statusCode ?? 502, out);
      pipeline(response, res, () => {});
    });
    upstream.setTimeout(30_000, () => upstream.destroy(new Error('Peer timed out')));
    upstream.on('error', () => reject(res, 502));
    res.once('close', () => {
      if (!res.writableFinished) {
        upstream.destroy();
      }
    });
    if (req.method === 'POST') {
      req.pipe(upstream);
    } else {
      upstream.end();
    }
    return true;
  }

  /** Transfer local uploads only to the owner that will resolve the prompt.
   * Recalled attachments already live there; their public URLs are reversible. */
  async upload(origin: string, command: Frame): Promise<void> {
    if (!origin || !Array.isArray(command.images)) {
      return;
    }
    const refs: Array<string> = [];
    const transferred = new Set<string>();
    for (const ref of command.images) {
      if (typeof ref !== 'string') {
        throw new Error('Invalid image reference');
      }
      if (ref.startsWith(`/i/~${origin}/`)) {
        refs.push(ref.replace(`/i/~${origin}/`, '/i/'));
        continue;
      }
      const hash = IMAGE.exec(ref)?.[1];
      if (hash && !transferred.has(hash)) {
        const next = this.topology.next(origin);
        if (!next) {
          throw new Error('Image owner unavailable');
        }
        const image = await getRegisteredImage(hash);
        if (!image) {
          throw new Error('image_upload_expired');
        }
        const response = await fetch(`${next.url}${PEER_ASSETS}${origin}/api/images`, {
          method: 'POST',
          redirect: 'error',
          headers: { authorization: `Bearer ${next.token}`, 'content-type': image.mimeType },
          body: new Uint8Array(image.buffer),
          signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(30_000)]),
        });
        const result: unknown = await response.json();
        if (!response.ok || !result || typeof result !== 'object' || !('url' in result) || result.url !== ref) {
          throw new Error('image_upload_failed');
        }
        transferred.add(hash);
      }
      refs.push(ref);
    }
    command.images = refs;
  }

  /** Tunnel the browser handshake too: the owning server checks the session
   * attachment and browser key before the viewer sees a successful upgrade. */
  upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean {
    if (url.pathname !== '/ws/browser') {
      return false;
    }
    const query = url.searchParams;
    const session = query.get('sessionId') ?? '';
    const target = req.headers['x-pimote-origin'];
    const origin = target ?? originOf(session);
    if (!origin) {
      return false;
    }
    if (typeof origin !== 'string' || !sameOrigin(req) || (target && !this.authorized(req))) {
      deny(socket, 403);
      return true;
    }
    const trail = via(req, this.topology.id);
    if (!trail) {
      deny(socket, 508);
      return true;
    }
    if (target === this.topology.id) {
      return false;
    }
    const next = this.topology.next(origin);
    if (!next) {
      deny(socket, 503);
      return true;
    }
    if (!target) {
      query.set('sessionId', unqualify(origin, session));
      query.set('clientId', `${this.topology.id}:${query.get('clientId') ?? ''}`);
    }
    const request = next.url.startsWith('https:') ? https.request : http.request;
    const upstream = request(`${next.url}/ws/browser?${query}`, {
      signal: this.lifetime.signal,
      headers: {
        ...forwardHeaders(req, ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol']),
        origin: next.url,
        upgrade: 'websocket',
        connection: 'Upgrade',
        authorization: `Bearer ${next.token}`,
        'x-pimote-origin': origin,
        'x-pimote-via': trail,
      },
    });
    this.browsers.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      this.browsers.delete(socket);
      upstream.destroy();
    });
    upstream.setTimeout(15_000, () => upstream.destroy(new Error('Browser handshake timed out')));
    upstream.on('error', () => deny(socket, 502));
    upstream.on('response', (response) => {
      response.resume();
      deny(socket, response.statusCode === 403 ? 403 : 502);
    });
    upstream.on('upgrade', (response, peer, peerHead) => {
      peer.setTimeout(0);
      if (socket.destroyed) {
        peer.destroy();
      } else {
        sendUpgrade(socket, head, response, peer, peerHead);
      }
    });
    upstream.end();
    return true;
  }

  close() {
    this.lifetime.abort();
    for (const socket of this.browsers) {
      socket.destroy();
    }
  }
}
