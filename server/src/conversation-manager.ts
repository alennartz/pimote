import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import type { browserShell } from './browser/shell.js';
import { lstat, realpath, stat } from 'node:fs/promises';
import { AgentActivity } from './agents/activity.js';
import { agentConversationId, isAgentConversationId } from './agents/id.js';
import type { AgentChat, AgentService } from './agents/runtime.js';
import { agentProjection } from './agents/projection.js';
import { resolve, sep } from 'node:path';
import {
  createAgentSessionRuntime,
  createAgentSessionServices,
  createAgentSessionFromServices,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  createEventBus,
  ModelRuntime,
  getAgentDir,
  SessionManager as PiSessionManager,
} from '@earendil-works/pi-coding-agent';
import type { CreateAgentSessionServicesOptions } from '@earendil-works/pi-coding-agent';
import type {
  AgentSession,
  AgentSessionRuntime,
  EventBusController,
  CreateAgentSessionRuntimeFactory,
  ExtensionCommandContextActions,
  SessionStartEvent,
  SessionMessageEntry,
} from '@earendil-works/pi-coding-agent';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/compat';
import type { PimoteConfig } from './config.js';
import { prepareTaskRecord, taskContextFiles, withWorkspaceOpen } from './task-conversations.js';
import type { TaskWorkspaces } from './task-workspaces.js';
import { firstPrompt } from './conversation-history.js';
import { notifyDownloadOffer } from './file-download/notification.js';
import { createConversationDoneExtension, createTaskGoalExtension } from './task-runtime.js';
import type { RotationFacts } from './rotation-facts.js';
import { EventBuffer } from './event-buffer.js';
import { extractMessageEntryIds, rendererRegisteredVisibility } from './message-mapper.js';
import type {
  PimoteAgentMessage,
  PimoteEvent,
  Card,
  CommandInfo,
  DownloadItem,
  DownloadSnapshotUpdateEvent,
  DownloadUpdateEvent,
  ExtensionUiResponseValue,
  HarnessSwitchDetails,
  WorkspaceInfo,
  GitScope,
  ConversationMeta,
} from '../../shared/dist/index.js';
import type { PushNotificationPayload, PushNotificationService } from './push-notification.js';
import { applyPanelMessage, getMergedPanelCards } from './panel-state.js';
import { createExtensionUIBridge } from './extension-ui-bridge.js';
import { connectedSlotUsers, makeSubagentBoardsEvent, publishSubagentEvent, resolveAllSlotPendingUi, sendObserverEvent, sendSlotEvent } from './conversation-slot.js';
import type { SharedQuestion } from './shared-question.js';
export { sendBatchedEvent, sendSlotEvent, waitForSlotUiResponse, resolveAllSlotPendingUi, replaySlotPendingUiRequests } from './conversation-slot.js';
import { askActivity } from '@pimote/sdk/activity';
import { getGitBranch } from './git-branch.js';
import { makeConversationMeta } from './conversation-usage.js';
import { LoginOrchestrator } from './login-orchestrator.js';
import { createVoiceExtension } from './voice/index.js';
import { createConversationMessageExtension, ConversationDelivery } from './conversation-message.js';
import { quoteContext } from './quote-context.js';
import { createRemoteManagerExtension } from './manager/ask-manager.js';
import type { Topology } from './federation/topology.js';
import { createConversationResumeExtension, CONVERSATION_IDLE_MARKER } from './conversation-resume.js';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { createManagerDiscoveryExtension, loadManagerExtension } from './manager/attachment.js';
import { discoverProvider } from '@pimote/sdk/subagents';
import type { SubagentPresentationProvider, SubagentProviderDiscovery } from '@pimote/sdk/subagents';
import type { ConversationChangeRecorder } from './conversation-change-history/recorder.js';
import { createChangeHistoryRuntime, prioritizeChangeHistoryExtension } from './conversation-change-history/extension.js';
import type { ChangeHistoryRuntime } from './conversation-change-history/extension.js';
import { createSubagentHost } from './subagent-host.js';
import type { SubagentHost } from './subagent-host.js';
import { createConversationSurface, createConversationInteractionState } from './conversation-surface.js';
import type { ConversationInteractionState, ConversationSurface, ConversationSurfaceSnapshot } from './conversation-surface.js';
import { CHAT_POST_REWOUND, projectChatEntries, stagedChatPosts } from './conversation-chat-posts.js';

/** Narrow interface for the WebSocket used for event routing.
 *  Avoids importing the `ws` package type in conversation-manager. */
export interface EventSocket {
  send(data: string, cb?: (err?: Error) => void): void;
  readonly readyState: number;
}

export interface OpenConversationOptions {
  draftId?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  seedCompactionSummary?: string;
  seedCompactionHarnessSwitch?: HarnessSwitchDetails;
  priorDisplayMessages?: ReadonlyArray<PimoteAgentMessage>;
  conversationName?: string;
}

export interface ConversationManagerOptions {
  agents?: AgentService | ((manager: PimoteConversationManager) => AgentService);
  agentFolders?: () => Promise<ReadonlyArray<string>>;
  /** Supplies the current effective configuration for new consumers. */
  configSupplier?: () => PimoteConfig;
  browserShell?: typeof browserShell;
  staticHostFactory?: ExtensionFactory;
  fileDownloadFactory?: ExtensionFactory;
  /** Durable global Apps extension factory; omitted when Apps gateway is unconfigured. */
  appsFactory?: ExtensionFactory;
  /** Supplies the current Apps extension factory for new conversations on hot-reload. */
  appsFactorySupplier?: () => ExtensionFactory | undefined;
  /** Injects output guidance and the documentation index into every conversation. */
  pimoteDocsFactory?: ExtensionFactory;
  /** Included only when canonical conversation cwd equals canonical managerRoot.
   * Manager conversations use the ordinary persisted conversation and slot lifecycle. */
  managerExtensionFactory?: ExtensionFactory;
  managerChildExtensionFactory?: ExtensionFactory;
  askManagerFactory?: ExtensionFactory;
  delivery?: ConversationDelivery;
  topology?: Topology;
  taskWorkspaces?: Pick<TaskWorkspaces, 'beginOpen' | 'verify' | 'primaryFor'> & Partial<Pick<TaskWorkspaces, 'getByPath'>>;
  rotationFacts?: RotationFacts;
  rotationDispatch?: (conversationId: string, users: ReadonlyArray<string>) => void;
  /** Returns whether the current slot is owned by an active voice call. */
  isVoiceModeActive?: (slot: ManagedSlot) => boolean;
  changeHistoryRecorder?: ConversationChangeRecorder;
}

export interface PendingUiEntry {
  resolve: (value: ExtensionUiResponseValue) => void;
  /** The original request event, stored so it can be re-sent on reconnect. */
  event: PimoteEvent;
  question?: SharedQuestion;
}

/** Outcome sent to observers after compaction or a reset. */
export type ConversationResetOutcome = { kind: 'unchanged' | 'compacted' } | { kind: 'rekeyed'; oldId: string; newId: string; workspacePath: string };

/** Shared per-reset computations reused across every observer notified for one reset. */
export interface ConversationResetShared {
  snapshot?: ConversationSurfaceSnapshot;
  workspacePromise?: Promise<WorkspaceInfo>;
  meta?: ConversationMeta;
  commands?: Array<CommandInfo>;
}

interface CurrentRef<T> {
  current: T;
}

interface SlotRef {
  slot: ManagedSlot | null;
}

/** One live client observer of a managed conversation. The event cursor is the last
 * buffered event delivered to this observer. */
export interface ConversationObserver {
  windowed?: boolean;
  clientId: string;
  username?: string;
  ws: EventSocket;
  cursor: number;
  deliver?: (event: PimoteEvent) => boolean;
  onConversationReset: ((slot: ManagedSlot, outcome: ConversationResetOutcome, isFirstObserver?: boolean, shared?: ConversationResetShared) => Promise<void>) | null;
}

export interface SlotState {
  id: string;
  eventBuffer: EventBuffer;
  status: 'idle' | 'working';
  needsAttention: boolean;
  /** Timestamp the conversation entered the idle state (last `agent_end`), or null while `status === 'working'`.
   *  The reaper uses this to decide eligibility — a streaming conversation is never reapable.
   *  Client connect/disconnect does NOT reset this clock; idleness is purely an agent-level concept. */
  idleSince: number | null;
  unsubscribe: () => void;
  pendingUiResponses: Map<string, PendingUiEntry>;
  rotationPending?: (pending: boolean) => void;
  rotationDispatch?: (users: ReadonlyArray<string>, archiveAfterReply?: boolean) => void;
  archiveAfterReplyBy?: string;
  rotationInputChanged?: () => void;
  rotationReset?: () => void;
  extensionsBound: boolean;
  panelState: Map<string, Array<Card>>;
  /** Current pending file-download snapshot for this conversation. */
  downloads: Array<DownloadItem>;
  /** Removes this state's dedicated download EventBus listener during teardown. */
  downloadListenerUnsub?: () => void;
  panelListenerUnsubs: Array<() => void>;
  panelThrottleTimer: ReturnType<typeof setTimeout> | null;
  /** The concrete AgentSession this state subscribes to. Conversation IDs can repeat across replacements. */
  sessionIdentity: AgentSession;
  /** True while a tree navigation + optional summarization is in progress. */
  treeNavigationInProgress: boolean;
  /** Whether the in-progress tree navigation will produce a branch summary. */
  treeNavigationSummarizing?: boolean;
  interaction: ConversationInteractionState;
}

type SlotRuntime = Pick<AgentSessionRuntime, 'session' | 'setRebindSession' | 'newSession' | 'fork' | 'switchSession' | 'importFromJsonl' | 'dispose'>;

export interface ManagedSlot {
  runtime: SlotRuntime;
  workspacePath: string;
  eventBusRef: { current: EventBusController | null };
  observers: Map<string, ConversationObserver>;
  slotState: SlotState;
  /** Shared root conversation surface used by root and child routing. */
  conversationSurface?: ConversationSurface;
  guestActive?: () => boolean;
  conversationSurfaceUnsubscribe?: () => void;
  /** Root-scoped provider host. Children never become managed slots. */
  subagentHost?: SubagentHost;
  subagentProvider?: SubagentPresentationProvider;
  subagentDiscovery?: SubagentProviderDiscovery;
  subagentDiscoveryUnsubscribe?: () => void;
  subagentDiscoveryBus?: EventBusController | null;
  changeHistoryRuntime?: ChangeHistoryRuntime;
  subagentTransition?: Promise<void>;
  subagentClosed?: boolean;
  /** Pending retry of a host start that failed. */
  subagentStartRetry?: ReturnType<typeof setTimeout>;
  get session(): AgentSession;
}

/** Lifecycle operation admitted by the slot guard. */
export type SlotLifecycleKind = 'reset' | 'close';

/** Error returned when a second lifecycle operation races the first one. */
export class ConversationLifecycleError extends Error {
  readonly code = 'conversation_reset_in_progress';

  constructor() {
    super('conversation_reset_in_progress');
    this.name = 'ConversationLifecycleError';
  }
}

type SlotLifecyclePhase = 'preparing' | 'binding' | 'post' | 'closing';
type SlotLifecycleFrameKind = 'wrapper' | 'runtime';

interface SlotLifecycleFrame {
  kind: SlotLifecycleFrameKind;
  parent?: SlotLifecycleFrame;
  child?: SlotLifecycleFrame;
  childSettled?: Promise<void>;
  resolveChildSettled?: () => void;
  releaseTaskOpen?: () => void;
  phase?: SlotLifecyclePhase;
  done: boolean;
}

interface SlotLifecycleState {
  active?: {
    kind: SlotLifecycleKind;
    owner: symbol;
    phase: SlotLifecyclePhase;
    rootFrame?: SlotLifecycleFrame;
  };
  /** True after pi has invalidated the outgoing conversation during a reset. */
  resetStarted: boolean;
}

interface SlotLifecycleContext {
  slot: ManagedSlot;
  owner: symbol;
  frame?: SlotLifecycleFrame;
}

export interface SlotLifecycleOptions {
  allowPreparingNested?: boolean;
}

const slotLifecycleStates = new WeakMap<ManagedSlot, SlotLifecycleState>();
const slotLifecycleContext = new AsyncLocalStorage<SlotLifecycleContext>();

/** Whether `child` is `ancestor` itself or lives strictly below it. */
function isWithin(child: string, ancestor: string): boolean {
  return child === ancestor || child.startsWith(ancestor + sep);
}

function lifecycleStateFor(slot: ManagedSlot): SlotLifecycleState {
  let state = slotLifecycleStates.get(slot);
  if (!state) {
    state = { resetStarted: false };
    slotLifecycleStates.set(slot, state);
  }
  return state;
}

function sameLifecycleOwner(slot: ManagedSlot, active: NonNullable<SlotLifecycleState['active']> | undefined): boolean {
  const context = slotLifecycleContext.getStore();
  return active !== undefined && context?.slot === slot && context.owner === active.owner;
}

