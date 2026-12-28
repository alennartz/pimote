import { stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { runWorkspaceGit } from './git-process.js';
import type { RepoInfo } from '../../shared/dist/index.js';
import type { HubSourceEntry, SourceEntry, WorkspaceSource } from './workspace-sources/index.js';
import { sourceWorkspaces, sourceTree } from './workspace-sources/tree.js';
import type { SourceTree } from './workspace-sources/tree.js';
import { classifyWorkspace, includedWorkspaces, nodeWorkspaceFs, scanWorkspaceModel, walkWorkspaces } from './workspace-model/index.js';
import type { ScanNode, WorkspaceEntry, WorkspaceNature, PersonaInfo, SparseTree } from './workspace-model/index.js';
import { creationParents, isCurrentParent } from './workspace-model/parents.js';
import { materializeHubWorkspace } from './workspace-sources/materialize.js';
import { mapWithConcurrency, raceSignal } from './concurrency.js';

const DEFAULT_TTL_MS = 30_000;

/** Repos whose git status is probed in parallel. Each probe spawns several
 *  git processes; an unbounded burst over thousands of repos floods the
 *  process table and turns a cold listing into a multi-second stall. */
const GIT_PROBE_CONCURRENCY = 8;

/** No git-status facts: identity-only diffing. Status caches are cleared on
 *  invalidate() and re-probed lazily, so folding them into a diff across an
 *  invalidation reports every probed repo as changed. */
const NO_STATUS_FACTS: ReadonlyMap<string, RepoStatus> = new Map();

/** Status view limited to entries already probed when a diff's `before`
 *  snapshot was taken: first-time probes fill empty cache slots and must stay
 *  silent, while git movement on previously probed entries still diffs. */
function probedOnly(statuses: ReadonlyMap<string, RepoStatus>, probedBefore: ReadonlySet<string>): Map<string, RepoStatus> {
  return new Map([...statuses].filter(([path]) => probedBefore.has(path)));
}

/** Branch, dirty flag, and ahead/behind for one repo. */
export interface GitStatus {
  branch: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
}

/** Per-repo git status, cached on its own TTL. */
interface RepoStatus extends GitStatus {
  at: number;
}

/** Shared only while this checkout has active status work. Eviction detaches
 * the object, so an old completion can never publish into a new checkout. */
interface StatusWork {
  enrichments: number;
  probe?: Promise<RepoStatus>;
  request?: Promise<void>;
}

/** Scanned roots and source-contributed hierarchies share a cache, not write permissions. */
export interface DiscoveryTree extends SparseTree {
  sources: Array<SourceTree>;
}

export type WorkspaceFolderPaths = ReadonlyMap<string, ReadonlyArray<string>>;

/** Only folders carry navigation through to their children. A shortcut
 *  reached through a workspace has no placement of its own: a direct scan
 *  or source occurrence wins, otherwise the workspace stays top-level. */
function workspaceFolderPaths(tree: DiscoveryTree): WorkspaceFolderPaths {
  const paths = new Map<string, ReadonlyArray<string>>();
  function visit(nodes: ReadonlyArray<ScanNode | SourceEntry>, folders: ReadonlyArray<string>) {
    for (const node of nodes) {
      if (node.kind === 'folder') {
        visit(node.children, [...folders, folders.length ? basename(node.path) : resolve(node.path)]);
        continue;
      }
      const path = node.kind === 'workspace' ? node.entry.path : node.path;
      if (!paths.has(path)) {
        paths.set(path, folders);
      }
    }
  }
  visit(tree.roots, []);
  for (const source of tree.sources) {
    visit(source.roots, []);
  }
  return paths;
}

/** One completed walk's stamp; kept as the cached listing until invalidated. */
interface ListingStamp {
  sourcesComplete: boolean;
  entries: Array<RepoInfo>;
  /** The discovery walk this listing was derived from; tree readers reuse it. */
  tree: DiscoveryTree;
  folderPaths: WorkspaceFolderPaths;
  at: number;
}

export interface RepoIndexOptions {
  /** How long a repo listing stays cached before the next list() re-walks. Default ~30s. */
  ttlMs?: number;
  /** How long per-repo git status (branch, dirty, ahead/behind) stays cached. */
  statusTtlMs?: number;
  /** Injectable monotonic clock in ms, for deterministic TTL behavior. */
  now?: () => number;
  /** Canonical entry paths kept out of the assembled listing and tree — a
   *  post-detection exclusion: discovery walks the entry, the listing never
   *  surfaces it (the manager root renders
   *  only as its pinned surface, never as a workspace row). */
  excludeEntryPaths?: Array<string>;
  /** Injectable status seam for deterministic cache-generation tests. */
  readStatus?: (path: string) => Promise<GitStatus>;
}

/**
 * The scanner-to-repo adapter: every unique canonical code entry across the
 * whole occurrence tree — scan reaches, shortcut targets outside the roots,
 * discovered hubs — keyed by its canonical path. Persona entries are dropped
 * even when they contain git; occurrence reach paths never identify a repo.
 */
function collectCodeEntries(tree: SparseTree): Array<WorkspaceEntry> {
  const byPath = new Map<string, WorkspaceEntry>();
  for (const { entry } of walkWorkspaces(tree)) {
    if (entry.nature === 'code') {
      byPath.set(entry.path, entry);
    }
  }
  return [...byPath.values()];
}

/** Union of two tag lists; undefined when both are absent (keeps the wire clean). */
function mergeTags(a?: Array<string>, b?: Array<string>): Array<string> | undefined {
  const merged = [...new Set([...(a ?? []), ...(b ?? [])])];
  return merged.length > 0 ? merged : undefined;
}

/**
 * A source-listed workspace that is a persona home. Never a repo — persona
 * workspaces are excluded from the repo view — but never invisible either: the
 * workspace view surfaces it as a persona row.
 */
export interface PersonaSourceEntry {
  path: string;
  persona: PersonaInfo;
  /** Source-contributed tags, carried over to the workspace row. */
  tags?: Array<string>;
}

/** Discovery facts for one canonical entry: identity, classification, and the
 *  first-discovery shortcut membership that shapes hub rows. */
interface DiscoveryFacts {
  name: string;
  nature: WorkspaceNature;
  persona: PersonaInfo | null;
  shortcuts: Array<string>;
}

/** Discovery facts per canonical entry path (code and persona alike). */
function discoveryFacts(tree: SparseTree): Map<string, DiscoveryFacts> {
  const byPath = new Map<string, DiscoveryFacts>();
  for (const { entry, children } of walkWorkspaces(tree)) {
    if (!byPath.has(entry.path)) {
      byPath.set(entry.path, {
        name: entry.name,
        nature: entry.nature,
        persona: entry.persona ?? null,
        shortcuts: includedWorkspaces(children)
          .map((child) => child.entry.path)
          .sort(),
      });
    }
  }
  return byPath;
}

/**
 * Content fingerprints, keyed by canonical path, of everything the served
 * workspace rows derive from this index: discovery identity and shortcut
 * membership, repo facts with the served git status folded in, source hub
 * membership, and source personas. Timestamps are excluded — they move without
 * moving any row — and status-cache entries for vanished paths never
 * contribute. A refresh that reproduces these changed nothing.
 */
function factFingerprints(input: {
  tree: SparseTree | null;
  folderPaths: WorkspaceFolderPaths | undefined;
  entries: ReadonlyArray<RepoInfo>;
  sourceHubs: ReadonlyArray<HubSourceEntry>;
  personas: ReadonlyArray<PersonaSourceEntry>;
  statuses: ReadonlyMap<string, RepoStatus>;
}): Map<string, string> {
  type PathFacts = {
    discovery?: DiscoveryFacts;
    repo?: Pick<RepoInfo, 'name' | 'branch' | 'dirty' | 'ahead' | 'behind'> & {
      missing: boolean;
      tags: NonNullable<RepoInfo['tags']> | null;
      probed: boolean;
    };
    hub?: Pick<HubSourceEntry, 'name' | 'memberPaths'> & {
      tags: NonNullable<HubSourceEntry['tags']> | null;
    };
    personaSource?: Pick<PersonaSourceEntry, 'persona'> & {
      tags: NonNullable<PersonaSourceEntry['tags']> | null;
    };
  };
  const facts = new Map<string, PathFacts>();
  const parts = (path: string): PathFacts => {
    let fact = facts.get(path);
    if (!fact) {
      fact = {};
      facts.set(path, fact);
    }
    return fact;
  };
  if (input.tree) {
    for (const [path, discovery] of discoveryFacts(input.tree)) {
      parts(path).discovery = discovery;
    }
  }
  for (const entry of input.entries) {
    const status = entry.missing ? undefined : input.statuses.get(entry.path);
    parts(entry.path).repo = {
      name: entry.name,
      missing: entry.missing ?? false,
      tags: entry.tags ?? null,
      branch: status?.branch ?? entry.branch,
      dirty: status?.dirty ?? entry.dirty,
      ahead: status?.ahead ?? entry.ahead,
      behind: status?.behind ?? entry.behind,
      // A first requested probe is a real delivery even when its neutral
      // values happen to match the identity placeholder. Full background
      // refreshes pass a status map that omits first probes, so they remain
      // silent until a known fact moves.
      probed: status !== undefined,
    };
  }
  for (const hub of input.sourceHubs) {
    parts(hub.path).hub = { name: hub.name, memberPaths: hub.memberPaths, tags: hub.tags ?? null };
  }
  for (const persona of input.personas) {
    parts(persona.path).personaSource = { persona: persona.persona, tags: persona.tags ?? null };
  }
  return new Map([...facts].map(([path, fact]) => [path, JSON.stringify([fact, input.folderPaths?.get(path) ?? []])]));
}

/** Changed and removed paths between two fact snapshots. */
function diffFacts(before: Map<string, string>, after: Map<string, string>) {
  const changedPaths: Array<string> = [];
  const removedPaths: Array<string> = [];
  for (const [path, facts] of after) {
    if (before.get(path) !== facts) {
      changedPaths.push(path);
    }
  }
  for (const path of before.keys()) {
    if (!after.has(path)) {
      removedPaths.push(path);
    }
  }
  changedPaths.sort();
  removedPaths.sort();
  return { changedPaths, removedPaths };
}

/**
 * Map every member path to the hub paths whose rows move with it: discovery
 * shortcut parents and source hubs listing the member. Built once per refresh
 * notification so bulk updates avoid O(C×N) tree walks.
 */
function buildDependentHubMap(tree: SparseTree | null, sourceHubs: ReadonlyArray<HubSourceEntry>): Map<string, Set<string>> {
  const hubsByMember = new Map<string, Set<string>>();
  const add = (memberPath: string, hubPath: string): void => {
    let hubs = hubsByMember.get(memberPath);
    if (!hubs) {
      hubs = new Set();
      hubsByMember.set(memberPath, hubs);
    }
    hubs.add(hubPath);
  };
  if (tree) {
    for (const { entry, children } of walkWorkspaces(tree)) {
      for (const child of includedWorkspaces(children)) {
        add(child.entry.path, entry.path);
      }
    }
  }
  for (const hub of sourceHubs) {
    for (const memberPath of hub.memberPaths) {
      add(memberPath, hub.path);
    }
  }
  return hubsByMember;
}

/** Whether `target` lies inside directory `dir` (never equal). */
function isInsideDir(target: string, dir: string): boolean {
  return dir === '/' ? target.startsWith('/') : target.startsWith(`${dir}/`);
}

/** Discovered entries whose row contains any of `paths`: a nested checkout's
 *  git facts move the workspace row that contains it. Containment only — the
 *  index knows no membership. */
function containingEntryPathsForMany(paths: ReadonlyArray<string>, tree: SparseTree | null): Array<string> {
  if (!tree || paths.length === 0) {
    return [];
  }
  const containers = new Set<string>();
  for (const { entry } of walkWorkspaces(tree)) {
    if (paths.some((path) => isInsideDir(path, entry.path))) {
      containers.add(entry.path);
    }
  }
  return [...containers];
}

/** Branch, dirty flag, and ahead/behind for one repo in a single Git spawn.
 *  Failed probes yield neutral values. */
async function readGitStatus(cwd: string): Promise<Omit<RepoStatus, 'at'>> {
  let stdout: string;
  try {
    stdout = await runWorkspaceGit(cwd, ['status', '--porcelain=v2', '--branch']);
  } catch {
    return { branch: null, dirty: false, ahead: 0, behind: 0 };
  }
  let branch: string | null = null;
  let dirty = false;
  let ahead = 0;
  let behind = 0;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      continue;
    }
    if (line.startsWith('# ')) {
      if (line.startsWith('# branch.head ')) {
        const head = line.slice('# branch.head '.length);
        branch = head === '(detached)' || !head ? null : head;
      } else if (line.startsWith('# branch.ab ')) {
        const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(line);
        if (match) {
          ahead = Number.parseInt(match[1], 10);
          behind = Number.parseInt(match[2], 10);
        }
      }
    } else if (!line.startsWith('! ')) {
      dirty = true;
    }
  }
  return { branch, dirty, ahead, behind };
}

