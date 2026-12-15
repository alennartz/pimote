import { isDeepStrictEqual } from 'node:util';
import { Type as T } from 'typebox';
import type { Static } from 'typebox';
import { Value } from 'typebox/value';
import { PIMOTE_STATE_DIR } from '../paths.js';
import { parseFederation, readFederation, serverId, serverIdPattern } from './config.js';
import type { FederationConfig, Peer } from './config.js';

export type { FederationConfig };

const uuid = T.String({ pattern: serverIdPattern });
const advertisement = T.Object({
  id: uuid,
  ready: T.Boolean(),
  routes: T.Array(T.Object({ id: uuid, parent: uuid, online: T.Boolean() })),
  ancestry: T.Array(T.Array(uuid, { minItems: 1 })),
});

export type Tree = Static<typeof advertisement>;
type Route = Tree['routes'][number];
type Link = { peer: Peer; tree?: Tree; status?: 'online' | 'offline' | 'cycle' };
type Reservation = Route & { peer: Peer };

export function validTree(value: unknown): value is Tree {
  if (!Value.Check(advertisement, value)) {
    return false;
  }
  const ancestors = new Set(value.ancestry.map((path) => path.at(-1)));
  const seen = new Set([value.id]);
  for (const { id, parent } of value.routes) {
    if (seen.has(id) || !seen.has(parent) || !ancestors.has(id)) {
      return false;
    }
    seen.add(id);
  }
  return true;
}

function cyclic(self: string, tree: Tree): boolean {
  return tree.id === self || tree.ancestry.some((path) => path.includes(self));
}

function updateLink(self: string, link: Link, tree: Tree | undefined): void {
  const cycle = tree && cyclic(self, tree);
  const status = !tree ? 'offline' : cycle ? 'cycle' : 'online';
  if (link.status !== status && status !== 'online') {
    console.warn(`Federation upstream ${link.peer.url}: ${status}`);
  }
  link.status = status;
  // Never admit a new back edge. If two links were admitted simultaneously,
  // keep both in ancestry even while blocked so they don't keep reappearing.
  if (tree) {
    link.tree = !cycle || link.tree?.id === tree.id ? tree : undefined;
  }
}

// Before diamond pruning, retain one shortest path per reachable server. A path
// that comes back through us can't teach us anything about our own ancestry.
function ancestry(self: string, links: Array<Link>): Array<Array<string>> {
  const shortest = new Map<string, Array<string>>();
  for (const { tree } of links) {
    if (!tree) {
      continue;
    }
    shortest.set(tree.id, [tree.id]);
    for (const path of tree.ancestry) {
      const target = path.at(-1);
      if (!target || path.includes(self)) {
        continue;
      }
      const current = shortest.get(target);
      if (!current || current.length > path.length + 1) {
        shortest.set(target, [tree.id, ...path]);
      }
    }
  }
  return [...shortest.values()];
}

function reserve(self: string, links: Array<Link>, previous: Map<string, Reservation>): Map<string, Reservation> {
  const chosen = new Map<string, Reservation>();
  // Retain whole established paths first. Then claim new paths in config order;
  // skipping a duplicate parent also prunes all descendants via that branch.
  for (const retain of [true, false]) {
    for (const { peer, tree, status } of links) {
      if (!tree || cyclic(self, tree)) {
        continue;
      }
      const root = { id: tree.id, parent: self, online: status === 'online' };
      for (const { id, parent, online } of [root, ...tree.routes]) {
        if (chosen.has(id)) {
          continue;
        }
        const old = previous.get(id);
        if (retain && (old?.peer !== peer || old.parent !== parent)) {
          continue;
        }
        const via = chosen.get(parent);
        if (parent !== self && via?.peer !== peer) {
          continue;
        }
        chosen.set(id, { id, parent, online: online && (via?.online ?? true), peer });
      }
    }
  }
  return chosen;
}

export function loadFederation(): Topology | undefined {
  const file = process.env.PIMOTE_FEDERATION;
  return file ? new Topology(readFederation(file)) : undefined;
}

export class Topology {
  readonly id: string;
  readonly accept: (token: string, user: string) => string | undefined;
  private readonly links: Array<Link>;
  readonly retryMs: number;
  readonly peers: ReadonlyArray<Peer>;
  private readonly listeners = new Set<() => void>();
  private reservations = new Map<string, Reservation>();

  constructor(
    config: FederationConfig,
    readonly stateDir = PIMOTE_STATE_DIR,
  ) {
    const { accept, peers, retryMs } = parseFederation(config);
    this.id = serverId(stateDir);
    this.accept = accept;
    this.links = peers.map((peer) => ({ peer }));
    this.retryMs = retryMs;
    this.peers = peers;
  }

  get aggregates(): boolean {
    return this.links.length > 0;
  }

  routes(): Array<string> {
    return [...this.reservations.values()].flatMap(({ id, online }) => (online ? [id] : []));
  }

  next(origin: string): Peer | undefined {
    const route = this.reservations.get(origin);
    return route?.online ? route.peer : undefined;
  }

  advertise(): Tree {
    const ready = this.links.every((link) => link.status);
    return {
      id: this.id,
      ready,
      routes: [...this.reservations.values()].map(({ id, parent, online }) => ({ id, parent, online })),
      ancestry: ready ? ancestry(this.id, this.links) : [],
    };
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Resolve initial ties in configured order, not TCP connection order.
   * A failed first attempt counts as an answer from that peer. */
  update(peer: Peer, tree?: Tree) {
    const link = this.links.find((item) => item.peer === peer);
    if (!link) {
      throw new Error('Unknown peer');
    }
    // A restarting peer's initial greeting isn't a withdrawal of its subtree.
    if (tree && !tree.ready && link.tree?.id === tree.id) {
      return;
    }
    const previous = this.advertise();
    updateLink(this.id, link, tree);
    if (this.links.some((item) => item.status === undefined)) {
      return;
    }
    const old = this.reservations;
    this.reservations = reserve(this.id, this.links, old);
    if (!isDeepStrictEqual(previous, this.advertise()) || [...this.reservations].some(([id, r]) => old.get(id)?.peer !== r.peer)) {
      for (const notify of this.listeners) {
        notify();
      }
    }
  }
}
