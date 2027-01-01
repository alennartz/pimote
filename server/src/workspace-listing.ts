/**
 * The workspace listing service — the seam between ws-handler and the workspace
 * model where everything about _which workspaces, in what order, which slice_
 * lives behind a small interface. Dependencies: the workspace registry's row
 * listing (merged scan + curation, TTL-cached at the repo-index boundary) and
 * `ConversationSummaryIndex` for conversation-derived metadata (recency + search text).
 *
 * Internals (not part of this surface): a server-wide conversation-derived metadata
 * cache (workspace → lastActivity, workspace → searchable conversation text;
 * stale-while-revalidate on a TTL, invalidated by conversation events), order
 * snapshots (pins) keyed by token, and the monotonic epoch. Discovery caching
 * stays at the repo-index adapter boundary — this module caches derived
 * metadata and orderings, never scan results.
 */
import type {
  ArchiveIndex,
  ArchiveIndexRequest,
  ConversationInfo,
  TaskIndexRequest,
  TaskIndex,
  TaskWorkspace,
  WorkspaceInfo,
  WorkspacesChangedEvent,
  RotationPhase,
  LauncherSearchScope,
  SearchLauncherCommand,
  LauncherConversationHit,
  SearchLauncherResponseData,
  ListWorkspacesResponseData,
} from '../../shared/dist/index.js';
import { randomUUID } from 'node:crypto';
import { agentConversationId } from './agents/id.js';
import type { ConversationSummary, ConversationSummaryIndex } from './conversation-summaries.js';
import { launcherActivityWeight, launcherRanking, launcherResponse, launcherConversationWeight, launcherTaskRank } from './workspace-launcher.js';
import type { RankedLauncher } from './workspace-launcher.js';
import { rankArchives } from './archive-index.js';
import type { ConversationMetadataEntry } from './conversation-metadata.js';
import { rankTaskIndex } from './task-index.js';
import type { TaskConversationSummary } from './task-index.js';
import { compareMatches, compareOrder, launcherLimits, nameRank, normalizeWindow, pathRank, conversationRank, taskRank, workspacePage, workspaceRank } from './workspace-search.js';
import type { CatalogRead, OrderKey, Ranked } from './workspace-search.js';
import { isTaskPrimary } from './task-workspaces.js';
import type { UserProfiles } from './user-profiles.js';
import { enrichActiveConversationCounts } from './workspace-registry.js';
import { AGENT_CONVERSATION_FEATURES } from '../../shared/dist/index.js';
import { NATIVE_CONVERSATION_FEATURES } from './conversation-features.js';

/** Everything the listing needs from the live in-memory conversations. */
export interface LiveConversationRef {
  workspacePath: string | null;
}

type LauncherTaskHit = NonNullable<SearchLauncherResponseData['tasks']>[number];

export interface WorkspaceListingDeps {
  /** The workspace registry's row listing (merged scan + curation): identity
   *  facts and any warm git status — never blocked on git probes. */
  listRows(): Promise<Array<WorkspaceInfo>>;
  /** Additional workspaces and their conversations searchable only in the global launcher. */
  launcherOnlyRows?: ReadonlyArray<WorkspaceInfo>;
  listTasks?(): ReadonlyArray<TaskWorkspace>;
  openConversations?: UserProfiles['openConversations'];
  conversationPhase?(id: string): RotationPhase | undefined;
  agentModified?(id: string): number | undefined;
  /** Git status for exactly these rows (bounded probes): served windows and
   *  delta rows carry status facts; nothing else waits on probes. */
  enrichRows(rows: Array<WorkspaceInfo>): Promise<void>;
  /** Conversation-derived metadata source: the batched summary pass over known
   *  workspace paths, reusing the per-file summary cache. */
  conversationSummaries: Pick<ConversationSummaryIndex, 'listMany'>;
  /** Archived flags for session file paths (the conversation metadata store).
   *  Gates the search conversation tier only — archived conversations keep counting
   *  toward `lastActivity`, so ordering never changes under the gate. */
  archivedLookup(paths: Array<string>): Map<string, boolean>;
  archiveMetadata?: (path: string) => ConversationMetadataEntry | undefined;
  contributed?: (user: string, conversationId: string) => boolean;
  startedTask?: (user: string, taskId: string) => boolean;
  /** Live in-memory conversations, folded into lastActivity at pin/query time and
   *  used for conversation-count enrichment on delta rows. */
  listLiveConversations(): ReadonlyArray<LiveConversationRef>;
  listExternalConversations?(): ReadonlyArray<ConversationInfo & ArchiveStamp>;
}

/** A pinned order; referenced by window queries. */
export interface WorkspacePin {
  token: string;
  epoch: number;
}