/**
 * Discovery over configured roots plus registered sources.
 *
 * Discovery consumes the workspace-model sparse scan (`scanWorkspaceModel`): every
 * unique canonical repository across all occurrences becomes one repo entry
 * — scan reaches, shortcut targets outside the roots, and hub workspaces alike —
 * while personas are excluded even when they contain git (for scanned
 * and source-contributed paths alike: a persona home is never a repo).
 * Descent stops at included workspaces, so nested repos inside a repo are never
 * crawled. TTL-cached repo listing, and per-repo git status enrichment (branch,
 * dirty, ahead/behind) with its own TTL. Expired caches are served stale while
 * a background refresh runs (see `list()`). Derived state only — no
 * persistence.
 */
export class RepoIndex {
  private readonly ttlMs: number;
  private readonly statusTtlMs: number;
  private readonly now: () => number;
  private readonly sources: Array<WorkspaceSource> = [];
  private userSources: ReadonlyArray<WorkspaceSource> = [];
  private listing: ListingStamp | null = null;
  private sourceHubs: { entries: Array<HubSourceEntry>; at: number } | null = null;
  private personaSources: Array<PersonaSourceEntry> = [];
  private readonly statusCache = new Map<string, RepoStatus>();
  private readonly statusWork = new Map<string, StatusWork>();
  private readonly pendingStatusChanges = new Set<string>();
  private activeGitProbes = 0;
  private readonly gitProbeWaiters: Array<() => void> = [];
  private listingPromise: Promise<ListingStamp> | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private onRefreshed: ((change: { changedPaths: Array<string>; removedPaths: Array<string> }) => void) | null = null;
  private walkGeneration = 0;
  private readonly excludedEntryPaths: ReadonlySet<string>;
  private readonly readStatus: (path: string) => Promise<GitStatus>;

