import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { readFile, readdir, stat } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { basename, dirname, join } from 'node:path';
import { InMemoryStaticHostRegistry } from './static-host/registry.js';
import type { DownloadManager } from './file-download/manager.js';

const { serveFileDownloadRoute } = vi.hoisted(() => ({
  serveFileDownloadRoute: vi.fn(),
}));

vi.mock('./file-download/index.js', () => ({
  serveFileDownloadRoute,
}));

import { createServer } from './server.js';
import type { PimoteServer } from './server.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import type { WorkspaceListingService } from './workspace-listing.js';
import type { RepoIndex } from './repo-index.js';
import type { WorkspaceInfo, PimoteEvent, ServerCapabilitiesEvent } from '../../shared/dist/index.js';
import { WebSocket } from 'ws';
import { blocksScripts } from '../test-utils/csp.js';

interface RawSocketOwner {
  _socket?: { write(data: Buffer): void };
}

function makeDownloads(): DownloadManager {
  return {
    activate: vi.fn(),
    deactivate: vi.fn(),
    detach: vi.fn(),
    offer: vi.fn(),
    cancel: vi.fn(),
    claim: vi.fn(),
    snapshot: vi.fn(() => []),
  };
}

describe('createServer — listener', () => {
  it('binds only IPv4 loopback when requested and reports the assigned port', async () => {
    const server = await createServer(
      { roots: [], managerRoot: '/tmp/manager-root', idleTimeout: 60_000, bufferSize: 10, port: 0 },
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      new InMemoryStaticHostRegistry(),
      makeDownloads(),
    );
    try {
      const port = await server.start(0, '127.0.0.1');
      expect(port).toBeGreaterThan(0);
      expect(server.httpServer.address()).toMatchObject({ address: '127.0.0.1', port });
    } finally {
      await server.close();
    }
  });
});

describe('createServer — file download route wiring', () => {
  let server: PimoteServer;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    serveFileDownloadRoute.mockReset();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    warn.mockRestore();
    await server?.close();
  });

  it('delegates a /d request to the process-lifetime download manager before SPA fallback', async () => {
    const downloads = makeDownloads();
    serveFileDownloadRoute.mockImplementation(async (req, res) => {
      if (req.url !== '/d/opaque-1') {
        return false;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('downloaded');
      return true;
    });

    server = await createServer(
      { roots: [], managerRoot: '/tmp/manager-root', idleTimeout: 60_000, bufferSize: 10, port: 0 },
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      new InMemoryStaticHostRegistry(),
      downloads,
    );
    await server.start(0);
    const port = (server.httpServer.address() as AddressInfo).port;

    const response = await fetch(`http://127.0.0.1:${port}/d/opaque-1`);

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('downloaded');
    expect(serveFileDownloadRoute).toHaveBeenCalledWith(expect.anything(), expect.anything(), downloads);
  });
});