export interface WorkspaceQueryRequest {
  /** Unknown/expired/cross-owner tokens transparently re-pin. Omitted tokens
   *  reuse the connection's pin, or create one for standalone callers. */
  token?: string;
  /** Owner of the pin; standalone callers may omit it. */
  connectionId?: string;
  /** Force a fresh order for an explicit refresh. */
  repin?: boolean;
  /** Window start into the pinned (optionally filtered) order; default 0. */
  offset?: number;
  /** Window size; default 100, clamped to [1, 200]. */
  limit?: number;
  prefixToken?: string;
  /** Two-tier search (workspace text, then non-archived conversations unless
   *  `includeArchived`), case-insensitive substring. */
  query?: string;
  /** Default false. */
  includeArchived?: boolean;
}

export interface WorkspaceQueryResult {
  /** One window of the pinned (optionally filtered) order. */
  rows: Array<WorkspaceInfo>;
  /** Matches under query + includeArchived, over the whole set. */
  total: number;
  more: boolean;
  /** Token this window was served under (client adopts it). */
  orderToken: string;
  /** Epoch observed at computation time. */
  epoch: number;
  window?: ListWorkspacesResponseData['window'];
}

export type SearchLauncherRequest = Omit<SearchLauncherCommand, 'type' | 'id' | 'conversationId'> & { viewer?: string };

export type SearchLauncherResult = SearchLauncherResponseData;

export type { LauncherConversationHit };

export type CatalogPage =
  | ({ type: 'list_workspaces' } & Omit<WorkspaceQueryResult, 'rows'> & { rows: Array<Ranked<WorkspaceInfo>> })
  | ({ type: 'search_launcher' } & RankedLauncher)
  | ({ type: 'task_workspace' } & ReturnType<typeof rankTaskIndex>)
  | ({ type: 'archives' } & ReturnType<typeof rankArchives>);

type WorkspaceFilter = (path: string) => boolean;

export interface WorkspaceListingService {
  /** Return native ordering facts and the prefix needed for a global window, which may exceed the public page-size cap. */
  readCatalog(connectionId: string, read: CatalogRead, viewer: string, visible?: WorkspaceFilter): Promise<CatalogPage>;

  /** Metadata scans are background-only. Cold calls use empty activity; refresh
   * failures retain the last good snapshot and never fail pin/query. Completion
   * affects fresh pins only; registry failures propagate.
   * Pin the current order — an ordered snapshot of canonical workspace paths from
   *  the rows and conversation-derived metadata at this moment:
   *  `favorite desc → lastActivity desc → name asc → path asc` (path is the
   *  deterministic tiebreak stable pagination needs). The pin holds _order
   *  only_ — row data is re-resolved from the registry at query time, so
   *  curation edits are never stale against an old pin. Pins live for the
   *  connection and are garbage-collected on close (plus a TTL sweep for
   *  orphaned tokens). */
  pin(connectionId?: string): Promise<WorkspacePin>;

  /** Release every pin owned by the closed connection, including pending
   *  pins. Release is final: a workspace command racing the close can no longer
   *  attach owned pins to this connection. */
  releaseConnection(connectionId: string): void;

  /** Serve one window under a pin. `query` filters the full server-side set —
   *  the pinned order plus any row the registry lists that never rode a delta
   *  into the pin (appended at the tail, the position `buildDelta` gives
   *  additions) — never loaded rows only, with two OR'd, case-insensitive
   *  substring tiers:
   *  name and tag matches outrank conversation matches, which outrank incidental
   *  path matches. Equal ranks keep the pinned order. Name and tag matches
   *  return the row without `matchedConversationIds`;
   *  the conversation tier matches conversation `name`/`firstMessage` — archived conversations
   *  only under `includeArchived`, the workspace tier's gate — and returns
   *  `matchedConversationIds` with just the matched conversation ids. `lastActivity`
   *  stays ungated: archived conversations still rank workspaces. Filter then slice:
   *  `total` is the post-filter count over the whole set; the window is
   *  `[offset, offset+limit)` of the filtered order. `includeArchived` defaults
   *  to false. `lastActivity` folds in live in-memory conversations at query time,
   *  so actively-running workspaces rank as most-recent regardless of file-flush
   *  cadence. */
  query(req: WorkspaceQueryRequest): Promise<WorkspaceQueryResult>;

  taskIndex(req: TaskIndexRequest): Promise<TaskIndex>;
  archiveIndex(req: ArchiveIndexRequest, viewer: string, visible?: WorkspaceFilter): Promise<ArchiveIndex>;

  /** Search cached workspaces and conversation summaries for the global launcher
   *  without touching connection pins, order tokens, or epochs. */
  searchLauncher(req: SearchLauncherRequest): Promise<SearchLauncherResult>;

  /** Build the `workspaces_changed` delta for a mutation: each mutation site
   *  reports the paths it touched (no diffing machinery — mutations know their
   *  targets); changed rows are re-resolved from the registry (full `WorkspaceInfo`
   *  + conversation-count enrichment). Resolvable paths become changed rows and
   *  absent paths become removals. Every returned event bumps the epoch. */
  buildDelta(changedPaths: Array<string>, removedPaths: Array<string>): Promise<WorkspacesChangedEvent>;

  /** Invalidate the conversation-derived metadata cache for the given workspace paths
   *  (all of them when omitted) — called from the conversation event sites (rename,
   *  delete, archive toggle, state change); TTL refresh is internal. */
  invalidateConversationMetadata(workspacePaths?: Array<string>): void;
}

