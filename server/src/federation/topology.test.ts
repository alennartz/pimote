import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFederation, Topology, validTree } from './topology.js';
import type { FederationConfig } from './topology.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pimote-topology-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('enables federation by file presence and explicitly requires migrating legacy upstreams', () => {
  const file = join(root, 'federation.json');
  const load = () => loadFederation(file, root);
  expect(load()).toBeUndefined();
  writeFileSync(file, '{}');
  expect(load()?.aggregates).toBe(false);
  writeFileSync(file, '{');
  expect(load).toThrow('Invalid federation JSON');
  writeFileSync(file, JSON.stringify({ upstreams: [{ url: 'https://example.org' }] }));
  expect(load).toThrow(/migrat/i);
});

const [a, b, c, d, e] = [1, 2, 3, 4, 5].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
type Policy = Omit<NonNullable<FederationConfig['peers']>[number], 'token'>;

function node(id: string, ...neighbors: Array<string | Policy>) {
  return configuredNode(id, neighbors);
}

function configuredNode(id: string, neighbors: Array<string | Policy>, aliases?: Record<string, string>) {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'federation-id'), id);
  const peers = neighbors.map((neighbor) => {
    const peer: Policy = typeof neighbor === 'string' ? { id: neighbor, share: 'everything', import: true, allowReshare: true } : neighbor;
    return { ...peer, token: `test-secret-${[id, peer.id].sort().join('-')}` };
  });
  return new Topology({ peers, aliases }, dir);
}

function peer(node: Topology, id: string) {
  const match = node.peers.find((item) => item.id === id);
  if (!match) {
    throw new Error(`No link from ${node.id} to ${id}`);
  }
  return match;
}

function announce(from: Topology, to: Topology) {
  to.update(peer(to, from.id), from.advertise(peer(from, to.id)));
}

function disconnect(first: Topology, second: Topology) {
  first.update(peer(first, second.id));
  second.update(peer(second, first.id));
}

describe('origin names', () => {
  it('relays the declared name through local overrides and propagates renames without replacing observers', () => {
    const home = node(a, b);
    const relay = configuredNode(
      b,
      [
        { id: a, share: 'everything', shareManager: true },
        { id: c, import: true, name: 'Legacy' },
      ],
      { [c]: 'Private' },
    );
    const laptop = node(c, { id: b, share: 'local', shareManager: true, allowReshare: true });
    relay.setAppName('Relay');
    laptop.setAppName('Laptop');
    relay.onChange(() => announce(relay, home));
    laptop.onChange(() => announce(laptop, relay));
    announce(laptop, relay);
    const path = home.route(c);
    expect(relay.managers()).toEqual([{ serverId: c, name: 'Private' }]);
    expect(home.managerName(c)).toBe('Laptop');
    expect(home.status().origins).toContainEqual(expect.objectContaining({ id: c, name: 'Laptop' }));
    laptop.setAppName('Studio');
    expect(home.route(c)).toBe(path);
    expect(home.managerName(c)).toBe('Studio');
    expect(relay.managerName(c)).toBe('Private');
    expect(JSON.stringify(home.status())).not.toContain('Private');
  });

  it('uses an indirect alias without pairing and keeps it when a direct route comes and goes', () => {
    const relay = node(b, { id: a, share: 'everything', shareManager: true }, c);
    const share = { share: 'local', shareManager: true, allowReshare: true } as const;
    const laptop = node(c, { id: a, ...share }, { id: b, ...share });
    const aliases = { [c]: 'Office' };
    const indirect = configuredNode(a, [b], aliases);
    announce(laptop, relay);
    announce(relay, indirect);
    expect(indirect.managers()).toContainEqual({ serverId: c, name: 'Office' });
    const home = configuredNode(a, [b, c], aliases);
    announce(relay, home);
    announce(laptop, home);
    expect(home.route(c)).toEqual([a, c]);
    expect(home.managerName(c)).toBe('Office');
    disconnect(home, laptop);
    expect(home.route(c)).toEqual([a, b, c]);
    expect(home.managerName(c)).toBe('Office');
  });

  it('disambiguates every clash by UUID, even with a shared prefix, regardless of arrival order', () => {
    const first = 'a81c0211-0000-4000-8000-000000000001';
    const second = 'a81c0222-0000-4000-8000-000000000002';
    const one = node(first, { id: a, share: 'local', shareManager: true });
    const two = node(second, { id: a, share: 'local', shareManager: true });
    one.setAppName('Studio');
    two.setAppName('Other');
    for (const order of [
      [one, two],
      [two, one],
    ]) {
      const home = node(a, first, { id: second, import: true, name: 'Studio' });
      for (const origin of order) {
        announce(origin, home);
      }
      expect(home.managers()).toEqual([
        { serverId: first, name: 'Studio · a81c021' },
        { serverId: second, name: 'Studio · a81c022' },
      ]);
      for (const { serverId, name } of home.managers()) {
        expect(home.status().peers).toContainEqual(expect.objectContaining({ id: serverId, name }));
        expect(home.status().origins).toContainEqual(expect.objectContaining({ id: serverId, name }));
      }
    }
  });
});

