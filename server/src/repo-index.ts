import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { RepoInfo } from '../../shared/dist/index.js';
import type { HubSourceEntry, FolderSource, SourceEntry } from './folder-sources/index.js';
import { classifyFolder, nodeFolderFs, scanFolderModel } from './folder-model/index.js';
import type { FolderEntry, FolderNature, FolderOccurrence, PersonaInfo, SparseTree } from './folder-model/index.js';
import { getGitBranch } from './git-branch.js';
import { materializeHubFolder } from './folder-sources/materialize.js';
import { mapWithConcurrency, raceSignal } from './concurrency.js';

const execFileAsync = promisify(execFile);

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

/** One completed walk's stamp; kept as the cached listing until invalidated. */
interface ListingStamp {
  entries: Array<RepoInfo>;
  /** The discovery walk this listing was derived from; tree readers reuse it. */
  tree: SparseTree;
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
   *  surfaces it (owner ruling on review finding 10: the manager root renders
   *  only as its pinned surface, never as a folder row). */
  excludeEntryPaths?: Array<string>;
  /** Injectable status seam for deterministic cache-generation tests. */
  readStatus?: (path: string) => Promise<GitStatus>;
}

/** Run git in a directory; resolve trimmed stdout, or null on any failure. */
function gitRunner(cwd: string): (args: Array<string>) => Promise<string | null> {
  // Guard against inherited Git env vars forcing resolution to another repo.
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  env.GIT_OPTIONAL_LOCKS = '0';

  return async (args: Array<string>): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd, env, encoding: 'utf8', timeout: 2000 });
      return stdout.trim() || null;
    } catch {
      return null;
    }
  };
}

function parseCount(output: string | null): number {
  const value = Number.parseInt(output ?? '', 10);
  return Number.isFinite(value) ? value : 0;
}

/**
 * The scanner-to-repo adapter: every unique canonical code entry across the
 * whole occurrence tree — scan reaches, shortcut targets outside the roots,
 * discovered hubs — keyed by its canonical path. Persona entries are dropped
 * even when they contain git; occurrence reach paths never identify a repo.
 */
function collectCodeEntries(tree: SparseTree): Array<FolderEntry> {
  const byPath = new Map<string, FolderEntry>();
  const visit = (occurrence: FolderOccurrence): void => {
    if (occurrence.entry.nature === 'code') {
      byPath.set(occurrence.entry.path, occurrence.entry);
    }
    for (const child of occurrence.children) {
      visit(child);
    }
  };
  for (const occurrence of tree.occurrences) {
    visit(occurrence);
  }
  return [...byPath.values()];
}

/** Union of two tag lists; undefined when both are absent (keeps the wire clean). */
function mergeTags(a?: Array<string>, b?: Array<string>): Array<string> | undefined {
  const merged = [...new Set([...(a ?? []), ...(b ?? [])])];
  return merged.length > 0 ? merged : undefined;
}

/**
 * A source-listed folder that is a persona home. Never a repo — persona
 * folders are excluded from the repo view — but never invisible either: the
 * folder view surfaces it as a persona row.
 */
export interface PersonaSourceEntry {
  path: string;
  persona: PersonaInfo;
  /** Source-contributed tags, carried over to the folder row. */
  tags?: Array<string>;
}

/** Discovery facts for one canonical entry: identity, classification, and the
 *  first-discovery shortcut membership that shapes hub rows. */
interface DiscoveryFacts {
  name: string;
  nature: FolderNature;
  persona: PersonaInfo | null;
  shortcuts: Array<string>;
}

/** Discovery facts per canonical entry path (code and persona alike). */
function discoveryFacts(tree: SparseTree): Map<string, DiscoveryFacts> {
  const byPath = new Map<string, DiscoveryFacts>();
  const visit = (occurrence: FolderOccurrence): void => {
    if (!byPath.has(occurrence.entry.path)) {
      byPath.set(occurrence.entry.path, {
        name: occurrence.entry.name,
        nature: occurrence.entry.nature,
        persona: occurrence.entry.persona ?? null,
        shortcuts: occurrence.children
          .filter((child) => child.via === 'shortcut')
          .map((child) => child.entry.path)
          .sort(),
      });
    }
    for (const child of occurrence.children) {
      visit(child);
    }
  };
  for (const occurrence of tree.occurrences) {
    visit(occurrence);
  }
  return byPath;
}

/**
 * Content fingerprints, keyed by canonical path, of everything the served
 * folder rows derive from this index: discovery identity and shortcut
 * membership, repo facts with the served git status folded in, source hub
 * membership, and source personas. Timestamps are excluded — they move without
 * moving any row — and status-cache entries for vanished paths never
 * contribute. A refresh that reproduces these changed nothing.
 */
