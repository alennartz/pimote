import { isDeepStrictEqual } from 'node:util';
import { Type as T } from 'typebox';
import type { Static } from 'typebox';
import { Value } from 'typebox/value';
import { DEFAULT_APP_NAME } from '../branding.js';
import { PIMOTE_FEDERATION_PATH, PIMOTE_STATE_DIR } from '../paths.js';
import { parseFederation, readFederation, serverId, serverIdPattern } from './config.js';
import type { FederationConfig, Peer } from './config.js';
import { OriginNames } from './names.js';

export type { FederationConfig };

// Keep the full path within the stream handshake, including the requesting server.
const maxServers = 128;
const uuid = T.String({ pattern: serverIdPattern });
const requestPath = T.Array(uuid, { minItems: 2, maxItems: maxServers });
const offer = T.Object({
  id: uuid,
  name: T.Optional(T.String()),
  path: T.Array(uuid, { minItems: 1, maxItems: maxServers - 1 }),
  allowReshare: T.Boolean(),
  shareManager: T.Optional(T.Boolean()),
  queue: T.Optional(T.Boolean()),
  homeIcons: T.Optional(T.Boolean()),
});
const advertisement = T.Object({ id: uuid, routes: T.Array(T.Unknown()), messages: T.Optional(T.Array(T.Unknown())) }, { additionalProperties: false });

export type Tree = Static<typeof advertisement>;
type Offer = Static<typeof offer>;
type Route = { peer: Peer; name?: string; path: ReadonlyArray<string>; allowReshare: boolean; shareManager: boolean; queue: boolean; homeIcons: boolean };
type Link = { routes: Map<string, Route>; messages: Map<string, Route>; issues: Set<string> };

// Validate offers individually: one bad path must not withdraw its siblings.
export function validTree(value: unknown): value is Tree {
  return Value.Check(advertisement, value);
}

function importRoutes(self: string, peer: Peer, tree: Tree): Link {
  const issues = new Set<string>();
  const messages = validatedRoutes(self, peer, tree.messages ?? [], issues);
  if (!peer.import) {
    if (tree.routes.length) {
      issues.add('Offered origins, but importing from this peer is off.');
    }
    return { routes: new Map(), messages, issues };
  }
  if (!tree.routes.length) {
    issues.add('Connected but shares nothing with this server.');
  }
  return { routes: validatedRoutes(self, peer, tree.routes, issues), messages, issues };
}

function validatedRoutes(self: string, peer: Peer, offers: Array<unknown>, issues: Set<string>) {
  const routes = new Map<string, Route>();
  const seen = new Set<string>();
  for (const item of offers) {
    if (!Value.Check(offer, item)) {
      issues.add('Rejected malformed route.');
      continue;
    }
    const { id, name, path, allowReshare } = item;
    if (path[0] !== peer.id || path.at(-1) !== id) {
      issues.add(`Rejected route to ${id}: wrong path endpoints.`);
    } else if (path.includes(self) || new Set(path).size !== path.length) {
      issues.add(`Rejected route to ${id}: routing loop.`);
    } else if (seen.has(id)) {
      // A peer can only serve its active path. Don't guess between conflicting offers.
      routes.delete(id);
      issues.add(`Rejected duplicate routes to ${id}.`);
    } else {
      seen.add(id);
      routes.set(id, {
        peer,
        name: name?.trim() || undefined,
        path: [self, ...path],
        allowReshare,
        shareManager: item.shareManager === true,
        queue: item.queue === true,
        homeIcons: item.homeIcons === true,
      });
    }
  }
  return routes;
}

function canForward(peer: Peer, route: Route): boolean {
  return peer.share === 'everything' && route.allowReshare && !route.path.includes(peer.id) && route.path.length < maxServers;
}

// Each peer supplies at most one path to an origin, so the first differing UUID
// in an equal-length tie is always the next hop.
function compareRoutes(a: Route, b: Route): number {
  return a.path.length - b.path.length || (a.peer.id < b.peer.id ? -1 : a.peer.id > b.peer.id ? 1 : 0);
}

export function loadFederation(path = PIMOTE_FEDERATION_PATH, stateDir = PIMOTE_STATE_DIR): Topology | undefined {
  const config = readFederation(path);
  return config && new Topology(config, stateDir);
}

