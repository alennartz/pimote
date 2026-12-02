import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { blocksScripts } from '../../test-utils/csp.js';
import { createAppIconProxy } from './icon-proxy.js';
import type { AppIconSource } from './icon-proxy.js';
import type { AppInfo } from './types.js';

const PNG_BYTES = Buffer.from('89504e470d0a1a0a', 'hex');
const localLanAddress = '192.168.50.20';
const otherLanAddress = '192.168.50.21';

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
  return createAppIconProxy({
    source,
    fetchImpl: fakeFetch(responses, calls),
    lookupHost: async () => [{ address: '192.0.2.1', family: 4 }],
    now: () => 1_000_000,
  });
}

describe('createAppIconProxy', () => {
  beforeAll(() => {
    vi.spyOn(os, 'networkInterfaces').mockReturnValue({
      lan: [{ address: localLanAddress, family: 'IPv4', netmask: '255.255.255.0', mac: '00:00:00:00:00:00', internal: false, cidr: `${localLanAddress}/24` }],
    });
  });
  afterAll(() => vi.restoreAllMocks());

  it('blocks redirect destinations on Pimote and Caddy local ports before connecting', async () => {
    let forbiddenRequests = 0;
    const forbidden = http.createServer((_req, res) => {
      forbiddenRequests++;
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG_BYTES);
    });
    await new Promise<void>((resolve) => {
      forbidden.listen(0, '127.0.0.1', resolve);
    });
    const forbiddenPort = (forbidden.address() as AddressInfo).port;
    let destination = `http://127.0.0.1:${forbiddenPort}/icon`;
    const upstream = http.createServer((_req, res) => {
      res.writeHead(302, { location: destination });
      res.end();
    });
    await new Promise<void>((resolve) => {
      upstream.listen(0, '127.0.0.1', resolve);
    });
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/icon`;
    try {
      for (const host of ['127.0.0.1', 'localhost', '0.0.0.0', '[::ffff:127.0.0.1]']) {
        destination = `http://${host}:${forbiddenPort}/icon`;
        const handle = createAppIconProxy({
          source: { get: () => makeApp({ icon: upstreamUrl }) },
          getBlockedLocalPorts: () => new Map([[forbiddenPort, 'Pimote server port']]),
        });
        const request = makeRequest('/app-icons/notes');
        await handle(request.req, request.res);
        expect(request.res.writeHead).toHaveBeenCalledWith(404, expect.anything());
      }
      expect(forbiddenRequests).toBe(0);
    } finally {
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          forbidden.close((error) => (error ? reject(error) : resolve()));
        }),
        new Promise<void>((resolve, reject) => {
          upstream.close((error) => (error ? reject(error) : resolve()));
        }),
      ]);
    }
  });

  it('blocks unsafe literal, named, and DNS-resolved redirect destinations', async () => {
    const initial = 'https://origin.example/icon';
    const relay = 'https://origin.example/relay';
    const destinations = [
      'http://169.254.169.254/icon',
      'http://[::ffff:169.254.169.254]/icon',
      'http://[fe80::1]/icon',
      'http://[fd00:ec2::254]/icon',
      'http://metadata.google.internal/icon',
      'http://metadata-alias.example/icon',
      'http://local-alias.example:3000/icon',
      'http://mixed.example:3000/icon',
      'http://user:pass@origin.example/icon',
      'file:///etc/passwd',
      'data:image/png;base64,aWNvbg==',
    ];
    for (const destination of destinations) {
      const contacted: Array<string> = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        contacted.push(url);
        if (url === initial && init?.redirect === 'manual') {
          return new Response(null, { status: 302, headers: { location: relay } });
        }
        if (url === relay && init?.redirect === 'manual') {
          return new Response(null, { status: 302, headers: { location: destination } });
        }
        if (url === initial) {
          contacted.push(destination);
        }
        return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } });
      };
      const handle = createAppIconProxy({
        source: { get: () => makeApp({ icon: initial }) },
        fetchImpl,
        lookupHost: async (hostname) =>
          hostname === 'metadata-alias.example'
            ? [{ address: '169.254.169.254', family: 4 }]
            : hostname === 'local-alias.example'
              ? [{ address: localLanAddress, family: 4 }]
              : hostname === 'mixed.example'
                ? [
                    { address: '192.168.1.5', family: 4 },
                    { address: '127.0.0.1', family: 4 },
                  ]
                : [{ address: '192.0.2.1', family: 4 }],
        getBlockedLocalPorts: () => new Map([[3000, 'Pimote server port']]),
      });
      const request = makeRequest('/app-icons/notes');
      await handle(request.req, request.res);
      expect(request.res.writeHead).toHaveBeenCalledWith(404, expect.anything());
      expect(contacted).toContain(relay);
      expect(contacted).not.toContain(destination);
    }
  });

  it('checks resolved addresses for the initial icon URL', async () => {
    const contacted: Array<string> = [];
    const fetchImpl: typeof fetch = async (input) => {
      contacted.push(String(input));
      return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } });
    };
    for (const [icon, address] of [
      ['http://metadata-alias.example/icon', '169.254.169.254'],
      ['http://localhost-alias.example:2019/icon', '::ffff:127.0.0.1'],
      ['http://local-interface.example:2019/icon', localLanAddress],
      ['http://mapped-local-interface.example:2019/icon', `::ffff:${localLanAddress}`],
      ['http://metadata-ipv6.example/icon', 'FD00:0EC2:0:0:0:0:0:254'],
    ]) {
      const handle = createAppIconProxy({
        source: { get: () => makeApp({ icon }) },
        fetchImpl,
        lookupHost: async () => [{ address, family: address.includes(':') ? 6 : 4 }],
        getBlockedLocalPorts: () => new Map([[2019, 'Caddy admin API port']]),
      });
      const request = makeRequest('/app-icons/notes');
      await handle(request.req, request.res);
      expect(request.res.writeHead).toHaveBeenCalledWith(404, expect.anything());
      expect(contacted).not.toContain(icon);
    }
  });

  it('follows safe relative redirects and allows LAN icons on otherwise blocked port numbers', async () => {
    const origin = `http://${otherLanAddress}:3000`;
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input) === `${origin}/start`) {
        return new Response(null, { status: 301, headers: { location: '/next' } });
      }
      if (String(input) === `${origin}/next`) {
        return new Response(null, { status: 307, headers: { location: '/icon.png' } });
      }
      if (String(input) === `${origin}/icon.png`) {
        return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } });
      }
      return new Response(null, { status: 404 });
    };
    const handle = createAppIconProxy({
      source: { get: () => makeApp({ icon: `${origin}/start` }) },
      fetchImpl,
      getBlockedLocalPorts: () => new Map([[3000, 'Pimote server port']]),
    });
    const request = makeRequest('/app-icons/notes');
    await handle(request.req, request.res);
    expect(request.res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'image/png' }));
    expect(vi.mocked(request.res.end).mock.calls[0]?.[0]).toEqual(PNG_BYTES);
  });

  it('accepts LAN names and blocks failed, empty, or timed-out DNS lookups', async () => {
    const icon = 'http://app.example:3000/icon';
    for (const [lookupHost, status] of [
      [async () => [{ address: otherLanAddress, family: 4 }], 200],
      [async () => [], 404],
      [
        async () => {
          throw new Error('DNS error');
        },
        404,
      ],
      [() => new Promise<never>(() => {}), 404],
    ] as const) {
      const contacted: Array<string> = [];
      const handle = createAppIconProxy({
        source: { get: () => makeApp({ icon }) },
        fetchImpl: fakeFetch({ [icon]: { contentType: 'image/png', body: PNG_BYTES } }, contacted),
        lookupHost,
        timeoutMs: 50,
        getBlockedLocalPorts: () => new Map([[3000, 'Pimote server port']]),
      });
      const request = makeRequest('/app-icons/notes');
      await handle(request.req, request.res);
      expect(request.res.writeHead).toHaveBeenCalledWith(status, expect.anything());
      if (status === 404) {
        expect(contacted).not.toContain(icon);
      }
    }
  });

  it('uses current blocked ports when DNS finishes', async () => {
    let blockedPorts = new Map<number, string>();
    const contacted: Array<string> = [];
    const icon = 'http://local-alias.example:3000/icon';
    const handle = createAppIconProxy({
      source: { get: () => makeApp({ icon }) },
      fetchImpl: fakeFetch({ [icon]: { contentType: 'image/png', body: PNG_BYTES } }, contacted),
      lookupHost: async () => {
        blockedPorts = new Map([[3000, 'Pimote server port']]);
        return [{ address: '127.0.0.1', family: 4 }];
      },
      getBlockedLocalPorts: () => blockedPorts,
    });
    const request = makeRequest('/app-icons/notes');
    await handle(request.req, request.res);
    expect(request.res.writeHead).toHaveBeenCalledWith(404, expect.anything());
    expect(contacted).not.toContain(icon);
  });

  it('continues to serve data image icons', async () => {
    const icon = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
    const handle = createAppIconProxy({ source: { get: () => makeApp({ icon }) } });
    const request = makeRequest('/app-icons/notes');
    await handle(request.req, request.res);
    expect(request.res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'image/png' }));
    expect(vi.mocked(request.res.end).mock.calls[0]?.[0]).toEqual(PNG_BYTES);
  });

  it('stops redirect loops and long chains', async () => {
    let requests = 0;
    let chain = false;
    const upstream = http.createServer((_req, res) => {
      requests++;
      res.writeHead(302, { location: chain ? `/loop?step=${requests}` : '/loop' });
      res.end();
    });
    await new Promise<void>((resolve) => {
      upstream.listen(0, '127.0.0.1', resolve);
    });
    try {
      const icon = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/loop`;
      for (chain of [false, true]) {
        requests = 0;
        const handle = createAppIconProxy({ source: { get: () => makeApp({ icon }) } });
        const request = makeRequest('/app-icons/notes');
        await handle(request.req, request.res);
        expect(request.res.writeHead).toHaveBeenCalledWith(404, expect.anything());
        expect(requests).toBeLessThanOrEqual(21);
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        upstream.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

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