function factFingerprints(input: {
  tree: SparseTree | null;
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
  return new Map([...facts].map(([path, fact]) => [path, JSON.stringify(fact)]));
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
 * Hub paths whose rows move with the member's: discovery shortcut parents and
 * source hubs listing the member. Known membership only — never full row
 * diffing — so a member's changed git facts or existence reach the hubs whose
 * member chips move with them.
 */
function dependentHubPaths(memberPath: string, tree: SparseTree | null, sourceHubs: ReadonlyArray<HubSourceEntry>): Array<string> {
  const hubs = new Set<string>();
  if (tree) {
    const visit = (occurrence: FolderOccurrence): void => {
      if (occurrence.children.some((child) => child.via === 'shortcut' && child.entry.path === memberPath)) {
        hubs.add(occurrence.entry.path);
      }
      for (const child of occurrence.children) {
        visit(child);
      }
    };
    for (const occurrence of tree.occurrences) {
      visit(occurrence);
    }
  }
  for (const hub of sourceHubs) {
    if (hub.memberPaths.includes(memberPath)) {
      hubs.add(hub.path);
    }
  }
  return [...hubs].sort();
}

/** Whether `target` lies inside directory `dir` (never equal). */
function isInsideDir(target: string, dir: string): boolean {
  return dir === '/' ? target.startsWith('/') : target.startsWith(`${dir}/`);
}

/** Discovered entries whose row contains `path`: a nested checkout's git
 *  facts move the folder row that contains it. Containment only — the index
 *  knows no membership. Sorted for deterministic change payloads. */
function containingEntryPaths(path: string, tree: SparseTree | null): Array<string> {
  if (!tree) {
    return [];
  }
  const containers: Array<string> = [];
  const visit = (occurrence: FolderOccurrence): void => {
    if (isInsideDir(path, occurrence.entry.path)) {
      containers.push(occurrence.entry.path);
    }
    for (const child of occurrence.children) {
      visit(child);
    }
  };
  for (const occurrence of tree.occurrences) {
    visit(occurrence);
  }
  return containers.sort();
}

/** Branch, dirty flag, and ahead/behind for one repo. Failed probes yield neutral values. */
async function readGitStatus(cwd: string): Promise<Omit<RepoStatus, 'at'>> {
  const git = gitRunner(cwd);
  const [branch, porcelain, upstream] = await Promise.all([getGitBranch(cwd), git(['status', '--porcelain']), git(['rev-parse', '--abbrev-ref', '@{upstream}'])]);

  let ahead = 0;
  let behind = 0;
  if (upstream) {
    const [aheadOutput, behindOutput] = await Promise.all([git(['rev-list', '--count', `${upstream}..HEAD`]), git(['rev-list', '--count', `HEAD..${upstream}`])]);
    ahead = parseCount(aheadOutput);
    behind = parseCount(behindOutput);
  }

  return { branch, dirty: porcelain !== null && porcelain.length > 0, ahead, behind };
}

/**
 * Discovery over configured roots plus registered sources.
 *
 * Discovery consumes the folder-model sparse scan (`scanFolderModel`): every
 * unique canonical code folder across all occurrences becomes one repo entry
 * — scan reaches, shortcut targets outside the roots, and hub folders alike —
 * while persona folders are excluded even when they contain git (for scanned
 * and source-contributed paths alike: a persona home is never a repo).
 * Descent stops at included folders, so nested repos inside a repo are never
 * crawled. TTL-cached repo listing, and per-repo git status enrichment (branch,
 * dirty, ahead/behind) with its own TTL. Expired caches are served stale while
 * a background refresh runs (see `list()`). Derived state only — no
 * persistence.
 */
/** Listing-assembly exclusion: a shallow copy of the tree without occurrences
 *  of the excluded entry identities (canonical paths). Discovery may see an
 *  excluded entry; the assembled tree never surfaces it. */
function pruneExcludedEntries(tree: SparseTree, excluded: ReadonlySet<string>): SparseTree {
  if (excluded.size === 0) {
    return tree;
  }
  const visit = (occurrences: Array<FolderOccurrence>): Array<FolderOccurrence> =>
    occurrences.flatMap((occurrence) =>
      excluded.has(occurrence.entry.path) ? [] : [occurrence.children.length > 0 ? { ...occurrence, children: visit(occurrence.children) } : occurrence],
    );
  return { occurrences: visit(tree.occurrences) };
}

export class RepoIndex {
  private readonly ttlMs: number;
  private readonly statusTtlMs: number;
  private readonly now: () => number;
  private readonly sources: Array<FolderSource> = [];
  private userSources: ReadonlyArray<FolderSource> = [];
  private listing: ListingStamp | null = null;
  private sourceHubs: { entries: Array<HubSourceEntry>; at: number } | null = null;
  private personaSources: Array<PersonaSourceEntry> = [];
  private readonly statusCache = new Map<string, RepoStatus>();
  /** Incremented when the whole status cache is invalidated. */
  private statusGeneration = 0;
  /** Per-path generations let eviction retire one checkout without dropping
   *  unrelated in-flight probes. */
  private readonly statusPathGenerations = new Map<string, number>();
  /** Enrichment callers holding a token while discovery or probes await. */
  private readonly statusGenerationHolders = new Map<string, number>();
  /** One probe per path at a time, shared by window, refresh, and requested
   *  delivery callers. Git commands stay bounded even when those paths race. */
  private readonly statusProbeInFlight = new Map<string, Promise<RepoStatus>>();
  private readonly requestedStatusInFlight = new Map<string, Promise<void>>();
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
   * `folders_changed` broadcast on real changes (new repo, branch switch,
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
    const wanted = new Set(paths);
    const jobs: Array<Promise<void>> = [];
    for (const path of wanted) {
      const existing = this.requestedStatusInFlight.get(path);
      if (existing) {
        jobs.push(existing);
        continue;
      }
      const job = this.refreshRequestedStatus(path).finally(() => {
        if (this.requestedStatusInFlight.get(path) === job) {
          this.requestedStatusInFlight.delete(path);
        }
        this.retireStatusPathGeneration(path);
      });
      this.requestedStatusInFlight.set(path, job);
      jobs.push(job);
    }
    return Promise.all(jobs)
      .then(() => undefined)
      .catch((error: unknown) => {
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
    const wanted = new Set(paths);
    for (const path of wanted) {
      this.statusGenerationHolders.set(path, (this.statusGenerationHolders.get(path) ?? 0) + 1);
    }
    try {
      // Discovery can await a cold walk. If member removal or disband evicts a
      // path while that wait is in flight, that path belongs to the old
      // generation and must not start or serve a replacement probe. Unrelated
      // paths keep their own generations and continue enriching.
      const generations = new Map([...wanted].map((path) => [path, this.statusToken(path)] as const));
      const stamp = await this.currentStamp(false);
      const active = new Set([...wanted].filter((path) => this.statusToken(path) === generations.get(path)));
      const listed = new Map(stamp.entries.map((entry) => [entry.path, entry] as const));
      const due = [...active].filter((path) => {
        const entry = listed.get(path);
        if (entry) {
          return this.statusExpired(entry);
        }
        return this.statusDue(path);
      });
      await mapWithConcurrency(due, GIT_PROBE_CONCURRENCY, async (path) => {
        if (this.statusToken(path) !== generations.get(path)) {
          return;
        }
        await this.probeStatus(path);
      });
      const resolved = new Map<string, GitStatus>();
      for (const path of active) {
        // A replacement-generation probe can finish while this caller waits.
        // Never hand its facts to the old enrichment request.
        if (this.statusToken(path) !== generations.get(path)) {
          continue;
        }
        const status = this.statusCache.get(path);
        if (status) {
          resolved.set(path, { branch: status.branch, dirty: status.dirty, ahead: status.ahead, behind: status.behind });
        }
      }
      return resolved;
    } finally {
      for (const path of wanted) {
        const holders = (this.statusGenerationHolders.get(path) ?? 1) - 1;
        if (holders <= 0) {
          this.statusGenerationHolders.delete(path);
        } else {
          this.statusGenerationHolders.set(path, holders);
        }
        this.retireStatusPathGeneration(path);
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
  async tree(signal?: AbortSignal): Promise<SparseTree> {
    return (await this.currentStamp(false, signal)).tree;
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
  private async refreshRequestedStatus(path: string): Promise<void> {
    const generation = this.statusToken(path);
    const stamp = await this.currentStamp(false);
    // A member removal or disband can evict this path while discovery waits.
    // Do not let the old request start a fresh probe after that eviction.
    if (this.statusToken(path) !== generation) {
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
    this.notifyRequestedStatus(path, before);
  }

  /** Status values cached for one path, or undefined when never probed.
   *  Identity facts cannot move within one requested refresh, so the status
   *  values alone decide whether the path's facts moved. */
  private statusFact(path: string): string | undefined {
    const status = this.statusCache.get(path);
    return status ? JSON.stringify({ branch: status.branch, dirty: status.dirty, ahead: status.ahead, behind: status.behind }) : undefined;
  }

  private notifyRequestedStatus(path: string, before: string | undefined): void {
    const after = this.statusFact(path);
    if (before === after) {
      return;
    }

    const changedPaths = new Set([
      path,
      ...containingEntryPaths(path, this.listing?.tree ?? null),
      ...dependentHubPaths(path, this.listing?.tree ?? null, this.sourceHubs?.entries ?? []),
    ]);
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
    for (const path of [...changedPaths, ...removedPaths]) {
      for (const hub of dependentHubPaths(path, this.listing?.tree ?? null, this.sourceHubs?.entries ?? [])) {
        if (!changedPaths.includes(hub) && !removedPaths.includes(hub)) {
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
   * Hub folders contributed by registered sources, cached with the same
   * TTL as the repo listing. Derived, never persisted — if a source stops
   * listing an entry, it disappears from the folder layer. `list()` owns the
   * staleness policy (serve stale + background refresh), so this just awaits it.
   */
  async listSourceHubs(): Promise<Array<HubSourceEntry>> {
    await this.currentStamp(false);
    return this.sourceHubs?.entries ?? [];
  }

  /**
   * Persona-natured source folders (kept out of the repo listing), cached with
   * the listing. Derived, never persisted — the folder view uses them to
   * surface persona homes as persona rows instead of dropping them.
   */
  async listSourcePersonas(): Promise<Array<PersonaSourceEntry>> {
    await this.currentStamp(false);
    return this.personaSources;
  }

  /**
   * Fan one open attempt out to every source's onFolderOpen hook, awaited in
   * registration order. Sources self-filter by path (probe the disk, scaffold
   * if the entry is theirs and missing). The first thrown error aborts the
   * open and surfaces to the caller.
   */
  async runOpenHooks(folderPath: string): Promise<void> {
    // Standard-layout materialization: an open of a source-listed hub
    // whose folder doesn't exist gets the pimote layout (symlinks to
    // members + AGENTS.md) built from the server's own code — user sources
    // never replicate the convention. Dangling member symlinks are fine and
    // self-heal when a member materializes.
    const hubs = await this.listSourceHubs();
    const entry = hubs.find((hub) => hub.path === folderPath);
    const existedBefore = await this.exists(folderPath);
    // Facts before provisioning, so the materialized rows can be forwarded
    // with concrete targets below. Captured only when the folder is missing —
    // an existing folder cannot be provisioned. Identity facts only: the
    // re-walk below runs against a cleared status cache (invalidate()), so a
    // status-folded diff would report every probed repo as changed.
    const before = existedBefore ? undefined : this.currentFacts(NO_STATUS_FACTS);
    if (entry && !existedBefore) {
      await materializeHubFolder(entry);
    }

    for (const source of [...this.sources, ...this.userSources]) {
      if (!source.onFolderOpen) {
        continue;
      }
      await source.onFolderOpen(folderPath);
    }
    // Only a provisioned folder stales discovery: a hook that scaffolded the
    // missing folder changed what the walk sees, so re-walk now — callers
    // resolve the new row immediately — and forward the concrete targets
    // through the refresh notification so clients get the folder delta. An
    // open of an existing folder keeps warm caches: warm tree reads must not
    // rescan.
    if (before === undefined || !(await this.exists(folderPath))) {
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
    this.statusGeneration++;
    this.statusPathGenerations.clear();
    this.statusGenerationHolders.clear();
    this.statusCache.clear();
    this.statusProbeInFlight.clear();
    this.requestedStatusInFlight.clear();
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
    const evicted = [...new Set(paths)];
    if (evicted.length === 0) {
      return;
    }
    for (const path of evicted) {
      const generation = (this.statusPathGenerations.get(path) ?? 0) + 1;
      this.statusPathGenerations.set(path, generation);
      this.statusCache.delete(path);
      // Let a new caller start a fresh probe immediately. The old promise
      // still settles, but its generation cannot write into the cache.
      const oldPromises: Array<Promise<unknown>> = [];
      const oldProbe = this.statusProbeInFlight.get(path);
      if (oldProbe) {
        oldPromises.push(oldProbe);
      }
      const oldRequest = this.requestedStatusInFlight.get(path);
      if (oldRequest) {
        oldPromises.push(oldRequest);
      }
      this.statusProbeInFlight.delete(path);
      this.requestedStatusInFlight.delete(path);
      if (oldPromises.length === 0) {
        this.retireStatusPathGeneration(path, generation);
      } else {
        void Promise.all(oldPromises.map((promise) => promise.catch(() => undefined))).then(() => this.retireStatusPathGeneration(path, generation));
      }
    }
  }

  /** Replace scan roots atomically, invalidate discovery, and emit folder deltas. */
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

  /** Replace extension-owned sources atomically, invalidate discovery, and emit folder deltas. Core sources remain registered. */
  async replaceUserSources(sources: ReadonlyArray<FolderSource>): Promise<void> {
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
  registerSource(source: FolderSource): void {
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

  /** Fresh discovery: scan the folder model, merge source contributions, mark vanished paths. */
  private async discoverAndStamp(): Promise<ListingStamp> {
    const generation = this.walkGeneration;
    const sources = [...this.sources, ...this.userSources];
    const byPath = new Map<string, RepoInfo>();
    const scanned = await scanFolderModel({
      roots: this._roots,
      onWarning: (warning) => console.warn(`[repo-index] scan warning at ${warning.path}`, warning.error),
    });
    // Post-detection exclusion: the walk sees every entry; the assembled
    // listing/tree drops the excluded identities (e.g. the manager root).
    const tree = pruneExcludedEntries(scanned, this.excludedEntryPaths);
    for (const entry of collectCodeEntries(tree)) {
      byPath.set(entry.path, { path: entry.path, name: entry.name, branch: null, dirty: false, ahead: 0, behind: 0 });
    }

    const sourceHubs: Array<HubSourceEntry> = [];
    const personaSources: Array<PersonaSourceEntry> = [];
    const seenHubPaths = new Set<string>();
    for (const source of sources) {
      let contributed: Array<SourceEntry>;
      try {
        contributed = await source.list();
      } catch (error) {
        console.warn(`[repo-index] source "${source.id}" failed; skipping its entries`, error);
        continue;
      }
      for (const raw of contributed) {
        // Post-detection exclusion holds for source contributions too: an
        // excluded identity is never surfaced, however it is listed.
        if (this.excludedEntryPaths.has(raw.path)) {
          continue;
        }
        // Tolerate ergonomic modules that return bare repo shapes without a kind.
        let entry: SourceEntry;
        if ('kind' in raw && raw.kind === 'hub') {
          entry = raw;
        } else {
          const repo = raw;
          const { kind: _kind, ...repoFields } = repo;
          entry = { kind: 'repo', ...repoFields };
        }
        if (entry.kind === 'hub') {
          if (!seenHubPaths.has(entry.path)) {
            seenHubPaths.add(entry.path);
            sourceHubs.push(entry);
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
        const classification = await classifyFolder(nodeFolderFs, entry.path);
        if (classification.nature === 'persona') {
          // Not a repo — but a folder of interest: keep it for the folder view.
          personaSources.push({ path: entry.path, persona: classification.persona ?? { name: entry.name }, tags: entry.tags });
          continue;
        }
        byPath.set(entry.path, entry);
      }
    }
    const entries: Array<RepoInfo> = [];
    for (const repo of byPath.values()) {
      entries.push(await this.markMissing(repo));
    }
    const stamp: ListingStamp = { entries, tree, at: this.now() };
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
    const existing = this.statusProbeInFlight.get(path);
    if (existing) {
      return existing;
    }
    const generation = this.statusToken(path);
    const probe = this.runGitProbe(path, generation).finally(() => {
      if (this.statusProbeInFlight.get(path) === probe) {
        this.statusProbeInFlight.delete(path);
      }
      this.retireStatusPathGeneration(path);
    });
    this.statusProbeInFlight.set(path, probe);
    return probe;
  }

  private async runGitProbe(path: string, generation: string): Promise<RepoStatus> {
    await this.acquireGitProbeSlot();
    try {
      const status = await this.readStatus(path);
      const entry: RepoStatus = { ...status, at: this.now() };
      if (this.statusToken(path) === generation) {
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

  private statusToken(path: string): string {
    return `${this.statusGeneration}:${this.statusPathGenerations.get(path) ?? 0}`;
  }

  private retireStatusPathGeneration(path: string, expectedGeneration?: number): void {
    const generation = this.statusPathGenerations.get(path);
    if (generation === undefined || (expectedGeneration !== undefined && generation !== expectedGeneration)) {
      return;
    }
    if (!this.statusProbeInFlight.has(path) && !this.requestedStatusInFlight.has(path) && !this.statusGenerationHolders.has(path)) {
      this.statusPathGenerations.delete(path);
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
