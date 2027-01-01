import http from 'node:http';
import { addAbortSignal, pipeline } from 'node:stream';
import type { Duplex } from 'node:stream';
import { json } from 'node:stream/consumers';
import type { PimoteCommand } from '../../../shared/dist/index.js';
import { sameOrigin } from '../browser/sockets.js';
import { getRegisteredImage } from '../image-registry.js';
import { rejectInvalidAttachment } from '../server-attachments.js';
import type { Peer } from './config.js';
import type { Control } from './control.js';
import { originOf, unqualify } from './identity.js';
import { peerConnection } from './peer.js';
import type { Topology } from './topology.js';

const PEER_ASSETS = '/_federation/assets';
const IMAGE = /^\/i\/([a-f0-9]{64})$/;
const PEER_URL = new URL('http://peer.invalid');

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

function allowedAsset(asset: string, method: string | undefined): boolean {
  if (method === 'GET' || method === 'HEAD') {
    return IMAGE.test(asset) || asset === '/api/images/file' || /^\/s\/[a-z0-9-]+(?:\/|$)/.test(asset) || (method === 'GET' && /^\/d\/[a-zA-Z0-9_-]+$/.test(asset));
  }
  return method === 'POST' && (asset === '/api/images' || asset === '/api/attachments');
}

function reject(res: http.ServerResponse, status: number): true {
  if (res.headersSent) {
    res.destroy();
  } else {
    res.writeHead(status, { 'Cache-Control': 'no-store' }).end();
  }
  return true;
}

function deny(socket: Duplex, status: number): true {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
  }
  return true;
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

function bridge(socket: Duplex, upstream: Duplex) {
  upstream.on('error', () => upstream.destroy());
  upstream.once('close', () => socket.destroy());
  socket.once('close', () => upstream.destroy());
  socket.pipe(upstream).pipe(socket);
}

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
  bridge(socket, upstream);
}

export class Surfaces {
  private readonly lifetime = new AbortController();

  constructor(
    private readonly topology: Pick<Topology, 'next' | 'id' | 'route' | 'accept' | 'onChange'>,
    private readonly control: Pick<Control, 'open'>,
  ) {}

  /** Intermediate servers authorize the entire source path, then relay bytes
   * without parsing HTTP, terminating WebSockets or choosing a new path. */
  incoming(peer: Peer, stream: Duplex, path: ReadonlyArray<string>, deliver: () => void) {
    const origin = path.at(-1);
    if (!origin || this.lifetime.signal.aborted || !this.topology.accept(peer, path)) {
      stream.destroy();
      return;
    }
    const unsubscribe = this.topology.onChange(() => {
      if (!this.topology.accept(peer, path)) {
        stream.destroy();
      }
    });
    stream.once('close', unsubscribe);
    stream.on('error', () => stream.destroy());
    addAbortSignal(this.lifetime.signal, stream);
    if (origin === this.topology.id) {
      deliver();
      return;
    }
    const next = this.topology.next(origin);
    if (!next) {
      stream.destroy();
      return;
    }
    try {
      bridge(stream, this.control.open(next, path));
    } catch {
      stream.destroy();
    }
  }

  private request(origin: string, path: string, headers: http.OutgoingHttpHeaders, method = 'GET') {
    const createConnection = peerConnection(this.topology, this.control, origin);
    if (!createConnection) {
      return;
    }
    return http.request(PEER_URL.origin + path, { createConnection, method, headers, signal: this.lifetime.signal });
  }

  http(req: http.IncomingMessage, res: http.ServerResponse, path?: ReadonlyArray<string>): boolean {
    const raw = req.url ?? '';
    if (path) {
      const url = URL.parse(raw, PEER_URL);
      const asset = url?.pathname.slice(PEER_ASSETS.length);
      if (!url?.pathname.startsWith(`${PEER_ASSETS}/`) || !asset || !allowedAsset(asset, req.method)) {
        return reject(res, 404);
      }
      req.url = asset + url.search;
      return false;
    }
    if (raw.startsWith('/_federation/')) {
      return reject(res, 404);
    }
    if (req.method === 'POST' && raw.startsWith('/api/attachments?')) {
      const origin = originOf(new URL(raw, PEER_URL).searchParams.get('conversationId'));
      if (!origin || origin === this.topology.id) {
        return false;
      }
      return rejectInvalidAttachment(req, res) || this.forwardAsset(req, res, origin, raw);
    }
    if (!/^\/[sdi]\/~/.test(raw)) {
      return false;
    }
    const url = new URL(raw, PEER_URL);
    const match = /^\/([sdi])\/~([^/]+)\/(.*)$/.exec(url.pathname);
    if (!match) {
      return reject(res, 404);
    }
    const [, kind, origin, rest] = match;
    const asset = kind === 'i' && rest === 'file' ? '/api/images/file' : `/${kind}/${rest}`;
    if (!allowedAsset(asset, req.method)) {
      return reject(res, 404);
    }
    return this.forwardAsset(req, res, origin, asset + url.search);
  }