describe('createServer — workspaces_changed broadcast wiring', () => {
  let server: PimoteServer;

  afterEach(async () => {
    await server?.close();
  });

  it('broadcasts the listing service-built delta on registry mutations and on repo-index refreshes', async () => {
    const workspace: WorkspaceInfo = {
      path: '/w/a',
      name: 'a',
      nature: 'code',
      shortcutCount: 0,
      favorite: true,
      archived: false,
      tags: [],
      missing: false,
      activeConversationCount: 0,
      externalProcessCount: 0,
    };
    const registryListeners: Array<(change: { changedPaths: Array<string>; removedPaths: Array<string> }) => void> = [];
    const workspaceRegistry = {
      onChange: (cb: (change: { changedPaths: Array<string>; removedPaths: Array<string> }) => void) => {
        registryListeners.push(cb);
        return () => {};
      },
      list: async () => [{ ...workspace }],
    } as unknown as WorkspaceRegistry;
    const refreshListeners: Array<(change: { changedPaths: Array<string>; removedPaths: Array<string> }) => void> = [];
    const repoIndex = {
      roots: ['/w'],
      list: async () => [],
      setOnRefreshed: (cb: (change: { changedPaths: Array<string>; removedPaths: Array<string> }) => void) => {
        refreshListeners.push(cb);
      },
    } as unknown as RepoIndex;
    const delta: PimoteEvent = { type: 'workspaces_changed', changed: [{ ...workspace }], removedPaths: ['/w/gone'], epoch: 3 };
    const buildDelta = vi.fn(async () => delta);
    const workspaceListing = { buildDelta } as unknown as WorkspaceListingService;

    server = await createServer(
      { roots: [], managerRoot: '/tmp/manager-root', idleTimeout: 60_000, bufferSize: 10, port: 0 },
      { getAllConversations: () => [] } as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      new InMemoryStaticHostRegistry(),
      makeDownloads(),
      undefined,
      repoIndex,
      workspaceRegistry,
      workspaceListing,
    );
    await server.start(0);

    const seen: Array<PimoteEvent> = [];
    server.clientRegistry.set('c1', { sendToClient: (event: PimoteEvent) => seen.push(event) } as any);

    // Curation and hub changes route through the registry subscription.
    expect(registryListeners).toHaveLength(1);
    registryListeners[0]({ changedPaths: ['/w/a'], removedPaths: ['/w/gone'] });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(seen).toContainEqual(delta);
    expect(buildDelta).toHaveBeenLastCalledWith(['/w/a'], ['/w/gone']);

    // Changed repo refreshes ride the same channel.
    seen.length = 0;
    expect(refreshListeners).toHaveLength(1);
    refreshListeners[0]({ changedPaths: ['/w/discovered'], removedPaths: ['/w/removed'] });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(seen).toContainEqual(delta);
    expect(buildDelta).toHaveBeenLastCalledWith(['/w/discovered'], ['/w/removed']);
  });
});

describe('createServer — conversation metadata invalidation', () => {
  let server: PimoteServer;

  afterEach(async () => {
    await server?.close();
  });

  it.each(['onStatusChange', 'onConversationClosed'] as const)('%s invalidates targeted metadata without a workspace delta', async (callback) => {
    const invalidateConversationMetadata = vi.fn();
    const buildDelta = vi.fn();
    const workspaceListing = { invalidateConversationMetadata, buildDelta } as unknown as WorkspaceListingService;
    const conversationManager = {
      getConversation: () => undefined,
      getAllConversations: () => [],
    } as any;
    server = await createServer(
      { roots: [], managerRoot: '/tmp/manager-root', idleTimeout: 60_000, bufferSize: 10, port: 0 },
      conversationManager,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      new InMemoryStaticHostRegistry(),
      makeDownloads(),
      undefined,
      undefined,
      undefined,
      workspaceListing,
    );
    await server.start(0);
    const seen: Array<PimoteEvent> = [];
    server.clientRegistry.set('c1', { sendToClient: (event: PimoteEvent) => seen.push(event) } as any);
    conversationManager[callback]('s', '/w/a');
    expect(invalidateConversationMetadata).toHaveBeenCalledWith(['/w/a']);
    expect(seen.map((event) => event.type)).toEqual(['conversation_state_changed']);
    expect(buildDelta).not.toHaveBeenCalled();
  });
});

