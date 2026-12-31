import type { GetTreeResponseData, NavigateTreeCommand, PimoteEvent, PimoteResponse, PimoteSessionSurfaceCommand, PimoteTreeNode, SetTreeLabelCommand } from '@pimote/shared';
import { createTextSearch } from '#lib/conversation-find.js';
import type { FindMatch } from '#lib/conversation-find.js';
import { buildBranchMap, segmentsToExpose, segmentsToExposeMany } from '#lib/branch-tree.js';
import { updateTreeNodeLabel } from '#lib/tree-dialog-utils.js';
import { SvelteMap } from 'svelte/reactivity';
import { connection } from './connection.svelte.js';
import { sessionRegistry } from './session-registry.svelte.js';

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is ReadonlyArray<unknown> {
  return Array.isArray(value);
}

function isTreeNode(value: unknown): value is PimoteTreeNode {
  const pending: Array<unknown> = [value];
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local cycle guard, not reactive state
  const visited = new Set<object>();
  while (pending.length > 0) {
    const node = pending.pop();
    if (
      !isObject(node) ||
      visited.has(node) ||
      !('id' in node) ||
      typeof node.id !== 'string' ||
      !('type' in node) ||
      typeof node.type !== 'string' ||
      !('preview' in node) ||
      typeof node.preview !== 'string' ||
      !('timestamp' in node) ||
      typeof node.timestamp !== 'string' ||
      !('children' in node) ||
      !isUnknownArray(node.children) ||
      ('role' in node && node.role !== undefined && typeof node.role !== 'string') ||
      ('customType' in node && node.customType !== undefined && typeof node.customType !== 'string') ||
      ('conversationText' in node && node.conversationText !== undefined && typeof node.conversationText !== 'string') ||
      ('label' in node && node.label !== undefined && typeof node.label !== 'string') ||
      ('labelTimestamp' in node && node.labelTimestamp !== undefined && typeof node.labelTimestamp !== 'string')
    ) {
      return false;
    }
    visited.add(node);
    for (const child of node.children) {
      pending.push(child);
    }
  }
  return true;
}

function isTreeResponseData(data: unknown): data is GetTreeResponseData {
  return (
    isObject(data) &&
    'tree' in data &&
    Array.isArray(data.tree) &&
    data.tree.every(isTreeNode) &&
    'currentLeafId' in data &&
    (data.currentLeafId === null || typeof data.currentLeafId === 'string')
  );
}

export interface BranchTreeTransport {
  send(command: PimoteSessionSurfaceCommand): Promise<PimoteResponse>;
  onEvent(listener: (event: PimoteEvent) => void): () => void;
  onSessionUnavailable?: (listener: (sessionId: string) => void) => () => void;
}

export type BranchSearchScope = 'anchors' | 'all';

export interface BranchTreeState {
  open: boolean;
  sessionId: string | null;
  tree: Array<PimoteTreeNode>;
  currentLeafId: string | null;
  busy: boolean;
  expandedSegmentIds: ReadonlySet<string>;
  selectedId: string | null;
  searchQuery: string;
  searchScope: BranchSearchScope;
  searchMatches: Array<FindMatch>;
  focusedEntryId: string | null;
  error: string | null;
}

const EMPTY_SEGMENT_IDS: ReadonlySet<string> = new Set<string>();

function createBranchTreeState(sessionId: string | null): BranchTreeState {
  return {
    open: sessionId !== null,
    sessionId,
    tree: [],
    currentLeafId: null,
    busy: false,
    expandedSegmentIds: EMPTY_SEGMENT_IDS,
    selectedId: null,
    searchQuery: '',
    searchScope: 'anchors',
    searchMatches: [],
    focusedEntryId: null,
    error: null,
  };
}

/** Reactive state container keeping large immutable tree/match arrays raw (no deep Proxy). */
class ReactiveBranchTreeState implements BranchTreeState {
  open = $state(false);
  sessionId = $state<string | null>(null);
  tree = $state.raw<Array<PimoteTreeNode>>([]);
  currentLeafId = $state<string | null>(null);
  busy = $state(false);
  expandedSegmentIds = $state.raw<ReadonlySet<string>>(EMPTY_SEGMENT_IDS);
  selectedId = $state<string | null>(null);
  searchQuery = $state('');
  searchScope = $state<BranchSearchScope>('anchors');
  searchMatches = $state.raw<Array<FindMatch>>([]);
  focusedEntryId = $state<string | null>(null);
  error = $state<string | null>(null);
}

