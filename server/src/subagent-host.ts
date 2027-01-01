import { randomUUID } from 'node:crypto';
import type {
  AgentPath,
  BorrowedAgentSession,
  SubagentBoard,
  SubagentBoardEvent,
  SubagentBoards,
  SubagentCapabilities,
  SubagentHoldRequest,
  SubagentLease,
  SubagentLeaseEvent,
  SubagentNodeSnapshot,
  SubagentPresentationProvider,
  SubagentResurrectRequest,
  SubagentResurrectResult,
  SubagentRuntimeRef,
  SubagentStopRequest,
  SubagentTeardownResult,
  SubagentTopologyEvent,
  SubagentTopologySnapshot,
} from '@pimote/sdk/subagents';
import { ConversationEventGate } from './conversation-resync.js';
import type { SnapshotProjection } from './conversation-resync.js';
import { SUBAGENT_BOARD_MESSAGE_LIMIT } from '../../shared/dist/index.js';
import type { PimoteSurfaceEvent, SubagentOpenViewErrorCode, SubagentOpenViewResponseData, SubagentStepEvent } from '../../shared/dist/index.js';
import { followStep } from './subagent-step.js';
import { createConversationSurface, createConversationCapabilities, createConversationInteractionState } from './conversation-surface.js';
import type {
  ConversationInteractionState,
  ConversationSurface,
  ConversationSurfaceCapabilities,
  ConversationSurfaceCallerContext,
  ConversationSurfaceCommand,
  ConversationSurfaceCommandResult,
  ConversationSurfaceSnapshot,
} from './conversation-surface.js';

export type SubagentViewClosedReason = 'replaced' | 'unavailable' | 'teardown';

export type SubagentViewChange =
  | { type: 'snapshot'; snapshot: ConversationSurfaceSnapshot }
  | { type: 'generation'; childConversationId: string }
  | { type: 'event'; event: PimoteSurfaceEvent }
  | { type: 'closed'; reason: SubagentViewClosedReason };

/**
 * One connection's view of one root. The host keys child observers by this
 * object, so a dead socket can never reach or remove another socket's view.
 */
export interface SubagentViewObserver {
  /** Tab identity for queue attribution. Never used as observer identity. */
  readonly clientId: string;
  readonly projectSnapshot?: SnapshotProjection;
  deliver(change: SubagentViewChange, path: AgentPath, incarnation: string, viewCursor: number, viewGeneration: string): boolean;
}

/** What a mutating view command names. */
export interface SubagentViewReference {
  readonly path: AgentPath;
  readonly incarnation: string;
  /** Native child conversation the client rendered. */
  readonly expectedConversationId: string;
}

