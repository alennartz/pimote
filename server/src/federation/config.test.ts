import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { parseFederation, projectUser, serverId } from './config.js';
import { Control } from './control.js';
import { Topology } from './topology.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pimote-pair-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('requires explicit, distinct pairings and only enables known-ID messaging by default', () => {
  const peer = { id: randomUUID(), token: randomUUID() };
  expect(parseFederation({ peers: [peer] }).peers[0]).toMatchObject({ import: false, share: 'none', allowReshare: false, shareManager: false, allowMessages: true });
  expect(() => new Topology({ peers: [{ ...peer, id: serverId(root) }] }, root)).toThrow(/local server/);
  expect(() => parseFederation({ aliases: { desktop: 'Office' } })).toThrow(/UUID/);
  expect(() => parseFederation({ aliases: { [peer.id]: ' ' } })).toThrow(/non-blank/);
  expect(() => parseFederation({ peers: [peer, peer] })).toThrow(/Duplicate/);
  expect(() => parseFederation({ peers: [peer, { ...peer, id: randomUUID() }] })).toThrow(/different token/);
  expect(() => parseFederation({ peers: [{ ...peer, token: 'password' }] })).toThrow(/token/);
  expect(() => parseFederation({ peers: [{ ...peer, allowReshare: true, allowMessages: false }] })).toThrow(/allowReshare/);
  expect(() => parseFederation({ peers: [{ ...peer, url: 'https://user:password@desktop.example' }] })).toThrow('HTTP(S) origin');
  expect(() => parseFederation({ peers: [{ ...peer, headers: { Authorization: 'secret' } }] })).toThrow(/dial URL/);
  const dial = (headers: Record<string, string>) => parseFederation({ peers: [{ ...peer, url: 'https://desktop.example', headers }] });
  vi.stubEnv('TEST_ACCESS_SECRET', undefined);
  expect(() => dial({ Authorization: '$TEST_ACCESS_SECRET' })).toThrow('TEST_ACCESS_SECRET');
  expect(() => dial({ Authorization: 'a\nb' })).toThrow(/invalid character/i);
  expect(() => dial({ 'X-Pimote-Via': 'test' })).toThrow(/Reserved/);
  expect(() => dial({ Host: 'test' })).toThrow(/Reserved/);
});

it('maps users by requesting server, including indirect origins, not by the final hop', () => {
  const sender = randomUUID();
  const { users } = parseFederation({ users: { [sender]: { alex: 'local-alex' } } });
  expect(projectUser(users, sender, 'alex')).toBe('local-alex');
  const other = randomUUID();
  const first = projectUser(users, other, 'alex');
  expect(first).toMatch(/^remote:/);
  expect(projectUser(parseFederation({}).users, other, 'alex')).toBe(first);
  expect(projectUser(users, other, '__proto__')).not.toBe(first);
  expect(() => parseFederation({ users: { desktop: { alex: 'alex' } } })).toThrow(/UUID/);
  expect(() => parseFederation({ users: { [sender]: { ' alex': 'alex' } } })).toThrow(/canonical/);
});

it.each([true, false])('authenticates a reverse-only link before advertising or accepting requests (matching secret: %s)', async (matches) => {
  const listener = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing listener');
  }
  const token = randomUUID();
  const laptopDir = join(root, 'laptop');
  const vpsDir = join(root, 'vps');
  const vpsId = serverId(vpsDir);
  const laptopId = serverId(laptopDir);
  vi.stubEnv('LAPTOP_PEER_SECRET', matches ? token : randomUUID());
  vi.stubEnv('TEST_PROXY_HEADER', 'proxy-secret');
  const vps = new Topology({ peers: [{ id: laptopId, token, import: true }] }, vpsDir);
  const laptop = new Topology(
    {
      peers: [{ id: vpsId, token: '$LAPTOP_PEER_SECRET', url: `http://127.0.0.1:${address.port}`, share: 'local', headers: { 'CF-Access-Client-Secret': '$TEST_PROXY_HEADER' } }],
      users: { [vpsId]: { alex: 'local-alex' } },
    },
    laptopDir,
  );
  const front = new Control(
    vps,
    () => undefined,
    () => {},
  );
  const remote = new Control(
    laptop,
    (spec, notify) => {
      notify({ status: 'ready' });
      return { read: async () => ({ success: true, data: spec.user }), close: () => {} };
    },
    () => {},
  );
  listener.on('connection', (ws) => front.transport.accept(ws));
  try {
    const greeting = once(listener, 'connection');
    remote.transport.start();
    const [, request] = await greeting;
    expect(request.headers['cf-access-client-secret']).toBe('proxy-secret');
    expect(JSON.stringify(request.headers)).not.toContain(token);
    if (!matches) {
      await expect.poll(() => remote.transport.issues()).not.toEqual([]);
      expect(vps.routes()).toEqual([]);
      expect(vps.status().peers[0].online).toBe(false);
      return;
    }
    await expect.poll(() => vps.routes()).toEqual([laptopId]);
    expect(laptop.routes()).toEqual([]);
    expect(JSON.stringify([laptop.status(), vps.status()])).not.toMatch(/proxy-secret|local-alex/);
    const watch = { watch: randomUUID(), user: 'alex', origin: laptopId, clientId: `${vpsId}:tab`, invites: false, path: [vpsId, laptopId], resume: [] };
    const subscription = front.watch(watch, () => {});
    expect(await subscription?.read({ type: 'get_rotation' })).toMatchObject({ success: true, data: 'local-alex' });
    const rejection = vi.fn();
    const stranger = randomUUID();
    front.watch({ ...watch, watch: randomUUID(), clientId: `${stranger}:tab`, path: [stranger, ...watch.path] }, rejection);
    await expect.poll(() => rejection.mock.calls).toMatchObject([[{ status: 'closed' }]]);
    expect(await subscription?.read({ type: 'get_rotation' })).toMatchObject({ success: true });
    subscription?.close();
  } finally {
    remote.transport.close();
    front.transport.close();
    listener.close();
  }
});