interface NavigationState {
  inProgress: boolean;
  summarizing: boolean;
  closeOnResync: boolean;
}

interface NavigationResult {
  cancelled: boolean;
  editorText?: string;
}

const navigationResult = (data: unknown): NavigationResult => {
  if (!data || typeof data !== 'object') {
    return { cancelled: false };
  }
  const value = data as { cancelled?: unknown; editorText?: unknown };
  const result: NavigationResult = { cancelled: value.cancelled === true };
  if (typeof value.editorText === 'string') {
    result.editorText = value.editorText;
  }
  return result;
};

function cloneTree(tree: ReadonlyArray<PimoteTreeNode>): Array<PimoteTreeNode> {
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local clone map, not reactive state
  const clones = new Map<PimoteTreeNode, PimoteTreeNode>();
  const requireClone = (node: PimoteTreeNode): PimoteTreeNode => {
    const clone = clones.get(node);
    if (!clone) {
      throw new Error('Tree clone is incomplete');
    }
    return clone;
  };
  const pending = [...tree];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node || clones.has(node)) {
      continue;
    }
    clones.set(node, { ...node, children: [] });
    pending.push(...node.children);
  }

  for (const [node, clone] of clones) {
    clone.children = node.children.map(requireClone);
  }
  return tree.map(requireClone);
}

function cloneSnapshot(snapshot: GetTreeResponseData): GetTreeResponseData {
  return { tree: cloneTree(snapshot.tree), currentLeafId: snapshot.currentLeafId };
}

function isConversationNode(node: PimoteTreeNode): boolean {
  return node.type === 'message' && (node.role === 'user' || node.role === 'assistant');
}

function conversationNodes(tree: ReadonlyArray<PimoteTreeNode>): Array<PimoteTreeNode> {
  const nodes: Array<PimoteTreeNode> = [];
  const pending = [...tree].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) {
      continue;
    }
    if (isConversationNode(node)) {
      nodes.push(node);
    }
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      pending.push(node.children[index]);
    }
  }
  return nodes;
}

function findMatches(nodes: ReadonlyArray<PimoteTreeNode>, query: string): Array<FindMatch> {
  if (!query) {
    return [];
  }
  const finder = createTextSearch(query);
  for (const node of nodes) {
    if (node.conversationText) {
      finder.search(node.conversationText, node.id, 0);
    }
    // Labels are message-level hits, not conversation blocks.
    if (node.label) {
      finder.search(node.label, node.id, -1);
    }
  }
  return finder.matches;
}

/** Coordinates the branch explorer's cached tree snapshot and navigation. */
export class BranchTreeStore {
  state: BranchTreeState = new ReactiveBranchTreeState();

  // The cache is deliberately private. Store operations replace immutable snapshots
  // and trees rather than mutating values shared with transport callers.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- internal snapshot cache, not reactive UI state
  private readonly cache = new Map<string, GetTreeResponseData & { sequence: number }>();
  private cacheSequence = 0;
  private readonly cacheVersions = new SvelteMap<string, number>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- internal navigation bookkeeping, not reactive UI state
  private readonly navigationBySession = new Map<string, NavigationState>();
  private openGeneration = 0;
  private cachedConversationTree: ReadonlyArray<PimoteTreeNode> | null = null;
  private cachedConversationNodes: Array<PimoteTreeNode> = [];
  private cachedAnchorKey: {
    tree: ReadonlyArray<PimoteTreeNode>;
    currentLeafId: string | null;
    expandedSegmentIds: ReadonlySet<string>;
  } | null = null;
  private cachedAnchorNodes: Array<PimoteTreeNode> = [];
  private readonly unsubscribeTransport: () => void;
  private readonly unsubscribeSessionUnavailable?: () => void;

  constructor(private readonly _transport: BranchTreeTransport) {
    this.unsubscribeTransport = _transport.onEvent((event) => this.receiveEvent(event));
    this.unsubscribeSessionUnavailable = _transport.onSessionUnavailable?.((sessionId) => this.evictSession(sessionId));
  }

  /** Return the reactive cache revision for a session surface. */
  cacheVersion(sessionId: string): number {
    return this.cacheVersions.get(sessionId) ?? 0;
  }