  private forwardAsset(req: http.IncomingMessage, res: http.ServerResponse, origin: string, asset: string): true {
    const headers = forwardHeaders(req, req.method === 'POST' ? ['content-type', 'content-length'] : ['accept-encoding', 'if-none-match']);
    const upstream = this.request(origin, PEER_ASSETS + asset, headers, req.method);
    if (!upstream) {
      return reject(res, 503);
    }
    upstream.on('response', (response) => {
      const out = forwardHeaders(response, ASSET_HEADERS);
      const location = response.headers.location;
      if (location?.startsWith('/s/')) {
        out.location = qualifyUrl(origin, location);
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
  async upload(origin: string, command: PimoteCommand): Promise<void> {
    if (!origin || !('images' in command) || !Array.isArray(command.images)) {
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
        const image = await getRegisteredImage(hash);
        if (!image) {
          throw new Error('image_upload_expired');
        }
        const request = this.request(origin, `${PEER_ASSETS}/api/images`, { 'content-type': image.mimeType, 'content-length': image.buffer.length }, 'POST');
        if (!request) {
          throw new Error('Image owner unavailable');
        }
        request.setTimeout(30_000, () => request.destroy(new Error('Peer timed out')));
        const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
          request.once('error', reject);
          request.once('response', resolve);
          request.end(image.buffer);
        });
        const length = Number(response.headers['content-length']);
        if (response.statusCode !== 201 || !(length > 0 && length <= 4096)) {
          response.destroy();
          throw new Error('image_upload_failed');
        }
        const result = await json(response);
        if (!result || typeof result !== 'object' || !('url' in result) || result.url !== ref) {
          throw new Error('image_upload_failed');
        }
        transferred.add(hash);
      }
      refs.push(ref);
    }
    command.images = refs;
  }

  upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, url: URL, path?: ReadonlyArray<string>): boolean {
    const browser = url.pathname === '/ws/browser';
    if (!browser && url.pathname !== '/_federation/ws') {
      return path ? deny(socket, 403) : false;
    }
    if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      return deny(socket, 400);
    }
    if (!browser) {
      return path ? false : deny(socket, 403);
    }
    if (!sameOrigin(req)) {
      return deny(socket, 403);
    }
    const query = url.searchParams;
    if (path) {
      query.set('clientId', `${path[0]}:${query.get('clientId') ?? ''}`);
      return false;
    }
    const conversation = query.get('conversationId') ?? '';
    const origin = originOf(conversation);
    if (!origin) {
      return false;
    }
    query.set('conversationId', unqualify(origin, conversation));
    const upstream = this.request(origin, url.pathname + url.search, {
      ...forwardHeaders(req, ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol']),
      origin: PEER_URL.origin,
      host: PEER_URL.host,
      upgrade: 'websocket',
      connection: 'Upgrade',
    });
    if (!upstream) {
      return deny(socket, 503);
    }
    // HTTP upgrade sockets allow half-close: a cancelled handshake can emit
    // only 'end' while we're still waiting for the owner.
    const cancel = () => socket.destroy();
    socket.on('error', cancel);
    socket.once('end', cancel);
    socket.once('close', () => upstream.destroy());
    addAbortSignal(this.lifetime.signal, socket);
    upstream.setTimeout(15_000, () => upstream.destroy(new Error('Peer handshake timed out')));
    upstream.on('error', () => deny(socket, 502));
    upstream.on('response', (response) => {
      response.resume();
      deny(socket, response.statusCode === 403 ? 403 : 502);
    });
    upstream.on('upgrade', (response, peer, peerHead) => {
      socket.off('end', cancel);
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
  }
}
