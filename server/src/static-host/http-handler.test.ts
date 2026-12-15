import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import { mkdtemp, rm, writeFile, mkdir, symlink, truncate, readdir, readlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { allowsInlineScripts, allowsSameOriginScripts, blocksScripts } from '../../test-utils/csp.js';
import { InMemoryStaticHostRegistry } from './registry.js';
import { serveStaticHostRoute } from './http-handler.js';

interface FetchResult {
  status: number;
  contentType: string | null;
  cacheControl: string | null;
  nosniff: string | null;
  csp: string | null;
  body: string;
  handled: boolean;
}

describe('serveStaticHostRoute', () => {
  let root: string;
  let registry: InMemoryStaticHostRegistry;
  let server: http.Server;
  let port: number;
  let embedded: boolean;
  let lastHandled: boolean | null = null;
  let lastCompletion: Promise<boolean>;

  async function get(path: string): Promise<FetchResult> {
    lastHandled = null;
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    const body = await res.text();
    return {
      status: res.status,
      contentType: res.headers.get('content-type'),
      cacheControl: res.headers.get('cache-control'),
      nosniff: res.headers.get('x-content-type-options'),
      csp: res.headers.get('content-security-policy'),
      body,
      handled: lastHandled !== false,
    };
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'static-host-http-'));
    registry = new InMemoryStaticHostRegistry();
    embedded = false;

    server = http.createServer(async (req, res) => {
      lastCompletion = serveStaticHostRoute(req, res, registry, embedded);
      const handled = await lastCompletion;
      lastHandled = handled;
      if (!handled) {
        res.writeHead(599, { 'Content-Type': 'text/plain' });
        res.end('fell-through');
      }
    });
    await new Promise<void>((r) => {
      server.listen(0, '127.0.0.1', () => r());
    });
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((r) => {
      server.close(() => r());
    });
    await rm(root, { recursive: true, force: true });
  });

  async function bundle(name: string, files: Record<string, string>): Promise<string> {
    const folder = join(root, name);
    await mkdir(folder, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const full = join(folder, rel);
      await mkdir(join(full, '..'), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
    return folder;
  }

  it('confines embedded reports to an opaque origin without workers', async () => {
    embedded = true;
    const folderPath = await bundle('report', { 'index.html': '<script>run()</script>' });
    registry.register({ slug: 'report', folderPath, sessionId: 's', cardMetadata: { title: 'Report' } });
    const { csp } = await get('/s/report/');
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).toContain("worker-src 'none'");
  });

  it('serves index.html when the path points at the bundle root', async () => {
    const folder = await bundle('demo', { 'index.html': '<h1>hi</h1>' });
    registry.register({ slug: 'demo', folderPath: folder, sessionId: 's', cardMetadata: { title: 'D' } });

    const r = await get('/s/demo/');
    expect(r.status).toBe(200);
    expect(r.contentType).toMatch(/text\/html/);
    expect(r.body).toBe('<h1>hi</h1>');
  });

  it.skipIf(process.platform !== 'linux')('closes the connection and settles the route when reading fails', async () => {
    registry.register({ slug: 'proc', folderPath: '/proc/self', sessionId: 's', cardMetadata: { title: 'Proc' } });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(fetch(`http://127.0.0.1:${port}/s/proc/mem`)).rejects.toThrow();
      await expect(lastCompletion).resolves.toBe(true);
    } finally {
      warning.mockRestore();
    }
  });

  it.skipIf(process.platform !== 'linux')('closes the source file and settles the route after a client disconnect', async () => {
    const folder = await bundle('large', { 'large.bin': '' });
    const file = join(folder, 'large.bin');
    await truncate(file, 128 * 1024 * 1024);
    registry.register({ slug: 'large', folderPath: folder, sessionId: 's', cardMetadata: { title: 'Large' } });

    const openFile = await realpath(file);
    const sourceIsOpen = async (): Promise<boolean> => {
      const descriptors = await readdir('/proc/self/fd');
      const targets = await Promise.all(descriptors.map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => undefined)));
      return targets.includes(openFile);
    };

    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/s/large/large.bin`, resolve).on('error', reject);
    });
    try {
      expect(response.statusCode).toBe(200);
      await new Promise<void>((resolve, reject) => {
        response.once('data', () => {
          response.pause();
          resolve();
        });
        response.once('error', reject);
      });
      expect(await sourceIsOpen()).toBe(true);
      response.destroy();
      await expect(lastCompletion).resolves.toBe(true);
      await vi.waitFor(async () => expect(await sourceIsOpen()).toBe(false), { timeout: 5000 });
    } finally {
      response.destroy();
    }
  });

  it('serves report HTML and styles verbatim with or without the optional theme helper', async () => {
    const custom = '<!doctype html>\n<html><head><link rel="stylesheet" href="style.css"></head><body>Résumé</body></html>\n';
    const themed = '<!doctype html>\n<html><head><script src="/pwa/theme-bridge.js"></script></head><body>Résumé</body></html>\n';
    const css = ':root { --pimote-ui-background: #abcdef; }\nbody { color: rebeccapurple; }\n';
    const folder = await bundle('reports', { 'index.html': custom, 'themed.html': themed, 'style.css': css });
    registry.register({ slug: 'reports', folderPath: folder, sessionId: 's', cardMetadata: { title: 'Reports' } });

    for (const [path, expected] of [
      ['/', custom],
      ['/themed.html', themed],
      ['/style.css', css],
    ]) {
      const result = await get(`/s/reports${path}`);
      expect(result.status).toBe(200);
      expect(result.body).toBe(expected);
    }
  });

  it('serves a nested asset and infers content-type from the extension', async () => {
    const folder = await bundle('demo', {
      'index.html': 'x',
      'assets/style.css': 'body{}',
      'assets/app.js': 'console.log(1)',
    });
    registry.register({ slug: 'demo', folderPath: folder, sessionId: 's', cardMetadata: { title: 'D' } });

    const css = await get('/s/demo/assets/style.css');
    expect(css.status).toBe(200);
    expect(css.contentType).toMatch(/text\/css/);
    expect(css.body).toBe('body{}');

    const js = await get('/s/demo/assets/app.js');
    expect(js.status).toBe(200);
    expect(js.contentType).toMatch(/javascript/);
  });

  it('blocks scripts in SVG assets while preserving reports and JavaScript assets', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/><script>alert(1)</script></svg>';
    const report = '<!doctype html><svg onload="console.log(1)"></svg><script>console.log("interactive")</script><script src="app.js"></script>';
    const javascript = 'console.log("interactive");';
    const folder = await bundle('demo', { 'icon.SVG': svg, 'index.html': report, 'app.js': javascript });
    registry.register({ slug: 'demo', folderPath: folder, sessionId: 's', cardMetadata: { title: 'D' } });

    const image = await get('/s/demo/icon.SVG');
    expect(image.status).toBe(200);
    expect(image.contentType).toBe('image/svg+xml');
    expect(blocksScripts(image.csp)).toBe(true);
    expect(image.body).toBe(svg);

    const head = await fetch(`http://127.0.0.1:${port}/s/demo/icon.SVG`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(blocksScripts(head.headers.get('content-security-policy'))).toBe(true);
    await expect(head.text()).resolves.toBe('');

    const html = await get('/s/demo/');
    expect(html.status).toBe(200);
    expect(html.body).toBe(report);
    expect(allowsInlineScripts(html.csp)).toBe(true);
    expect(allowsSameOriginScripts(html.csp)).toBe(true);

    const script = await get('/s/demo/app.js');
    expect(script.status).toBe(200);
    expect(script.body).toBe(javascript);
    expect(blocksScripts(script.csp)).toBe(false);
  });

  it('serves index.html when the path points at a subdirectory', async () => {
    const folder = await bundle('demo', { 'index.html': 'root', 'sub/index.html': 'sub' });
    registry.register({ slug: 'demo', folderPath: folder, sessionId: 's', cardMetadata: { title: 'D' } });

    const r = await get('/s/demo/sub/');
    expect(r.status).toBe(200);
    expect(r.body).toBe('sub');
  });

  it('returns 404 (not a fall-through) when the slug is unknown', async () => {
    const r = await get('/s/ghost/');
    expect(r.status).toBe(404);
    expect(r.body).not.toBe('fell-through');
  });

  it('falls through to the caller when the request does not match /s/<slug>/', async () => {
    const r = await get('/other/path');
    expect(r.handled).toBe(false);
    expect(r.status).toBe(599);
    expect(r.body).toBe('fell-through');
  });

  it('falls through for `/s` (no trailing slash, no slug)', async () => {
    const r = await get('/s');
    expect(r.handled).toBe(false);
  });

  it('returns 404 when the file inside the bundle is missing', async () => {
    const folder = await bundle('demo', { 'index.html': 'root' });
    registry.register({ slug: 'demo', folderPath: folder, sessionId: 's', cardMetadata: { title: 'D' } });

    const r = await get('/s/demo/missing.txt');
    expect(r.status).toBe(404);
  });

  it('rejects path traversal attempts that escape the bundle folder', async () => {
    const folder = await bundle('demo', { 'index.html': 'safe' });
    // Place a sibling secret outside the bundle folder.
    await writeFile(join(root, 'secret.txt'), 'SECRET', 'utf8');
    registry.register({ slug: 'demo', folderPath: folder, sessionId: 's', cardMetadata: { title: 'D' } });

    // Use percent-encoded separators so the URL parser doesn't normalise the
    // `..` segment away client-side. The handler is expected to decode the
    // path and then reject anything that resolves outside `folderPath`.
    const rPosix = await get('/s/demo/..%2Fsecret.txt');
    expect(rPosix.handled).toBe(true);
    expect(rPosix.status).toBe(404);
    expect(rPosix.body).not.toContain('SECRET');

    // Backslash-style traversal (Windows path separator). Must also be rejected
    // — platforms vary, and the handler should defend against both.
    const rWin = await get('/s/demo/..%5Csecret.txt');
    expect(rWin.handled).toBe(true);
    expect(rWin.status).toBe(404);
    expect(rWin.body).not.toContain('SECRET');
  });

  it('rejects a symlink inside the bundle that escapes the folder', async () => {
    const folder = await bundle('demo', { 'index.html': 'safe' });
    // Secret sibling outside the bundle, and a symlink inside the bundle to it.
    await writeFile(join(root, 'secret.txt'), 'SECRET', 'utf8');
    await symlink(join(root, 'secret.txt'), join(folder, 'leak.txt'));
    registry.register({ slug: 'demo', folderPath: folder, sessionId: 's', cardMetadata: { title: 'D' } });

    const r = await get('/s/demo/leak.txt');
    expect(r.handled).toBe(true);
    expect(r.status).toBe(404);
    expect(r.body).not.toContain('SECRET');
  });

  it('still serves a symlink that stays inside the bundle', async () => {
    const folder = await bundle('demo', { 'index.html': 'safe', 'real.txt': 'INSIDE' });
    await symlink(join(folder, 'real.txt'), join(folder, 'alias.txt'));
    registry.register({ slug: 'demo', folderPath: folder, sessionId: 's', cardMetadata: { title: 'D' } });

    const r = await get('/s/demo/alias.txt');
    expect(r.status).toBe(200);
    expect(r.body).toBe('INSIDE');
  });

  it('restricts report resources and connections while preserving local features', async () => {
    const folder = await bundle('demo', { 'index.html': 'hi' });
    registry.register({ slug: 'demo', folderPath: folder, sessionId: 's', cardMetadata: { title: 'D' } });

    const r = await get('/s/demo/');
    expect(r.nosniff).toBe('nosniff');
    expect(r.csp).toBeTruthy();

    const policies = r.csp!.split(',').map((policy) => {
      const directives = new Map<string, Array<string>>();
      for (const directive of policy.split(';')) {
        const [name, ...values] = directive.trim().split(/\s+/);
        const key = name.toLowerCase();
        if (!directives.has(key)) {
          directives.set(key, values);
        }
      }
      return directives;
    });
    const sources = (name: string) =>
      policies.flatMap((policy) => {
        const list = policy.get(name) ?? (name === 'form-action' ? undefined : policy.get('default-src'));
        return list ? [list] : [];
      });
    const localSources = new Set(["'self'", "'none'", "'unsafe-inline'", "'unsafe-eval'", 'data:', 'blob:']);
    for (const name of ['script-src', 'style-src', 'img-src', 'font-src', 'connect-src', 'form-action']) {
      expect(
        sources(name).some((list) => list.includes("'self'") && list.every((source) => localSources.has(source))),
        name,
      ).toBe(true);
    }
    for (const name of ['script-src', 'style-src']) {
      expect(
        sources(name).every((list) => list.includes("'unsafe-inline'")),
        name,
      ).toBe(true);
    }
    expect(sources('connect-src').some((list) => list.every((source) => ['http:', 'https:', "'none'"].includes(source)))).toBe(true);
  });

  it('sets a no-cache response for served files', async () => {
    const folder = await bundle('demo', { 'index.html': 'hi' });
    registry.register({ slug: 'demo', folderPath: folder, sessionId: 's', cardMetadata: { title: 'D' } });

    const r = await get('/s/demo/');
    expect(r.cacheControl).toBeTruthy();
    expect(r.cacheControl!.toLowerCase()).toMatch(/no-(cache|store)/);
  });

  it('sets Content-Length when uncompressed, supports ETag/304, and compresses compressible assets', async () => {
    const largeText = 'hello static host '.repeat(120);
    const folder = await bundle('demo', { 'app.js': largeText });
    registry.register({ slug: 'demo', folderPath: folder, sessionId: 's', cardMetadata: { title: 'D' } });

    const plain = await fetch(`http://127.0.0.1:${port}/s/demo/app.js`, { headers: { 'Accept-Encoding': 'identity' } });
    expect(plain.status).toBe(200);
    expect(plain.headers.get('content-length')).toBe(String(Buffer.byteLength(largeText)));
    const etag = plain.headers.get('etag');
    expect(etag).toBeTruthy();
    await expect(plain.text()).resolves.toBe(largeText);

    const notModified = await fetch(`http://127.0.0.1:${port}/s/demo/app.js`, { headers: { 'If-None-Match': etag! } });
    expect(notModified.status).toBe(304);

    const compressed = await fetch(`http://127.0.0.1:${port}/s/demo/app.js`, { headers: { 'Accept-Encoding': 'gzip' } });
    expect(compressed.status).toBe(200);
    expect(compressed.headers.get('content-encoding')).toBe('gzip');
    expect(compressed.headers.get('vary')).toBe('Accept-Encoding');
    await expect(compressed.text()).resolves.toBe(largeText);
  });
});