type ArchiveStamp = Pick<ConversationMetadataEntry, 'archivedAt' | 'archivedBy'> & Pick<ConversationSummary, 'contributors'>;

interface ConversationSearchEntry {
  readonly contributors?: ReadonlyArray<string>;
  readonly archivedAt?: number;
  readonly archivedBy?: string;
  readonly summary: TaskConversationSummary;
  readonly nameLower: string;
  readonly firstMessageLower: string;
  readonly text: string;
  readonly archived: boolean;
}

export interface ConversationMetadata {
  readonly lastActivity: number;
  readonly launcherActivity: { readonly weight: number; readonly measuredAt: number };
  readonly unarchivedConversations: ReadonlyArray<ConversationSearchEntry>;
  readonly conversations: ReadonlyArray<ConversationSearchEntry>;
}

interface OrderSnapshot {
  readonly token: string;
  readonly owner?: string;
  readonly order: ReadonlyMap<string, OrderKey>;
  readonly expiresAt: number;
}

interface PinWithRows {
  readonly pin: WorkspacePin;
  readonly rows?: Array<WorkspaceInfo>;
}

interface ConnectionPin {
  generation: number;
  token?: string;
  pending?: Promise<PinWithRows>;
  /** Set by releaseConnection as a tombstone: the entry survives the close so
   *  a command racing it can never re-create owned state for the dead
   *  connection. Swept with the orphan pins after the same TTL. */
  released?: boolean;
  releasedAt?: number;
}

const METADATA_TTL_MS = 30_000;
const ORPHAN_PIN_TTL_MS = 30 * 60_000;

class ConversationProjection implements ConversationMetadata {
  lastActivity: number;
  readonly launcherActivity: { weight: number; measuredAt: number };
  readonly conversations: Array<ConversationSearchEntry>;
  readonly unarchivedConversations: Array<ConversationSearchEntry>;

  constructor(measuredAt: number, cached?: ConversationMetadata) {
    this.lastActivity = cached?.lastActivity ?? 0;
    this.launcherActivity = { weight: launcherActivityWeight(cached, measuredAt), measuredAt };
    this.conversations = cached ? [...cached.conversations] : [];
    this.unarchivedConversations = cached ? [...cached.unarchivedConversations] : [];
  }

  add(summary: TaskConversationSummary, archived: boolean, stamp?: ArchiveStamp): void {
    const modified = summary.modified.getTime();
    this.lastActivity = Math.max(this.lastActivity, modified);
    this.launcherActivity.weight += launcherConversationWeight(modified, archived, this.launcherActivity.measuredAt);
    const nameLower = (summary.name ?? '').toLowerCase();
    const firstMessageLower = summary.firstMessage.toLowerCase();
    const archivedAt = stamp?.archivedAt ? Date.parse(stamp.archivedAt) : undefined;
    const entry = {
      summary,
      nameLower,
      firstMessageLower,
      text: `${nameLower}\n${firstMessageLower}`,
      archived,
      archivedAt: Number.isFinite(archivedAt) ? archivedAt : undefined,
      archivedBy: stamp?.archivedBy,
      contributors: stamp?.contributors,
    };
    this.conversations.push(entry);
    if (!archived) {
      this.unarchivedConversations.push(entry);
    }
  }
}

function projectMetadata(
  summaries: ReadonlyMap<string, Array<ConversationSummary>>,
  archived: ReadonlyMap<string, boolean>,
  measuredAt: number,
  archiveMetadata: WorkspaceListingDeps['archiveMetadata'],
): ReadonlyMap<string, ConversationMetadata> {
  const projected = new Map<string, ConversationMetadata>();
  for (const [path, conversations] of summaries) {
    const group = new ConversationProjection(measuredAt);
    for (const summary of conversations) {
      const isArchived = archived.get(summary.path) === true;
      group.add(summary, isArchived, { contributors: summary.contributors, ...(isArchived && archiveMetadata?.(summary.path)) });
    }
    projected.set(path, group);
  }
  return projected;
}

function mergeExternalMetadata(
  base: ReadonlyMap<string, ConversationMetadata>,
  external: ReadonlyArray<ConversationInfo & ArchiveStamp>,
): ReadonlyMap<string, ConversationMetadata> {
  if (external.length === 0) {
    return base;
  }
  // Only copy buckets with external conversations; the cached Pi projection stays reusable.
  const measuredAt = Date.now();
  const groups = new Map<string, ConversationProjection>();
  for (const conversation of external) {
    if (!conversation.cwd) {
      continue;
    }
    let group = groups.get(conversation.cwd);
    if (!group) {
      group = new ConversationProjection(measuredAt, base.get(conversation.cwd));
      groups.set(conversation.cwd, group);
    }
    const { id, name, messageCount, harnessId, harnessLabel, features } = conversation;
    group.add(
      { id, name, messageCount, harnessId, harnessLabel, features, firstMessage: conversation.firstMessage ?? '', modified: new Date(Date.parse(conversation.modified) || 0) },
      conversation.archived === true,
      conversation,
    );
  }
  return new Map([...base, ...groups]);
}