/** A view open failed with an answer the client acts on. */
export class SubagentViewError extends Error {
  constructor(
    readonly code: SubagentOpenViewErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function subagentViewErrorCode(error: unknown): SubagentOpenViewErrorCode | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return error.code === 'subagent_view_retry' || error.code === 'subagent_view_unavailable' ? error.code : undefined;
}

export type SubagentHostEvent = SubagentTopologyEvent | SubagentBoardEvent;

export interface SubagentHostOptions {
  provider: SubagentPresentationProvider;
  /** Topology and board events arrive in provider order, independent of open views. */
  emitParentEvent: (event: SubagentHostEvent) => void;
  childCapabilities?: (session: BorrowedAgentSession) => ConversationSurfaceCapabilities;
  bufferCapacity?: number;
  /** How long a view without observers keeps its surface and replay buffer. */
  lingerMs?: number;
}

export interface SubagentHost {
  readonly boards?: Pick<SubagentBoards, 'list' | 'read' | 'post'>;
  /** Subscribe, then take the topology and board snapshots. Retry after a failure. */
  start(): Promise<SubagentTopologySnapshot>;
  watchStep(ref: SubagentViewReference, signal: AbortSignal, publish: (step: SubagentStepEvent['step']) => void): Promise<void>;
  /** Attach one connection to a child surface and replay from its cursor. */
  openView(
    observer: SubagentViewObserver,
    path: AgentPath,
    after?: number,
    onAttach?: (childConversationId: string) => Promise<void>,
    viewGeneration?: string,
  ): Promise<SubagentOpenViewResponseData>;
  closeView(observer: SubagentViewObserver, path: AgentPath, onDetach?: () => Promise<void>): Promise<void>;
  /** Read the branch of an existing matching view without acquiring a lease. */
  readViewBranch(path: AgentPath | undefined, conversationId: string, sessionFile: string): ReadonlyArray<string> | undefined;
  /** Detach every view one connection observes. */
  detachObserver(observer: SubagentViewObserver): Promise<void>;
  dispatch(
    observer: SubagentViewObserver,
    view: SubagentViewReference,
    command: ConversationSurfaceCommand,
    caller?: ConversationSurfaceCallerContext,
  ): Promise<ConversationSurfaceCommandResult>;
  stop(request: SubagentStopRequest): Promise<void>;
  setHold(request: SubagentHoldRequest): Promise<void>;
  teardown(ref: SubagentRuntimeRef): Promise<SubagentTeardownResult>;
  resurrect(request: SubagentResurrectRequest): Promise<SubagentResurrectResult>;
  /** Current topology as the host last saw it. */
  snapshot(): SubagentTopologySnapshot;
  /** Close every view. The provider stays owned by its registrar. */
  shutdown(reason?: 'replaced' | 'unavailable'): Promise<void>;
}

type ViewRecord = {
  readonly key: string;
  readonly path: AgentPath;
  readonly incarnation: string;
  readonly lease: SubagentLease;
  surface: ConversationSurface;
  surfaceUnsubscribe: () => void;
  viewGeneration: string;
  cancelRebind?: () => void;
  leaseUnsubscribe: () => void;
  readonly observers: Map<SubagentViewObserver, ConversationEventGate>;
  linger: ReturnType<typeof setTimeout> | undefined;
  closed: boolean;
};

/** Holds a record once it is published, for listeners installed before it exists. */
type PublishedRecord = { record?: ViewRecord };

const DEFAULT_LINGER_MS = 30_000;

const pathKey = (path: AgentPath): string => JSON.stringify(path);
const clonePath = (path: AgentPath): AgentPath => Object.freeze([...path]);
const isPathPrefix = (prefix: AgentPath, path: AgentPath): boolean => prefix.length <= path.length && prefix.every((part, index) => part === path[index]);

/** First cursor minus one for a fresh child surface: above any cursor an earlier surface at the path handed out. */
const surfaceBaseCursor = (previousCursor: number): number => Math.max(Date.now() * 1000, previousCursor + 1);

function retry(message: string): SubagentViewError {
  return new SubagentViewError('subagent_view_retry', message);
}

function isCancelledResult(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'cancelled' in value && value.cancelled === true;
}

function providerCapabilities(leaseCapabilities: SubagentCapabilities, localCapabilities: ConversationSurfaceCapabilities): ConversationSurfaceCapabilities {
  const merged: ConversationSurfaceCapabilities = { ...localCapabilities };
  if (leaseCapabilities.operations !== undefined) {
    merged.operations = [...leaseCapabilities.operations];
  }
  if (leaseCapabilities.renderer !== undefined) {
    merged.renderer = { ...localCapabilities.renderer, ...leaseCapabilities.renderer };
  }
  const { resolveModel, getSettings, getCommands, completeArgs, completeFileRefs, nativeBash } = leaseCapabilities;
  if (resolveModel) {
    merged.resolveModel = async (provider, modelId) => resolveModel.call(leaseCapabilities, provider, modelId);
  }
  if (getSettings) {
    merged.getSettings = () => getSettings.call(leaseCapabilities);
  }
  if (getCommands) {
    merged.getCommands = async () => getCommands.call(leaseCapabilities);
  }
  if (completeArgs) {
    merged.completeArgs = async (commandName, prefix) => completeArgs.call(leaseCapabilities, commandName, prefix);
  }
  if (completeFileRefs) {
    merged.completeFileRefs = async (prefix) => completeFileRefs.call(leaseCapabilities, prefix);
  }
  if (nativeBash !== undefined) {
    const { execute, abort } = nativeBash;
    merged.nativeBash = {
      admitted: nativeBash.admitted,
      execute: execute ? async (command, options) => execute.call(nativeBash, command, options) : localCapabilities.nativeBash?.execute,
      abort: abort ? async () => abort.call(nativeBash) : localCapabilities.nativeBash?.abort,
    };
  }
  return merged;
}

/**
 * Per-root provider host. One child surface per agent path, observed by
 * connections. A record becomes visible only after its surface is ready, and
 * every view command of one connection on one path runs in order.
 */
export function createSubagentHost(options: SubagentHostOptions): SubagentHost {
  const { provider } = options;
  const stepLifetime = new AbortController();
  const lingerMs = options.lingerMs ?? DEFAULT_LINGER_MS;
  const interactions = new WeakMap<BorrowedAgentSession, ConversationInteractionState>();
  const interactionFor = (session: BorrowedAgentSession): ConversationInteractionState => {
    let state = interactions.get(session);
    if (!state) {
      state = createConversationInteractionState();
      interactions.set(session, state);
    }
    return state;
  };

  const views = new Map<string, ViewRecord>();
  const creating = new Map<string, Promise<ViewRecord>>();
  const lastCursor = new Map<string, number>();
  const queues = new WeakMap<SubagentViewObserver, Map<string, Promise<unknown>>>();
  const detached = new WeakSet<SubagentViewObserver>();
  const nodes = new Map<string, SubagentNodeSnapshot>();
  const boards = new Map<string, SubagentBoard>();
  let topology: SubagentTopologySnapshot = { sequence: 0, ready: false, nodes: [] };
  let started = false;
  let startFlight: Promise<SubagentTopologySnapshot> | undefined;
  let unsubscribe: (() => void) | undefined;
  let closed = false;

  const publishTopology = (sequence: number, ready: boolean): void => {
    topology = { ...topology, sequence, ready, nodes: [...nodes.values()] };
  };

  const emitTo = (observer: SubagentViewObserver, record: ViewRecord, change: SubagentViewChange): boolean => {
    let cursor = record.surface.currentCursor;
    if (change.type === 'snapshot') {
      cursor = change.snapshot.cursor;
    } else if (change.type === 'event' && 'cursor' in change.event && typeof change.event.cursor === 'number') {
      cursor = change.event.cursor;
    }
    return observer.deliver(change, clonePath(record.path), record.incarnation, cursor, record.viewGeneration);
  };

  const broadcast = (record: ViewRecord, change: SubagentViewChange): void => {
    for (const [observer, gate] of record.observers) {
      if (change.type === 'event') {
        gate.send(change.event);
      } else {
        emitTo(observer, record, change);
      }
    }
  };

  const closeRecord = (record: ViewRecord, reason: SubagentViewClosedReason | undefined): void => {
    if (record.closed) {
      return;
    }
    record.closed = true;
    if (record.linger !== undefined) {
      clearTimeout(record.linger);
    }
    if (views.get(record.key) === record) {
      views.delete(record.key);
    }
    lastCursor.set(record.key, record.surface.currentCursor);
    record.cancelRebind?.();
    record.surfaceUnsubscribe();
    record.leaseUnsubscribe();
    if (reason) {
      broadcast(record, { type: 'closed', reason });
    }
    record.observers.clear();
    record.surface.close();
    record.lease.release();
  };

  const closeSubtree = (path: AgentPath, reason: SubagentViewClosedReason): void => {
    for (const record of Array.from(views.values())) {
      if (isPathPrefix(path, record.path)) {
        closeRecord(record, reason);
      }
    }
  };

  const buildSurface = (
    record: Pick<ViewRecord, 'key' | 'path' | 'incarnation' | 'observers'>,
    session: BorrowedAgentSession,
    capabilities: SubagentCapabilities,
  ): ConversationSurface => {
    const surface: ConversationSurface = createConversationSurface({
      conversationId: session.sessionId,
      session,
      kind: 'child',
      capabilities: providerCapabilities(capabilities, options.childCapabilities?.(session) ?? createConversationCapabilities(session)),
      baseCursor: surfaceBaseCursor(lastCursor.get(record.key) ?? 0),
      bufferCapacity: options.bufferCapacity,
      interaction: interactionFor(session),
      sendToClient: (clientId, event) => {
        for (const [observer, gate] of record.observers) {
          if (observer.clientId === clientId) {
            return gate.send(event);
          }
        }
        return false;
      },
      path: record.path,
      incarnation: record.incarnation,
      presenters: provider.presenters,
      stop: async (request) => {
        if (request.expectedConversationId !== session.sessionId) {
          throw new Error('stale child runtime');
        }
        await provider.stop({ path: clonePath(record.path), incarnation: record.incarnation, expectedConversationId: request.expectedConversationId });
      },
      onCompaction: () => {
        const current = views.get(record.key);
        if (current && current.surface === surface && !current.closed) {
          if (current.observers.size === 0) {
            surface.invalidateReplay();
          } else {
            broadcast(current, { type: 'snapshot', snapshot: { ...surface.refreshSnapshot(), reason: 'compaction' } });
          }
        }
      },
    });
    return surface;
  };

  /** Replace the surface after a runtime replacement. Observers get the new transcript. */
  const rebind = (record: ViewRecord, session: BorrowedAgentSession, capabilities: SubagentCapabilities): void => {
    record.cancelRebind?.();
    lastCursor.set(record.key, record.surface.currentCursor);
    record.surfaceUnsubscribe();
    record.surface.close();
    record.viewGeneration = randomUUID();
    broadcast(record, { type: 'generation', childConversationId: session.sessionId });
    let surface: ConversationSurface;
    try {
      surface = buildSurface(record, session, capabilities);
    } catch (error) {
      console.error('[SubagentHost] child surface rebuild failed:', error);
      closeRecord(record, 'unavailable');
      return;
    }
    const cancel = () => surface.close();
    record.cancelRebind = cancel;
    void surface.ensureInitialized().then(
      () => {
        if (record.closed || record.cancelRebind !== cancel) {
          return;
        }
        record.cancelRebind = undefined;
        record.surfaceUnsubscribe();
        record.surface.close();
        record.surface = surface;
        record.surfaceUnsubscribe = surface.subscribe((event) => broadcast(record, { type: 'event', event }));
        if (record.observers.size > 0) {
          broadcast(record, { type: 'snapshot', snapshot: surface.snapshot() });
        }
        surface.refreshMeta();
      },
      (error: unknown) => {
        if (record.cancelRebind === cancel && !record.closed) {
          console.error('[SubagentHost] child surface rebuild failed:', error);
          closeRecord(record, 'unavailable');
        }
      },
    );
  };

  const handleLeaseEvent = (record: ViewRecord, event: SubagentLeaseEvent): void => {
    if (record.closed) {
      return;
    }
    if (event.kind === 'closed') {
      closeRecord(record, event.reason === 'removed' ? 'teardown' : 'unavailable');
      return;
    }
    rebind(record, event.session, event.capabilities);
  };

  const assertOpen = (): void => {
    if (closed) {
      throw retry('subagent host is shut down');
    }
    if (!started) {
      throw retry('subagent host is starting');
    }
  };

  const createRecord = async (path: AgentPath): Promise<ViewRecord> => {
    const key = pathKey(path);
    const node = nodes.get(key);
    if (!node) {
      throw new SubagentViewError('subagent_view_unavailable', `subagent path is unavailable: ${key}`);
    }
    const lease = await provider.acquire({ path: clonePath(path), incarnation: node.incarnation });
    if (closed) {
      lease.release();
      throw retry('subagent host is shut down');
    }
    const pending = { key, path: clonePath(path), incarnation: lease.incarnation, observers: new Map<SubagentViewObserver, ConversationEventGate>() };
    const published: PublishedRecord = {};
    const queued: Array<SubagentLeaseEvent> = [];
    let surface: ConversationSurface | undefined;
    let leaseUnsubscribe: (() => void) | undefined;
    try {
      leaseUnsubscribe = lease.subscribe((event) => (published.record ? handleLeaseEvent(published.record, event) : queued.push(event)));
      surface = buildSurface(pending, lease.session, lease.capabilities);
      await surface.ensureInitialized();
    } catch (error) {
      leaseUnsubscribe?.();
      surface?.close();
      lease.release();
      throw error;
    }
    const surfaceUnsubscribe = surface.subscribe((event) => {
      if (published.record) {
        broadcast(published.record, { type: 'event', event });
      }
    });
    const record: ViewRecord = { ...pending, lease, surface, surfaceUnsubscribe, leaseUnsubscribe, viewGeneration: randomUUID(), linger: undefined, closed: false };
    published.record = record;
    if (closed) {
      closeRecord(record, undefined);
      throw retry('subagent host is shut down');
    }
    views.set(key, record);
    for (const event of queued) {
      handleLeaseEvent(record, event);
    }
    return record;
  };

  const readyRecord = async (path: AgentPath): Promise<ViewRecord> => {
    const key = pathKey(path);
    const existing = views.get(key);
    if (existing && !existing.closed) {
      return existing;
    }
    let flight = creating.get(key);
    if (!flight) {
      flight = createRecord(path);
      creating.set(key, flight);
      const settle = () => {
        if (creating.get(key) === flight) {
          creating.delete(key);
        }
      };
      flight.then(settle, settle);
    }
    return flight;
  };

  /** Run one view command after every earlier command of this connection on this path. */
  const serialize = <T>(observer: SubagentViewObserver, path: AgentPath, operation: () => Promise<T>): Promise<T> => {
    let perPath = queues.get(observer);
    if (!perPath) {
      perPath = new Map();
      queues.set(observer, perPath);
    }
    const key = pathKey(path);
    const previous = perPath.get(key) ?? Promise.resolve();
    const next = previous.then(operation, operation);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    perPath.set(key, tail);
    void tail.then(() => {
      if (perPath.get(key) === tail) {
        perPath.delete(key);
      }
    });
    return next;
  };

  const detach = (record: ViewRecord, observer: SubagentViewObserver, gate?: ConversationEventGate): void => {
    if (record.closed || (gate !== undefined && record.observers.get(observer) !== gate) || !record.observers.delete(observer)) {
      return;
    }
    lingerIfUnobserved(record);
  };

  /** A record nobody observes lingers, then closes, so a failed or cancelled first open never leaks its lease. */
  const lingerIfUnobserved = (record: ViewRecord): void => {
    if (!record.closed && record.observers.size === 0 && record.linger === undefined) {
      record.linger = setTimeout(() => closeRecord(record, undefined), lingerMs);
    }
  };

  /** Attach under the per-path queue, then read metadata outside it, so a close or detach never waits on a slow read. */
  const openView = async (
    observer: SubagentViewObserver,
    path: AgentPath,
    after?: number,
    onAttach?: (childConversationId: string) => Promise<void>,
    viewGeneration?: string,
  ): Promise<SubagentOpenViewResponseData> => {
    const { record, surface, gate, result } = await serialize(observer, path, async () => {
      assertOpen();
      if (!topology.ready) {
        throw retry('subagent provider is restoring');
      }
      if (detached.has(observer)) {
        throw new Error('connection closed');
      }
      const opened = await readyRecord(path);
      const surface = opened.surface;
      if (closed || opened.closed || opened.cancelRebind) {
        lingerIfUnobserved(opened);
        throw retry('subagent view closed or replaced while opening');
      }
      if (detached.has(observer)) {
        lingerIfUnobserved(opened);
        throw new Error('connection closed');
      }
      const replayId = viewGeneration === opened.viewGeneration && after !== undefined && after <= surface.currentCursor ? surface.replayId : undefined;
      if (after !== undefined && !surface.ensureReplayCursorAtLeast(after)) {
        lingerIfUnobserved(opened);
        throw new Error('invalid child view cursor');
      }
      if (opened.linger !== undefined) {
        clearTimeout(opened.linger);
        opened.linger = undefined;
      }
      const previous = opened.observers.get(observer);
      const gate = new ConversationEventGate((event) => emitTo(observer, opened, { type: 'event', event }), observer.projectSnapshot);
      opened.observers.set(observer, gate);
      try {
        if (!emitTo(observer, opened, { type: 'generation', childConversationId: surface.conversationId })) {
          throw new Error('WebSocket delivery failed');
        }
        const result = gate.synchronize(surface, observer.clientId, after, undefined, replayId);
        await onAttach?.(surface.conversationId);
        return { record: opened, surface, gate, result };
      } catch (error) {
        if (previous && opened.observers.get(observer) === gate) {
          opened.observers.set(observer, previous);
        } else {
          detach(opened, observer, gate);
        }
        throw error;
      }
    });
    const readMetadata = async () => {
      const commands = [...(await surface.getCommands())];
      return { meta: await surface.getMeta(), commands };
    };
    const { meta, commands } = await readMetadata().catch((error: unknown) => {
      detach(record, observer, gate);
      throw error;
    });
    if (record.closed || record.surface !== surface || record.cancelRebind || record.observers.get(observer) !== gate) {
      throw retry('subagent view closed or replaced while opening');
    }
    return {
      path: clonePath(record.path),
      incarnation: record.incarnation,
      viewCursor: result.cursor,
      mode: result.mode === 'incremental_replay' ? 'events' : 'snapshot',
      meta,
      commands,
    };
  };

  const closeView = (observer: SubagentViewObserver, path: AgentPath, onDetach?: () => Promise<void>): Promise<void> =>
    serialize(observer, path, async () => {
      const record = views.get(pathKey(path));
      if (record) {
        detach(record, observer);
      }
      await onDetach?.();
    });

  const detachObserver = async (observer: SubagentViewObserver): Promise<void> => {
    detached.add(observer);
    for (const record of views.values()) {
      detach(record, observer);
    }
  };

  const dispatch = async (
    observer: SubagentViewObserver,
    view: SubagentViewReference,
    command: ConversationSurfaceCommand,
    caller?: ConversationSurfaceCallerContext,
  ): Promise<ConversationSurfaceCommandResult> => {
    const { record, surface, execution } = await serialize(observer, view.path, async () => {
      assertOpen();
      const record = views.get(pathKey(view.path));
      if (!record || record.closed || !record.observers.has(observer)) {
        throw new Error('subagent view is not open');
      }
      const node = nodes.get(record.key);
      if (record.incarnation !== view.incarnation || node?.incarnation !== record.incarnation) {
        throw new Error('stale child incarnation');
      }
      const surface = record.surface;
      if (record.cancelRebind || view.expectedConversationId !== surface.conversationId || node.conversationId !== surface.conversationId) {
        throw new Error('stale child runtime');
      }
      // Start the command in order without making a close wait for tool or metadata work.
      return { record, surface, execution: surface.dispatch(command, caller) };
    });
    const result = await execution;
    if (command.type === 'navigate_tree' && !isCancelledResult(result) && !record.closed && !record.cancelRebind && record.surface === surface) {
      if (record.observers.size === 0) {
        surface.invalidateReplay();
      } else {
        broadcast(record, { type: 'snapshot', snapshot: surface.refreshSnapshot() });
      }
    }
    return result;
  };

  const applyTopologyEvent = (event: SubagentTopologyEvent): void => {
    switch (event.kind) {
      case 'node_added':
      case 'node_updated': {
        nodes.set(pathKey(event.node.path), event.node);
        views.get(pathKey(event.node.path))?.surface.refreshSettings();
        break;
      }
      case 'node_removed':
        nodes.delete(pathKey(event.node.path));
        closeSubtree(event.node.path, 'teardown');
        break;
      case 'runtime_replaced': {
        const key = pathKey(event.path);
        const node = nodes.get(key);
        if (node && node.incarnation === event.incarnation) {
          nodes.set(key, { ...node, conversationId: event.newConversationId });
        }
        break;
      }
      case 'ready':
        break;
    }
    publishTopology(event.sequence, topology.ready || event.kind === 'ready');
  };

  const refreshBoards = (): void => {
    const snapshot = provider.boards?.list() ?? [];
    boards.clear();
    for (const board of snapshot) {
      boards.set(board.boardId, board);
    }
  };

  const applyProviderEvent = (event: SubagentHostEvent): void => {
    if (event.kind === 'changed') {
      refreshBoards();
    } else if (event.kind === 'post') {
      const { boardId, sequence } = event.post;
      const board = boards.get(boardId);
      if (!board || sequence <= board.latest) {
        return;
      }
      boards.set(boardId, { ...board, latest: sequence });
    } else if (event.sequence > topology.sequence) {
      applyTopologyEvent(event);
    } else {
      return;
    }
    options.emitParentEvent(event);
  };

  const requireBoard = (boardId: string): SubagentBoards => {
    assertOpen();
    if (!provider.boards || !boards.has(boardId)) {
      throw new Error('This subagent board is no longer available');
    }
    return provider.boards;
  };

  const start = (): Promise<SubagentTopologySnapshot> => {
    if (closed) {
      return Promise.reject(new Error('subagent host is shut down'));
    }
    if (started) {
      return Promise.resolve(topology);
    }
    startFlight ??= Promise.resolve().then(() => {
      if (closed) {
        throw new Error('subagent host is shut down');
      }
      const early: Array<SubagentHostEvent> = [];
      let snapshotTaken = false;
      const receive = (event: SubagentHostEvent) => {
        if (closed) {
          return;
        }
        if (snapshotTaken) {
          applyProviderEvent(event);
        } else {
          early.push(event);
        }
      };
      const subscriptions: Array<() => void> = [];
      const release = () => {
        for (const stop of subscriptions) {
          stop();
        }
      };
      try {
        subscriptions.push(provider.subscribe(receive));
        if (provider.boards) {
          subscriptions.push(provider.boards.subscribe(receive));
        }
        const snapshot = provider.snapshot();
        refreshBoards();
        if (closed) {
          throw new Error('subagent host is shut down');
        }
        nodes.clear();
        for (const node of snapshot.nodes) {
          nodes.set(pathKey(node.path), node);
        }
        topology = snapshot;
        snapshotTaken = true;
        for (const event of early) {
          applyProviderEvent(event);
        }
      } catch (error) {
        release();
        boards.clear();
        startFlight = undefined;
        throw error;
      }
      unsubscribe = release;
      started = true;
      return topology;
    });
    return startFlight;
  };

  const shutdown = async (reason: 'replaced' | 'unavailable' = 'unavailable'): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    stepLifetime.abort();
    unsubscribe?.();
    unsubscribe = undefined;
    for (const record of Array.from(views.values())) {
      closeRecord(record, reason);
    }
    nodes.clear();
    boards.clear();
  };