  /** Read a session snapshot without opening the explorer. */
  async load(sessionId: string): Promise<GetTreeResponseData | null> {
    const cached = this.cache.get(sessionId);
    if (cached) {
      if (this.state.sessionId === sessionId) {
        this.state.error = null;
      }
      return { tree: cached.tree, currentLeafId: cached.currentLeafId };
    }

    const sequence = ++this.cacheSequence;
    const generation = this.openGeneration;
    const version = this.cacheVersion(sessionId);
    let snapshot: GetTreeResponseData | null = null;
    let error: string | null = null;
    try {
      const response = await this._transport.send({ type: 'get_tree', sessionId });
      if (response.success && isTreeResponseData(response.data)) {
        snapshot = response.data;
      } else {
        error = response.error ?? 'Unable to load the branch tree.';
      }
    } catch (error_) {
      error = error_ instanceof Error ? error_.message : 'Unable to load the branch tree.';
    }

    if (this.cacheVersion(sessionId) !== version) {
      return this.load(sessionId);
    }
    const newer = this.cache.get(sessionId);
    if (newer && newer.sequence > sequence) {
      return { tree: newer.tree, currentLeafId: newer.currentLeafId };
    }
    if (generation === this.openGeneration && this.state.sessionId === sessionId) {
      this.state.error = error;
    }
    if (!snapshot) {
      return null;
    }
    const stored = cloneSnapshot(snapshot);
    this.cache.set(sessionId, { ...stored, sequence });
    return { tree: stored.tree, currentLeafId: stored.currentLeafId };
  }

  /** Open a tree, using a supplied snapshot or the per-surface cache. */
  open(sessionId: string, suppliedSnapshot?: GetTreeResponseData): Promise<void> {
    return this.openTree(sessionId, suppliedSnapshot);
  }

  /** Open the explorer and expose the segment containing an entry. */
  openFocused(sessionId: string, entryId: string, suppliedSnapshot?: GetTreeResponseData): Promise<void> {
    return this.openTree(sessionId, suppliedSnapshot, entryId);
  }

  private async openTree(sessionId: string, suppliedSnapshot?: GetTreeResponseData, entryId?: string): Promise<void> {
    this.resetExplorer(sessionId);
    const generation = this.openGeneration;
    let snapshot: GetTreeResponseData | null;
    if (suppliedSnapshot) {
      const stored = cloneSnapshot(suppliedSnapshot);
      this.cache.set(sessionId, { ...stored, sequence: ++this.cacheSequence });
      snapshot = stored;
    } else {
      snapshot = await this.load(sessionId);
    }
    if (!snapshot || generation !== this.openGeneration) {
      return;
    }

    this.state.tree = snapshot.tree;
    this.state.currentLeafId = snapshot.currentLeafId;
    this.state.selectedId = entryId ?? snapshot.currentLeafId;
    if (entryId !== undefined) {
      this.state.focusedEntryId = entryId;
      this.state.expandedSegmentIds = segmentsToExpose(snapshot.tree, entryId);
    }
  }

  close(): void {
    this.resetExplorer(null);
  }

  toggleSegment(segmentId: string): void {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- immutable set replaced wholesale in $state.raw
    const next = new Set(this.state.expandedSegmentIds);
    if (next.has(segmentId)) {
      next.delete(segmentId);
    } else {
      next.add(segmentId);
    }
    this.state.expandedSegmentIds = next;
    if (this.state.searchScope === 'anchors' && this.state.searchQuery.length > 0) {
      this.state.searchMatches = this.anchorMatches(this.state.searchQuery);
    }
  }

  select(entryId: string): void {
    this.state.selectedId = entryId;
  }

  /** Search visible anchors by conversation text and label. */
  setSearch(query: string): void {
    this.state.searchQuery = query;
    this.state.searchScope = 'anchors';
    this.state.searchMatches = this.anchorMatches(query);
  }

  /** Search all conversation text and labels; expose and select matching entries. */
  searchAll(query: string): void {
    this.state.searchQuery = query;
    this.state.searchScope = 'all';
    const matches = findMatches(this.getConversationNodes(this.state.tree), query);
    this.state.searchMatches = matches;

    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local match id set
    const matchingIds = new Set(matches.map((match) => match.messageKey));
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- immutable set replaced wholesale in $state.raw
    const expanded = new Set(this.state.expandedSegmentIds);
    for (const segmentId of segmentsToExposeMany(this.state.tree, matchingIds)) {
      expanded.add(segmentId);
    }
    this.state.expandedSegmentIds = expanded;
    this.state.selectedId = matchingIds.values().next().value ?? null;
  }

