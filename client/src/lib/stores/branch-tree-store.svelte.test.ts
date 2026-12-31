import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PimoteCommand, PimoteEvent, PimoteResponse, PimoteTreeNode } from '@pimote/shared';
import { BranchTreeStore } from './branch-tree-store.svelte.js';
import type { BranchTreeTransport } from './branch-tree-store.svelte.js';

const TREE: Array<PimoteTreeNode> = [
  {
    id: 'u1',
    type: 'message',
    role: 'user',
    preview: 'Fix the retry test.',
    conversationText: 'Fix the retry test.',
    timestamp: '2026-04-11T10:00:00.000Z',
    children: [],
  },
];

function makeTransport() {
  const commands: Array<PimoteCommand> = [];
  let listener: ((event: PimoteEvent) => void) | null = null;
  let unavailableListener: ((conversationId: string) => void) | null = null;
  const transport: BranchTreeTransport = {
    send: vi.fn(async (command: PimoteCommand): Promise<PimoteResponse> => {
      commands.push(command);
      return { id: command.id ?? 'response', success: true, data: { tree: TREE, currentLeafId: 'u1' } };
    }),
    onEvent: vi.fn((next: (event: PimoteEvent) => void) => {
      listener = next;
      return () => {
        listener = null;
      };
    }),
    onConversationUnavailable: vi.fn((next: (conversationId: string) => void) => {
      unavailableListener = next;
      return () => {
        unavailableListener = null;
      };
    }),
  };
  return {
    transport,
    commands,
    emit(event: PimoteEvent) {
      listener?.(event);
    },
    emitUnavailable(conversationId: string) {
      unavailableListener?.(conversationId);
    },
  };
}

