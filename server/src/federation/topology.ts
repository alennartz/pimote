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
  routes: T.Array(T.Object({ id: uuid, parent: uuid, online: T.Boolean() })),
  ancestry: T.Array(T.Array(uuid, { minItems: 1 })),
});

type Tree = Static<typeof advertisement>;
type Route = Tree['routes'][number];
type Link = { peer: Peer; tree?: Tree; status?: 'online' | 'offline' | 'cycle' };
type Reservation = Route & { peer: Peer };

function validTree(value: unknown): value is Tree {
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

async function poll(peer: Peer, signal: AbortSignal): Promise<Tree | undefined> {
  try {
    const res = await fetch(`${peer.url}/_federation/tree`, {
      headers: { Authorization: `Bearer ${peer.token}` },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return undefined;
    }
    const value: unknown = await res.json();
    if (validTree(value)) {
      return value;
    }
  } catch {
    // Keep the last tree reserved when the upstream can't be reached.
  }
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
  private readonly pollMs: number;
  private readonly listeners = new Set<() => void>();
  private readonly controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private started = false;
  private reservations = new Map<string, Reservation>();

  constructor(
    config: FederationConfig,
    readonly stateDir = PIMOTE_STATE_DIR,
  ) {
    const { accept, peers, pollMs } = parseFederation(config);
    this.id = serverId(stateDir);
    this.accept = accept;
    this.links = peers.map((peer) => ({ peer }));
    this.pollMs = pollMs;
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
    return {
      id: this.id,
      routes: [...this.reservations.values()].map(({ id, parent, online }) => ({ id, parent, online })),
      ancestry: ancestry(this.id, this.links),
    };
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  start(): void {
    if (this.started || !this.links.length || this.controller.signal.aborted) {
      return;
    }
    this.started = true;
    void this.refresh();
  }

  private async refresh(): Promise<void> {
    const trees = await Promise.all(this.links.map(({ peer }) => poll(peer, this.controller.signal)));
    if (this.controller.signal.aborted) {
      return;
    }
    this.links.forEach((link, i) => updateLink(this.id, link, trees[i]));
    const previous = this.reservations;
    const next = reserve(this.id, this.links, previous);
    this.reservations = next;
    const changed =
      previous.size !== next.size ||
      [...next.values()].some(({ id, parent, peer, online }) => {
        const old = previous.get(id);
        return old?.peer !== peer || old.parent !== parent || old.online !== online;
      });
    this.timer = setTimeout(() => void this.refresh(), this.pollMs).unref();
    if (changed) {
      for (const fn of this.listeners) {
        fn();
      }
    }
  }

  close(): void {
    clearTimeout(this.timer);
    this.controller.abort();
    this.listeners.clear();
  }
}