describe('createServer — app name branding', () => {
  let server: PimoteServer;
  let tmp: string;
  let previousClientDir: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'pimote-brand-'));
    mkdirSync(join(tmp, 'pwa'), { recursive: true });
    writeFileSync(
      join(tmp, 'index.html'),
      '<!doctype html><html><head>' + '<meta name="application-name" content="Pimote" />' + '<meta name="apple-mobile-web-app-title" content="Pimote" />' + '</head></html>',
    );
    writeFileSync(join(tmp, 'pwa', 'manifest.json'), JSON.stringify({ name: 'Pimote', short_name: 'Pimote', start_url: '/' }));
    previousClientDir = process.env.CLIENT_DIR;
    process.env.CLIENT_DIR = tmp;
  });

  afterEach(async () => {
    await server?.close();
    if (previousClientDir === undefined) {
      delete process.env.CLIENT_DIR;
    } else {
      process.env.CLIENT_DIR = previousClientDir;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  async function startWith(config: Record<string, unknown>): Promise<string> {
    server = await createServer(
      { roots: [], managerRoot: '/tmp/manager-root', idleTimeout: 60_000, bufferSize: 10, port: 0, ...config },
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      new InMemoryStaticHostRegistry(),
      makeDownloads(),
    );
    await server.start(0);
    const port = (server.httpServer.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}`;
  }

  it('serves the manifest and HTML shell with the configured app name', async () => {
    const base = await startWith({ appName: 'Desk Pi' });

    const manifest = await (await fetch(`${base}/pwa/manifest.json`)).json();
    expect(manifest.name).toBe('Desk Pi');
    expect(manifest.short_name).toBe('Desk Pi');
    expect(manifest.start_url).toBe('/');

    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain('<meta name="application-name" content="Desk Pi" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Desk Pi" />');

    const spaFallback = await (await fetch(`${base}/some/client/route`)).text();
    expect(spaFallback).toContain('<meta name="application-name" content="Desk Pi" />');
  });

  describe('composer attachments', () => {
    const headers = { 'content-type': 'application/octet-stream' };
    let cache: string;

    beforeEach(() => {
      cache = mkdtempSync(join(tmpdir(), 'pimote-attachment-'));
      vi.stubEnv('XDG_CACHE_HOME', cache);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      rmSync(cache, { recursive: true, force: true });
    });

    it('writes private, distinct agent-readable files and never serves an upload URL', async () => {
      const base = await startWith({});
      const url = new URL('/api/attachments', base);
      url.searchParams.set('name', String.raw`../../private\June notes.tar.gz`);
      const upload = async (body: Buffer) => {
        const response = await fetch(url, { method: 'POST', headers: { ...headers, origin: base }, body });
        expect(response.status).toBe(201);
        const { path } = (await response.json()) as { path: string };
        expect(dirname(dirname(path))).toBe(join(cache, 'pimote', 'attachments'));
        expect(basename(path)).toBe('June notes.tar.gz');
        expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        return path;
      };
      const bytes = Buffer.from([0, 128, 255]);
      const first = await upload(bytes);
      url.searchParams.set('conversationId', randomUUID());
      const second = await upload(Buffer.alloc(0));
      expect(second).not.toBe(first);
      expect(await readFile(first)).toEqual(bytes);
      expect(await readFile(second)).toHaveLength(0);
      expect((await fetch(url)).status).toBe(405);
    });

    it('rejects cross-origin, mistyped, invalid, oversized and unroutable uploads before writing', async () => {
      const base = await startWith({});
      const url = `${base}/api/attachments?name=test.bin`;
      const upload = { method: 'POST', headers, body: 'abc' };
      expect((await fetch(url, { ...upload, headers: { ...headers, origin: 'https://other.test' } })).status).toBe(403);
      expect((await fetch(url, { ...upload, headers: {} })).status).toBe(415);
      expect((await fetch(`${base}/api/attachments?name=..`, upload)).status).toBe(400);
      expect((await fetch(`${url}&conversationId=${randomUUID()}~conversation`, upload)).status).toBe(503);
      const oversized = request(url, { method: 'POST', headers: { ...headers, 'content-length': 100 * 1024 * 1024 + 1 } });
      oversized.flushHeaders();
      const [response] = await once(oversized, 'response');
      response.resume();
      expect(response.statusCode).toBe(413);
      oversized.destroy();
      expect(await readdir(cache)).toEqual([]);
    });

    it('removes partial files after an interrupted stream', async () => {
      const base = await startWith({});
      const dir = join(cache, 'pimote', 'attachments');
      const upload = request(`${base}/api/attachments?name=incomplete.bin`, { method: 'POST', headers });
      upload.on('error', () => {});
      upload.write('part');
      await vi.waitFor(async () => expect(await readdir(dir)).toHaveLength(1));
      upload.destroy();
      await vi.waitFor(async () => expect(await readdir(dir)).toEqual([]));
    });
  });

  it('reads inline images from disk without serving non-image files or caching stale bytes', async () => {
    const base = await startWith({});
    const path = join(tmp, 'my plot#.png');
    const url = new URL('/api/images/file', base);
    url.searchParams.set('url', pathToFileURL(path).href);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>';
    writeFileSync(path, svg);
    const image = await fetch(url);
    expect(image.headers.get('content-type')).toBe('image/svg+xml');
    expect(blocksScripts(image.headers.get('content-security-policy'))).toBe(true);
    expect(image.headers.get('cache-control')).toBe('no-store');
    expect(await image.text()).toBe(svg);

    writeFileSync(path, 'not an image');
    expect((await fetch(url)).status).toBe(404);
  });

  it('serves content-addressed images and enables WebSocket compression', async () => {
    const base = await startWith({});
    const bytes = Buffer.from([8, 6, 7, 5, 3, 0, 9]);
    const upload = await fetch(`${base}/api/images`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: bytes });
    expect(upload.status).toBe(201);
    const { url } = (await upload.json()) as { url: string };
    const image = await fetch(new URL(url, base));
    expect(image.status).toBe(200);
    expect(blocksScripts(image.headers.get('content-security-policy'))).toBe(false);
    expect(Buffer.from(await image.arrayBuffer())).toEqual(bytes);
    expect(server!.wss.options.perMessageDeflate).toMatchObject({ threshold: 1024, clientNoContextTakeover: true, serverNoContextTakeover: true });
  });

  it('serves uploaded XML images with scripts blocked and their content unchanged', async () => {
    const base = await startWith({});
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/><script>alert(1)</script></svg>';
    for (const [inputType, contentType] of [
      ['Image/SVG+XML; charset=UTF-8', 'image/svg+xml'],
      ['image/example+xml', 'image/example+xml'],
    ]) {
      const upload = await fetch(`${base}/api/images`, {
        method: 'POST',
        headers: { 'Content-Type': inputType },
        body: svg,
      });
      expect(upload.status).toBe(201);
      const { url } = (await upload.json()) as { url: string };

      const response = await fetch(new URL(url, base));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(contentType);
      expect(blocksScripts(response.headers.get('content-security-policy'))).toBe(true);
      expect(response.headers.get('cache-control')).toContain('immutable');
      await expect(response.text()).resolves.toBe(svg);

      const head = await fetch(new URL(url, base), { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(blocksScripts(head.headers.get('content-security-policy'))).toBe(true);
      expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength(svg)));
      await expect(head.text()).resolves.toBe('');
    }
  });

  it('falls back to the default name when the config has none', async () => {
    const base = await startWith({});

    const manifest = await (await fetch(`${base}/pwa/manifest.json`)).json();
    expect(manifest.name).toBe('Pimote');
  });
});

describe('createServer — server_capabilities advertisement', () => {
  let server: PimoteServer;

  afterEach(async () => {
    await server?.close();
  });

  async function startServer(voiceOrchestrator: unknown): Promise<number> {
    server = await createServer(
      { roots: [], managerRoot: '/tmp/manager-root', idleTimeout: 60_000, bufferSize: 10, port: 0 },
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      voiceOrchestrator as any,
      new InMemoryStaticHostRegistry(),
      makeDownloads(),
    );
    await server.start(0);
    return (server.httpServer.address() as AddressInfo).port;
  }

  /** Resolves with the server's capabilities event for a fresh WS connection. */
  function awaitCapabilities(port: number): Promise<ServerCapabilitiesEvent> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('timed out waiting for server_capabilities'));
      }, 2000);
      ws.on('message', (raw) => {
        const event = JSON.parse(String(raw)) as PimoteEvent;
        if (event.type === 'server_capabilities') {
          clearTimeout(timer);
          ws.close();
          resolve(event);
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  it('advertises a stable server ID across restarts and disables voice without an orchestrator', async () => {
    const port = await startServer(undefined);
    const capabilities = await awaitCapabilities(port);
    expect(capabilities).toEqual({
      type: 'server_capabilities',
      serverId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      voice: false,
      apps: false,
      harnesses: [expect.objectContaining({ id: 'pi', default: true })],
      tagSnippets: [],
    });
    await server.close();
    const restarted = await awaitCapabilities(await startServer(undefined));
    expect(restarted.serverId).toBe(capabilities.serverId);
  });

  it('advertises voice enabled when a voice orchestrator is wired', async () => {
    const port = await startServer({ callHolder: new Map() });
    await expect(awaitCapabilities(port)).resolves.toEqual({
      type: 'server_capabilities',
      serverId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      voice: true,
      apps: false,
      harnesses: [expect.objectContaining({ id: 'pi', default: true })],
      tagSnippets: [],
    });
  });
});

describe('createServer — malformed WebSocket frames', () => {
  let server: PimoteServer;
  let error: ReturnType<typeof vi.spyOn>;
  let log: ReturnType<typeof vi.spyOn>;

  afterEach(async () => {
    error?.mockRestore();
    log?.mockRestore();
    await server?.close();
  });

  function awaitOpen(ws: WebSocket): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for WebSocket open')), 2000);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  function awaitClose(ws: WebSocket): Promise<number> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for WebSocket close')), 2000);
      ws.once('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      ws.once('error', () => {
        // The malformed frame is written through the client socket. The ws
        // client can report the resulting peer close as an error as well.
      });
    });
  }

  it('handles an unmasked frame, cleans up the client, and accepts another connection', async () => {
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const releaseConnection = vi.fn();
    const workspaceListing = { releaseConnection } as unknown as WorkspaceListingService;
    server = await createServer(
      { roots: [], managerRoot: '/tmp/manager-root', idleTimeout: 60_000, bufferSize: 10, port: 0 },
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      new InMemoryStaticHostRegistry(),
      makeDownloads(),
      undefined,
      undefined,
      undefined,
      workspaceListing,
    );
    await server.start(0);
    const port = (server.httpServer.address() as AddressInfo).port;
    const clientId = 'malformed-client';
    const malformed = new WebSocket(`ws://127.0.0.1:${port}/ws?clientId=${clientId}`);
    await awaitOpen(malformed);
    expect(server.clientRegistry.has(clientId)).toBe(true);

    const close = awaitClose(malformed);
    const socket = (malformed as unknown as RawSocketOwner)._socket;
    expect(socket).toBeDefined();
    socket!.write(Buffer.from([0x81, 0x01, 0x78]));
    await expect(close).resolves.toBe(1002);

    expect(error.mock.calls.some(([, err]) => (err as { code?: string })?.code === 'WS_ERR_EXPECTED_MASK')).toBe(true);
    await vi.waitFor(() => expect(server.clientRegistry.has(clientId)).toBe(false), { timeout: 2000 });
    expect(releaseConnection).toHaveBeenCalledTimes(1);
    const [releasedOwner] = releaseConnection.mock.calls[0] ?? [];
    expect(releasedOwner).toEqual(expect.any(String));
    expect(releasedOwner).not.toBe(clientId);

    const healthy = new WebSocket(`ws://127.0.0.1:${port}/ws?clientId=healthy-client`);
    const capabilities = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for capabilities')), 2000);
      healthy.once('message', (raw) => {
        clearTimeout(timer);
        expect((JSON.parse(String(raw)) as PimoteEvent).type).toBe('server_capabilities');
        resolve();
      });
      healthy.once('error', reject);
    });
    await awaitOpen(healthy);
    await capabilities;
    healthy.close();
  });

  it('logs the close code, reason, and last inbound frame', async () => {
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    server = await createServer(
      { roots: [], managerRoot: '/tmp/manager-root', idleTimeout: 60_000, bufferSize: 10, port: 0 },
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      new InMemoryStaticHostRegistry(),
      makeDownloads(),
    );
    await server.start(0);
    const port = (server.httpServer.address() as AddressInfo).port;
    const clientId = 'close-diagnostic-client';
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?clientId=${clientId}`);
    await awaitOpen(ws);

    const pong = new Promise<void>((resolve) => {
      ws.once('pong', resolve);
    });
    ws.ping();
    await pong;
    const close = awaitClose(ws);
    ws.close(4001, 'diagnostic');
    await expect(close).resolves.toBe(4001);

    await vi.waitFor(() => {
      const disconnect = log.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.includes(`clientId=${clientId}`) && message.includes('WebSocket client disconnected'));
      expect(disconnect).toContain('code=4001');
      expect(disconnect).toContain('reason="diagnostic"');
      expect(disconnect).toContain('lastInboundType=ping');
      expect(disconnect).toMatch(/lastInboundAgeMs=\d+/);
    });
  });

  it('handles socket errors after rejecting a version-mismatched connection', async () => {
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const clientDir = mkdtempSync(join(tmpdir(), 'pimote-ws-'));
    mkdirSync(join(clientDir, '_app'), { recursive: true });
    writeFileSync(join(clientDir, '_app', 'version.json'), JSON.stringify({ version: 'server-version' }));
    const previousClientDir = process.env.CLIENT_DIR;
    process.env.CLIENT_DIR = clientDir;
    try {
      server = await createServer(
        { roots: [], managerRoot: '/tmp/manager-root', idleTimeout: 60_000, bufferSize: 10, port: 0 },
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        new InMemoryStaticHostRegistry(),
        makeDownloads(),
      );
      await server.start(0);
    } finally {
      if (previousClientDir === undefined) {
        delete process.env.CLIENT_DIR;
      } else {
        process.env.CLIENT_DIR = previousClientDir;
      }
      rmSync(clientDir, { recursive: true, force: true });
    }

    const fakeWs = Object.assign(new EventEmitter(), {
      close: vi.fn(),
      send: vi.fn((_payload: string, callback?: () => void) => callback?.()),
    });
    server.wss.emit('connection', fakeWs as any, { url: '/ws?version=client-version' } as any);

    expect(() => fakeWs.emit('error', Object.assign(new Error('malformed'), { code: 'WS_ERR_EXPECTED_MASK' }))).not.toThrow();
    expect(fakeWs.close).toHaveBeenCalled();
  });
});

describe('createServer — control document frame policy', () => {
  let server: PimoteServer;
  let clientRoot: string;
  let previousClientDir: string | undefined;
  let staticHostRegistry: InMemoryStaticHostRegistry;

  const indexHtml = '<!doctype html><html><body>pwa index</body></html>';
  const customHtml = '<!doctype html><html><body>custom document</body></html>';
  const bundleHtml = '<!doctype html><html><body>agent bundle</body></html>';

  beforeEach(async () => {
    clientRoot = mkdtempSync(join(tmpdir(), 'pimote-frame-policy-'));
    mkdirSync(join(clientRoot, 'bundle'), { recursive: true });
    writeFileSync(join(clientRoot, 'index.html'), indexHtml);
    writeFileSync(join(clientRoot, 'custom.html'), customHtml);
    writeFileSync(join(clientRoot, 'bundle', 'index.html'), bundleHtml);

    previousClientDir = process.env.CLIENT_DIR;
    process.env.CLIENT_DIR = clientRoot;

    staticHostRegistry = new InMemoryStaticHostRegistry();
    staticHostRegistry.register({
      slug: 'demo',
      folderPath: join(clientRoot, 'bundle'),
      conversationId: 'conversation',
      cardMetadata: { title: 'Demo' },
    });

    server = await createServer(
      { roots: [], managerRoot: '/tmp/manager-root', idleTimeout: 60_000, bufferSize: 10, port: 0 },
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      staticHostRegistry,
      makeDownloads(),
    );
    await server.start(0);
  });

  afterEach(async () => {
    await server?.close();
    if (previousClientDir === undefined) {
      delete process.env.CLIENT_DIR;
    } else {
      process.env.CLIENT_DIR = previousClientDir;
    }
    rmSync(clientRoot, { recursive: true, force: true });
  });

  function baseUrl(): string {
    const port = (server.httpServer.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}`;
  }

  it('sets frame-ancestors on control documents and preserves their content', async () => {
    const responses = [
      ['/', indexHtml],
      ['/index.html', indexHtml],
      ['/custom.html', customHtml],
      ['/some/client/route', indexHtml],
    ] as const;

    for (const [path, expectedBody] of responses) {
      const response = await fetch(`${baseUrl()}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
      await expect(response.text()).resolves.toBe(expectedBody);
    }
  });

  it('blocks scripts in static SVGs without restricting JavaScript assets', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/><script>alert(1)</script></svg>';
    const javascript = 'console.log("interactive");';
    mkdirSync(join(clientRoot, '_app', 'immutable'), { recursive: true });
    writeFileSync(join(clientRoot, '_app', 'immutable', 'logo.svg'), svg);
    writeFileSync(join(clientRoot, 'app.js'), javascript);

    const image = await fetch(`${baseUrl()}/_app/immutable/logo.svg`);
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/svg+xml');
    expect(blocksScripts(image.headers.get('content-security-policy'))).toBe(true);
    expect(image.headers.get('cache-control')).toContain('immutable');
    await expect(image.text()).resolves.toBe(svg);

    const script = await fetch(`${baseUrl()}/app.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toContain('javascript');
    expect(blocksScripts(script.headers.get('content-security-policy'))).toBe(false);
    await expect(script.text()).resolves.toBe(javascript);
  });

  it('sets frame-ancestors on the SPA fallback 404', async () => {
    rmSync(join(clientRoot, 'index.html'));

    const response = await fetch(`${baseUrl()}/missing/client/route`);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    await expect(response.text()).resolves.toBe(JSON.stringify({ error: 'not found' }));
  });

  it('serves static-host bundles with security headers', async () => {
    const response = await fetch(`${baseUrl()}/s/demo/`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBeTruthy();
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    await expect(response.text()).resolves.toBe(bundleHtml);
  });

  it('supports ETag/304, HEAD, Content-Length, no-store on fallback, and compression for compressible assets', async () => {
    const largeJs = `export const payload = ${JSON.stringify('pimote-'.repeat(300))};\n`;
    mkdirSync(join(clientRoot, '_app', 'immutable'), { recursive: true });
    writeFileSync(join(clientRoot, '_app', 'immutable', 'chunk.js'), largeJs);

    // Fallback HTML carries no-store headers, ETag, and Content-Length.
    const fallback = await fetch(`${baseUrl()}/some/spa/route`);
    expect(fallback.status).toBe(200);
    expect(fallback.headers.get('cache-control')).toContain('no-store');
    expect(fallback.headers.get('cdn-cache-control')).toBe('no-store');
    const fallbackEtag = fallback.headers.get('etag');
    expect(fallbackEtag).toBeTruthy();

    const fallback304 = await fetch(`${baseUrl()}/some/spa/route`, { headers: { 'If-None-Match': fallbackEtag! } });
    expect(fallback304.status).toBe(304);

    // HEAD request returns headers with empty body.
    const head = await fetch(`${baseUrl()}/_app/immutable/chunk.js`, { method: 'HEAD', headers: { 'Accept-Encoding': 'identity' } });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength(largeJs)));
    await expect(head.text()).resolves.toBe('');

    // Brotli/gzip compression and conditional 304 on immutable asset.
    const br = await fetch(`${baseUrl()}/_app/immutable/chunk.js`, { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(br.status).toBe(200);
    expect(br.headers.get('content-encoding')).toBe('br');
    expect(br.headers.get('vary')).toBe('Accept-Encoding');
    await expect(br.text()).resolves.toBe(largeJs);

    const etag = br.headers.get('etag');
    expect(etag).toBeTruthy();
    const cached = await fetch(`${baseUrl()}/_app/immutable/chunk.js`, { headers: { 'If-None-Match': etag! } });
    expect(cached.status).toBe(304);
  });
});
