// ConnectionStore — Svelte 5 runes-based WebSocket connection manager
import { isPimoteServerMessageEnvelope } from '@pimote/shared';
import type {
  OpenSessionCommand,
  OpenSessionResponseData,
  PimoteCommand,
  PimoteResponse,
  PimoteEvent,
  PimoteServerMessage,
  RestoreMode,
  RemoteManager,
  UserSessionsChangedEvent,
  NotificationStateEvent,
  UserOpenViewRef,
  SubagentViewEvent,
  FullResyncEvent,
  FullResyncStartEvent,
  FullResyncChunkEvent,
  FullResyncBranchChunkEvent,
  FullResyncJsonChunkEvent,
  FullResyncDataChunkEvent,
  PimoteAgentMessage,
  PimoteCodemodeExecution,
  StreamingMessage,
  SessionChatSnapshot,
} from '@pimote/shared';
import { SvelteMap } from 'svelte/reactivity';
import { JSONParser } from '@streamparser/json';
import { version } from '$app/env';
import { clearActiveSessions, getActiveSessions, getClientId, getUser, setClientId } from './persistence.js';
import type { UserSessionFacts } from './user-session-facts.js';
import { updateStore } from './update.svelte.js';
import { isCodemodeExecutionArray } from './codemode-calls.js';
import { isCommandInfoArray, isWorkspaceInfo, isObject, isSessionMeta, isSessionChatSnapshot } from '../wire-guards.js';

type EventListener = (event: PimoteEvent) => void;

type RestoredSessionData = Omit<OpenSessionResponseData, 'initialSnapshot'>;

function isRestoreMode(value: unknown): value is RestoreMode {
  return value === 'incremental_replay' || value === 'full_resync_no_cursor' || value === 'full_resync_cursor_stale' || value === 'disk_full_resync';
}

function isResponseMessage(msg: PimoteServerMessage): msg is PimoteResponse {
  return 'id' in msg && 'success' in msg;
}

function isAgentMessage(value: unknown): value is PimoteAgentMessage {
  // Pi owns message-block details; validate only the envelope before retaining them.
  return isObject(value) && 'role' in value && typeof value.role === 'string' && 'content' in value && Array.isArray(value.content);
}

function isStreamingMessage(value: unknown): value is StreamingMessage {
  // Pi owns message-block details; validate only the envelope before retaining them.
  return isObject(value) && 'role' in value && typeof value.role === 'string' && 'content' in value && Array.isArray(value.content);
}

function isRestoredSessionData(data: unknown): data is RestoredSessionData {
  return (
    isObject(data) &&
    'sessionId' in data &&
    typeof data.sessionId === 'string' &&
    (!('workspacePath' in data) || data.workspacePath === undefined || typeof data.workspacePath === 'string') &&
    (!('restoreMode' in data) || data.restoreMode === undefined || isRestoreMode(data.restoreMode)) &&
    (!('meta' in data) || data.meta === undefined || isSessionMeta(data.meta)) &&
    (!('commands' in data) || data.commands === undefined || isCommandInfoArray(data.commands)) &&
    (!('workspace' in data) || data.workspace === undefined || isWorkspaceInfo(data.workspace))
  );
}

type FullResyncDataField = FullResyncDataChunkEvent['field'];

interface PendingJsonStream {
  offset: number;
  parser: JSONParser | null;
  failed: boolean;
}

interface PendingJsonField extends PendingJsonStream {
  complete: boolean;
}

function appendJsonChunk(
  stream: PendingJsonStream,
  chunk: Pick<FullResyncJsonChunkEvent, 'offset' | 'data' | 'final'>,
  paths: Array<string>,
  acceptValue: (value: unknown) => boolean,
): boolean {
  if (chunk.offset !== stream.offset || typeof chunk.data !== 'string') {
    return false;
  }
  const parser = (stream.parser ??= new JSONParser({ paths, keepStack: false }));
  parser.onValue = (info) => {
    if (!acceptValue(info.value)) {
      stream.failed = true;
    }
  };
  parser.onError = () => {
    stream.failed = true;
  };
  try {
    parser.write(chunk.data);
  } catch {
    stream.failed = true;
  }
  if (stream.failed) {
    return false;
  }
  stream.offset += chunk.data.length;
  return !chunk.final || parser.isEnded;
}

interface RootReplayPosition {
  cursor?: number;
  replayId?: string;
}

function rootReplaySessionId(event: PimoteEvent): string | undefined {
  if (
    event.type === 'session_restore' ||
    event.type === 'subagent_view_snapshot' ||
    event.type === 'subagent_view_generation' ||
    event.type === 'subagent_view_event' ||
    event.type === 'subagent_view_closed'
  ) {
    return undefined;
  }
  if (event.type === 'buffered_events' || event.type === 'connection_restored') {
    return event.sessionId;
  }
  return 'sessionId' in event && typeof event.sessionId === 'string' && 'cursor' in event && typeof event.cursor === 'number' ? event.sessionId : undefined;
}

interface PendingFullResync {
  readonly start: FullResyncStartEvent;
  readonly view?: SubagentViewEvent;
  readonly messages: Array<PimoteAgentMessage>;
  readonly branchEntryIds: Array<string>;
  readonly runningToolCallIds: Array<string>;
  messageMode: 'array' | 'json' | null;
  messageStreamComplete: boolean;
  messageJson: PendingJsonStream;
  streamingMessage: StreamingMessage | null;
  codemodeExecutions?: Array<PimoteCodemodeExecution>;
  chat?: SessionChatSnapshot;
  jsonFields: Map<FullResyncDataField, PendingJsonField>;
}

/** Errors that mean a request may have reached the server before the socket dropped. */
export function isConnectionLossError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message.toLowerCase();
  if (message === 'websocket closed' || message === 'websocket replaced' || message === 'websocket not connected') {
    return true;
  }
  // Browsers can throw their own wording when the socket closes between the
  // readyState check and ws.send(). Treat those as the same unknown outcome.
  return message.includes('websocket') && /closed|closing|not connected|not open|connecting|replaced/.test(message);
}

/** `open_session` rejections that are definitive: the session is neither live
 *  on the server nor persisted on disk, so no retry can succeed. The client
 *  must drop such sessions instead of restoring them forever. (The legacy
 *  `session_expired` string is accepted so a rolled-back server still gets
 *  the orphan cleanup.) */
export function isSessionNotFoundError(error: string | undefined): boolean {
  return error === 'session_not_found' || error === 'session_expired';
}

