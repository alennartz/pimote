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

function node(name: string, ...sources: Array<string>) {
  return new Topology({ upstreams: sources.map((source) => ({ url: 'https://' + source, token: 'key' })) }, join(root, name));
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