function workspaceKey(row: WorkspaceInfo | LauncherTaskHit, rank: number, activity: number): OrderKey {
  return { rank, favorite: Number('favorite' in row && row.favorite), activity, name: row.name, id: row.path };
}

function activityLookup(metadata: ReadonlyMap<string, ConversationMetadata>, live: ReadonlyArray<LiveConversationRef>) {
  const active = new Set(live.map((conversation) => conversation.workspacePath));
  return (path: string) => (active.has(path) ? Number.MAX_SAFE_INTEGER : (metadata.get(path)?.lastActivity ?? 0));
}

function appendToOrder(order: ReadonlyMap<string, OrderKey>, rows: ReadonlyArray<WorkspaceInfo>) {
  const additions = rows.filter((row) => !order.has(row.path));
  if (!additions.length) {
    return order;
  }
  // Beneath both favorite tiers, preserve insertion order even when merged with another pin.
  const next = new Map(order);
  for (const row of additions) {
    next.set(row.path, { rank: 1, favorite: -1, activity: -next.size, name: '', id: row.path });
  }
  return next;
}

function matchRow(row: WorkspaceInfo, metadata: ConversationMetadata | undefined, query: string, includeArchived: boolean) {
  const { matchedConversationIds: _annotation, ...copy } = row;
  // Served rows carry the ordering fact so the client re-sort mirrors the
  // pinned order before lazy conversation lists land; absent when no activity.
  const annotated: WorkspaceInfo = metadata?.lastActivity ? { ...copy, lastActivity: metadata.lastActivity } : copy;
  const rank = workspaceRank(row, query);
  if (row.nature === 'agent') {
    return rank || !query ? { row: annotated, rank } : undefined;
  }
  if (!query || rank > pathRank) {
    return { row: annotated, rank };
  }
  // The conversation tier honors the same archive gate as the workspace tier;
  // lastActivity above stays ungated so ordering never shifts with it.
  const ids =
    metadata?.conversations
      .filter((conversation) => (includeArchived || !conversation.archived) && conversation.text.includes(query))
      .map((conversation) => conversation.summary.id) ?? [];
  if (ids.length) {
    return { row: { ...annotated, matchedConversationIds: ids }, rank: conversationRank };
  }
  return rank ? { row: annotated, rank } : undefined;
}

function workspaceDisplayName(row: WorkspaceInfo | LauncherTaskHit): string {
  return 'primary' in row ? row.name : (row.agent?.name ?? row.name);
}

function rankLauncherMatches<T extends WorkspaceInfo | TaskWorkspace>(rows: Array<T>, score: (row: T) => number, limit: number, order: (row: T, rank: number) => OrderKey) {
  const matched = [];
  for (const row of rows) {
    const rank = score(row);
    if (rank) {
      matched.push({ row, key: order(row, rank) });
    }
  }
  return matched.sort(compareMatches).slice(0, limit);
}

export class WorkspaceListing implements WorkspaceListingService {
  private metadata: ReadonlyMap<string, ConversationMetadata> = new Map();
  private lastRefreshAttempt = Number.NEGATIVE_INFINITY;
  private lastRefreshVersion = -1;
  private refreshPending?: Promise<void>;
  private invalidationVersion = 0;
  private refreshAll = true;
  private readonly invalidatedPaths = new Set<string>();
  private readonly pins = new Map<string, OrderSnapshot>();
  private readonly connections = new Map<string, ConnectionPin>();
  private epoch = 0;

  constructor(private readonly deps: WorkspaceListingDeps) {}

  pin(connectionId?: string): Promise<WorkspacePin> {
    return this.pinWithRows(connectionId).then((result) => result.pin);
  }

  private pinWithRows(connectionId?: string): Promise<PinWithRows> {
    this.sweepOrphans();
    const connection = connectionId === undefined ? undefined : this.connectionPin(connectionId);
    // A released connection can never own pins again: a command that races
    // cleanup() gets an orphan (TTL-swept) instead of a leaked owned pin.
    const owner = connection?.released ? undefined : connectionId;
    const track = connection?.released ? undefined : connection;
    const generation = track ? ++track.generation : 0;
    const pending = this.createPin(owner, track, generation).catch((error: unknown) => {
      if (track?.generation === generation) {
        track.pending = undefined;
      }
      throw error;
    });
    if (track) {
      track.pending = pending;
    }
    return pending;
  }

  releaseConnection(connectionId: string): void {
    // Tombstone instead of delete: a workspace command in flight when the socket
    // closes re-enters through connectionPin() afterwards and must not
    // re-create owned state — one leaked OrderSnapshot can hold thousands of
    // paths. The tombstone is swept with the orphan pins.
    const connection = this.connections.get(connectionId) ?? { generation: 0 };
    connection.released = true;
    connection.releasedAt = Date.now();
    connection.token = undefined;
    connection.pending = undefined;
    this.connections.set(connectionId, connection);
    for (const [token, snapshot] of this.pins) {
      if (snapshot.owner === connectionId) {
        this.pins.delete(token);
      }
    }
  }