  constructor(
    private _roots: Array<string>,
    private readonly options: RepoIndexOptions = {},
  ) {
    this._roots = [..._roots];
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.statusTtlMs = options.statusTtlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
    this.excludedEntryPaths = new Set(options.excludeEntryPaths ?? []);
    this.readStatus = options.readStatus ?? readGitStatus;
  }

  /** The configured root directories. */
  get roots(): Array<string> {
    return [...this._roots];
  }

  /**
   * List repos across all roots and registered sources, cached per TTL.
   * Paths that no longer exist are marked `missing: true` rather than dropped.
   *
   * Stale-while-revalidate: an expired cache is served immediately — walking
   * the roots and re-probing git status costs ~0.5s, and a dashboard load
   * should not wait on it — while a background refresh repopulates both the
   * listing and the status cache. The refresh notifies `onRefreshed` only if
   * the recomputed view differs from what was served, so clients get a
   * `workspaces_changed` broadcast on real changes (new repo, branch switch,
   * dirty state) without a fixed refresh cadence. Only a cold cache (first
   * list, or after `invalidate()`) blocks on the walk.
   */
  async list(signal?: AbortSignal): Promise<Array<RepoInfo>> {
    const stamp = await this.currentStamp(true, signal);
    // Boundary check before the probe pass: git probes are bounded and
    // TTL-cached, so the signal stops the batch but not a probe mid-flight.
    signal?.throwIfAborted();
    return await mapWithConcurrency(stamp.entries, GIT_PROBE_CONCURRENCY, (entry) => this.resolveServed(entry));
  }

