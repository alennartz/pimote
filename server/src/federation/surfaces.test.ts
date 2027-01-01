import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { browserSockets } from '../browser/sockets.js';
import type { WsHandler } from '../ws-handler.js';
import { handleImageHttpRoute } from '../image-http.js';
import { handleAttachmentHttpRoute } from '../server-attachments.js';
import { persistImageRef, registerImage } from '../image-registry.js';
import { InMemoryStaticHostRegistry } from '../static-host/registry.js';
import { serveStaticHostRoute } from '../static-host/http-handler.js';
import { serverId } from './config.js';
import type { FederationConfig } from './config.js';
import { Control, controlPath } from './control.js';
import { Topology } from './topology.js';
import { qualifyId } from './identity.js';
import { connectPeer } from './peer.js';
import { Surfaces, surfaceUrl } from './surfaces.js';

vi.mock('../browser/bridge.js', () => ({
  attachBrowser(ws: WebSocket, _namespace: string, name: string) {
    ws.on('message', (data) => ws.send(`${name}:${data.toString()}`));
  },
}));

async function chain(handler?: http.RequestListener, pendingUpgrade?: (socket: Duplex) => void) {
  const home = await temporaryFolder();
  const gateway = serverId(join(home, 'gateway'));
  const relay = serverId(join(home, 'relay'));
  const owner = serverId(join(home, 'owner'));
  const key = randomUUID();
  const viewer = { canViewBrowser: (id: string, protocol: string) => id === 'conversation' && protocol === key } as WsHandler;
  const browsers = browserSockets(new Map([[`${gateway}:tab`, viewer]]));
  onTestFinished(() => browsers.close());

  async function node(name: string, peers: FederationConfig['peers']) {
    const topology = new Topology({ peers }, join(home, name));
    const paths = new WeakMap<Duplex, ReadonlyArray<string>>();
    const control = new Control(
      topology,
      () => undefined,
      (peer, stream, path) => {
        surfaces.incoming(peer, stream, path, () => {
          paths.set(stream, path);
          server.emit('connection', stream);
        });
      },
    );
    const surfaces = new Surfaces(topology, control);
    const conversations = new WebSocketServer({ noServer: true });
    const server = http.createServer((req, res) => {
      if (!surfaces.http(req, res, paths.get(req.socket))) {
        if (handler && topology.id === owner) {
          handler(req, res);
        } else {
          res.writeHead(404).end();
        }
      }
    });
    server.on('upgrade', (req, socket, head) => {
      const path = paths.get(socket);
      const url = new URL(req.url!, 'http://localhost');
      if (!path && url.pathname === controlPath) {
        conversations.handleUpgrade(req, socket, head, (ws) => control.transport.accept(ws));
      } else if (!surfaces.upgrade(req, socket, head, url, path)) {
        if (topology.id === owner && url.pathname === '/_federation/ws') {
          if (pendingUpgrade) {
            pendingUpgrade(socket);
            return;
          }
          conversations.handleUpgrade(req, socket, head, (ws) => {
            ws.send('connected');
            ws.on('message', (data, binary) => ws.send(data, { binary }));
          });
        } else if (topology.id === owner && url.pathname === '/ws/browser') {
          browsers.upgrade(req, socket, head, url.searchParams);
        } else {
          socket.destroy();
        }
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    control.transport.start();
    onTestFinished(() => {
      surfaces.close();
      control.transport.close();
      for (const socket of conversations.clients) {
        socket.terminate();
      }
      conversations.close();
      server.close();
      server.closeAllConnections();
    });
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, surfaces, topology, control };
  }

  // Both links dial towards the viewer. Neither importer has a peer URL.
  const first = randomUUID();
  const second = randomUUID();
  const front = await node('gateway', [{ id: relay, token: first, import: true }]);
  const middle = await node('relay', [
    { id: gateway, token: first, url: front.url, share: 'everything', headers: { 'cf-access-client-secret': 'first-hop' } },
    { id: owner, token: second, import: true },
  ]);
  const leaf = await node('owner', [{ id: relay, token: second, url: middle.url, share: 'local', allowReshare: true, headers: { authorization: 'Bearer final-hop' } }]);
  await vi.waitFor(() => expect(front.topology.route(owner)).toEqual([gateway, relay, owner]));
  return { ...front, owner, leaf, key, middle };
}

async function temporaryFolder() {
  const folder = await mkdtemp(join(tmpdir(), 'federated-surfaces-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

it('preserves report navigation, relative asset paths, CSP and caching across hops', async () => {
  const folder = await temporaryFolder();
  await mkdir(join(folder, 'assets'));
  await writeFile(join(folder, 'index.html'), '<script src="assets/my%20script.js?v=1"></script>');
  const script = '/* bundled script */'.repeat(200);
  await writeFile(join(folder, 'assets', 'my script.js'), script);
  const registry = new InMemoryStaticHostRegistry();
  registry.register({ slug: 'demo', folderPath: folder, conversationId: 'conversation', cardMetadata: { title: 'demo' } });
  const { url, owner } = await chain((req, res) => serveStaticHostRoute(req, res, registry));
  const report = await fetch(url + surfaceUrl(owner, 'url', '/s/demo'));
  expect(report.url).toBe(url + surfaceUrl(owner, 'href', '/s/demo/'));
  expect(report.headers.get('content-security-policy')).toContain('connect-src http: https:');
  expect(report.headers.get('content-security-policy')).toContain("connect-src 'self'");
  const asset = new URL(/src="([^"]+)"/.exec(await report.text())![1], report.url);
  const response = await fetch(asset, { headers: { 'accept-encoding': 'gzip' } });
  expect(response.headers.get('content-encoding')).toBe('gzip');
  expect(await response.text()).toBe(script);
  const cached = await fetch(asset, { headers: { 'if-none-match': response.headers.get('etag')! } });
  expect(cached.status).toBe(304);
  expect((await fetch(new URL('missing', report.url))).status).toBe(404);
});

it('streams a one-shot download before completion, without forwarding browser or proxy credentials', async () => {
  const done = Promise.withResolvers<void>();
  const seen = vi.fn();
  const { url, owner } = await chain(async (req, res) => {
    seen(req.url, req.headers.cookie, req.headers.authorization, req.headers['cf-access-client-secret']);
    res.writeHead(200, { 'Content-Disposition': 'attachment; filename="sample"', 'Set-Cookie': 'secret=value' });
    res.write('first');
    await done.promise;
    res.end('last');
  });
  const response = await fetch(url + surfaceUrl(owner, 'href', '/d/once'), { headers: { cookie: 'private=value', authorization: 'Bearer private' } });
  expect(response.headers.get('content-disposition')).toContain('sample');
  expect(response.headers.has('set-cookie')).toBe(false);
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
  done.resolve();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('last');
  expect(seen).toHaveBeenCalledExactlyOnceWith('/d/once', undefined, undefined, undefined);
});

it('flushes a download larger than the stream credit window across both links', async () => {
  const data = Buffer.alloc(4 * 1024 * 1024, 0x99);
  const { url, owner } = await chain((_req, res) => res.end(data));
  const response = await fetch(url + surfaceUrl(owner, 'href', '/d/large'));
  expect(data.equals(Buffer.from(await response.arrayBuffer()))).toBe(true);
});

it('stops reading at the owner when the viewer abandons a download', async () => {
  const closed = Promise.withResolvers<void>();
  const { url, owner } = await chain((_req, res) => {
    res.once('close', () => closed.resolve());
    res.write('partial');
  });
  const response = await fetch(url + surfaceUrl(owner, 'href', '/d/large'));
  await response.body!.cancel();
  await closed.promise;
});

it('streams attachments to the conversation owner through relays without forwarding browser credentials', async () => {
  const cache = await temporaryFolder();
  vi.stubEnv('XDG_CACHE_HOME', cache);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const seen = vi.fn();
  const { owner, url } = await chain((req, res) => {
    seen(req.headers.authorization, req.headers.cookie);
    return handleAttachmentHttpRoute(req, res, owner);
  });
  const query = new URLSearchParams({ name: 'many bytes.zip', conversationId: qualifyId(owner, 'conversation') });
  const body = Buffer.alloc(1024 * 1024, 0xb4);
  const headers = { 'content-type': 'application/octet-stream', origin: url, cookie: 'private=value', authorization: 'Bearer private' };
  const upload = await fetch(`${url}/api/attachments?${query}`, { method: 'POST', headers, body });
  expect(upload.status).toBe(201);
  const { path } = (await upload.json()) as { path: string };
  expect(path.endsWith('/many bytes.zip')).toBe(true);
  expect((await readFile(path)).equals(body)).toBe(true);
  query.set('conversationId', qualifyId(randomUUID(), 'conversation'));
  expect((await fetch(`${url}/api/attachments?${query}`, { method: 'POST', headers })).status).toBe(503);
  expect(seen).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
});

it('sends staged images to their owner and retrieves transcript, recalled and file images there', async () => {
  const folder = await temporaryFolder();
  vi.stubEnv('XDG_CACHE_HOME', folder);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const file = join(folder, 'some image.svg');
  const svg = '<svg viewBox="0 0 50 50"></svg>';
  await writeFile(file, svg);
  const uploads = vi.fn();
  const { owner, url, surfaces } = await chain((req, res) => {
    if (req.method === 'POST') {
      uploads(req.url);
    }
    return handleImageHttpRoute(req, res);
  });
  const ref = registerImage('image/svg+xml', Buffer.from(svg))!;
  await persistImageRef(ref);
  const qualified = surfaceUrl(owner, 'images', ref);
  const command = { type: 'prompt' as const, message: 'Look', images: [ref, qualified, ref] };
  await surfaces.upload(owner, command);
  expect(command.images).toEqual([ref, ref, ref]);
  expect(uploads).toHaveBeenCalledExactlyOnceWith('/api/images');
  const markdown = surfaceUrl(owner, 'text', `![plot](${pathToFileURL(file).href})`);
  const fileUrl = /\]\(([^)]+)\)/.exec(markdown)![1];
  for (const src of [qualified, fileUrl]) {
    const response = await fetch(url + src);
    expect(response.headers.get('content-type')).toBe('image/svg+xml');
    expect(response.headers.get('content-security-policy')).toBeTruthy();
    expect(await response.text()).toBe(svg);
    expect((await fetch(url + src, { method: 'HEAD' })).headers.get('content-length')).toBe(String(svg.length));
  }
});

it('keeps browser traffic on a second socket and authorizes the original client, key and origin before upgrade', async () => {
  const { owner, key, url } = await chain();
  const query = new URLSearchParams({ conversationId: qualifyId(owner, 'conversation'), name: 'test', clientId: 'tab' });
  const target = `${url.replace('http:', 'ws:')}/ws/browser?${query}`;
  for (const [protocol, origin] of [
    ['wrong', url],
    [key, 'https://other.test'],
  ]) {
    await expect(once(new WebSocket(target, protocol, { origin }), 'open')).rejects.toThrow('403');
  }
  const socket = new WebSocket(target, key, { origin: url });
  await once(socket, 'open');
  expect(socket.protocol).toBe(key);
  socket.send('frame');
  const [reply] = await once(socket, 'message');
  expect(String(reply)).toBe('test:frame');
  socket.close(1000, 'done');
  expect(await once(socket, 'close')).toEqual([1000, Buffer.from('done')]);
});

it('tunnels the owner handshake, initial conversation frames and binary traffic, and closes on route loss', async () => {
  const { topology, control, owner, middle } = await chain();
  const socket = connectPeer(topology, control, owner, new URLSearchParams());
  const [greeting] = await once(socket, 'message');
  expect(String(greeting)).toBe('connected');
  const bytes = Buffer.from([0, 128, 255]);
  socket.send(bytes);
  expect(await once(socket, 'message')).toEqual([bytes, true]);
  middle.topology.update(middle.topology.next(owner)!);
  await once(socket, 'close');
});

it('cancels an abandoned upgrade while the owner is still deciding whether to accept it', async () => {
  const pending = Promise.withResolvers<Duplex>();
  const { owner, topology, control } = await chain(undefined, pending.resolve);
  const socket = connectPeer(topology, control, owner, new URLSearchParams());
  socket.on('error', () => {});
  const upstream = await pending.promise;
  onTestFinished(() => {
    upstream.destroy();
  });
  upstream.resume();
  const closed = Promise.withResolvers<void>();
  upstream.once('close', closed.resolve);
  socket.terminate();
  await closed.promise;
});

it('rejects public peer surfaces even with forwarding headers and restricts authenticated tunnels to surface paths', async () => {
  const { owner, leaf, control, topology } = await chain((_req, res) => res.end('not allowed'));
  const headers = { 'x-pimote-origin': owner, 'x-pimote-via': topology.id };
  const target = `${leaf.url}/_federation/ws`;
  await expect(once(new WebSocket(target, { headers }), 'open')).rejects.toThrow('403');
  expect((await fetch(`${leaf.url}/_federation/assets/d/secret`, { headers })).status).toBe(404);
  const createConnection = () => control.open(topology.next(owner)!, topology.route(owner)!);
  for (const path of ['/health', '/_federation/assets/app-icons/no']) {
    const request = http.get({ path, createConnection });
    const [response] = await once(request, 'response');
    expect(response.statusCode).toBe(404);
    response.resume();
  }
  const agent = new http.Agent();
  agent.createConnection = createConnection;
  const socket = new WebSocket('ws://peer.invalid/ws', { agent });
  await expect(once(socket, 'open')).rejects.toThrow('403');
});

it('fails the request when a link cannot accept another stream, without losing the link', async () => {
  const { owner, url, key, control } = await chain((_req, res) => res.end('ready'));
  const busy = vi.spyOn(control, 'open').mockImplementation(() => {
    throw new Error('Stream limit reached');
  });
  const asset = url + surfaceUrl(owner, 'href', '/d/file');
  expect((await fetch(asset)).status).toBe(502);
  const query = new URLSearchParams({ conversationId: qualifyId(owner, 'conversation'), name: 'test', clientId: 'tab' });
  const socket = new WebSocket(`${url}/ws/browser?${query}`, key, { origin: url });
  await expect(once(socket, 'open')).rejects.toThrow('502');
  busy.mockRestore();
  expect(await (await fetch(asset)).text()).toBe('ready');
});

it('does not grant reverse access to an authenticated peer when sharing is one-way', async () => {
  const { owner, leaf, middle } = await chain();
  const relay = middle.topology.id;
  const request = http.get({
    path: '/_federation/assets/d/secret',
    createConnection: () => leaf.control.open(leaf.topology.peers[0], [owner, relay]),
  });
  await expect(once(request, 'response')).rejects.toThrow();
});

it('rejects stale or looping paths instead of silently routing a request through a different hop', async () => {
  const { owner, topology, control, middle } = await chain();
  const relay = middle.topology.id;
  for (const path of [
    [topology.id, relay, randomUUID(), owner],
    [topology.id, relay, topology.id, owner],
  ]) {
    const request = http.get({ path: '/_federation/assets/d/secret', createConnection: () => control.open(topology.next(owner)!, path) });
    await expect(once(request, 'response')).rejects.toThrow();
  }
});
