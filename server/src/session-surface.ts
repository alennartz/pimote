import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { createHash } from 'node:crypto';
import type {
  AutocompleteResponseItem,
  CommandInfo,
  PimoteAgentMessage,
  PimoteSessionEvent,
  PimoteSurfaceEvent,
  SessionSettingsChangedEvent,
  PimoteActiveSubagentContent,
  PimoteMessageContent,
  BashResult,
  GetTreeResponseData,
  SessionMeta,
  SessionState,
  StreamingMessage,
} from '../../shared/dist/index.js';
import type { ActiveSubagentOperation, BorrowedAgentSession, SubagentPresentationProvider, SubagentProviderEvent } from '@pimote/sdk/subagents';
import { EventBuffer } from './event-buffer.js';
import type { IncomingSdkEvent } from './event-buffer.js';
import { mapAgentMessage, mapContextEntries } from './message-mapper.js';
import { resolveImageInputs } from './image-registry.js';
import { completeFileRefs } from './file-references.js';
import { makeSessionMeta } from './session-usage.js';
import { attributeDrained, QUEUE_KINDS, QueueOwnership } from './queue-ownership.js';
import type { QueueTexts } from './queue-ownership.js';
import { mapTreeNodes } from './session-tree.js';
import { createSubagentTranscriptProjector } from './subagent-transcript-projector.js';
import type { SubagentProjectionSnapshot, SubagentTranscriptProjector } from './subagent-transcript-projector.js';

interface TreeNavigationResult {
  cancelled: boolean;
  editorText?: string;
}

export type SessionSurfaceCommandResult =
  | undefined
  | null
  | QueueTexts
  | GetTreeResponseData
  | TreeNavigationResult
  | { model: SessionState['model']; thinkingLevel: string; isScoped: boolean }
  | { result: BashResult | Awaited<ReturnType<BorrowedAgentSession['compact']>> }
  | { outcome: 'started' | 'queued' | 'handled' }
  | { model: SessionState['model']; thinkingLevel: string; availableThinkingLevels: ReadonlyArray<string> }
  | { models: ReadonlyArray<NonNullable<SessionState['model']>> }
  | { level: string | undefined }
  | { enabled: boolean }
  | { state: SessionState }
  | { messages: ReadonlyArray<PimoteAgentMessage> }
  | { stats: ReturnType<BorrowedAgentSession['getSessionStats']> }
  | { meta: SessionMeta }
  | { commands: ReadonlyArray<CommandInfo> }
  | { items: ReadonlyArray<AutocompleteResponseItem> }
  | { success: true };

interface InitializationFlight {
  flight?: Promise<SessionSurfaceSnapshot>;
}

/** Commands allowed through both root and child session surfaces. */
export type SessionSurfaceCommand =
  | { type: 'prompt'; id?: string; message: string; images?: Array<string>; streamingBehavior?: 'streaming' | 'blocking'; clientMessageId?: string }
  | { type: 'steer'; id?: string; message: string; images?: Array<string> }
  | { type: 'follow_up'; id?: string; message: string }
  | { type: 'abort'; id?: string }
  | { type: 'dequeue_steering'; id?: string; message?: string }
  | { type: 'bash'; id?: string; command: string; excludeFromContext?: boolean }
  | { type: 'abort_bash'; id?: string }
  | { type: 'set_model'; id?: string; provider: string; modelId: string }
  | { type: 'cycle_model'; id?: string }
  | { type: 'get_available_models'; id?: string }
  | { type: 'set_thinking_level'; id?: string; level: string }
  | { type: 'cycle_thinking_level'; id?: string }
  | { type: 'compact'; id?: string; customInstructions?: string }
  | { type: 'set_auto_compaction'; id?: string; enabled: boolean }
  | { type: 'get_state'; id?: string }
  | { type: 'get_messages'; id?: string }
  | { type: 'get_session_stats'; id?: string }
  | { type: 'get_session_meta'; id?: string }
  | { type: 'get_commands'; id?: string }
  | { type: 'complete_args'; id?: string; commandName: string; prefix: string }
  | { type: 'complete_file_refs'; id?: string; prefix: string }
  | { type: 'get_tree'; id?: string }
  | {
      type: 'navigate_tree';
      id?: string;
      targetId: string;
      summarize?: boolean;
      customInstructions?: string;
      replaceInstructions?: boolean;
      label?: string;
    }
  | { type: 'set_tree_label'; id?: string; entryId: string; label?: string }
  | { type: 'set_session_name'; id?: string; name: string };

/** Full transcript/state snapshot at this surface's own event cursor. */
export interface SessionSurfaceSnapshot {
  cursor: number;
  state: SessionState;
  messages: Array<PimoteAgentMessage>;
  pendingSteeringMessages?: ReadonlyArray<string>;
  activeSubagentContent?: ReadonlyArray<PimoteActiveSubagentContent>;
  branchEntryIds?: ReadonlyArray<string>;
  streamingMessage?: StreamingMessage;
  runningToolCallIds?: Array<string>;
}

export type SessionSurfaceReplay =
  { kind: 'events'; cursor: number; events: ReadonlyArray<PimoteSessionEvent> } | { kind: 'snapshot_required'; reason: 'cursor_invalid' | 'history_unavailable' };

export interface SessionSurfaceSync {
  cursor: number;
  state: SessionState;
  snapshot?: SessionSurfaceSnapshot;
  events?: ReadonlyArray<PimoteSessionEvent>;
}

export type SessionSurfaceKind = 'root' | 'child';

/** Caller identity used for queue attribution and prompt ownership. */
export interface SessionSurfaceCallerContext {
  clientId?: string;
}

export interface SessionInteractionState {
  readonly queueOwnership: QueueOwnership;
  bashAdmission?: AbortController;
}

export function createSessionInteractionState(): SessionInteractionState {
  return { queueOwnership: new QueueOwnership() };
}

