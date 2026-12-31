// WorkspaceStore — manages workspace and conversation listing
import type {
  ListWorkspacesCommand,
  ListWorkspacesResponseData,
  WorkspaceInfo,
  WorkspacesChangedEvent,
  PimoteEvent,
  ConversationInfo,
  ConversationStateChangedEvent,
  ConversationDeletedEvent,
  ConversationRenamedEvent,
  ConversationArchivedEvent,
} from '@pimote/shared';
import { connection } from './connection.svelte.js';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { getHideMissing, getShowArchived, setHideMissing, setShowArchived } from './persistence.js';
import { conversationRegistry } from './conversation-registry.svelte.js';
import { isWorkspaceInfo, isObject, isConversationInfo } from '../wire-guards.js';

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
    typeof data.more === 'boolean' &&
    (!('window' in data) ||
      (isObject(data.window) &&
        'offset' in data.window &&
        typeof data.window.offset === 'number' &&
        Number.isSafeInteger(data.window.offset) &&
        data.window.offset >= 0 &&
        'prefixToken' in data.window &&
        typeof data.window.prefixToken === 'string'))
  );
}

function isDisbandHubData(data: unknown): data is { removedWorktreePaths: Array<string> } {
  return isObject(data) && 'removedWorktreePaths' in data && Array.isArray(data.removedWorktreePaths) && data.removedWorktreePaths.every((path) => typeof path === 'string');
}

function isConversationListData(data: unknown): data is { conversations: Array<ConversationInfo> } {
  return isObject(data) && 'conversations' in data && Array.isArray(data.conversations) && data.conversations.every(isConversationInfo);
}

interface OpenConversationActivity {
  readonly workspacePath: string;
  readonly modified: string | null;
}

interface InFlightConversationLoad {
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
  readonly prefixToken?: string;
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

interface SortedConversations {
  readonly sorted: Array<ConversationInfo>;
  readonly maxModified: number;
}

type ConversationCapabilities = Pick<ConversationInfo, 'harnessId' | 'harnessLabel' | 'features'>;

function mergedCapabilities(conversation: ConversationInfo, update: ConversationCapabilities): ConversationCapabilities {
  return {
    harnessId: update.harnessId ?? conversation.harnessId,
    harnessLabel: update.harnessLabel ?? conversation.harnessLabel,
    features: update.features !== undefined ? [...update.features] : conversation.features,
  };
}

function sortConversationsByRecency(conversations: ReadonlyArray<ConversationInfo>): SortedConversations {
  if (conversations.length === 0) {
    return { sorted: [], maxModified: 0 };
  }
  const keyed = conversations.map((conversation) => ({
    conversation,
    modified: toTimestamp(conversation.modified),
    created: toTimestamp(conversation.created),
  }));
  keyed.sort((a, b) => b.modified - a.modified || b.created - a.created || a.conversation.id.localeCompare(b.conversation.id));
  return {
    sorted: keyed.map((entry) => entry.conversation),
    maxModified: keyed[0].modified,
  };
}

export class WorkspaceStore {
  constructor(private readonly readOpenConversationActivity: () => ReadonlyArray<OpenConversationActivity> = () => []) {}

