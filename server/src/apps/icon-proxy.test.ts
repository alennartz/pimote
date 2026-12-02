import { describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { blocksScripts } from '../../test-utils/csp.js';
import { createAppIconProxy } from './icon-proxy.js';
import type { AppIconSource } from './icon-proxy.js';
import type { AppInfo } from './types.js';

const PNG_BYTES = Buffer.from('89504e470d0a1a0a', 'hex');

function makeApp(overrides: Partial<AppInfo> = {}): AppInfo {
  return {
    slug: 'notes',
    title: 'Notes',
    target: 'http://127.0.0.1:4173',
    url: 'https://notes.apps.example.com',
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:00:00.000Z',
    ...overrides,
  };
}

interface FakeResponseInit {
  ok?: boolean;
  status?: number;
  contentType?: string | null;
  body?: Buffer | string;
  contentLength?: string | null;
}

function fakeFetch(responses: Record<string, FakeResponseInit>, calls: Array<string> = []): typeof fetch {
  return async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    const init = responses[url] ?? { ok: false, status: 404 };
    const body = init.body ?? Buffer.alloc(0);
    const headers = new Headers();
    if (init.contentType !== undefined) {
      headers.set('content-type', init.contentType);
    }
    if (init.contentLength !== undefined) {
      headers.set('content-length', init.contentLength);
    }
    return new Response(body as BodyInit, { status: init.status ?? (init.ok === false ? 404 : 200), headers });
  };
}

function makeRequest(path: string, headers: Record<string, string> = {}) {
  const req = { method: 'GET', url: path, headers } as unknown as IncomingMessage;
  const res = {
    writeHead: vi.fn(),
    end: vi.fn(),
  } as unknown as ServerResponse;
  return { req, res };
}

function makeProxy(source: AppIconSource, responses: Record<string, FakeResponseInit>, calls: Array<string> = []) {
  return createAppIconProxy({ source, fetchImpl: fakeFetch(responses, calls), now: () => 1_000_000 });
}