  /** Navigate with optional compaction. Failures set error and leave the explorer open. */
  async navigate(entryId: string, opts?: { compactionPrompt?: string }): Promise<{ cancelled: boolean; editorText?: string } | null> {
    const sessionId = this.state.sessionId;
    if (!sessionId) {
      this.state.error = 'No conversation is open.';
      return null;
    }
    return this.navigateInSession(sessionId, entryId, opts);
  }

  /** Navigate a session without opening or changing the explorer selection. */
  async navigateInSession(sessionId: string, entryId: string, opts?: { compactionPrompt?: string }): Promise<{ cancelled: boolean; editorText?: string } | null> {
    const command: NavigateTreeCommand = { type: 'navigate_tree', sessionId, targetId: entryId };
    if (opts) {
      command.summarize = true;
    }
    if (opts?.compactionPrompt) {
      command.customInstructions = opts.compactionPrompt;
      command.replaceInstructions = false;
    }

    const tracksBusy = this.state.open && this.state.sessionId === sessionId;
    if (tracksBusy) {
      this.state.busy = true;
    }
    if (this.state.sessionId === sessionId) {
      this.state.error = null;
    }
    try {
      const response = await this._transport.send(command);
      if (!response.success || !response.data) {
        if (this.state.sessionId === sessionId) {
          this.state.error = response.error ?? 'Navigation failed.';
        }
        this.clearNavigationFailure(sessionId);
        return null;
      }
      const result = navigationResult(response.data);
      if (result.cancelled) {
        this.clearNavigationFailure(sessionId);
      } else if (tracksBusy && this.state.sessionId === sessionId && !this.navigationBySession.get(sessionId)?.inProgress) {
        this.state.busy = false;
      }
      return result;
    } catch (error) {
      if (this.state.sessionId === sessionId) {
        this.state.error = error instanceof Error ? error.message : 'Navigation failed.';
      }
      this.clearNavigationFailure(sessionId);
      return null;
    }
  }

  async setLabel(entryId: string, label: string | undefined): Promise<void> {
    const sessionId = this.state.sessionId;
    if (!sessionId) {
      this.state.error = 'No conversation is open.';
      return;
    }

    const normalizedLabel = label === '' ? undefined : label;
    try {
      const command: SetTreeLabelCommand = { type: 'set_tree_label', sessionId, entryId };
      if (normalizedLabel !== undefined) {
        command.label = normalizedLabel;
      }
      const response = await this._transport.send(command);
      if (!response.success) {
        if (this.state.sessionId === sessionId) {
          this.state.error = response.error ?? 'Unable to set the branch label.';
        }
        return;
      }

      // eslint-disable-next-line svelte/prefer-svelte-reactivity -- one-shot timestamp string, not reactive state
      const labelTimestamp = new Date().toISOString();
      const cached = this.cache.get(sessionId);
      const active = this.state.sessionId === sessionId;
      if (!cached && !active) {
        return;
      }
      const nextTree = updateTreeNodeLabel(cached?.tree ?? this.state.tree, entryId, normalizedLabel, labelTimestamp);
      if (cached) {
        this.cache.set(sessionId, { ...cached, tree: nextTree, sequence: ++this.cacheSequence });
      }
      if (active) {
        this.state.error = null;
        this.state.tree = nextTree;
        if (this.state.searchQuery.length > 0) {
          this.state.searchMatches =
            this.state.searchScope === 'all' ? findMatches(this.getConversationNodes(this.state.tree), this.state.searchQuery) : this.anchorMatches(this.state.searchQuery);
        }
      }
    } catch (error) {
      if (this.state.sessionId === sessionId) {
        this.state.error = error instanceof Error ? error.message : 'Unable to set the branch label.';
      }
    }
  }

  private resetExplorer(sessionId: string | null): void {
    this.openGeneration += 1;
    Object.assign(this.state, createBranchTreeState(sessionId));
  }

  private getConversationNodes(tree: ReadonlyArray<PimoteTreeNode>): Array<PimoteTreeNode> {
    if (this.cachedConversationTree !== tree) {
      this.cachedConversationTree = tree;
      this.cachedConversationNodes = conversationNodes(tree);
    }
    return this.cachedConversationNodes;
  }