  async readCatalog(connectionId: string, read: CatalogRead, viewer: string, visible?: WorkspaceFilter): Promise<CatalogPage> {
    const { type } = read;
    switch (type) {
      case 'list_workspaces':
        return { type, ...(await this.rankedQuery({ ...read, connectionId }, normalizeWindow(read, Number.MAX_SAFE_INTEGER), visible)) };
      case 'search_launcher':
        return { type, ...(await this.rankedLauncher({ ...read, viewer }, visible)) };
      case 'archives':
        return { type, ...(await this.rankedArchives(read.request, normalizeWindow(read.request, Number.MAX_SAFE_INTEGER), viewer, visible)) };
      case 'task_workspace':
        return { type, ...(await this.rankedTasks(read.request, normalizeWindow(read.request, Number.MAX_SAFE_INTEGER))) };
    }
  }

  async query(req: WorkspaceQueryRequest): Promise<WorkspaceQueryResult> {
    const result = await this.rankedQuery(req, normalizeWindow(req));
    return { ...result, rows: result.rows.map(({ row }) => row) };
  }

  private async rankedQuery(req: WorkspaceQueryRequest, window: { offset: number; limit: number }, visible?: WorkspaceFilter) {
    // Capture before any asynchronous work. A later delta cannot make this
    // computation claim that it observed the delta's row changes.
    const epoch = this.epoch;
    let selected = await this.selectPin(req);
    let pin = selected.pin;
    let snapshot = this.pins.get(pin.token);
    let currentRows = selected.rows;
    for (let attempt = 0; attempt < 2 && !snapshot; attempt += 1) {
      // A pending pin superseded before its registration resolves to a dead
      // token. The pin contract treats an unknown token as a transparent
      // re-pin — never as an empty success window.
      selected = await this.pinWithRows(req.connectionId);
      pin = selected.pin;
      currentRows = selected.rows;
      snapshot = this.pins.get(pin.token);
    }
    const metadata = this.conversationMetadata();
    if (!currentRows) {
      currentRows = await this.deps.listRows();
      this.scheduleRefresh(currentRows);
    }
    const byPath = new Map(currentRows.map((row) => [row.path, row]));
    const query = (req.query ?? '').trim().toLowerCase();
    // The searched order is the pin plus everything `listRows()` knows but the
    // pin never received: a row can appear in the registry between a pin's
    // snapshot and its delta broadcast (or with no delta at all), and search
    // must still cover it. Tail placement matches `buildDelta`'s addition rule.
    const order = appendToOrder(snapshot?.order ?? new Map<string, OrderKey>(), currentRows);
    const matches: Array<Ranked<WorkspaceInfo>> = [];
    for (const [path, key] of order) {
      const row = byPath.get(path);
      if (!row || (row.archived && !req.includeArchived) || (visible && !visible(path))) {
        continue;
      }
      const match = matchRow(row, metadata.get(path), query, req.includeArchived === true);
      if (match) {
        matches.push({ row: match.row, key: query ? { ...key, rank: match.rank } : key });
      }
    }
    if (query) {
      matches.sort(compareMatches);
    }
    const checked = typeof req.prefixToken === 'string' ? workspacePage(matches, ({ row }) => row.path, window, req.prefixToken) : undefined;
    const page = checked?.rows ?? matches.slice(window.offset, window.offset + window.limit);
    const offset = checked?.window.offset ?? window.offset;
    const rows = page.map(({ row }) => row);
    // Lazy status enrichment: the pin order never sorted on git facts, so
    // only the served rows wait on probes — never the whole set.
    await this.deps.enrichRows(rows);
    this.enrichCounts(rows);
    return {
      rows: page,
      total: matches.length,
      more: offset + rows.length < matches.length,
      orderToken: pin.token,
      epoch,
      ...(checked && { window: checked.window }),
    };
  }

  async buildDelta(changedPaths: Array<string>, removedPaths: Array<string>): Promise<WorkspacesChangedEvent> {
    const rows = await this.deps.listRows();
    const byPath = new Map(rows.map((row) => [row.path, row]));
    const touched = [...new Set([...changedPaths, ...removedPaths])];
    const metadata = this.conversationMetadata();
    const changed = touched.flatMap((path) => {
      const row = byPath.get(path);
      if (!row) {
        return [];
      }
      const activity = metadata.get(path)?.lastActivity;
      const changedRow = { ...row };
      if (activity) {
        changedRow.lastActivity = activity;
      }
      return [changedRow];
    });
    const removed = touched.filter((path) => !byPath.has(path));
    // Deltas re-resolve rows for immediate display: fill git facts for the
    // touched rows only (bounded), like window serving does.
    await this.deps.enrichRows(changed);
    // Additions append at the tail of every live pin. Tail is the only
    // position that cannot shift live window offsets — new rows arrive via
    // delta past the fetched frontier (the brainstorm's stated intent) and
    // join windows, search, and totals without reordering anyone's pagination.
    for (const [token, snapshot] of this.pins) {
      const order = appendToOrder(snapshot.order, changed);
      if (order !== snapshot.order) {
        this.pins.set(token, { ...snapshot, order });
      }
    }
    this.enrichCounts(changed);
    this.epoch += 1;
    return { type: 'workspaces_changed', changed, removedPaths: removed, epoch: this.epoch };
  }