/** Notification-driven session adoption may also request its local download inbox. */
export interface PendingSessionAdopt {
  sessionId: string;
  workspacePath: string;
  openDownloads?: boolean;
}

/** How to bring this connection's subscribed set in line with the user's
 *  server-side profile. */
export interface ReconcilePlan {
  /** Open via the existing restore path. */
  toOpen: Array<{ sessionId: string; workspacePath: string }>;
  /** Remove locally, never open. */
  toDrop: Array<string>;
}

/** Diff this connection's subscribed set against the server's profile truth.
 *  `fresh` marks a user with no server profile yet (never linked): the local
 *  set is then the one-time migration seed and gets adopted wholesale
 *  instead of dropped — a stale second browser with a `fresh: false` set
 *  reconciles down to server truth instead of resurrecting closed sessions. */
export function reconcileUserSessions(
  current: Array<{ sessionId: string; workspacePath: string }>,
  server: Array<{ sessionId: string; workspacePath: string }>,
  fresh: boolean,
): ReconcilePlan {
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- pure-function locals, never read reactively
  const currentIds = new Set(current.map((s) => s.sessionId));
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- pure-function locals, never read reactively
  const serverIds = new Set(server.map((s) => s.sessionId));
  const toOpen = server.filter((s) => !currentIds.has(s.sessionId));
  const toDrop: Array<string> = [];
  if (fresh) {
    toOpen.push(...current);
  } else {
    for (const s of current) {
      if (!serverIds.has(s.sessionId)) {
        toDrop.push(s.sessionId);
      }
    }
  }
  return { toOpen, toDrop };
}

/** One-time migration gate: after the first user_sessions_changed of the page
 *  clears the local mirror, nothing reads or writes pimote:activeSessions
 *  again — the server's per-user profile is the only open-session set. */
let localMirrorCleared = false;

let nextId = 1;
/** Identity of this tab. sessionStorage, not localStorage: two tabs must not
 *  share an id — a repeat id makes the server read the other tab's reconnect
 *  as a stale-connection takeover and close this socket, so two tabs evict
 *  each other in a loop and the UI flaps between connected and reconnecting —
 *  but a reload must reclaim its own id, or the server drops this tab's
 *  queued-draft attribution and pending-UI replays. */
let clientId =
  getClientId() ??
  (() => {
    const id = crypto.randomUUID();
    setClientId(id);
    return id;
  })();

/**
 * Duplicating a tab copies sessionStorage, and with it this tab's id. Announce
 * the id to the other tabs; a tab that already holds it answers, and the
 * newcomer takes a fresh id. Both tabs announce and answer, so two tabs that
 * start together both move to fresh ids, which is harmless.
 */
function guardDuplicateTabId(onRenamed: () => void): void {
  if (typeof BroadcastChannel === 'undefined') {
    return;
  }
  const channel = new BroadcastChannel('pimote-client-id');
  // Node (tests, SSR) keeps the process alive for an open channel.
  (channel as BroadcastChannel & { unref?: () => void }).unref?.();
  channel.onmessage = (event: MessageEvent<{ type: 'hello' | 'taken'; id: string }>) => {
    const msg = event.data;
    if (msg?.id !== clientId) {
      return;
    }
    if (msg.type === 'hello') {
      channel.postMessage({ type: 'taken', id: clientId });
      return;
    }
    clientId = crypto.randomUUID();
    setClientId(clientId);
    onRenamed();
  };
  channel.postMessage({ type: 'hello', id: clientId });
}

export class ConnectionStore {
  get clientId(): string {
    return clientId;
  }
  status: 'disconnected' | 'connecting' | 'connected' | 'reconnecting' = $state('disconnected');
  /** True only after WebSocket is open AND all session reconnects have completed. */
  ready: boolean = $state(false);
  freshProfile = $state(false);
  notificationState = $state.raw<NotificationStateEvent | null>(null);
  onNewNotification: ((item: NotificationStateEvent['pending'][number]) => void) | null = null;
  /** Canonical manager persona path supplied by ordinary workspace responses. */
  managerRoot: string | null = $state(null);
  remoteManagers = $state.raw<ReadonlyArray<RemoteManager>>([]);
  readonly managers = $derived([
    ...(this.managerRoot ? [{ managerRoot: this.managerRoot, label: 'Manager', id: '' }] : []),
    ...this.remoteManagers.map(({ id, name, managerRoot }) => ({ id, managerRoot, label: `Manager on ${name}` })),
  ]);

  managerLabel(path?: string): string | undefined {
    return this.managers.find(({ managerRoot }) => managerRoot === path)?.label;
  }

  serverId = $state<string>();

  /** Older bookmarks and notifications used bare local Pi IDs. */
  publicSessionId(id: string): string {
    return !this.serverId || !id || id.includes('~') || id.startsWith('pending-') ? id : `${this.serverId}~${id}`;
  }

  /** Detailed reconnection phase for status display. */
  phase: 'idle' | 'backoff' | 'connecting' | 'syncing' | 'ready' = $state('idle');
  /** Seconds until next reconnect attempt (ticks down during backoff). */
  reconnectCountdown: number = $state(0);
  /** Progress of per-session restore/open commands during syncing phase. */
  syncProgress: { done: number; total: number } | null = $state(null);
  /** Human-readable restore detail for reconnect sync. */
  syncDetail: string | null = $state(null);
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal bookkeeping; no template reads it
  private sessionCursors: Map<string, RootReplayPosition> = new Map();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- identities awaiting replay confirmation
  private pendingReplayIds = new Map<string, string>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- sessions without a usable replay position
  private sessionsNeedingSnapshot = new Set<string>();
  subscribedSessions: Map<string, string> = $state(new SvelteMap());

  /** Last root replay cursor observed for a session. */
  getRootCursor(sessionId: string): number | undefined {
    return this.sessionCursors.get(sessionId)?.cursor;
  }

  /** Record a validated initial snapshot after the subscribed session applies it. */
  recordAppliedInitialSnapshot(sessionId: string, snapshot: FullResyncEvent): void {
    if (snapshot.sessionId !== sessionId || !this.subscribedSessions.has(sessionId)) {
      return;
    }
    this.invalidateRootReplay(sessionId);
    this.acceptRootSnapshot(snapshot);
  }