describe('path-vector discovery', () => {
  it('selects shortest paths then lexical UUIDs regardless of config and arrival order, with immediate failover and recovery', () => {
    const front = node(a, c, b, d);
    const left = node(b, a, d);
    const right = node(c, a, d);
    const origin = node(d, b, c, a);
    announce(origin, right);
    announce(right, front);
    expect(front.route(d)).toEqual([a, c, d]);
    announce(origin, left);
    announce(left, front);
    expect(front.next(d)).toBe(peer(front, b));
    const viaLeft = front.route(d);
    expect(viaLeft).toEqual([a, b, d]);
    announce(left, front);
    disconnect(right, front);
    announce(right, front);
    expect(front.route(d)).toBe(viaLeft);

    announce(origin, front);
    expect(front.status().origins.find(({ id }) => id === d)).toMatchObject({
      path: [a, d],
      alternatives: [
        [a, b, d],
        [a, c, d],
      ],
    });
    disconnect(origin, front);
    expect(front.route(d)).toEqual([a, b, d]);
    expect(front.route(d)).not.toBe(viaLeft);
    disconnect(left, front);
    expect(front.route(d)).toEqual([a, c, d]);
    disconnect(right, front);
    expect(front.next(d)).toBeUndefined();
    expect(front.routes()).toEqual([]);
    expect(front.status().origins).toContainEqual(expect.objectContaining({ id: d, path: null, alternatives: [] }));
    announce(origin, front);
    expect(front.route(d)).toEqual([a, d]);
  });

  it('converges through simultaneous updates in a triangle and withdraws stale alternatives after a partition', () => {
    const first = node(a, b, c);
    const second = node(b, a, c);
    const third = node(c, a, b, d);
    const origin = node(d, c);
    const triangle = [first, second, third];
    const round = () => {
      const updates = triangle.flatMap((from) => triangle.flatMap((to) => (from === to ? [] : [{ to, via: peer(to, from.id), tree: from.advertise(peer(from, to.id)) }])));
      for (const { to, via, tree } of updates) {
        expect(tree.routes.every(({ path }) => !path.includes(to.id))).toBe(true);
        to.update(via, tree);
      }
    };
    announce(origin, third);
    round();
    round();
    expect(first.route(d)).toEqual([a, c, d]);
    expect(second.route(d)).toEqual([b, c, d]);
    expect(first.status().origins).toContainEqual(expect.objectContaining({ id: d, path: [a, c, d], alternatives: [[a, b, c, d]] }));
    const changed = vi.fn();
    for (const server of triangle) {
      server.onChange(changed);
    }
    round();
    expect(changed).not.toHaveBeenCalled();

    disconnect(origin, third);
    round();
    round();
    round();
    for (const server of triangle) {
      expect(server.routes()).toEqual([a, b, c].filter((id) => id !== server.id));
      expect(server.status().issues).toEqual([]);
    }
    changed.mockClear();
    round();
    expect(changed).not.toHaveBeenCalled();
  });

  it('isolates malformed, conflicting and cyclic offers without losing valid siblings or echoing arbitrary input', () => {
    const server = node(a, b);
    const via = peer(server, b);
    const good = { id: c, path: [b, c], allowReshare: true };
    const tree = {
      id: b,
      routes: [
        null,
        { ...good, path: [] },
        { ...good, path: [b, 'bad-input', c] },
        { ...good, path: [b, d] },
        { ...good, path: [d, c] },
        { ...good, path: [b, a, c] },
        { ...good, path: [b, d, d, c] },
        { id: a, path: [b, a], allowReshare: false },
        { id: d, path: [b, d], allowReshare: false },
        { id: d, path: [b, e, d], allowReshare: true },
        good,
      ],
    };
    expect(validTree(tree)).toBe(true);
    server.update(via, tree);
    expect(server.routes()).toEqual([c]);
    expect(server.route(c)).toEqual([a, b, c]);
    expect(server.status().issues).toEqual(expect.arrayContaining([expect.stringMatching(/loop/), expect.stringMatching(/endpoints/), expect.stringMatching(/malformed/)]));
    expect(JSON.stringify(server.status())).not.toContain('bad-input');
    server.update(via, { id: b, routes: [good] });
    expect(server.status().issues).toEqual([]);
  });
});