  invalidateConversationMetadata(workspacePaths?: Array<string>): void {
    this.invalidationVersion += 1;
    if (workspacePaths === undefined) {
      this.refreshAll = true;
    } else {
      for (const path of workspacePaths) {
        this.invalidatedPaths.add(path);
      }
    }
    this.scheduleRefresh();
  }

  private connectionPin(connectionId: string): ConnectionPin {
    const existing = this.connections.get(connectionId);
    if (existing) {
      return existing;
    }
    const connection: ConnectionPin = { generation: 0 };
    this.connections.set(connectionId, connection);
    return connection;
  }

  private async createPin(connectionId: string | undefined, connection: ConnectionPin | undefined, generation: number): Promise<PinWithRows> {
    const epoch = this.epoch;
    const metadata = this.conversationMetadata();
    const rows = await this.deps.listRows();
    this.scheduleRefresh(rows);
    const activity = activityLookup(metadata, this.deps.listLiveConversations());
    const keys = rows.map((row) => workspaceKey(row, 1, activity(row.path)));
    const snapshot: OrderSnapshot = {
      token: randomUUID(),
      owner: connectionId,
      order: new Map(keys.sort(compareOrder).map((key) => [key.id, key])),
      expiresAt: Date.now() + ORPHAN_PIN_TTL_MS,
    };
    // Deleting/replacing the owner state also invalidates pending pin writes.
    if (!connection || (connectionId !== undefined && !connection.released && this.connections.get(connectionId) === connection && connection.generation === generation)) {
      if (connection?.token) {
        this.pins.delete(connection.token);
      }
      this.pins.set(snapshot.token, snapshot);
      if (connection) {
        connection.token = snapshot.token;
        connection.pending = undefined;
      }
    }
    return { pin: { token: snapshot.token, epoch }, rows };
  }

  private async selectPin(req: WorkspaceQueryRequest): Promise<PinWithRows> {
    this.sweepOrphans();
    if (req.repin) {
      return this.pinWithRows(req.connectionId);
    }
    const connection = req.connectionId === undefined ? undefined : this.connections.get(req.connectionId);
    const token = req.token ?? connection?.token;
    const snapshot = token === undefined ? undefined : this.pins.get(token);
    if (snapshot && snapshot.owner === req.connectionId) {
      return { pin: { token: snapshot.token, epoch: this.epoch } };
    }
    if (req.token === undefined && connection?.pending) {
      return connection.pending;
    }
    return this.pinWithRows(req.connectionId);
  }

  private enrichCounts(rows: Array<WorkspaceInfo>, live = this.deps.listLiveConversations(), open = this.deps.openConversations?.()): void {
    enrichActiveConversationCounts(rows, live);
    if (open) {
      for (const row of rows) {
        Object.assign(row, open.summary(row.path));
      }
    }
  }

  async archiveIndex(req: ArchiveIndexRequest, viewer: string, visible?: WorkspaceFilter): Promise<ArchiveIndex> {
    const result = await this.rankedArchives(req, normalizeWindow(req), viewer, visible);
    return { total: result.total, rows: result.rows.map(({ row }) => row) };
  }

  private async rankedArchives(req: ArchiveIndexRequest, window: { offset: number; limit: number }, viewer: string, visible?: WorkspaceFilter) {
    const rows = await this.deps.listRows();
    // A refresh already in flight may predate an archive or unarchive invalidation.
    await this.refreshPending;
    this.scheduleRefresh(rows);
    await this.refreshPending;
    return rankArchives(req, window, viewer, rows, this.deps.listTasks?.() ?? [], this.conversationMetadata(), this.deps, visible);
  }

  async taskIndex(req: TaskIndexRequest): Promise<TaskIndex> {
    const result = await this.rankedTasks(req, normalizeWindow(req));
    return { ...result, rows: result.rows.map(({ row }) => row) };
  }

  private async rankedTasks(req: TaskIndexRequest, window: { offset: number; limit: number }) {
    const rows = await this.deps.listRows();
    this.scheduleRefresh(rows);
    if (this.metadata.size === 0 || req.query?.trim()) {
      await this.refreshPending;
    }
    return rankTaskIndex(req, window, rows, this.deps.listTasks?.() ?? [], this.conversationMetadata(), this.deps.openConversations?.());
  }

  async searchLauncher(req: SearchLauncherRequest): Promise<SearchLauncherResult> {
    return launcherResponse(await this.rankedLauncher(req));
  }

