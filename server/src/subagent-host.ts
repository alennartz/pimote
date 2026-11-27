import type {
  AgentPath,
  BorrowedAgentSession,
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
import { SessionEventGate } from './session-resync.js';
import type { PimoteSurfaceEvent, SubagentOpenViewErrorCode, SubagentOpenViewResponseData } from '../../shared/dist/index.js';
import { createSessionSurface, createSessionCapabilities, createSessionInteractionState } from './session-surface.js';
import type {
  SessionInteractionState,
  SessionSurface,
  SessionSurfaceCapabilities,
  SessionSurfaceCallerContext,
  SessionSurfaceCommand,
  SessionSurfaceCommandResult,
  SessionSurfaceSnapshot,
} from './session-surface.js';

export type SubagentViewClosedReason = 'replaced' | 'unavailable' | 'teardown';

export type SubagentViewChange =
  { type: 'snapshot'; snapshot: SessionSurfaceSnapshot } | { type: 'event'; event: PimoteSurfaceEvent } | { type: 'closed'; reason: SubagentViewClosedReason };

/**
 * One connection's view of one root. The host keys child observers by this
 * object, so a dead socket can never reach or remove another socket's view.
 */
export interface SubagentViewObserver {
  /** Tab identity for queue attribution. Never used as observer identity. */
  readonly clientId: string;
  deliver(change: SubagentViewChange, path: AgentPath, incarnation: string, viewCursor: number): boolean;
}

/** What a mutating view command names. */
export interface SubagentViewReference {
  readonly path: AgentPath;
  readonly incarnation: string;
  /** Native child session the client rendered. */
  readonly expectedSessionId: string;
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

export interface SubagentHostOptions {
  provider: SubagentPresentationProvider;
  /** Topology events enter the root replay stream in provider order. */
  emitParentEvent: (event: SubagentTopologyEvent) => void;
  childCapabilities?: (session: BorrowedAgentSession) => SessionSurfaceCapabilities;
  bufferCapacity?: number;
  /** How long a view without observers keeps its surface and replay buffer. */
  lingerMs?: number;
}

export interface SubagentHost {
  /** Subscribe, then take the topology snapshot. Retry after a failure. */
  start(): Promise<SubagentTopologySnapshot>;
  /** Attach one connection to a child surface and replay from its cursor. */
  openView(observer: SubagentViewObserver, path: AgentPath, after?: number): Promise<SubagentOpenViewResponseData>;
  closeView(observer: SubagentViewObserver, path: AgentPath): Promise<void>;
  /** Detach every view one connection observes. */
  detachObserver(observer: SubagentViewObserver): Promise<void>;
  dispatch(observer: SubagentViewObserver, view: SubagentViewReference, command: SessionSurfaceCommand, caller?: SessionSurfaceCallerContext): Promise<SessionSurfaceCommandResult>;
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
  surface: SessionSurface;
  surfaceUnsubscribe: () => void;
  leaseUnsubscribe: () => void;
  readonly observers: Map<SubagentViewObserver, SessionEventGate>;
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

function providerCapabilities(leaseCapabilities: SubagentCapabilities, localCapabilities: SessionSurfaceCapabilities): SessionSurfaceCapabilities {
  const merged: SessionSurfaceCapabilities = { ...localCapabilities };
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
  const lingerMs = options.lingerMs ?? DEFAULT_LINGER_MS;
  const interactions = new WeakMap<BorrowedAgentSession, SessionInteractionState>();
  const interactionFor = (session: BorrowedAgentSession): SessionInteractionState => {
    let state = interactions.get(session);
    if (!state) {
      state = createSessionInteractionState();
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
    return observer.deliver(change, clonePath(record.path), record.incarnation, cursor);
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
  ): SessionSurface =>
    createSessionSurface({
      sessionId: session.sessionId,
      session,
      kind: 'child',
      capabilities: providerCapabilities(capabilities, options.childCapabilities?.(session) ?? createSessionCapabilities(session)),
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
        if (request.expectedSessionId !== session.sessionId) {
          throw new Error('stale child runtime');
        }
        await provider.stop({ path: clonePath(record.path), incarnation: record.incarnation, expectedSessionId: request.expectedSessionId });
      },
    });

  /** Replace the surface after a runtime replacement. Observers get the new transcript. */
  const rebind = (record: ViewRecord, session: BorrowedAgentSession, capabilities: SubagentCapabilities): void => {
    lastCursor.set(record.key, record.surface.currentCursor);
    const surface = buildSurface(record, session, capabilities);
    const unsubscribeSurface = surface.subscribe((event) => broadcast(record, { type: 'event', event }));
    void surface.initialize().then(
      (snapshot) => {
        if (record.closed) {
          unsubscribeSurface();
          surface.close();
          return;
        }
        record.surfaceUnsubscribe();
        record.surface.close();
        record.surface = surface;
        record.surfaceUnsubscribe = unsubscribeSurface;
        broadcast(record, { type: 'snapshot', snapshot });
      },
      (error: unknown) => {
        console.error('[SubagentHost] child surface rebuild failed:', error);
        unsubscribeSurface();
        surface.close();
        closeRecord(record, 'unavailable');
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
      if (!topology.ready) {
        throw retry('subagent provider is restoring');
      }
      throw new SubagentViewError('subagent_view_unavailable', `subagent path is unavailable: ${key}`);
    }
    const lease = await provider.acquire({ path: clonePath(path), incarnation: node.incarnation });
    if (closed) {
      lease.release();
      throw retry('subagent host is shut down');
    }
    const pending = { key, path: clonePath(path), incarnation: lease.incarnation, observers: new Map<SubagentViewObserver, SessionEventGate>() };
    const surface = buildSurface(pending, lease.session, lease.capabilities);
    const published: PublishedRecord = {};
    const queued: Array<SubagentLeaseEvent> = [];
    const leaseUnsubscribe = lease.subscribe((event) => (published.record ? handleLeaseEvent(published.record, event) : queued.push(event)));
    const surfaceUnsubscribe = surface.subscribe((event) => {
      if (published.record) {
        broadcast(published.record, { type: 'event', event });
      }
    });
    try {
      await surface.initialize();
    } catch (error) {
      surfaceUnsubscribe();
      leaseUnsubscribe();
      surface.close();
      lease.release();
      throw error;
    }
    const record: ViewRecord = { ...pending, lease, surface, surfaceUnsubscribe, leaseUnsubscribe, linger: undefined, closed: false };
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

  const detach = (record: ViewRecord, observer: SubagentViewObserver, gate?: SessionEventGate): void => {
    if (record.closed || (gate !== undefined && record.observers.get(observer) !== gate) || !record.observers.delete(observer)) {
      return;
    }
    if (record.observers.size === 0) {
      record.linger = setTimeout(() => closeRecord(record, undefined), lingerMs);
    }
  };

  const openView = (observer: SubagentViewObserver, path: AgentPath, after?: number): Promise<SubagentOpenViewResponseData> =>
    serialize(observer, path, async () => {
      assertOpen();
      const record = await readyRecord(path);
      if (closed || record.closed) {
        throw retry('subagent view closed while opening');
      }
      if (detached.has(observer)) {
        throw new Error('connection closed');
      }
      if (record.linger !== undefined) {
        clearTimeout(record.linger);
        record.linger = undefined;
      }
      const previous = record.observers.get(observer);
      const gate = new SessionEventGate((event) => emitTo(observer, record, { type: 'event', event }));
      record.observers.set(observer, gate);
      try {
        const result = gate.synchronize(record.surface, observer.clientId, after);
        return {
          path: clonePath(record.path),
          incarnation: record.incarnation,
          viewCursor: result.cursor,
          mode: result.mode === 'incremental_replay' ? 'events' : 'snapshot',
          meta: await record.surface.getMeta(),
          commands: [...(await record.surface.getCommands())],
        };
      } catch (error) {
        if (previous) {
          record.observers.set(observer, previous);
        } else {
          detach(record, observer, gate);
        }
        throw error;
      }
    });

  const closeView = (observer: SubagentViewObserver, path: AgentPath): Promise<void> =>
    serialize(observer, path, async () => {
      const record = views.get(pathKey(path));
      if (record) {
        detach(record, observer);
      }
    });

  const detachObserver = async (observer: SubagentViewObserver): Promise<void> => {
    detached.add(observer);
    await Promise.all(Array.from(views.values(), (record) => closeView(observer, record.path)));
  };

  const dispatch = async (
    observer: SubagentViewObserver,
    view: SubagentViewReference,
    command: SessionSurfaceCommand,
    caller?: SessionSurfaceCallerContext,
  ): Promise<SessionSurfaceCommandResult> => {
    assertOpen();
    const record = views.get(pathKey(view.path));
    if (!record || record.closed || !record.observers.has(observer)) {
      throw new Error('subagent view is not open');
    }
    if (record.incarnation !== view.incarnation || nodes.get(record.key)?.incarnation !== record.incarnation) {
      throw new Error('stale child incarnation');
    }
    if (view.expectedSessionId !== record.surface.sessionId) {
      throw new Error('stale child runtime');
    }
    const surface = record.surface;
    const result = await surface.dispatch(command, caller);
    if (command.type === 'navigate_tree' && !isCancelledResult(result) && !record.closed && record.surface === surface) {
      broadcast(record, { type: 'snapshot', snapshot: surface.refreshSnapshot() });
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
          nodes.set(key, { ...node, sessionId: event.newSessionId });
        }
        break;
      }
      case 'ready':
        break;
    }
    publishTopology(event.sequence, topology.ready || event.kind === 'ready');
    options.emitParentEvent(event);
  };

  const start = (): Promise<SubagentTopologySnapshot> => {
    if (closed) {
      return Promise.reject(new Error('subagent host is shut down'));
    }
    if (started) {
      return Promise.resolve(topology);
    }
    startFlight ??= Promise.resolve().then(() => {
      const early: Array<SubagentTopologyEvent> = [];
      let snapshotTaken = false;
      const unsubscribeProvider = provider.subscribe((event) => {
        if (closed) {
          return;
        }
        if (!snapshotTaken) {
          early.push(event);
        } else if (event.sequence > topology.sequence) {
          applyTopologyEvent(event);
        }
      });
      try {
        const snapshot = provider.snapshot();
        nodes.clear();
        for (const node of snapshot.nodes) {
          nodes.set(pathKey(node.path), node);
        }
        topology = snapshot;
        snapshotTaken = true;
        for (const event of early) {
          if (event.sequence > topology.sequence) {
            applyTopologyEvent(event);
          }
        }
      } catch (error) {
        unsubscribeProvider();
        startFlight = undefined;
        throw error;
      }
      unsubscribe = unsubscribeProvider;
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
    unsubscribe?.();
    unsubscribe = undefined;
    for (const record of Array.from(views.values())) {
      closeRecord(record, reason);
    }
    nodes.clear();
  };

  return {
    start,
    openView,
    closeView,
    detachObserver,
    dispatch,
    async stop(request) {
      assertOpen();
      const node = nodes.get(pathKey(request.path));
      if (!node || node.incarnation !== request.incarnation || node.sessionId !== request.expectedSessionId) {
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
