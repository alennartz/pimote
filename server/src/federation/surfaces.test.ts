import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
import { persistImageRef, registerImage } from '../image-registry.js';
import { InMemoryStaticHostRegistry } from '../static-host/registry.js';
import { serveStaticHostRoute } from '../static-host/http-handler.js';
import type { Peer } from './config.js';
import { qualifyId } from './identity.js';
import { connectPeer } from './peer.js';
import { Surfaces, surfaceUrl } from './surfaces.js';

vi.mock('../browser/bridge.js', () => ({
  attachBrowser(ws: WebSocket, _namespace: string, name: string) {
    ws.on('message', (data) => ws.send(`${name}:${data.toString()}`));
  },
}));

async function chain(handler?: http.RequestListener, pendingUpgrade?: (socket: Duplex) => void) {
  const owner: string = randomUUID();
  const gateway = randomUUID();
  const key = randomUUID();
  const viewer = { canViewBrowser: (id: string, protocol: string) => id === 'session' && protocol === key } as WsHandler;
  const browsers = browserSockets(new Map([[`${gateway}:tab`, viewer]]));
  onTestFinished(() => browsers.close());
  const sessions = new WebSocketServer({ noServer: true });
  onTestFinished(() => {
    for (const socket of sessions.clients) {
      socket.terminate();
    }
    sessions.close();
  });

  async function node(id: string, next?: Peer) {
    const routes = new Map([[owner, next]]);
    const listeners = new Set<() => void>();
    const topology = {
      id,
      next: (target: string) => routes.get(target),
      onChange(fn: () => void) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const surfaces = new Surfaces(topology);
    const headers: Record<string, string> = id === owner ? { authorization: 'Bearer final-hop' } : { 'cf-access-client-secret': 'first-hop' };
    const admitted = (req: http.IncomingMessage) => id === gateway || Object.entries(headers).every(([name, value]) => req.headers[name] === value);
    const server = http.createServer((req, res) => {
      if (!admitted(req)) {
        res.writeHead(403).end();
        return;
      }
      if (!surfaces.http(req, res)) {
        if (handler && id === owner) {
          handler(req, res);
        } else {
          res.writeHead(404).end();
        }
      }
    });
    server.on('upgrade', (req, socket, head) => {
      if (!admitted(req)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      const url = new URL(req.url!, 'http://localhost');
      if (!surfaces.upgrade(req, socket, head, url)) {
        if (id === owner && url.pathname === '/_federation/ws') {
          if (pendingUpgrade) {
            pendingUpgrade(socket);
            return;
          }
          sessions.handleUpgrade(req, socket, head, (ws) => {
            ws.send('connected');
            ws.on('message', (data, binary) => ws.send(data, { binary }));
          });
        } else if (id === owner) {
          browsers.upgrade(req, socket, head, url.searchParams);
        } else {
          socket.destroy();
        }
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    onTestFinished(() => {
      surfaces.close();
      server.close();
      server.closeAllConnections();
    });
    function disconnect() {
      routes.clear();
      for (const fn of listeners) {
        fn();
      }
    }
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, surfaces, topology, headers, users: new Map<string, string>(), disconnect };
  }
  const leaf = await node(owner);
  const middle = await node(randomUUID(), leaf);
  return { ...(await node(gateway, middle)), owner, leaf, key, middle };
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
  registry.register({ slug: 'demo', folderPath: folder, sessionId: 'session', cardMetadata: { title: 'demo' } });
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

it('streams a one-shot download before completion, without forwarding credentials or accepting arbitrary peer routes', async () => {
  const done = Promise.withResolvers<void>();
  const seen = vi.fn();
  const { url, owner, leaf } = await chain(async (req, res) => {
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
  const peer = `${leaf.url}/_federation/assets/${owner}`;
  expect((await fetch(`${peer}/app-icons/no`, { headers: leaf.headers })).status).toBe(404);
  expect(seen).toHaveBeenCalledExactlyOnceWith('/d/once', undefined, 'Bearer final-hop', undefined);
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
  const query = new URLSearchParams({ sessionId: qualifyId(owner, 'session'), name: 'test', clientId: 'tab' });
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

it('tunnels the owner handshake, initial session frames and binary traffic, and closes on route loss', async () => {
  const { topology, owner, middle } = await chain();
  const socket = connectPeer(topology, owner, new URLSearchParams());
  const [greeting] = await once(socket, 'message');
  expect(String(greeting)).toBe('connected');
  const bytes = Buffer.from([0, 128, 255]);
  socket.send(bytes);
  expect(await once(socket, 'message')).toEqual([bytes, true]);
  middle.disconnect();
  await once(socket, 'close');
});

it('cancels an abandoned upgrade while the owner is still deciding whether to accept it', async () => {
  const pending = Promise.withResolvers<Duplex>();
  const { owner, topology } = await chain(undefined, pending.resolve);
  const socket = connectPeer(topology, owner, new URLSearchParams());
  socket.on('error', () => {});
  const upstream = await pending.promise;
  onTestFinished(() => {
    upstream.destroy();
  });
  upstream.resume();
  socket.terminate();
  await once(upstream, 'end');
});

it('rejects unaddressed session sockets and forwarding loops before acknowledging the upgrade', async () => {
  const { owner, middle } = await chain();
  const target = `${middle.url}/_federation/ws`;
  const headers = { ...middle.headers, 'x-pimote-origin': owner };
  await expect(once(new WebSocket(target, { headers: middle.headers }), 'open')).rejects.toThrow('403');
  const loop = new WebSocket(target, { headers: { ...headers, 'x-pimote-via': owner } });
  await expect(once(loop, 'open')).rejects.toThrow('508');
});