function hasPendingChildren(slot: ManagedSlot): boolean {
  const topology = slot.subagentHost?.snapshot();
  return !!topology && (!topology.ready || topology.nodes.some((child) => child.state === 'running' || child.state === 'waiting' || child.held));
}

export function isSlotClosing(slot: ManagedSlot): boolean {
  return lifecycleStateFor(slot).active?.kind === 'close';
}

/** Return true while the current async call owns this slot's lifecycle guard. */
export function isSlotLifecycleOwner(slot: ManagedSlot): boolean {
  return sameLifecycleOwner(slot, lifecycleStateFor(slot).active);
}

/** True for a reentrant call made from an admitted runtime callback. */
export function isNestedSlotLifecycle(slot: ManagedSlot): boolean {
  const context = slotLifecycleContext.getStore();
  return isSlotLifecycleOwner(slot) && context?.frame?.kind === 'runtime';
}

function isSafeNestedPhase(phase: SlotLifecyclePhase): boolean {
  return phase === 'binding' || phase === 'post';
}

function phaseForFrame(slot: ManagedSlot, frame: SlotLifecycleFrame | undefined): SlotLifecyclePhase {
  let current = frame;
  while (current) {
    if (current.kind === 'runtime') {
      return current.phase ?? 'preparing';
    }
    current = current.parent;
  }
  return lifecycleStateFor(slot).active?.phase ?? 'preparing';
}

function maybeReleaseSlot(slot: ManagedSlot): void {
  const state = lifecycleStateFor(slot);
  const active = state.active;
  if (!active || active.rootFrame) {
    return;
  }
  state.active = undefined;
  state.resetStarted = false;
}

function releaseLifecycleFrame(slot: ManagedSlot, frame: SlotLifecycleFrame): void {
  const state = lifecycleStateFor(slot);
  frame.done = true;
  let current: SlotLifecycleFrame | undefined = frame;
  while (current && current.done && !current.child) {
    current.releaseTaskOpen?.();
    const parent: SlotLifecycleFrame | undefined = current.parent;
    if (parent) {
      if (parent.child === current) {
        parent.child = undefined;
        parent.resolveChildSettled?.();
        parent.childSettled = undefined;
        parent.resolveChildSettled = undefined;
      }
    } else if (state.active?.rootFrame === current) {
      state.active.rootFrame = undefined;
    }
    current = parent;
  }
  maybeReleaseSlot(slot);
}

function attachLifecycleFrame(slot: ManagedSlot, active: NonNullable<SlotLifecycleState['active']>, frame: SlotLifecycleFrame): void {
  const parent = frame.parent;
  if (parent) {
    parent.child = frame;
    parent.childSettled = new Promise<void>((resolve) => {
      parent.resolveChildSettled = resolve;
    });
  } else {
    active.rootFrame = frame;
  }
}

function waitForLifecycleChildren(frame: SlotLifecycleFrame | undefined): Promise<void> {
  return frame?.childSettled ?? Promise.resolve();
}

function setSlotLifecyclePhase(slot: ManagedSlot, phase: SlotLifecyclePhase): SlotLifecyclePhase | undefined {
  const active = lifecycleStateFor(slot).active;
  if (!active) {
    return undefined;
  }
  const previous = active.phase;
  active.phase = phase;
  return previous;
}

/**
 * Admit a WebSocket or extension lifecycle entry point. Runtime methods use
 * `runSlotRuntime` below for the finer-grained replacement admission.
 */
export async function runSlotLifecycle<T>(slot: ManagedSlot, kind: SlotLifecycleKind, operation: () => Promise<T>, options: SlotLifecycleOptions = {}): Promise<T> {
  const state = lifecycleStateFor(slot);
  const active = state.active;
  const context = slotLifecycleContext.getStore();
  let owner: symbol;
  let parent: SlotLifecycleFrame | undefined;

  if (!active) {
    // Aborting Pi cannot stop a guest's independent durable thread.
    if (slot.guestActive?.()) {
      throw new Error('Wait for the guest Agent to finish before closing or changing this conversation.');
    }
    owner = Symbol('slot-lifecycle');
    state.active = {
      kind,
      owner,
      phase: kind === 'reset' ? 'preparing' : 'closing',
    };
    if (kind === 'reset') {
      state.resetStarted = false;
    }
  } else {
    owner = active.owner;
    if (!sameLifecycleOwner(slot, active) || (active.kind === 'close' && kind === 'reset')) {
      throw new ConversationLifecycleError();
    }
    parent = context?.slot === slot && context.owner === owner ? context.frame : undefined;
    if (kind === 'reset' && active.kind === 'reset' && parent && !isSafeNestedPhase(phaseForFrame(slot, parent)) && !options.allowPreparingNested) {
      throw new ConversationLifecycleError();
    }
    if (parent?.done || parent?.child) {
      throw new ConversationLifecycleError();
    }
  }

  const current = state.active;
  if (!current) {
    throw new ConversationLifecycleError();
  }
  const frame: SlotLifecycleFrame = { kind: 'wrapper', parent, done: false };
  attachLifecycleFrame(slot, current, frame);
  return slotLifecycleContext.run({ slot, owner, frame }, async () => {
    try {
      return await operation();
    } finally {
      releaseLifecycleFrame(slot, frame);
    }
  });
}

/** Admit one runtime replacement or disposal at the slot boundary. */
async function runSlotRuntime<T>(slot: ManagedSlot, kind: SlotLifecycleKind, operation: () => Promise<T>): Promise<T> {
  const state = lifecycleStateFor(slot);
  let active = state.active;
  const context = slotLifecycleContext.getStore();
  let owner: symbol;
  let parent: SlotLifecycleFrame | undefined;

  if (!active) {
    owner = Symbol('slot-lifecycle');
    active = {
      kind,
      owner,
      phase: kind === 'reset' ? 'preparing' : 'closing',
    };
    state.active = active;
    if (kind === 'reset') {
      state.resetStarted = false;
    }
  } else {
    owner = active.owner;
    if (!sameLifecycleOwner(slot, active) || (active.kind === 'close' && kind === 'reset')) {
      throw new ConversationLifecycleError();
    }
    parent = context?.slot === slot && context.owner === owner ? context.frame : undefined;
    if (kind === 'reset') {
      const rootWrapperDelegation = parent?.kind === 'wrapper' && parent.parent === undefined;
      if (parent && !rootWrapperDelegation && !isSafeNestedPhase(phaseForFrame(slot, parent))) {
        throw new ConversationLifecycleError();
      }
      if (parent?.done || parent?.child) {
        throw new ConversationLifecycleError();
      }
    } else if (parent?.done || parent?.child) {
      throw new ConversationLifecycleError();
    }
  }

  const current = state.active;
  if (!current) {
    throw new ConversationLifecycleError();
  }
  const frame: SlotLifecycleFrame = { kind: 'runtime', parent, phase: kind === 'reset' ? 'preparing' : 'closing', done: false };
  attachLifecycleFrame(slot, current, frame);
  return slotLifecycleContext.run({ slot, owner, frame }, async () => {
    try {
      return await operation();
    } finally {
      releaseLifecycleFrame(slot, frame);
    }
  });
}

/** Mark the current runtime frame after Pi applies its replacement. */
function markCurrentRuntimePhase(slot: ManagedSlot, phase: SlotLifecyclePhase): void {
  const state = lifecycleStateFor(slot);
  const active = state.active;
  const context = slotLifecycleContext.getStore();
  if (!active || context?.slot !== slot || context.owner !== active.owner) {
    setSlotLifecyclePhase(slot, phase);
    return;
  }
  let frame = context.frame;
  while (frame && frame.kind !== 'runtime') {
    frame = frame.parent;
  }
  if (frame) {
    frame.phase = phase;
  } else {
    active.phase = phase;
  }
}

/** Mark the point where Pi has applied a replacement and starts rebinding. */
function markRuntimeReplacementApplied(slot: ManagedSlot): void {
  markCurrentRuntimePhase(slot, 'binding');
}

function guardSlotRuntime(getSlot: () => ManagedSlot, runtime: AgentSessionRuntime, onResetFailure: (slot: ManagedSlot) => Promise<void>): SlotRuntime {
  const hasInvalidationHook = typeof runtime.setBeforeSessionInvalidate === 'function';
  runtime.setBeforeSessionInvalidate?.(() => {
    const slot = getSlot();
    const state = lifecycleStateFor(slot);
    if (state.active?.kind === 'reset') {
      markCurrentRuntimePhase(slot, 'preparing');
      state.resetStarted = true;
    }
  });

  function reset<T>(operation: () => Promise<T>): Promise<T> {
    const slot = getSlot();
    return runSlotRuntime(slot, 'reset', async () => {
      const state = lifecycleStateFor(slot);
      if (!hasInvalidationHook) {
        state.resetStarted = true;
      }
      try {
        return await operation();
      } catch (error) {
        if (state.resetStarted) {
          try {
            await waitForLifecycleChildren(slotLifecycleContext.getStore()?.frame);
            await onResetFailure(slot);
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Conversation reset and cleanup failed', { cause: cleanupError });
          }
        }
        throw error;
      }
    });
  }

  return {
    get session() {
      return runtime.session;
    },
    setRebindSession: (...args) => runtime.setRebindSession(...args),
    newSession: (...args) => reset(() => runtime.newSession(...args)),
    fork: (...args) => reset(() => runtime.fork(...args)),
    switchSession: (...args) => reset(() => runtime.switchSession(...args)),
    importFromJsonl: (...args) => reset(() => runtime.importFromJsonl(...args)),
    dispose: () => runSlotRuntime(getSlot(), 'close', () => runtime.dispose()),
  };
}

// Slot-based helpers (operate on ManagedSlot)

/** Dependencies for routing one extension download update to its owning client. */
export interface DownloadEventBus {
  on(type: 'pimote:downloads', listener: (update: unknown) => void | Promise<void>): () => void;
}

export interface RouteSlotDownloadUpdateOptions {
  conversationId: string;
  workspacePath: string;
  conversationName?: string;
  state: Pick<SlotState, 'downloads'>;
  send(event: DownloadUpdateEvent): void;
  notify(payload: PushNotificationPayload): Promise<void>;
  retainDownloads?: PushNotificationService['retainDownloads'];
}

/** True when a value is a non-null, non-array object. */
function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when an untrusted EventBus payload has the public download-item shape. */
function isDownloadItem(value: unknown): value is DownloadItem {
  if (!isObject(value)) {
    return false;
  }
  if (!('id' in value) || typeof value.id !== 'string') {
    return false;
  }
  if (!('filename' in value) || typeof value.filename !== 'string') {
    return false;
  }
  if (!('sizeBytes' in value) || typeof value.sizeBytes !== 'number' || !Number.isFinite(value.sizeBytes)) {
    return false;
  }
  return 'href' in value && typeof value.href === 'string';
}

function isDownloadItemArray(value: unknown): value is Array<DownloadItem> {
  if (!Array.isArray(value)) {
    return false;
  }
  for (const item of value) {
    if (!isDownloadItem(item)) {
      return false;
    }
  }
  return true;
}

/** True when an untrusted EventBus payload has one of the download-update shapes. */
function isDownloadUpdateEvent(value: unknown): value is DownloadUpdateEvent {
  if (!isObject(value)) {
    return false;
  }
  if (
    !('type' in value) ||
    value.type !== 'download_update' ||
    !('conversationId' in value) ||
    typeof value.conversationId !== 'string' ||
    !('downloads' in value) ||
    !isDownloadItemArray(value.downloads)
  ) {
    return false;
  }
  if (!('cause' in value)) {
    return false;
  }
  if (value.cause === 'offered') {
    return 'offeredDownloadId' in value && typeof value.offeredDownloadId === 'string';
  }
  return value.cause === 'restored' || value.cause === 'consumed' || value.cause === 'revoked';
}

/** Subscribe one slot to extension download updates. */
export function setupSlotDownloadListener(eventBus: DownloadEventBus, options: RouteSlotDownloadUpdateOptions): () => void {
  const unsubscribe = eventBus.on('pimote:downloads', async (update) => {
    if (!isDownloadUpdateEvent(update) || update.conversationId !== options.conversationId) {
      return;
    }
    await routeSlotDownloadUpdate(update, options);
  });
  return () => {
    unsubscribe();
    options.retainDownloads?.(options.conversationId, new Set());
  };
}

/** Build the silent full snapshot used after reconnect, resync, and view changes. */
export function makeDownloadSnapshot(conversationId: string, downloads: Array<DownloadItem>): DownloadSnapshotUpdateEvent {
  return { type: 'download_update', conversationId, cause: 'restored', downloads };
}

/**
 * Apply an extension update to conversation-local state, route it to the current
 * owner, and emit VAPID only for a newly offered item. The implementation
 * validates that the update belongs to this conversation and resolves
 * `offeredDownloadId` from the full snapshot before notifying.
 */
