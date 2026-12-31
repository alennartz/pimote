import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type {
  AgentPath,
  BorrowedAgentSession,
  SubagentBoardPost,
  SubagentBoards,
  SubagentCapabilities,
  SubagentLease,
  SubagentLeaseEvent,
  SubagentNodeSnapshot,
  SubagentPresentationProvider,
  SubagentRuntimeRef,
  SubagentTopologyEvent,
  SubagentTopologySnapshot,
} from '@pimote/sdk/subagents';
import type { IncomingSdkEvent } from './event-buffer.js';
import { createSubagentHost, subagentViewErrorCode } from './subagent-host.js';
import type { SubagentHostEvent, SubagentViewChange, SubagentViewObserver } from './subagent-host.js';
import { ChangeTranscriptReader } from './conversation-change-history/transcript.js';
import type { ChangeHistory } from './conversation-change-history/log.js';

const worker: AgentPath = ['worker'];
const scout: AgentPath = ['worker', 'scout'];
const other: AgentPath = ['other'];
const key = (path: AgentPath) => JSON.stringify(path);
const isUnder = (prefix: AgentPath, path: AgentPath) => prefix.length <= path.length && prefix.every((part, index) => path[index] === part);

const LINGER_MS = 1000;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function node(path: AgentPath, conversationId: string, incarnation = `${path.join('/')}-incarnation`): SubagentNodeSnapshot {
  return {
    path,
    incarnation,
    conversationId,
    state: 'idle',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
    channels: ['parent'],
    waitingFor: [],
    hasSubgroup: false,
    held: false,
  };
}

function assistant(text: string): AgentMessage {
  return { role: 'assistant', content: [{ type: 'text', text }], timestamp: 1 } as AgentMessage;
}

