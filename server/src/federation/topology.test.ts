import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { Control } from './control.js';
import { projectUser } from './config.js';
import { loadFederation, Topology } from './topology.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pimote-topology-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('federation configuration', () => {
  it('enables federation by file presence and fails startup on invalid settings', () => {
    const file = join(root, 'federation.json');
    const load = () => loadFederation(file, root);
    expect(load()).toBeUndefined();
    writeFileSync(file, '{}');
    expect(load()?.aggregates).toBe(false);
    writeFileSync(file, '{');
    expect(load).toThrow('Invalid federation JSON');
    writeFileSync(file, JSON.stringify({ upstreams: [{ url: 'https://user:password@example.org' }] }));
    expect(load).toThrow('HTTP(S) origin');
  });

  it('resolves proxy headers for the control handshake without publishing credentials', async () => {
    const proxy = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(proxy, 'listening');
    const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const headers = { 'CF-Access-Client-Id': 'client', 'CF-Access-Client-Secret': '$TEST_ACCESS_SECRET' };
    vi.stubEnv('TEST_ACCESS_SECRET', 'only-on-this-hop');
    const server = new Topology({ upstreams: [{ url, headers }] }, root);
    const control = new Control(server, () => undefined);
    try {
      const connected = once(proxy, 'connection');
      control.start();
      const [, request] = await connected;
      const received: IncomingMessage = request;
      expect(received.headers).toMatchObject({ 'cf-access-client-id': 'client', 'cf-access-client-secret': 'only-on-this-hop' });
      expect(received.headers.authorization).toBeUndefined();
      expect(JSON.stringify(server.advertise())).not.toContain('only-on-this-hop');
    } finally {
      control.close();
      proxy.close();
    }
  });

  it('rejects missing secrets, invalid values and overrides of routing headers', () => {
    const url = 'https://upstream.example';
    const connect = (headers: Record<string, string>) => new Topology({ upstreams: [{ url, headers }] }, root);
    const headers = { 'CF-Access-Client-Id': 'client', 'CF-Access-Client-Secret': '$TEST_ACCESS_SECRET' };
    vi.stubEnv('TEST_ACCESS_SECRET', undefined);
    expect(() => connect(headers)).toThrow('TEST_ACCESS_SECRET');
    expect(() => connect({ 'X-Pimote-Via': 'another-server' })).toThrow('Reserved');
    expect(() => connect({ Host: 'other.example' })).toThrow('Reserved');
    vi.stubEnv('TEST_ACCESS_SECRET', 'only-on-this-hop\r\nsecond: field');
    expect(() => connect(headers)).toThrow(/invalid character/i);
  });

  it('keeps projected usernames stable across restart and distinct between sending servers', () => {
    const config = { upstreams: [{ url: 'https://next' }] };
    const first = new Topology(config, root);
    const restarted = new Topology(config, root);
    const other = new Topology(config, join(root, 'other'));
    const user = (server: Topology, name: string) => projectUser(server.peers[0], server.id, name);
    expect(restarted.id).toBe(first.id);
    const bob = user(first, 'bob');
    expect(bob).toMatch(/^remote:/);
    expect(bob).toBe(user(restarted, 'bob'));
    expect(bob).not.toBe(user(other, 'bob'));
    expect(bob).not.toBe(user(first, 'bob2'));
    expect(user(first, '__proto__')).toMatch(/^remote:/);
    expect(user(first, 'a'.repeat(64)).length).toBeLessThanOrEqual(64);
  });
});

function node(name: string, ...sources: Array<string>) {
  return new Topology({ upstreams: sources.map((source) => ({ url: 'https://' + source })) }, join(root, name));
}

describe('federation discovery', () => {
  it('retains a route through an outage rather than switching to a later, higher-priority branch', () => {
    const leaf = node('leaf');
    const left = node('left', 'leaf');
    const right = node('right', 'leaf');
    const front = node('front', 'left', 'right');
    const [a, b] = front.peers;
    right.update(right.peers[0], leaf.advertise());
    front.update(b, right.advertise());
    front.update(a, left.advertise());
    expect(front.next(leaf.id)).toBe(b);
    left.update(left.peers[0], leaf.advertise());
    front.update(a, left.advertise());
    expect(front.next(leaf.id)).toBe(b);

    front.update(b);
    expect(front.routes()).toEqual([left.id]);
    expect(front.next(leaf.id)).toBeUndefined();
    expect(front.advertise().routes).toContainEqual({ id: leaf.id, parent: right.id, online: false });
    const restarting = node('right', 'leaf');
    front.update(b, restarting.advertise());
    expect(front.next(leaf.id)).toBeUndefined();
    restarting.update(restarting.peers[0], leaf.advertise());
    front.update(b, restarting.advertise());
    expect(front.next(leaf.id)).toBe(b);
    front.update(b, node('right').advertise());
    expect(front.next(leaf.id)).toBe(a);
  });

  it('prunes a duplicate subtree in configuration order and rejects a back edge hidden by the prune', () => {
    const front = node('front', 'left', 'right');
    const left = node('left', 'shared');
    const right = node('right', 'shared');
    const shared = node('shared', 'leaf');
    const leaf = node('leaf', 'front');
    // Only the right branch has heard that leaf came online.
    left.update(left.peers[0], shared.advertise());
    shared.update(shared.peers[0], leaf.advertise());
    right.update(right.peers[0], shared.advertise());
    front.update(front.peers[1], right.advertise());
    front.update(front.peers[0], left.advertise());
    expect(front.routes()).toEqual([left.id, shared.id, right.id]);
    expect(front.advertise().ancestry).toContainEqual([right.id, shared.id, leaf.id]);
    leaf.update(leaf.peers[0], front.advertise());
    expect(leaf.routes()).toEqual([]);
    expect(leaf.advertise().ancestry).toEqual([]);
  });

  it('converges on simultaneous cycles and recovers when the cycle is removed', () => {
    const a = node('a', 'b'),
      b = node('b', 'c'),
      c = node('c', 'a');
    function exchange() {
      const initial = [b.advertise(), c.advertise(), a.advertise()];
      [a, b, c].forEach((node, i) => node.update(node.peers[0], initial[i]));
    }
    exchange();
    exchange();
    exchange();
    const changes = vi.fn();
    a.onChange(changes);
    exchange();
    expect(changes).not.toHaveBeenCalled();
    expect(a.routes()).toEqual([]);
    b.update(b.peers[0], node('c').advertise());
    a.update(a.peers[0], b.advertise());
    expect(a.routes()).toEqual([b.id, c.id]);
  });
});
