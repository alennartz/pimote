// WorkspaceStore — manages workspace and session listing
import type {
  ListWorkspacesCommand,
  ListWorkspacesResponseData,
  WorkspaceInfo,
  WorkspacesChangedEvent,
  PimoteEvent,
  SessionInfo,
  SessionStateChangedEvent,
  SessionDeletedEvent,
  SessionRenamedEvent,
  SessionArchivedEvent,
} from '@pimote/shared';
import { connection } from './connection.svelte.js';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { getHideMissing, getShowArchived, setHideMissing, setShowArchived } from './persistence.js';
import { sessionRegistry } from './session-registry.svelte.js';
import { isWorkspaceInfo, isObject, isSessionInfo } from '../wire-guards.js';

function isRemoteManager(item: unknown): boolean {
  return (
    isObject(item) &&
    'id' in item &&
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    'name' in item &&
    typeof item.name === 'string' &&
    'managerRoot' in item &&
    typeof item.managerRoot === 'string' &&
    item.managerRoot.length > 0
  );
}

function isListWorkspacesData(data: unknown): data is ListWorkspacesResponseData {
  return (
    isObject(data) &&
    'epoch' in data &&
    typeof data.epoch === 'number' &&
    'workspaces' in data &&
    Array.isArray(data.workspaces) &&
    data.workspaces.every(isWorkspaceInfo) &&
    'roots' in data &&
    Array.isArray(data.roots) &&
    data.roots.every((root) => typeof root === 'string') &&
    'managerRoot' in data &&
    typeof data.managerRoot === 'string' &&
    (!('remoteManagers' in data) || (Array.isArray(data.remoteManagers) && data.remoteManagers.every(isRemoteManager))) &&
    'total' in data &&
    typeof data.total === 'number' &&
    'orderToken' in data &&
    typeof data.orderToken === 'string' &&
    'more' in data &&
    typeof data.more === 'boolean'
  );
}

function isDisbandHubData(data: unknown): data is { removedWorktreePaths: Array<string> } {
  return isObject(data) && 'removedWorktreePaths' in data && Array.isArray(data.removedWorktreePaths) && data.removedWorktreePaths.every((path) => typeof path === 'string');
}

function isSessionListData(data: unknown): data is { sessions: Array<SessionInfo> } {
  return isObject(data) && 'sessions' in data && Array.isArray(data.sessions) && data.sessions.every(isSessionInfo);
}

interface OpenSessionActivity {
  readonly workspacePath: string;
  readonly modified: string | null;
}

interface InFlightSessionLoad {
  includeArchived: boolean;
  requestId: number;
  promise: Promise<void>;
}

interface WorkspaceWindowContext {
  readonly generation: number;
  readonly offset: number;
  readonly query: string;
  readonly includeArchived: boolean;
  readonly orderToken?: string;
  readonly repin: boolean;
}

function mergeWorkspaceRows(current: ReadonlyArray<WorkspaceInfo>, changed: ReadonlyArray<WorkspaceInfo>, removedPaths: ReadonlyArray<string> = []): Array<WorkspaceInfo> {
  const removed = new Set(removedPaths);
  // Local projection only. The store owns the resulting reactive cache.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local pure projection, not reactive state
  const rows = new Map<string, WorkspaceInfo>();
  for (const row of current) {
    if (!removed.has(row.path)) {
      rows.set(row.path, row);
    }
  }
  for (const row of changed) {
    if (!removed.has(row.path)) {
      rows.set(row.path, row);
    }
  }
  return [...rows.values()];
}

