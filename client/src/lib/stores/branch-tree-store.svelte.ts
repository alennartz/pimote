import type { GetTreeResponseData, NavigateTreeCommand, PimoteEvent, PimoteResponse, PimoteSessionSurfaceCommand, PimoteTreeNode, SetTreeLabelCommand } from '@pimote/shared';
import type { FindMatch } from '$lib/conversation-find.js';
import { buildBranchMap, segmentsToExpose, segmentsToExposeMany } from '$lib/branch-tree.js';
import { updateTreeNodeLabel } from '$lib/tree-dialog-utils.js';
import { SvelteDate, SvelteMap, SvelteSet } from 'svelte/reactivity';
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
  const visited = new SvelteSet<object>();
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
  const clones = new SvelteMap<PimoteTreeNode, PimoteTreeNode>();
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
  if (query.length === 0) {
    return [];
  }
  const normalized = query.toLowerCase();
  const matches: Array<FindMatch> = [];

  for (const node of nodes) {
    const text = node.conversationText ?? '';
    const normalizedText = text.toLowerCase();
    let offset = normalizedText.indexOf(normalized);
    while (offset !== -1) {
      matches.push({ messageKey: node.id, blockIndex: 0, offset, length: query.length });
      offset = normalizedText.indexOf(normalized, offset + Math.max(query.length, 1));
    }

    const label = node.label ?? '';
    const normalizedLabel = label.toLowerCase();
    offset = normalizedLabel.indexOf(normalized);
    while (offset !== -1) {
      // Labels are message-level hits. They do not identify a conversation block.
      matches.push({ messageKey: node.id, blockIndex: -1, offset, length: query.length });
      offset = normalizedLabel.indexOf(normalized, offset + Math.max(query.length, 1));
    }
  }

  return matches;
}

/** Coordinates the branch explorer's cached tree snapshot and navigation. */
export class BranchTreeStore {
  state: BranchTreeState = $state({
    open: false,
    sessionId: null,
    tree: [],
    currentLeafId: null,
    busy: false,
    expandedSegmentIds: new SvelteSet<string>(),
    selectedId: null,
    searchQuery: '',
    searchScope: 'anchors',
    searchMatches: [],
    focusedEntryId: null,
    error: null,
  });

  // The cache is deliberately private. Store operations replace snapshots and trees
  // rather than mutating values shared with transport callers.
  private readonly cache = new SvelteMap<string, GetTreeResponseData>();
  private readonly cacheVersions = new SvelteMap<string, number>();
  private readonly navigationBySession = new SvelteMap<string, NavigationState>();
  private openGeneration = 0;
  private readonly unsubscribeTransport: () => void;

  constructor(private readonly _transport: BranchTreeTransport) {
    this.unsubscribeTransport = _transport.onEvent((event) => this.receiveEvent(event));
  }

  /** Return the reactive cache revision for a session surface. */
  cacheVersion(sessionId: string): number {
    return this.cacheVersions.get(sessionId) ?? 0;
  }

  /** Read a session snapshot without opening the explorer. */
  async load(sessionId: string): Promise<GetTreeResponseData | null> {
    const key = sessionId;
    const cached = this.cache.get(key);
    if (cached) {
      if (this.state.sessionId === sessionId) {
        this.state.error = null;
      }
      return cloneSnapshot(cached);
    }

    const requestVersion = this.cacheVersion(sessionId);
    try {
      const response = await this._transport.send({ type: 'get_tree', sessionId });
      if (this.cacheVersion(sessionId) !== requestVersion) {
        return await this.load(sessionId);
      }
      if (!response.success || !response.data) {
        if (this.state.sessionId === sessionId) {
          this.state.error = response.error ?? 'Unable to load the branch tree.';
        }
        return null;
      }
      if (!isTreeResponseData(response.data)) {
        if (this.state.sessionId === sessionId) {
          this.state.error = 'Unable to load the branch tree.';
        }
        return null;
      }
      const data = response.data;
      const snapshot = cloneSnapshot(data);
      this.cache.set(key, snapshot);
      if (this.state.sessionId === sessionId) {
        this.state.error = null;
      }
      return cloneSnapshot(snapshot);
    } catch (error) {
      if (this.cacheVersion(sessionId) !== requestVersion) {
        return this.load(sessionId);
      }
      if (this.state.sessionId === sessionId) {
        this.state.error = error instanceof Error ? error.message : 'Unable to load the branch tree.';
      }
      return null;
    }
  }

  /** Open a tree, using a supplied snapshot or the per-surface cache. */
  async open(sessionId: string, suppliedSnapshot?: GetTreeResponseData): Promise<void> {
    this.resetForOpen(sessionId);
    const generation = this.openGeneration;
    if (suppliedSnapshot) {
      this.cache.set(sessionId, cloneSnapshot(suppliedSnapshot));
    }

    const snapshot = suppliedSnapshot ? cloneSnapshot(suppliedSnapshot) : await this.load(sessionId);
    if (!snapshot || generation !== this.openGeneration || !this.state.open || this.state.sessionId !== sessionId) {
      return;
    }
    this.publishSnapshot(sessionId, snapshot);
  }