describe('BranchTreeStore', () => {
  let harness: ReturnType<typeof makeTransport>;
  let store: BranchTreeStore;

  beforeEach(() => {
    harness = makeTransport();
    store = new BranchTreeStore(harness.transport);
  });

  it('fetches a tree lazily and reuses the per-conversation snapshot cache', async () => {
    await store.open('conversation-1');
    await store.open('conversation-1');

    expect(harness.commands.filter((command) => command.type === 'get_tree')).toHaveLength(1);
    expect(store.state.tree).toEqual(TREE);
    expect(store.state.currentLeafId).toBe('u1');
  });

  it('clears explorer state on close and reuses the cached tree on reopen', async () => {
    await store.openFocused('conversation-1', 'u1');
    store.toggleSegment('segment-1');
    store.searchAll('retry');
    harness.emit({ type: 'tree_navigation_start', conversationId: 'conversation-1', cursor: 1, targetId: 'u1', summarizing: true });
    vi.mocked(harness.transport.send).mockResolvedValue({ id: 'failed', success: false, error: 'Unavailable' });
    await store.setLabel('u1', 'label');
    expect(store.state.error).toBe('Unavailable');
    expect(store.state.busy).toBe(true);
    const state = store.state;

    store.close();

    expect(state.open).toBe(false);
    expect(store.state).toMatchObject({
      open: false,
      conversationId: null,
      tree: [],
      currentLeafId: null,
      busy: false,
      selectedId: null,
      searchQuery: '',
      searchScope: 'anchors',
      searchMatches: [],
      focusedEntryId: null,
      error: null,
    });
    expect(store.state.expandedSegmentIds.size).toBe(0);

    await store.open('conversation-1');
    expect(store.state.error).toBeNull();
    expect(store.state.tree).toEqual(TREE);
    expect(store.state.currentLeafId).toBe('u1');
  });

  it('clears explorer state before fetching a different conversation', async () => {
    await store.openFocused('conversation-1', 'u1');
    store.toggleSegment('segment-1');
    store.searchAll('retry');
    harness.emit({ type: 'tree_navigation_start', conversationId: 'conversation-1', cursor: 1, targetId: 'u1', summarizing: true });
    vi.mocked(harness.transport.send).mockResolvedValueOnce({ id: 'failed', success: false, error: 'Unavailable' });
    await store.setLabel('u1', 'label');
    let resolveTree!: (response: PimoteResponse) => void;
    let stateAtRequest: { open: boolean; conversationId: string | null; tree: Array<PimoteTreeNode> } | undefined;
    vi.mocked(harness.transport.send).mockImplementationOnce(() => {
      stateAtRequest = { open: store.state.open, conversationId: store.state.conversationId, tree: store.state.tree };
      return new Promise((resolve) => {
        resolveTree = resolve;
      });
    });
    const state = store.state;

    const opening = store.open('conversation-2');

    expect(stateAtRequest).toEqual({ open: true, conversationId: 'conversation-2', tree: [] });
    expect(state.conversationId).toBe('conversation-2');
    expect(store.state).toMatchObject({
      open: true,
      conversationId: 'conversation-2',
      tree: [],
      currentLeafId: null,
      busy: false,
      selectedId: null,
      searchQuery: '',
      searchScope: 'anchors',
      searchMatches: [],
      focusedEntryId: null,
      error: null,
    });
    expect(store.state.expandedSegmentIds.size).toBe(0);
    resolveTree({ id: 'tree', success: true, data: { tree: TREE, currentLeafId: 'u1' } });
    await opening;
    expect(store.state.tree).toEqual(TREE);
  });

  it('does not reopen after a pending tree resolves following close', async () => {
    let resolveTree!: (response: PimoteResponse) => void;
    vi.mocked(harness.transport.send).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTree = resolve;
        }),
    );

    const opening = store.open('conversation-1');
    store.close();
    resolveTree({ id: 'tree', success: true, data: { tree: TREE, currentLeafId: 'u1' } });
    await opening;

    expect(store.state.open).toBe(false);
    expect(store.state.conversationId).toBeNull();
    expect(store.state.tree).toEqual([]);
    vi.mocked(harness.transport.send).mockResolvedValue({ id: 'failed', success: false, error: 'Unavailable' });
    await store.open('conversation-1');
    expect(store.state.tree).toEqual(TREE);
  });

  it('does not publish an older opening after the same conversation reopens', async () => {
    const responses: Array<(response: PimoteResponse) => void> = [];
    vi.mocked(harness.transport.send).mockImplementation(
      () =>
        new Promise((resolve) => {
          responses.push(resolve);
        }),
    );
    const older = store.openFocused('conversation-1', 'u1');
    store.close();
    const newer = store.openFocused('conversation-1', 'latest');
    const latestTree = [{ ...TREE[0], id: 'latest' }];

    responses[1]({ id: 'new', success: true, data: { tree: latestTree, currentLeafId: 'latest' } });
    await newer;
    responses[0]({ id: 'old', success: true, data: { tree: TREE, currentLeafId: 'u1' } });
    await older;

    expect(store.state.open).toBe(true);
    expect(store.state.conversationId).toBe('conversation-1');
    expect(store.state.tree).toEqual(latestTree);
    expect(store.state.currentLeafId).toBe('latest');
    expect(store.state.selectedId).toBe('latest');
    expect((await store.load('conversation-1'))?.tree).toEqual(latestTree);
  });

  it.each(['success', 'failure'])('keeps the latest snapshot after a stale background read ends in %s', async (outcome) => {
    let finish!: (response: PimoteResponse) => void;
    let fail!: (error: Error) => void;
    vi.mocked(harness.transport.send).mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
    );
    const older = store.load('conversation-1');
    const latest = await store.load('conversation-1');
    if (outcome === 'success') {
      finish({ id: 'old', success: true, data: { tree: [], currentLeafId: null } });
    } else {
      fail(new Error('stale request'));
    }
    expect(await older).toEqual(latest);
    expect(await store.load('conversation-1')).toEqual(latest);
  });

  it('loads deep trees within the server response contract without recursive validation', async () => {
    let tree: PimoteTreeNode = {
      id: 'u1',
      type: 'message',
      role: 'user',
      preview: 'Fix the retry test.',
      timestamp: '2026-04-11T10:00:00.000Z',
      children: [],
    };
    const depth = 10_000;
    for (let index = 0; index < depth; index += 1) {
      tree = {
        id: `deep-${index}`,
        type: 'message',
        role: 'user',
        preview: '',
        timestamp: '2026-04-11T10:00:00.000Z',
        children: [tree],
      };
    }
    vi.mocked(harness.transport.send).mockResolvedValue({ id: 'deep-tree', success: true, data: { tree: [tree], currentLeafId: tree.id } });

    await store.open('conversation-deep');

    let node = store.state.tree[0];
    let loadedDepth = 0;
    while (node?.children[0]) {
      node = node.children[0];
      loadedDepth += 1;
    }
    expect(loadedDepth).toBe(depth);
    expect(node.id).toBe('u1');
  });

  it('fetches a different conversation and focuses the requested message', async () => {
    await store.openFocused('conversation-2', 'u1');

    expect(harness.commands).toContainEqual(expect.objectContaining({ type: 'get_tree', conversationId: 'conversation-2' }));
    expect(store.state.conversationId).toBe('conversation-2');
    expect(store.state.focusedEntryId).toBe('u1');
    expect(store.state.selectedId).toBe('u1');
  });

  it('reports source ranges in both conversation text and branch labels', async () => {
    const root = { ...TREE[0], conversationText: 'İ find', label: 'İİ FIND' };
    await store.open('conversation-1', { tree: [root], currentLeafId: root.id });
    store.setSearch('find');
    expect(store.state.searchMatches).toEqual([
      { messageKey: root.id, blockIndex: 0, offset: 2, length: 4 },
      { messageKey: root.id, blockIndex: -1, offset: 3, length: 4 },
    ]);
  });

  it('exposes hidden focus targets and searches visible anchors before full text and labels', async () => {
    const leaf = { ...TREE[0], id: 'last', conversationText: 'Last anchor', preview: 'Last anchor' };
    const hidden = { ...TREE[0], id: 'hidden', conversationText: 'Hidden needle', label: 'secret label', children: [leaf] };
    const first = { ...TREE[0], id: 'first', children: [hidden] };
    vi.mocked(harness.transport.send).mockResolvedValue({ id: 'tree', success: true, data: { tree: [first], currentLeafId: 'last' } });
    await store.open('conversation-1');
    store.setSearch('needle');
    expect(store.state.searchMatches).toEqual([]);
    store.searchAll('needle');
    expect(store.state.searchMatches.map((match) => match.messageKey)).toContain('hidden');
    expect(store.state.selectedId).toBe('hidden');
    expect(store.state.expandedSegmentIds.size).toBeGreaterThan(0);
    store.searchAll('secret');
    expect(store.state.searchMatches.map((match) => match.messageKey)).toContain('hidden');
    await store.openFocused('conversation-1', 'hidden');
    expect(store.state.selectedId).toBe('hidden');
    expect(store.state.expandedSegmentIds.size).toBeGreaterThan(0);
    store.setSearch('secret');
    expect(store.state.searchMatches.map((match) => match.messageKey)).toContain('hidden');
  });

  it.each(['response', 'rejection'])('keeps the explorer open and reports %s failures on open and navigate', async (failure) => {
    if (failure === 'response') {
      vi.mocked(harness.transport.send).mockResolvedValue({ id: 'failed', success: false, error: 'Unavailable' });
    } else {
      vi.mocked(harness.transport.send).mockRejectedValue(new Error('Unavailable'));
    }
    await store.open('conversation-1').catch(() => {});
    expect(store.state.open).toBe(true);
    expect(store.state.error).toBeTruthy();
    vi.mocked(harness.transport.send).mockResolvedValue({ id: 'ok', success: true, data: { tree: TREE, currentLeafId: 'u1' } });
    await store.open('conversation-1');
    if (failure === 'response') {
      vi.mocked(harness.transport.send).mockResolvedValue({ id: 'failed', success: false, error: 'Unavailable' });
    } else {
      vi.mocked(harness.transport.send).mockRejectedValue(new Error('Unavailable'));
    }
    await store.navigate('u1').catch(() => {});
    expect(store.state.open).toBe(true);
    expect(store.state.error).toBeTruthy();
  });

  it('tracks segment expansion, selection, and anchor-first search', () => {
    store.toggleSegment('segment-1');
    expect(store.state.expandedSegmentIds).toEqual(new Set(['segment-1']));

    store.select('u1');
    expect(store.state.selectedId).toBe('u1');

    store.setSearch('retry');
    expect(store.state.searchQuery).toBe('retry');
    expect(store.state.searchScope).toBe('anchors');

    store.searchAll('retry');
    expect(store.state.searchQuery).toBe('retry');
    expect(store.state.searchScope).toBe('all');
  });

  it('sends one-click redo without compaction and explicit compaction options', async () => {
    store.state.conversationId = 'conversation-1';

    await store.navigate('u1');
    await store.navigate('u1', { compactionPrompt: '' });
    await store.navigate('u1', { compactionPrompt: 'Keep the retry diagnosis.' });

    expect(harness.commands).toEqual([
      expect.objectContaining({ type: 'navigate_tree', conversationId: 'conversation-1', targetId: 'u1' }),
      expect.objectContaining({ type: 'navigate_tree', conversationId: 'conversation-1', targetId: 'u1', summarize: true }),
      expect.objectContaining({
        type: 'navigate_tree',
        conversationId: 'conversation-1',
        targetId: 'u1',
        summarize: true,
        customInstructions: 'Keep the retry diagnosis.',
        replaceInstructions: false,
      }),
    ]);
    expect(harness.commands[0]).not.toHaveProperty('summarize');
  });

  it('updates labels through the tree command and preserves an empty label as a clear', async () => {
    store.state.conversationId = 'conversation-1';

    await store.setLabel('u1', 'important branch');
    await store.setLabel('u1', undefined);

    expect(harness.commands[0]).toEqual(expect.objectContaining({ type: 'set_tree_label', conversationId: 'conversation-1', entryId: 'u1', label: 'important branch' }));
    expect(harness.commands[1]).toEqual(expect.objectContaining({ type: 'set_tree_label', conversationId: 'conversation-1', entryId: 'u1' }));
    expect((harness.commands[1] as { label?: string }).label).toBeUndefined();
  });

  it('does not restore an invalidated tree when an earlier label request finishes', async () => {
    await store.open('conversation-1');
    let finish!: (response: PimoteResponse) => void;
    vi.mocked(harness.transport.send).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const labeling = store.setLabel('u1', 'checkpoint');
    harness.emit({ type: 'agent_end', conversationId: 'conversation-1', cursor: 1 });
    await store.open('conversation-2', { tree: [{ ...TREE[0], id: 'other' }], currentLeafId: 'other' });
    finish({ id: 'label', success: true });
    await labeling;
    expect((await store.load('conversation-1'))?.tree).toEqual(TREE);
    expect(store.state.currentLeafId).toBe('other');
  });

  it.each(['root', 'child'] as const)('%s resync refreshes the tree and closes a completed navigation', async (kind) => {
    const conversationId = kind === 'root' ? 'root' : 'child';
    await store.open(conversationId);
    const emit = (event: PimoteEvent) =>
      harness.emit(
        kind === 'root'
          ? event
          : ({
              type: 'subagent_view_event',
              conversationId: 'root',
              childConversationId: 'child',
              path: ['worker'],
              incarnation: 'inc',
              viewCursor: 1,
              event,
            } as PimoteEvent),
      );
    emit({ type: 'tree_navigation_start', conversationId, cursor: 1, targetId: 'u1', summarizing: true });
    expect(store.state.busy).toBe(true);
    emit({ type: 'tree_navigation_end', conversationId, cursor: 2 });
    expect(store.state.busy).toBe(false);
    emit({ type: 'full_resync', conversationId, state: {} as never, messages: [] });
    expect(store.state.open).toBe(false);

    const updated = { ...TREE[0], id: 'new-leaf', conversationText: 'New continuation.' };
    vi.mocked(harness.transport.send).mockResolvedValue({ id: 'refreshed', success: true, data: { tree: [updated], currentLeafId: 'new-leaf' } });
    await store.open(conversationId);
    expect(store.state.currentLeafId).toBe('new-leaf');
    expect(store.state.tree[0].conversationText).toBe('New continuation.');
  });

  it('evicts cached trees, versions, and navigation state when conversations close, replace, or become unavailable', async () => {
    await store.open('s-closed');
    harness.emit({ type: 'agent_end', conversationId: 's-closed', cursor: 1 });
    expect(store.cacheVersion('s-closed')).toBe(1);
    await store.open('s-closed');
    harness.emit({ type: 'conversation_closed', conversationId: 's-closed' });
    expect(store.state.open).toBe(false);
    expect(store.cacheVersion('s-closed')).toBe(0);
    await store.load('s-closed');
    expect(harness.commands.filter((c) => c.type === 'get_tree' && c.conversationId === 's-closed')).toHaveLength(3);

    await store.open('s-old');
    harness.emit({ type: 'conversation_replaced', oldConversationId: 's-old', newConversationId: 's-new', workspace: {} as never });
    expect(store.state.open).toBe(false);
    await store.load('s-old');
    expect(harness.commands.filter((c) => c.type === 'get_tree' && c.conversationId === 's-old')).toHaveLength(2);

    await store.open('s-unavail');
    harness.emitUnavailable('s-unavail');
    expect(store.state.open).toBe(false);
    await store.load('s-unavail');
    expect(harness.commands.filter((c) => c.type === 'get_tree' && c.conversationId === 's-unavail')).toHaveLength(2);
  });
});
