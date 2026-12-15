import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFederation, Topology } from './topology.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pimote-topology-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('federation configuration', () => {
  it('is off by default and fails closed on invalid link configuration', () => {
    vi.stubEnv('PIMOTE_FEDERATION', undefined);
    expect(loadFederation()).toBeUndefined();
    const file = join(root, 'peers.json');
    vi.stubEnv('PIMOTE_FEDERATION', file);
    writeFileSync(file, JSON.stringify({ incoming: [{ token: '' }] }));
    expect(loadFederation).toThrow('Invalid federation config');
    writeFileSync(file, JSON.stringify({ incoming: [{ token: 'one' }, { token: 'one' }] }));
    expect(loadFederation).toThrow('Duplicate incoming');
    writeFileSync(file, JSON.stringify({ upstreams: [{ url: 'https://user:password@example.org', token: 'one' }] }));
    expect(loadFederation).toThrow('HTTP(S) origin');
  });

  it('persists identity, authenticates by direction and maps or projects each hop independently', () => {
    const config = {
      upstreams: [{ url: 'https://next', token: 'outbound' }],
      incoming: [{ token: 'one', users: { alice: 'shared' } }, { token: 'two' }],
    };
    const first = new Topology(config, root);
    const restarted = new Topology(config, root);
    const next = new Topology({ incoming: [{ token: 'outbound', users: { shared: 'local' } }] }, join(root, 'next'));
    expect(restarted.id).toBe(first.id);
    expect(next.id).not.toBe(first.id);
    expect(first.accept('outbound', 'alice')).toBeUndefined();
    expect(first.accept('ONE', 'alice')).toBeUndefined();
    const mapped = first.accept('one', 'alice');
    expect(mapped).toBe('shared');
    expect(next.accept('outbound', mapped!)).toBe('local');
    const bob = first.accept('one', 'bob');
    expect(bob).toMatch(/^remote:/);
    expect(bob).toBe(restarted.accept('one', 'bob'));
    expect(bob).not.toBe(first.accept('two', 'bob'));
    expect(bob).not.toBe(first.accept('one', 'bob2'));
    expect(first.accept('one', '__proto__')).toMatch(/^remote:/);
    expect(first.accept('one', 'a'.repeat(64))?.length).toBeLessThanOrEqual(64);
    expect(JSON.stringify(first.advertise())).not.toContain('outbound');
  });
});

function network() {
  vi.useFakeTimers();
  const servers = new Map<string, Topology>();
  vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
    const url = new URL(input);
    const server = servers.get(url.hostname);
    if (!server || url.pathname !== '/_federation/tree') {
      return Promise.reject(new Error('unavailable'));
    }
    const token = new Headers(init.headers).get('Authorization')?.replace(/^Bearer /, '');
    return Promise.resolve(token && server.accept(token, '') ? Response.json(server.advertise()) : new Response(null, { status: 401 }));
  });
  function add(name: string, ...sources: Array<string>) {
    const upstreams = sources.map((source) => ({ url: `http://${source}`, token: `to-${source}` }));
    const server = new Topology({ upstreams, incoming: [{ token: `to-${name}` }], pollMs: 100 }, join(root, name));
    servers.set(name, server);
    return server;
  }
  async function start(...nodes: Array<Topology>) {
    for (const node of nodes) {
      node.start();
    }
    await vi.advanceTimersByTimeAsync(0);
  }
  return { servers, add, start, tick: () => vi.advanceTimersByTimeAsync(100) };
}

describe('federation discovery', () => {
  it('reserves a winning branch through an outage, including when a higher-priority branch appears later', async () => {
    const { add, servers, start, tick } = network();
    const leaf = add('leaf');
    const left = add('left', 'leaf');
    const right = add('right', 'leaf');
    const root = add('root', 'left', 'right');
    const changes = vi.fn();
    root.onChange(changes);
    await start(right);
    await start(root);
    expect(root.next(leaf.id)?.url).toBe('http://right');
    await start(left);
    await tick();
    expect(root.next(leaf.id)?.url).toBe('http://right');
    expect(changes).toHaveBeenCalledTimes(1);

    servers.delete('right');
    await tick();
    expect(root.routes()).toEqual([left.id]);
    expect(root.next(leaf.id)).toBeUndefined();
    expect(root.advertise().routes).toContainEqual({ id: leaf.id, parent: right.id, online: false });
    servers.set('right', right);
    await tick();
    expect(root.next(leaf.id)?.url).toBe('http://right');
    expect(changes).toHaveBeenCalledTimes(3);

    right.close();
    add('right');
    await tick();
    expect(root.next(leaf.id)?.url).toBe('http://left');
    expect(changes).toHaveBeenCalledTimes(4);
  });

  it('prunes an entire duplicate subtree, yet rejects a back edge hidden by the prune', async () => {
    const { add, start } = network();
    const root = add('root', 'left', 'right');
    const left = add('left', 'shared');
    const right = add('right', 'shared');
    const shared = add('shared', 'leaf');
    const leaf = add('leaf', 'root');
    // Left has the older snapshot of shared, before leaf came online.
    await start(left);
    await start(shared);
    await start(right);
    await start(root);
    expect(root.routes()).toEqual([left.id, shared.id, right.id]);
    expect(root.next(shared.id)?.url).toBe('http://left');
    expect(root.advertise().ancestry).toContainEqual([right.id, shared.id, leaf.id]);
    await start(leaf);
    expect(leaf.routes()).toEqual([]);
    expect(leaf.advertise().ancestry).toEqual([]);
  });

  it('converges on simultaneous cycles and recovers when the cycle is removed', async () => {
    const { add, start, tick } = network();
    const a = add('a', 'b');
    const b = add('b', 'c');
    const c = add('c', 'a');
    await start(a, b, c);
    await tick();
    await tick();
    const changes = vi.fn();
    a.onChange(changes);
    await vi.advanceTimersByTimeAsync(1000);
    expect(changes).not.toHaveBeenCalled();
    expect(a.routes()).toEqual([]);
    c.close();
    add('c');
    await vi.advanceTimersByTimeAsync(500);
    expect(a.routes()).toEqual([b.id, c.id]);
  });
});