  /**
   * The window path's listing: identity facts and any warm git status,
   * served without probing. Unprobed rows keep neutral git facts until
   * `enrichStatus` fills them for the rows actually served — a cold window
   * must never wait on a whole-set git-probe pass. Discovery staleness only:
   * git-status staleness is `enrichStatus`'s business, per served row.
   */
  async listLazy(signal?: AbortSignal): Promise<Array<RepoInfo>> {
    const stamp = await this.currentStamp(false, signal);
    return stamp.entries.map((entry) => (entry.missing ? entry : this.withCachedStatus(entry)));
  }

  /**
   * Request git facts for exactly these paths without blocking the caller.
   * Completion uses the same refresh notification seam as stale listing
   * refreshes, so clients receive one narrow delta for initial and changed
   * facts. Concurrent requests share both the path job and the git probe.
   */
  requestStatusRefresh(paths: Iterable<string>): Promise<void> {
    const jobs = [...new Set(paths)].map((path) => {
      const work = this.workForStatus(path);
      work.request ??= this.refreshRequestedStatus(path, work).finally(() => {
        delete work.request;
        this.releaseStatusWork(path, work);
      });
      return work.request;
    });
    return Promise.all(jobs)
      .then(() => {
        this.flushPendingStatusChanges();
      })
      .catch((error: unknown) => {
        this.flushPendingStatusChanges();
        console.warn('[repo-index] requested status refresh failed', error);
      });
  }

  /**
   * Git status for exactly these paths: entries whose status is missing or
   * past its TTL are probed (bounded concurrency); fresh cache entries are
   * served as-is. Window-scoped enrichment — never a whole-set pass. Missing
   * entries are skipped, so their rows keep identity facts. Requested paths
   * the listing does not carry — a nested checkout the walk never enters —
   * probe on the same TTL and cache, independent of hub membership.
   */
  async enrichStatus(paths: Iterable<string>): Promise<ReadonlyMap<string, GitStatus>> {
    const requests = [...new Set(paths)].map((path) => {
      const work = this.workForStatus(path);
      work.enrichments++;
      return { path, work };
    });
    try {
      const stamp = await this.currentStamp(false);
      const missing = new Set(stamp.entries.filter((entry) => entry.missing).map((entry) => entry.path));
      const active = requests.filter(({ path }) => !missing.has(path));
      await mapWithConcurrency(active, GIT_PROBE_CONCURRENCY, async ({ path, work }) => {
        if (this.statusWork.get(path) === work && this.statusDue(path)) {
          await this.probeStatus(path);
        }
      });

      const resolved = new Map<string, GitStatus>();
      for (const { path, work } of active) {
        const status = this.statusCache.get(path);
        if (status && this.statusWork.get(path) === work) {
          const { at: _at, ...facts } = status;
          resolved.set(path, facts);
        }
      }
      return resolved;
    } finally {
      for (const { path, work } of requests) {
        work.enrichments--;
        this.releaseStatusWork(path, work);
      }
    }
  }

  /**
   * The retained discovery tree, cached with the listing and shared with
   * `list()` — one walk feeds both readers. Tree reads care about discovery
   * staleness only: an expired read serves the previous tree immediately
   * while a background refresh re-walks (manager tree consumers accept trees
   * up to one TTL old). Invalidations discard the tree with the listing.
   */
  async tree(signal?: AbortSignal): Promise<DiscoveryTree> {
    return (await this.currentStamp(false, signal)).tree;
  }

  async listFolderPaths(): Promise<WorkspaceFolderPaths> {
    return (await this.currentStamp(false)).folderPaths;
  }

  async listWorkspaceParents(): Promise<Array<string>> {
    return [...creationParents(await this.tree()).keys()];
  }

  async resolveWorkspaceParent(path: string): Promise<string> {
    const generation = this.walkGeneration;
    const parent = creationParents(await this.tree()).get(path);
    if (!parent || !(await isCurrentParent(parent)) || generation !== this.walkGeneration) {
      throw new Error('Workspace location unavailable. Choose a scanned directory.');
    }
    return parent.folder.canonicalPath;
  }