export class SessionAbortError extends Error {
  constructor(
    error: unknown,
    readonly drafts: QueueTexts,
  ) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

/** Session-local capabilities that do not belong on the borrowed native session. */
export interface SessionSurfaceSettings {
  availableThinkingLevels: ReadonlyArray<string>;
  autoCompactionEnabled: boolean;
  sessionName?: string;
}

export type SessionSurfaceModel = Parameters<BorrowedAgentSession['setModel']>[0];

export interface SessionSurfaceCapabilities {
  resolveModel(provider: string, modelId: string): Promise<Parameters<BorrowedAgentSession['setModel']>[0] | undefined>;
  getSettings(): SessionSurfaceSettings;
  getCommands(): Promise<ReadonlyArray<CommandInfo>>;
  completeArgs(commandName: string, prefix: string): Promise<ReadonlyArray<AutocompleteResponseItem>>;
  completeFileRefs(prefix: string): Promise<ReadonlyArray<AutocompleteResponseItem>>;
  nativeBash?: {
    admitted?: boolean;
    execute?: (command: string, options: { id?: string; excludeFromContext?: boolean; signal?: AbortSignal }) => Promise<BashResult>;
    abort?: () => Promise<void> | void;
  };
  executeBash(command: string, options: { id?: string; excludeFromContext?: boolean; signal?: AbortSignal }): Promise<BashResult>;
  getGitBranch(): string | null;
  /** Provider-owned child operation projection. Omitted means legacy/full access. */
  operations?: ReadonlyArray<string>;
  /** Whether the child view may render custom extension entries. */
  renderer?: { visible?: boolean };
  /** Optional model catalog used by the child model picker. */
  getAvailableModels?: () => Promise<ReadonlyArray<SessionSurfaceModel>>;
}

export interface SessionSurfaceStopRequest {
  path: ReadonlyArray<string>;
  incarnation: string;
  expectedSessionId: string;
}

type NativeSessionExtras = Pick<
  AgentSession,
  | 'modelRuntime'
  | 'getAvailableThinkingLevels'
  | 'autoCompactionEnabled'
  | 'sessionName'
  | 'recordBashResult'
  | 'getFollowUpMessages'
  | 'extensionRunner'
  | 'resourceLoader'
  | 'promptTemplates'
>;

type NativeSessionManagerExtras = Pick<
  AgentSession['sessionManager'],
  'getBranch' | 'getEntries' | 'buildContextEntries' | 'getCwd' | 'getTree' | 'getLeafId' | 'appendLabelChange'
>;

export interface SessionSurfaceOptions {
  sessionId: string;
  session: BorrowedAgentSession;
  kind: SessionSurfaceKind;
  capabilities?: SessionSurfaceCapabilities;
  interaction?: SessionInteractionState;
  beforeAbort?: () => void;
  sendToClient?: (clientId: string, event: PimoteSurfaceEvent) => boolean;
  /** Share an existing event buffer with a root session slot. */
  eventBuffer?: EventBuffer;
  /** Provider owner-control stop seam for child views. */
  stop?: (request: SessionSurfaceStopRequest) => Promise<void>;
  /** Public child path and incarnation used by guarded Stop. */
  path?: ReadonlyArray<string>;
  incarnation?: string;
  /** Cached branch projection for root session metadata. */
  getGitBranch?: () => string | null;
  /** Buffer capacity for this independent surface. */
  bufferCapacity?: number;
  /** First cursor minus one for this surface's own buffer. A rebuilt child
   *  surface must sit above every cursor its predecessor handed out, so a
   *  stale client cursor replays as stale instead of as caught up. */
  baseCursor?: number;
  /** Optional semantic provider hydrated before the first client snapshot. */
  subagentProvider?: Pick<SubagentPresentationProvider, 'rehydrate' | 'snapshot' | 'subscribe' | 'replay'>;
  /** Prior projected state retained when a child view is rebuilt. */
  initialProjection?: SubagentProjectionSnapshot;
}

/** Caller-aware dispatch overload. */
export interface SessionSurface {
  readonly sessionId: string;
  readonly kind: SessionSurfaceKind;
  readonly currentCursor: number;
  readonly isBashDispatching: boolean;
  /** Subscribe to native Pi events before taking the first transcript snapshot. */
  initialize(): Promise<SessionSurfaceSnapshot>;
  /** Accept a provider operation routed to this session surface. */
  acceptProviderEvent?(event: SubagentProviderEvent): void;
  /** Read the current projected state without invalidating replay. */
  snapshot(): SessionSurfaceSnapshot;
  /** Attach or replace the provider after root discovery. */
  setSubagentProvider?(provider: Pick<SubagentPresentationProvider, 'rehydrate' | 'snapshot' | 'subscribe' | 'replay'>): Promise<void>;
  /** Rebuild the transcript/state snapshot and invalidate prior replay positions. */
  refreshSnapshot(): SessionSurfaceSnapshot;
  subscribe(listener: (event: PimoteSurfaceEvent) => void): () => void;
  refreshSettings(): void;
  restoreQueuedDrafts(clientId: string): void;
  /** Stop observing the native session without disposing it. */
  close(): void;
  sync(after?: number): SessionSurfaceSync;
  replay(after?: number): SessionSurfaceReplay;
  dispatch(command: SessionSurfaceCommand, caller?: SessionSurfaceCallerContext): Promise<SessionSurfaceCommandResult>;
  /** Full state/meta reads remain surface-local and do not move parent cursors. */
  getState(): Promise<SessionState>;
  getMeta(): Promise<SessionMeta>;
  getMessages(): Promise<ReadonlyArray<PimoteAgentMessage>>;
  getCommands(): Promise<ReadonlyArray<CommandInfo>>;
  completeArgs(commandName: string, prefix: string): Promise<ReadonlyArray<AutocompleteResponseItem>>;
  completeFileRefs(prefix: string): Promise<ReadonlyArray<AutocompleteResponseItem>>;
}

const SURFACE_BUFFER_CAPACITY = 2048;
const SAFE_CHILD_COMMANDS = new Set(['tree', 'compact']);
const ROOT_LIFECYCLE_COMMANDS = new Set([
  'new_session',
  'open_session',
  'resume',
  'switch_session',
  'fork',
  'reload',
  'archive_session',
  'delete_session',
  'set_profile',
  'call_bind',
  'call_end',
  'teardown',
  'new',
  'switch',
]);

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function commandToken(message: string): string | undefined {
  const token = message.trim().split(/\s+/, 1)[0];
  if (!token.startsWith('/')) {
    return undefined;
  }
  return token.slice(1).toLowerCase();
}

function isAgentMessage(value: unknown): value is AgentMessage {
  return !!value && typeof value === 'object' && typeof (value as { role?: unknown }).role === 'string';
}

function mapModel(model: unknown): SessionState['model'] {
  const candidate = asRecord(model);
  if (typeof candidate.provider !== 'string' || typeof candidate.id !== 'string') {
    return null;
  }
  return {
    provider: candidate.provider,
    id: candidate.id,
    name: typeof candidate.name === 'string' ? candidate.name : candidate.id,
  };
}

function mapStreamingMessage(value: unknown): StreamingMessage | undefined {
  if (!isAgentMessage(value)) {
    return undefined;
  }
  const mapped = mapAgentMessage(value);
  const streaming: StreamingMessage = {
    role: mapped.role,
    content: mapped.content,
  };
  if (mapped.usage) {
    streaming.usage = mapped.usage;
  }
  if (mapped.customType) {
    streaming.customType = mapped.customType;
  }
  if (mapped.details !== undefined) {
    streaming.details = mapped.details;
  }
  if (mapped.display !== undefined) {
    streaming.display = mapped.display;
  }
  return streaming;
}

function hasMessageContent(message: AgentMessage): boolean {
  if (!('content' in message)) {
    return false;
  }
  if (typeof message.content === 'string') {
    return message.content.length > 0;
  }
  return Array.isArray(message.content) && message.content.length > 0;
}

/**
 * Some providers emit an empty message_end while the completed message is
 * already present in the native session. Resolve that tail before semantic
 * projection so hidden blocks are sanitized by the projector, not by the
 * untrusted event-buffer fallback.
 */
function messageEndForProjection(event: IncomingSdkEvent, session: BorrowedAgentSession): IncomingSdkEvent {
  if (event.type !== 'message_end' || hasMessageContent(event.message)) {
    return event;
  }
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const fallback = messages[messages.length - 1];
  if (!isAgentMessage(fallback) || fallback.role !== event.message.role) {
    return event;
  }
  return { ...event, message: fallback };
}

function isSubagentContentBlock(block: PimoteMessageContent): boolean {
  return block.type === 'subagent';
}

interface SnapshotMessageIndex {
  readonly entryIds: ReadonlySet<string>;
  readonly contentFingerprints: ReadonlySet<string>;
}

const snapshotMessageIndexes = new WeakMap<SessionSurfaceSnapshot, SnapshotMessageIndex>();

function messageContentFingerprint(message: PimoteAgentMessage): string {
  return `${message.role}:${createHash('sha256').update(JSON.stringify(message.content)).digest('hex')}`;
}

function indexSnapshotMessages(snapshot: SessionSurfaceSnapshot): SnapshotMessageIndex {
  let index = snapshotMessageIndexes.get(snapshot);
  if (index) {
    return index;
  }
  const entryIds = new Set<string>();
  const contentFingerprints = new Set<string>();
  for (const message of snapshot.messages) {
    if (message.entryId) {
      entryIds.add(message.entryId);
    }
    contentFingerprints.add(messageContentFingerprint(message));
  }
  index = { entryIds, contentFingerprints };
  snapshotMessageIndexes.set(snapshot, index);
  return index;
}

/** A persisted final message already present in a snapshot needs no second
 * delivery from the listener that observed it at the snapshot boundary. */
function messageIsInSnapshot(event: PimoteSurfaceEvent, snapshot: SessionSurfaceSnapshot): boolean {
  if (event.type === 'subagent_content_start' || event.type === 'subagent_content_delta' || event.type === 'subagent_content_end') {
    return (
      snapshot.messages.some((message) => message.content.some((content) => content.type === 'subagent' && content.operationId === event.operationId)) ||
      snapshot.streamingMessage?.content.some((content) => content.type === 'subagent' && content.operationId === event.operationId) === true
    );
  }
  if (event.type !== 'message_end' || event.clientMessageId !== undefined) {
    return false;
  }
  const index = indexSnapshotMessages(snapshot);
  if (event.message.entryId !== undefined && index.entryIds.has(event.message.entryId)) {
    return true;
  }
  return index.contentFingerprints.has(messageContentFingerprint(event.message));
}

/** Map a saved branch without applying compaction's context projection. */
export function getSessionCommands(session: BorrowedAgentSession): Array<CommandInfo> {
  const native = session as BorrowedAgentSession & NativeSessionExtras;
  const commands: Array<CommandInfo> = [];
  for (const skill of native.resourceLoader?.getSkills?.()?.skills ?? []) {
    commands.push({ name: `skill:${skill.name}`, description: skill.description ?? '', hasArgCompletions: false });
  }
  for (const template of native.promptTemplates ?? []) {
    commands.push({ name: template.name, description: template.description ?? '', hasArgCompletions: false });
  }
  for (const command of native.extensionRunner?.getRegisteredCommands?.() ?? []) {
    commands.push({ name: command.name, description: command.description ?? '', hasArgCompletions: typeof command.getArgumentCompletions === 'function' });
  }
  commands.push(
    { name: 'new', description: 'Start a new session', hasArgCompletions: false },
    { name: 'reload', description: 'Reload extensions and skills', hasArgCompletions: false },
    { name: 'tree', description: 'Navigate session history tree', hasArgCompletions: false },
    { name: 'login', description: 'Log in to a model provider', hasArgCompletions: false },
    { name: 'logout', description: 'Log out from a model provider', hasArgCompletions: false },
    { name: 'compact', description: 'Manually compact the session context', hasArgCompletions: false },
  );
  return commands;
}

export function createSessionCapabilities(session: BorrowedAgentSession, getGitBranch?: () => string | null): SessionSurfaceCapabilities {
  const native = session as BorrowedAgentSession & NativeSessionExtras;
  return {
    resolveModel: async (provider, modelId) => {
      const models = (await native.modelRuntime?.getAvailable?.()) as Array<unknown> | undefined;
      return (models ?? []).find((model) => {
        const candidate = asRecord(model);
        return candidate.provider === provider && candidate.id === modelId;
      }) as Parameters<BorrowedAgentSession['setModel']>[0] | undefined;
    },
    getSettings: () => {
      const settings: ReturnType<SessionSurfaceCapabilities['getSettings']> = {
        availableThinkingLevels: typeof native.getAvailableThinkingLevels === 'function' ? [...native.getAvailableThinkingLevels()] : [],
        autoCompactionEnabled: Boolean(native.autoCompactionEnabled),
      };
      if (typeof native.sessionName === 'string') {
        settings.sessionName = native.sessionName;
      }
      return settings;
    },
    getCommands: async () => getSessionCommands(session),
    completeArgs: async (commandName, prefix) => {
      const items = await native.extensionRunner?.getCommand?.(commandName)?.getArgumentCompletions?.(prefix);
      return items ?? [];
    },
    completeFileRefs: async (prefix) => {
      const manager = native.sessionManager as unknown as NativeSessionManagerExtras | undefined;
      const cwd = manager?.getCwd?.() ?? process.cwd();
      return (await completeFileRefs({ prefix, cwd })).items;
    },
    executeBash: async (command, options) => {
      const { signal, ...nativeOptions } = options;
      let extensionResult: Awaited<ReturnType<AgentSession['extensionRunner']['emitUserBash']>>;
      try {
        extensionResult = await native.extensionRunner?.emitUserBash?.({
          type: 'user_bash',
          command,
          excludeFromContext: options.excludeFromContext === true,
          cwd: native.sessionManager.getCwd(),
        });
      } catch (error) {
        console.error('[SessionSurface] user_bash extension handler failed:', error);
        throw new Error('bash_extension_error', { cause: error });
      }
      if (extensionResult?.result) {
        native.recordBashResult?.(command, extensionResult.result, { excludeFromContext: options.excludeFromContext === true });
        return extensionResult.result;
      }
      const execution = native.executeBash(command, undefined, { ...nativeOptions, operations: extensionResult?.operations });
      if (signal?.aborted) {
        native.abortBash();
      }
      return await execution;
    },
    getGitBranch: () => getGitBranch?.() ?? null,
  };
}

function getCapability(options: SessionSurfaceOptions): SessionSurfaceCapabilities {
  return options.capabilities ?? createSessionCapabilities(options.session, options.getGitBranch);
}

function allowedOperation(options: SessionSurfaceOptions, capabilities: SessionSurfaceCapabilities, operation: string): boolean {
  return options.kind === 'root' || capabilities.operations?.includes(operation) === true;
}

function stateFor(session: BorrowedAgentSession, capabilities: SessionSurfaceCapabilities, navigation?: { inProgress: boolean; summarizing: boolean }): SessionState {
  const native = session as BorrowedAgentSession & NativeSessionExtras;
  const settings = capabilities.getSettings();
  const model = mapModel(session.model);
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const available = typeof native.getAvailableThinkingLevels === 'function' ? native.getAvailableThinkingLevels() : settings.availableThinkingLevels;
  return {
    model,
    thinkingLevel: String(session.thinkingLevel ?? ''),
    availableThinkingLevels: [...(available ?? [])],
    isStreaming: Boolean(session.isStreaming),
    isCompacting: Boolean(session.isCompacting),
    isNavigatingTree: navigation?.inProgress ?? false,
    treeNavigationSummarizing: navigation?.summarizing ?? false,
    sessionFile: session.sessionFile,
    sessionId: session.sessionId,
    ...(typeof native.sessionName === 'string' ? { sessionName: native.sessionName } : settings.sessionName ? { sessionName: settings.sessionName } : {}),
    autoCompactionEnabled: Boolean(native.autoCompactionEnabled ?? settings.autoCompactionEnabled),
    messageCount: messages.length,
  };
}

function fullMessagesFor(options: SessionSurfaceOptions, capabilities: SessionSurfaceCapabilities, visible?: (customType: string) => boolean): Array<PimoteAgentMessage> {
  const session = options.session;
  const manager = session.sessionManager as unknown as NativeSessionManagerExtras | undefined;
  const native = session as BorrowedAgentSession & NativeSessionExtras;
  const customVisible =
    visible ??
    ((customType: string) =>
      capabilities.renderer?.visible !== false && (native.extensionRunner?.getEntryRenderer ? Boolean(native.extensionRunner.getEntryRenderer(customType)) : false));
  const rawContextEntries = manager?.buildContextEntries?.();
  if (Array.isArray(rawContextEntries)) {
    return mapContextEntries(rawContextEntries, customVisible);
  }
  return Array.isArray(session.messages) ? session.messages.filter(isAgentMessage).map(mapAgentMessage) : [];
}

function nativeBranchEntryIds(session: BorrowedAgentSession): Array<string> | undefined {
  const manager = session.sessionManager as unknown as NativeSessionManagerExtras | undefined;
  const entries = manager?.getBranch?.();
  return Array.isArray(entries) ? entries.flatMap((entry) => (typeof asRecord(entry).id === 'string' ? [asRecord(entry).id as string] : [])) : undefined;
}

function activeContentForOperation(operation: ActiveSubagentOperation, messages: ReadonlyArray<PimoteAgentMessage>, sessionId: string): PimoteActiveSubagentContent {
  const placement = operation.target.placement;
  let parentMessageId = `message-${Math.max(
    0,
    messages.findIndex((message) => message.role === 'assistant'),
  )}`;
  let contentIndex = placement && 'toolCallId' in placement ? placement.contentIndex : 0;
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex];
    const projectedIndex = message.content.findIndex((content) => content.type === 'subagent' && content.operationId === operation.target.operationId);
    if (projectedIndex < 0) {
      continue;
    }
    parentMessageId = message.entryId ?? `message-${messageIndex}`;
    contentIndex = projectedIndex;
    break;
  }
  if (placement && 'entryId' in placement) {
    const index = messages.findIndex((message) => message.entryId === placement.entryId);
    if (index >= 0 && !messages[index].content.some((content) => content.type === 'subagent' && content.operationId === operation.target.operationId)) {
      parentMessageId = messages[index].entryId ?? `message-${index}`;
      contentIndex = Math.min(contentIndex, messages[index].content.length);
    }
  } else if (placement && 'toolCallId' in placement) {
    const index = messages.findIndex((message) => message.content.some((content) => content.toolCallId === placement.toolCallId));
    if (index >= 0 && parentMessageId.startsWith('message-')) {
      parentMessageId = messages[index].entryId ?? `message-${index}`;
    }
  }
  void sessionId;
  return {
    parentMessageId,
    contentIndex,
    operationId: operation.target.operationId,
    kind: operation.target.kind,
    placement: placement ?? { entryId: parentMessageId },
    data: operation.data,
  };
}