  private ws: WebSocket | null = null;
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- in-flight request registry, not reactive UI state
  private pending = new Map<string, { resolve: (r: PimoteResponse) => void; reject: (e: Error) => void }>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- in-flight snapshot assembly, not reactive UI state
  private pendingFullResync = new Map<string, PendingFullResync>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- connection-local view identities
  private subagentViewGenerations = new Map<string, string>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- event-listener set, not reactive UI state
  private listeners = new Set<EventListener>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private countdownInterval: ReturnType<typeof setInterval> | null = null;
  private reconnectDelay = 1000;
  private intentionalClose = false;
  /** Set once the first user_sessions_changed of this socket has driven the
   *  restore dispatch; reset per connect(). Later events mid-connection
   *  apply their plan without the syncing/ready bookkeeping. */
  private restoreDispatched = false;

  /** Called after all session restore/open commands complete. Set by session-registry to restore viewed session. */
  onReconnected: (() => void) | null = null;

  /** Called when a per-session restore/open command succeeds. Set by
   *  session-registry to rebind the session's workspace row — restores emit no
   *  session_opened event, so the open_session response is the only wire
   *  moment carrying the workspace facts (nature, shortcutCount). */
  onSessionRestored: ((sessionId: string, data: RestoredSessionData) => void) | null = null;

  /** Called when restoring/opening a session is rejected with session_not_found
   *  (the session is gone server-side: never persisted and pruned). The
   *  registry drops the orphan session in response. */
  onSessionNotFound: ((sessionId: string) => void) | null = null;

  /** Called when an archived session rejects a restore or is archived live. */
  onSessionArchived: ((sessionId: string) => void) | null = null;

  /** Called when a reconnect restore fails without a definitive server reason. */
  onSessionRestoreFailed: ((sessionId: string) => void) | null = null;

  /** Called when a user_sessions_changed reconcile drops a session this
   *  connection held but the user's profile does not. */
  onSessionDropped: ((sessionId: string) => void) | null = null;

  /** Called after connection restore when a notification-driven adopt should begin. */
  onPendingAdopt: ((sessionId: string, workspacePath: string, options: { openDownloads?: boolean }) => void) | null = null;

  /** Called for every `user_sessions_changed`, after its reconcile plan ran,
   *  with the user's chip order and selection (D4). */
  onUserSessionFacts: ((facts: UserSessionFacts) => void) | null = null;
  /** The user's open child views, in server-profile order. */
  onUserViews: ((views: Array<UserOpenViewRef>) => void) | null = null;
  /** Profile event after reconciliation, for per-user stores that do not own session events. */
  onUserSessionsChanged: ((event: UserSessionsChangedEvent) => void) | null = null;

  /** Disconnect listeners — a set, not a slot, so the next consumer can't
   *  silently assign over an existing listener. Fires on close and on socket
   *  replacement. */
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- listener set, not reactive UI state
  private disconnectListeners = new Set<() => void>();

  /** Subscribe to WebSocket close/replacement; returns unsubscribe. */
  onDisconnect(cb: () => void): () => void {
    this.disconnectListeners.add(cb);
    return () => {
      this.disconnectListeners.delete(cb);
    };
  }

  private notifyDisconnected(): void {
    this.pendingFullResync.clear();
    this.pendingReplayIds.clear();
    this.subagentViewGenerations.clear();
    for (const cb of Array.from(this.disconnectListeners)) {
      try {
        cb();
      } catch (error) {
        console.error('[ConnectionStore] Disconnect listener error:', error);
      }
    }
  }