  /** Open the explorer and expose the segment containing an entry. */
  async openFocused(sessionId: string, entryId: string, suppliedSnapshot?: GetTreeResponseData): Promise<void> {
    await this.open(sessionId, suppliedSnapshot);
    if (!this.state.open || this.state.sessionId !== sessionId || this.state.error) {
      return;
    }

    this.state.focusedEntryId = entryId;
    this.state.selectedId = entryId;
    this.state.expandedSegmentIds = new SvelteSet(segmentsToExpose(this.state.tree, entryId));
  }

  close(): void {
    this.openGeneration += 1;
    this.state.open = false;
    this.state.sessionId = null;
    this.state.tree = [];
    this.state.currentLeafId = null;
    this.state.busy = false;
    this.state.expandedSegmentIds = new SvelteSet();
    this.state.selectedId = null;
    this.state.searchQuery = '';
    this.state.searchScope = 'anchors';
    this.state.searchMatches = [];
    this.state.focusedEntryId = null;
    this.state.error = null;
  }

  toggleSegment(segmentId: string): void {
    const next = new SvelteSet(this.state.expandedSegmentIds);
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
    const matches = findMatches(conversationNodes(this.state.tree), query);
    this.state.searchMatches = matches;

    const matchingIds = new SvelteSet(matches.map((match) => match.messageKey));
    const expanded = new SvelteSet(this.state.expandedSegmentIds);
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
      this.state.error = 'No session is open.';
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
      this.state.error = 'No session is open.';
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

      const labelTimestamp = new SvelteDate().toISOString();
      const key = sessionId;
      const cached = this.cache.get(key);
      const baseTree = cached?.tree ?? this.state.tree;
      const nextTree = updateTreeNodeLabel(baseTree, entryId, normalizedLabel, labelTimestamp);
      const snapshot = {
        tree: nextTree,
        currentLeafId: cached ? cached.currentLeafId : this.state.currentLeafId,
      };
      this.cache.set(key, snapshot);
      if (this.state.sessionId === sessionId) {
        this.state.tree = cloneTree(nextTree);
        if (this.state.searchQuery.length > 0) {
          this.state.searchMatches =
            this.state.searchScope === 'all' ? findMatches(conversationNodes(this.state.tree), this.state.searchQuery) : this.anchorMatches(this.state.searchQuery);
        }
      }
      if (this.state.sessionId === sessionId) {
        this.state.error = null;
      }
    } catch (error) {
      if (this.state.sessionId === sessionId) {
        this.state.error = error instanceof Error ? error.message : 'Unable to set the branch label.';
      }
    }
  }

  private resetForOpen(sessionId: string): void {
    this.openGeneration += 1;
    this.state.open = true;
    this.state.sessionId = sessionId;
    this.state.tree = [];
    this.state.currentLeafId = null;
    this.state.busy = false;
    this.state.expandedSegmentIds = new SvelteSet();
    this.state.selectedId = null;
    this.state.searchQuery = '';
    this.state.searchScope = 'anchors';
    this.state.searchMatches = [];
    this.state.focusedEntryId = null;
    this.state.error = null;
  }

  private publishSnapshot(sessionId: string, snapshot: GetTreeResponseData): void {
    this.state.tree = cloneTree(snapshot.tree);
    this.state.currentLeafId = snapshot.currentLeafId;
    this.state.selectedId = snapshot.currentLeafId;
    this.state.error = null;
  }

  private anchorMatches(query: string): Array<FindMatch> {
    if (query.length === 0) {
      return [];
    }
    const rows = buildBranchMap(this.state.tree, this.state.currentLeafId, this.state.expandedSegmentIds);
    const visibleIds = new SvelteSet(rows.filter((row) => row.kind === 'message').map((row) => row.id));
    return findMatches(
      conversationNodes(this.state.tree).filter((node) => visibleIds.has(node.id)),
      query,
    );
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

  private receiveEvent(input: PimoteEvent): void {
    const event: PimoteEvent =
      input.type === 'subagent_view_event'
        ? { ...input.event, sessionId: input.childSessionId }
        : input.type === 'subagent_view_snapshot'
          ? { ...input, type: 'full_resync', sessionId: input.childSessionId }
          : input;
    if (!('sessionId' in event) || typeof event.sessionId !== 'string') {
      return;
    }
    const sessionId = event.sessionId;
    if (event.type === 'tree_navigation_start') {
      this.navigationBySession.set(sessionId, { inProgress: true, summarizing: event.summarizing, closeOnResync: false });
      if (this.state.sessionId === sessionId) {
        this.state.busy = true;
      }
      return;
    }
    if (event.type === 'tree_navigation_end') {
      this.navigationBySession.set(sessionId, { inProgress: false, summarizing: false, closeOnResync: true });
      if (this.state.sessionId === sessionId) {
        this.state.busy = false;
      }
      return;
    }
    if (event.type === 'agent_end') {
      this.invalidateCache(sessionId);
      return;
    }
    if (event.type !== 'full_resync') {
      return;
    }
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
}

export const branchTreeStore = new BranchTreeStore({
  send: (command) => (command.sessionId ? sessionRegistry.sendSurfaceCommand(command.sessionId, { ...command }) : Promise.reject(new Error('sessionId is required'))),
  onEvent: (listener) => connection.onEvent(listener),
});