export async function routeSlotDownloadUpdate(update: DownloadUpdateEvent, options: RouteSlotDownloadUpdateOptions): Promise<void> {
  if (update.conversationId !== options.conversationId) {
    return;
  }

  options.state.downloads = update.downloads;
  options.retainDownloads?.(update.conversationId, new Set(update.downloads.map((download) => download.id)));
  options.send(update);

  if (update.cause === 'offered') {
    await notifyDownloadOffer(update, options.workspacePath, options.conversationName, (payload) => options.notify(payload));
  }
}

/** Ask the extension side to re-project its steady panel state (ordinary
 *  `pimote:panels` messages). Emitted when a client (re)claims a conversation or the
 *  slot state is reset: pimote's panel snapshot is in-memory and can be empty
 *  or stale after a restart, and extension repaints are otherwise driven by state
 *  transitions. Fire-and-forget; extensions that don't know the channel ignore it. */
export function requestSlotPanelResync(slot: ManagedSlot, reason: 'claim' | 'reset'): void {
  slot.eventBusRef.current?.emit('pimote:panels:sync', { reason });
}

/**
 * Create command-context actions for extension commands.
 *
 * Runtime replacement methods invoke the manager's rebind callback inside Pi's
 * replacement seam before Pi runs any optional withSession callback.
 */
/** @internal Exported for the SDK delegation contract test. */
export function createCommandContextActions(slot: ManagedSlot, conversationManager: Pick<PimoteConversationManager, 'applyConversationReset'>): ExtensionCommandContextActions {
  return {
    waitForIdle: () => slot.session.waitForIdle(),
    newSession: async (options) => {
      const result = await runSlotLifecycle(slot, 'reset', () => slot.runtime.newSession(options));
      return { cancelled: result.cancelled };
    },
    fork: async (entryId, options) => {
      const result = await runSlotLifecycle(slot, 'reset', () => slot.runtime.fork(entryId, options));
      return { cancelled: result.cancelled };
    },
    navigateTree: async (targetId, options) =>
      runSlotLifecycle(slot, 'reset', async () => {
        const result = await slot.session.navigateTree(targetId, options);
        if (!result.cancelled) {
          await conversationManager.applyConversationReset(slot);
        }
        return { cancelled: result.cancelled };
      }),
    switchSession: async (sessionPath, options) => {
      const result = await runSlotLifecycle(slot, 'reset', () => slot.runtime.switchSession(sessionPath, options));
      return { cancelled: result.cancelled };
    },
    reload: () => slot.session.reload(),
  };
}

// Slot state lifecycle helpers

/** Construct a SlotState from an AgentSession and EventBus.
 *  Subscribes to conversation events and sets up panel listeners. */
/** @internal Exported for lifecycle contract tests. */
export function createSlotState(
  session: AgentSession,
  eventBus: EventBusController,
  config: PimoteConfig,
  callbacks: {
    onStatusChange?: (conversationId: string, workspacePath: string) => void;
    onConversationIdle?: (conversationId: string, slot: ManagedSlot) => void;
    invalidateIdle?: PushNotificationService['invalidateIdle'];
    sendEvent: (event: PimoteEvent) => void;
    notify: (payload: PushNotificationPayload) => Promise<void>;
    retainDownloads?: PushNotificationService['retainDownloads'];
    getConversationMeta?: () => ConversationMeta | undefined;
    rotationFacts?: RotationFacts;
    rotationDispatch?: ConversationManagerOptions['rotationDispatch'];
  },
  slotRef: { slot: ManagedSlot | null },
  workspacePath: string,
): SlotState {
  const conversationId = session.sessionId;
  const visibility = rendererRegisteredVisibility(session);
  // A wall-clock seed does not guarantee distinct cursor ranges across recreated buffers.
  const eventBuffer = new EventBuffer(
    config.bufferSize,
    visibility,
    Date.now() * 1000,
    () => {
      const observers = slotRef.slot?.observers;
      if (observers?.size && [...observers.values()].every((observer) => observer.windowed)) {
        return undefined;
      }
      const branch = session.sessionManager.getBranch();
      const context = session.sessionManager.buildContextEntries?.() ?? branch;
      return extractMessageEntryIds(projectChatEntries(context, branch), visibility);
    },
    callbacks.getConversationMeta,
  );

  const state: SlotState = {
    id: conversationId,
    eventBuffer,
    status: session.isStreaming ? 'working' : 'idle',
    needsAttention: false,
    idleSince: session.isStreaming ? null : Date.now(),
    unsubscribe: () => {},
    pendingUiResponses: new Map(),
    extensionsBound: false,
    sessionIdentity: session,
    panelState: new Map(),
    downloads: [],
    downloadListenerUnsub: undefined,
    panelListenerUnsubs: [],
    panelThrottleTimer: null,
    treeNavigationInProgress: false,
    interaction: createConversationInteractionState(),
  };

  if (state.status === 'working') {
    callbacks.invalidateIdle?.(conversationId);
  }

  const rotation = callbacks.rotationFacts?.bind(session, {
    replaced: slotRef.slot?.slotState.id === conversationId,
    hasPendingChildren: () => !slotRef.slot || hasPendingChildren(slotRef.slot),
  });
  if (rotation) {
    state.rotationPending = (pending) => {
      if (pending) {
        state.archiveAfterReplyBy = undefined;
      }
      rotation.pending(pending);
    };
    state.rotationInputChanged = () => {
      if (state.pendingUiResponses.size) {
        state.archiveAfterReplyBy = undefined;
      }
      rotation.input(state.pendingUiResponses.size > 0);
    };
    state.rotationReset = rotation.reset;
    state.rotationDispatch = (users, archiveAfterReply) => {
      state.archiveAfterReplyBy = archiveAfterReply ? users[0] : undefined;
      if (rotation.dispatch()) {
        callbacks.rotationDispatch?.(conversationId, users);
      }
    };
  }

  // Subscribe to conversation events
  const unsubscribe = session.subscribe((event) => {
    rotation?.event(event);
    if (event.type === 'compaction_start' && event.reason === 'manual' && state.interaction.manualCompaction?.username) {
      // Advance without starting a new turn: failed compaction must preserve Done.
      callbacks.rotationDispatch?.(conversationId, [state.interaction.manualCompaction.username]);
    } else if (event.type === 'agent_start' && state.status !== 'working') {
      state.status = 'working';
      state.idleSince = null;
      callbacks.invalidateIdle?.(conversationId);
      callbacks.onStatusChange?.(conversationId, workspacePath);
    } else if (event.type === 'session_info_changed') {
      // Conversation names are part of the sidebar/conversation metadata snapshot rather
      // than a streamed conversation event. Broadcast that snapshot immediately
      // so the active title and workspace conversation row both stay current.
      callbacks.onStatusChange?.(conversationId, workspacePath);
    } else if (event.type === 'agent_settled' && state.status !== 'idle') {
      // Authoritative idle boundary: raised only when the conversation is genuinely
      // quiescent (no active run, retry, auto-compaction, or queued
      // continuation). Driving the completion push + idle-reap clock off this
      // rather than the terminal `agent_end` avoids a premature "done" push /
      // reap when a queued follow-up continues the conversation after `agent_end`.
      state.status = 'idle';
      state.idleSince = Date.now();
      state.needsAttention = true;
      // A user-aborted run does not warrant a completion push: whoever
      // aborted it is already engaged with the conversation.
      if (!event.aborted && slotRef.slot) {
        callbacks.onConversationIdle?.(conversationId, slotRef.slot);
      }
      state.archiveAfterReplyBy = undefined;
      callbacks.onStatusChange?.(conversationId, workspacePath);
    }
  });

  state.unsubscribe = () => {
    unsubscribe();
    rotation?.close();
  };

  // Bind feature EventBus listeners after the state holder exists.
  state.panelListenerUnsubs = setupSlotPanelListeners(eventBus, state, conversationId, callbacks.sendEvent);
  state.panelListenerUnsubs.push(eventBus.on(SETTINGS_CHANGED_CHANNEL, () => slotRef.slot?.conversationSurface?.refreshSettings()));
  state.downloadListenerUnsub = setupSlotDownloadListener(eventBus, {
    conversationId,
    workspacePath,
    conversationName: session.sessionName,
    state,
    send: callbacks.sendEvent,
    notify: callbacks.notify,
    retainDownloads: callbacks.retainDownloads,
  });

  return state;
}

/** Clean up a SlotState: resolve pending UI, clear timers, unsubscribe listeners. */
function teardownSlotState(state: SlotState): void {
  // Resolve all pending UI responses
  for (const [, pending] of state.pendingUiResponses) {
    pending.resolve(undefined);
  }
  state.pendingUiResponses.clear();

  // Clear panel throttle timer
  if (state.panelThrottleTimer) {
    clearTimeout(state.panelThrottleTimer);
  }

  // Remove feature EventBus listeners.
  state.downloadListenerUnsub?.();
  state.downloadListenerUnsub = undefined;
  for (const unsub of state.panelListenerUnsubs) {
    unsub();
  }
  state.panelListenerUnsubs = [];

  // Unsubscribe from conversation events
  state.unsubscribe();
}

/** EventBus channel on which the settings watcher reports model and thinking-level changes. */
const SETTINGS_CHANGED_CHANNEL = 'pimote:settings-changed';

export { makeConversationSettingsEvent } from './conversation-surface.js';

/**
 * Report model and thinking-level changes from every source (pimote commands,
 * slash commands, extensions, pi's own clamping) on the conversation EventBus, so
 * every observer renders current settings. pi emits no conversation event for a
 * model change; only extensions see `model_select`.
 */
export function createSettingsWatchExtension(): ExtensionFactory {
  return (pi) => {
    const report = () => {
      pi.events.emit(SETTINGS_CHANGED_CHANNEL, undefined);
    };
    pi.on('model_select', report);
    pi.on('thinking_level_select', report);
  };
}

/** Register panel detection and data listeners for a SlotState on an EventBus. */
function setupSlotPanelListeners(eventBus: EventBusController, state: SlotState, conversationId: string, sendEvent: (event: PimoteEvent) => void): Array<() => void> {
  const unsub1 = eventBus.on('pimote:detect:request', () => {
    eventBus.emit('pimote:detect:response', { detected: true });
  });
  const unsub2 = eventBus.on('pimote:panels', (data) => {
    if (applyPanelMessage(state.panelState, data)) {
      scheduleSlotPanelPush(state, conversationId, sendEvent);
    }
  });
  const unsub3 = eventBus.on('pimote:navigate', (data) => {
    const url = isObject(data) && 'url' in data ? data.url : undefined;
    if (typeof url !== 'string' || url.length === 0) {
      return;
    }
    sendEvent({ type: 'pimote_navigate', conversationId, url });
  });
  return [unsub1, unsub2, unsub3];
}

/** Schedule a throttled panel push (~200ms) for a SlotState. */
function scheduleSlotPanelPush(state: SlotState, conversationId: string, sendEvent: (event: PimoteEvent) => void): void {
  if (state.panelThrottleTimer !== null) {
    return;
  }
  state.panelThrottleTimer = setTimeout(() => {
    state.panelThrottleTimer = null;
    try {
      const cards = getMergedPanelCards(state.panelState);
      sendEvent({ type: 'panel_update', conversationId, cards });
    } catch (error) {
      console.error('[PimoteConversationManager] Panel update error:', error);
    }
  }, 200);
}

/**
 * Coalesce concurrent async operations keyed by `key`: while one is in flight,
 * callers passing the same key share its promise instead of starting a second
 * run. The map entry is cleared once the operation settles, so a later call
 * with the same key runs fresh.
 */
export async function singleFlight<V>(map: Map<string, Promise<V>>, key: string, run: () => Promise<V>): Promise<V> {
  const inflight = map.get(key);
  if (inflight) {
    return inflight;
  }
  const p = run().finally(() => {
    map.delete(key);
  });
  map.set(key, p);
  return p;
}

/** An assistant row includes its results, which Pi saves as separate entries. */
function forkLeaf(manager: PiSessionManager, entry: SessionMessageEntry): string | null {
  if (entry.message.role !== 'assistant') {
    return entry.parentId;
  }
  const pending = new Set(entry.message.content.flatMap((block) => (block.type === 'toolCall' ? [block.id] : [])));
  if (pending.size === 0) {
    return entry.id;
  }
  const branch = manager.getBranch();
  const start = branch.findIndex((item) => item.id === entry.id);
  if (start < 0) {
    throw new Error('Select a tool call on the current branch to fork.');
  }
  for (let i = start + 1; i < branch.length; i++) {
    const next = branch[i];
    if (next.type === 'compaction' || next.type === 'branch_summary') {
      break;
    }
    if (next.type !== 'message') {
      continue;
    }
    if (next.message.role !== 'toolResult' || !pending.delete(next.message.toolCallId)) {
      break;
    }
    if (pending.size === 0) {
      return next.id;
    }
  }
  throw new Error('Select a message with all its tool results before forking.');
}