function snapshotFor(
  options: SessionSurfaceOptions,
  capabilities: SessionSurfaceCapabilities,
  cursor: number,
  projector?: SubagentTranscriptProjector,
  visible?: (customType: string) => boolean,
  navigation?: { inProgress: boolean; summarizing: boolean },
): SessionSurfaceSnapshot {
  const session = options.session;
  const branchEntryIds = nativeBranchEntryIds(session);
  const pending = session.state?.pendingToolCalls;
  const pendingToolCallIds = pending && typeof (pending as Set<string>).values === 'function' ? [...(pending as Set<string>)] : [];
  const partial = mapStreamingMessage(session.state?.streamingMessage);
  const nativeMessages = fullMessagesFor(options, capabilities, visible);
  const projectedPartial = partial ? (projector?.projectStreamingMessage?.(partial) ?? partial) : undefined;
  const projected = projector?.snapshot();
  const projectedMessages = [...(projected?.messages ?? nativeMessages)];
  const messages = projected
    ? projectedMessages.filter(
        (message, index) =>
          !(projectedPartial && index === nativeMessages.length && message.role === 'assistant' && message.content.length > 0 && message.content.every(isSubagentContentBlock)),
      )
    : projectedMessages;
  const snapshot: SessionSurfaceSnapshot = {
    cursor,
    state: stateFor(session, capabilities, navigation),
    messages,
    pendingSteeringMessages: [...(session.getSteeringMessages?.() ?? [])],
  };
  if (projected) {
    snapshot.activeSubagentContent = projected.activeOperations.map((operation) => activeContentForOperation(operation, projectedMessages, options.sessionId));
  }
  if (branchEntryIds !== undefined) {
    snapshot.branchEntryIds = branchEntryIds;
  }
  if (projectedPartial) {
    snapshot.streamingMessage = projectedPartial;
  }
  if (pendingToolCallIds.length > 0) {
    snapshot.runningToolCallIds = pendingToolCallIds;
  }
  return snapshot;
}