  /**
   * The current walk's stamp under the stale-while-revalidate policy: warm
   * reads serve the retained stamp and kick a background refresh when stale;
   * cold reads join or start one walk — never a walk invalidated mid-flight.
   * `refreshWhenStatusesExpire` treats expired git statuses as staleness too
   * (list readers want fresh status; tree readers care about discovery only).
   *
   * The optional signal is the caller's interruption hook (DR-072): the
   * caller is raced against the walk and rejects immediately on abort while
   * the shared walk runs to completion and fills the cache — request paths
   * abort, server-owned cache fills complete (the kickRefresh rule). The
   * single-flight dedup bounds this: aborted callers never stack walks.
   */
  private async currentStamp(refreshWhenStatusesExpire: boolean, signal?: AbortSignal): Promise<ListingStamp> {
    signal?.throwIfAborted();
    const cached = this.listing;
    if (cached) {
      const statusesDue = refreshWhenStatusesExpire && cached.entries.some((entry) => this.statusExpired(entry));
      if (this.now() - cached.at >= this.ttlMs || statusesDue) {
        this.kickRefresh(refreshWhenStatusesExpire);
      }
      return cached;
    }
    // Cold path: join or start the walk — but never serve a walk whose stamp
    // was invalidated mid-flight. `invalidate()` nulls the stamp, and the
    // contract is that the next read re-walks, even when it joined the walk
    // that was already running. Invalidations are user-action driven, so the
    // loop converges on the fresh state.
    for (;;) {
      await this.discoverWithin(signal);
      const listing = this.listing;
      if (listing) {
        return listing;
      }
    }
  }

  /** The walk, raced against the caller's signal (DR-072): an aborted caller
   *  rejects at once; the walk itself is never linked to a caller and always
   *  completes, so no joiner can inherit another caller's abort. */
  private discoverWithin(signal?: AbortSignal): Promise<ListingStamp> {
    const walk = this.discover();
    return signal ? raceSignal(walk, signal) : walk;
  }

  /**
   * Register the stale-serve notification: fired after a background refresh
   * completes, and only when the refreshed view changed.
   */
  setOnRefreshed(cb: (change: { changedPaths: Array<string>; removedPaths: Array<string> }) => void): void {
    this.onRefreshed = cb;
  }

  /** Await the in-flight background refresh, if any (tests, diagnostics). */
  async whenRefreshed(): Promise<void> {
    await this.refreshInFlight;
  }

  /** Single-flight full re-scan; shared by cold lists and background
   *  refreshes. Never linked to a caller's signal: an aborted caller races
   *  the walk instead (`discoverWithin`), and the walk always completes so
   *  its stamp fills the cache for the next reader. */
  private discover(): Promise<ListingStamp> {
    if (!this.listingPromise) {
      const generation = this.walkGeneration;
      this.listingPromise = this.discoverAndStamp()
        .then((stamp) => {
          if (generation !== this.walkGeneration && this.listing === stamp) {
            // invalidate() ran while this walk was in flight — its stamp is
            // stale, so the next list() must re-walk. Only our own stamp is
            // discarded; a newer walk's stamp survives.
            this.listing = null;
          }
          return stamp;
        })
        .finally(() => {
          this.listingPromise = null;
        });
    }
    return this.listingPromise;
  }

  /**
   * Refresh the expired listing/status caches off the request path. Single-
   * flight: repeated stale list() calls share one walk + git-probe burst.
   *
   * The diff runs against a status view restricted to entries already probed
   * when `before` was captured: filling empty status slots (first probes) is
   * not row movement, while real git movement lands on previously probed
   * entries and still diffs.
   */
  private kickRefresh(probeStatuses: boolean): void {
    if (this.refreshInFlight) {
      return;
    }
    const before = this.currentFacts();
    const probedBefore = new Set(this.statusCache.keys());
    this.refreshInFlight = (async () => {
      try {
        if (!this.listing || this.now() - this.listing.at >= this.ttlMs) {
          await this.discover();
        }
        const listing = this.listing;
        if (probeStatuses && listing) {
          await mapWithConcurrency(listing.entries, GIT_PROBE_CONCURRENCY, (entry) => this.refreshStatus(entry));
        }
      } catch (error) {
        console.warn('[repo-index] background refresh failed', error);
      } finally {
        this.refreshInFlight = null;
      }
      this.notifyRefreshed(before, probedOnly(this.statusCache, probedBefore));
    })();
  }

  /** Probe one requested path and deliver only its status movement.
   *  Requested paths the listing does not carry probe the same way — a
   *  nested checkout's movement still reaches its owning row through the
   *  containment fan-out, without the index owning any membership. */
  private async refreshRequestedStatus(path: string, work: StatusWork): Promise<void> {
    const stamp = await this.currentStamp(false);
    if (this.statusWork.get(path) !== work) {
      return;
    }
    const entry = stamp.entries.find((candidate) => candidate.path === path);
    if (entry?.missing) {
      return;
    }

    const before = this.statusFact(path);
    if (this.statusDue(path)) {
      await this.probeStatus(path);
    }
    if (this.statusWork.get(path) === work && before !== this.statusFact(path)) {
      this.pendingStatusChanges.add(path);
    }
  }