  private launcherConversations(row: WorkspaceInfo | TaskWorkspace, metadata: ConversationMetadata | undefined, includeArchived: boolean): ReadonlyArray<ConversationSearchEntry> {
    if ('primary' in row || row.nature !== 'agent') {
      return (includeArchived ? metadata?.conversations : metadata?.unarchivedConversations) ?? [];
    }
    const name = workspaceDisplayName(row);
    const id = agentConversationId(row.path);
    return [
      {
        summary: { id, name, firstMessage: '', modified: new Date(this.deps.agentModified?.(id) ?? 0), messageCount: 0, features: AGENT_CONVERSATION_FEATURES },
        text: name.toLowerCase(),
        nameLower: name.toLowerCase(),
        firstMessageLower: '',
        archived: false,
      },
    ];
  }

  private async rankedLauncher(req: SearchLauncherRequest, visible?: WorkspaceFilter): Promise<RankedLauncher> {
    const scope: LauncherSearchScope = req.scope === 'workspaces' || req.scope === 'conversations' ? req.scope : 'all';
    const { limit, workspaceLimit } = launcherLimits(req);
    const query = (req.query ?? '').trim().toLowerCase();
    const includeArchived = req.includeArchived === true;

    const currentRows = await this.deps.listRows();
    this.scheduleRefresh(currentRows);
    if (this.metadata.size === 0 && (!query || (scope !== 'workspaces' && !req.taskCapableOnly))) {
      await this.refreshPending;
    }
    const metadata = this.conversationMetadata();
    const live = this.deps.listLiveConversations();
    const open = this.deps.openConversations?.();
    const rowsByPath = new Map(this.deps.launcherOnlyRows?.map((row) => [row.path, row]));
    for (const row of currentRows) {
      rowsByPath.set(row.path, row);
    }
    const eligibleRows = [...rowsByPath.values()].filter(
      (row) => (!visible || visible(row.path)) && (req.taskCapableOnly ? !row.archived && isTaskPrimary(row) : includeArchived || !row.archived),
    );
    const allTasks = this.deps.listTasks?.() ?? [];
    const ranking = launcherRanking(req.context ?? [], allTasks, Date.now());
    const eligibleTasks = req.taskCapableOnly
      ? []
      : allTasks.filter((task) => {
          const primary = rowsByPath.get(task.primary);
          return primary && isTaskPrimary(primary) && (includeArchived || (!primary.archived && task.state !== 'archived'));
        });
    const scoreTask = (task: TaskWorkspace) => taskRank(task, rowsByPath.get(task.primary), query);
    let workspaces: RankedLauncher['workspaces'] = [];
    let tasks: RankedLauncher['tasks'] = [];
    let archivedTasks: RankedLauncher['archivedTasks'];
    if (scope !== 'conversations') {
      const activity = activityLookup(metadata, live);
      const order = (row: WorkspaceInfo | TaskWorkspace, rank: number) => {
        if (!query) {
          return ranking.workspace(row, metadata.get(row.path));
        }
        return workspaceKey(row, 'primary' in row ? launcherTaskRank(row, query, rank) : rank, activity(row.path));
      };
      const counts = (path: string) => (query ? {} : { unarchivedConversationCount: metadata.get(path)?.unarchivedConversations.length ?? 0 });
      if (scope === 'all' && includeArchived && !req.taskCapableOnly) {
        const retired = eligibleTasks.filter((task) => task.state === 'archived');
        archivedTasks = rankLauncherMatches(retired, scoreTask, limit, order).map(({ key, row: { id, name, primary } }) => ({ key, row: { id, name, primary } }));
      }
      const active = eligibleTasks.filter((task) => task.state !== 'archived');
      tasks = rankLauncherMatches(active, scoreTask, workspaceLimit, order).map(({ key, row: { id, name, path, primary } }) => ({
        key,
        row: {
          id,
          name,
          path,
          primary,
          ...counts(path),
        },
      }));
      workspaces = rankLauncherMatches(eligibleRows, (row) => workspaceRank(row, query), workspaceLimit, order).map(({ row, key }) => {
        const { matchedConversationIds: _annotation, ...copy } = row;
        const lastActivity = metadata.get(row.path)?.lastActivity;
        const count = !query && row.nature === 'agent' ? { unarchivedConversationCount: 1 } : counts(row.path);
        return { key, row: { ...copy, ...count, ...(lastActivity && { lastActivity }) } };
      });
      if (workspaces.length > 0) {
        // Even background Git spawns delay the reply. The launcher only needs cached facts.
        this.enrichCounts(
          workspaces.map(({ row }) => row),
          live,
          open,
        );
      }
    }

    let conversations: RankedLauncher['conversations'] = [];
    if (scope !== 'workspaces' && !req.taskCapableOnly) {
      const candidates: Array<Ranked<LauncherConversationHit>> = [];
      for (const row of [...eligibleRows, ...eligibleTasks]) {
        const workspaceMeta = metadata.get(row.path);
        const workspaceName = workspaceDisplayName(row);
        const ownerMatched = 'primary' in row ? scoreTask(row) > 0 : workspaceName.toLowerCase().includes(query);
        for (const conversation of this.launcherConversations(row, workspaceMeta, includeArchived)) {
          const rank = query ? nameRank(conversation.nameLower, query) || Number(conversation.firstMessageLower.includes(query)) : 0;
          if (query && !rank && !ownerMatched) {
            continue;
          }
          const { id, name, firstMessage, modified, features, harnessId, harnessLabel } = conversation.summary;
          const hit: LauncherConversationHit = {
            conversationId: id,
            ...('primary' in row && { taskId: row.id, primary: row.primary, taskArchived: row.state === 'archived' }),
            workspacePath: row.path,
            workspaceName,
            firstMessage,
            modified: modified.getTime(),
            archived: conversation.archived,
            features: features ?? NATIVE_CONVERSATION_FEATURES,
            ...(harnessId && { harnessId, harnessLabel }),
            ...(name !== undefined && { name }),
          };
          if (query) {
            candidates.push({ key: { rank, favorite: 0, activity: hit.modified, name: '', id }, row: hit });
          } else {
            const candidate = ranking.conversation(hit);
            if (candidate.row.phase !== 'current' || scope === 'conversations') {
              candidates.push(candidate);
            }
          }
        }
      }
      conversations = candidates.sort(compareMatches).slice(0, limit);
      for (const { row: hit } of conversations) {
        const workspace = rowsByPath.get(hit.workspacePath);
        if (workspace && !hit.taskId) {
          const { nature, shortcutCount, hub } = workspace;
          hit.workspace = { nature, shortcutCount, hub, ...(workspace.agent && { agent: workspace.agent }) };
        }
        const users = open?.users(hit.workspacePath, hit.conversationId);
        if (users?.length) {
          hit.open = { phase: this.deps.conversationPhase?.(hit.conversationId) ?? 'draft', otherUsers: users.filter((user) => user !== req.viewer) };
        }
      }
    }

    return { workspaces, tasks, conversations, ...(archivedTasks && { archivedTasks }) };
  }