describe('sharing and forwarding', () => {
  it('relays blind replies independently of the Manager and conversation routes, only with onward permission', () => {
    const home = node(a, { id: b, import: true, allowReshare: true });
    const relay = node(b, { id: a, share: 'everything', shareManager: true }, { id: c, import: true, share: 'everything' });
    const laptop = node(c, { id: b, share: 'local', shareManager: true, allowReshare: true });
    announce(home, relay);
    announce(laptop, relay);
    announce(relay, home);
    announce(relay, laptop);

    const request = [a, b, c];
    expect(home.sharesManager(c)).toBe(true);
    expect(relay.accept(peer(relay, a), request, 'manager')).toBe(true);
    expect(laptop.accept(peer(laptop, b), request, 'manager')).toBe(true);

    const reply = [c, b, a];
    expect(laptop.routes()).toEqual([]);
    expect(laptop.messageRoute(a)?.path).toEqual(reply);
    expect(relay.accept(peer(relay, c), reply, 'messages')).toBe(true);
    expect(home.accept(peer(home, b), reply, 'messages')).toBe(true);
    expect(relay.accept(peer(relay, c), reply)).toBe(false);
    expect(home.accept(peer(home, b), reply, 'manager')).toBe(false);

    const directOnly = node(a, { id: b, import: true });
    announce(directOnly, relay);
    announce(relay, laptop);
    expect(laptop.messageRoute(a)).toBeUndefined();
    expect(relay.accept(peer(relay, c), reply, 'messages')).toBe(false);
    expect(directOnly.accept(peer(directOnly, b), reply, 'messages')).toBe(false);
    expect(directOnly.accept(peer(directOnly, b), [b, a], 'messages')).toBe(true);
  });

  it('separates importing, local sharing and relaying per peer and never publishes credentials', () => {
    const hub = node(a, { id: b, import: true, url: 'https://example.org', headers: { Authorization: 'proxy-secret' } }, { id: c, share: 'local' }, { id: d, share: 'everything' });
    const source = node(b, a);
    const local = node(c, a);
    const all = node(d, a);
    announce(source, hub);
    announce(local, hub);
    announce(hub, source);
    announce(hub, local);
    announce(hub, all);
    expect(hub.routes()).toEqual([b]);
    expect(source.routes()).toEqual([]);
    expect(local.routes()).toEqual([a]);
    expect(all.routes()).toEqual([a, b]);
    expect(hub.accept(peer(hub, b), [b, a])).toBe(false);
    expect(hub.accept(peer(hub, c), [c, a, b])).toBe(false);
    expect(hub.accept(peer(hub, d), [d, a, b])).toBe(true);
    expect(hub.accept(peer(hub, d), [e, d, a, b])).toBe(false);
    expect(hub.status().peers).toContainEqual(expect.objectContaining({ id: b, online: true, connection: 'dial', share: 'none', import: true }));
    expect(JSON.stringify([hub.status(), hub.advertise(peer(hub, d))])).not.toMatch(/secret|example\.org/);
  });

  it('withdraws onward sharing without disturbing the direct user or permitting forged transit requests', () => {
    const front = node(a, b);
    const relay = node(b, c, a);
    const open = node(c, b);
    announce(open, relay);
    announce(relay, front);
    const direct = relay.route(c);
    expect(front.route(c)).toEqual([a, b, c]);
    const privateOrigin = node(c, { id: b, share: 'local' });
    relay.onChange(() => announce(relay, front));
    announce(privateOrigin, relay);
    expect(relay.route(c)).toBe(direct);
    expect(front.routes()).toEqual([b]);
    expect(privateOrigin.accept(peer(privateOrigin, b), [b, c])).toBe(true);
    expect(privateOrigin.accept(peer(privateOrigin, b), [a, b, c])).toBe(false);
    expect(relay.accept(peer(relay, a), [a, b, c])).toBe(false);
  });

  it('checks the sender and every remaining hop, rejecting stale paths on a route change behind the same peer', () => {
    const front = node(a, b);
    const relay = node(b, d, c, a);
    const left = node(c, b, e);
    const right = node(d, b, e);
    const origin = node(e, d, c);
    announce(origin, right);
    announce(right, relay);
    announce(relay, front);
    const old = front.route(e);
    const path = [a, b, d, e];
    expect(old).toEqual(path);
    expect(relay.accept(peer(relay, a), path)).toBe(true);
    expect(right.accept(peer(right, b), path)).toBe(true);
    expect(origin.accept(peer(origin, d), path)).toBe(true);
    expect(relay.accept(peer(relay, c), path)).toBe(false);
    expect(right.accept(peer(right, b), [b, a, b, d, e])).toBe(false);
    expect(origin.accept(peer(origin, d), ['invalid', d, e])).toBe(false);
    expect(relay.accept(peer(relay, a), [a, b, e])).toBe(false);
    announce(origin, left);
    announce(left, relay);
    announce(relay, front);
    expect(front.next(e)).toBe(peer(front, b));
    expect(front.route(e)).not.toBe(old);
    expect(front.route(e)).toEqual([a, b, c, e]);
    expect(relay.accept(peer(relay, a), path)).toBe(false);
  });
});