  return {
    boards: provider.boards && {
      list: () => [...boards.values()],
      read({ boardId, before, limit = 30 }) {
        const source = requireBoard(boardId);
        if ((before !== undefined && (!Number.isSafeInteger(before) || before < 1)) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
          throw new Error('Invalid subagent board history range');
        }
        return source.read({ boardId, before, limit });
      },
      async post({ boardId, message }) {
        const source = requireBoard(boardId);
        if (!topology.ready) {
          throw new Error('The team is still restoring');
        }
        if (typeof message !== 'string' || message.length > SUBAGENT_BOARD_MESSAGE_LIMIT || !message.trim()) {
          throw new Error(`A board post must contain between 1 and ${SUBAGENT_BOARD_MESSAGE_LIMIT} characters`);
        }
        return source.post({ boardId, message });
      },
    },
    start,
    async watchStep(ref, signal, publish) {
      assertOpen();
      const node = nodes.get(pathKey(ref.path));
      if (!node || node.incarnation !== ref.incarnation || node.conversationId !== ref.expectedConversationId || (node.state !== 'running' && node.state !== 'waiting')) {
        throw new Error('No matching active subagent');
      }
      const lifetime = AbortSignal.any([signal, stepLifetime.signal]);
      const lease = await provider.acquire({ path: clonePath(ref.path), incarnation: node.incarnation });
      try {
        if (lifetime.aborted || lease.session.sessionId !== ref.expectedConversationId) {
          lease.release();
          return;
        }
        followStep(lease, lifetime, publish);
      } catch (error) {
        lease.release();
        throw error;
      }
    },
    openView,
    closeView,
    readViewBranch(path, conversationId, sessionFile) {
      const matchingConversation = (record: ViewRecord | undefined): BorrowedAgentSession | null | undefined => {
        if (!record || record.closed || record.cancelRebind) {
          return undefined;
        }
        const node = nodes.get(record.key);
        if (node?.incarnation !== record.incarnation || node.conversationId !== conversationId || record.surface.conversationId !== conversationId) {
          return undefined;
        }
        try {
          const session = record.lease.session;
          return session.sessionId === conversationId && session.sessionFile === sessionFile ? session : undefined;
        } catch {
          return null;
        }
      };
      let session = path ? matchingConversation(views.get(pathKey(path))) : undefined;
      if (session === null) {
        return undefined;
      }
      if (!session) {
        for (const record of views.values()) {
          const candidate = matchingConversation(record);
          if (candidate === null) {
            return undefined;
          }
          if (candidate) {
            if (session) {
              return undefined;
            }
            session = candidate;
          }
        }
      }
      try {
        return session?.sessionManager.getBranch().map((entry) => entry.id);
      } catch {
        return undefined;
      }
    },
    detachObserver,
    dispatch,
    async stop(request) {
      assertOpen();
      const node = nodes.get(pathKey(request.path));
      if (!node || node.incarnation !== request.incarnation || node.conversationId !== request.expectedConversationId) {
        throw new Error('stale child runtime');
      }
      await provider.stop({ ...request, path: clonePath(request.path) });
    },
    async setHold(request) {
      assertOpen();
      await provider.setHold({ ...request, path: clonePath(request.path) });
    },
    async teardown(ref) {
      assertOpen();
      const result = await provider.teardown({ path: clonePath(ref.path), incarnation: ref.incarnation });
      if (result.removed) {
        closeSubtree(ref.path, 'teardown');
      }
      return result;
    },
    async resurrect(request) {
      assertOpen();
      return provider.resurrect(request);
    },
    snapshot: () => topology,
    shutdown,
  };
}