  workspaces: Array<WorkspaceInfo> = $state([]);
  /** Canonical workspace objects by the workspace's own path — the in-memory
   *  workspace model. Every wire row (list windows, workspaces_changed deltas,
   *  conversation payloads) collapses onto one object per path, so holders such
   *  as open conversations keep a stable pointer and see metadata updates. */
  private workspaceByKey = $state(new SvelteMap<string, WorkspaceInfo>());
  roots: Array<string> = $state([]);
  conversations = $state(new SvelteMap<string, Array<ConversationInfo>>());
  loading: boolean = $state(false);
  showArchived: boolean = $state(getShowArchived());
  hideMissing: boolean = $state(getHideMissing());
  /** Server match count, independent of the accumulating cache size. */
  total: number = $state(0);
  more: boolean = $state(false);
  private loadedForCurrentConnection = false;
  private orderToken: string | undefined;
  private prefixToken: string | undefined;
  private nextOffset = 0;
  /** Paths served in the current window scan — the fetched prefix the next
   *  offset continues into. */
  private fetchedPrefix = new Set<string>(); // eslint-disable-line svelte/prefer-svelte-reactivity -- pagination bookkeeping, not reactive UI state
  private activeQuery: string = $state('');
  private queryMatchPaths = new SvelteSet<string>();
  private queryConversationMatches = new SvelteMap<string, ReadonlySet<string> | undefined>();
  /** Cached max `Date.parse(conversation.modified)` per immutable conversation-list array
   *  so `visibleWorkspaces` avoids re-parsing timestamps across every workspace. */
  private readonly maxConversationTimestampByList = new WeakMap<ReadonlyArray<ConversationInfo>, number>();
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
  private conversationLoadsInFlight: Map<string, InFlightConversationLoad> = new Map(); // eslint-disable-line svelte/prefer-svelte-reactivity -- in-flight request registry, not reactive UI state
  private nextConversationRequestId = 0;
  /** Newest wire epoch seen. Older response computations cannot overwrite deltas. */
  private workspacesEpoch = 0;
  /** Per-workspace count of structural conversation changes (deletes, archive-filter
   *  transitions). A listing taken before the bump is superseded by events and
   *  must be discarded and refetched, never applied. */
  private conversationStructuralEpoch: Map<string, number> = new Map(); // eslint-disable-line svelte/prefer-svelte-reactivity -- staleness bookkeeping, not reactive UI state
  /** Per-workspace ids whose local entries were mutated by conversation_state_changed /
   *  conversation_renamed while a listing was in flight. A fresh listing must merge
   *  these event updates in instead of replacing them wholesale. */
  private touchedConversations: Map<string, Set<string>> = new Map(); // eslint-disable-line svelte/prefer-svelte-reactivity -- staleness bookkeeping, not reactive UI state

  private maxConversationTimestamp(conversations: ReadonlyArray<ConversationInfo>): number {
    const cached = this.maxConversationTimestampByList.get(conversations);
    if (cached !== undefined) {
      return cached;
    }
    let max = 0;
    for (const conversation of conversations) {
      const stamp = toTimestamp(conversation.modified);
      if (stamp > max) {
        max = stamp;
      }
    }
    this.maxConversationTimestampByList.set(conversations, max);
    return max;
  }

  private setWorkspaceConversations(workspacePath: string, conversations: Array<ConversationInfo>, maxModified?: number): void {
    if (maxModified !== undefined) {
      this.maxConversationTimestampByList.set(conversations, maxModified);
    }
    this.conversations.set(workspacePath, conversations);
  }

  private isVisible(row: WorkspaceInfo): boolean {
    return (this.showArchived || !row.archived) && (!this.hideMissing || !row.missing);
  }

  /**
   * Workspaces with tree filters applied, favorites first. Within each
   * tier, most recent activity — live conversations first, then the row's carried
   * `lastActivity` (the ordering fact the pinned order sorts on), then loaded
   * conversation lists — name as tiebreak. Mirrors the server's pinned order from
   * row data alone, so rows rank correctly before lazy conversation lists load.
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
    for (const conversation of this.readOpenConversationActivity()) {
      const stamp = conversation.modified ? toTimestamp(conversation.modified) : Number.MAX_SAFE_INTEGER;
      const prev = openActivityByWorkspace.get(conversation.workspacePath);
      if (prev === undefined || stamp > prev) {
        openActivityByWorkspace.set(conversation.workspacePath, stamp);
      }
    }
    const recencyByPath = new Map<string, number>(); // eslint-disable-line svelte/prefer-svelte-reactivity -- local pure projection, not reactive state
    for (const workspace of list) {
      if (workspace.activeConversationCount > 0) {
        recencyByPath.set(workspace.path, Number.MAX_SAFE_INTEGER);
        continue;
      }
      const conversations = this.conversations.get(workspace.path);
      const loaded = conversations ? this.maxConversationTimestamp(conversations) : 0;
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
    this.queryConversationMatches.clear();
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
  matchingConversations(workspacePath: string): Array<ConversationInfo> {
    if (!this.activeQuery) {
      return [];
    }
    const rows = this.visibleConversations(workspacePath);
    if (this.queryConversationMatches.get(workspacePath)) {
      return rows;
    }
    const query = this.activeQuery.toLowerCase();
    return rows.filter((s) => s.name?.toLowerCase().includes(query) || s.firstMessage?.toLowerCase().includes(query));
  }

  /** Workspace-tier matches are unrestricted. Conversation-tier matches use server ids. */
  visibleConversations(workspacePath: string): Array<ConversationInfo> {
    const conversations = this.conversations.get(workspacePath) ?? [];
    const ids = this.activeQuery ? this.queryConversationMatches.get(workspacePath) : undefined;
    return ids ? conversations.filter((conversation) => ids.has(conversation.id)) : conversations;
  }