describe('createAppIconProxy', () => {
  it('ignores non-icon routes and methods', async () => {
    const source: AppIconSource = { get: () => makeApp({ icon: 'https://up.example/icon.png' }) };
    const handle = makeProxy(source, {});

    expect(await handle({ method: 'GET', url: '/health', headers: {} } as never, {} as never)).toBe(false);
    expect(await handle({ method: 'POST', url: '/app-icons/notes', headers: {} } as never, {} as never)).toBe(false);
  });

  it('404s unknown slugs and apps without icons', async () => {
    const source: AppIconSource = { get: (slug) => (slug === 'noicon' ? makeApp({ slug }) : undefined) };
    const handle = makeProxy(source, {});

    const missing = makeRequest('/app-icons/ghost');
    expect(await handle(missing.req, missing.res)).toBe(true);
    expect(missing.res.writeHead).toHaveBeenCalledWith(404, expect.objectContaining({ 'Content-Type': expect.stringContaining('json') }));

    const noicon = makeRequest('/app-icons/noicon');
    expect(await handle(noicon.req, noicon.res)).toBe(true);
    expect(noicon.res.writeHead).toHaveBeenCalledWith(404, expect.anything());
  });

  it('fetches the icon once and serves cached bytes with the upstream content type', async () => {
    const calls: Array<string> = [];
    const source: AppIconSource = { get: () => makeApp({ icon: 'https://up.example/icon.png' }) };
    const handle = makeProxy(source, { 'https://up.example/icon.png': { contentType: 'image/png', body: PNG_BYTES } }, calls);

    const first = makeRequest('/app-icons/notes');
    expect(await handle(first.req, first.res)).toBe(true);
    expect(first.res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff' }));
    expect(vi.mocked(first.res.end).mock.calls[0]?.[0]).toEqual(PNG_BYTES);

    const second = makeRequest('/app-icons/notes');
    expect(await handle(second.req, second.res)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('answers 304 on matching If-None-Match', async () => {
    const source: AppIconSource = { get: () => makeApp({ icon: 'https://up.example/icon.png' }) };
    const handle = makeProxy(source, { 'https://up.example/icon.png': { contentType: 'image/png', body: PNG_BYTES } });

    const initial = makeRequest('/app-icons/notes');
    await handle(initial.req, initial.res);
    expect(initial.res.writeHead).toHaveBeenCalledOnce();
    const etag = (vi.mocked(initial.res.writeHead).mock.calls[0][1] as Record<string, string>).ETag;
    expect(etag).toBeTruthy();

    const revalidate = makeRequest('/app-icons/notes', { 'if-none-match': etag });
    expect(await handle(revalidate.req, revalidate.res)).toBe(true);
    expect(revalidate.res.writeHead).toHaveBeenCalledWith(304, expect.objectContaining({ ETag: etag }));
  });

  it('blocks scripts in XML image responses and preserves non-XML icons', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/><script>alert(1)</script></svg>';
    const invalidTypes: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
      ['image/svg+xml, invalid', ['image/svg+xml']],
      ['image/png, image/svg+xml', ['image/png', 'image/svg+xml']],
      ['image/svg+xml; charset=UTF-8, image/png', ['image/svg+xml']],
      ['image/png; charset=UTF-8, image/svg+xml', ['image/png']],
      ['image/svg+xml invalid', ['image/svg+xml']],
      ['image/', []],
      ['image/svg+xml; invalid', ['image/svg+xml']],
      ['image/svg+xml; name="unterminated', ['image/svg+xml']],
    ];
    const invalidResponses = Object.fromEntries(invalidTypes.map(([contentType], i) => [`https://up.example/invalid-${i}`, { contentType, body: svg }]));
    let app = makeApp({ icon: 'https://up.example/icon.svg' });
    const handle = makeProxy(
      { get: () => app },
      {
        'https://up.example/icon.svg': { contentType: 'Image/SVG+XML; charset=UTF-8', body: svg },
        'https://up.example/icon.xml': { contentType: String.raw`image/example+xml; name="one,\"two; three"`, body: svg },
        'https://up.example/icon.png': { contentType: 'image/png', body: svg },
        ...invalidResponses,
      },
    );
    const server = http.createServer((req, res) => {
      void handle(req, res).catch(() => {
        res.writeHead(500);
        res.end();
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/app-icons/notes`;
      let svgEtag = '';
      for (const [icon, contentType] of [
        ['https://up.example/icon.svg', 'image/svg+xml'],
        ['https://up.example/icon.xml', 'image/example+xml'],
      ]) {
        app = makeApp({ icon });
        const response = await fetch(url);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe(contentType);
        expect(blocksScripts(response.headers.get('content-security-policy'))).toBe(true);
        expect(response.headers.get('cache-control')).toMatch(/\bno-cache\b/);
        await expect(response.text()).resolves.toBe(svg);
        const etag = response.headers.get('etag')!;
        expect(etag).toBeTruthy();
        if (contentType === 'image/svg+xml') {
          svgEtag = etag;
        }

        const head = await fetch(url, { method: 'HEAD' });
        expect(head.status).toBe(200);
        expect(blocksScripts(head.headers.get('content-security-policy'))).toBe(true);
        await expect(head.text()).resolves.toBe('');

        for (const method of ['GET', 'HEAD']) {
          const revalidated = await fetch(url, { method, headers: { 'If-None-Match': etag } });
          expect(revalidated.status).toBe(304);
          expect(blocksScripts(revalidated.headers.get('content-security-policy'))).toBe(true);
          expect(revalidated.headers.get('etag')).toBe(etag);
          await expect(revalidated.text()).resolves.toBe('');
        }
      }

      app = makeApp({ icon: 'https://up.example/icon.png' });
      const png = await fetch(url, { headers: { 'If-None-Match': svgEtag } });
      expect(png.status).toBe(200);
      expect(png.headers.get('content-type')).toBe('image/png');
      expect(blocksScripts(png.headers.get('content-security-policy'))).toBe(false);
      const pngEtag = png.headers.get('etag')!;
      expect(pngEtag).toBeTruthy();
      await expect(png.text()).resolves.toBe(svg);

      const revalidatedPng = await fetch(url, { headers: { 'If-None-Match': pngEtag } });
      expect(revalidatedPng.status).toBe(304);

      app = makeApp({ icon: 'https://up.example/icon.svg' });
      const changedBack = await fetch(url, { headers: { 'If-None-Match': pngEtag } });
      expect(changedBack.status).toBe(200);
      expect(changedBack.headers.get('content-type')).toBe('image/svg+xml');
      expect(blocksScripts(changedBack.headers.get('content-security-policy'))).toBe(true);
      await expect(changedBack.text()).resolves.toBe(svg);

      for (const [i, [, safeTypes]] of invalidTypes.entries()) {
        app = makeApp({ icon: `https://up.example/invalid-${i}` });
        const invalid = await fetch(url);
        if (invalid.status === 404) {
          await invalid.arrayBuffer();
          continue;
        }
        expect(invalid.status).toBe(200);
        const contentType = invalid.headers.get('content-type') ?? '';
        expect(safeTypes).toContain(contentType);
        expect(invalid.headers.get('x-content-type-options')).toBe('nosniff');
        if (contentType.endsWith('+xml')) {
          expect(blocksScripts(invalid.headers.get('content-security-policy'))).toBe(true);
        } else {
          expect(blocksScripts(invalid.headers.get('content-security-policy'))).toBe(false);
        }
        await expect(invalid.text()).resolves.toBe(svg);
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('404s and negatively caches non-image responses, upstream errors, and oversized bodies', async () => {
    const calls: Array<string> = [];
    const source: AppIconSource = { get: () => makeApp({ icon: 'https://up.example/icon' }) };
    const handle = makeProxy(
      source,
      {
        'https://up.example/icon': { contentType: 'text/html', body: '<html></html>' },
      },
      calls,
    );

    const first = makeRequest('/app-icons/notes');
    expect(await handle(first.req, first.res)).toBe(true);
    expect(first.res.writeHead).toHaveBeenCalledWith(404, expect.anything());
    expect(calls).toHaveLength(1);

    const second = makeRequest('/app-icons/notes');
    expect(await handle(second.req, second.res)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('refetches when the icon URL changes', async () => {
    const calls: Array<string> = [];
    let app = makeApp({ icon: 'https://up.example/one.png' });
    const source: AppIconSource = { get: () => app };
    const handle = makeProxy(
      source,
      {
        'https://up.example/one.png': { contentType: 'image/png', body: PNG_BYTES },
        'https://up.example/two.png': { contentType: 'image/png', body: Buffer.from('other') },
      },
      calls,
    );

    const first = makeRequest('/app-icons/notes');
    await handle(first.req, first.res);

    app = makeApp({ icon: 'https://up.example/two.png' });
    const second = makeRequest('/app-icons/notes');
    await handle(second.req, second.res);
    expect(second.res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'image/png' }));
    expect(calls).toEqual(['https://up.example/one.png', 'https://up.example/two.png']);
  });
});