function dispatchPrompt(
  session: BorrowedAgentSession,
  text: string,
  images: Array<{ type: 'image'; data: string; mimeType: string }> | undefined,
  streamingBehavior: 'steer' | 'followUp',
  onStarted: () => void,
): Promise<'started' | 'queued' | 'handled'> {
  return new Promise((resolve, reject) => {
    let dispatched = false;
    const prompt = session.prompt(text, {
      images,
      streamingBehavior,
      preflightResult: (disposition: 'started' | 'queued' | 'handled') => {
        dispatched = true;
        if (disposition === 'started') {
          onStarted();
        }
        resolve(disposition);
      },
    });
    Promise.resolve(prompt).then(
      () => {
        if (!dispatched) {
          resolve('queued');
        }
      },
      (error: unknown) => {
        if (!dispatched) {
          reject(error);
        }
      },
    );
  });
}

export function makeSessionSettingsEvent(sessionId: string, session: BorrowedAgentSession, capabilities = createSessionCapabilities(session)): SessionSettingsChangedEvent {
  const state = stateFor(session, capabilities);
  return {
    type: 'session_settings_changed',
    sessionId,
    model: state.model,
    thinkingLevel: state.thinkingLevel,
    availableThinkingLevels: state.availableThinkingLevels,
    autoCompactionEnabled: state.autoCompactionEnabled,
  };
}