  /** Status values cached for one path, or undefined when never probed.
   *  Identity facts cannot move within one requested refresh, so the status
   *  values alone decide whether the path's facts moved. */
  private statusFact(path: string): string | undefined {
    const status = this.statusCache.get(path);
    return status ? JSON.stringify({ branch: status.branch, dirty: status.dirty, ahead: status.ahead, behind: status.behind }) : undefined;
  }

  /** Emit one coalesced delta for all requested status changes accumulated in
   *  the completed wave, computing dependent hubs and containers in one pass. */
  private flushPendingStatusChanges(): void {
    if (this.pendingStatusChanges.size === 0) {
      return;
    }
    const paths = [...this.pendingStatusChanges];
    this.pendingStatusChanges.clear();
    const tree = this.listing?.tree ?? null;
    const hubsByMember = buildDependentHubMap(tree, this.sourceHubs?.entries ?? []);
    const changedPaths = new Set<string>(paths);
    for (const container of containingEntryPathsForMany(paths, tree)) {
      changedPaths.add(container);
    }
    for (const path of paths) {
      const hubs = hubsByMember.get(path);
      if (hubs) {
        for (const hub of hubs) {
          changedPaths.add(hub);
        }
      }
    }
    this.onRefreshed?.({ changedPaths: [...changedPaths].sort(), removedPaths: [] });
  }

  /**
   * Report the refresh's change targets when the served facts moved: added and
   * changed paths, physically removed paths, and hubs whose rows move with a
   * member. An unchanged refresh stays silent. Status facts join the diff by
   * default (git movement is a real row change); callers whose snapshot spans
   * a status-cache clear pass NO_STATUS_FACTS on both sides.
   */
  private notifyRefreshed(before: Map<string, string>, statuses: ReadonlyMap<string, RepoStatus> = this.statusCache): void {
    const { changedPaths, removedPaths } = diffFacts(before, this.currentFacts(statuses));
    if (changedPaths.length === 0 && removedPaths.length === 0) {
      return;
    }
    const hubsByMember = buildDependentHubMap(this.listing?.tree ?? null, this.sourceHubs?.entries ?? []);
    const changedSet = new Set(changedPaths);
    const removedSet = new Set(removedPaths);
    for (const path of [...changedPaths, ...removedPaths]) {
      const hubs = hubsByMember.get(path);
      if (!hubs) {
        continue;
      }
      for (const hub of hubs) {
        if (!changedSet.has(hub) && !removedSet.has(hub)) {
          changedSet.add(hub);
          changedPaths.push(hub);
        }
      }
    }
    changedPaths.sort();
    this.onRefreshed?.({ changedPaths, removedPaths });
  }

  /** Content fingerprints of everything served rows derive from this index. */
  private currentFacts(statuses: ReadonlyMap<string, RepoStatus> = this.statusCache): Map<string, string> {
    return factFingerprints({
      tree: this.listing?.tree ?? null,
      folderPaths: this.listing?.folderPaths,
      entries: this.listing?.entries ?? [],
      sourceHubs: this.sourceHubs?.entries ?? [],
      personas: this.personaSources,
      statuses,
    });
  }

  /** Whether a path's cached status is due for a probe: absent or past its TTL. */
  private statusDue(path: string): boolean {
    const cached = this.statusCache.get(path);
    return !cached || this.now() - cached.at >= this.statusTtlMs;
  }

  /** Whether a served entry's status is due for a probe (missing or past its TTL). */
  private statusExpired(entry: RepoInfo): boolean {
    if (entry.missing) {
      return false;
    }
    return this.statusDue(entry.path);
  }

  /** Probe statuses that are stale or missing; fresh ones are left alone. */
  private async refreshStatus(entry: RepoInfo): Promise<void> {
    if (!this.statusExpired(entry)) {
      return;
    }
    await this.probeStatus(entry.path);
  }

  /**
   * Hub workspaces contributed by registered sources, cached with the same
   * TTL as the repo listing. Derived, never persisted — if a source stops
   * listing an entry, it disappears from the workspace layer. `list()` owns the
   * staleness policy (serve stale + background refresh), so this just awaits it.
   */
  async listSourceHubs(): Promise<Array<HubSourceEntry>> {
    await this.currentStamp(false);
    return this.sourceHubs?.entries ?? [];
  }

  /**
   * Persona-natured source workspaces (kept out of the repo listing), cached with
   * the listing. Derived, never persisted — the workspace view uses them to
   * surface persona homes as persona rows instead of dropping them.
   */
  async listSourcePersonas(options?: { requireComplete?: boolean }): Promise<Array<PersonaSourceEntry>> {
    const stamp = await this.currentStamp(false);
    if (options?.requireComplete && (!stamp.sourcesComplete || stamp !== this.listing)) {
      throw new Error('Workspace sources incomplete');
    }
    return this.personaSources;
  }