  private getAnchorNodes(): Array<PimoteTreeNode> {
    const { tree, currentLeafId, expandedSegmentIds } = this.state;
    const cached = this.cachedAnchorKey;
    if (cached && cached.tree === tree && cached.currentLeafId === currentLeafId && cached.expandedSegmentIds === expandedSegmentIds) {
      return this.cachedAnchorNodes;
    }
    const rows = buildBranchMap(tree, currentLeafId, expandedSegmentIds);
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local projection set
    const visibleIds = new Set(rows.filter((row) => row.kind === 'message').map((row) => row.id));
    this.cachedAnchorKey = { tree, currentLeafId, expandedSegmentIds };
    this.cachedAnchorNodes = this.getConversationNodes(tree).filter((node) => visibleIds.has(node.id));
    return this.cachedAnchorNodes;
  }

  private anchorMatches(query: string): Array<FindMatch> {
    if (query.length === 0) {
      return [];
    }
    return findMatches(this.getAnchorNodes(), query);
  }

  private clearNavigationFailure(sessionId: string): void {
    this.navigationBySession.delete(sessionId);
    if (this.state.sessionId === sessionId) {
      this.state.busy = false;
    }
  }

  private invalidateCache(sessionId: string): void {
    this.cache.delete(sessionId);
    this.cacheVersions.set(sessionId, this.cacheVersion(sessionId) + 1);
  }

  private evictSession(sessionId: string): void {
    this.cache.delete(sessionId);
    this.cacheVersions.delete(sessionId);
    this.navigationBySession.delete(sessionId);
    if (this.state.sessionId === sessionId) {
      this.close();
    }
  }

  private handleTreeNavigationStart(sessionId: string, summarizing: boolean): void {
    this.navigationBySession.set(sessionId, { inProgress: true, summarizing, closeOnResync: false });
    if (this.state.sessionId === sessionId) {
      this.state.busy = true;
    }
  }

  private handleTreeNavigationEnd(sessionId: string): void {
    this.navigationBySession.set(sessionId, { inProgress: false, summarizing: false, closeOnResync: true });
    if (this.state.sessionId === sessionId) {
      this.state.busy = false;
    }
  }

  private handleFullResync(sessionId: string): void {
    this.invalidateCache(sessionId);
    const navigation = this.navigationBySession.get(sessionId);
    if (!navigation) {
      return;
    }
    if (navigation.closeOnResync) {
      this.navigationBySession.delete(sessionId);
      if (this.state.sessionId === sessionId) {
        this.close();
      }
    } else if (this.state.sessionId === sessionId && navigation.inProgress && navigation.summarizing) {
      this.state.busy = true;
    }
  }

  private receiveEvent(input: PimoteEvent): void {
    if (input.type === 'session_closed') {
      this.evictSession(input.sessionId);
      return;
    }
    if (input.type === 'session_replaced') {
      this.evictSession(input.oldSessionId);
      return;
    }
    if (input.type === 'subagent_view_snapshot') {
      this.handleFullResync(input.childSessionId);
      return;
    }
    if (input.type === 'subagent_view_event') {
      const inner = input.event;
      if (inner.type === 'tree_navigation_start') {
        this.handleTreeNavigationStart(input.childSessionId, inner.summarizing);
      } else if (inner.type === 'tree_navigation_end') {
        this.handleTreeNavigationEnd(input.childSessionId);
      } else if (inner.type === 'agent_end') {
        this.invalidateCache(input.childSessionId);
      } else if (inner.type === 'full_resync') {
        this.handleFullResync(input.childSessionId);
      }
      return;
    }
    if (input.type === 'tree_navigation_start') {
      this.handleTreeNavigationStart(input.sessionId, input.summarizing);
      return;
    }
    if (input.type === 'tree_navigation_end') {
      this.handleTreeNavigationEnd(input.sessionId);
      return;
    }
    if (input.type === 'agent_end') {
      this.invalidateCache(input.sessionId);
      return;
    }
    if (input.type === 'full_resync') {
      this.handleFullResync(input.sessionId);
    }
  }
}

export const branchTreeStore = new BranchTreeStore({
  send: (command) => (command.sessionId ? sessionRegistry.sendSurfaceCommand(command.sessionId, { ...command }) : Promise.reject(new Error('sessionId is required'))),
  onEvent: (listener) => connection.onEvent(listener),
  onSessionUnavailable: (listener) => connection.onSessionUnavailable(listener),
});