export class Topology {
  readonly id: string;
  readonly retryMs: number;
  readonly peers: ReadonlyArray<Peer>;
  readonly users: ReadonlyMap<string, ReadonlyMap<string, string>>;
  private appName = DEFAULT_APP_NAME;
  private readonly names: OriginNames;
  private readonly links = new Map<Peer, Link>();
  private readonly listeners = new Set<() => void>();
  private readonly candidates = new Map<string, Array<Route>>();
  private readonly messages = new Map<string, Route>();
  private readonly failedOver = new Set<string>();

  constructor(
    config: FederationConfig,
    readonly stateDir = PIMOTE_STATE_DIR,
  ) {
    const { peers, aliases, retryMs, users } = parseFederation(config);
    this.id = serverId(stateDir);
    if (peers.some((peer) => peer.id === this.id)) {
      throw new Error('A federation peer cannot be the local server');
    }
    if (users.has(this.id)) {
      throw new Error('Federation user mappings must be keyed by the remote requesting server, not this server');
    }
    this.retryMs = retryMs;
    this.peers = peers;
    this.users = users;
    this.names = new OriginNames(aliases);
    this.names.remember(this.id, this.appName);
    for (const peer of peers) {
      this.names.remember(peer.id);
    }
  }

  setAppName(name: string) {
    if (this.appName !== name) {
      this.appName = name;
      this.names.remember(this.id, name);
      this.publishChange();
    }
  }

  displayName(id: string) {
    return this.names.displayName(id);
  }

  private publishChange() {
    for (const notify of this.listeners) {
      notify();
    }
  }

  get aggregates(): boolean {
    return this.peers.some((peer) => peer.import);
  }

  routes(): Array<string> {
    return [...this.candidates.keys()].filter((id) => this.route(id)).sort();
  }

  next(origin: string): Peer | undefined {
    return this.candidates.get(origin)?.[0]?.peer;
  }

  route(origin: string): ReadonlyArray<string> | undefined {
    return this.candidates.get(origin)?.[0]?.path;
  }

  queueRoute(origin: string): ReadonlyArray<string> | undefined {
    const route = this.candidates.get(origin)?.[0];
    return route?.queue ? route.path : undefined;
  }

  supportsHomeIcons(origin: string): boolean {
    return this.candidates.get(origin)?.[0]?.homeIcons === true;
  }

  sharesManager(origin: string): boolean {
    return this.candidates.get(origin)?.[0]?.shareManager === true;
  }

  managerName(origin: string) {
    if (this.sharesManager(origin)) {
      return this.displayName(origin);
    }
  }

  managers() {
    return this.routes().flatMap((serverId) => {
      const name = this.managerName(serverId);
      return name ? [{ serverId, name }] : [];
    });
  }

  messageRoute(origin: string) {
    return this.messages.get(origin);
  }

  advertise(peer: Peer, queue = false) {
    const routes: Array<Offer> = [];
    if (peer.share !== 'none') {
      routes.push({ id: this.id, name: this.appName, path: [this.id], allowReshare: peer.allowReshare, shareManager: peer.shareManager, queue, homeIcons: true });
    }
    if (peer.share === 'everything') {
      for (const id of this.routes()) {
        const route = this.candidates.get(id)?.[0];
        if (route && canForward(peer, route)) {
          routes.push({
            id,
            name: route.name,
            path: [...route.path],
            allowReshare: peer.allowReshare,
            shareManager: peer.shareManager && route.shareManager,
            queue: route.queue,
            homeIcons: route.homeIcons,
          });
        }
      }
    }
    const messages: Array<Offer> = [];
    if (peer.allowMessages) {
      messages.push({ id: this.id, path: [this.id], allowReshare: peer.allowReshare });
      for (const [id, route] of this.messages) {
        if (canForward(peer, route)) {
          messages.push({ id, path: [...route.path], allowReshare: peer.allowReshare });
        }
      }
    }
    return { id: this.id, routes, messages };
  }