  /**
   * Fan one open attempt out to every source's onWorkspaceOpen hook, awaited in
   * registration order. Sources self-filter by path (probe the disk, scaffold
   * if the entry is theirs and missing). The first thrown error aborts the
   * open and surfaces to the caller.
   */
  async runOpenHooks(workspacePath: string): Promise<void> {
    // Standard-layout materialization: an open of a source-listed hub
    // whose workspace doesn't exist gets the pimote layout (symlinks to
    // members + AGENTS.md) built from the server's own code — user sources
    // never replicate the convention. Dangling member symlinks are fine and
    // self-heal when a member materializes.
    const hubs = await this.listSourceHubs();
    const entry = hubs.find((hub) => hub.path === workspacePath);
    const existedBefore = await this.exists(workspacePath);
    if (existedBefore && !entry) {
      const folder = creationParents(await this.tree()).get(workspacePath);
      if (folder && (await isCurrentParent(folder))) {
        throw new Error('Choose a workspace, not a navigation folder.');
      }
    }
    // Facts before provisioning, so the materialized rows can be forwarded
    // with concrete targets below. Captured only when the workspace is missing —
    // an existing workspace cannot be provisioned. Identity facts only: the
    // re-walk below runs against a cleared status cache (invalidate()), so a
    // status-folded diff would report every probed repo as changed.
    const before = existedBefore ? undefined : this.currentFacts(NO_STATUS_FACTS);
    if (entry && !existedBefore) {
      await materializeHubWorkspace(entry);
    }

    for (const source of [...this.sources, ...this.userSources]) {
      if (!source.onWorkspaceOpen) {
        continue;
      }
      await source.onWorkspaceOpen(workspacePath);
    }
    // Only a provisioned workspace stales discovery: a hook that scaffolded the
    // missing workspace changed what the walk sees, so re-walk now — callers
    // resolve the new row immediately — and forward the concrete targets
    // through the refresh notification so clients get the workspace delta. An
    // open of an existing workspace keeps warm caches: warm tree reads must not
    // rescan.
    if (before === undefined || !(await this.exists(workspacePath))) {
      return;
    }
    this.invalidate();
    await this.currentStamp(false);
    this.notifyRefreshed(before, NO_STATUS_FACTS);
  }

  /** Drop cached listings so the next list() re-walks. */
  invalidate(): void {
    this.listing = null;
    this.walkGeneration++;
    this.statusCache.clear();
    this.statusWork.clear();
    this.pendingStatusChanges.clear();
  }

  /**
   * Drop the cached listing but keep warm git-status probes (their own TTL
   * still bounds staleness). For edits that can change discovery shape —
   * e.g. an AGENTS.md gaining or losing a persona marker — without moving git
   * facts: a full invalidate() would re-probe every repo before the next
   * listing can serve.
   */
  invalidateListing(): void {
    this.listing = null;
    this.walkGeneration++;
  }

  /** Drop cached status for paths the listing no longer carries: checkouts
   *  removed through member removal or disband must not linger in the cache
   *  for the life of the process. */
  evictStatus(paths: Iterable<string>): void {
    for (const path of paths) {
      this.statusCache.delete(path);
      this.statusWork.delete(path);
      this.pendingStatusChanges.delete(path);
    }
  }

  /** Replace scan roots atomically, invalidate discovery, and emit workspace deltas. */
  async replaceRoots(roots: ReadonlyArray<string>): Promise<void> {
    const before = this.currentFacts(NO_STATUS_FACTS);
    this._roots = [...roots];
    this.invalidate();
    const generation = this.walkGeneration;
    await this.currentStamp(false);
    if (generation === this.walkGeneration) {
      this.notifyRefreshed(before, NO_STATUS_FACTS);
    }
  }

  /** Replace extension-owned sources atomically, invalidate discovery, and emit workspace deltas. Core sources remain registered. */
  async replaceUserSources(sources: ReadonlyArray<WorkspaceSource>): Promise<void> {
    const before = this.currentFacts(NO_STATUS_FACTS);
    this.userSources = [...sources];
    this.invalidate();
    const generation = this.walkGeneration;
    await this.currentStamp(false);
    if (generation === this.walkGeneration) {
      this.notifyRefreshed(before, NO_STATUS_FACTS);
    }
  }

  /** Register an additional discovery source; its repos join future listings. */
  registerSource(source: WorkspaceSource): void {
    this.sources.push(source);
  }