/** A borrowed child runtime with enough native behavior for a conversation surface. */
function fakeConversation(conversationId: string, cwd = '/workspace') {
  const listeners = new Set<(event: IncomingSdkEvent) => void>();
  const messages: Array<AgentMessage> = [];
  const entries = () =>
    messages.map((message, index) => ({
      type: 'message',
      id: `${conversationId}-${index}`,
      parentId: index ? `${conversationId}-${index - 1}` : null,
      timestamp: '2026-01-01T00:00:00.000Z',
      message,
    }));
  const emit = (event: IncomingSdkEvent) => {
    if (event.type === 'message_end') {
      messages.push(event.message);
    }
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  };
  const session = {
    sessionId: conversationId,
    sessionFile: undefined,
    messages,
    model: null,
    thinkingLevel: 'off',
    isStreaming: false,
    isIdle: true,
    isCompacting: false,
    isBashRunning: false,
    state: { streamingMessage: undefined, pendingToolCalls: new Set<string>(), errorMessage: undefined },
    sessionManager: { getEntries: entries, getBranch: entries, buildContextEntries: entries, getTree: () => [], getLeafId: () => null, getCwd: () => cwd },
    subscribe(listener: (event: IncomingSdkEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    clearQueue: () => ({ steering: [], followUp: [] }),
    getContextUsage: () => null,
    getSessionStats: () => ({ cost: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
  } as unknown as BorrowedAgentSession;
  return { session, say: (text: string) => emit({ type: 'message_end', message: assistant(text) }) };
}

type FakeConversation = ReturnType<typeof fakeConversation>;

const capabilities: SubagentCapabilities = {
  operations: ['prompt', 'state', 'meta', 'tree'],
  getSettings: () => ({ availableThinkingLevels: [], autoCompactionEnabled: false }),
  getCommands: () => [],
};

type LeaseRecord = { path: AgentPath; notify: (event: SubagentLeaseEvent) => void; released: boolean };

function fakeProvider(options: { ready?: boolean } = {}) {
  let sequence = 0;
  let ready = options.ready ?? true;
  const nodes = new Map<string, SubagentNodeSnapshot>();
  const conversations = new Map<string, FakeConversation>();
  const listeners = new Set<(event: SubagentTopologyEvent) => void>();
  const leases: Array<LeaseRecord> = [];
  type SnapshotHook = { capture: () => void; afterCapture?: () => void; fail?: boolean };
  const hooks = { snapshot: undefined as SnapshotHook | undefined };
  let acquireGate: { entered: () => void; release: Promise<void> } | undefined;

  const emit = (event: Omit<SubagentTopologyEvent, 'sequence'> & Partial<Pick<SubagentTopologyEvent, 'sequence'>>) => {
    const full = { ...event, sequence: ++sequence } as SubagentTopologyEvent;
    for (const listener of Array.from(listeners)) {
      listener(full);
    }
    return full;
  };

  const add = (path: AgentPath, conversationId: string) => {
    const native = fakeConversation(conversationId);
    conversations.set(key(path), native);
    nodes.set(key(path), node(path, conversationId));
    return native;
  };

  const shutdown = vi.fn();
  const teardown = vi.fn(async (ref: SubagentRuntimeRef) => ({ path: ref.path, removed: true, reason: 'removed' as const }));
  const stop = vi.fn(async () => undefined);
  const setHold = vi.fn(async () => undefined);
  const resurrect = vi.fn(async () => ({ path: [] }));

  const provider: SubagentPresentationProvider & { shutdown: () => void } = {
    snapshot(): SubagentTopologySnapshot {
      const hook = hooks.snapshot;
      if (hook?.fail) {
        hook.fail = false;
        throw new Error('snapshot failed');
      }
      hook?.capture();
      const captured = { sequence, ready, nodes: [...nodes.values()] };
      hook?.afterCapture?.();
      return captured;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    presenters: { toolNames: [], customTypes: [], presentToolCall: () => undefined, presentMessage: () => undefined, runningToolProgress: () => undefined },
    async acquire(ref): Promise<SubagentLease> {
      const gate = acquireGate;
      if (gate) {
        gate.entered();
        await gate.release;
      }
      const current = conversations.get(key(ref.path));
      if (!current || nodes.get(key(ref.path))?.incarnation !== ref.incarnation) {
        throw new Error('unavailable');
      }
      const subscriptions = new Set<(event: SubagentLeaseEvent) => void>();
      let session = current.session;
      const record: LeaseRecord = {
        path: ref.path,
        released: false,
        notify: (event) => {
          if (event.kind === 'rebound') {
            session = event.session;
          }
          for (const listener of Array.from(subscriptions)) {
            listener(event);
          }
        },
      };
      leases.push(record);
      return {
        path: ref.path,
        incarnation: ref.incarnation,
        capabilities,
        get session() {
          if (record.released) {
            throw new Error('lease released');
          }
          return session;
        },
        subscribe(listener) {
          subscriptions.add(listener);
          return () => subscriptions.delete(listener);
        },
        release() {
          record.released = true;
        },
      };
    },
    teardown,
    stop,
    setHold,
    resurrect,
    shutdown,
  };

  return {
    provider,
    add,
    emit,
    hooks,
    conversations,
    session: (path: AgentPath) => conversations.get(key(path))!,
    incarnation: (path: AgentPath) => nodes.get(key(path))!.incarnation,
    setReady() {
      ready = true;
      emit({ kind: 'ready' });
    },
    remove(path: AgentPath) {
      const removed = nodes.get(key(path))!;
      for (const stored of Array.from(nodes.keys())) {
        if (isUnder(path, JSON.parse(stored))) {
          nodes.delete(stored);
        }
      }
      emit({ kind: 'node_removed', node: removed, reason: 'removed' });
    },
    replace(path: AgentPath, conversationId: string, cwd?: string, leaseFirst = false) {
      const previous = conversations.get(key(path))!;
      const replacement = fakeConversation(conversationId, cwd);
      conversations.set(key(path), replacement);
      const current = nodes.get(key(path))!;
      nodes.set(key(path), { ...current, conversationId });
      const topology = () =>
        emit({ kind: 'runtime_replaced', path, incarnation: current.incarnation, oldConversationId: previous.session.sessionId, newConversationId: conversationId });
      const rebound = () => {
        for (const lease of leases) {
          if (!lease.released && key(lease.path) === key(path)) {
            lease.notify({ kind: 'rebound', session: replacement.session, capabilities });
          }
        }
      };
      if (leaseFirst) {
        rebound();
        topology();
      } else {
        topology();
        rebound();
      }
      return replacement;
    },
    blockAcquire() {
      const entered = deferred();
      const release = deferred();
      acquireGate = { entered: entered.resolve, release: release.promise };
      return {
        entered: entered.promise,
        release: () => {
          acquireGate = undefined;
          release.resolve();
        },
      };
    },
    /** Leases acquired for a path that are not released yet. */
    liveLeases: (path: AgentPath) => leases.filter((lease) => !lease.released && key(lease.path) === key(path)).length,
    acquiredLeases: (path: AgentPath) => leases.filter((lease) => key(lease.path) === key(path)).length,
  };
}

type Delivery = { change: SubagentViewChange; path: AgentPath; incarnation: string; viewCursor: number; viewGeneration: string };

function observer(clientId: string) {
  const deliveries: Array<Delivery> = [];
  let failing = false;
  const connection: SubagentViewObserver & { deliveries: Array<Delivery>; fail(): void; recover(): void } = {
    clientId,
    deliveries,
    fail() {
      failing = true;
    },
    recover() {
      failing = false;
    },
    deliver(change, path, incarnation, viewCursor, viewGeneration) {
      if (failing) {
        return false;
      }
      deliveries.push({ change, path, incarnation, viewCursor, viewGeneration });
      return true;
    },
  };
  return connection;
}

type Observer = ReturnType<typeof observer>;

/** Assistant texts this connection received as live or replayed events. */
function receivedTexts(connection: Observer): Array<string> {
  return connection.deliveries.flatMap(({ change }) => {
    if (change.type !== 'event') {
      return [];
    }
    const events = change.event.type === 'buffered_events' ? change.event.events : [change.event];
    return events.flatMap((event) =>
      event.type === 'message_end' ? event.message.content.flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])) : [],
    );
  });
}

function closures(connection: Observer, path?: AgentPath) {
  return connection.deliveries.flatMap((delivery) => (delivery.change.type === 'closed' && (!path || key(delivery.path) === key(path)) ? [delivery.change.reason] : []));
}

async function expectViewError(promise: Promise<unknown>, code: 'subagent_view_retry' | 'subagent_view_unavailable') {
  const error = await promise.then(
    () => undefined,
    (error_: unknown) => error_,
  );
  expect(error, `expected ${code}`).toBeDefined();
  expect(subagentViewErrorCode(error)).toBe(code);
}

function setup(options: { ready?: boolean } = {}) {
  const fake = fakeProvider(options);
  fake.add(worker, 'worker-1');
  fake.add(scout, 'scout-1');
  fake.add(other, 'other-1');
  const parentEvents: Array<SubagentHostEvent> = [];
  const host = createSubagentHost({ provider: fake.provider, emitParentEvent: (event) => parentEvents.push(event), lingerMs: LINGER_MS });
  return { fake, host, parentEvents };
}

async function started(options: { ready?: boolean } = {}) {
  const context = setup(options);
  await context.host.start();
  return context;
}

const getState = { type: 'get_state' } as const;

function view(fake: ReturnType<typeof fakeProvider>, path: AgentPath, expectedConversationId = fake.session(path).session.sessionId) {
  return { path, incarnation: fake.incarnation(path), expectedConversationId };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('passive subagent snapshots', () => {
  it('includes only the current reply tail and releases the child without opening a view', async () => {
    vi.useFakeTimers();
    const { fake, host } = await started();
    const runtime = fake.session(worker);
    runtime.say('Previous assignment');
    runtime.session.messages.push({ role: 'user', content: 'New assignment', timestamp: 2 });
    runtime.say('Checking totals');
    fake.emit({ kind: 'node_updated', node: { ...node(worker, 'worker-1'), state: 'running' } });
    const watch = new AbortController();
    const publish = vi.fn();
    await host.watchStep(view(fake, worker), watch.signal, publish);
    expect(publish).toHaveBeenCalledWith({ block: { type: 'text', text: 'Checking totals' } });
    runtime.say('First draft');
    runtime.say('Reviewing changes');
    await vi.advanceTimersByTimeAsync(300);
    expect(publish).toHaveBeenLastCalledWith({
      block: { type: 'text', text: 'Reviewing changes' },
      preceding: [
        { type: 'text', text: 'Checking totals' },
        { type: 'text', text: 'First draft' },
      ],
    });
    watch.abort();
    expect(fake.liveLeases(worker)).toBe(0);
    runtime.say('Not watching');
    await vi.advanceTimersByTimeAsync(300);
    expect(publish).toHaveBeenCalledTimes(2);
    await host.shutdown();
  });

  it('cannot follow a replacement runtime through a previous watch', async () => {
    const { fake, host } = await started();
    fake.emit({ kind: 'node_updated', node: { ...node(worker, 'worker-1'), state: 'running' } });
    const watch = new AbortController();
    const publish = vi.fn();
    const target = view(fake, worker);
    await host.watchStep(target, watch.signal, publish);
    fake.replace(worker, 'worker-2');
    expect(fake.liveLeases(worker)).toBe(0);
    expect(publish).toHaveBeenLastCalledWith(null);
    await expect(host.watchStep(target, watch.signal, publish)).rejects.toThrow();
    await host.shutdown();
  });
});

describe('SubagentHost topology', () => {
  it('delivers every topology event after the snapshot once and none it already includes', async () => {
    const { fake, host, parentEvents } = setup();
    const extra = node(['late'], 'late-1');
    let included: SubagentTopologyEvent | undefined;
    let missed: SubagentTopologyEvent | undefined;
    fake.hooks.snapshot = {
      // Included in the snapshot: the host must not forward it again.
      capture: () => {
        fake.add(['early'], 'early-1');
        included = fake.emit({ kind: 'node_added', node: node(['early'], 'early-1') });
      },
      // Emitted after the snapshot captured its state: the host must forward it.
      afterCapture: () => {
        fake.hooks.snapshot = undefined;
        missed = fake.emit({ kind: 'node_added', node: { ...extra } });
      },
    };

    await host.start();
    const later = fake.emit({ kind: 'node_updated', node: { ...extra, state: 'running' } });

    expect(parentEvents).not.toContainEqual(included);
    expect(parentEvents).toEqual([missed, later]);
    expect(host.snapshot().nodes.map((item) => item.path)).toEqual(expect.arrayContaining([['early'], ['late']]));
    expect(host.snapshot().nodes).toContainEqual(expect.objectContaining({ path: ['late'], state: 'running' }));
    expect(host.snapshot().sequence).toBe(later.sequence);
  });

  it('retries both subscriptions after a board snapshot failure and retains posts that race the directory', async () => {
    const fake = fakeProvider({ ready: false });
    const board = { boardId: 'team', parentPath: [], members: ['parent', 'worker'], latest: 1 };
    const post: SubagentBoardPost = { boardId: board.boardId, sequence: 2, timestamp: 2, kind: 'post', author: 'worker', mentions: [], message: 'Started' };
    const listeners = new Set<Parameters<SubagentBoards['subscribe']>[0]>();
    const boards: SubagentBoards = {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      list: vi
        .fn(() => {
          for (const send of listeners) {
            send({ kind: 'post', post: { ...post, sequence: 1 } });
            send({ kind: 'post', post });
          }
          return [board];
        })
        .mockImplementationOnce(() => {
          throw new Error('directory unavailable');
        }),
      post: vi.fn(async () => post),
      read: () => [],
    };
    const events: Array<SubagentHostEvent> = [];
    const host = createSubagentHost({ provider: { ...fake.provider, boards }, emitParentEvent: (event) => events.push(event) });
    await expect(host.start()).rejects.toThrow('directory unavailable');
    expect(listeners.size).toBe(0);
    await host.start();
    expect(host.boards?.list()).toEqual([{ ...board, latest: 2 }]);
    expect(events).toEqual([{ kind: 'post', post }]);
    await expect(host.boards!.post({ boardId: board.boardId, message: 'Hello' })).rejects.toThrow(/restoring/);
    expect(boards.post).not.toHaveBeenCalled();
    fake.setReady();
    expect(events.filter((event) => event.kind === 'ready')).toHaveLength(1);
    await host.shutdown();
  });

  it('can start again after a failed start and then delivers each event once', async () => {
    const { fake, host, parentEvents } = setup();
    fake.hooks.snapshot = { capture: () => undefined, fail: true };

    await expect(host.start()).rejects.toThrow('snapshot failed');
    await expect(host.start()).resolves.toMatchObject({ ready: true });
    const event = fake.emit({ kind: 'node_added', node: node(['fresh'], 'fresh-1') });

    expect(parentEvents).toEqual([event]);
  });

  it('can start again when subscription itself throws', async () => {
    const { provider, emit } = fakeProvider();
    const forwarded = vi.fn();
    const subscribe = vi.spyOn(provider, 'subscribe').mockImplementationOnce(() => {
      throw new Error('subscription failed');
    });
    const host = createSubagentHost({ provider, emitParentEvent: forwarded });

    await expect(host.start()).rejects.toThrow('subscription failed');
    await expect(host.start()).resolves.toMatchObject({ ready: true });
    const event = emit({ kind: 'node_added', node: node(worker, 'worker-1') });
    expect(forwarded).toHaveBeenCalledWith(event);
    await host.shutdown();
    subscribe.mockRestore();
  });

  it('leaves no provider subscription when shutdown overtakes start', async () => {
    const { provider } = fakeProvider();
    let subscriptions = 0;
    const host = createSubagentHost({
      provider: {
        ...provider,
        subscribe(listener) {
          subscriptions++;
          const unsubscribe = provider.subscribe(listener);
          return () => {
            subscriptions--;
            unsubscribe();
          };
        },
      },
      emitParentEvent: () => undefined,
    });

    const starting = host.start();
    await host.shutdown();
    await expect(starting).rejects.toThrow('subagent host is shut down');
    expect(subscriptions).toBe(0);
  });

  it('never shuts down the provider it hosts', async () => {
    const { fake, host } = await started();
    const connection = observer('tab');
    await host.openView(connection, scout);

    await host.shutdown();

    expect(fake.provider.shutdown).not.toHaveBeenCalled();
    expect(closures(connection, scout)).toEqual(['unavailable']);
    expect(fake.liveLeases(scout)).toBe(0);
  });
});

describe('SubagentHost view answers', () => {
  it('reads only a matching open child branch without acquiring another lease', async () => {
    const { fake, host } = await started();
    const child = fake.session(scout);
    Object.assign(child.session, { sessionFile: '/conversations/scout.jsonl' });
    child.say('First');
    child.say('Second');
    expect(host.readViewBranch(scout, 'scout-1', '/conversations/scout.jsonl')).toBeUndefined();
    expect(fake.acquiredLeases(scout)).toBe(0);
    await host.openView(observer('tab'), scout);
    expect(host.readViewBranch(scout, 'scout-1', '/conversations/scout.jsonl')).toEqual(['scout-1-0', 'scout-1-1']);
    expect(host.readViewBranch(undefined, 'scout-1', '/conversations/scout.jsonl')).toEqual(['scout-1-0', 'scout-1-1']);
    child.session.sessionManager.getBranch = () => child.session.sessionManager.getEntries().slice(0, 1);
    expect(host.readViewBranch(scout, 'scout-1', '/conversations/scout.jsonl')).toEqual(['scout-1-0']);
    expect(host.readViewBranch(scout, 'different-child', '/conversations/scout.jsonl')).toBeUndefined();
    expect(host.readViewBranch(scout, 'scout-1', '/conversations/different.jsonl')).toBeUndefined();
    expect(host.readViewBranch(other, 'scout-1', '/conversations/scout.jsonl')).toEqual(['scout-1-0']);
    expect(fake.acquiredLeases(scout)).toBe(1);
    fake.replace(scout, 'scout-2');
    expect(host.readViewBranch(scout, 'scout-1', '/conversations/scout.jsonl')).toBeUndefined();
    await host.shutdown();
  });

  it('classifies a resurrected child through a unique trusted view without changing its live branch', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'child-branch-'));
    const childFile = join(directory, 'child.jsonl');
    const foreignFile = join(directory, 'foreign.jsonl');
    const timestamp = '2026-01-01T00:00:00.000Z';
    const contents = [
      { type: 'session', version: 3, id: 'scout-1', timestamp, cwd: directory },
      { type: 'message', id: 'older', parentId: null, timestamp, message: assistant('Older') },
      { type: 'message', id: 'newer', parentId: 'older', timestamp, message: assistant('Newer') },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');
    await writeFile(childFile, contents);
    await writeFile(foreignFile, contents);
    const { fake, host } = setup();
    fake.remove(scout);
    const resurrected = ['resurrected'];
    const foreignIdPath = ['foreign-id'];
    const createManager = () => SessionManager.inMemory(directory, undefined, parseSessionEntries(contents));
    const liveManager = createManager();
    liveManager.branch('older');
    Object.assign(fake.add(resurrected, 'scout-1').session, { sessionFile: childFile, sessionManager: liveManager });
    Object.assign(fake.add(other, 'scout-1').session, { sessionFile: foreignFile, sessionManager: createManager() });
    Object.assign(fake.add(foreignIdPath, 'other-session').session, { sessionFile: childFile, sessionManager: createManager() });
    const sourceFor = (childPath: AgentPath): ChangeHistory => ({
      id: 'root',
      rootConversationId: 'root',
      location: { workspacePath: directory },
      scope: [],
      points: [{ id: 2, timestamp, source: { conversationId: 'scout-1', sessionFile: childFile, childPath, messageEntryId: 'newer' }, observations: {} }],
    });
    const readerFor = (path: AgentPath) =>
      new ChangeTranscriptReader(sourceFor(path), {
        liveChildBranchIds: (source) => (source.sessionFile ? host.readViewBranch(source.childPath, source.conversationId, source.sessionFile) : undefined),
      });
    try {
      await host.start();
      for (const path of [resurrected, other, foreignIdPath]) {
        await host.openView(observer(path.join('/')), path);
      }
      const reader = readerFor(scout);
      expect(await reader.anchor(2)).toMatchObject({ kind: 'available', entryId: 'newer', branch: 'abandoned' });
      expect(await reader.read(2)).toMatchObject({ kind: 'available', entryId: 'newer', branch: 'abandoned' });
      expect(await readerFor(foreignIdPath).anchor(2)).toMatchObject({ kind: 'available', branch: 'abandoned' });
      expect(host.readViewBranch(other, 'scout-1', childFile)).toEqual(['older']);
      expect(host.readViewBranch(scout, 'scout-1', foreignFile)).toEqual(['older', 'newer']);
      expect(host.readViewBranch(scout, 'scout-1', join(directory, 'missing.jsonl'))).toBeUndefined();
      expect(fake.acquiredLeases(scout)).toBe(0);
      expect(fake.acquiredLeases(resurrected)).toBe(1);

      Object.assign(fake.add(scout, 'scout-1').session, { sessionFile: foreignFile, sessionManager: createManager() });
      fake.emit({ kind: 'node_added', node: node(scout, 'scout-1') });
      await host.openView(observer('reused-path'), scout);
      expect(await readerFor(scout).anchor(2)).toMatchObject({ kind: 'available', branch: 'abandoned' });

      const duplicate = ['duplicate'];
      Object.assign(fake.add(duplicate, 'scout-1').session, { sessionFile: childFile, sessionManager: createManager() });
      fake.emit({ kind: 'node_added', node: node(duplicate, 'scout-1') });
      await host.openView(observer('duplicate'), duplicate);
      expect(host.readViewBranch(scout, 'scout-1', childFile)).toBeUndefined();
      expect(await readerFor(scout).anchor(2)).toMatchObject({ kind: 'available', branch: 'current' });
      expect(await readerFor(scout).read(2)).toMatchObject({ kind: 'available', branch: 'current' });
      expect(await readerFor(resurrected).anchor(2)).toMatchObject({ kind: 'available', branch: 'abandoned' });
      expect(await readerFor(duplicate).anchor(2)).toMatchObject({ kind: 'available', branch: 'current' });
      expect(liveManager.getLeafId()).toBe('older');
      expect(await readFile(childFile, 'utf8')).toBe(contents);
    } finally {
      await host.shutdown();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not choose between duplicate matching views when the recorded child path is absent', async () => {
    const { fake, host } = setup();
    fake.add(other, 'scout-1');
    Object.assign(fake.session(scout).session, { sessionFile: '/conversations/shared.jsonl' });
    Object.assign(fake.session(other).session, { sessionFile: '/conversations/shared.jsonl' });
    await host.start();
    await host.openView(observer('tab'), scout);
    await host.openView(observer('other-tab'), other);
    expect(host.readViewBranch(undefined, 'scout-1', '/conversations/shared.jsonl')).toBeUndefined();
    await host.shutdown();
  });

  it('answers retry before the host starts and after a failed start', async () => {
    const { fake, host } = setup();
    await expectViewError(host.openView(observer('tab'), scout), 'subagent_view_retry');
    fake.hooks.snapshot = { capture: () => undefined, fail: true };
    await expect(host.start()).rejects.toThrow();
    await expectViewError(host.openView(observer('tab'), scout), 'subagent_view_retry');
    await host.start();
    await expect(host.openView(observer('tab'), scout)).resolves.toMatchObject({ path: scout });
  });

  it('answers retry for an absent path until the provider is ready, then unavailable', async () => {
    const { fake, host } = await started({ ready: false });
    await expectViewError(host.openView(observer('tab'), ['restoring']), 'subagent_view_retry');

    fake.setReady();

    await expectViewError(host.openView(observer('tab'), ['restoring']), 'subagent_view_unavailable');
  });

  it('does not acquire a known child before the provider is ready', async () => {
    const { fake, host } = await started({ ready: false });
    const connection = observer('tab');
    await expectViewError(host.openView(connection, scout), 'subagent_view_retry');
    expect(fake.liveLeases(scout)).toBe(0);

    fake.setReady();

    await expect(host.openView(connection, scout)).resolves.toMatchObject({ path: scout, mode: 'snapshot' });
  });

  it('answers retry after shutdown', async () => {
    const { host } = await started();
    await host.shutdown();
    await expectViewError(host.openView(observer('tab'), scout), 'subagent_view_retry');
  });

  it('releases the lease and answers retry when shutdown lands during acquire', async () => {
    const { fake, host } = await started();
    const gate = fake.blockAcquire();
    const opening = host.openView(observer('tab'), scout);
    await gate.entered;

    await host.shutdown();
    gate.release();

    await expectViewError(opening, 'subagent_view_retry');
    expect(fake.liveLeases(scout)).toBe(0);
  });
});

describe('SubagentHost views', () => {
  it('shares one lease between two concurrent first opens and serves both', async () => {
    const { fake, host } = await started();
    const gate = fake.blockAcquire();
    const first = observer('tab-1');
    const second = observer('tab-2');
    const opens = [host.openView(first, scout), host.openView(second, scout)];
    await gate.entered;
    gate.release();

    const [a, b] = await Promise.all(opens);
    fake.session(scout).say('shared');

    expect(a.incarnation).toBe(b.incarnation);
    expect(fake.acquiredLeases(scout)).toBe(1);
    expect(receivedTexts(first)).toEqual(['shared']);
    expect(receivedTexts(second)).toEqual(['shared']);
  });

  it('keeps a reconnected connection attached when the stale connection of the same tab closes', async () => {
    const { fake, host } = await started();
    const stale = observer('tab');
    const fresh = observer('tab');
    await host.openView(stale, scout);
    await host.openView(fresh, scout);

    await host.closeView(stale, scout);
    await host.detachObserver(stale);
    fake.session(scout).say('after stale close');

    expect(receivedTexts(fresh)).toEqual(['after stale close']);
    expect(receivedTexts(stale)).toEqual([]);
    await expect(host.dispatch(fresh, view(fake, scout), getState)).resolves.toMatchObject({ state: { conversationId: 'scout-1' } });
  });

  it('keeps other observers attached when one attach fails to deliver', async () => {
    const { fake, host } = await started();
    const healthy = observer('tab-1');
    const broken = observer('tab-2');
    await host.openView(healthy, scout);
    broken.fail();

    await expect(host.openView(broken, scout)).rejects.toThrow();
    broken.recover();
    fake.session(scout).say('still here');

    expect(receivedTexts(healthy)).toEqual(['still here']);
    expect(receivedTexts(broken)).toEqual([]);
    await expect(host.dispatch(broken, view(fake, scout), getState)).rejects.toThrow('subagent view is not open');
  });

  it('refuses to attach a connection after it detached', async () => {
    const { fake, host } = await started();
    const dead = observer('tab');
    await host.detachObserver(dead);
    await expect(host.openView(dead, scout)).rejects.toThrow();
    fake.session(scout).say('nobody');
    expect(receivedTexts(dead)).toEqual([]);
  });

  it('releases an unobserved lease after disconnect during the first acquire', async () => {
    vi.useFakeTimers();
    const { fake, host } = await started();
    const gate = fake.blockAcquire();
    const connection = observer('tab');
    const opening = host.openView(connection, scout);
    await gate.entered;

    await host.detachObserver(connection);
    gate.release();

    await expect(opening).rejects.toThrow('connection closed');
    await vi.advanceTimersByTimeAsync(LINGER_MS);
    expect(fake.liveLeases(scout)).toBe(0);
  });

  it('disconnects an observer without waiting for child commands metadata', async () => {
    vi.useFakeTimers();
    const fake = fakeProvider();
    fake.add(worker, 'worker-1');
    const entered = deferred();
    const commands = deferred();
    const host = createSubagentHost({
      provider: {
        ...fake.provider,
        async acquire(ref) {
          const lease = await fake.provider.acquire(ref);
          return {
            ...lease,
            capabilities: {
              ...lease.capabilities,
              async getCommands() {
                entered.resolve();
                await commands.promise;
                return [];
              },
            },
          };
        },
      },
      emitParentEvent: () => undefined,
      lingerMs: LINGER_MS,
    });
    await host.start();
    const connection = observer('tab');
    const opening = host.openView(connection, worker);
    await entered.promise;

    await host.detachObserver(connection);
    await vi.advanceTimersByTimeAsync(LINGER_MS);
    expect(fake.liveLeases(worker)).toBe(0);
    commands.resolve();
    await expectViewError(opening, 'subagent_view_retry');
  });

  it('ends closed when one connection opens and closes a path back to back', async () => {
    const { fake, host } = await started();
    const gate = fake.blockAcquire();
    const connection = observer('tab');
    const opening = host.openView(connection, scout);
    const closing = host.closeView(connection, scout);
    await gate.entered;
    gate.release();
    await Promise.allSettled([opening, closing]);

    fake.session(scout).say('after close');

    expect(receivedTexts(connection)).toEqual([]);
    await expect(host.dispatch(connection, view(fake, scout), getState)).rejects.toThrow('subagent view is not open');
  });

  it('replays from the cursor when a connection reopens within the linger window', async () => {
    vi.useFakeTimers();
    const { fake, host } = await started();
    const connection = observer('tab');
    const opened = await host.openView(connection, scout);
    const generation = connection.deliveries.find(({ change }) => change.type === 'generation')!.viewGeneration;
    await host.closeView(connection, scout);
    fake.session(scout).say('while away');
    fake.session(scout).session.sessionManager.getCwd = () => '/runtime/reopened-child';

    vi.advanceTimersByTime(LINGER_MS - 1);
    const reopened = await host.openView(connection, scout, opened.viewCursor, undefined, generation);

    expect(reopened.mode).toBe('events');
    expect(receivedTexts(connection)).toEqual(['while away']);
    expect(connection.deliveries).toContainEqual(
      expect.objectContaining({
        change: { type: 'event', event: expect.objectContaining({ type: 'connection_restored', state: expect.objectContaining({ cwd: '/runtime/reopened-child' }) }) },
      }),
    );
  });

  it.each([undefined, 'different-generation'])('sends a child snapshot without a matching generation: %s', async (generation) => {
    const { fake, host } = await started();
    const connection = observer('tab');
    const opened = await host.openView(connection, scout);
    await host.closeView(connection, scout);
    fake.session(scout).say('while away');

    const reopened = await host.openView(connection, scout, opened.viewCursor, undefined, generation);

    expect(reopened.mode).toBe('snapshot');
    expect(connection.deliveries).toContainEqual(
      expect.objectContaining({
        change: expect.objectContaining({
          type: 'event',
          event: expect.objectContaining({ type: 'full_resync', messages: [expect.objectContaining({ role: 'assistant', content: [{ type: 'text', text: 'while away' }] })] }),
        }),
      }),
    );
    await host.shutdown();
  });

  it.each(['legacy', 'matching generation'] as const)('sends an authoritative child snapshot at a future %s cursor', async (kind) => {
    const { host } = await started();
    const connection = observer('tab');
    const opened = await host.openView(connection, scout);
    const generation = connection.deliveries.find(({ change }) => change.type === 'generation')!.viewGeneration;
    await host.closeView(connection, scout);
    const futureCursor = opened.viewCursor + 10;

    const reopened = await host.openView(connection, scout, futureCursor, undefined, kind === 'legacy' ? undefined : generation);

    expect(reopened).toMatchObject({ mode: 'snapshot', viewCursor: futureCursor });
    await host.shutdown();
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER])('rejects invalid child cursor %s without disturbing another observer', async (cursor) => {
    const { fake, host } = await started();
    const healthy = observer('healthy');
    const rejected = observer('invalid');
    await host.openView(healthy, scout);

    await expect(host.openView(rejected, scout, cursor)).rejects.toThrow('invalid child view cursor');
    fake.session(scout).say('still observing');

    expect(receivedTexts(healthy)).toContain('still observing');
    expect(rejected.deliveries).toEqual([]);
    await host.shutdown();
  });

  it('sends a snapshot and releases the lease when the linger window expires', async () => {
    vi.useFakeTimers();
    const { fake, host } = await started();
    const connection = observer('tab');
    const opened = await host.openView(connection, scout);
    await host.closeView(connection, scout);

    vi.advanceTimersByTime(LINGER_MS);
    expect(fake.liveLeases(scout)).toBe(0);
    const reopened = await host.openView(connection, scout, opened.viewCursor);

    expect(reopened.mode).toBe('snapshot');
  });

  it('closes the removed node and its descendants with teardown and keeps other views', async () => {
    const { fake, host } = await started();
    const connection = observer('tab');
    await host.openView(connection, worker);
    await host.openView(connection, scout);
    await host.openView(connection, other);

    fake.remove(worker);

    expect(closures(connection, worker)).toEqual(['teardown']);
    expect(closures(connection, scout)).toEqual(['teardown']);
    expect(closures(connection, other)).toEqual([]);
    expect(fake.liveLeases(worker) + fake.liveLeases(scout)).toBe(0);
    await expect(host.dispatch(connection, view(fake, other), getState)).resolves.toMatchObject({ state: { conversationId: 'other-1' } });
  });

  it('tears down by path and incarnation and closes the subtree views', async () => {
    const { fake, host } = await started();
    const connection = observer('tab');
    await host.openView(connection, scout);
    const ref = { path: worker, incarnation: fake.incarnation(worker) };

    await expect(host.teardown(ref)).resolves.toMatchObject({ removed: true });

    expect(fake.provider.teardown).toHaveBeenCalledWith(ref);
    expect(closures(connection, scout)).toEqual(['teardown']);
  });

  it('sends the replacement runtime’s transcript and cost when the lease rebinds', async () => {
    const { fake, host } = await started();
    const connection = observer('tab');
    const opened = await host.openView(connection, scout);

    const replacement = fake.replace(scout, 'scout-2', '/runtime/replaced-child');
    const readStats = replacement.session.getSessionStats;
    replacement.session.getSessionStats = () => ({ ...readStats(), cost: 2.5 });

    await vi.waitFor(() => {
      const update = connection.deliveries.find(({ change }) => change.type === 'event' && change.event.type === 'conversation_meta_updated');
      expect(update?.change).toMatchObject({ event: { conversationId: 'scout-2', meta: { lifetimeCostUsd: 2.5 } } });
    });
    const refresh = connection.deliveries.find(({ change }) => change.type === 'snapshot')!;
    expect(refresh.change).toMatchObject({ snapshot: { state: { conversationId: 'scout-2', cwd: '/runtime/replaced-child' } } });
    expect(refresh.viewCursor).toBeGreaterThan(opened.viewCursor);
    replacement.say('from replacement');
    expect(receivedTexts(connection)).toEqual(['from replacement']);
    await expect(host.dispatch(connection, view(fake, scout, 'scout-2'), getState)).resolves.toMatchObject({ state: { conversationId: 'scout-2' } });
  });

  it.each([false, true])('announces a same-ID replacement independently of topology order (leaseFirst=%s)', async (leaseFirst) => {
    const { fake, host } = await started();
    const previous = fake.session(scout);
    previous.session.sessionManager.getCwd = () => '/runtime/old';
    const connection = observer('tab');
    const opened = await host.openView(connection, scout);
    const first = connection.deliveries.find(({ change }) => change.type === 'generation')!;
    const entered = deferred();
    const navigation = deferred<{ cancelled: boolean }>();
    previous.session.navigateTree = async () => {
      entered.resolve();
      return navigation.promise;
    };
    const navigating = host.dispatch(connection, view(fake, scout), { type: 'navigate_tree', targetId: 'entry' });
    await entered.promise;

    navigation.resolve({ cancelled: false });
    fake.replace(scout, 'scout-1', '/runtime/new', leaseFirst);
    await navigating;
    await vi.waitFor(() => expect(connection.deliveries.some(({ change }) => change.type === 'snapshot')).toBe(true));

    const binding = connection.deliveries.find(({ change, viewGeneration }) => change.type === 'generation' && viewGeneration !== first.viewGeneration)!;
    const replacement = connection.deliveries.find(({ change, viewGeneration }) => change.type === 'snapshot' && viewGeneration === binding.viewGeneration)!;
    expect(binding.change).toMatchObject({ childConversationId: 'scout-1' });
    expect(replacement.change).toMatchObject({ snapshot: { state: { conversationId: 'scout-1', cwd: '/runtime/new' } } });
    expect(replacement.viewCursor).toBeGreaterThan(opened.viewCursor);
    const laterSnapshots = connection.deliveries.slice(connection.deliveries.indexOf(binding)).filter(({ change }) => change.type === 'snapshot');
    expect(laterSnapshots.every(({ change }) => change.type === 'snapshot' && change.snapshot.state.cwd !== '/runtime/old')).toBe(true);
  });

  it('rejects a command naming another runtime than the one the view shows', async () => {
    const { fake, host } = await started();
    const connection = observer('tab');
    await host.openView(connection, scout);

    await expect(host.dispatch(connection, view(fake, scout, 'scout-0'), getState)).rejects.toThrow('stale child runtime');
    await expect(host.dispatch(connection, view(fake, scout), getState)).resolves.toMatchObject({ state: { conversationId: 'scout-1' } });
  });

  it('rejects a command from a connection that does not observe the view', async () => {
    const { fake, host } = await started();
    await host.openView(observer('tab-1'), scout);
    await expect(host.dispatch(observer('tab-2'), view(fake, scout), getState)).rejects.toThrow('subagent view is not open');
  });
});

describe('SubagentHost controls', () => {
  it('forwards a hold to the provider', async () => {
    const { fake, host } = await started();
    const request = { path: scout, incarnation: fake.incarnation(scout), held: true };
    await host.setHold(request);
    expect(fake.provider.setHold).toHaveBeenCalledWith(request);
  });

  it('stops a child only when the runtime is the one named', async () => {
    const { fake, host } = await started();
    const request = { ...view(fake, scout) };
    await expect(host.stop({ ...request, expectedConversationId: 'scout-0' })).rejects.toThrow('stale child runtime');
    await host.stop(request);
    expect(fake.provider.stop).toHaveBeenCalledWith(request);
    expect(fake.provider.stop).not.toHaveBeenCalledWith(expect.objectContaining({ expectedConversationId: 'scout-0' }));
  });
});