  private conversationMetadata(): ReadonlyMap<string, ConversationMetadata> {
    return mergeExternalMetadata(this.metadata, this.deps.listExternalConversations?.() ?? []);
  }

  private sweepOrphans(): void {
    const now = Date.now();
    for (const [token, snapshot] of this.pins) {
      if (snapshot.owner === undefined && snapshot.expiresAt <= now) {
        this.pins.delete(token);
      }
    }
    for (const [connectionId, connection] of this.connections) {
      if (connection.released && (connection.releasedAt ?? 0) + ORPHAN_PIN_TTL_MS <= now) {
        this.connections.delete(connectionId);
      }
    }
  }

  private scheduleRefresh(rows?: ReadonlyArray<WorkspaceInfo>): void {
    if (this.refreshPending) {
      return;
    }
    const version = this.invalidationVersion;
    const expired = Date.now() - this.lastRefreshAttempt >= METADATA_TTL_MS;
    // A failed refresh keeps its bookkeeping (see refreshMetadata), so the
    // version gate — not the bookkeeping — bounds retries: the next
    // invalidation or TTL expiry retries, never every query.
    if (!expired && version === this.lastRefreshVersion) {
      return;
    }
    const full = expired || this.refreshAll;
    const paths = [...this.invalidatedPaths];
    this.lastRefreshAttempt = Date.now();
    this.lastRefreshVersion = version;
    this.refreshPending = Promise.resolve().then(() => this.refreshMetadata(rows, full, paths, version));
  }

  private async refreshMetadata(rows: ReadonlyArray<WorkspaceInfo> | undefined, full: boolean, invalidatedPaths: ReadonlyArray<string>, version: number): Promise<void> {
    try {
      // Partial refreshes re-read only the invalidated workspaces; the full row
      // listing is needed solely to enumerate the full-scan paths.
      const paths = full
        ? [...new Set([...(rows ?? (await this.deps.listRows())), ...(this.deps.launcherOnlyRows ?? []), ...(this.deps.listTasks?.() ?? [])].map((row) => row.path))]
        : [...invalidatedPaths];
      const summaries = await this.deps.conversationSummaries.listMany(paths);
      const sessionPaths = [...summaries.values()].flatMap((list) => list.map((conversation) => conversation.path));
      const archived = this.deps.archivedLookup(sessionPaths);
      const projected = projectMetadata(summaries, archived, Date.now(), this.deps.archiveMetadata);
      if (full) {
        this.metadata = projected;
      } else {
        const next = new Map(this.metadata);
        for (const path of paths) {
          const updated = projected.get(path);
          if (updated) {
            next.set(path, updated);
          } else {
            next.delete(path);
          }
        }
        this.metadata = next;
      }
      // Success only: a failed refresh keeps the bookkeeping so its paths stay
      // stale-eligible and a later invalidation or TTL refresh re-reads them.
      if (version === this.invalidationVersion) {
        this.refreshAll = false;
        this.invalidatedPaths.clear();
      }
    } catch {
      // Discovery errors in the background and summary errors keep the last
      // successful snapshot. Public registry reads still propagate errors.
    } finally {
      this.refreshPending = undefined;
    }
  }
}