  /** Deliver a local event through the same seam as server events. */
  private emitEvent(event: PimoteEvent): boolean {
    let delivered = true;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        delivered = false;
        console.error('[ConnectionStore] Event listener error:', error);
      }
    }
    return delivered;
  }

  /** Session to adopt after next successful connection (set from notification URL param or click). */
  pendingAdopt: PendingSessionAdopt | null = null;

  connect(): void {
    if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
      return;
    }

    // Starting a fresh connection. Any existing socket here is CLOSING/CLOSED
    // (OPEN/CONNECTING bailed above). Abandon it deterministically:
    //  - detach its listeners so a late `onclose` can't null `this.ws` (the new
    //    socket) or reject the new connection's pending requests;
    //  - reject its still-pending requests *here* rather than relying on the
    //    racing stale `onclose` (send() has no timeout, so they'd otherwise hang);
    //  - clear any prior intentional-close intent (we now intend to be connected).
    // Each handler/continuation below also guards on its own socket identity
    // (`this.ws !== ws`), which additionally covers a plain drop-into-backoff
    // where no replacement socket exists yet.
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
    }
    this.rejectAllPending('WebSocket replaced');
    // The replaced socket is closing or already closed; dependent stores reset
    // before the replacement connects.
    this.notifyDisconnected();
    this.intentionalClose = false;

    this.installLifecycleListeners();
    this.ready = false;
    this.clearCountdownInterval();
    this.phase = 'connecting';
    this.status = this.status === 'disconnected' ? 'connecting' : 'reconnecting';
    this.syncDetail = null;
    this.restoreDispatched = false;
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const user = getUser();
    const userParam = user !== null ? `&user=${encodeURIComponent(user)}` : '';
    this.notificationState = null;
    this.ws = new WebSocket(`${protocol}//${location.host}/ws?clientId=${clientId}&version=${encodeURIComponent(version)}&sessionInvites=1${userParam}`);
    // Identity of THIS socket. Handlers and the async restore continuation
    // capture it and no-op once `this.ws` points elsewhere (replaced) or is
    // null (dropped into backoff).
    const ws = this.ws;

    this.ws.onopen = () => {
      if (this.ws !== ws) {
        return;
      }
      this.status = 'connected';
      this.reconnectDelay = 1000;
      // Restore dispatch waits for the connect burst's user_sessions_changed:
      // the server's per-user profile owns the open-session set, so the
      // reconcile must shape the subscription set before any restore goes
      // out. See the user_sessions_changed branch in onmessage.
    };

    this.ws.onmessage = (ev) => {
      if (this.ws !== ws) {
        return;
      }
      let msg: PimoteServerMessage;
      try {
        if (typeof ev.data !== 'string') {
          return;
        }
        const parsed: unknown = JSON.parse(ev.data);
        if (!isPimoteServerMessageEnvelope(parsed)) {
          return;
        }
        msg = parsed;
      } catch {
        return;
      }

      // Version mismatch — server is serving newer assets than what we're running.
      // Reload the page to pick up the new client code.
      if ('type' in msg && msg.type === 'version_mismatch') {
        console.log(`[ConnectionStore] Version mismatch — reloading (server=${(msg as { serverVersion: string }).serverVersion}, client=${version})`);
        location.reload();
        return;
      }

      if ('type' in msg && msg.type === 'update_available') {
        updateStore.handleEvent(msg);
        return;
      }

      // Response (has `id` and `success` fields)
      if (isResponseMessage(msg)) {
        const pending = this.pending.get(msg.id);
        if (pending) {
          this.pending.delete(msg.id);
          pending.resolve(msg);
        }
        return;
      }

      // Event
      this.handleWireEvent(msg, ws);
    };

    this.ws.onclose = () => {
      if (this.ws !== ws) {
        return;
      }
      this.ws = null;
      this.ready = false;
      this.rejectAllPending('WebSocket closed');
      // Dependent stores reset before any reconnect bookkeeping runs.
      this.notifyDisconnected();

      if (!this.intentionalClose) {
        this.status = 'reconnecting';
        this.scheduleReconnect();
      } else {
        this.status = 'disconnected';
        this.phase = 'idle';
        this.syncDetail = null;
        this.intentionalClose = false;
      }
    };

    this.ws.onerror = () => {
      // onclose will fire after onerror
    };
  }

  /** Reconcile the subscription set against the user's profile snapshot and
   *  apply the plan. The first event of a connection dispatches the restore
   *  loop over the reconciled set; later events mid-connection open missing
   *  entries directly (their `fresh` is always false, so drops are
   *  unconditional). */
  private handleWireEvent(event: PimoteEvent, ws: WebSocket): void {
    if (event.type === 'event_batch') {
      for (const batched of event.events) {
        this.handleWireEvent(batched, ws);
      }
      return;
    }
    if (event.type === 'subagent_view_generation' && typeof event.viewGeneration === 'string' && event.viewGeneration.length > 0) {
      this.subagentViewGenerations.set(JSON.stringify([event.sessionId, event.path, event.incarnation]), event.viewGeneration);
    }
    if (event.type === 'subagent_view_event') {
      const generation = this.subagentViewGenerations.get(JSON.stringify([event.sessionId, event.path, event.incarnation]));
      if (generation !== undefined && event.viewGeneration !== generation) {
        return;
      }
      if (this.collectFullResync(event.event, event)) {
        return;
      }
    } else if (this.collectFullResync(event)) {
      return;
    }
    if (event.type === 'full_resync') {
      this.invalidateRootReplay(event.sessionId);
      const delivered = this.emitEvent(event);
      if (delivered && this.ws === ws) {
        this.acceptRootSnapshot(event);
      }
      return;
    }
    if (event.type === 'session_restore' && event.status === 'started' && event.mode !== 'incremental_replay') {
      this.invalidateRootReplay(event.sessionId);
    }
    if (event.type === 'server_capabilities') {
      this.serverId = event.serverId;
    }
    if (event.type === 'notification_state') {
      const previous = this.notificationState;
      this.notificationState = event;
      // The first snapshot after connecting is a baseline, not a batch of new alerts.
      if (this.onNewNotification && previous?.user === event.user) {
        for (const item of event.pending) {
          if (item.notificationId > previous.version) {
            this.onNewNotification(item);
          }
        }
      }
      return;
    }
    if (event.type === 'user_sessions_changed') {
      this.handleUserSessionsChanged(event, ws);
      return;
    }
    if (event.type === 'rotation_restore') {
      const path = this.subscribedSessions.get(event.sourceId);
      if (path !== undefined && this.ws === ws) {
        void this.restoreSession(event.sourceId, path, ws);
      }
      return;
    }
    if (event.type === 'session_archived' && event.archived) {
      this.removeSubscribedSession(event.sessionId);
      this.onSessionArchived?.(event.sessionId);
      this.emitEvent(event);
      return;
    }
    const delivered = this.emitEvent(event);
    if (delivered && this.ws === ws) {
      this.recordRootCursor(event);
    } else {
      const sessionId = rootReplaySessionId(event);
      if (sessionId !== undefined) {
        this.invalidateRootReplay(sessionId);
      }
    }
  }

  private collectFullResync(event: PimoteEvent, view?: SubagentViewEvent): boolean {
    switch (event.type) {
      case 'full_resync_start':
        this.beginFullResync(event, view);
        return true;
      case 'full_resync_chunk':
        this.appendFullResyncChunk(event);
        return true;
      case 'full_resync_branch_chunk':
        this.appendFullResyncBranchChunk(event);
        return true;
      case 'full_resync_json_chunk':
        this.appendFullResyncJsonChunk(event);
        return true;
      case 'full_resync_data_chunk':
        this.appendFullResyncDataChunk(event);
        return true;
      default:
        return false;
    }
  }

  private setRootCursor(sessionId: string, cursor: number | undefined, replayId?: string): void {
    const currentCursor = cursor ?? this.sessionCursors.get(sessionId)?.cursor;
    if (currentCursor !== undefined) {
      this.sessionCursors.set(
        sessionId,
        replayId !== undefined && Number.isSafeInteger(currentCursor) && currentCursor >= 0 ? { cursor: currentCursor, replayId } : { cursor: currentCursor },
      );
    }
  }

  private invalidateRootReplay(sessionId: string): void {
    this.pendingReplayIds.delete(sessionId);
    this.sessionCursors.delete(sessionId);
    this.sessionsNeedingSnapshot.add(sessionId);
  }

  private acceptRootSnapshot(snapshot: FullResyncEvent, transcriptObserved = true): void {
    this.sessionsNeedingSnapshot.delete(snapshot.sessionId);
    this.sessionCursors.set(snapshot.sessionId, {});
    const replayId =
      transcriptObserved && typeof snapshot.cursor === 'number' && typeof snapshot.replayId === 'string' && snapshot.replayId.length > 0 ? snapshot.replayId : undefined;
    this.setRootCursor(snapshot.sessionId, snapshot.cursor, replayId);
  }

  private recordRootCursor(event: PimoteEvent): void {
    const sessionId = rootReplaySessionId(event);
    if (sessionId === undefined || this.sessionsNeedingSnapshot.has(sessionId)) {
      return;
    }
    if (event.type === 'connection_restored') {
      const current = this.sessionCursors.get(event.sessionId);
      const replayId = typeof event.replayId === 'string' && event.replayId.length > 0 ? event.replayId : undefined;
      const confirmed = replayId !== undefined && (replayId === current?.replayId || replayId === this.pendingReplayIds.get(event.sessionId)) ? replayId : undefined;
      this.pendingReplayIds.delete(event.sessionId);
      if (current) {
        this.setRootCursor(event.sessionId, event.cursor, confirmed);
      }
      return;
    }
    if (event.type === 'buffered_events') {
      const current = this.sessionCursors.get(event.sessionId);
      const highest = event.events.reduce<number | undefined>(
        (cursor, item) => ('cursor' in item && typeof item.cursor === 'number' ? Math.max(cursor ?? item.cursor, item.cursor) : cursor),
        current?.cursor,
      );
      if (highest !== undefined) {
        this.setRootCursor(event.sessionId, highest, this.pendingReplayIds.has(event.sessionId) ? undefined : current?.replayId);
      }
    } else if ('cursor' in event && typeof event.cursor === 'number' && 'sessionId' in event) {
      const replayId = this.pendingReplayIds.has(event.sessionId) ? undefined : this.sessionCursors.get(event.sessionId)?.replayId;
      this.setRootCursor(event.sessionId, event.cursor, replayId);
    }
  }

  private beginFullResync(start: FullResyncStartEvent, view?: SubagentViewEvent): void {
    if (!view) {
      this.invalidateRootReplay(start.sessionId);
    }
    if (!Number.isSafeInteger(start.totalMessages) || start.totalMessages < 0) {
      return;
    }
    if (start.totalBranchEntryIds !== undefined && (!Number.isSafeInteger(start.totalBranchEntryIds) || start.totalBranchEntryIds < 0)) {
      return;
    }
    const pendingTail: Omit<PendingFullResync, 'start' | 'view'> = {
      messages: [],
      branchEntryIds: [],
      runningToolCallIds: [],
      messageMode: null,
      messageStreamComplete: start.totalMessages === 0,
      messageJson: { offset: 0, parser: null, failed: false },
      streamingMessage: start.streamingMessage ?? null,
      // eslint-disable-next-line svelte/prefer-svelte-reactivity -- per-snapshot parse state, not read by UI
      jsonFields: new Map([
        ...(start.hasStreamingMessage && start.streamingMessage === undefined ? [['streamingMessage', { offset: 0, parser: null, complete: false, failed: false }] as const] : []),
        ...(start.hasRunningToolCallIds && start.runningToolCallIds === undefined
          ? [['runningToolCallIds', { offset: 0, parser: null, complete: false, failed: false }] as const]
          : []),
        ...(start.hasCodemodeExecutions && start.codemodeExecutions === undefined
          ? [['codemodeExecutions', { offset: 0, parser: null, complete: false, failed: false }] as const]
          : []),
        ...(start.hasChat && start.chat === undefined ? [['chat', { offset: 0, parser: null, complete: false, failed: false }] as const] : []),
      ]),
    };
    const pending: PendingFullResync = view ? { start, view, ...pendingTail } : { start, ...pendingTail };
    this.pendingFullResync.set(start.sessionId, pending);
    if (this.fullResyncComplete(pending)) {
      this.finishFullResync(pending);
    }
  }

  private appendFullResyncChunk(chunk: FullResyncChunkEvent): void {
    const pending = this.pendingFullResync.get(chunk.sessionId);
    if (!pending || pending.start.snapshotId !== chunk.snapshotId) {
      return;
    }
    if (pending.messageMode === 'json' || chunk.offset !== pending.messages.length || !Array.isArray(chunk.messages)) {
      this.pendingFullResync.delete(chunk.sessionId);
      return;
    }
    pending.messageMode = 'array';
    if (pending.messages.length + chunk.messages.length > pending.start.totalMessages) {
      this.pendingFullResync.delete(chunk.sessionId);
      return;
    }
    pending.messages.push(...chunk.messages);
    pending.messageStreamComplete = pending.messages.length === pending.start.totalMessages;
    if (this.fullResyncComplete(pending)) {
      this.finishFullResync(pending);
    }
  }

  private appendFullResyncJsonChunk(chunk: FullResyncJsonChunkEvent): void {
    const pending = this.pendingFullResync.get(chunk.sessionId);
    if (!pending || pending.start.snapshotId !== chunk.snapshotId) {
      return;
    }
    if (pending.messageMode === 'array') {
      this.pendingFullResync.delete(chunk.sessionId);
      return;
    }
    if (pending.messageMode === null) {
      pending.messageStreamComplete = false;
    }
    pending.messageMode = 'json';
    const valid = appendJsonChunk(pending.messageJson, chunk, ['$.*'], (value) => {
      if (!isAgentMessage(value)) {
        return false;
      }
      pending.messages.push(value);
      return true;
    });
    if (!valid || pending.messages.length > pending.start.totalMessages) {
      this.pendingFullResync.delete(chunk.sessionId);
      return;
    }
    if (chunk.final) {
      if (pending.messages.length !== pending.start.totalMessages) {
        this.pendingFullResync.delete(chunk.sessionId);
        return;
      }
      pending.messageStreamComplete = true;
    }
    if (this.fullResyncComplete(pending)) {
      this.finishFullResync(pending);
    }
  }

  private appendFullResyncDataChunk(chunk: FullResyncDataChunkEvent): void {
    const pending = this.pendingFullResync.get(chunk.sessionId);
    if (!pending || pending.start.snapshotId !== chunk.snapshotId) {
      return;
    }
    const field = pending.jsonFields.get(chunk.field);
    if (!field || field.complete) {
      this.pendingFullResync.delete(chunk.sessionId);
      return;
    }
    const paths = chunk.field === 'runningToolCallIds' ? ['$.*'] : ['$'];
    const valid = appendJsonChunk(field, chunk, paths, (value) => {
      switch (chunk.field) {
        case 'streamingMessage':
          if (isStreamingMessage(value)) {
            pending.streamingMessage = value;
          }
          break;
        case 'runningToolCallIds':
          if (typeof value === 'string') {
            pending.runningToolCallIds.push(value);
          }
          break;
        case 'codemodeExecutions':
          if (isCodemodeExecutionArray(value)) {
            pending.codemodeExecutions = value;
          }
          break;
        case 'chat':
          if (!isSessionChatSnapshot(value)) {
            return false;
          }
          pending.chat = value;
          break;
      }
      return true;
    });
    if (!valid) {
      this.pendingFullResync.delete(chunk.sessionId);
      return;
    }
    if (chunk.final) {
      if (
        (chunk.field === 'streamingMessage' && !pending.streamingMessage) ||
        (chunk.field === 'codemodeExecutions' && !pending.codemodeExecutions) ||
        (chunk.field === 'chat' && !pending.chat)
      ) {
        this.pendingFullResync.delete(chunk.sessionId);
        return;
      }
      field.complete = true;
    }
    if (this.fullResyncComplete(pending)) {
      this.finishFullResync(pending);
    }
  }

  private appendFullResyncBranchChunk(chunk: FullResyncBranchChunkEvent): void {
    const pending = this.pendingFullResync.get(chunk.sessionId);
    if (!pending || pending.start.snapshotId !== chunk.snapshotId || pending.start.totalBranchEntryIds === undefined) {
      return;
    }
    if (chunk.offset !== pending.branchEntryIds.length || !Array.isArray(chunk.ids) || pending.branchEntryIds.length + chunk.ids.length > pending.start.totalBranchEntryIds) {
      this.pendingFullResync.delete(chunk.sessionId);
      return;
    }
    pending.branchEntryIds.push(...chunk.ids);
    if (this.fullResyncComplete(pending)) {
      this.finishFullResync(pending);
    }
  }

  private fullResyncComplete(pending: PendingFullResync): boolean {
    const branchCount = pending.start.totalBranchEntryIds;
    return (
      pending.messageStreamComplete &&
      [...pending.jsonFields.values()].every((field) => field.complete) &&
      (branchCount === undefined || pending.branchEntryIds.length === branchCount)
    );
  }

  private finishFullResync(pending: PendingFullResync): void {
    const { start, messages } = pending;
    if (this.pendingFullResync.get(start.sessionId) === pending) {
      this.pendingFullResync.delete(start.sessionId);
    }
    const eventHead: Pick<FullResyncEvent, 'type' | 'sessionId' | 'cursor' | 'replayId' | 'reason' | 'pendingSteeringMessages'> = {
      type: 'full_resync',
      sessionId: start.sessionId,
    };
    if (start.cursor !== undefined) {
      eventHead.cursor = start.cursor;
    }
    if (start.replayId !== undefined) {
      eventHead.replayId = start.replayId;
    }
    if (start.reason !== undefined) {
      eventHead.reason = start.reason;
    }
    if (start.pendingSteeringMessages !== undefined) {
      eventHead.pendingSteeringMessages = start.pendingSteeringMessages;
    }
    const event: FullResyncEvent = {
      ...eventHead,
      state: start.state,
      messages,
      ...(start.branchEntryIds !== undefined
        ? { branchEntryIds: start.branchEntryIds }
        : start.totalBranchEntryIds !== undefined
          ? { branchEntryIds: pending.branchEntryIds }
          : {}),
      ...(start.streamingMessage !== undefined ? { streamingMessage: start.streamingMessage } : pending.streamingMessage ? { streamingMessage: pending.streamingMessage } : {}),
      ...(start.runningToolCallIds !== undefined
        ? { runningToolCallIds: start.runningToolCallIds }
        : start.hasRunningToolCallIds
          ? { runningToolCallIds: pending.runningToolCallIds }
          : {}),
    };
    const codemodeExecutions = start.codemodeExecutions ?? pending.codemodeExecutions;
    if (codemodeExecutions !== undefined) {
      event.codemodeExecutions = codemodeExecutions;
    }
    const chat = start.chat ?? pending.chat;
    if (chat !== undefined) {
      event.chat = chat;
    }
    const view = pending.view;
    const { cursor: _cursor, ...payload } = event;
    const snapshot: PimoteEvent = view
      ? {
          ...payload,
          type: 'subagent_view_snapshot',
          sessionId: view.sessionId,
          childSessionId: view.childSessionId,
          path: view.path,
          incarnation: view.incarnation,
          viewCursor: view.viewCursor,
          viewGeneration: view.viewGeneration,
        }
      : event;
    const ws = this.ws;
    const delivered = this.emitEvent(snapshot);
    if (delivered && this.ws === ws && snapshot.type === 'full_resync') {
      // A zero-message start can complete before its transcript format is known.
      this.acceptRootSnapshot(snapshot, pending.start.totalMessages > 0 || pending.messageMode !== null);
    }
  }

  private handleUserSessionsChanged(event: UserSessionsChangedEvent, ws: WebSocket): void {
    if (this.ws !== ws) {
      return;
    }
    if (!localMirrorCleared) {
      localMirrorCleared = true;
      if (event.fresh) {
        for (const { sessionId, workspacePath } of getActiveSessions()) {
          this.addSubscribedSession(this.publicSessionId(sessionId), workspacePath);
        }
      }
      clearActiveSessions();
    }
    const current = [...this.subscribedSessions].map(([sessionId, workspacePath]) => ({ sessionId, workspacePath }));
    this.freshProfile = event.fresh;
    this.applyReconcilePlan(reconcileUserSessions(current, event.sessions, event.fresh), ws);
    // Facts apply after the plan so every adopted session has a registry entry
    // to navigate to. A server that predates the reorder carries none.
    this.onUserSessionFacts?.({
      order: Array.isArray(event.order) ? event.order : [],
      selectedSessionId: event.selectedSessionId ?? null,
      ...(event.automatic && { automatic: true }),
      orderVersion: typeof event.orderVersion === 'number' ? event.orderVersion : 0,
    });
    this.onUserViews?.(Array.isArray(event.views) ? event.views : []);
    // Deliver the reconciled profile after restore planning. Per-user stores
    // use this seam without adding a lifecycle event to session consumers.
    this.onUserSessionsChanged?.(event);
  }

  /** Registry entry creation for sessions adopted from the user's profile.
   *  The server replays session state (full_resync) BEFORE the open_session
   *  response, and the registry drops events for sessions it does not track
   *  — so the entry must exist when the replay arrives or it is discarded
   *  and the session renders empty forever. In-page opens materialize the
   *  entry through openExistingSession before the send; the reconcile paths
   *  (connect burst and mid-connection adoption) need this callback. */
  onReconcileAdopt: ((sessionId: string, workspacePath: string) => void) | null = null;

  private applyReconcilePlan(plan: ReconcilePlan, ws: WebSocket): void {
    for (const sessionId of plan.toDrop) {
      this.removeSubscribedSession(sessionId);
      this.onSessionDropped?.(sessionId);
    }
    if (!this.restoreDispatched) {
      for (const { sessionId, workspacePath } of plan.toOpen) {
        if (!this.subscribedSessions.has(sessionId)) {
          this.addSubscribedSession(sessionId, workspacePath);
        }
        this.onReconcileAdopt?.(sessionId, workspacePath);
      }
      this.restoreDispatched = true;
      this.dispatchRestores(ws);
      return;
    }
    for (const { sessionId, workspacePath } of plan.toOpen) {
      this.addSubscribedSession(sessionId, workspacePath);
      this.onReconcileAdopt?.(sessionId, workspacePath);
      void this.restoreSession(sessionId, workspacePath, ws);
    }
  }

  /** Re-attach every subscribed session. Runs once per socket, after the
   *  first user_sessions_changed has reconciled the set. With an in-page
   *  cursor a restore asks for incremental replay; otherwise the server
   *  falls back to a full resync (live in-memory or disk-backed). */
  private dispatchRestores(ws: WebSocket): void {
    const sessionCount = this.subscribedSessions.size;
    if (sessionCount > 0) {
      this.phase = 'syncing';
      this.syncProgress = { done: 0, total: sessionCount };
      this.syncDetail = 'Restoring sessions';
    }
    const restorePromises: Array<Promise<void>> = [];
    for (const [sessionId, workspacePath] of Array.from(this.subscribedSessions)) {
      restorePromises.push(this.restoreSession(sessionId, workspacePath, ws));
    }

    // After all restores, restore correct viewed session on the server.
    // Import is circular so we use the onReconnected callback instead.
    Promise.all(restorePromises)
      .then(() => {
        // Bail if this socket was superseded while restores were in flight
        // (dropped mid-sync) — otherwise we'd flip the store to ready/'ready'
        // and fire onReconnected() while actually disconnected and backing off.
        if (this.ws !== ws) {
          return;
        }
        this.ready = true;
        this.phase = 'ready';
        this.syncProgress = null;
        this.syncDetail = null;
        this.onReconnected?.();

        if (this.pendingAdopt) {
          const { sessionId: sid, workspacePath, openDownloads } = this.pendingAdopt;
          this.pendingAdopt = null;
          this.onPendingAdopt?.(sid, workspacePath, { openDownloads });
        }
      })
      .catch((error: unknown) => {
        console.error('[ConnectionStore] Failed to complete reconnect:', error);
      });
  }

  /** Open one session with the reconnect-restore error handling. */
  private restoreSession(sessionId: string, workspacePath: string, ws: WebSocket): Promise<void> {
    const position = this.sessionCursors.get(sessionId);
    const command: OpenSessionCommand = { type: 'open_session', workspacePath, sessionId };
    this.pendingReplayIds.delete(sessionId);
    if (position?.cursor !== undefined) {
      command.lastCursor = position.cursor;
      if (position.replayId !== undefined) {
        command.lastReplayId = position.replayId;
        this.pendingReplayIds.set(sessionId, position.replayId);
      }
    }
    return this.send(command)
      .then((response) => {
        // A response can already be queued when this socket drops. Never
        // let that stale continuation mutate the current connection state.
        if (this.ws !== ws) {
          return;
        }
        if (!response.success) {
          if (response.error === 'session_archived') {
            if (this.phase === 'syncing') {
              this.syncDetail = 'Session archived';
            }
            this.removeSubscribedSession(sessionId);
            this.onSessionArchived?.(sessionId);
          } else if (isSessionNotFoundError(response.error)) {
            // Definitive rejection: the session is gone server-side (for
            // example never persisted before an idle reap). Tell the user,
            // drop the subscription, and let the registry delete the orphan.
            if (this.phase === 'syncing') {
              this.syncDetail = 'Session not found';
            }
            this.removeSubscribedSession(sessionId);
            this.onSessionNotFound?.(sessionId);
          } else {
            // A restore can fail after the server attached this socket, or
            // before attachment during resync. No detach is sent: cleanup
            // rests on the server's same-id takeover eviction (DR-067), and
            // detach_session would unlink the user everywhere.
            const error = response.error ?? 'unknown error';
            console.warn(`[ConnectionStore] Failed to restore session ${sessionId}: ${error}`);
            if (this.phase === 'syncing') {
              this.syncDetail = 'Session restore failed';
            }
            this.removeSubscribedSession(sessionId, { notify: false });
            this.onSessionRestoreFailed?.(sessionId);
            this.emitEvent({
              type: 'extension_ui_request',
              sessionId,
              requestId: `session-restore-failed-${sessionId}-${Date.now()}`,
              method: 'notify',
              message: 'Session restore failed',
              notifyType: 'error',
            });
          }
          return;
        }

        const data = isRestoredSessionData(response.data) ? response.data : undefined;
        if (this.phase === 'syncing') {
          this.syncDetail = this.labelForRestoreMode(data?.restoreMode, this.syncProgress?.total ?? 1);
        }
        if (data) {
          this.onSessionRestored?.(sessionId, data);
        }
      })
      .catch(() => {
        // WebSocket dropped before response — will retry on next reconnect
      })
      .finally(() => {
        if (this.syncProgress) {
          this.syncProgress = { done: this.syncProgress.done + 1, total: this.syncProgress.total };
        }
      });
  }

  disconnect(): void {
    this.intentionalClose = true;
    this.clearCountdownInterval();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
  }

  /**
   * Cancel any pending backoff and attempt to reconnect immediately.
   * Called when the app regains focus / visibility / network — the user is
   * waiting and the old backoff delay is no longer meaningful.
   */
  reconnectNow(): void {
    // Only act when we're sitting in backoff. If a connect attempt is already
    // in flight (or we're already connected), let it run.
    if (this.phase !== 'backoff') {
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearCountdownInterval();
    this.reconnectCountdown = 0;
    this.reconnectDelay = 1000;
    this.connect();
  }

  // Per-session restore completion is distinct from the wire
  // `session_restore: completed` event: pending extension UI replay follows
  // that event and arrives before the open_session response.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- listener set, not UI state
  private sessionRestoreCompleteListeners = new Set<(sessionId: string) => void>();
  // Session removal can happen locally when a restore is rejected or the user
  // profile drops a subscription, without a session_closed wire event.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- listener set, not UI state
  private sessionUnavailableListeners = new Set<(sessionId: string) => void>();
  private lifecycleListenersInstalled = false;

  /** Subscribe to the per-session open_session response barrier. */
  onSessionRestoreComplete(cb: (sessionId: string) => void): () => void {
    this.sessionRestoreCompleteListeners.add(cb);
    return () => this.sessionRestoreCompleteListeners.delete(cb);
  }

  /** Subscribe to local removal of a session from this connection. */
  onSessionUnavailable(cb: (sessionId: string) => void): () => void {
    this.sessionUnavailableListeners.add(cb);
    return () => this.sessionUnavailableListeners.delete(cb);
  }

  private installLifecycleListeners(): void {
    if (this.lifecycleListenersInstalled) {
      return;
    }
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    this.lifecycleListenersInstalled = true;
    const trigger = () => this.reconnectNow();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        trigger();
      }
    });
    window.addEventListener('focus', trigger);
    window.addEventListener('online', trigger);
    window.addEventListener('pageshow', trigger);
  }

  addSubscribedSession(id: string, workspacePath: string): void {
    this.subscribedSessions.set(id, workspacePath);
  }

  removeSubscribedSession(id: string, options?: { notify?: boolean }): void {
    const wasSubscribed = this.subscribedSessions.delete(id);
    this.sessionCursors.delete(id);
    this.pendingReplayIds.delete(id);
    this.sessionsNeedingSnapshot.delete(id);
    if (wasSubscribed && options?.notify !== false) {
      for (const listener of Array.from(this.sessionUnavailableListeners)) {
        listener(id);
      }
    }
  }

  /** Empty the seed the connect-burst reconcile consumes. A deliberate user
   *  switch starts the chosen profile's list on this device: a fresh profile
   *  then stays empty and a known profile's set replaces the view. Local-only
   *  — each dropped entry notifies the registry through `onSessionDropped`
   *  and nothing goes over the wire, so the old profile keeps its entries. */
  clearSubscribedSessions(): void {
    this.pendingAdopt = null;
    for (const sessionId of Array.from(this.subscribedSessions.keys())) {
      this.removeSubscribedSession(sessionId);
      this.onSessionDropped?.(sessionId);
    }
  }

  /** Local work intent, before the server can acknowledge or dispatch it. */
  onSubmission?: (sessionId: string, outcome: Promise<PimoteResponse>) => void;

  send(command: PimoteCommand): Promise<PimoteResponse> {
    const id = command.id ?? `cmd-${nextId++}`;
    const withId = { ...command, id };

    const outcome = new Promise<PimoteResponse>((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('WebSocket not connected'));
        return;
      }
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(withId));
    }).then((response) => {
      // Every successful existing-session open has completed the server's
      // replayRootUi phase. This is the client-side prune barrier, including
      // explicit opens that bypass the reconnect restore helper.
      if (command.type === 'open_session' && command.sessionId && response.success) {
        for (const listener of Array.from(this.sessionRestoreCompleteListeners)) {
          listener(command.sessionId);
        }
      }
      return response;
    });
    if (
      (command.type === 'submit_chat_message' ||
        command.type === 'prompt' ||
        command.type === 'steer' ||
        command.type === 'follow_up' ||
        command.type === 'compact' ||
        (command.type === 'extension_ui_response' &&
          !command.cancelled &&
          !command.questionControl &&
          (command.value !== undefined || command.confirmed !== undefined || command.vote !== undefined))) &&
      command.sessionId
    ) {
      const pending = this.notificationState?.pending.find((item) => item.reason === 'idle' && item.sessionId === command.sessionId);
      if (pending) {
        const { sessionId, notificationId } = pending;
        void outcome
          .then((response) => {
            if (response.success) {
              return this.send({ type: 'acknowledge_notification', sessionId, notificationId });
            }
            return undefined;
          })
          .catch(() => {});
      }
      this.onSubmission?.(command.sessionId, outcome);
    }
    return outcome;
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private clearCountdownInterval(): void {
    if (this.countdownInterval) {
      clearInterval(this.countdownInterval);
      this.countdownInterval = null;
    }
  }

  /** Reject and clear every in-flight request. Single home for pending
   *  teardown so connect()-time replacement and onclose stay in sync. */
  private rejectAllPending(reason: string): void {
    for (const [, pending] of this.pending) {
      pending.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) {
      return;
    }
    this.phase = 'backoff';
    this.syncDetail = null;
    this.reconnectCountdown = Math.ceil(this.reconnectDelay / 1000);
    this.clearCountdownInterval();
    this.countdownInterval = setInterval(() => {
      this.reconnectCountdown = Math.max(0, this.reconnectCountdown - 1);
    }, 1000);
    this.reconnectTimer = setTimeout(() => {
      void (async () => {
        this.reconnectTimer = null;
        // Jitter spreads reconnect storms across clients: after a server
        // restart every tab doubles from the same delay, and a deterministic
        // schedule would sync their restore fan-outs.
        this.reconnectDelay = Math.min(Math.round(this.reconnectDelay * 2 * (0.5 + Math.random())), 30_000);

        // Before reconnecting, check if the auth session is still valid.
        // When a reverse proxy (e.g. Cloudflare Access) expires the session,
        // WebSocket upgrades fail silently (code 1006) with no way to distinguish
        // from a network error. A fetch to our own origin will surface the redirect.
        try {
          const resp = await fetch(location.href, { method: 'HEAD', redirect: 'manual' });
          if (resp.type === 'opaqueredirect' || resp.status === 401 || resp.status === 403) {
            location.reload();
            return;
          }
        } catch {
          // Network error — proceed with WebSocket reconnect attempt
        }

        this.connect();
      })().catch((error: unknown) => {
        console.error('Reconnect attempt failed', error);
      });
    }, this.reconnectDelay);
  }

  get phaseLabel(): string {
    if (this.phase === 'ready') {
      return 'Connected';
    }
    if (this.phase === 'syncing') {
      return this.syncProgress ? `Syncing ${this.syncProgress.done}/${this.syncProgress.total}…` : 'Syncing…';
    }
    if (this.phase === 'connecting') {
      return this.status === 'reconnecting' ? 'Reconnecting…' : 'Connecting…';
    }
    if (this.phase === 'backoff') {
      return `Reconnecting in ${this.reconnectCountdown}s`;
    }
    return 'Disconnected';
  }

  private labelForRestoreMode(mode: RestoreMode | undefined, sessionCount: number): string {
    if (sessionCount > 1) {
      switch (mode) {
        case 'incremental_replay':
          return 'Replaying sessions from offset';
        case 'full_resync_cursor_stale':
          return 'Full resync (offset too old)';
        case 'disk_full_resync':
          return 'Reopening sessions from disk';
        case 'full_resync_no_cursor':
        default:
          return 'Full resync';
      }
    }

    switch (mode) {
      case 'incremental_replay':
        return 'Replaying from offset';
      case 'full_resync_cursor_stale':
        return 'Full resync (offset too old)';
      case 'disk_full_resync':
        return 'Reopening from disk';
      case 'full_resync_no_cursor':
      default:
        return 'Full resync';
    }
  }
}

export const connection = new ConnectionStore();

// A renamed tab reconnects under its fresh id. If its first socket already
// evicted the original tab, that tab reconnects once and keeps its id.
guardDuplicateTabId(() => {
  if (connection.status !== 'disconnected') {
    connection.connect();
  }
});

// Wire the voice trace helper so client-side voice logs ship to the server.
import { configureVoiceTrace } from './voice-trace.js';
configureVoiceTrace((cmd) => connection.send(cmd));