/** Construct a shared root or borrowed-child session surface. */
export function createSessionSurface(options: SessionSurfaceOptions): SessionSurface {
  const capabilities = getCapability(options);
  const interaction = options.interaction ?? createSessionInteractionState();
  const ownership = interaction.queueOwnership;
  const navigation = { inProgress: false, summarizing: false };
  let lastSettings: string | undefined;
  let subagentProvider = options.subagentProvider;
  let providerSnapshot = subagentProvider?.snapshot?.();
  const customEntryVisible = (customType: string): boolean => {
    if (providerSnapshot?.manifest?.hiddenCustomTypes.includes(customType)) {
      return true;
    }
    if (capabilities.renderer?.visible === false) {
      return false;
    }
    const runner = (options.session as BorrowedAgentSession & NativeSessionExtras).extensionRunner;
    return runner?.getEntryRenderer ? Boolean(runner.getEntryRenderer(customType)) : false;
  };
  const surfacePath = options.path ?? [];
  const samePath = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean => left.length === right.length && left.every((part, index) => part === right[index]);
  const providerEventBelongsToSurface = (event: SubagentProviderEvent): boolean => {
    if (!('target' in event)) {
      return false;
    }
    return samePath(event.target.path, surfacePath);
  };
  const activeOperationsForSurface = (operations: ReadonlyArray<ActiveSubagentOperation> | undefined) =>
    (operations ?? []).filter((operation) => samePath(operation.target.path, surfacePath));
  let projector: SubagentTranscriptProjector | undefined = subagentProvider
    ? createSubagentTranscriptProjector({
        sessionId: options.sessionId,
        manifest: providerSnapshot?.manifest ?? { hiddenToolNames: [], hiddenCustomTypes: [] },
        customEntryVisible,
      })
    : undefined;
  const eventBuffer =
    options.eventBuffer ??
    new EventBuffer(
      options.bufferCapacity ?? SURFACE_BUFFER_CAPACITY,
      customEntryVisible,
      options.baseCursor ?? 0,
      () => fullMessagesFor(options, capabilities, customEntryVisible).flatMap((message) => (message.entryId ? [message.entryId] : [])),
      () => makeSessionMeta(options.session, capabilities.getGitBranch()),
    );
  const listeners = new Set<(event: PimoteSurfaceEvent) => void>();
  let nativeUnsubscribe: (() => void) | undefined;
  let providerUnsubscribe: (() => void) | undefined;
  let initialized = false;
  let initializing = false;
  let closed = false;
  let staged: Array<PimoteSurfaceEvent> = [];

  const emit = (event: PimoteSurfaceEvent): void => {
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  };

  const receive = (event: PimoteSurfaceEvent): void => {
    if (initializing || !initialized) {
      staged.push(event);
    } else {
      emit(event);
    }
  };

  const appendProjected = (event: PimoteSessionEvent): void => {
    if (closed) {
      return;
    }
    eventBuffer.appendProjectedEvent(event, options.sessionId, receive);
  };

  const mapAndReceive = (sdkEvent: IncomingSdkEvent): void => {
    if (closed) {
      return;
    }
    if (sdkEvent.type === 'queue_update') {
      for (const kind of QUEUE_KINDS) {
        ownership.syncFromPi(kind, sdkEvent[kind]);
      }
    }
    if (sdkEvent.type === 'agent_settled') {
      ownership.clearIntents();
    }
    if (sdkEvent.type === 'thinking_level_changed') {
      refreshSettings();
    }
    if (sdkEvent.type === 'tree_navigation_start') {
      Object.assign(navigation, { inProgress: true, summarizing: sdkEvent.summarizing });
    }
    if (sdkEvent.type === 'tree_navigation_end') {
      Object.assign(navigation, { inProgress: false, summarizing: false });
    }
    const projectionInput = projector ? messageEndForProjection(sdkEvent, options.session) : sdkEvent;
    const projected = projector?.acceptNativeEvent(projectionInput) ?? [];
    for (const event of projected) {
      appendProjected(event);
    }
    if (projector?.isNativeEventSuppressed?.(projectionInput)) {
      return;
    }
    const projectedNativeEvent = projector?.projectNativeEvent?.(projectionInput) ?? projectionInput;
    if (!projectedNativeEvent) {
      return;
    }
    eventBuffer.onEvent(
      projectedNativeEvent,
      options.sessionId,
      receive,
      projector
        ? undefined
        : () => {
            const messages = options.session.messages;
            const last = messages[messages.length - 1];
            return last;
          },
    );
  };

  const receiveProviderEvent = (event: SubagentProviderEvent): void => {
    if (closed || !providerEventBelongsToSurface(event)) {
      return;
    }
    const projected = projector?.acceptProviderEvent(event) ?? [];
    for (const item of projected) {
      if (initializing || !initialized) {
        staged.push(item);
      } else {
        appendProjected(item);
      }
    }
  };

  const ensureSubscription = (): void => {
    if (nativeUnsubscribe || closed) {
      return;
    }
    nativeUnsubscribe = options.session.subscribe((event) => mapAndReceive(event));
  };

  const readMessages = (): ReadonlyArray<PimoteAgentMessage> => projector?.snapshot().messages ?? fullMessagesFor(options, capabilities, customEntryVisible);

  const sendDrafts = (clientId: string, drafts: QueueTexts): boolean =>
    options.sendToClient?.(clientId, { type: 'queued_drafts_restored', sessionId: options.sessionId, ...drafts }) === true;

  const restoreQueuedDrafts = (clientId: string): void => ownership.deliverDrafts(clientId, (drafts) => sendDrafts(clientId, drafts));

  const drainQueues = (clientId: string, abort = false): QueueTexts => {
    const owners = ownership.snapshot();
    if (abort) {
      options.beforeAbort?.();
    }
    const drafts = attributeDrained(owners, options.session.clearQueue(), clientId);
    for (const [sender, texts] of drafts) {
      if (sender !== clientId && !sendDrafts(sender, texts)) {
        ownership.holdDrafts(sender, texts);
      }
    }
    return drafts.get(clientId) ?? { steering: [], followUp: [] };
  };

  // Remove one steering entry by exact text and keep every other queued message
  // queued. Drain and requeue happen synchronously so a run boundary cannot
  // deliver or drop the surviving entries in between.
  const dequeueSteeringMessage = (message: string): QueueTexts => {
    const session = options.session;
    const drained = session.clearQueue();
    const removedIndex = drained.steering.lastIndexOf(message);
    const steering = removedIndex === -1 ? [] : [drained.steering[removedIndex]];
    const rest = removedIndex === -1 ? drained.steering : drained.steering.filter((_, index) => index !== removedIndex);
    for (const text of rest) {
      void session.prompt(text, { streamingBehavior: 'steer' }).catch((error: unknown) => console.error('[SessionSurface] steering requeue failed:', error));
    }
    for (const text of drained.followUp) {
      void session.prompt(text, { streamingBehavior: 'followUp' }).catch((error: unknown) => console.error('[SessionSurface] follow-up requeue failed:', error));
    }
    return { steering, followUp: [] };
  };

  const refreshSettings = (): void => {
    const event = makeSessionSettingsEvent(options.sessionId, options.session, capabilities);
    const encoded = JSON.stringify(event);
    if (encoded === lastSettings) {
      return;
    }
    lastSettings = encoded;
    receive(event);
  };

  const dispatch = async (command: SessionSurfaceCommand, caller?: SessionSurfaceCallerContext): Promise<SessionSurfaceCommandResult> => {
    if (closed) {
      throw new Error('session surface is closed');
    }
    const session = options.session;
    const native = session as BorrowedAgentSession & NativeSessionExtras;
    const type = (command as { type: string }).type;
    if (ROOT_LIFECYCLE_COMMANDS.has(type)) {
      throw new Error(`${type} is not available on a session surface`);
    }

    const ensure = (operation: string) => {
      if (!allowedOperation(options, capabilities, operation)) {
        throw new Error(`${operation} is not available on this child surface`);
      }
    };

    if (command.type === 'prompt' || command.type === 'steer' || command.type === 'follow_up') {
      ensure(command.type);
      const slash = commandToken(command.message);
      if (options.kind === 'child' && slash && !SAFE_CHILD_COMMANDS.has(slash)) {
        throw new Error(`slash command /${slash} is not available on a child surface`);
      }
      if (slash === 'tree') {
        ensure('tree');
        return getTree();
      }
      if (slash === 'compact') {
        ensure('compact');
        return { result: await session.compact(command.message.trim().slice('/compact'.length).trim() || undefined) };
      }
      const behavior = command.type === 'follow_up' || (command.type === 'prompt' && command.streamingBehavior === 'blocking') ? 'followUp' : 'steer';
      const images = 'images' in command ? await resolveImageInputs(command.images) : undefined;
      if (slash) {
        void session.prompt(command.message, { images, streamingBehavior: behavior }).catch((error: unknown) => console.error('[SessionSurface] command failed:', error));
        return undefined;
      }
      const queueKind = behavior === 'steer' ? 'steering' : 'followUp';
      const intent = caller?.clientId ? ownership.intend(queueKind, caller.clientId, command.message) : undefined;
      try {
        const outcome = await dispatchPrompt(session, command.message, images, behavior, () => {
          if (command.type === 'prompt' && command.clientMessageId !== undefined) {
            eventBuffer.expectPromptEcho(command.clientMessageId);
          }
        });
        if (intent && outcome !== 'queued') {
          ownership.cancel(intent);
        }
        return { outcome };
      } catch (error) {
        if (intent) {
          ownership.cancel(intent);
        }
        throw error;
      }
    }

    switch (command.type) {
      case 'dequeue_steering':
        ensure('steer');
        if (command.message !== undefined) {
          return dequeueSteeringMessage(command.message);
        }
        return drainQueues(caller?.clientId ?? '');
      case 'abort': {
        ensure('stop');
        if (options.kind === 'child' && !options.stop) {
          throw new Error('child Stop is not available without owner control');
        }
        const drafts = drainQueues(caller?.clientId ?? '', true);
        let watchdog: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            options.stop ? options.stop({ path: options.path ?? [], incarnation: options.incarnation ?? '', expectedSessionId: session.sessionId }) : session.abort(),
            new Promise<never>((_, reject) => {
              watchdog = setTimeout(() => reject(new Error('abort_timeout')), 30_000);
            }),
          ]);
          return drafts;
        } catch (error) {
          throw new SessionAbortError(error, drafts);
        } finally {
          if (watchdog !== undefined) {
            clearTimeout(watchdog);
          }
        }
      }
      case 'bash': {
        ensure('bash');
        if (capabilities.nativeBash?.admitted === false) {
          throw new Error('native bash is not available on this child surface');
        }
        if (session.isBashRunning || interaction.bashAdmission) {
          throw new Error('bash_already_running');
        }
        const controller = new AbortController();
        interaction.bashAdmission = controller;
        try {
          const nativeBash = capabilities.nativeBash;
          const execute = nativeBash?.execute?.bind(nativeBash) ?? capabilities.executeBash?.bind(undefined);
          if (!execute) {
            throw new Error('Bash execution is unavailable');
          }
          const result = await execute(command.command, { id: command.id, excludeFromContext: command.excludeFromContext, signal: controller.signal });
          return { result };
        } finally {
          if (interaction.bashAdmission === controller) {
            interaction.bashAdmission = undefined;
          }
        }
      }
      case 'abort_bash':
        ensure('abort_bash');
        interaction.bashAdmission?.abort();
        await (capabilities.nativeBash?.abort ? capabilities.nativeBash.abort() : session.abortBash());
        return undefined;
      case 'set_model': {
        ensure('set_model');
        const model = await capabilities.resolveModel(command.provider, command.modelId);
        if (!model) {
          throw new Error(`Model not found: ${command.provider}/${command.modelId}`);
        }
        await session.setModel(model);
        return { model: mapModel(session.model), thinkingLevel: session.thinkingLevel, availableThinkingLevels: getAvailableThinkingLevels(session, capabilities) };
      }
      case 'cycle_model': {
        ensure('cycle_model');
        const result = await session.cycleModel();
        return result ? { model: mapModel(result.model), thinkingLevel: result.thinkingLevel, isScoped: result.isScoped } : null;
      }
      case 'get_available_models': {
        ensure('state');
        if (capabilities.getAvailableModels) {
          return { models: await capabilities.getAvailableModels() };
        }
        const models = await (native.modelRuntime?.getAvailable?.() ?? []);
        return { models: (models as Array<unknown>).map(mapModel).filter((model): model is NonNullable<typeof model> => model !== null) };
      }
      case 'set_thinking_level': {
        ensure('set_thinking_level');
        session.setThinkingLevel(command.level as Parameters<BorrowedAgentSession['setThinkingLevel']>[0]);
        return { level: session.thinkingLevel };
      }
      case 'cycle_thinking_level': {
        ensure('cycle_thinking_level');
        return { level: session.cycleThinkingLevel() };
      }
      case 'compact':
        ensure('compact');
        return { result: await session.compact(command.customInstructions) };
      case 'set_auto_compaction':
        ensure('set_auto_compaction');
        session.setAutoCompactionEnabled(command.enabled);
        return { enabled: native.autoCompactionEnabled ?? capabilities.getSettings().autoCompactionEnabled };
      case 'get_state':
        ensure('state');
        return { state: await getState() };
      case 'get_messages':
        ensure('state');
        return { messages: readMessages() };
      case 'get_session_stats':
        ensure('meta');
        return { stats: session.getSessionStats() };
      case 'get_session_meta':
        ensure('meta');
        return { meta: await getMeta() };
      case 'get_commands':
        ensure('completion');
        return { commands: await getCommands() };
      case 'complete_args':
        return { items: await completeArgs(command.commandName, command.prefix) };
      case 'complete_file_refs':
        return { items: await completeFileRefsFor(command.prefix) };
      case 'get_tree':
        ensure('tree');
        return getTree();
      case 'navigate_tree': {
        ensure('tree');
        const start: IncomingSdkEvent = { type: 'tree_navigation_start', targetId: command.targetId, summarizing: command.summarize === true };
        mapAndReceive(start);
        try {
          const navigateOptions: NonNullable<Parameters<BorrowedAgentSession['navigateTree']>[1]> = {};
          if (command.summarize !== undefined) {
            navigateOptions.summarize = command.summarize;
          }
          if (command.customInstructions !== undefined) {
            navigateOptions.customInstructions = command.customInstructions;
          }
          if (command.replaceInstructions !== undefined) {
            navigateOptions.replaceInstructions = command.replaceInstructions;
          }
          if (command.label !== undefined) {
            navigateOptions.label = command.label;
          }
          const result = await session.navigateTree(command.targetId, navigateOptions);
          const navigationResult: TreeNavigationResult = { cancelled: result.cancelled };
          if (result.editorText !== undefined) {
            navigationResult.editorText = result.editorText;
          }
          return navigationResult;
        } finally {
          mapAndReceive({ type: 'tree_navigation_end' });
        }
      }
      case 'set_tree_label':
        ensure('tree');
        session.sessionManager.appendLabelChange(command.entryId, command.label === '' ? undefined : command.label);
        return { success: true };
      case 'set_session_name':
        throw new Error('set_session_name is not available on a session surface');
      default:
        throw new Error(`${type} is not available on a session surface`);
    }
  };

  function getAvailableThinkingLevels(session: BorrowedAgentSession, caps: SessionSurfaceCapabilities): Array<string> {
    const native = session as BorrowedAgentSession & NativeSessionExtras;
    const levels = typeof native.getAvailableThinkingLevels === 'function' ? native.getAvailableThinkingLevels() : caps.getSettings().availableThinkingLevels;
    return Array.isArray(levels) ? [...levels] : [];
  }

  const getState = async (): Promise<SessionState> => stateFor(options.session, capabilities, navigation);

  const getMeta = async (): Promise<SessionMeta> => makeSessionMeta(options.session, capabilities.getGitBranch());

  const getTree = (): GetTreeResponseData => {
    const manager = options.session.sessionManager as unknown as NativeSessionManagerExtras | undefined;
    const rawTree = manager?.getTree?.();
    const tree = Array.isArray(rawTree) ? rawTree : [];
    const rawLeaf = manager?.getLeafId?.();
    return { tree: mapTreeNodes(tree), currentLeafId: typeof rawLeaf === 'string' ? rawLeaf : null };
  };

  const getCommands = async (): Promise<ReadonlyArray<CommandInfo>> => {
    let commands: ReadonlyArray<CommandInfo> = [];
    if (capabilities.getCommands) {
      commands = await capabilities.getCommands();
    }
    if (options.kind === 'root') {
      return commands;
    }
    const filtered = commands.filter((command) => SAFE_CHILD_COMMANDS.has(command.name.replace(/^\//, '').toLowerCase()));
    const names = new Set(filtered.map((command) => command.name.replace(/^\//, '').toLowerCase()));
    const builtins: Array<CommandInfo> = [
      ...(allowedOperation(options, capabilities, 'tree') ? [{ name: 'tree', description: 'Navigate session history tree', hasArgCompletions: false }] : []),
      ...(allowedOperation(options, capabilities, 'compact') ? [{ name: 'compact', description: 'Manually compact the session context', hasArgCompletions: false }] : []),
    ];
    return [...filtered, ...builtins.filter((command) => !names.has(command.name))];
  };

  const completeArgs = async (commandName: string, prefix: string): Promise<ReadonlyArray<AutocompleteResponseItem>> => {
    if (options.kind === 'child') {
      if (!allowedOperation(options, capabilities, 'completion')) {
        throw new Error('completion is not available on this child surface');
      }
    }
    const normalized = commandName.replace(/^\//, '').toLowerCase();
    if (options.kind === 'child' && !SAFE_CHILD_COMMANDS.has(normalized)) {
      throw new Error(`command ${commandName} is not available on a child surface`);
    }
    return (await capabilities.completeArgs(commandName.replace(/^\//, ''), prefix)) ?? [];
  };

  const completeFileRefsFor = async (prefix: string): Promise<ReadonlyArray<AutocompleteResponseItem>> => {
    if (options.kind === 'child') {
      if (!allowedOperation(options, capabilities, 'completion')) {
        throw new Error('completion is not available on this child surface');
      }
    }
    return (await capabilities.completeFileRefs(prefix)) ?? [];
  };

  const refreshSnapshot = (): SessionSurfaceSnapshot => {
    if (closed) {
      throw new Error('session surface is closed');
    }
    eventBuffer.invalidateReplay();
    const native = fullMessagesFor(options, capabilities, customEntryVisible);
    projector?.rehydrate(native);
    const partial = mapStreamingMessage(options.session.state?.streamingMessage);
    if (projector && partial) {
      projector.projectStreamingMessage?.(partial);
    }
    providerSnapshot = subagentProvider?.snapshot?.() ?? providerSnapshot;
    const active = activeOperationsForSurface(providerSnapshot?.activeOperations);
    if (projector && active.length > 0) {
      projector.hydrateActiveOperations?.(active);
    }
    return snapshotFor(options, capabilities, eventBuffer.currentCursor, projector, customEntryVisible, navigation);
  };

  const initialize = async (): Promise<SessionSurfaceSnapshot> => {
    if (closed) {
      throw new Error('session surface is closed');
    }
    if (initialized) {
      return snapshotFor(options, capabilities, eventBuffer.currentCursor, projector, customEntryVisible, navigation);
    }
    ensureSubscription();
    if (options.session.getSteeringMessages) {
      ownership.syncFromPi('steering', options.session.getSteeringMessages());
    }
    const followUp = (options.session as BorrowedAgentSession & NativeSessionExtras).getFollowUpMessages;
    if (followUp) {
      ownership.syncFromPi('followUp', followUp.call(options.session));
    }
    if (subagentProvider && !providerUnsubscribe) {
      providerUnsubscribe = subagentProvider.subscribe(receiveProviderEvent);
    }
    initializing = true;
    try {
      // Native reload is the persistence authority. Project the saved branch
      // before provider hydration so provider events have a stable placement.
      projector?.rehydrate(fullMessagesFor(options, capabilities, customEntryVisible));
      const partial = mapStreamingMessage(options.session.state?.streamingMessage);
      if (projector && partial) {
        projector.projectStreamingMessage?.(partial);
      }
      if (projector && options.initialProjection) {
        // A rebuilt child view can retain completed projected blocks while its
        // provider's idempotent hydration remains silent. Restore after the
        // native branch so the retained projection does not erase fresh rows.
        projector.restoreProjection?.(options.initialProjection);
        if (!projector.restoreProjection) {
          projector.rehydrate(options.initialProjection.messages);
        }
        projector.hydrateActiveOperations?.(options.initialProjection.activeOperations);
      }
      const provider = subagentProvider;
      const providerState = provider?.snapshot?.();
      const initialActive = activeOperationsForSurface(providerState?.activeOperations);
      if (projector && initialActive.length > 0) {
        projector.hydrateActiveOperations?.(initialActive);
      }
      if (provider && typeof provider.rehydrate === 'function') {
        await provider.rehydrate({ session: options.session, path: surfacePath });
      }
      const replay = provider?.replay?.();
      if (replay?.kind === 'events') {
        for (const event of replay.events) {
          receiveProviderEvent(event);
        }
      }
      providerSnapshot = provider?.snapshot?.() ?? providerState;
      const hydratedActive = activeOperationsForSurface(providerSnapshot?.activeOperations);
      if (projector && hydratedActive.length > 0) {
        projector.hydrateActiveOperations?.(hydratedActive);
      }
      const snapshot = snapshotFor(options, capabilities, eventBuffer.currentCursor, projector, customEntryVisible, navigation);
      initialized = true;
      const pending = staged;
      staged = [];
      // Provider/native events observed during hydration already participate in
      // the projected snapshot. Only events not represented by that snapshot
      // need to cross the first client boundary.
      for (const event of pending) {
        if (!messageIsInSnapshot(event, snapshot)) {
          emit(event);
        }
      }
      return snapshot;
    } finally {
      initializing = false;
    }
  };

  const initialization: InitializationFlight = {};
  const initializeOnce = (): Promise<SessionSurfaceSnapshot> => {
    if (initialization.flight) {
      return initialization.flight;
    }
    const flight = initialize();
    initialization.flight = flight;
    void flight
      .finally(() => {
        if (initialization.flight === flight) {
          initialization.flight = undefined;
        }
      })
      .catch(() => {});
    return flight;
  };

  const sync = (after?: number): SessionSurfaceSync => {
    if (closed || !initialized) {
      throw new Error('session surface is not initialized');
    }
    const state = stateFor(options.session, capabilities, navigation);
    const events = after === undefined || !Number.isSafeInteger(after) ? null : eventBuffer.replay(after);
    const missedLiveState = after !== undefined && after < eventBuffer.currentCursor && (state.isStreaming || (projector?.snapshot().activeOperations.length ?? 0) > 0);
    if (events === null || missedLiveState) {
      const snapshot = snapshotFor(options, capabilities, eventBuffer.currentCursor, projector, customEntryVisible, navigation);
      snapshot.cursor = eventBuffer.currentCursor;
      return { cursor: snapshot.cursor, state: snapshot.state, snapshot };
    }
    return { cursor: eventBuffer.currentCursor, state, events };
  };

  const setSubagentProvider = async (provider: Pick<SubagentPresentationProvider, 'rehydrate' | 'snapshot' | 'subscribe' | 'replay'>): Promise<void> => {
    if (closed) {
      throw new Error('session surface is closed');
    }
    providerUnsubscribe?.();
    providerUnsubscribe = undefined;
    const previousProjection = projector?.snapshot();
    subagentProvider = provider;
    providerSnapshot = provider.snapshot();
    projector = createSubagentTranscriptProjector({
      sessionId: options.sessionId,
      manifest: providerSnapshot.manifest ?? { hiddenToolNames: [], hiddenCustomTypes: [] },
      customEntryVisible,
    });
    projector.rehydrate(fullMessagesFor(options, capabilities, customEntryVisible));
    const partial = mapStreamingMessage(options.session.state?.streamingMessage);
    if (partial) {
      projector.projectStreamingMessage?.(partial);
    }
    if (previousProjection) {
      projector.restoreProjection?.(previousProjection);
      if (!projector.restoreProjection) {
        projector.rehydrate(previousProjection.messages);
      }
      projector.hydrateActiveOperations?.(previousProjection.activeOperations);
    }
    const initialActive = activeOperationsForSurface(providerSnapshot.activeOperations);
    if (initialActive.length > 0) {
      projector.hydrateActiveOperations?.(initialActive);
    }
    providerUnsubscribe = provider.subscribe(receiveProviderEvent);
    if (typeof provider.rehydrate === 'function') {
      await provider.rehydrate({ session: options.session, path: surfacePath });
    }
    const replay = provider.replay?.();
    if (replay?.kind === 'events') {
      for (const event of replay.events) {
        receiveProviderEvent(event);
      }
    }
    providerSnapshot = provider.snapshot();
    const hydrated = activeOperationsForSurface(providerSnapshot.activeOperations);
    if (hydrated.length > 0) {
      projector.hydrateActiveOperations?.(hydrated);
    }
  };

  return {
    sessionId: options.sessionId,
    kind: options.kind,
    get currentCursor() {
      return eventBuffer.currentCursor;
    },
    snapshot() {
      return snapshotFor(options, capabilities, eventBuffer.currentCursor, projector, customEntryVisible, navigation);
    },
    initialize: initializeOnce,
    acceptProviderEvent(event) {
      if (!providerEventBelongsToSurface(event)) {
        return;
      }
      const projected = projector?.acceptProviderEvent(event) ?? [];
      for (const item of projected) {
        appendProjected(item);
      }
    },
    setSubagentProvider,
    refreshSnapshot,
    subscribe(listener) {
      if (closed) {
        return () => undefined;
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      nativeUnsubscribe?.();
      nativeUnsubscribe = undefined;
      providerUnsubscribe?.();
      providerUnsubscribe = undefined;
      listeners.clear();
      staged = [];
    },
    sync,
    replay(after) {
      const cursor = after ?? eventBuffer.currentCursor;
      const events = eventBuffer.replay(cursor);
      if (events === null) {
        return { kind: 'snapshot_required', reason: 'history_unavailable' };
      }
      return { kind: 'events', cursor: eventBuffer.currentCursor, events };
    },
    async dispatch(command, caller) {
      const result = await dispatch(command, caller);
      if (['set_model', 'cycle_model', 'set_thinking_level', 'cycle_thinking_level', 'set_auto_compaction'].includes(command.type)) {
        refreshSettings();
      }
      return result;
    },
    refreshSettings,
    restoreQueuedDrafts,
    get isBashDispatching() {
      return interaction.bashAdmission !== undefined;
    },
    getState,
    getMeta,
    async getMessages() {
      return readMessages();
    },
    getCommands,
    completeArgs,
    completeFileRefs: completeFileRefsFor,
  };
}