function toTimestamp(value: string): number {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

interface SortedSessions {
  readonly sorted: Array<SessionInfo>;
  readonly maxModified: number;
}

function sortSessionsByRecency(sessions: ReadonlyArray<SessionInfo>): SortedSessions {
  if (sessions.length === 0) {
    return { sorted: [], maxModified: 0 };
  }
  const keyed = sessions.map((session) => ({
    session,
    modified: toTimestamp(session.modified),
    created: toTimestamp(session.created),
  }));
  keyed.sort((a, b) => b.modified - a.modified || b.created - a.created || a.session.id.localeCompare(b.session.id));
  return {
    sorted: keyed.map((entry) => entry.session),
    maxModified: keyed[0].modified,
  };
}

export class WorkspaceStore {
  constructor(private readonly readOpenSessionActivity: () => ReadonlyArray<OpenSessionActivity> = () => []) {}

  workspaces: Array<WorkspaceInfo> = $state([]);
  /** Canonical workspace objects by the workspace's own path — the in-memory
   *  workspace model. Every wire row (list windows, workspaces_changed deltas,
   *  session payloads) collapses onto one object per path, so holders such
   *  as open sessions keep a stable pointer and see metadata updates. */
  private workspaceByKey = $state(new SvelteMap<string, WorkspaceInfo>());
  roots: Array<string> = $state([]);
  sessions = $state(new SvelteMap<string, Array<SessionInfo>>());
  loading: boolean = $state(false);
  showArchived: boolean = $state(getShowArchived());
  hideMissing: boolean = $state(getHideMissing());
  /** Server match count, independent of the accumulating cache size. */
  total: number = $state(0);
  more: boolean = $state(false);
  private loadedForCurrentConnection = false;
  private orderToken: string | undefined;
  private nextOffset = 0;
  /** Paths served in the current window scan — the fetched prefix the next
   *  offset continues into. */
  private fetchedPrefix = new Set<string>(); // eslint-disable-line svelte/prefer-svelte-reactivity -- pagination bookkeeping, not reactive UI state
  private activeQuery: string = $state('');
  private queryMatchPaths = new SvelteSet<string>();
  private querySessionMatches = new SvelteMap<string, ReadonlySet<string> | undefined>();
  /** Cached max `Date.parse(session.modified)` per immutable session-list array
   *  so `visibleWorkspaces` avoids re-parsing timestamps across every workspace. */
  private readonly maxSessionTimestampByList = new WeakMap<ReadonlyArray<SessionInfo>, number>();
  private requestGeneration = 0;
  private workspaceWindowInFlight: { context: WorkspaceWindowContext; promise: Promise<void> } | null = null;
  /** A window the epoch guard discarded: re-issued once the in-flight slot
   *  frees, so a delta that raced the response cannot stall the view. A
   *  sustained delta storm must not turn recovery into an unbounded request
   *  loop, so consecutive retries are capped and reset on every accepted
   *  window. */
  private staleWindowRetry: WorkspaceWindowContext | null = null;
  private staleRetryBudget = 5;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private searchWaiters: Array<() => void> = [];
  private candidateSearchTimer: ReturnType<typeof setTimeout> | null = null;
  private candidateSearchGeneration = 0;
  private sessionLoadsInFlight: Map<string, InFlightSessionLoad> = new Map(); // eslint-disable-line svelte/prefer-svelte-reactivity -- in-flight request registry, not reactive UI state
  private nextSessionRequestId = 0;
  /** Newest wire epoch seen. Older response computations cannot overwrite deltas. */
  private workspacesEpoch = 0;
  /** Per-workspace count of structural session changes (deletes, archive-filter
   *  transitions). A listing taken before the bump is superseded by events and
   *  must be discarded and refetched, never applied. */
  private sessionStructuralEpoch: Map<string, number> = new Map(); // eslint-disable-line svelte/prefer-svelte-reactivity -- staleness bookkeeping, not reactive UI state
  /** Per-workspace ids whose local entries were mutated by session_state_changed /
   *  session_renamed while a listing was in flight. A fresh listing must merge
   *  these event updates in instead of replacing them wholesale. */
  private touchedSessions: Map<string, Set<string>> = new Map(); // eslint-disable-line svelte/prefer-svelte-reactivity -- staleness bookkeeping, not reactive UI state

  private maxSessionTimestamp(sessions: ReadonlyArray<SessionInfo>): number {
    const cached = this.maxSessionTimestampByList.get(sessions);
    if (cached !== undefined) {
      return cached;
    }
    let max = 0;
    for (const session of sessions) {
      const stamp = toTimestamp(session.modified);
      if (stamp > max) {
        max = stamp;
      }
    }
    this.maxSessionTimestampByList.set(sessions, max);
    return max;
  }

  private setWorkspaceSessions(workspacePath: string, sessions: Array<SessionInfo>, maxModified?: number): void {
    if (maxModified !== undefined) {
      this.maxSessionTimestampByList.set(sessions, maxModified);
    }
    this.sessions.set(workspacePath, sessions);
  }

  private isVisible(row: WorkspaceInfo): boolean {
    return (this.showArchived || !row.archived) && (!this.hideMissing || !row.missing);
  }

  /**
   * Workspaces with tree filters applied, favorites first. Within each
   * tier, most recent activity — live sessions first, then the row's carried
   * `lastActivity` (the ordering fact the pinned order sorts on), then loaded
   * session lists — name as tiebreak. Mirrors the server's pinned order from
   * row data alone, so rows rank correctly before lazy session lists load.
   * Cached: recomputes once per dependency change, not per read.
   */
  readonly visibleWorkspaces = $derived.by(() => {
    if (this.activeQuery) {
      // Search ranks before pagination. Keep that order rather than moving
      // favorites and live rows ahead of a matching workspace name.
      const matches: Array<WorkspaceInfo> = [];
      for (const path of this.queryMatchPaths) {
        const row = this.workspaceByKey.get(path);
        if (row && this.isVisible(row)) {
          matches.push(row);
        }
      }
      return matches;
    }
    const list = this.workspaces.filter((workspace) => this.isVisible(workspace));
    const openActivityByWorkspace = new Map<string, number>(); // eslint-disable-line svelte/prefer-svelte-reactivity -- local pure projection, not reactive state
    for (const session of this.readOpenSessionActivity()) {
      const stamp = session.modified ? toTimestamp(session.modified) : Number.MAX_SAFE_INTEGER;
      const prev = openActivityByWorkspace.get(session.workspacePath);
      if (prev === undefined || stamp > prev) {
        openActivityByWorkspace.set(session.workspacePath, stamp);
      }
    }
    const recencyByPath = new Map<string, number>(); // eslint-disable-line svelte/prefer-svelte-reactivity -- local pure projection, not reactive state
    for (const workspace of list) {
      if (workspace.activeSessionCount > 0) {
        recencyByPath.set(workspace.path, Number.MAX_SAFE_INTEGER);
        continue;
      }
      const sessions = this.sessions.get(workspace.path);
      const loaded = sessions ? this.maxSessionTimestamp(sessions) : 0;
      const carried = workspace.lastActivity ?? 0;
      const openStamp = openActivityByWorkspace.get(workspace.path) ?? 0;
      recencyByPath.set(workspace.path, Math.max(loaded, carried, openStamp));
    }
    return [...list].sort(
      (a, b) => Number(b.favorite === true) - Number(a.favorite === true) || (recencyByPath.get(b.path) ?? 0) - (recencyByPath.get(a.path) ?? 0) || a.name.localeCompare(b.name),
    );
  });

  /** Active server query, for views that remount with a cleared toolbar. */
  get query(): string {
    return this.activeQuery;
  }

  /** Fetch one initial window per connection, then serve the warm cache. */
  async ensureLoaded(): Promise<void> {
    if (this.loadedForCurrentConnection) {
      return;
    }
    await this.fetchWorkspaceWindow(0);
  }

  /** Continue the filtered pin. Offset tracks response rows, not unique cache rows. */
  async fetchNextWindow(): Promise<void> {
    if (this.searchTimer !== null) {
      return;
    }
    if (!this.loadedForCurrentConnection) {
      return this.ensureLoaded();
    }
    if (!this.more) {
      return;
    }
    await this.fetchWorkspaceWindow(this.nextOffset);
  }

  /**
   * The view nears the fetched frontier — the display position where the next
   * window's rows insert — so the scan must continue. The display tail is not
   * the trigger: rows merged from search or deltas can sit below unfetched
   * territory, and continuation rows land at their sorted positions, which can
   * lie behind the view. Triggering at the frontier keeps merged rows ahead of
   * a scrolling view, so no row silently skips between two frames.
   */
  shouldFetchNextWindow(lastVisibleIndex: number): boolean {
    return this.more && lastVisibleIndex >= this.frontierIndex - 10;
  }

  /** Display rows belonging to the fetched prefix — where unfetched rows insert. */
  private get frontierIndex(): number {
    let count = 0;
    for (const row of this.workspaces) {
      if (this.isVisible(row) && (!this.activeQuery || this.queryMatchPaths.has(row.path)) && this.fetchedPrefix.has(row.path)) {
        count++;
      }
    }
    return count;
  }

  /** Coalesce callers into one server query without discarding accumulated rows. */
  search(query: string): Promise<void> {
    this.activeQuery = query.trim();
    this.requestGeneration++;
    this.queryMatchPaths.clear();
    this.querySessionMatches.clear();
    this.nextOffset = 0;
    this.fetchedPrefix.clear();
    this.more = false;
    this.staleRetryBudget = 5;
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
    }
    const promise = new Promise<void>((resolve) => {
      this.searchWaiters.push(resolve);
    });
    const generation = this.requestGeneration;
    this.searchTimer = setTimeout(() => void this.fetchSearchWindow(generation), 250);
    return promise;
  }

  private async fetchSearchWindow(generation: number): Promise<void> {
    this.searchTimer = null;
    const waiters = this.searchWaiters;
    this.searchWaiters = [];
    try {
      if (generation === this.requestGeneration) {
        await this.fetchWorkspaceWindow(0);
      }
    } finally {
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  /**
   * Picker-scoped candidate search: the same server-authoritative two-tier
   * `list_workspaces` query the homepage search runs, debounced and coalesced,
   * but isolated from the window cache and the homepage filter state — a
   * modal picker can never disturb the list behind it, and every discovered
   * workspace is reachable regardless of the fetched window. Superseded calls
   * resolve empty.
   */
  searchCandidates(query: string): Promise<Array<WorkspaceInfo>> {
    const trimmed = query.trim();
    const generation = ++this.candidateSearchGeneration;
    if (this.candidateSearchTimer !== null) {
      clearTimeout(this.candidateSearchTimer);
    }
    return new Promise((resolve) => {
      this.candidateSearchTimer = setTimeout(() => {
        this.candidateSearchTimer = null;
        void this.fetchCandidates(trimmed, generation).then(resolve);
      }, 250);
    });
  }

  private async fetchCandidates(query: string, generation: number): Promise<Array<WorkspaceInfo>> {
    if (query === '') {
      return [];
    }
    const rows: Array<WorkspaceInfo> = [];
    let offset = 0;
    let orderToken: string | undefined;
    try {
      for (;;) {
        // Archived rows count as discovered: a picker finds any workspace, and
        // the caller's eligibility filter keeps the final say.
        const command: ListWorkspacesCommand = { type: 'list_workspaces', query, includeArchived: true, limit: 200, offset };
        if (orderToken) {
          command.orderToken = orderToken;
        }
        const response = await connection.send(command);
        if (generation !== this.candidateSearchGeneration || !response.success || !response.data) {
          return [];
        }
        if (!isListWorkspacesData(response.data)) {
          return rows;
        }
        const data = response.data;
        // Rows collapse onto the shared workspace objects only — the window cache
        // and the homepage filter state stay untouched.
        rows.push(...data.workspaces.map((row) => this.upsertWorkspace(row)));
        // Every match, not just one window: a picker must offer any workspace the
        // server lists, so follow the order token until the filtered order is
        // exhausted.
        if (!data.more || data.workspaces.length === 0) {
          return rows;
        }
        orderToken = data.orderToken;
        offset += data.workspaces.length;
      }
    } catch (error) {
      console.error('[WorkspaceStore] Failed to search candidates:', error);
      return rows;
    }
  }

  /** A launcher hit may be outside Home's fetched prefix. Merge that row into
   * the directory without changing the current query, pin or paging offsets. */
  async ensureListed(path: string): Promise<WorkspaceInfo | undefined> {
    await this.ensureLoaded();
    const listed = this.workspaces.find((row) => row.path === path);
    if (listed) {
      return listed;
    }
    const results = await this.fetchCandidates(path, this.candidateSearchGeneration);
    const match = results.find((row) => row.path === path);
    if (match) {
      this.workspaces = mergeWorkspaceRows(this.workspaces, [match]);
    }
    return match;
  }

  /** Collapsed search hits preview only the matching conversations. */
  matchingSessions(workspacePath: string): Array<SessionInfo> {
    if (!this.activeQuery) {
      return [];
    }
    const rows = this.visibleSessions(workspacePath);
    if (this.querySessionMatches.get(workspacePath)) {
      return rows;
    }
    const query = this.activeQuery.toLowerCase();
    return rows.filter((s) => s.name?.toLowerCase().includes(query) || s.firstMessage?.toLowerCase().includes(query));
  }

  /** Workspace-tier matches are unrestricted. Session-tier matches use server ids. */
  visibleSessions(workspacePath: string): Array<SessionInfo> {
    const sessions = this.sessions.get(workspacePath) ?? [];
    const ids = this.activeQuery ? this.querySessionMatches.get(workspacePath) : undefined;
    return ids ? sessions.filter((session) => ids.has(session.id)) : sessions;
  }

  /** Retain useful rows, but never adopt a response from the closed connection. */
  invalidateConnection(): void {
    this.loadedForCurrentConnection = false;
    connection.remoteManagers = [];
    this.requestGeneration++;
    this.orderToken = undefined;
    this.nextOffset = 0;
    this.fetchedPrefix.clear();
    this.more = false;
    this.workspacesEpoch = 0;
    this.workspaceWindowInFlight = null;
    this.staleWindowRetry = null;
    this.loading = false;
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
    }
    this.searchTimer = null;
    for (const resolve of this.searchWaiters) {
      resolve();
    }
    this.searchWaiters = [];
    if (this.candidateSearchTimer !== null) {
      clearTimeout(this.candidateSearchTimer);
    }
    this.candidateSearchTimer = null;
    this.candidateSearchGeneration++;
  }

  /** Only an explicit refresh replaces an established connection pin. */
  async loadWorkspaces(): Promise<void> {
    const existing = this.workspaceWindowInFlight;
    if (existing?.context.generation === this.requestGeneration && existing.context.offset === 0 && (existing.context.repin || !this.loadedForCurrentConnection)) {
      return existing.promise;
    }
    this.requestGeneration++;
    await this.fetchWorkspaceWindow(0, this.loadedForCurrentConnection);
  }

  private fetchWorkspaceWindow(offset: number, repin = false): Promise<void> {
    const existing = this.workspaceWindowInFlight;
    if (existing?.context.generation === this.requestGeneration) {
      return existing.promise;
    }
    const context: WorkspaceWindowContext = {
      generation: this.requestGeneration,
      offset,
      query: this.activeQuery,
      includeArchived: this.showArchived,
      orderToken: this.orderToken,
      repin,
    };
    if (this.workspaces.length === 0) {
      this.loading = true;
    }
    const promise = this.requestWorkspaceWindow(context).finally(() => {
      if (this.workspaceWindowInFlight?.context === context) {
        this.workspaceWindowInFlight = null;
        this.loading = false;
        if (this.staleWindowRetry === context) {
          // Re-issue the discarded window right after the slot frees: its
          // rows were out-aged by a delta, but the view must not stall on
          // them. The scan position is re-read at retry time — a delta that
          // restarted the scan in the meantime is honored. The generation
          // guard drops the retry once newer requests (a new query, a
          // refresh, a reconnect) supersede it.
          this.staleWindowRetry = null;
          const generation = context.generation;
          queueMicrotask(() => {
            if (generation !== this.requestGeneration) {
              return;
            }
            // Offset-0 windows (archive toggle, refresh, search) retry at
            // their own offset — the replace/merge and filter semantics hang
            // on it. Continuation windows follow the current scan position:
            // a delta may have restarted the scan since the request went out.
            void this.fetchWorkspaceWindow(context.offset === 0 ? 0 : this.nextOffset, context.repin);
          });
        }
      }
    });
    this.workspaceWindowInFlight = { context, promise };
    return promise;
  }

  private async requestWorkspaceWindow(context: WorkspaceWindowContext): Promise<void> {
    try {
      const command: ListWorkspacesCommand = { type: 'list_workspaces', offset: context.offset, query: context.query, includeArchived: context.includeArchived };
      if (context.orderToken) {
        command.orderToken = context.orderToken;
      }
      if (context.repin) {
        command.repin = true;
      }
      const response = await connection.send(command);
      if (context.generation !== this.requestGeneration || !response.success || !response.data) {
        return;
      }
      if (!isListWorkspacesData(response.data)) {
        return;
      }
      const data = response.data;
      if (data.epoch < this.workspacesEpoch) {
        // The delta that out-aged this response moved rows; discard its data
        // and re-request the same window for a current computation.
        if (this.staleRetryBudget > 0) {
          this.staleRetryBudget -= 1;
          this.staleWindowRetry = context;
        }
        return;
      }
      this.staleRetryBudget = 5;
      this.applyWorkspaceWindow(context, data);
    } catch (error) {
      console.error('[WorkspaceStore] Failed to load workspaces:', error);
    }
  }

  /** One mutation point adopts accepted window data and continuation state. */
  private applyWorkspaceWindow(context: WorkspaceWindowContext, data: ListWorkspacesResponseData): void {
    // A transparent re-pin serves this window under a different order than
    // the one its offset counts into. Restart the scan at 0 under the adopted
    // token: path-keyed merging makes re-sent rows duplicate-safe and no row
    // can be skipped. (Named follow-up if refetch churn shows up: offset
    // correction instead of restart.)
    const orderReplaced = context.offset > 0 && context.orderToken !== undefined && data.orderToken !== context.orderToken;
    // A continuation window reporting a smaller match count than the previous
    // response observes a filtered-order shrink the delta channel never
    // reported (a session edit dropping a session-tier match). The window may
    // already have skipped a shifted row; restarting at 0 refetches it.
    // Accepted residual: a shrink and a growth netting zero between two
    // windows stay masked — the keyset/offset-correction follow-up kills this
    // bug class for good.
    const orderShrunk = context.offset > 0 && data.total < this.total;
    const restart = orderReplaced || orderShrunk;
    // Canonicalize before merging: window rows collapse onto the shared
    // workspace objects so list rows and session pointers stay one object.
    const rows = data.workspaces.map((row) => this.upsertWorkspace(row));
    // An explicit refresh or a fresh connection load is authoritative for the
    // unfiltered view: replace the cache so rows deleted while deltas were
    // lost cannot survive a manual refresh or a reconnect. Continuation
    // windows, query windows, and filter toggles of an established cache keep
    // merging into the accumulated rows.
    if (context.offset === 0 && !context.query && (context.repin || !this.loadedForCurrentConnection)) {
      this.workspaces = [...rows];
    } else {
      this.workspaces = mergeWorkspaceRows(this.workspaces, rows);
    }
    this.roots = data.roots ?? [];
    connection.managerRoot = data.managerRoot || null;
    const managers = data.remoteManagers ?? [];
    const current = connection.remoteManagers;
    if (
      current?.length !== managers.length ||
      managers.some(({ id, name, managerRoot }, i) => current[i].id !== id || current[i].name !== name || current[i].managerRoot !== managerRoot)
    ) {
      connection.remoteManagers = managers;
    }
    this.orderToken = data.orderToken;
    this.nextOffset = restart ? 0 : context.offset + rows.length;
    this.total = data.total;
    this.more = restart ? true : data.more;
    if (context.offset === 0 || restart) {
      this.fetchedPrefix.clear();
    }
    for (const row of rows) {
      this.fetchedPrefix.add(row.path);
    }
    this.loadedForCurrentConnection = true;
    if (context.offset === 0) {
      this.queryMatchPaths.clear();
      this.querySessionMatches.clear();
    }
    if (context.query) {
      for (const row of rows) {
        this.queryMatchPaths.add(row.path);
        // eslint-disable-next-line svelte/prefer-svelte-reactivity -- immutable per-workspace id set, replaced wholesale
        this.querySessionMatches.set(row.path, row.matchedSessionIds ? new Set(row.matchedSessionIds) : undefined);
      }
    }
  }

  /**
   * Thin hub-membership wrappers (plan: 0.15-2 dashboard workspace UX): one
   * wire command per mutation, keyed by hub path and member path.
   * Reject unsuccessful responses with the server's user-presentable error.
   */
  async addHubMember(hubPath: string, memberPath: string): Promise<void> {
    const response = await connection.send({ type: 'add_hub_member', hubPath, memberPath });
    if (!response.success) {
      throw new Error(response.error ?? 'Failed to add hub member');
    }
  }

  async removeHubMember(hubPath: string, memberPath: string): Promise<void> {
    const response = await connection.send({ type: 'remove_hub_member', hubPath, memberPath });
    if (!response.success) {
      throw new Error(response.error ?? 'Failed to remove hub member');
    }
  }

  /** Remove every nested worktree and delete a worktree hub. The server's
   *  guard errors surface verbatim; the row drops through the
   *  `workspaces_changed` removal broadcast. */
  async disbandHub(hubPath: string): Promise<{ removedWorktreePaths: Array<string> }> {
    const response = await connection.send({ type: 'disband_hub', hubPath });
    if (!response.success) {
      throw new Error(response.error ?? 'Failed to disband hub');
    }
    return isDisbandHubData(response.data) ? response.data : { removedWorktreePaths: [] };
  }

  /** Collapse a wire workspace row onto the canonical object for its path:
   *  get-or-create, then field-merge so every view of the workspace (list rows,
   *  session pointers) observes the update through the same object. */
  upsertWorkspace(row: WorkspaceInfo): WorkspaceInfo {
    const existing = this.workspaceByKey.get(row.path);
    if (existing) {
      // A canonical row without the hub fact ends hubhood: a workspace that
      // stopped being a worktree hub must not keep a stale disband action.
      if (row.hub === undefined && existing.hub !== undefined) {
        delete existing.hub;
      }
      Object.assign(existing, row);
      return existing;
    }
    const workspace = $state(row);
    this.workspaceByKey.set(row.path, workspace);
    return workspace;
  }

  /** Delta application driven by the server's workspaces_changed broadcast:
   *  merge `changed` rows by canonical path (rows sorting past the fetched
   *  frontier sit in cache and appear when scrolled to) and drop
   *  `removedPaths` from the cache. Bumps the staleness guard so any list
   *  response taken before this event is discarded. */
  applyWorkspacesChanged(event: WorkspacesChangedEvent): void {
    if (event.epoch < this.workspacesEpoch) {
      return;
    }
    this.workspacesEpoch = event.epoch;
    if (event.remoteManagersChanged) {
      connection.remoteManagers = [];
      void this.fetchWorkspaceWindow(0);
    }
    // A delta that shrinks the filtered order inside the fetched prefix moves
    // rows up across the scan frontier — continuing the offsets would skip
    // them, so restart the scan at 0 (merging keeps the re-send duplicate-safe).
    // Removals at or past the frontier skip nothing; additions arrive at the
    // pin tail. Under an active query any touched fetched row may have left
    // the match set. A completed scan has nothing left to skip.
    const shrank =
      event.removedPaths.some((path) => this.fetchedPrefix.has(path)) ||
      event.changed.some((row) => this.fetchedPrefix.has(row.path) && ((row.archived && !this.showArchived) || this.activeQuery !== ''));
    if (shrank) {
      this.restartScan();
    }
    const changed = event.changed.map((row) => this.upsertWorkspace(row));
    this.workspaces = mergeWorkspaceRows(this.workspaces, changed, event.removedPaths);
    for (const path of event.removedPaths) {
      this.queryMatchPaths.delete(path);
      this.workspaceByKey.delete(path);
      this.querySessionMatches.delete(path);
    }
  }

  applySessionStateChange(event: SessionStateChangedEvent, _myClientId: string): void {
    const workspace = this.workspaceByKey.get(event.workspacePath) ?? this.workspaces.find((f) => f.path === event.workspacePath);
    if (workspace) {
      workspace.activeSessionCount = event.workspaceActiveSessionCount;
    }

    const workspaceSessions = this.sessions.get(event.workspacePath);
    const idx = workspaceSessions?.findIndex((s) => s.id === event.sessionId) ?? -1;
    if (workspaceSessions && idx >= 0) {
      this.touchSession(event.workspacePath, event.sessionId);
      const prevMax = this.maxSessionTimestamp(workspaceSessions);
      this.setWorkspaceSessions(
        event.workspacePath,
        workspaceSessions.map((s, i) =>
          i === idx
            ? {
                ...s,
                liveStatus: event.liveStatus,
                name: event.sessionName ?? s.name,
                firstMessage: event.firstMessage ?? s.firstMessage,
                messageCount: event.messageCount ?? s.messageCount,
              }
            : s,
        ),
        prevMax,
      );
      return;
    }
    if (event.liveStatus === null) {
      return;
    }

    this.touchSession(event.workspacePath, event.sessionId);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString(); // eslint-disable-line svelte/prefer-svelte-reactivity -- one-shot ISO timestamp
    const session: SessionInfo = {
      id: event.sessionId,
      name: event.sessionName ?? '',
      firstMessage: event.firstMessage,
      messageCount: event.messageCount ?? 0,
      created: now,
      modified: now,
      archived: false,
      liveStatus: event.liveStatus,
    };
    if (workspaceSessions) {
      const { sorted, maxModified } = sortSessionsByRecency([...workspaceSessions, session]);
      this.setWorkspaceSessions(event.workspacePath, sorted, maxModified);
    } else {
      this.setWorkspaceSessions(event.workspacePath, [session], nowMs);
    }
  }

  applySessionDeleted(event: SessionDeletedEvent): void {
    this.bumpStructuralEpoch(event.workspacePath);
    this.restartScanOnMatchLoss(event.workspacePath, event.sessionId);
    const workspaceSessions = this.sessions.get(event.workspacePath);
    if (workspaceSessions) {
      const filtered = workspaceSessions.filter((s) => s.id !== event.sessionId);
      this.setWorkspaceSessions(event.workspacePath, filtered, filtered.length === 0 ? 0 : undefined);
    }
  }

  applySessionRenamed(event: SessionRenamedEvent): void {
    // Before the loaded-list guard: a matched session can drive its row's
    // search membership without its session list ever being loaded.
    this.restartScanOnMatchLoss(event.workspacePath, event.sessionId);
    const workspaceSessions = this.sessions.get(event.workspacePath);
    if (!workspaceSessions || !workspaceSessions.some((s) => s.id === event.sessionId)) {
      return;
    }
    this.touchSession(event.workspacePath, event.sessionId);
    const prevMax = this.maxSessionTimestamp(workspaceSessions);
    this.setWorkspaceSessions(
      event.workspacePath,
      workspaceSessions.map((s) => (s.id === event.sessionId ? { ...s, name: event.name } : s)),
      prevMax,
    );
  }

  applySessionArchived(event: SessionArchivedEvent): void {
    this.bumpStructuralEpoch(event.workspacePath);
    // Unarchiving ends the reason for the archived filter — drop it so the
    // revived session shows in the normal list. setShowArchived reloads every
    // loaded session list against the new filter.
    if (!event.archived && this.showArchived) {
      this.setShowArchived(false);
    }
    if (this.sessions.has(event.workspacePath)) {
      // Any same-filter request already in flight predates the archive-filter
      // transition; its structural epoch is stale, so its result gets discarded
      // and a fresh request follows (single-flight reuse alone would serve the
      // pre-archive listing here).
      void this.loadSessions(event.workspacePath);
    }
  }

  /** A delete/rename can strip the query text that made this session a
   *  session-tier match, taking its row out of the server's filtered order —
   *  without any workspaces_changed delta. Conservative: a rename restarts even
   *  when the new text still matches (duplicate-safe), and only sole matched
   *  sessions of fetched rows trigger — unrelated session churn never refetches
   *  scans. Accepted residual: a match leaving and another entering between
   *  two windows net to an unchanged total — the keyset/offset-correction
   *  follow-up kills that class for good. */
  private restartScanOnMatchLoss(workspacePath: string, sessionId: string): void {
    if (!this.activeQuery || !this.fetchedPrefix.has(workspacePath)) {
      return;
    }
    const matched = this.querySessionMatches.get(workspacePath);
    // Workspace-tier matches are unrestricted; only a sole session-tier match
    // can take its row out of the filtered order.
    if (!matched || matched.size !== 1 || !matched.has(sessionId)) {
      return;
    }
    this.restartScan();
  }

  /** Restart the window scan at 0 when a shrink moved rows across the scan
   *  frontier mid-scan. Merging keeps the re-send duplicate-safe; a completed
   *  scan has nothing left to skip. */
  private restartScan(): void {
    if (!this.more) {
      return;
    }
    this.nextOffset = 0;
    this.fetchedPrefix.clear();
  }

  /** Record an event-mutated session id so an in-flight listing merges it in. */
  private touchSession(workspacePath: string, sessionId: string): void {
    let touched = this.touchedSessions.get(workspacePath);
    if (!touched) {
      touched = new Set(); // eslint-disable-line svelte/prefer-svelte-reactivity -- staleness bookkeeping, not reactive UI state
      this.touchedSessions.set(workspacePath, touched);
    }
    touched.add(sessionId);
  }

  private bumpStructuralEpoch(workspacePath: string): void {
    this.sessionStructuralEpoch.set(workspacePath, (this.sessionStructuralEpoch.get(workspacePath) ?? 0) + 1);
  }

  /** Apply a listing response, reconciling event updates seen while it was in
   *  flight: event-touched entries win over their listing rows (and survive
   *  their absence from the listing while still live). With nothing touched
   *  this is a plain replace + sort. */
  private applySessionListing(workspacePath: string, listing: Array<SessionInfo>): void {
    const touched = this.touchedSessions.get(workspacePath);
    let rows = listing;
    if (touched && touched.size > 0) {
      const local = this.sessions.get(workspacePath) ?? [];
      rows = listing.map((row) => {
        const localEntry = touched.has(row.id) ? local.find((s) => s.id === row.id) : undefined;
        // Open-set membership comes only from listings, not live slot events.
        return localEntry ? { ...row, ...localEntry, openUsers: row.openUsers } : row;
      });
      for (const id of touched) {
        if (rows.some((r) => r.id === id)) {
          continue;
        }
        const localEntry = local.find((s) => s.id === id);
        // Mirrors the reducer's add rule: only live entries get reinstated.
        if (localEntry && localEntry.liveStatus !== null) {
          rows = [...rows, localEntry];
        }
      }
    }
    const { sorted, maxModified } = sortSessionsByRecency(rows);
    this.setWorkspaceSessions(workspacePath, sorted, maxModified);
    this.touchedSessions.delete(workspacePath);
  }

  setHideMissing(hide: boolean): void {
    this.hideMissing = hide;
    setHideMissing(hide);
  }

  setShowArchived(show: boolean): void {
    this.showArchived = show;
    setShowArchived(show);
    void Promise.all([...this.sessions.keys()].map((path) => this.loadSessions(path)));
    this.requestGeneration++;
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
      const generation = this.requestGeneration;
      this.searchTimer = setTimeout(() => void this.fetchSearchWindow(generation), 250);
    } else if (this.orderToken) {
      void this.fetchWorkspaceWindow(0);
    }
  }

  /** A profile change can race a listing without a session-state event. */
  refreshSessions(workspacePath: string): Promise<void> {
    this.bumpStructuralEpoch(workspacePath);
    return this.loadSessions(workspacePath);
  }

  async loadSessions(workspacePath: string): Promise<void> {
    const existing = this.sessionLoadsInFlight.get(workspacePath);
    if (existing && existing.includeArchived === this.showArchived) {
      return existing.promise;
    }

    const includeArchived = this.showArchived;
    const requestId = ++this.nextSessionRequestId;
    const structuralEpoch = this.sessionStructuralEpoch.get(workspacePath) ?? 0;
    let stale = false;

    const promise = (async () => {
      try {
        const response = await connection.send({ type: 'list_sessions', workspacePath, includeArchived });
        if (this.sessionLoadsInFlight.get(workspacePath)?.requestId !== requestId) {
          return;
        }
        // A delete or archive-filter transition landed while we were waiting;
        // the listing is superseded by events. Discard and refetch — but only
        // after the in-flight entry is cleared below.
        if ((this.sessionStructuralEpoch.get(workspacePath) ?? 0) !== structuralEpoch) {
          stale = true;
          return;
        }

        if (response.success && response.data && isSessionListData(response.data)) {
          const data = response.data;
          this.applySessionListing(workspacePath, data.sessions);
        }
      } catch (error) {
        console.error('[WorkspaceStore] Failed to load sessions:', error);
      } finally {
        if (this.sessionLoadsInFlight.get(workspacePath)?.requestId === requestId) {
          this.sessionLoadsInFlight.delete(workspacePath);
        }
        if (stale) {
          void this.loadSessions(workspacePath);
        }
      }
    })();

    this.sessionLoadsInFlight.set(workspacePath, { includeArchived, requestId, promise });
    return promise;
  }
}