export class PimoteConversationManager {
  private readonly loginOrchestrator: LoginOrchestrator;
  private readonly conversations = new Map<string, ManagedSlot>();
  /** In-flight `openConversation` promises keyed by session file path, so two
   *  concurrent opens of the same on-disk conversation share one runtime instead
   *  of building (and leaking) a second one over the same file. */
  private readonly inFlightOpens = new Map<string, Promise<string>>();
  /** Lifecycle locks keyed by stable conversation id. Archive, resume, and open
   *  callers use this seam so metadata and live-slot transitions cannot cross
   *  each other halfway through an operation. */
  private readonly conversationOperationLocks = new Map<string, Promise<unknown>>();
  /** Coalesce asynchronous extension startup per concrete AgentSession. */
  private readonly extensionBindFlights = new WeakMap<AgentSession, Promise<void>>();
  private readonly changeHistoryRuntimes = new WeakMap<EventBusController, ChangeHistoryRuntime>();
  /** Serialize each initial conversation startup because extensions mutate the shared ModelRuntime. */
  private modelRuntimeStartup: Promise<void> = Promise.resolve();
  /** Set by `dispose()`: every slot below is going down mid-turn. */
  private runtimeTeardown = false;
  private idleCheckHandle: ReturnType<typeof setInterval> | null = null;
  private gitBranchCheckHandle: ReturnType<typeof setInterval> | null = null;
  private gitBranchCheckInFlight = false;
  /** Call-active predicate from the latest startIdleCheck; an active voice
   *  call protects a slot from an explicit close-at request too. */
  private callActiveCheck?: (conversationId: string) => boolean;
  private lastKnownGitBranchByConversation = new Map<string, string | null>();
  private lastKnownGitScopeByConversation = new Map<string, GitScope>();

  onStatusChange?: (conversationId: string, workspacePath: string) => void;
  onArchiveAfterReply?: (user: string, conversationId: string, path: string) => Promise<void>;
  onConversationClosed?: (conversationId: string, workspacePath: string) => void;
  onGitBranchChange?: (conversationId: string, workspacePath: string) => void;
  /** Fired synchronously before a conversation's state is torn down (e.g. idle
   *  reap, explicit close). Consumers use this to drop external bookkeeping
   *  (e.g. `VoiceOrchestrator.endCall`) while the conversation is still addressable. */
  onBeforeConversationClose?: (conversationId: string, workspacePath: string) => Promise<void> | void;
  /** Fired when a re-key collision evicts the slot currently holding the target
   *  conversation ID, BEFORE that slot is closed. Consumers notify every observer of
   *  the evicted slot while it is still addressable via getSlot. */
  onSlotEvicted?: (conversationId: string) => void;
  /** Fired once per concrete re-key, after the slot's maps are re-keyed and
   *  before observers are notified — even when the slot has no observers.
   *  `observerClientIds` names the connections about to receive
   *  conversation_replaced (they apply the swap locally, so profile broadcasts can
   *  skip them). */
  onSlotRekeyed?: (oldId: string, newId: string, workspacePath: string, observerClientIds: ReadonlySet<string>) => Promise<void> | void;

  readonly changeHistoryRecorder?: ConversationChangeRecorder;
  private readonly browserShell?: typeof browserShell;
  private readonly staticHostFactory?: ExtensionFactory;
  private readonly fileDownloadFactory?: ExtensionFactory;
  private readonly appsFactorySupplier: () => ExtensionFactory | undefined;
  private readonly managerExtensionFactory?: ExtensionFactory;
  private readonly managerChildExtensionFactory?: ExtensionFactory;
  private readonly managerRuntimeBuses = new WeakSet<EventBusController>();
  private readonly askManagerFactory?: ExtensionFactory;
  readonly delivery: ConversationDelivery;
  readonly agentActivity: AgentActivity;
  private readonly agents?: AgentService;
  private readonly agentFolders?: ConversationManagerOptions['agentFolders'];
  guestBusy?: (conversationId: string) => boolean;
  onAgentActivity?: (conversationId: string, folder: string) => void;
  onBeforePrompt?: (slot: ManagedSlot) => Promise<void>;
  onCodingReply?: (slot: ManagedSlot, message: string, id: string) => void;
  private readonly topology?: Topology;
  private readonly taskWorkspaces?: ConversationManagerOptions['taskWorkspaces'];
  private readonly rotationFacts?: RotationFacts;
  private readonly rotationDispatch?: ConversationManagerOptions['rotationDispatch'];
  private readonly pimoteDocsFactory?: ExtensionFactory;
  private readonly isVoiceModeActive?: (slot: ManagedSlot) => boolean;
  private readonly configSupplier: () => PimoteConfig;

  private constructor(
    private readonly config: PimoteConfig,
    private readonly pushNotificationService: PushNotificationService,
    private readonly modelRuntime: ModelRuntime,
    options: ConversationManagerOptions = {},
  ) {
    // Login stays server-global and shares the exact runtime every conversation uses.
    this.loginOrchestrator = new LoginOrchestrator(this.modelRuntime);
    this.changeHistoryRecorder = options.changeHistoryRecorder;
    this.browserShell = options.browserShell;
    this.staticHostFactory = options.staticHostFactory;
    this.fileDownloadFactory = options.fileDownloadFactory;
    this.appsFactorySupplier = options.appsFactorySupplier ?? (() => options.appsFactory);
    this.managerExtensionFactory = options.managerExtensionFactory;
    this.managerChildExtensionFactory = options.managerChildExtensionFactory;
    this.askManagerFactory = options.askManagerFactory;
    this.topology = options.topology;
    this.delivery = options.delivery ?? new ConversationDelivery('', () => this);
    this.taskWorkspaces = options.taskWorkspaces;
    this.rotationFacts = options.rotationFacts;
    this.rotationDispatch = options.rotationDispatch;
    this.pimoteDocsFactory = options.pimoteDocsFactory;
    this.isVoiceModeActive = options.isVoiceModeActive;
    this.configSupplier = options.configSupplier ?? (() => this.config);
    this.agentActivity = new AgentActivity(this.rotationFacts, (id, folder) => this.onAgentActivity?.(id, folder));
    this.agentFolders = options.agentFolders;
    this.agents = typeof options.agents === 'function' ? options.agents(this) : options.agents;
  }

  /** Return the effective configuration for a new conversation or extension. */
  private currentConfig(): PimoteConfig {
    return this.configSupplier();
  }

  /** Run one shared-model startup operation at a time so provider registration and refreshes cannot overlap. */
  async serializeModelRuntimeStartup<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.modelRuntimeStartup;
    let release!: () => void;
    this.modelRuntimeStartup = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  /** Initialize the one process-lifetime Pi model/auth runtime before serving conversations. */
  static async create(config: PimoteConfig, pushNotificationService: PushNotificationService, options: ConversationManagerOptions = {}): Promise<PimoteConversationManager> {
    const modelRuntime = await ModelRuntime.create();
    return new PimoteConversationManager(config, pushNotificationService, modelRuntime, options);
  }

  getAgent(id: string): AgentChat | undefined {
    return this.agentActivity.get(id)?.chat;
  }

  getAgents(): Array<AgentChat> {
    return this.agentActivity.listLiveConversations().map(({ chat }) => chat);
  }

  async resolveAgentFolder(id: string): Promise<string | undefined> {
    if (!isAgentConversationId(id)) {
      return undefined;
    }
    const live = this.getAgent(id);
    if (live) {
      return live.folder;
    }
    if (agentConversationId(this.config.managerRoot) === id) {
      return this.config.managerRoot;
    }
    return (await this.agentFolders?.())?.find((folder) => agentConversationId(folder) === id);
  }