  /** Whether a path stats successfully. */
  private async exists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  }

  /** Fresh discovery: scan the workspace model, merge source contributions, mark vanished paths. */
  private async discoverAndStamp(): Promise<ListingStamp> {
    const generation = this.walkGeneration;
    const sources = [...this.sources, ...this.userSources];
    const byPath = new Map<string, RepoInfo>();
    const scanned = await scanWorkspaceModel({
      roots: this._roots,
      excludeEntryPaths: this.excludedEntryPaths,
      onWarning: (warning) => console.warn(`[repo-index] scan warning at ${warning.path}`, warning.error),
    });
    const tree: DiscoveryTree = { ...scanned, sources: [] };
    const scannedPaths = new Set<string>();
    for (const entry of collectCodeEntries(tree)) {
      scannedPaths.add(entry.path);
      byPath.set(entry.path, { path: entry.path, name: entry.name, branch: null, dirty: false, ahead: 0, behind: 0 });
    }

    const sourceHubs: Array<HubSourceEntry> = [];
    const personaSources: Array<PersonaSourceEntry> = [];
    let sourcesComplete = true;
    const seenHubPaths = new Set<string>();
    for (const source of sources) {
      let contributed: SourceTree;
      try {
        contributed = sourceTree(source.id, await source.list(), this.excludedEntryPaths);
      } catch (error) {
        sourcesComplete = false;
        console.warn(`[repo-index] source "${source.id}" failed; skipping its entries`, error);
        continue;
      }
      if (contributed.roots.length) {
        tree.sources.push(contributed);
      }
      for (const entry of sourceWorkspaces(contributed.roots)) {
        if (entry.kind === 'hub') {
          if (!seenHubPaths.has(entry.path)) {
            seenHubPaths.add(entry.path);
            const { persona } = await classifyWorkspace(nodeWorkspaceFs, entry.path);
            if (persona) {
              personaSources.push({ path: entry.path, persona, tags: entry.tags });
            } else {
              sourceHubs.push(entry);
            }
          }
          continue;
        }
        const existing = byPath.get(entry.path);
        if (existing) {
          // A scanned path still surfaces the source's tags and lastActivity —
          // exactly like the same source's out-of-tree paths do. The scan row
          // wins on identity and git fields.
          byPath.set(entry.path, {
            ...existing,
            tags: mergeTags(existing.tags, entry.tags),
            lastActivity: existing.lastActivity ?? entry.lastActivity,
          });
          continue;
        }
        // Persona taxonomy: a persona home is never a repo, however it is
        // listed. Scanned paths already dropped their personas; unscanned
        // source paths are classified here. Missing paths classify as code and
        // keep their placeholder row.
        const classification = await classifyWorkspace(nodeWorkspaceFs, entry.path);
        if (classification.nature === 'persona') {
          // Not a repo — but a workspace of interest: keep it for the workspace view.
          personaSources.push({ path: entry.path, persona: classification.persona ?? { name: entry.name }, tags: entry.tags });
          continue;
        }
        byPath.set(entry.path, entry);
      }
    }
    // Freshly scanned entries were just observed on disk; only source-contributed
    // entries need existence checks, bounded in parallel.
    const entries = await mapWithConcurrency([...byPath.values()], 16, (repo) => (scannedPaths.has(repo.path) ? Promise.resolve(repo) : this.markMissing(repo)));
    const stamp: ListingStamp = { sourcesComplete, entries, tree, folderPaths: workspaceFolderPaths(tree), at: this.now() };
    if (generation === this.walkGeneration) {
      this.sourceHubs = { entries: sourceHubs, at: this.now() };
      this.personaSources = personaSources;
      this.listing = stamp;
    }
    return stamp;
  }

  /** A path that no longer stats is kept, marked `missing`, with its entry values untouched. */
  private async markMissing(repo: RepoInfo): Promise<RepoInfo> {
    try {
      await stat(repo.path);
    } catch {
      return { ...repo, missing: true };
    }
    return repo;
  }

  /** Every served entry: missing ones pass through, existing ones get git status. */
  private async resolveServed(base: RepoInfo): Promise<RepoInfo> {
    if (base.missing) {
      return base;
    }
    return await this.withStatus(base);
  }

  /** Serve whatever status is cached for this entry; neutral when unprobed. */
  private withCachedStatus(base: RepoInfo): RepoInfo {
    const status = this.statusCache.get(base.path);
    return status ? { ...base, branch: status.branch, dirty: status.dirty, ahead: status.ahead, behind: status.behind } : base;
  }

  /**
   * Serve git status from cache regardless of age — staleness is handled by
   * `kickRefresh` in `list()`, not on the request path. Only a missing entry
   * (first probe ever) blocks, because there is nothing stale to serve yet.
   */
  private async withStatus(base: RepoInfo): Promise<RepoInfo> {
    const cached = this.statusCache.get(base.path);
    if (cached) {
      return this.withCachedStatus(base);
    }
    const status = await this.probeStatus(base.path);
    return { ...base, branch: status.branch, dirty: status.dirty, ahead: status.ahead, behind: status.behind };
  }

  private probeStatus(path: string): Promise<RepoStatus> {
    const work = this.workForStatus(path);
    work.probe ??= this.runGitProbe(path, work).finally(() => {
      delete work.probe;
      this.releaseStatusWork(path, work);
    });
    return work.probe;
  }

  private async runGitProbe(path: string, work: StatusWork): Promise<RepoStatus> {
    await this.acquireGitProbeSlot();
    try {
      const status = await this.readStatus(path);
      const entry: RepoStatus = { ...status, at: this.now() };
      if (this.statusWork.get(path) === work) {
        this.statusCache.set(path, entry);
      }
      return entry;
    } finally {
      const next = this.gitProbeWaiters.shift();
      if (next) {
        next();
      } else {
        this.activeGitProbes -= 1;
      }
    }
  }

  private workForStatus(path: string): StatusWork {
    const existing = this.statusWork.get(path);
    if (existing) {
      return existing;
    }
    const work: StatusWork = { enrichments: 0 };
    this.statusWork.set(path, work);
    return work;
  }

  private releaseStatusWork(path: string, work: StatusWork): void {
    if (!work.enrichments && !work.probe && !work.request && this.statusWork.get(path) === work) {
      this.statusWork.delete(path);
    }
  }

  private async acquireGitProbeSlot(): Promise<void> {
    if (this.activeGitProbes < GIT_PROBE_CONCURRENCY) {
      this.activeGitProbes += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.gitProbeWaiters.push(resolve);
    });
  }
}