export const workspaceStore = new WorkspaceStore(() =>
  sessionRegistry.activeSessions.map((session) => ({ workspacePath: session.workspacePath, modified: session.lastBotActivityTimestamp })),
);

// Sessions point at the workspace model's canonical objects — wire WorkspaceInfo
// rows the registry receives (session_opened, session_replaced) collapse onto
// the shared per-path objects, so workspace metadata updates reach session
// pointers. Bound here, not imported by the registry, to keep the module
// graph acyclic (the workspace store already imports the registry).
sessionRegistry.setWorkspaceObjectResolver((row) => workspaceStore.upsertWorkspace(row));

// Route server-side workspace/session events into the store for the lifetime of
// the app. This lives here — not in WorkspaceList's onMount — so the cache stays
// current while the user is inside a session and returning to the dashboard
// needs no refetch.
connection.onEvent((event: PimoteEvent) => {
  if (event.type === 'workspaces_changed') {
    workspaceStore.applyWorkspacesChanged(event);
  } else if (event.type === 'session_state_changed') {
    workspaceStore.applySessionStateChange(event, connection.clientId);
  } else if (event.type === 'session_deleted') {
    workspaceStore.applySessionDeleted(event);
  } else if (event.type === 'session_renamed') {
    workspaceStore.applySessionRenamed(event);
  } else if (event.type === 'session_archived') {
    workspaceStore.applySessionArchived(event);
  }
});

// Losing the socket ends the connection whose data we loaded; the next
// ensureLoaded() refetches against the fresh connection.
connection.onDisconnect(() => {
  workspaceStore.invalidateConnection();
});