  /** Retain useful rows, but never adopt a response from the closed connection. */
  invalidateConnection(): void {
    this.loadedForCurrentConnection = false;
    connection.remoteManagers = [];
    this.requestGeneration++;
    this.orderToken = undefined;
    this.prefixToken = undefined;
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
      prefixToken: offset === 0 ? '' : this.prefixToken,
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
      if (context.prefixToken !== undefined) {
        command.prefixToken = context.prefixToken;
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
    const offset = data.window?.offset ?? context.offset;
    // An older server cannot verify the prefix after replacing its pin.
    const restart = !data.window && offset > 0 && context.orderToken !== undefined && data.orderToken !== context.orderToken;
    // Canonicalize before merging: window rows collapse onto the shared
    // workspace objects so list rows and conversation pointers stay one object.
    const rows = data.workspaces.map((row) => this.upsertWorkspace(row));
    // An explicit refresh or a fresh connection load is authoritative for the
    // unfiltered view: replace the cache so rows deleted while deltas were
    // lost cannot survive a manual refresh or a reconnect. Continuation
    // windows, query windows, and filter toggles of an established cache keep
    // merging into the accumulated rows.
    if (offset === 0 && !context.query && (context.repin || !this.loadedForCurrentConnection)) {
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
    this.prefixToken = data.window?.prefixToken;
    this.nextOffset = restart ? 0 : offset + rows.length;
    this.total = data.total;
    this.more = restart || data.more;
    if (offset === 0 || restart) {
      this.fetchedPrefix.clear();
    }
    for (const row of rows) {
      this.fetchedPrefix.add(row.path);
    }
    this.loadedForCurrentConnection = true;
    if (offset === 0) {
      this.queryMatchPaths.clear();
      this.queryConversationMatches.clear();
    }
    if (context.query) {
      for (const row of rows) {
        this.queryMatchPaths.add(row.path);
        // eslint-disable-next-line svelte/prefer-svelte-reactivity -- immutable per-workspace id set, replaced wholesale
        this.queryConversationMatches.set(row.path, row.matchedConversationIds ? new Set(row.matchedConversationIds) : undefined);
      }
    }
  }

  /**
   * Hub-membership commands share one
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
   *  conversation pointers) observes the update through the same object. */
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
    // Older servers cannot check the prefix on the next request.
    if (
      this.prefixToken === undefined &&
      this.more &&
      (event.removedPaths.some((path) => this.fetchedPrefix.has(path)) ||
        event.changed.some((row) => this.fetchedPrefix.has(row.path) && ((row.archived && !this.showArchived) || this.activeQuery !== '')))
    ) {
      this.nextOffset = 0;
      this.fetchedPrefix.clear();
    }
    const changed = event.changed.map((row) => this.upsertWorkspace(row));
    this.workspaces = mergeWorkspaceRows(this.workspaces, changed, event.removedPaths);
    for (const path of event.removedPaths) {
      this.queryMatchPaths.delete(path);
      this.workspaceByKey.delete(path);
      this.queryConversationMatches.delete(path);
    }
  }

  applyConversationStateChange(event: ConversationStateChangedEvent, _myClientId: string): void {
    const workspace = this.workspaceByKey.get(event.workspacePath) ?? this.workspaces.find((f) => f.path === event.workspacePath);
    if (workspace) {
      workspace.activeConversationCount = event.workspaceActiveConversationCount;
    }

    const workspaceConversations = this.conversations.get(event.workspacePath);
    const idx = workspaceConversations?.findIndex((s) => s.id === event.conversationId) ?? -1;
    if (workspaceConversations && idx >= 0) {
      this.touchConversation(event.workspacePath, event.conversationId);
      const prevMax = this.maxConversationTimestamp(workspaceConversations);
      this.setWorkspaceConversations(
        event.workspacePath,
        workspaceConversations.map((s, i) =>
          i === idx
            ? {
                ...s,
                liveStatus: event.liveStatus,
                ...mergedCapabilities(s, event),
                name: event.conversationName ?? s.name,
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

    this.touchConversation(event.workspacePath, event.conversationId);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString(); // eslint-disable-line svelte/prefer-svelte-reactivity -- one-shot ISO timestamp
    const conversation: ConversationInfo = {
      id: event.conversationId,
      harnessId: event.harnessId,
      harnessLabel: event.harnessLabel,
      features: event.features !== undefined ? [...event.features] : undefined,
      name: event.conversationName ?? '',
      firstMessage: event.firstMessage,
      messageCount: event.messageCount ?? 0,
      created: now,
      modified: now,
      archived: false,
      liveStatus: event.liveStatus,
    };
    if (workspaceConversations) {
      const { sorted, maxModified } = sortConversationsByRecency([...workspaceConversations, conversation]);
      this.setWorkspaceConversations(event.workspacePath, sorted, maxModified);
    } else {
      this.setWorkspaceConversations(event.workspacePath, [conversation], nowMs);
    }
  }

  applyConversationCapabilities(conversationId: string, update: ConversationCapabilities): void {
    for (const [workspacePath, conversations] of this.conversations) {
      if (!conversations.some((conversation) => conversation.id === conversationId)) {
        continue;
      }
      this.touchConversation(workspacePath, conversationId);
      this.conversations.set(
        workspacePath,
        conversations.map((conversation) => (conversation.id === conversationId ? { ...conversation, ...mergedCapabilities(conversation, update) } : conversation)),
      );
    }
  }

  applyConversationDeleted(event: ConversationDeletedEvent): void {
    this.bumpStructuralEpoch(event.workspacePath);
    const workspaceConversations = this.conversations.get(event.workspacePath);
    if (workspaceConversations) {
      const filtered = workspaceConversations.filter((s) => s.id !== event.conversationId);
      this.setWorkspaceConversations(event.workspacePath, filtered, filtered.length === 0 ? 0 : undefined);
    }
  }

  applyConversationRenamed(event: ConversationRenamedEvent): void {
    const workspaceConversations = this.conversations.get(event.workspacePath);
    if (!workspaceConversations || !workspaceConversations.some((s) => s.id === event.conversationId)) {
      return;
    }
    this.touchConversation(event.workspacePath, event.conversationId);
    const prevMax = this.maxConversationTimestamp(workspaceConversations);
    this.setWorkspaceConversations(
      event.workspacePath,
      workspaceConversations.map((s) => (s.id === event.conversationId ? { ...s, name: event.name } : s)),
      prevMax,
    );
  }

  applyConversationArchived(event: ConversationArchivedEvent): void {
    this.bumpStructuralEpoch(event.workspacePath);
    // Unarchiving ends the reason for the archived filter — drop it so the
    // revived conversation shows in the normal list. setShowArchived reloads every
    // loaded conversation list against the new filter.
    if (!event.archived && this.showArchived) {
      this.setShowArchived(false);
    }
    if (this.conversations.has(event.workspacePath)) {
      // Any same-filter request already in flight predates the archive-filter
      // transition; its structural epoch is stale, so its result gets discarded
      // and a fresh request follows (single-flight reuse alone would serve the
      // pre-archive listing here).
      void this.loadConversations(event.workspacePath);
    }
  }

  /** Record an event-mutated conversation id so an in-flight listing merges it in. */
  private touchConversation(workspacePath: string, conversationId: string): void {
    let touched = this.touchedConversations.get(workspacePath);
    if (!touched) {
      touched = new Set(); // eslint-disable-line svelte/prefer-svelte-reactivity -- staleness bookkeeping, not reactive UI state
      this.touchedConversations.set(workspacePath, touched);
    }
    touched.add(conversationId);
  }

  private bumpStructuralEpoch(workspacePath: string): void {
    this.conversationStructuralEpoch.set(workspacePath, (this.conversationStructuralEpoch.get(workspacePath) ?? 0) + 1);
  }

  /** Apply a listing response, reconciling event updates seen while it was in
   *  flight: event-touched entries win over their listing rows (and survive
   *  their absence from the listing while still live). With nothing touched
   *  this is a plain replace + sort. */
  private applyConversationListing(workspacePath: string, listing: Array<ConversationInfo>): void {
    const touched = this.touchedConversations.get(workspacePath);
    let rows = listing;
    if (touched && touched.size > 0) {
      const local = this.conversations.get(workspacePath) ?? [];
      rows = listing.map((row) => {
        const localEntry = touched.has(row.id) ? local.find((s) => s.id === row.id) : undefined;
        // Open-set membership comes only from listings, not live slot events.
        if (!localEntry) {
          return row;
        }
        return {
          ...row,
          ...localEntry,
          openUsers: row.openUsers,
          ...mergedCapabilities(row, localEntry),
        };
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
    const { sorted, maxModified } = sortConversationsByRecency(rows);
    this.setWorkspaceConversations(workspacePath, sorted, maxModified);
    this.touchedConversations.delete(workspacePath);
  }

  setHideMissing(hide: boolean): void {
    this.hideMissing = hide;
    setHideMissing(hide);
  }

  setShowArchived(show: boolean): void {
    this.showArchived = show;
    setShowArchived(show);
    void Promise.all([...this.conversations.keys()].map((path) => this.loadConversations(path)));
    this.requestGeneration++;
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
      const generation = this.requestGeneration;
      this.searchTimer = setTimeout(() => void this.fetchSearchWindow(generation), 250);
    } else if (this.orderToken) {
      void this.fetchWorkspaceWindow(0);
    }
  }

  /** A profile change can race a listing without a conversation-state event. */
  refreshConversations(workspacePath: string): Promise<void> {
    this.bumpStructuralEpoch(workspacePath);
    return this.loadConversations(workspacePath);
  }

  async loadConversations(workspacePath: string): Promise<void> {
    const existing = this.conversationLoadsInFlight.get(workspacePath);
    if (existing && existing.includeArchived === this.showArchived) {
      return existing.promise;
    }

    const includeArchived = this.showArchived;
    const requestId = ++this.nextConversationRequestId;
    const structuralEpoch = this.conversationStructuralEpoch.get(workspacePath) ?? 0;
    let stale = false;

    const promise = (async () => {
      try {
        const response = await connection.send({ type: 'list_conversations', workspacePath, includeArchived });
        if (this.conversationLoadsInFlight.get(workspacePath)?.requestId !== requestId) {
          return;
        }
        // A delete or archive-filter transition landed while we were waiting;
        // the listing is superseded by events. Discard and refetch — but only
        // after the in-flight entry is cleared below.
        if ((this.conversationStructuralEpoch.get(workspacePath) ?? 0) !== structuralEpoch) {
          stale = true;
          return;
        }

        if (response.success && response.data && isConversationListData(response.data)) {
          const data = response.data;
          this.applyConversationListing(workspacePath, data.conversations);
        }
      } catch (error) {
        console.error('[WorkspaceStore] Failed to load conversations:', error);
      } finally {
        if (this.conversationLoadsInFlight.get(workspacePath)?.requestId === requestId) {
          this.conversationLoadsInFlight.delete(workspacePath);
        }
        if (stale) {
          void this.loadConversations(workspacePath);
        }
      }
    })();

    this.conversationLoadsInFlight.set(workspacePath, { includeArchived, requestId, promise });
    return promise;
  }
}

export const workspaceStore = new WorkspaceStore(() =>
  conversationRegistry.activeConversations.map((conversation) => ({ workspacePath: conversation.workspacePath, modified: conversation.lastBotActivityTimestamp })),
);

// Conversations point at the workspace model's canonical objects — wire WorkspaceInfo
// rows the registry receives (conversation_opened, conversation_replaced) collapse onto
// the shared per-path objects, so workspace metadata updates reach conversation
// pointers. Bound here, not imported by the registry, to keep the module
// graph acyclic (the workspace store already imports the registry).
conversationRegistry.setWorkspaceObjectResolver((row) => workspaceStore.upsertWorkspace(row));

// Route server-side workspace/conversation events into the store for the lifetime of
// the app. This lives here — not in WorkspaceList's onMount — so the cache stays
// current while the user is inside a conversation and returning to the dashboard
// needs no refetch.
connection.onEvent((event: PimoteEvent) => {
  if (event.type === 'workspaces_changed') {
    workspaceStore.applyWorkspacesChanged(event);
  } else if (event.type === 'conversation_state_changed') {
    workspaceStore.applyConversationStateChange(event, connection.clientId);
  } else if ((event.type === 'full_resync' || event.type === 'connection_restored') && event.state) {
    workspaceStore.applyConversationCapabilities(event.conversationId, event.state);
  } else if (
    event.type === 'conversation_opened' ||
    ((event.type === 'conversation_settings_changed' || event.type === 'conversation_context_usage' || event.type === 'conversation_prompt_commands') &&
      event.features !== undefined)
  ) {
    workspaceStore.applyConversationCapabilities(event.conversationId, event);
  } else if (event.type === 'conversation_deleted') {
    workspaceStore.applyConversationDeleted(event);
  } else if (event.type === 'conversation_renamed') {
    workspaceStore.applyConversationRenamed(event);
  } else if (event.type === 'conversation_archived') {
    workspaceStore.applyConversationArchived(event);
  }
});

// Losing the socket ends the connection whose data we loaded; the next
// ensureLoaded() refetches against the fresh connection.
connection.onDisconnect(() => {
  workspaceStore.invalidateConnection();
});