  async agentFolder(path: string): Promise<string | undefined> {
    const marker = await lstat(resolve(path, 'SOUL.md')).catch((error: unknown) => {
      if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) {
        throw error;
      }
      return undefined;
    });
    if (marker?.isFile()) {
      return realpath(path);
    }
    if (this.agents) {
      const canonical = await realpath(path).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
          return resolve(path);
        }
        throw error;
      });
      if (canonical === this.config.managerRoot || this.getAgent(agentConversationId(canonical))) {
        throw new Error('Agent SOUL.md is missing');
      }
    }
    return undefined;
  }

  async unloadIdleAgent(id: string) {
    const chat = this.getAgent(id);
    if (chat) {
      const idle = () => !this.callActiveCheck?.(id) && this.agentActivity.idle(chat);
      if (!idle() || !(await chat.canUnload()) || !idle()) {
        throw new Error('Agent is still active.');
      }
      await this.closeConversation(id);
    }
  }

  isAgentLoaded(folder: string) {
    return this.agents?.isLoaded(folder) ?? false;
  }

  async archiveGuest(host: string, agentId: string): Promise<void> {
    await this.agents?.archiveGuest(host, agentId);
  }

  async openAgent(folder: string): Promise<AgentChat | undefined> {
    const canonical = await this.agentFolder(folder);
    if (!canonical) {
      return undefined;
    }
    return this.loadAgent(canonical);
  }

  private async loadAgent(canonical: string): Promise<AgentChat> {
    if (!this.agents || this.runtimeTeardown) {
      throw new Error('Agent service unavailable');
    }
    const chat = await this.agents.open(canonical);
    const projection = await agentProjection(chat);
    this.agentActivity.track(chat, projection.state().messageCount);
    return chat;
  }

  private assertTaskOwner(requested: string, actual: string): void {
    if (requested !== actual && (this.taskWorkspaces?.primaryFor(requested) || this.taskWorkspaces?.primaryFor(actual))) {
      throw new Error('The conversation does not belong to this task workspace.');
    }
  }

  /**
   * Open (or reopen) a conversation, returning its id.
   *
   * For an existing on-disk conversation (`sessionFilePath` provided), this guards
   * against ever binding a SECOND pi runtime to the same session file: it
   * returns the already-open conversation's id when it's live in memory, and
   * coalesces concurrent opens of the same file into a single runtime. Without
   * this, a reconnect double-fire or two devices opening the same conversation race
   * between the (miss) existence check and the eventual `conversations.set`, spawn
   * two runtimes appending to one file (corrupting history), and leak the
   * first. New conversations (no file) create a fresh file each time, so they need
   * no coalescing.
   */
  async openConversation(workspacePath: string, sessionFilePath?: string, draftIdOrOptions?: string | OpenConversationOptions): Promise<string> {
    const options: OpenConversationOptions = typeof draftIdOrOptions === 'string' ? { draftId: draftIdOrOptions } : (draftIdOrOptions ?? {});
    return withWorkspaceOpen(this.taskWorkspaces, workspacePath, async () => {
      const folder = await this.agentFolder(workspacePath);
      if (folder) {
        if (sessionFilePath || options.draftId || options.seedCompactionSummary || options.seedCompactionHarnessSwitch || options.priorDisplayMessages) {
          throw new Error('Agent workspaces have one pinned conversation');
        }
        return this.withConversationOperation(agentConversationId(folder), async () => (await this.loadAgent(folder)).id);
      }
      if (!sessionFilePath) {
        const piSessionManager = PiSessionManager.create(workspacePath, undefined, { id: options.draftId });
        if (options.conversationName) {
          piSessionManager.appendSessionInfo(options.conversationName);
        }
        if (options.seedCompactionSummary) {
          if (options.priorDisplayMessages?.length) {
            const snapshot = this.modelRuntime.getAvailableSnapshot();
            const fallbackModel =
              (options.modelId ? snapshot.find((candidate) => candidate.id === options.modelId && (!options.provider || candidate.provider === options.provider)) : undefined) ??
              snapshot[0];
            for (const message of options.priorDisplayMessages) {
              const text = message.content
                .flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
                .join('\n')
                .trim();
              const timestamp = typeof message.createdAtMs === 'number' && Number.isFinite(message.createdAtMs) ? message.createdAtMs : Date.now();
              if (message.role === 'user' && text) {
                piSessionManager.appendMessage({ role: 'user', content: [{ type: 'text', text }], timestamp });
              } else if (message.role === 'assistant' && text && fallbackModel) {
                piSessionManager.appendMessage({
                  role: 'assistant',
                  content: [{ type: 'text', text }],
                  api: fallbackModel.api,
                  provider: fallbackModel.provider,
                  model: fallbackModel.id,
                  usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                  stopReason: 'stop',
                  timestamp,
                });
              } else if (message.role === 'compactionSummary' && text) {
                piSessionManager.appendCompaction(text, null, 0, message.harnessSwitch ? { harnessSwitch: message.harnessSwitch } : undefined);
              }
            }
          }
          piSessionManager.appendCompaction(
            options.seedCompactionSummary,
            null,
            0,
            options.seedCompactionHarnessSwitch ? { harnessSwitch: options.seedCompactionHarnessSwitch } : undefined,
          );
          piSessionManager.appendCustomEntry(CONVERSATION_IDLE_MARKER, { at: new Date().toISOString() });
        }
        const id = await this.openConversationRuntime(workspacePath, piSessionManager, undefined, options.seedCompactionSummary ? undefined : options);
        if (options.modelId && options.seedCompactionSummary) {
          const slot = this.conversations.get(id);
          if (slot) {
            try {
              const available = await this.modelRuntime.getAvailable();
              const matched = available.find((candidate) => candidate.id === options.modelId && (!options.provider || candidate.provider === options.provider));
              if (matched) {
                await slot.session.setModel(matched);
                slot.conversationSurface?.refreshSettings();
              }
            } catch (error) {
              console.warn('[PimoteConversationManager] Could not select initial model:', error);
            }
          }
        }
        return id;
      }
      const id = await singleFlight(this.inFlightOpens, sessionFilePath, async () => {
        const alreadyOpenId = this.findSlotIdBySessionFile(sessionFilePath);
        if (alreadyOpenId) {
          const slot = this.conversations.get(alreadyOpenId);
          if (slot) {
            this.assertTaskOwner(workspacePath, slot.workspacePath);
            await this.ensureExtensionsBound(slot);
          }
          return alreadyOpenId;
        }
        return this.openConversationRuntime(workspacePath, PiSessionManager.open(sessionFilePath));
      });
      const slot = this.conversations.get(id);
      if (slot) {
        this.assertTaskOwner(workspacePath, slot.workspacePath);
      }
      return id;
    });
  }

  /** Open a separate runtime at the selected message without replacing the source slot. */
  async forkConversation(
    slot: ManagedSlot,
    entryId: string,
    workspacePath: string,
  ): Promise<{ cancelled: true } | { cancelled: false; conversationId: string; selectedText?: string }> {
    return withWorkspaceOpen(this.taskWorkspaces, workspacePath, () => this.forkInto(slot, entryId, workspacePath));
  }

  private async forkInto(
    slot: ManagedSlot,
    entryId: string,
    workspacePath: string,
  ): Promise<{ cancelled: true } | { cancelled: false; conversationId: string; selectedText?: string }> {
    if (await this.agentFolder(workspacePath)) {
      throw new Error('Agent workspaces have one pinned conversation');
    }
    const source = slot.session;
    const assertStableHistory = () => {
      if (source.isCompacting || slot.slotState.treeNavigationInProgress) {
        throw new Error('Wait for compaction or tree navigation to finish before forking.');
      }
    };
    assertStableHistory();
    const entry = source.sessionManager.getEntry(entryId);
    if (entry?.type !== 'message' || (entry.message.role !== 'user' && entry.message.role !== 'assistant')) {
      throw new Error('Select a saved user or assistant message to fork.');
    }
    if (!(await stat(workspacePath).catch(() => null))?.isDirectory()) {
      throw new Error('The working directory does not exist or is not a directory.');
    }

    const leaf = forkLeaf(source.sessionManager, entry);
    const position = entry.message.role === 'assistant' ? 'at' : 'before';
    const event = { type: 'session_before_fork', entryId, position, preserveSource: true } as const;
    const veto = await source.extensionRunner.emit(event);
    if (veto?.cancel) {
      return { cancelled: true };
    }
    assertStableHistory();

    const previousSessionFile = source.sessionFile;
    let fork: PiSessionManager;
    if (leaf) {
      if (!previousSessionFile || !existsSync(previousSessionFile)) {
        throw new Error('The source conversation has not been saved yet.');
      }
      fork = PiSessionManager.open(previousSessionFile, undefined, workspacePath);
      fork.createBranchedSession(leaf);
    } else {
      fork = PiSessionManager.create(workspacePath, undefined, { parentSession: previousSessionFile });
    }

    const submissionId = entry.message.role === 'user' ? entry.submission?.id : undefined;
    if (submissionId && stagedChatPosts(fork.getBranch()).some((post) => post.submission.id === submissionId)) {
      fork.appendCustomEntry(CHAT_POST_REWOUND, submissionId, { persist: true });
    }
    const content = entry.message.role === 'user' ? entry.message.content : undefined;
    const selectedText = Array.isArray(content) ? content.map((part) => (part.type === 'text' ? part.text : '')).join('') : content;
    const conversationId = await this.openConversationRuntime(workspacePath, fork, { type: 'session_start', reason: 'fork', previousSessionFile });
    return { cancelled: false, conversationId, selectedText };
  }

  /** Serialize metadata and runtime lifecycle changes for one stable conversation
   *  id. Callers keep lookup, archive checks, opens, and closes inside this
   *  operation so an archive cannot close a slot that a resume just opened. */
  withConversationOperation<T>(conversationId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.conversationOperationLocks.get(conversationId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    const settled = current.finally(() => {
      if (this.conversationOperationLocks.get(conversationId) === settled) {
        this.conversationOperationLocks.delete(conversationId);
      }
    });
    this.conversationOperationLocks.set(conversationId, settled);
    return settled;
  }

  /** Find the id of an open slot bound to the given session file, if any. */
  private findSlotIdBySessionFile(sessionFilePath: string): string | undefined {
    for (const [sid, slot] of this.conversations) {
      if (slot.session.sessionFile === sessionFilePath) {
        return sid;
      }
    }
    return undefined;
  }

  /** Find the current map key for one slot by object identity. */
  private findMapKeyForSlot(slot: ManagedSlot): string | undefined {
    for (const [conversationId, candidate] of this.conversations) {
      if (candidate === slot) {
        return conversationId;
      }
    }
    return undefined;
  }

  /**
   * Bind one concrete AgentSession exactly once. The flight is keyed by object
   * identity because a replacement can reuse its predecessor's conversation ID.
   */
  private async cleanupFailedReset(slot: ManagedSlot): Promise<void> {
    const currentId = this.findMapKeyForSlot(slot);
    if (currentId === undefined) {
      return;
    }
    await this.closeConversation(currentId);
  }

  /** Ensure one shared root surface for this concrete AgentSession. */
  private ensureRootConversationSurface(slot: ManagedSlot): ConversationSurface {
    if (slot.conversationSurface) {
      return slot.conversationSurface;
    }
    const surface = createConversationSurface({
      conversationId: slot.slotState.id,
      session: slot.session,
      kind: 'root',
      eventBuffer: slot.slotState.eventBuffer,
      interaction: slot.slotState.interaction,
      rotationPending: slot.slotState.rotationPending,
      rotationDispatch: slot.slotState.rotationDispatch,
      doneRevision: () => {
        const fact = this.rotationFacts?.get(slot.slotState.id);
        return fact?.phase === 'done' ? fact.revision : undefined;
      },
      connectedUsers: () => connectedSlotUsers(slot),
      onBeforePrompt: async () => this.onBeforePrompt?.(slot),
      onCodingReply: (message, id) => this.onCodingReply?.(slot, message, id),
      beforeAbort: () => {
        slot.eventBusRef.current?.emit('pimote:voice:cancel-pending', undefined);
        resolveAllSlotPendingUi(slot);
      },
      sendToClient: (clientId, event) => {
        const observer = slot.observers.get(clientId);
        return observer ? sendObserverEvent(slot, observer, event) : false;
      },
      getGitBranch: () => this.getLastKnownGitBranch(slot.slotState.id),
      getGitScope: () => this.getLastKnownGitScope(slot.slotState.id),
      onCompaction: () => {
        // The compacted context replaces rows the live stream never removes.
        const observers = [...slot.observers.values()];
        if (observers.length === 0) {
          surface.invalidateReplay();
          return;
        }
        const shared: ConversationResetShared = {};
        if (observers.some((observer) => !observer.windowed)) {
          shared.snapshot = surface.refreshSnapshot();
        } else {
          surface.invalidateReplay();
        }
        for (const observer of observers) {
          void observer
            .onConversationReset?.(slot, { kind: 'compacted' }, undefined, shared)
            ?.catch((error: unknown) => console.error('[PimoteConversationManager] compaction resync failed:', error));
        }
      },
    });
    slot.conversationSurface = surface;
    slot.conversationSurfaceUnsubscribe = surface.subscribe((event) => sendSlotEvent(slot, event));
    void surface.ensureInitialized().catch((error: unknown) => {
      console.error('[PimoteConversationManager] Root conversation surface initialization failed:', error);
    });
    return surface;
  }

  private closeRootConversationSurface(slot: ManagedSlot): void {
    slot.conversationSurfaceUnsubscribe?.();
    slot.conversationSurfaceUnsubscribe = undefined;
    slot.conversationSurface?.close();
    slot.conversationSurface = undefined;
  }

  /** Create a root host without adding child runtimes to this manager's slots. */
  private createSubagentHostForSlot(slot: ManagedSlot, provider: SubagentPresentationProvider): SubagentHost {
    return createSubagentHost({
      provider,
      emitParentEvent: (event) => publishSubagentEvent(slot, event),
      bufferCapacity: this.currentConfig().bufferSize,
    });
  }

  /**
   * Follow provider discovery for one root. A new provider replaces the host
   * and the root presenters; removal shuts the host down. Observers receive a
   * fresh root snapshot because annotations changed.
   */
  private async applySubagentProvider(slot: ManagedSlot, provider: SubagentPresentationProvider | undefined): Promise<void> {
    if (slot.subagentClosed || this.findMapKeyForSlot(slot) === undefined || slot.subagentProvider === provider) {
      return;
    }
    const hadProvider = slot.subagentProvider !== undefined;
    await this.shutdownSubagentHost(slot, 'replaced');
    if (slot.subagentClosed || this.findMapKeyForSlot(slot) === undefined) {
      return;
    }
    this.ensureRootConversationSurface(slot).setPresenters(provider?.presenters);
    if (provider) {
      const host = this.createSubagentHostForSlot(slot, provider);
      slot.subagentProvider = provider;
      slot.subagentHost = host;
      await this.startSubagentHost(slot, host, 0);
    }
    if (hadProvider || provider) {
      const observers = [...slot.observers.values()];
      if (observers.length > 0) {
        const shared: ConversationResetShared = {};
        await Promise.all(observers.map((observer) => observer.onConversationReset?.(slot, { kind: 'unchanged' }, undefined, shared)));
      }
    }
  }

  /** Start a host. A failure keeps the host installed, where opens answer retry, and starts it again later. */
  private async startSubagentHost(slot: ManagedSlot, host: SubagentHost, attempt: number): Promise<void> {
    try {
      const snapshot = await host.start();
      if (slot.subagentHost === host) {
        sendSlotEvent(slot, { type: 'subagent_snapshot', conversationId: slot.slotState.id, ...snapshot });
        sendSlotEvent(slot, makeSubagentBoardsEvent(slot));
      }
    } catch (error) {
      console.error('[PimoteConversationManager] Subagent host start failed:', error);
      if (slot.subagentHost !== host) {
        return;
      }
      const delay = Math.min(30_000, 1000 * 2 ** attempt);
      slot.subagentStartRetry = setTimeout(() => {
        slot.subagentStartRetry = undefined;
        if (slot.subagentHost === host) {
          void this.startSubagentHost(slot, host, attempt + 1);
        }
      }, delay);
    }
  }

  /** Dispose a host, but keep the discovery listener alive for replacement. */
  private async shutdownSubagentHost(slot: ManagedSlot, reason: 'replaced' | 'unavailable' = 'unavailable'): Promise<void> {
    const host = slot.subagentHost;
    slot.subagentHost = undefined;
    slot.subagentProvider = undefined;
    if (slot.subagentStartRetry !== undefined) {
      clearTimeout(slot.subagentStartRetry);
      slot.subagentStartRetry = undefined;
    }
    if (!host) {
      return;
    }
    await host.shutdown(reason);
  }

  /** Close discovery and the provider host at a root lifecycle boundary. */
  private async shutdownSubagentIntegration(slot: ManagedSlot, reason: 'replaced' | 'unavailable' = 'unavailable', retainRecording = false): Promise<void> {
    slot.subagentClosed = true;
    if (!retainRecording) {
      slot.changeHistoryRuntime?.close();
      slot.changeHistoryRuntime = undefined;
    }
    slot.subagentDiscoveryUnsubscribe?.();
    slot.subagentDiscoveryUnsubscribe = undefined;
    slot.subagentDiscovery?.close();
    slot.subagentDiscovery = undefined;
    slot.subagentDiscoveryBus = undefined;
    await slot.subagentTransition?.catch(() => undefined);
    slot.subagentTransition = undefined;
    await this.shutdownSubagentHost(slot, reason);
  }

  /** Install discovery before extension binding so session_start registration is observed. */
  private prepareSubagentDiscovery(slot: ManagedSlot): void {
    const eventBus = slot.eventBusRef.current;
    if (!eventBus) {
      return;
    }
    if (slot.subagentDiscovery && slot.subagentDiscoveryBus === eventBus) {
      return;
    }
    slot.subagentDiscoveryUnsubscribe?.();
    slot.subagentDiscovery?.close();
    slot.changeHistoryRuntime?.close();
    const changeHistoryRuntime = this.changeHistoryRuntimes.get(eventBus);
    changeHistoryRuntime?.activate();
    slot.changeHistoryRuntime = changeHistoryRuntime;
    slot.subagentDiscoveryUnsubscribe = undefined;
    slot.subagentDiscoveryBus = eventBus;
    slot.subagentClosed = false;
    const discovery = discoverProvider(eventBus);
    slot.subagentDiscovery = discovery;
    slot.subagentDiscoveryUnsubscribe = discovery.subscribe((provider) => {
      if (slot.subagentClosed) {
        return;
      }
      const rootCwd = slot.session.sessionManager.getCwd();
      const managerTools = this.managerRuntimeBuses.has(eventBus) ? this.managerChildExtensionFactory : undefined;
      provider?.setChildExtensionFactory?.(() => [
        ...this.sharedExtensionFactories(),
        createTaskGoalExtension(() => this.taskWorkspaces?.getByPath?.(rootCwd)?.goal),
        ...(managerTools ? [managerTools] : []),
      ]);
      const shell = this.browserShell;
      if (shell && provider?.setChildBashFactory) {
        const rootId = slot.session.sessionId;
        provider.setChildBashFactory((services, path, sections) => shell(services, rootId, path, sections));
      }
      changeHistoryRuntime?.replaceProvider(provider);
      const previous = slot.subagentTransition ?? Promise.resolve();
      const transition = previous.catch(() => undefined).then(() => this.applySubagentProvider(slot, provider));
      slot.subagentTransition = transition;
      void transition.catch((error: unknown) => {
        console.error('[PimoteConversationManager] Subagent provider host error:', error);
      });
    });
  }

  private async ensureExtensionsBound(slot: ManagedSlot): Promise<void> {
    this.prepareSubagentDiscovery(slot);
    if (this.findMapKeyForSlot(slot) === undefined) {
      throw new Error('Conversation slot is no longer live');
    }
    const session = slot.session;
    const state = slot.slotState;
    if (state.extensionsBound && state.sessionIdentity === session) {
      await slot.subagentTransition;
      return;
    }

    const existing = this.extensionBindFlights.get(session);
    if (existing) {
      await existing;
      if (slot.session === session && slot.slotState === state && state.extensionsBound && state.sessionIdentity === session) {
        await slot.subagentTransition;
        return;
      }
      return this.ensureExtensionsBound(slot);
    }

    const bind = Promise.resolve().then(async () => {
      const uiContext = createExtensionUIBridge(slot, this.pushNotificationService, {
        isVoiceModeActive: () => this.isVoiceModeActive?.(slot) ?? false,
      });
      const commandContextActions = createCommandContextActions(slot, this);
      await session.bindExtensions({ uiContext, commandContextActions });
      // A session_start handler can synchronously trigger a replacement. Do
      // not mark the old state as bound after that replacement wins the slot.
      if (this.findMapKeyForSlot(slot) === undefined || slot.session !== session || slot.slotState !== state) {
        return;
      }
      state.extensionsBound = true;
      state.sessionIdentity = session;
      await slot.subagentTransition;
    });
    this.extensionBindFlights.set(session, bind);
    try {
      await bind;
    } finally {
      if (this.extensionBindFlights.get(session) === bind) {
        this.extensionBindFlights.delete(session);
      }
    }
  }

  private sharedExtensionFactories(): Array<ExtensionFactory> {
    const apps = this.appsFactorySupplier();
    return [quoteContext, ...(this.pimoteDocsFactory ? [this.pimoteDocsFactory] : []), ...(apps ? [apps] : [])];
  }

  /** Open one conversation, serializing only the shared model-runtime startup & binding window. */
  private async openConversationRuntime(
    requestedPath: string,
    sessionManager: PiSessionManager,
    sessionStartEvent?: SessionStartEvent,
    initial?: OpenConversationOptions,
  ): Promise<string> {
    const eventBusRef: CurrentRef<EventBusController | null> = { current: null };
    const sharedModelRuntime = this.modelRuntime;
    const effectiveWorkspacePath = sessionManager.getCwd();
    if (await this.agentFolder(effectiveWorkspacePath)) {
      throw new Error('Agent workspaces have one pinned conversation');
    }
    if (this.taskWorkspaces && effectiveWorkspacePath !== requestedPath) {
      this.assertTaskOwner(requestedPath, effectiveWorkspacePath);
      await this.taskWorkspaces.verify(effectiveWorkspacePath);
    }

    const staticHostFactory = this.staticHostFactory;
    const fileDownloadFactory = this.fileDownloadFactory;
    const conversationResumeFactory = createConversationResumeExtension({
      isRuntimeTeardown: () => this.isRuntimeTeardown(),
    });

    let creatingInitialRuntime = true;
    const factory: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      // Services load extension factories before constructing AgentSession.
      // Bind this explicit per-runtime holder before session_start is emitted
      // by bindExtensions; replacement runtimes get a fresh holder/factory.
      const voiceSessionRef: CurrentRef<AgentSession | null> = { current: null };
      const previousEventBus = eventBusRef.current;
      let createdSession: AgentSession | undefined;
      try {
        const voiceExtensionFactory = createVoiceExtension({
          getConversation: () => {
            if (!voiceSessionRef.current) {
              throw new Error('Voice session is not bound yet');
            }
            return voiceSessionRef.current;
          },
        });
        const taskPrimary = this.taskWorkspaces?.primaryFor(cwd);
        if (taskPrimary) {
          prepareTaskRecord(sessionManager, taskPrimary, agentDir);
        } else if (this.taskWorkspaces) {
          const original = sessionManager.getHeader()?.cwd;
          if (original && original !== cwd) {
            this.assertTaskOwner(original, cwd);
            await this.taskWorkspaces.verify(original);
          }
        }
        const facts = this.rotationFacts;
        const completion = facts
          ? createConversationDoneExtension(
              sessionManager,
              (landed, assessment) => {
                const task = this.taskWorkspaces?.getByPath?.(cwd);
                if (task) {
                  for (const name of Object.keys(landed)) {
                    if (!task.checkouts.some((checkout) => checkout.name === name && checkout.mode === 'worktree')) {
                      throw new Error(`Unknown worktree: ${name}`);
                    }
                  }
                }
                facts.declare(sessionManager, landed, assessment);
              },
              () => this.taskWorkspaces?.getByPath?.(cwd),
              this.currentConfig().conversationDoneCriteria,
            )
          : undefined;
        const eventBus = createEventBus();
        eventBusRef.current = eventBus;
        const changeHistoryRuntime = this.changeHistoryRecorder ? createChangeHistoryRuntime(this.changeHistoryRecorder, sessionManager) : undefined;
        if (changeHistoryRuntime) {
          this.changeHistoryRuntimes.set(eventBus, changeHistoryRuntime);
        }
        const managerTools: Array<ExtensionFactory> = [];
        if (this.managerExtensionFactory || this.askManagerFactory) {
          if (await loadManagerExtension({ cwd }, this.config)) {
            if (this.managerExtensionFactory) {
              this.managerRuntimeBuses.add(eventBus);
              managerTools.push(this.managerExtensionFactory, createManagerDiscoveryExtension(sessionManager));
              if (this.topology?.aggregates) {
                managerTools.push(createRemoteManagerExtension(this.delivery, this.topology, sessionManager));
              }
            }
          } else if (this.askManagerFactory) {
            managerTools.push(this.askManagerFactory);
          }
        }
        const shellSections: Record<string, string> = {};
        const shellPrompt: ExtensionFactory = (pi) => {
          pi.on('before_agent_start', (event) => {
            if (pi.getActiveTools().includes('bash')) {
              Object.assign(event.systemPromptOptions.sections, shellSections);
            }
          });
        };
        const extensionFactories = [
          ...(this.browserShell ? [shellPrompt] : []),
          ...(changeHistoryRuntime ? [{ name: 'conversation-change-history', factory: changeHistoryRuntime.extension }] : []),
          voiceExtensionFactory,
          ...this.sharedExtensionFactories(),
          ...(staticHostFactory ? [staticHostFactory] : []),
          ...(fileDownloadFactory ? [fileDownloadFactory] : []),
          createConversationMessageExtension(sessionManager, cwd, this.delivery),
          ...managerTools,
          completion ?? createTaskGoalExtension(() => this.taskWorkspaces?.getByPath?.(cwd)?.goal),
          // SDK sessions skip pi's built-in extensions, so register Pi's
          // codemode, tool-search, and MCP extensions here. Codemode and
          // tool-search stay inactive until settings or MCP exposure activates
          // them; MCP reads Pi's mcp.json configuration at session start.
          createCodemodeExtension(),
          createToolSearchExtension(),
          createMcpExtension(),
          createSettingsWatchExtension(),
          conversationResumeFactory,
        ];

        const resourceLoaderOptions: NonNullable<CreateAgentSessionServicesOptions['resourceLoaderOptions']> = {
          eventBus,
          extensionFactories,
          agentsFilesOverride: taskPrimary ? ({ agentsFiles }) => taskContextFiles(taskPrimary, cwd, agentDir, agentsFiles) : undefined,
        };
        if (changeHistoryRuntime) {
          resourceLoaderOptions.extensionsOverride = prioritizeChangeHistoryExtension;
        }
        const services = await createAgentSessionServices({
          cwd,
          agentDir,
          modelRuntime: sharedModelRuntime,
          resourceLoaderOptions,
        });

        const bash = await this.browserShell?.(services, sessionManager.getSessionId(), [], shellSections);
        const selection = creatingInitialRuntime ? initial : undefined;
        const model = selection?.modelId
          ? (await sharedModelRuntime.getAvailable()).find((candidate) => candidate.id === selection.modelId && (!selection.provider || candidate.provider === selection.provider))
          : undefined;
        if (selection?.modelId && !model) {
          throw new Error(`Model not found: ${selection.modelId}`);
        }
        const thinkingLevel = model && selection?.thinkingLevel ? getSupportedThinkingLevels(model).find((level) => level === selection.thinkingLevel) : undefined;
        if (selection?.thinkingLevel && !thinkingLevel) {
          throw new Error(`Unsupported thinking level for ${selection.modelId}: ${selection.thinkingLevel}`);
        }
        const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, thinkingLevel, customTools: bash ? [bash] : undefined });
        createdSession = result.session;
        voiceSessionRef.current = result.session;
        return {
          ...result,
          services,
          diagnostics: services.diagnostics,
        };
      } catch (error) {
        // AgentSessionRuntime does not own a result until its factory resolves.
        // Dispose a session created before a later factory step failed so a
        // replacement cannot leave extension listeners and MCP resources live.
        eventBusRef.current?.clear();
        if (previousEventBus && previousEventBus !== eventBusRef.current) {
          previousEventBus.clear();
        }
        if (createdSession) {
          try {
            createdSession.dispose();
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Conversation runtime factory and cleanup failed', { cause: cleanupError });
          }
        }
        throw error;
      }
    };

    const slot = await this.serializeModelRuntimeStartup(async () => {
      // The initial runtime is already inside this manager's startup lease. Later
      // replacements reuse the same factory after that lease has ended, so they
      // must acquire the lease themselves.
      const serializedFactory: CreateAgentSessionRuntimeFactory = async (options) => {
        if (creatingInitialRuntime) {
          return factory(options);
        }
        // A Pi extension can switch to another saved conversation. Its destination
        // must remain reserved until the slot has been rebound or rolled back.
        if (this.taskWorkspaces) {
          const frame = slotLifecycleContext.getStore()?.frame;
          if (!frame || frame.releaseTaskOpen) {
            throw new ConversationLifecycleError();
          }
          frame.releaseTaskOpen = this.taskWorkspaces.beginOpen(options.cwd);
          await this.taskWorkspaces.verify(options.cwd);
        }
        return this.serializeModelRuntimeStartup(() => factory(options));
      };
      const runtime = await createAgentSessionRuntime(serializedFactory, {
        cwd: effectiveWorkspacePath,
        agentDir: getAgentDir(),
        sessionManager,
        sessionStartEvent,
      });
      creatingInitialRuntime = false;

      const session = runtime.session;
      const conversationId = session.sessionId;
      console.log(`[pimote] openConversation: session model: ${session.model ? `${session.model.provider}/${session.model.id}` : 'none'}`);

      // The callbacks need to reference the slot before its construction finishes.
      const slotRef: SlotRef = { slot: null };
      const eventBus = eventBusRef.current;
      let createdSlot: ManagedSlot | undefined;
      try {
        if (!eventBus) {
          throw new Error('Conversation event bus is not bound');
        }
        const slotState = createSlotState(
          session,
          eventBus,
          this.currentConfig(),
          {
            rotationFacts: this.rotationFacts,
            rotationDispatch: this.rotationDispatch,
            onStatusChange: (sid, fp) => this.onStatusChange?.(sid, fp),
            onConversationIdle: (sid, s) => this.handleConversationIdle(sid, s),
            invalidateIdle: (id) => this.pushNotificationService.invalidateIdle?.(id),
            sendEvent: (e) => {
              const currentSlot = slotRef.slot;
              if (!currentSlot) {
                throw new Error('Conversation slot is not ready');
              }
              sendSlotEvent(currentSlot, e);
            },
            notify: (payload) => this.pushNotificationService.notify(payload),
            retainDownloads: (id, ids) => this.pushNotificationService.retainDownloads?.(id, ids),
            getConversationMeta: () =>
              slotRef.slot?.observers.size ? makeConversationMeta(session, this.getLastKnownGitBranch(conversationId), this.getLastKnownGitScope(conversationId)) : undefined,
          },
          slotRef,
          effectiveWorkspacePath,
        );

        const slot: ManagedSlot = {
          guestActive: () => !this.runtimeTeardown && !!this.guestBusy?.(slot.slotState.id),
          runtime: guardSlotRuntime(
            () => slot,
            runtime,
            (failedSlot) => this.cleanupFailedReset(failedSlot),
          ),
          workspacePath: effectiveWorkspacePath,
          eventBusRef,
          observers: new Map(),
          slotState,
          subagentClosed: false,
          get session() {
            return this.runtime.session;
          },
        };
        createdSlot = slot;
        slotRef.slot = createdSlot;
        this.ensureRootConversationSurface(createdSlot);
      } catch (error) {
        try {
          await runtime.dispose();
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Slot state creation and cleanup failed', { cause: cleanupError });
        }
        throw error;
      }

      if (!createdSlot) {
        throw new Error('Conversation slot was not created');
      }

      // Publish the live slot before startup so extension session_start handlers
      // can resolve it through manager-owned buses. Failure rolls back through
      // the same runtime disposal path as an ordinary close.
      this.conversations.set(conversationId, createdSlot);
      try {
        createdSlot.runtime.setRebindSession(async () => {
          await this.handleRuntimeSessionReplacement(createdSlot);
        });
        await this.ensureExtensionsBound(createdSlot);
        return createdSlot;
      } catch (error) {
        try {
          const liveConversationId = this.findMapKeyForSlot(createdSlot);
          if (liveConversationId !== undefined) {
            await this.closeConversation(liveConversationId);
          } else {
            await createdSlot.runtime.dispose();
          }
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Conversation opening and cleanup failed', { cause: cleanupError });
        }
        throw error;
      }
    });

    // Git branch and scope queries do not touch the shared ModelRuntime — run outside the startup mutex.
    const liveConversationId = slot.slotState.id;
    try {
      const branch = await getGitBranch(slot.workspacePath);
      const scope = await this.readGitScope(liveConversationId, slot.workspacePath, branch);
      if (this.conversations.get(liveConversationId) === slot) {
        this.lastKnownGitBranchByConversation.set(liveConversationId, branch);
        this.lastKnownGitScopeByConversation.set(liveConversationId, scope);
      }
      return liveConversationId;
    } catch (error) {
      try {
        const currentId = this.findMapKeyForSlot(slot);
        if (currentId !== undefined) {
          await this.closeConversation(currentId);
        } else {
          await slot.runtime.dispose();
        }
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Conversation opening and cleanup failed', { cause: cleanupError });
      }
      throw error;
    }
  }

  private handleConversationIdle(conversationId: string, slot: ManagedSlot): void {
    const by = slot.slotState.archiveAfterReplyBy;
    const last = by ? slot.session.messages.at(-1) : undefined;
    if (by && this.onArchiveAfterReply && last?.role === 'assistant' && last.stopReason === 'stop') {
      void this.onArchiveAfterReply(by, conversationId, slot.workspacePath).catch((error: unknown) => {
        console.warn('[rotation] Could not archive after reply', error);
        if (this.getConversation(conversationId) === slot && slot.slotState.status === 'idle') {
          this.notifyIdle(conversationId, slot);
        }
      });
      return;
    }
    this.notifyIdle(conversationId, slot);
  }

  private notifyIdle(conversationId: string, slot: ManagedSlot): void {
    const workspacePath = slot.workspacePath;
    const workspaceName = workspacePath.split('/').pop() ?? 'Unknown';
    const firstMessage = firstPrompt(slot.session)?.slice(0, 100);
    const lastAgentMessage = this.extractLastAgentMessage(slot);
    this.pushNotificationService
      .notify({
        workspaceName,
        workspacePath,
        conversationId,
        conversationName: slot.session.sessionName,
        firstMessage,
        reason: 'idle',
        lastAgentMessage,
      })
      .catch((error: unknown) => console.error('[PimoteConversationManager] Push notification error:', error));
  }

  private extractLastAgentMessage(slot: ManagedSlot): string | undefined {
    const messages = slot.session.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.role !== 'assistant') {
        continue;
      }
      const text = msg.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('');
      if (text) {
        return text.slice(0, 200);
      }
      break;
    }
    return undefined;
  }

  async closeConversation(conversationId: string): Promise<void> {
    const agent = this.getAgent(conversationId);
    if (agent) {
      await this.onBeforeConversationClose?.(conversationId, agent.folder);
      await this.agents?.unload(agent.folder);
      return;
    }
    const slot = this.conversations.get(conversationId);
    if (!slot) {
      return;
    }

    await runSlotLifecycle(slot, 'close', async () => {
      if (this.onBeforeConversationClose) {
        try {
          await this.onBeforeConversationClose(conversationId, slot.workspacePath);
        } catch (error) {
          console.warn('[pimote] onBeforeConversationClose threw:', error);
        }
      }

      await this.shutdownSubagentIntegration(slot, 'unavailable', true);
      this.closeRootConversationSurface(slot);
      teardownSlotState(slot.slotState);
      slot.eventBusRef.current?.clear();

      const workspacePath = slot.workspacePath;
      let disposeError: unknown;
      try {
        await slot.runtime.dispose();
      } catch (error) {
        disposeError = error;
      } finally {
        slot.changeHistoryRuntime?.close();
        slot.changeHistoryRuntime = undefined;
      }
      if (this.conversations.get(conversationId) === slot) {
        this.conversations.delete(conversationId);
        this.lastKnownGitBranchByConversation.delete(conversationId);
        this.lastKnownGitScopeByConversation.delete(conversationId);
      }

      this.onConversationClosed?.(conversationId, workspacePath);
      if (disposeError instanceof Error) {
        throw disposeError;
      }
      if (disposeError !== undefined) {
        throw new Error('Conversation disposal failed', { cause: disposeError });
      }
    });
  }

  /** Re-key a slot in the conversation map after conversation replacement. */
  reKeyConversation(slot: ManagedSlot, oldId: string, newId: string): void {
    this.conversations.delete(oldId);
    this.conversations.set(newId, slot);

    const lastKnown = this.lastKnownGitBranchByConversation.get(oldId) ?? null;
    this.lastKnownGitBranchByConversation.delete(oldId);
    this.lastKnownGitBranchByConversation.set(newId, lastKnown);
    const scope = this.getLastKnownGitScope(oldId);
    this.lastKnownGitScopeByConversation.delete(oldId);
    this.lastKnownGitScopeByConversation.set(newId, scope);
  }

  getLastKnownGitScope(conversationId: string): GitScope {
    return this.lastKnownGitScopeByConversation.get(conversationId) ?? 'unavailable';
  }

  private async readGitScope(conversationId: string, cwd: string, branch: string | null): Promise<GitScope> {
    const recorder = this.changeHistoryRecorder;
    if (!recorder) {
      return branch ? 'checkout' : 'unavailable';
    }
    const scope = (await recorder.getGitScope?.(cwd).catch(() => 'unavailable' as const)) ?? (branch ? 'checkout' : 'unavailable');
    if (scope === 'checkout' || scope === 'detached' || scope === 'hub') {
      return scope;
    }
    return this.readGitScopeFallback(conversationId, scope);
  }

  private async readGitScopeFallback(conversationId: string, scope: GitScope): Promise<GitScope> {
    const recorder = this.changeHistoryRecorder;
    if (!recorder) {
      return scope;
    }
    const histories = await recorder.listHistories?.(conversationId).catch(() => []);
    const root = histories?.find((history) => history.kind === 'root');
    return root?.checkouts.some((checkout) => checkout.label !== '.') ? 'hub' : scope;
  }

  /** Sync read of the cached git branch for a conversation. Refreshed every 3s by the
   *  branch-check poll and seeded on open, so hot paths (sidebar broadcasts,
   *  get_conversation_meta) read this instead of shelling out to git on the event loop.
   *  May be up to ~3s stale; branch changes are rare so this is invisible in practice. */
  getLastKnownGitBranch(conversationId: string): string | null {
    return this.lastKnownGitBranchByConversation.get(conversationId) ?? null;
  }

  /** Reconcile a runtime replacement before observers are notified. */
  private async reconcileConversationReplacement(slot: ManagedSlot): Promise<{
    observers: Array<ConversationObserver>;
    outcome: ConversationResetOutcome;
    needsBinding: boolean;
    snapshot?: ConversationSurfaceSnapshot;
  }> {
    const newSession = slot.runtime.session;
    const newId = newSession.sessionId;
    const oldId = slot.slotState.id;
    const observers = [...slot.observers.values()];
    const sessionChanged = slot.slotState.sessionIdentity !== newSession;

    // navigateTree keeps the same AgentSession. It still emits the historical
    // unchanged reset notification, but it does not rebuild or bind anything.
    if (newId === oldId && !sessionChanged) {
      slot.slotState.rotationReset?.();
      slot.slotState.eventBuffer.invalidateReplay();
      // Navigation mutates the branch without conversation events, so the surface
      // projection still holds the abandoned branch. Rebuild it from the new
      // branch before the unchanged reset reaches observers.
      let snapshot: ConversationSurfaceSnapshot | undefined;
      try {
        if (observers.some((observer) => !observer.windowed)) {
          snapshot = slot.conversationSurface?.refreshSnapshot();
        } else if (slot.conversationSurface?.invalidateReplay) {
          slot.conversationSurface.invalidateReplay();
        } else {
          slot.conversationSurface?.refreshSnapshot();
        }
      } catch {
        // A closed surface has no consumers; the reset notification still goes out.
      }
      return { observers, outcome: { kind: 'unchanged' }, needsBinding: false, snapshot };
    }

    // Rebuild state for every concrete AgentSession replacement, even when its
    // generated conversation ID happens to be unchanged. Child leases belong to the
    // old runtime and must close before its EventBus is replaced.
    await this.shutdownSubagentIntegration(slot, 'replaced');
    this.closeRootConversationSurface(slot);
    this.rebuildSlotState(slot);
    this.ensureRootConversationSurface(slot);

    // Collision: another live slot already holds newId. This happens when an
    // extension switches onto a session file that another slot already owns.
    const occupant = this.conversations.get(newId);
    if (occupant && occupant !== slot) {
      this.onSlotEvicted?.(newId);
      await this.closeConversation(newId);
    }

    if (newId !== oldId) {
      this.reKeyConversation(slot, oldId, newId);
    }

    const outcome: ConversationResetOutcome = newId === oldId ? { kind: 'unchanged' } : { kind: 'rekeyed', oldId, newId, workspacePath: slot.workspacePath };
    if (outcome.kind === 'rekeyed') {
      await this.onSlotRekeyed?.(outcome.oldId, outcome.newId, outcome.workspacePath, new Set(observers.map((observer) => observer.clientId)));
    }
    return { observers, outcome, needsBinding: true };
  }

  private async notifyConversationReset(
    slot: ManagedSlot,
    observers: Array<ConversationObserver>,
    outcome: ConversationResetOutcome,
    snapshot?: ConversationSurfaceSnapshot,
  ): Promise<void> {
    if (observers.length === 0) {
      return;
    }
    const shared: ConversationResetShared = snapshot ? { snapshot } : {};
    for (let index = 0; index < observers.length; index++) {
      const observer = observers[index];
      await observer.onConversationReset?.(slot, outcome, index === 0, shared);
    }
  }

  /** Rebind, reconcile, and notify one runtime replacement. Pi invokes this
   * callback before a replacement operation's optional withSession callback. */
  private async handleRuntimeSessionReplacement(slot: ManagedSlot): Promise<void> {
    markRuntimeReplacementApplied(slot);
    await runSlotLifecycle(slot, 'reset', async () => {
      markRuntimeReplacementApplied(slot);
      try {
        const { observers, outcome, needsBinding, snapshot } = await this.reconcileConversationReplacement(slot);
        if (needsBinding) {
          await this.ensureExtensionsBound(slot);
        }
        await this.notifyConversationReset(slot, observers, outcome, snapshot);
      } catch (error) {
        const currentId = this.findMapKeyForSlot(slot);
        if (currentId !== undefined) {
          try {
            await this.closeConversation(currentId);
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Conversation replacement and cleanup failed', { cause: cleanupError });
          }
        }
        throw error;
      } finally {
        markCurrentRuntimePhase(slot, 'post');
      }
    });
  }

  /** The single reset business operation for same-conversation navigation.
   * Runtime replacements arrive through handleRuntimeSessionReplacement above,
   * so this method does not duplicate their observer notifications. */
  async applyConversationReset(slot: ManagedSlot): Promise<void> {
    await runSlotLifecycle(
      slot,
      'reset',
      async () => {
        const previousPhase = setSlotLifecyclePhase(slot, 'binding');
        try {
          const { observers, outcome, needsBinding, snapshot } = await this.reconcileConversationReplacement(slot);
          if (needsBinding) {
            await this.ensureExtensionsBound(slot);
          }
          await this.notifyConversationReset(slot, observers, outcome, snapshot);
        } finally {
          setSlotLifecyclePhase(slot, previousPhase ?? 'post');
        }
      },
      { allowPreparingNested: true },
    );
  }

  /** Rebuild a slot's SlotState after conversation replacement.
   *  Tears down the old state and creates a new one from the current runtime.session.
   *  Also refreshes slot.workspacePath from the new conversation's header cwd, since fork-from
   *  (e.g. the worktree extension) can rebind the slot to a conversation whose cwd differs
   *  from the original. */
  rebuildSlotState(slot: ManagedSlot): void {
    const eventBus = slot.eventBusRef.current;
    if (!eventBus) {
      throw new Error('Conversation event bus is not bound');
    }
    teardownSlotState(slot.slotState);

    const newCwd = slot.runtime.session.sessionManager.getCwd();
    if (newCwd) {
      slot.workspacePath = newCwd;
    }

    const slotRef = { slot: slot as ManagedSlot | null };
    slot.slotState = createSlotState(
      slot.runtime.session,
      eventBus,
      this.currentConfig(),
      {
        rotationFacts: this.rotationFacts,
        rotationDispatch: this.rotationDispatch,
        onStatusChange: (sid, fp) => this.onStatusChange?.(sid, fp),
        onConversationIdle: (sid, s) => this.handleConversationIdle(sid, s),
        invalidateIdle: (id) => this.pushNotificationService.invalidateIdle?.(id),
        sendEvent: (e) => sendSlotEvent(slot, e),
        notify: (payload) => this.pushNotificationService.notify(payload),
        retainDownloads: (id, ids) => this.pushNotificationService.retainDownloads?.(id, ids),
        getConversationMeta: () =>
          slot.observers.size ? makeConversationMeta(slot.runtime.session, this.getLastKnownGitBranch(slot.slotState.id), this.getLastKnownGitScope(slot.slotState.id)) : undefined,
      },
      slotRef,
      slot.workspacePath,
    );
  }

  /** Attach or replace one observer for a live conversation. */
  async attachObserver(conversationId: string, observer: ConversationObserver): Promise<void> {
    const slot = this.conversations.get(conversationId);
    if (!slot) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }
    const release = this.taskWorkspaces?.beginOpen(slot.workspacePath);
    try {
      slot.observers.set(observer.clientId, observer);
      slot.conversationSurface?.refreshChatPresence();
    } finally {
      release?.();
    }
  }

  /** Detach one observer from a live conversation when it still owns this socket. */
  detachObserver(conversationId: string, clientId: string, ws?: EventSocket): void {
    const slot = this.conversations.get(conversationId);
    const observer = slot?.observers.get(clientId);
    if (!slot || !observer || (ws !== undefined && observer.ws !== ws)) {
      return;
    }
    slot.observers.delete(clientId);
    slot.conversationSurface?.refreshChatPresence();
  }

  /** Alias for getConversation that returns null (not undefined) for consumers
   *  that expect nullable pointers (e.g. VoiceConversationBusResolver). */
  getSlot(conversationId: string): ManagedSlot | null {
    return this.conversations.get(conversationId) ?? null;
  }

  messageRecipient(id: string): ConversationSurface | undefined {
    const slot = this.conversations.get(id);
    return slot && !lifecycleStateFor(slot).active ? slot.conversationSurface : undefined;
  }

  getConversation(conversationId: string): ManagedSlot | undefined {
    return this.conversations.get(conversationId);
  }

  /** The shared, server-wide login orchestrator (login is global, not conversation-scoped). */
  getLoginOrchestrator(): LoginOrchestrator {
    return this.loginOrchestrator;
  }

  /** The process-lifetime model/auth runtime every conversation shares (manager conversations included). */
  getModelRuntime(): ModelRuntime {
    return this.modelRuntime;
  }

  getAllConversations(): Array<ManagedSlot> {
    return Array.from(this.conversations.values());
  }

  startIdleCheck(idleTimeout: number | (() => number), isCallActive?: (conversationId: string) => boolean, keepDraft?: (conversationId: string) => boolean): void {
    this.stopIdleCheck();
    this.callActiveCheck = isCallActive;
    const readIdleTimeout = typeof idleTimeout === 'function' ? idleTimeout : () => idleTimeout;

    this.idleCheckHandle = setInterval(() => {
      const effectiveIdleTimeout = readIdleTimeout();
      for (const chat of this.getAgents()) {
        const idle = () => !this.runtimeTeardown && !isCallActive?.(chat.id) && !keepDraft?.(chat.id) && this.agentActivity.idle(chat, effectiveIdleTimeout);
        if (idle()) {
          void this.withConversationOperation(chat.id, async () => {
            if (idle() && (await chat.canUnload()) && idle()) {
              await this.closeConversation(chat.id);
            }
          }).catch((error: unknown) => console.warn('[pimote] Agent idle check failed', error));
        }
      }
      for (const [conversationId, candidate] of this.conversations) {
        this.withConversationOperation(conversationId, async () => {
          const slot = this.conversations.get(conversationId);
          if (slot !== candidate) {
            return;
          }
          if (keepDraft?.(conversationId) || this.isSlotBusy(slot, isCallActive?.(conversationId) === true)) {
            return;
          }
          // Only settled conversations reap; the busy rule already kept working slots.
          const idleSince = slot.slotState.idleSince;
          if (idleSince === null || Date.now() - idleSince <= effectiveIdleTimeout) {
            return;
          }
          // Poll extensions only after the idle threshold.
          if (this.slotReportsActivity(slot)) {
            return;
          }
          await this.closeConversation(conversationId);
        }).catch(() => {
          // Best-effort cleanup — swallow errors during idle reaping
        });
      }
    }, 60_000);

    this.gitBranchCheckHandle = setInterval(() => {
      if (this.gitBranchCheckInFlight) {
        return;
      }
      // Deduplicate connected conversations by workspacePath so each unique working
      // directory shells out to git at most once per tick.
      const byWorkspace = new Map<string, Array<[string, ManagedSlot]>>();
      for (const [conversationId, slot] of this.conversations) {
        if (slot.observers.size === 0) {
          continue;
        }
        let entries = byWorkspace.get(slot.workspacePath);
        if (!entries) {
          entries = [];
          byWorkspace.set(slot.workspacePath, entries);
        }
        entries.push([conversationId, slot]);
      }
      if (byWorkspace.size === 0) {
        return;
      }
      this.gitBranchCheckInFlight = true;
      void Promise.all(
        [...byWorkspace].map(async ([workspacePath, entries]) => {
          const next = await getGitBranch(workspacePath);
          const workspaceScope: GitScope = this.changeHistoryRecorder
            ? ((await this.changeHistoryRecorder.getGitScope?.(workspacePath).catch(() => 'unavailable' as const)) ?? (next ? 'checkout' : 'unavailable'))
            : next
              ? 'checkout'
              : 'unavailable';
          await Promise.all(
            entries.map(async ([conversationId, slot]) => {
              const scope =
                workspaceScope === 'checkout' || workspaceScope === 'detached' || workspaceScope === 'hub'
                  ? workspaceScope
                  : await this.readGitScopeFallback(conversationId, workspaceScope);
              if (this.conversations.get(conversationId) !== slot) {
                return;
              }
              const prev = this.lastKnownGitBranchByConversation.get(conversationId) ?? null;
              if (next !== prev || scope !== this.getLastKnownGitScope(conversationId)) {
                this.lastKnownGitBranchByConversation.set(conversationId, next);
                this.lastKnownGitScopeByConversation.set(conversationId, scope);
                this.onGitBranchChange?.(conversationId, slot.workspacePath);
              }
            }),
          );
        }),
      ).finally(() => {
        this.gitBranchCheckInFlight = false;
      });
    }, 3000);
  }

  /** The reaper's busy rule minus the idle wait: a slot with observers, a
   *  live call, bash in flight, tree navigation, or an unsettled run must not
   *  be closed. One lifecycle rule holds for the idle reaper and for explicit
   *  close-at requests alike. */
  private isSlotBusy(slot: ManagedSlot, isCallActive: boolean): boolean {
    return slot.observers.size > 0 || this.hasActiveWork(slot, isCallActive);
  }

  /** Queue snapshots must not poll extension reap guards. */
  requiresAbort(slot: ManagedSlot): boolean {
    return hasPendingChildren(slot) || this.hasActiveWork(slot, this.callActiveCheck?.(slot.slotState.id) === true);
  }

  canArchive(slot: ManagedSlot): boolean {
    return !this.requiresAbort(slot) && !this.slotReportsActivity(slot);
  }

  private hasActiveWork(slot: ManagedSlot, isCallActive: boolean): boolean {
    return (
      isCallActive ||
      slot.guestActive?.() === true ||
      this.isVoiceModeActive?.(slot) === true ||
      slot.slotState.pendingUiResponses.size > 0 ||
      slot.session.isIdle === false ||
      slot.session.pendingMessageCount > 0 ||
      slot.session.isBashRunning ||
      slot.conversationSurface?.isBashDispatching === true ||
      slot.conversationSurface?.hasUncommittedChat === true ||
      slot.slotState.treeNavigationInProgress ||
      slot.slotState.idleSince === null
    );
  }

  /** The SDK reap-guard poll: extensions reporting live background work hold
   *  the slot open. */
  private slotReportsActivity(slot: ManagedSlot): boolean {
    const activityBus = slot.eventBusRef.current;
    return activityBus !== null && askActivity(activityBus);
  }

  stopIdleCheck(): void {
    if (this.idleCheckHandle !== null) {
      clearInterval(this.idleCheckHandle);
      this.idleCheckHandle = null;
    }
    if (this.gitBranchCheckHandle !== null) {
      clearInterval(this.gitBranchCheckHandle);
      this.gitBranchCheckHandle = null;
    }
  }

  /**
   * Close idle, observerless conversation slots rooted at or below any requested
   * path, through the canonical close lifecycle, and return the requested
   * paths that still host a live slot. A working or observed slot, a slot
   * with an active call, bash, tree navigation, or reported background work,
   * and a slot whose close failed all count as still hosted — the caller
   * must fail closed. This is the idle reaper's rule applied immediately
   * instead of after the idle timeout; hub disband uses it to retire hub
   * conversations the way archiving does.
   */
  async closeIdleConversationsAt(paths: ReadonlyArray<string>, except?: ReadonlySet<string>): Promise<ReadonlyArray<string>> {
    const bases = paths.map((path) => resolve(path));
    const hosted = (workspacePath: string) => bases.some((base) => isWithin(resolve(workspacePath), base));
    const stillHosted = new Set(
      this.getAgents()
        .filter((chat) => !except?.has(chat.id) && hosted(chat.folder))
        .map((chat) => chat.folder),
    );
    const snapshot = [...this.conversations];
    await Promise.all(
      snapshot.map(async ([conversationId, candidate]) => {
        if (except?.has(conversationId) || !hosted(candidate.workspacePath)) {
          return;
        }
        await this.withConversationOperation(conversationId, async () => {
          const slot = this.conversations.get(conversationId);
          // The slot was replaced under us; the replacement occupies the same
          // workspace and was never classified. Fail closed.
          if (slot !== candidate) {
            stillHosted.add(candidate.workspacePath);
            return;
          }
          if (this.isSlotBusy(slot, this.callActiveCheck?.(conversationId) === true)) {
            stillHosted.add(slot.workspacePath);
            return;
          }
          if (this.slotReportsActivity(slot)) {
            stillHosted.add(slot.workspacePath);
            return;
          }
          try {
            await this.closeConversation(conversationId);
          } catch {
            // A slot that refuses to close still hosts its workspace.
            stillHosted.add(slot.workspacePath);
          }
        }).catch(() => {
          stillHosted.add(candidate.workspacePath);
        });
      }),
    );
    // An idle root closes its own children. Surviving roots anywhere can
    // still own a child here, even when it is idle or held without a view.
    for (const slot of this.conversations.values()) {
      if (except?.has(slot.slotState.id)) {
        continue;
      }
      const topology = slot.subagentHost?.snapshot();
      if (!topology) {
        continue;
      }
      if (!topology.ready) {
        return paths;
      }
      for (const { cwd } of topology.nodes) {
        if (cwd) {
          stillHosted.add(resolve(slot.workspacePath, cwd));
        }
      }
    }
    return paths.filter((requested) => [...stillHosted].some((workspace) => isWithin(resolve(workspace), resolve(requested))));
  }

  /** Whether every live slot is being torn down mid-turn. The conversation-resume
   *  extension reads it to keep a shutdown-aborted transcript resumable. */
  isRuntimeTeardown(): boolean {
    return this.runtimeTeardown;
  }

  async dispose(): Promise<void> {
    this.runtimeTeardown = true;
    this.stopIdleCheck();
    const conversationIds = Array.from(this.conversations.keys());
    await Promise.all([this.agents?.close(), ...conversationIds.map((id) => this.closeConversation(id))]);
    await this.rotationFacts?.flush();
  }
}