  /** Authorize the exact remaining path, never splice a new route into a request. */
  accept(peer: Peer, path: ReadonlyArray<string>, capability: 'data' | 'manager' | 'messages' = 'data'): boolean {
    const allowed = capability === 'messages' ? peer.allowMessages : peer.share !== 'none' && (capability !== 'manager' || peer.shareManager);
    if (!this.peers.includes(peer) || !allowed || !Value.Check(requestPath, path) || new Set(path).size !== path.length) {
      return false;
    }
    const index = path.indexOf(this.id);
    if (index < 1 || path[index - 1] !== peer.id || (index > 1 && !peer.allowReshare)) {
      return false;
    }
    if (index === path.length - 1) {
      return true;
    }
    const origin = path.at(-1) ?? '';
    const route = capability === 'messages' ? this.messages.get(origin) : this.candidates.get(origin)?.[0];
    return !!route && (capability !== 'manager' || route.shareManager) && canForward(peer, route) && isDeepStrictEqual(route.path, path.slice(index));
  }

  status() {
    return {
      id: this.id,
      name: this.displayName(this.id),
      peers: this.peers.map((peer) => ({
        id: peer.id,
        name: this.displayName(peer.id),
        connection: peer.url ? ('dial' as const) : ('listen' as const),
        online: this.links.has(peer),
        share: peer.share,
        shareManager: peer.shareManager,
        allowMessages: peer.allowMessages,
        allowReshare: peer.allowReshare,
        import: peer.import,
      })),
      origins: [...this.candidates.keys()].sort().map((id) => {
        const [active, ...alternatives] = this.candidates.get(id) ?? [];
        return { id, name: this.displayName(id), path: active ? [...active.path] : null, alternatives: alternatives.map((route) => [...route.path]) };
      }),
      issues: [...this.links].flatMap(([peer, link]) => [...link.issues].map((issue) => `${this.displayName(peer.id)}: ${issue}`)).sort(),
    };
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  update(peer: Peer, tree?: Tree) {
    if (!this.peers.includes(peer) || (tree && tree.id !== peer.id)) {
      throw new Error('Unexpected federation peer');
    }
    const previous = this.links.get(peer);
    const current = tree && importRoutes(this.id, peer, tree);
    if (current) {
      this.links.set(peer, current);
    } else {
      this.links.delete(peer);
    }

    let changed = false;
    for (const id of new Set([...(previous?.messages.keys() ?? []), ...(current?.messages.keys() ?? [])])) {
      const route = [...this.links.values()].flatMap((link) => link.messages.get(id) ?? []).sort(compareRoutes)[0];
      const before = this.messages.get(id);
      if (!isDeepStrictEqual(before?.path, route?.path) || before?.allowReshare !== route?.allowReshare) {
        if (route) {
          this.messages.set(id, route);
        } else {
          this.messages.delete(id);
        }
        changed = true;
      }
    }
    const affected = new Set([...(previous?.routes.keys() ?? []), ...(current?.routes.keys() ?? [])]);
    for (const id of affected) {
      const before = this.candidates.get(id)?.[0];
      const routes = [...this.links.values()].flatMap((link) => link.routes.get(id) ?? []).sort(compareRoutes);
      // A recovered equal-cost link should not interrupt a second command.
      // Keep the fallback until it disappears or a shorter route arrives.
      const current = before ? routes.findIndex((candidate) => isDeepStrictEqual(before.path, candidate.path)) : -1;
      if (current > 0 && this.failedOver.has(id) && routes[current].path.length === routes[0].path.length) {
        routes.unshift(...routes.splice(current, 1));
      }
      const after = routes[0];
      // Observers bind by reference. A path that loses and later regains
      // priority is a new binding, even if its peer stayed connected.
      const samePath = isDeepStrictEqual(before?.path, after?.path) && before?.shareManager === after?.shareManager && before?.homeIcons === after?.homeIcons;
      if (!samePath) {
        if (before && after && current === -1) {
          this.failedOver.add(id);
        } else {
          this.failedOver.delete(id);
        }
      }
      if (after) {
        this.names.remember(id, after.name);
        routes[0] = { ...after, path: samePath && before ? before.path : [...after.path] };
      }
      this.candidates.set(id, routes);
      changed ||= !samePath || before?.allowReshare !== after?.allowReshare || before?.name !== after?.name || before?.queue !== after?.queue;
    }
    if (changed) {
      this.publishChange();
    }
  }
}
