import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { acquireDesktop, acquireServer, discoverServer } from './registry.js';

const registry = new URL('./registry.ts', import.meta.url).href;
let state: string;
beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), 'pimote-registry-'));
});
afterEach(() => rmSync(state, { recursive: true, force: true }));

it('elects one server, waits for readiness, and verifies the published listener', async () => {
  const claims = await Promise.all(Array.from({ length: 6 }, () => acquireServer(state)));
  const owners = claims.filter((claim) => claim !== null);
  expect(owners).toHaveLength(1);
  const [owner] = owners;
  const http = createServer((req, res) => {
    if (!owner.verify(req, res)) {
      res.end('not verification');
    }
  });
  try {
    const pending = discoverServer(state);
    await new Promise<void>((resolve) => {
      http.listen(0, '127.0.0.1', resolve);
    });
    const address = http.address();
    if (!address || typeof address === 'string') {
      throw new Error('No listener');
    }
    const endpoint = { url: `http://127.0.0.1:${address.port}`, embedded: false };
    owner.publish(endpoint);
    expect(await pending).toEqual(endpoint);
    http.removeAllListeners('request');
    http.on('request', (_, res) => res.end('wrong server'));
    await expect(discoverServer(state)).rejects.toThrow();
    expect(await acquireServer(state)).toBeNull();
  } finally {
    http.close();
    owner.release();
  }
  expect(await discoverServer(state)).toBeNull();
});

it('recovers after abrupt owner death without mistaking stale records for a live server', async () => {
  const crash = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { acquireServer } from ${JSON.stringify(registry)};
    const lease = await acquireServer(process.argv[1]);
    lease.publish({ url: 'http://127.0.0.1:12345', embedded: true });
    process.exit(42);
  `,
      state,
    ],
    { encoding: 'utf8' },
  );
  expect(crash.status, crash.stderr).toBe(42);
  expect(await discoverServer(state)).toBeNull();
  const next = await acquireServer(state);
  expect(next).not.toBeNull();
  next?.release();
});

it.skipIf(spawnSync('bun', ['--version']).status !== 0)('Bun contenders respect the running server and forward to the existing desktop', async () => {
  const server = await acquireServer(state);
  const received: Array<string | null> = [];
  const desktop = await acquireDesktop(state, null, (value) => {
    received.push(value);
  });
  try {
    await promisify(execFile)(
      'bun',
      [
        '-e',
        `
      import { acquireDesktop, acquireServer } from ${JSON.stringify(registry)};
      const state = ${JSON.stringify(state)};
      if (await acquireServer(state)) throw new Error('Duplicate server');
      if (await acquireDesktop(state, null, () => {})) throw new Error('Duplicate desktop');
    `,
      ],
      { timeout: 4000 },
    );
    expect(received).toEqual([null]);
  } finally {
    desktop?.release();
    server?.release();
  }
});

it('rejects launch requests without a valid signature', async () => {
  const received: Array<string | null> = [];
  const desktop = await acquireDesktop(state, null, (value) => {
    received.push(value);
  });
  try {
    const record: unknown = JSON.parse(readFileSync(join(state, 'desktop.instance.json'), 'utf8'));
    if (!record || typeof record !== 'object' || !('url' in record) || typeof record.url !== 'string') {
      throw new Error('Missing desktop listener');
    }
    const response = await fetch(`${record.url}/.well-known/pimote-instance`, {
      method: 'POST',
      headers: {
        'x-pimote-intent': Buffer.from('null').toString('base64url'),
        'x-pimote-challenge': 'a'.repeat(64),
        'x-pimote-signature': 'b'.repeat(64),
      },
    });
    expect(response.status).toBe(403);
    expect(received).toEqual([]);
  } finally {
    desktop?.release();
  }
});

it('forwards concurrent launches to one desktop independently of the server lease', async () => {
  const server = await acquireServer(state);
  const received: Array<string | null> = [];
  const intents = [null, 'https://example.com/', 'https://example.org/'];
  const claims = await Promise.all(
    intents.map((intent) =>
      acquireDesktop(state, intent, (value) => {
        received.push(value);
      }),
    ),
  );
  try {
    expect(claims.filter(Boolean)).toHaveLength(1);
    const forwarded = intents.filter((_, index) => !claims[index]);
    expect(received).toHaveLength(forwarded.length);
    expect(received).toEqual(expect.arrayContaining(forwarded));
  } finally {
    for (const claim of claims) {
      claim?.release();
    }
    server?.release();
  }
});
