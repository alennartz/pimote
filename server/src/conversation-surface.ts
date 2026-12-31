import type { AgentSession, ModelRuntime, PromptOptions } from '@earendil-works/pi-coding-agent';
import type { AgentMessage, ThinkingLevel } from '@earendil-works/pi-agent-core';
import { contentText } from '@earendil-works/pi-ai';
import type { TextContent } from '@earendil-works/pi-ai';
import { CONVERSATION_MESSAGE_TYPE } from '../../shared/dist/index.js';
import type {
  AutocompleteResponseItem,
  ChatCommand,
  CommandInfo,
  ConversationDirectory,
  ConversationMember,
  FullResyncEvent,
  PimoteAgentMessage,
  PimoteConversationEvent,
  PimoteSurfaceEvent,
  ConversationSettingsChangedEvent,
  ConversationRecapResult,
  ConversationRecapAnchor,
  BashResult,
  GetAvailableModelsCommand,
  GetTreeResponseData,
  GitScope,
  ConversationMeta,
  ConversationMessageDetails,
  ConversationState,
  StreamingMessage,
  TranscriptAttachment,
  TranscriptSyncEvent,
} from '../../shared/dist/index.js';
import type { BorrowedAgentSession, SubagentJsonObject, SubagentPresenters } from '@pimote/sdk/subagents';
import { conversationMessageHeader } from './conversation-message.js';
import type { RecapAccess, RecapSurfaceCommand } from './conversation-recap.js';
import { transcriptEvent } from './transcript-event.js';
import { createTranscriptHistory } from './transcript-history.js';
import { CodemodeCalls } from './codemode-calls.js';
import { EventBuffer } from './event-buffer.js';
import type { IncomingSdkEvent } from './event-buffer.js';
import { extractMessageEntryIds, mapAgentMessage, mapContextEntries } from './message-mapper.js';
import { resolveImageInputs } from './image-registry.js';
import { completeFileRefs } from './file-references.js';
import { makeConversationMeta } from './conversation-usage.js';
import { getGitBranch } from './git-branch.js';
import { getGitScope } from './git-scope.js';
import { attributeDrained, QUEUE_KINDS, QueueOwnership } from './queue-ownership.js';
import type { QueueTexts } from './queue-ownership.js';
import { mapTreeNodes } from './conversation-tree.js';
import { createPresentationAnnotator } from './presentation-annotator.js';
import type { PresentationAnnotator } from './presentation-annotator.js';
import { ConversationChat } from './conversation-chat.js';
import {
  CHAT_POST,
  CHAT_POST_HANDLED,
  CHAT_POST_REWOUND,
  CHAT_SHARED,
  projectChatEntries,
  recentConversation,
  stagedChatPosts,
  userMessageForPost,
} from './conversation-chat-posts.js';
import type { ConversationLine } from './conversation-chat-posts.js';
import { ConversationChatPresence } from './conversation-chat-presence.js';
import { PromptAdmission, promptInputBytes } from './conversation-prompt-admission.js';
import { NATIVE_HARNESS_ID, NATIVE_CONVERSATION_FEATURES } from './conversation-features.js';

interface TreeNavigationResult {
  cancelled: boolean;
  editorText?: string;
}

export type ConversationSurfaceCommandResult =
  | undefined
  | null
  | QueueTexts
  | GetTreeResponseData
  | TreeNavigationResult
  | ConversationRecapResult
  | ConversationRecapAnchor
  | { model: ConversationState['model']; thinkingLevel: string; isScoped: boolean }
  | { result: BashResult | Awaited<ReturnType<BorrowedAgentSession['compact']>> | { summary: string } }
  | { outcome: 'started' | 'queued' | 'handled' }
  | { model: ConversationState['model']; thinkingLevel: string; availableThinkingLevels: ReadonlyArray<string> }
  | { models: ReadonlyArray<NonNullable<ConversationState['model']>> }
  | { level: string | undefined }
  | { enabled: boolean }
  | { state: ConversationState }
  | { messages: ReadonlyArray<PimoteAgentMessage> }
  | { stats: ReturnType<BorrowedAgentSession['getSessionStats']> }
  | { meta: ConversationMeta }
  | { commands: ReadonlyArray<CommandInfo> }
  | { items: ReadonlyArray<AutocompleteResponseItem> }
  | { success: true };

type ChatSurfaceCommand = {
  [T in ChatCommand['type']]: Omit<Extract<ChatCommand, { type: T }>, 'conversationId'>;
}[ChatCommand['type']];

export type ConversationSurfaceCommand =
  | RecapSurfaceCommand
  | ChatSurfaceCommand
  | { type: 'prompt'; id?: string; message: string; images?: Array<string>; streamingBehavior?: 'streaming' | 'blocking'; clientMessageId?: string }
  | { type: 'steer'; id?: string; message: string; images?: Array<string> }
  | { type: 'follow_up'; id?: string; message: string }
  | { type: 'abort'; id?: string }
  | { type: 'dequeue_steering'; id?: string; message?: string }
  | { type: 'bash'; id?: string; command: string; excludeFromContext?: boolean }
  | { type: 'abort_bash'; id?: string }
  | { type: 'set_model'; id?: string; provider: string; modelId: string }
  | { type: 'cycle_model'; id?: string }
  | Omit<GetAvailableModelsCommand, 'conversationId'>
  | { type: 'set_thinking_level'; id?: string; level: string }
  | { type: 'cycle_thinking_level'; id?: string }
  | { type: 'compact'; id?: string; customInstructions?: string }
  | { type: 'set_auto_compaction'; id?: string; enabled: boolean }
  | { type: 'get_state'; id?: string }
  | { type: 'get_messages'; id?: string }
  | { type: 'get_conversation_stats'; id?: string }
  | { type: 'get_conversation_meta'; id?: string }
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
  | { type: 'set_conversation_name'; id?: string; name: string };

/** Full transcript/state snapshot at this surface's own event cursor. */
export interface ConversationSurfaceSnapshot extends Omit<FullResyncEvent, 'type' | 'conversationId'> {
  cursor: number;
  replayId: string;
}

export type ConversationSurfaceReplay =
  { kind: 'events'; cursor: number; events: ReadonlyArray<PimoteConversationEvent> } | { kind: 'snapshot_required'; reason: 'cursor_invalid' | 'history_unavailable' };

export interface ConversationSurfaceSync {
  cursor: number;
  replayId: string;
  state: ConversationState;
  snapshot?: ConversationSurfaceSnapshot;
  transcript?: TranscriptSyncEvent;
  events?: ReadonlyArray<PimoteConversationEvent>;
}

export type ConversationSurfaceKind = 'root' | 'child';

/** Caller identity used for queue attribution and prompt ownership. */
export interface ConversationSurfaceCallerContext {
  clientId?: string;
  username?: string;
  chatAuthor?: ConversationMember;
  chatRequestId?: string;
  isAttached?: () => boolean;
  promptWireBytes?: number;
  archiving?: boolean;
  recap?: RecapAccess;
}

export interface ConversationInteractionState {
  readonly queueOwnership: QueueOwnership;
  readonly promptAdmission: PromptAdmission;
  bashAdmission?: { controller: AbortController; execution: Promise<BashResult> };
  manualCompaction?: { username?: string };
}

export function createConversationInteractionState(): ConversationInteractionState {
  return { queueOwnership: new QueueOwnership(), promptAdmission: new PromptAdmission() };
}

export class ConversationAbortError extends Error {
  constructor(
    error: unknown,
    readonly drafts: QueueTexts,
  ) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

/** Conversation-local capabilities that do not belong on the borrowed native session. */
export interface ConversationSurfaceSettings {
  availableThinkingLevels: ReadonlyArray<string>;
  autoCompactionEnabled: boolean;
  conversationName?: string;
}

export type ConversationSurfaceModel = Parameters<BorrowedAgentSession['setModel']>[0];

export interface ConversationSurfaceCapabilities {
  resolveModel(provider: string, modelId: string): Promise<Parameters<BorrowedAgentSession['setModel']>[0] | undefined>;
  getSettings(): ConversationSurfaceSettings;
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
  getAvailableModels?: () => Promise<ReadonlyArray<ConversationSurfaceModel>>;
}

export interface ConversationSurfaceStopRequest {
  path: ReadonlyArray<string>;
  incarnation: string;
  expectedConversationId: string;
}

type NativeSessionExtras = Pick<
  AgentSession,
  | 'abort'
  | 'modelRuntime'
  | 'getAvailableThinkingLevels'
  | 'autoCompactionEnabled'
  | 'sessionName'
  | 'recordBashResult'
  | 'sendCustomMessage'
  | 'agent'
  | 'getFollowUpMessages'
  | 'getQueuedUserMessageIds'
  | 'clearQueuedUserMessages'
  | 'recallUserMessage'
  | 'dequeueSteeringMessage'
  | 'expandPromptText'
  | 'setUserMessageAuthors'
  | 'extensionRunner'
  | 'resourceLoader'
  | 'promptTemplates'
>;

/** Native extras may be absent on a provider-borrowed session; every access guards for that. */
type NativeSessionView = BorrowedAgentSession & { [K in keyof NativeSessionExtras]?: NativeSessionExtras[K] } & {
  sessionManager: Partial<Pick<AgentSession['sessionManager'], 'getLeafEntry' | 'appendCustomEntry' | 'getEntry'>>;
};

function nativeSessionView(session: BorrowedAgentSession): NativeSessionView {
  return session;
}

export interface ConversationSurfaceOptions {
  conversationId: string;
  session: BorrowedAgentSession;
  kind: ConversationSurfaceKind;
  capabilities?: ConversationSurfaceCapabilities;
  interaction?: ConversationInteractionState;
  connectedUsers?: () => ReadonlyArray<string>;
  onBeforePrompt?: () => Promise<void>;
  onCodingReply?: (message: string, id: string) => void;
  rotationDispatch?: (users: ReadonlyArray<string>, archiveAfterReply?: boolean) => void;
  doneRevision?: () => string | undefined;
  rotationPending?: (pending: boolean) => void;
  beforeAbort?: () => void;
  sendToClient?: (clientId: string, event: PimoteSurfaceEvent) => boolean;
  /** Share an existing event buffer with a root conversation slot. */
  eventBuffer?: EventBuffer;
  /** Provider owner-control stop seam for child views. */
  stop?: (request: ConversationSurfaceStopRequest) => Promise<void>;
  /** Public child path and incarnation used by guarded Stop. */
  path?: ReadonlyArray<string>;
  incarnation?: string;
  /** Cached branch projection for root conversation metadata. */
  getGitBranch?: () => string | null;
  getGitScope?: () => GitScope;
  /** Buffer capacity for this independent surface. */
  bufferCapacity?: number;
  /** First cursor minus one for this surface's own buffer. A rebuilt child
   *  surface must sit above every cursor its predecessor handed out, so a
   *  stale client cursor replays as stale instead of as caught up. */
  baseCursor?: number;
  /** Provider presenters that turn native subagent data into cards. */
  presenters?: SubagentPresenters;
  /** Runs after a compaction replaced the context. Observers then need a fresh snapshot. */
  onCompaction?: () => void;
}

/** Caller-aware dispatch overload. */
export interface ConversationSurface {
  readonly conversationId: string;
  readonly kind: ConversationSurfaceKind;
  readonly currentCursor: number;
  readonly replayId: string;
  readonly isBashDispatching: boolean;
  readonly hasUncommittedChat: boolean;
  refreshChatPresence(): void;
  setConversationDirectory(directory: ConversationDirectory): void;
  recentConversation(): Array<ConversationLine>;
  appendContext(text: string, author: ConversationMember, requestId: string, wake?: boolean): Promise<void>;
  /** Subscribe to native Pi events and sync queue state without building a snapshot. */
  ensureInitialized(): Promise<void>;
  /** Subscribe to native Pi events before taking the first transcript snapshot. */
  initialize(): Promise<ConversationSurfaceSnapshot>;
  /** Invalidate prior replay positions and unanchored codemode state without building a snapshot. */
  invalidateReplay(): void;
  /** Read the current state without invalidating replay. */
  snapshot(): ConversationSurfaceSnapshot;
  /** Replace the presenters after provider discovery. Observers need a fresh snapshot afterwards. */
  setPresenters(presenters: SubagentPresenters | undefined): void;
  /** Rebuild the transcript/state snapshot and invalidate prior replay positions. */
  refreshSnapshot(): ConversationSurfaceSnapshot;
  /** Advance the snapshot cursor for a client that rejects lower cursor values. */
  ensureReplayCursorAtLeast(cursor: number): boolean;
  subscribe(listener: (event: PimoteSurfaceEvent) => void): () => void;
  refreshSettings(): void;
  refreshMeta(): void;
  restoreQueuedDrafts(clientId: string): void;
  /** Stop observing the native session without disposing it. */
  close(): void;
  readonly history: ReturnType<typeof createTranscriptHistory>;
  transcriptSync(attachment?: TranscriptAttachment): TranscriptSyncEvent;
  sync(after?: number, replayId?: string, attachment?: TranscriptAttachment): ConversationSurfaceSync;
  /** Replay a cursor already known to belong to this surface. */
  replay(after?: number): ConversationSurfaceReplay;
  dispatch(command: ConversationSurfaceCommand, caller?: ConversationSurfaceCallerContext): Promise<ConversationSurfaceCommandResult>;
  receiveConversationMessage(sender: ConversationMessageDetails, message: string, signal?: AbortSignal): Promise<'started' | 'queued'>;
  /** Full state/meta reads remain surface-local and do not move parent cursors. */
  getState(): Promise<ConversationState>;
  getMeta(): Promise<ConversationMeta>;
  getMessages(): Promise<ReadonlyArray<PimoteAgentMessage>>;
  getCommands(): Promise<ReadonlyArray<CommandInfo>>;
  completeArgs(commandName: string, prefix: string): Promise<ReadonlyArray<AutocompleteResponseItem>>;
  completeFileRefs(prefix: string): Promise<ReadonlyArray<AutocompleteResponseItem>>;
}

const SURFACE_BUFFER_CAPACITY = 2048;
const SAFE_CHILD_COMMANDS = new Set(['tree', 'compact']);
const ROOT_LIFECYCLE_COMMANDS = new Set([
  'new_conversation',
  'open_conversation',
  'resume',
  'switch_conversation',
  'fork',
  'reload',
  'archive_conversation',
  'delete_conversation',
  'set_profile',
  'open_voice_interpreter',
  'call_abort',
  'call_bind',
  'call_end',
  'teardown',
  'new',
  'switch',
]);

function isStringArray(value: unknown): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function commandToken(message: string): string | undefined {
  const token = message.trim().split(/\s+/, 1)[0];
  if (!token.startsWith('/')) {
    return undefined;
  }
  return token.slice(1).toLowerCase();
}

const THINKING_LEVELS: ReadonlySet<string> = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function isThinkingLevel(value: string): value is ThinkingLevel {
  return THINKING_LEVELS.has(value);
}

function isAgentMessage(value: unknown): value is AgentMessage {
  return !!value && typeof value === 'object' && typeof (value as { role?: unknown }).role === 'string';
}

// Conversations can share a runtime. Starting a second refresh would cancel the first provider requests.
const catalogRefreshes = new WeakMap<ModelRuntime, ReturnType<ModelRuntime['refresh']>>();

function refreshModelCatalogs(runtime: ModelRuntime) {
  const active = catalogRefreshes.get(runtime);
  if (active) {
    return active;
  }
  const refresh = runtime.refresh({ signal: AbortSignal.timeout(15_000) }).finally(() => catalogRefreshes.delete(runtime));
  catalogRefreshes.set(runtime, refresh);
  return refresh;
}

function mapModel(model: unknown): ConversationState['model'] {
  if (typeof model !== 'object' || model === null || !('provider' in model) || typeof model.provider !== 'string' || !('id' in model) || typeof model.id !== 'string') {
    return null;
  }
  return {
    provider: model.provider,
    id: model.id,
    name: 'name' in model && typeof model.name === 'string' ? model.name : model.id,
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

const BUILTIN_COMMANDS: ReadonlyArray<CommandInfo> = [
  { name: 'new', description: 'Start a new conversation', hasArgCompletions: false },
  { name: 'reload', description: 'Reload extensions and skills', hasArgCompletions: false },
  { name: 'tree', description: 'Navigate conversation history', hasArgCompletions: false },
  { name: 'login', description: 'Log in to a model provider', hasArgCompletions: false },
  { name: 'logout', description: 'Log out from a model provider', hasArgCompletions: false },
  { name: 'compact', description: 'Manually compact the conversation context', hasArgCompletions: false },
];

export function getConversationCommands(session: BorrowedAgentSession): Array<CommandInfo> {
  const native = nativeSessionView(session);
  const commands: Array<CommandInfo> = [];
  const extensions = native.extensionRunner?.getRegisteredCommands?.() ?? [];
  const handlers = new Set([...BUILTIN_COMMANDS, ...extensions].map(({ name }) => name));
  for (const skill of native.resourceLoader?.getSkills?.()?.skills ?? []) {
    const name = `skill:${skill.name}`;
    if (!handlers.has(name)) {
      commands.push({ name, description: skill.description ?? '', hasArgCompletions: false, source: 'skill' });
    }
  }
  for (const template of native.promptTemplates ?? []) {
    if (!handlers.has(template.name)) {
      commands.push({ name: template.name, description: template.description ?? '', hasArgCompletions: false, source: 'prompt' });
    }
  }
  for (const command of extensions) {
    commands.push({ name: command.name, description: command.description ?? '', hasArgCompletions: typeof command.getArgumentCompletions === 'function' });
  }
  return [...commands, ...BUILTIN_COMMANDS];
}

export function createConversationCapabilities(session: BorrowedAgentSession, getGitBranch?: () => string | null): ConversationSurfaceCapabilities {
  const native = nativeSessionView(session);
  return {
    resolveModel: async (provider, modelId) => {
      const models = await native.modelRuntime?.getAvailable?.();
      return (models ?? []).find((candidate) => candidate.provider === provider && candidate.id === modelId);
    },
    getSettings: () => {
      const settings: ReturnType<ConversationSurfaceCapabilities['getSettings']> = {
        availableThinkingLevels: typeof native.getAvailableThinkingLevels === 'function' ? [...native.getAvailableThinkingLevels()] : [],
        autoCompactionEnabled: Boolean(native.autoCompactionEnabled),
      };
      if (typeof native.sessionName === 'string') {
        settings.conversationName = native.sessionName;
      }
      return settings;
    },
    getCommands: async () => getConversationCommands(session),
    completeArgs: async (commandName, prefix) => {
      const items = await native.extensionRunner?.getCommand?.(commandName)?.getArgumentCompletions?.(prefix);
      return items ?? [];
    },
    completeFileRefs: async (prefix) => {
      const cwd = native.sessionManager.getCwd?.() ?? process.cwd();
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
        console.error('[ConversationSurface] user_bash extension handler failed:', error);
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

function getCapability(options: ConversationSurfaceOptions): ConversationSurfaceCapabilities {
  return options.capabilities ?? createConversationCapabilities(options.session, options.getGitBranch);
}

function allowedOperation(options: ConversationSurfaceOptions, capabilities: ConversationSurfaceCapabilities, operation: string): boolean {
  return options.kind === 'root' || capabilities.operations?.includes(operation) === true;
}

function stateFor(session: BorrowedAgentSession, capabilities: ConversationSurfaceCapabilities, navigation?: { inProgress: boolean; summarizing: boolean }): ConversationState {
  const native = nativeSessionView(session);
  const settings = capabilities.getSettings();
  const model = mapModel(session.model);
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const available = typeof native.getAvailableThinkingLevels === 'function' ? native.getAvailableThinkingLevels() : settings.availableThinkingLevels;
  return {
    harnessId: NATIVE_HARNESS_ID,
    harnessLabel: 'Pi',
    features: NATIVE_CONVERSATION_FEATURES,
    model,
    thinkingLevel: String(session.thinkingLevel ?? ''),
    availableThinkingLevels: [...(available ?? [])],
    isStreaming: Boolean(session.isStreaming),
    isCompacting: Boolean(session.isCompacting),
    isNavigatingTree: navigation?.inProgress ?? false,
    treeNavigationSummarizing: navigation?.summarizing ?? false,
    sessionFile: session.sessionFile,
    conversationId: session.sessionId,
    cwd: session.sessionManager.getCwd(),
    ...(typeof native.sessionName === 'string' ? { conversationName: native.sessionName } : settings.conversationName ? { conversationName: settings.conversationName } : {}),
    autoCompactionEnabled: Boolean(native.autoCompactionEnabled ?? settings.autoCompactionEnabled),
    messageCount: messages.length,
  };
}

function getAvailableThinkingLevels(session: BorrowedAgentSession, caps: ConversationSurfaceCapabilities): Array<string> {
  const native = nativeSessionView(session);
  const levels = typeof native.getAvailableThinkingLevels === 'function' ? native.getAvailableThinkingLevels() : caps.getSettings().availableThinkingLevels;
  return isStringArray(levels) ? [...levels] : [];
}

function fullMessagesFor(options: ConversationSurfaceOptions, capabilities: ConversationSurfaceCapabilities, visible?: (customType: string) => boolean): Array<PimoteAgentMessage> {
  const session = options.session;
  const manager = session.sessionManager;
  const native = nativeSessionView(session);
  const customVisible =
    visible ??
    ((customType: string) =>
      capabilities.renderer?.visible !== false && (native.extensionRunner?.getEntryRenderer ? Boolean(native.extensionRunner.getEntryRenderer(customType)) : false));
  const rawContextEntries = manager?.buildContextEntries?.();
  if (Array.isArray(rawContextEntries)) {
    const entries = options.kind === 'root' ? projectChatEntries(rawContextEntries, manager.getBranch?.() ?? rawContextEntries) : rawContextEntries;
    return mapContextEntries(entries, customVisible);
  }
  return Array.isArray(session.messages) ? session.messages.filter(isAgentMessage).map(mapAgentMessage) : [];
}

function nativeBranchEntryIds(session: BorrowedAgentSession): Array<string> | undefined {
  const manager = session.sessionManager;
  const entries = manager?.getBranch?.();
  return Array.isArray(entries)
    ? entries.flatMap((entry: unknown) => {
        if (typeof entry !== 'object' || entry === null || !('id' in entry) || typeof entry.id !== 'string') {
          return [];
        }
        return [entry.id];
      })
    : undefined;
}

/** Arguments of a tool call in the native transcript or the streaming message. */
function nativeToolCallArgs(session: BorrowedAgentSession, toolCallId: string): SubagentJsonObject | undefined {
  const messages = session.messages;
  for (let index = (messages?.length ?? 0) - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'assistant') {
      const call = message.content.find((block) => block.type === 'toolCall' && block.id === toolCallId);
      return call?.type === 'toolCall' ? call.arguments : undefined;
    }
  }
  return undefined;
}

function codemodeEntryId(session: BorrowedAgentSession, toolCallId: string): string | undefined {
  const branch = session.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      return entry.message.content.some((block) => block.type === 'toolCall' && block.id === toolCallId && block.name === 'codemode') ? entry.id : undefined;
    }
  }
  return undefined;
}

function snapshotStateFor(
  options: ConversationSurfaceOptions,
  capabilities: ConversationSurfaceCapabilities,
  cursor: number,
  replayId: string,
  annotator: PresentationAnnotator | undefined,
  navigation?: { inProgress: boolean; summarizing: boolean },
): Omit<ConversationSurfaceSnapshot, 'messages' | 'branchEntryIds'> {
  const session = options.session;
  const pending = session.state?.pendingToolCalls;
  const pendingToolCallIds = pending ? [...pending] : [];
  const partial = mapStreamingMessage(session.state?.streamingMessage);
  const snapshot: Omit<ConversationSurfaceSnapshot, 'messages' | 'branchEntryIds'> = {
    cursor,
    replayId,
    state: stateFor(session, capabilities, navigation),
    pendingSteeringMessages: [...(session.getSteeringMessages?.({ legacyOnly: options.kind === 'root' }) ?? [])],
  };
  if (partial) {
    snapshot.streamingMessage = annotator ? annotator.annotateStreaming(partial) : partial;
  }
  if (pendingToolCallIds.length > 0) {
    snapshot.runningToolCallIds = pendingToolCallIds;
  }
  return snapshot;
}

export function dispatchPrompt(session: BorrowedAgentSession, text: string, options: PromptOptions, onStarted?: () => void): Promise<'started' | 'queued' | 'handled'> {
  return new Promise((resolve, reject) => {
    let dispatched = false;
    const prompt = session.prompt(text, {
      ...options,
      preflightResult: (disposition: 'started' | 'queued' | 'handled') => {
        dispatched = true;
        if (disposition === 'started') {
          onStarted?.();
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

export function makeConversationSettingsEvent(
  conversationId: string,
  session: BorrowedAgentSession,
  capabilities = createConversationCapabilities(session),
): ConversationSettingsChangedEvent {
  const state = stateFor(session, capabilities);
  return {
    type: 'conversation_settings_changed',
    conversationId,
    model: state.model,
    thinkingLevel: state.thinkingLevel,
    availableThinkingLevels: state.availableThinkingLevels,
    autoCompactionEnabled: state.autoCompactionEnabled,
  };
}

/** Construct a shared root or borrowed-child conversation surface. */
export function createConversationSurface(options: ConversationSurfaceOptions): ConversationSurface {
  const capabilities = getCapability(options);
  const interaction = options.interaction ?? createConversationInteractionState();
  const ownership = interaction.queueOwnership;
  const navigation = { inProgress: false, summarizing: false };
  interface ChildGitState {
    branch: string | null;
    scope: GitScope;
    version: number;
    cwd?: string;
    pending?: { cwd: string; promise: Promise<boolean> };
  }
  const childGit: ChildGitState = { branch: null, scope: 'unavailable', version: 0 };
  async function refreshChildGit(): Promise<boolean> {
    const cwd = options.session.sessionManager.getCwd();
    const pending = childGit.pending;
    if (pending?.cwd === cwd) {
      return pending.promise;
    }
    const version = ++childGit.version;
    if (childGit.cwd !== cwd) {
      childGit.cwd = cwd;
      childGit.branch = null;
      childGit.scope = 'unavailable';
    }
    const promise = (async () => {
      const [branch, scope] = await Promise.all([getGitBranch(cwd), getGitScope(cwd)]);
      if (version !== childGit.version || cwd !== options.session.sessionManager.getCwd()) {
        return false;
      }
      childGit.branch = branch;
      childGit.scope = scope;
      return true;
    })();
    childGit.pending = { cwd, promise };
    try {
      return await promise;
    } finally {
      if (childGit.pending?.promise === promise) {
        childGit.pending = undefined;
      }
    }
  }
  function currentMeta(): ConversationMeta {
    return options.kind === 'child'
      ? makeConversationMeta(options.session, childGit.branch, childGit.scope)
      : makeConversationMeta(options.session, capabilities.getGitBranch(), options.getGitScope?.());
  }
  let lastSettings: string | undefined;
  const customEntryVisible = (customType: string): boolean => {
    if (
      customType === CHAT_POST ||
      customType === CHAT_POST_HANDLED ||
      customType === CHAT_POST_REWOUND ||
      customType === CHAT_SHARED ||
      capabilities.renderer?.visible === false
    ) {
      return false;
    }
    const runner = nativeSessionView(options.session).extensionRunner;
    return runner?.getEntryRenderer ? Boolean(runner.getEntryRenderer(customType)) : false;
  };
  const eventBuffer =
    options.eventBuffer ??
    new EventBuffer(
      options.bufferCapacity ?? SURFACE_BUFFER_CAPACITY,
      customEntryVisible,
      options.baseCursor ?? 0,
      () => {
        const manager = options.session.sessionManager;
        const branch = manager?.getBranch?.();
        if (!Array.isArray(branch)) {
          return [];
        }
        const context = manager?.buildContextEntries?.();
        const rawEntries = Array.isArray(context) ? context : branch;
        const entries = options.kind === 'root' ? projectChatEntries(rawEntries, branch) : rawEntries;
        return extractMessageEntryIds(entries, customEntryVisible);
      },
      currentMeta,
    );
  const listeners = new Set<(event: PimoteSurfaceEvent) => void>();
  let nativeUnsubscribe: (() => void) | undefined;
  let initialized = false;
  let closed = false;

  const emit = (event: PimoteSurfaceEvent): void => {
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  };

  function admit<T>(action: () => Promise<T>, inputBytes?: number): Promise<T> {
    return interaction.promptAdmission.run(() => {
      assertOpen();
      return action();
    }, inputBytes);
  }

  const native = nativeSessionView(options.session);
  const manager = native.sessionManager;
  const appendCustomEntry = manager?.appendCustomEntry?.bind(manager);
  const recall = native.recallUserMessage?.bind(native);
  const nativeQueueIds = native.getQueuedUserMessageIds?.bind(native);
  // A stopping run is still busy, but new posts belong to the next run.
  let stopping = false;
  const chat =
    options.kind === 'root' && typeof manager?.getBranch === 'function' && appendCustomEntry && recall && nativeQueueIds && native.clearQueuedUserMessages
      ? new ConversationChat({
          connectedUsers: options.connectedUsers ?? (() => []),
          hasGuests: () => chatPresence?.hasGuests ?? false,
          rotationDispatch: options.rotationDispatch,
          doneRevision: options.doneRevision,
          rotationPending: options.rotationPending,
          busy: () => Boolean(native.isStreaming || native.isCompacting || navigation.inProgress),
          streaming: () => Boolean(native.isStreaming && !stopping),
          admit,
          readBranch: () => manager.getBranch(),
          savePost: (post) => appendCustomEntry(CHAT_POST, post, { persist: true }),
          markHandled: (id) => {
            appendCustomEntry(CHAT_POST_HANDLED, id, { persist: true });
          },
          start: (starter, nextTurnMessages, onStarted) => {
            const prompt: PromptOptions = { images: starter.images, submission: starter.submission, nextTurnMessages };
            if (starter.author) {
              prompt.expandPromptTemplates = false;
              prompt.source = 'extension';
            }
            const text = !starter.author && starter.message.trimStart().startsWith('/') ? starter.message.trimStart() : starter.message;
            return dispatchPrompt(native, text, prompt, onStarted);
          },
          nextTurnMessage: (post) => {
            const text = post.message.trimStart();
            if (!post.author && post.delivery !== 'nextTurn' && text.startsWith('/')) {
              const name = text.slice(1).split(/\s+/, 1)[0];
              const command = getConversationCommands(native).find((entry) => entry.name === name);
              if (command?.source === 'prompt' || command?.source === 'skill') {
                return userMessageForPost({ ...post, message: native.expandPromptText?.(text) ?? post.message });
              }
            }
            return userMessageForPost(post);
          },
          queue: (post, delivery) =>
            delivery === 'steer'
              ? native.steer(post.message, post.images, { submission: post.submission })
              : native.followUp(post.message, post.images, { submission: post.submission }),
          nativeQueueIds,
          recall,
          publishChat: (snapshot) => eventBuffer.publishConversationChat(options.conversationId, snapshot, emit),
          publishMessage: (message, clientMessageId) => eventBuffer.publishChatMessage(options.conversationId, message, clientMessageId, emit),
        })
      : undefined;

  const chatPresence: ConversationChatPresence | undefined =
    chat && native.setUserMessageAuthors && appendCustomEntry
      ? new ConversationChatPresence(manager.getEntries(), native.messages, (mode) => appendCustomEntry(CHAT_SHARED, mode), native.setUserMessageAuthors.bind(native))
      : undefined;
  function refreshChatPresence(): void {
    if (chat) {
      chatPresence?.refresh(chat.snapshot().participants);
      chat.publishSnapshot();
    }
  }
  refreshChatPresence();

  async function appendContext(message: string, author: ConversationMember, requestId: string, wake = false): Promise<void> {
    if (!chat || author.kind === 'coding') {
      throw new Error('Only human and guest posts can be added to a root chat');
    }
    await admit(async () => {
      if (wake) {
        await options.onBeforePrompt?.();
        assertOpen();
      }
      await chat.submit(
        { type: 'submit_chat_message', delivery: wake ? 'followUp' : 'nextTurn', message },
        { username: author.kind === 'human' ? author.id : author.handle, author, requestId },
        assertOpen,
      );
    }, Buffer.byteLength(message));
  }

  const codemode = new CodemodeCalls(
    (toolCallId) => codemodeEntryId(options.session, toolCallId),
    (toolCallId) => options.session.state?.pendingToolCalls?.has(toolCallId) === true && codemodeEntryId(options.session, toolCallId) !== undefined,
    (parentToolCallId, call) => eventBuffer.publishCodemodeCall(options.conversationId, parentToolCallId, call, emit),
  );

  const createAnnotator = (presenters: SubagentPresenters | undefined): PresentationAnnotator | undefined =>
    presenters
      ? createPresentationAnnotator({
          presenters,
          ownerPath: options.path ?? [],
          conversationId: () => options.session.sessionId,
          runningToolCallIds: () => [...(options.session.state?.pendingToolCalls ?? [])],
          isStreaming: () => Boolean(options.session.isStreaming),
          toolCallArgs: (toolCallId) => nativeToolCallArgs(options.session, toolCallId),
          emit: (update, current) => {
            if (!codemode.applyPresentation(update.toolCallId, current)) {
              emit({ ...update, type: 'presentation_update', conversationId: options.conversationId, timestamp: new Date().toISOString() });
            }
          },
        })
      : undefined;
  let annotator = createAnnotator(options.presenters);
  const history = () =>
    createTranscriptHistory(
      {
        getBranch: (leaf) => manager.getBranch(leaf),
        getLeafId: () => manager.getLeafId(),
        getEntry: (id) => manager.getEntry?.(id),
      },
      customEntryVisible,
      annotator?.annotateMessages.bind(annotator),
    );

  type MessageEnd = Extract<IncomingSdkEvent, { type: 'message_end' }>;
  let pendingMessageEnd: MessageEnd | undefined;
  const metaUpdate = { pending: false };

  const scheduleMetaUpdate = (): void => {
    if (metaUpdate.pending) {
      return;
    }
    metaUpdate.pending = true;
    // Pi persists message usage after notifying its subscribers. Publish one snapshot for the batch.
    void Promise.resolve()
      .then(async () => {
        if (!metaUpdate.pending || closed) {
          return;
        }
        metaUpdate.pending = false;
        if (options.kind === 'child' && !(await refreshChildGit())) {
          return;
        }
        if (!closed) {
          eventBuffer.publishConversationMeta(options.conversationId, emit);
        }
      })
      .catch((error: unknown) => console.error('[ConversationSurface] Could not publish conversation metadata:', error));
  };

  const annotateEvent = (event: PimoteConversationEvent, source: IncomingSdkEvent): PimoteConversationEvent => {
    if (event.type === 'agent_end' && manager?.getLeafId) {
      return { ...event, leafId: manager.getLeafId() };
    }
    if (event.type === 'message_end' && source.type === 'message_end') {
      const entry = manager?.getLeafEntry?.();
      if (
        (entry?.type === 'message' && entry.message === source.message) ||
        (entry?.type === 'custom_message' && source.message.role === 'custom' && entry.content === source.message.content)
      ) {
        event = { ...event, message: { ...event.message, entryId: entry.id } };
        if (
          options.onCodingReply &&
          source.message.role === 'assistant' &&
          source.message.stopReason === 'stop' &&
          !source.message.content.some((block) => block.type === 'toolCall')
        ) {
          const text = contentText(source.message.content);
          if (text.trim()) {
            void Promise.resolve()
              .then(() => options.onCodingReply?.(text, entry.id))
              .catch((error: unknown) => console.error('[ConversationSurface] Could not route assistant reply:', error));
          }
        }
      }
    }
    if (!annotator) {
      return event;
    }
    if (event.type === 'message_end' && event.message.role === 'toolResult') {
      const toolCallPresentation = annotator.commitToolResult(event.message);
      return toolCallPresentation === undefined ? event : { ...event, toolCallPresentation };
    }
    if (event.type === 'message_end') {
      return { ...event, message: annotator.commitMessage(event.message) };
    }
    if (event.type === 'custom_entry') {
      return { ...event, message: annotator.commitMessage(event.message) };
    }
    return event;
  };

  function syncQueue(input: Extract<IncomingSdkEvent, { type: 'queue_update' }>) {
    const legacy = chat
      ? {
          ...input,
          steering: native.getSteeringMessages?.({ legacyOnly: true }) ?? input.steering,
          followUp: native.getFollowUpMessages?.({ legacyOnly: true }) ?? input.followUp,
        }
      : input;
    for (const kind of QUEUE_KINDS) {
      ownership.syncFromPi(kind, legacy[kind]);
    }
    chat?.refreshQueue(input.steering.length + input.followUp.length);
    return legacy;
  }

  const mapAndReceive = (input: IncomingSdkEvent): void => {
    if (closed) {
      return;
    }
    const sdkEvent = input.type === 'queue_update' ? syncQueue(input) : input;
    if (sdkEvent.type === 'queued_user_message_taken') {
      chat?.refreshQueue();
      return;
    }
    if (sdkEvent.type === 'message_persisted') {
      chat?.persistMessage(sdkEvent.entryId, sdkEvent.message, sdkEvent.submission);
      return;
    }
    if (sdkEvent.type === 'agent_settled') {
      ownership.clearIntents();
      chat?.settle();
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
    if (sdkEvent.type === 'turn_end' || sdkEvent.type === 'compaction_end') {
      metaUpdate.pending = false;
    }
    if (sdkEvent.type === 'compaction_end' || sdkEvent.type === 'tree_navigation_end') {
      chat?.schedule();
    }
    if (!codemode.capture(sdkEvent)) {
      eventBuffer.onEvent(
        sdkEvent,
        options.conversationId,
        emit,
        () => options.session.messages.at(-1),
        (event) => annotateEvent(event, sdkEvent),
      );
    }
    annotator?.observe(sdkEvent);
    if (sdkEvent.type === 'compaction_end' && !sdkEvent.aborted && !sdkEvent.willRetry && !sdkEvent.errorMessage) {
      options.onCompaction?.();
    }
  };

  function flushMessageEnd(event: MessageEnd | undefined) {
    if (!event || pendingMessageEnd !== event) {
      return;
    }
    pendingMessageEnd = undefined;
    mapAndReceive(event);
  }

  const ensureSubscription = (): void => {
    if (nativeUnsubscribe || closed) {
      return;
    }
    nativeUnsubscribe = options.session.subscribe((event) => {
      flushMessageEnd(pendingMessageEnd);
      if (event.type === 'entry_appended' && event.entry.type === 'usage') {
        scheduleMetaUpdate();
        return;
      }
      if (chat && (event.type === 'message_start' || event.type === 'message_end') && event.submission) {
        if (event.type === 'message_end') {
          chatPresence?.recordSubmission(event.submission.id, chat.sharedAtSubmission(event.submission.id));
        }
        return;
      }
      // Pi appends the message synchronously after notifying its listeners.
      if (event.type === 'message_end' && manager?.getLeafEntry && ['user', 'assistant', 'toolResult', 'system', 'custom'].includes(event.message.role)) {
        pendingMessageEnd = event;
        void Promise.resolve()
          .then(() => flushMessageEnd(event))
          .catch((error: unknown) => console.error('[ConversationSurface] Could not publish finalized message:', error));
      } else {
        mapAndReceive(event);
      }
      if (
        (event.type === 'message_end' && (event.message.role === 'assistant' || event.message.role === 'toolResult') && event.message.usage) ||
        (options.kind === 'child' && event.type === 'turn_end')
      ) {
        scheduleMetaUpdate();
      }
    });
  };

  const snapshotState = () => {
    annotator?.flush();
    const snapshot = snapshotStateFor(options, capabilities, eventBuffer.currentCursor, eventBuffer.replayId, annotator, navigation);
    if (chat) {
      snapshot.chat = chat.snapshot();
    }
    return snapshot;
  };

  const transcriptSync = (attachment?: TranscriptAttachment): TranscriptSyncEvent => {
    assertOpen();
    const state = snapshotState();
    const window = attachment?.initial && history().window(attachment.initial);
    const codemodeExecutions = codemode.runningSnapshot();
    return { ...state, type: 'transcript_sync', conversationId: options.conversationId, leafId: manager.getLeafId(), window, codemodeExecutions };
  };

  const currentSnapshot = (): ConversationSurfaceSnapshot => {
    const snapshot = { ...snapshotState(), branchEntryIds: nativeBranchEntryIds(options.session), messages: readMessages() };
    const codemodeExecutions = codemode.snapshot(snapshot.messages);
    return codemodeExecutions.length > 0 ? { ...snapshot, codemodeExecutions } : snapshot;
  };

  const readMessages = (): Array<PimoteAgentMessage> => {
    const messages = fullMessagesFor(options, capabilities, customEntryVisible);
    return annotator ? annotator.annotateMessages(messages) : messages;
  };

  const sendDrafts = (clientId: string, drafts: QueueTexts): boolean =>
    options.sendToClient?.(clientId, { type: 'queued_drafts_restored', conversationId: options.conversationId, ...drafts }) === true;

  const restoreQueuedDrafts = (clientId: string): void => ownership.deliverDrafts(clientId, (drafts) => sendDrafts(clientId, drafts));

  const drainQueues = (clientId: string, abort = false): QueueTexts => {
    const owners = ownership.snapshot();
    if (abort) {
      options.beforeAbort?.();
    }
    const queueOptions = chat && !abort ? { preserveSubmissions: true } : undefined;
    const drained = ownership.discard(() => native.clearQueuedUserMessages?.(queueOptions) ?? options.session.clearQueue(queueOptions));
    const drafts = attributeDrained(owners, drained, clientId, (id) => chat?.queuedDraft(id));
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
    if (native.dequeueSteeringMessage) {
      const removed = native.dequeueSteeringMessage(message);
      return { steering: removed === undefined ? [] : [removed], followUp: [] };
    }
    const drained = session.clearQueue();
    const removedIndex = drained.steering.lastIndexOf(message);
    const steering = removedIndex === -1 ? [] : [drained.steering[removedIndex]];
    const rest = removedIndex === -1 ? drained.steering : drained.steering.filter((_, index) => index !== removedIndex);
    for (const text of rest) {
      void session.prompt(text, { streamingBehavior: 'steer' }).catch((error: unknown) => console.error('[ConversationSurface] steering requeue failed:', error));
    }
    for (const text of drained.followUp) {
      void session.prompt(text, { streamingBehavior: 'followUp' }).catch((error: unknown) => console.error('[ConversationSurface] follow-up requeue failed:', error));
    }
    return { steering, followUp: [] };
  };

  const refreshSettings = (): void => {
    const event = makeConversationSettingsEvent(options.conversationId, options.session, capabilities);
    const encoded = JSON.stringify(event);
    if (encoded === lastSettings) {
      return;
    }
    lastSettings = encoded;
    emit(event);
  };

  function assertOpen(): void {
    if (closed) {
      throw new Error('conversation surface is closed');
    }
  }

  function receiveConversationMessage(sender: ConversationMessageDetails, message: string, signal?: AbortSignal): Promise<'started' | 'queued'> {
    const header = conversationMessageHeader(sender.conversationId, sender.conversationName);
    const bytes = promptInputBytes({ type: 'steer', message: header + message });
    return admit(async () => {
      signal?.throwIfAborted();
      if (options.kind !== 'root' || !native.sendCustomMessage) {
        throw new Error('Only root conversations can receive messages.');
      }
      const content: Array<TextContent> = [
        { type: 'text', text: header },
        { type: 'text', text: message },
      ];
      const input = { customType: CONVERSATION_MESSAGE_TYPE, display: true, details: sender, content };
      const delivery = { triggerTurn: true, deliverAs: 'steer' as const };
      if (native.isStreaming) {
        const agent = native.agent;
        if (signal && agent) {
          // Keep the exact queue entry so a superseded update can be withdrawn until Pi takes it.
          const entry: AgentMessage = { ...input, role: 'custom', timestamp: Date.now() };
          agent.steer(entry);
          signal.addEventListener('abort', () => agent.removeQueuedMessage(entry), { once: true });
        } else {
          await native.sendCustomMessage(input, delivery);
        }
        return 'queued';
      }
      // Pi's custom send resolves at settlement, not at admission like a prompt's preflight.
      let unsubscribe: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        unsubscribe = native.subscribe((event) => {
          if (event.type === 'agent_start') {
            resolve();
          }
        });
      });
      try {
        await Promise.race([started, native.sendCustomMessage(input, delivery)]);
        return 'started';
      } finally {
        unsubscribe?.();
      }
    }, bytes);
  }

  const dispatch = async (command: ConversationSurfaceCommand, caller?: ConversationSurfaceCallerContext): Promise<ConversationSurfaceCommandResult> => {
    assertOpen();
    const session = options.session;
    const native = nativeSessionView(session);
    const type = (command as { type: string }).type;
    if (ROOT_LIFECYCLE_COMMANDS.has(type)) {
      throw new Error(`${type} is not available on a conversation surface`);
    }

    const ensure = (operation: string) => {
      if (!allowedOperation(options, capabilities, operation)) {
        throw new Error(`${operation} is not available on this child surface`);
      }
    };

    const abortBash = async () => {
      ensure('abort_bash');
      const bash = interaction.bashAdmission;
      bash?.controller.abort();
      await (capabilities.nativeBash?.abort ? capabilities.nativeBash.abort() : session.abortBash());
      if (caller?.archiving) {
        // The original dispatch reports the result. Wait for its transcript write before closing.
        await bash?.execution.catch(() => undefined);
      }
    };

    const compact = async (instructions?: string) => {
      ensure('compact');
      if (interaction.manualCompaction) {
        throw new Error('Compaction already in progress');
      }
      interaction.manualCompaction = { username: caller?.username };
      try {
        return { result: await session.compact(instructions) };
      } finally {
        interaction.manualCompaction = undefined;
      }
    };

    const participation = caller?.isAttached?.() === false ? undefined : caller?.recap;
    const dispatchDirectPrompt = async (
      input: { message: string; images?: Array<string>; clientMessageId?: string; delivery: 'steer' | 'followUp' },
      bytes: number,
      operation?: 'prompt' | 'steer' | 'follow_up',
    ): Promise<ConversationSurfaceCommandResult> => {
      const slash = commandToken(input.message);
      const ensurePrompt = () => ensure(operation ?? (slash || !native.isStreaming ? 'prompt' : input.delivery === 'steer' ? 'steer' : 'follow_up'));
      const assertCurrentView = () => {
        if (operation === undefined) {
          assertAttached();
        }
      };
      ensurePrompt();
      assertCurrentView();
      if (options.kind === 'child' && slash && !SAFE_CHILD_COMMANDS.has(slash)) {
        throw new Error(`slash command /${slash} is not available on a child surface`);
      }
      if (slash === 'tree') {
        ensure('tree');
        return getTree();
      }
      if (slash === 'compact') {
        return compact(input.message.trim().slice('/compact'.length).trim() || undefined);
      }
      const send = async (images: PromptOptions['images']) => {
        const sender = options.kind === 'root' ? caller?.username : undefined;
        const queueKind = input.delivery === 'steer' ? 'steering' : 'followUp';
        const extension = slash && native.extensionRunner?.getCommand?.(slash);
        const intent = !extension && caller?.clientId ? ownership.intend(queueKind, caller.clientId, input.message) : undefined;
        const context = slash ? undefined : chat?.contextForDirectPrompt();
        let queued = false;
        try {
          const outcome = await dispatchPrompt(session, input.message, { images, streamingBehavior: input.delivery, nextTurnMessages: context?.map(userMessageForPost) }, () => {
            if (chat) {
              chat.registerStartingPosts(context ?? [], sender);
            } else if (sender && !closed) {
              options.rotationDispatch?.([sender]);
            }
            if (!slash && input.clientMessageId !== undefined) {
              eventBuffer.expectPromptEcho(input.clientMessageId);
            }
          });
          queued = outcome === 'queued';
          if (queued && sender && !closed) {
            options.rotationDispatch?.([sender]);
          }
          return outcome;
        } finally {
          if (intent && !queued) {
            ownership.cancel(intent);
          }
        }
      };
      if (slash) {
        // Extension commands can wait on a dialog after the caller receives its response.
        const release = interaction.promptAdmission.reserve(bytes);
        try {
          const images = await resolveImageInputs(input.images);
          assertOpen();
          assertCurrentView();
          void send(images)
            .catch((error: unknown) => console.error('[ConversationSurface] command failed:', error))
            .finally(release);
          return undefined;
        } catch (error) {
          release();
          throw error;
        }
      }
      return admit(async () => {
        const images = await resolveImageInputs(input.images);
        await options.onBeforePrompt?.();
        assertOpen();
        assertCurrentView();
        ensurePrompt();
        const before = participation ? session.sessionManager.getLeafId() : null;
        const outcome = await send(images);
        if (participation) {
          const branch = outcome === 'started' ? session.sessionManager.getBranch() : [];
          const after = before ? branch.findIndex((entry) => entry.id === before) + 1 : 0;
          const entryId = branch.slice(after).find((entry) => entry.type === 'message' && entry.message.role === 'user')?.id ?? before;
          if (entryId) {
            await participation.participate(session, entryId);
          }
        }
        return { outcome };
      }, bytes);
    };

    function assertAttached(): void {
      if (caller?.isAttached?.() === false) {
        throw new Error('Open the conversation before using its chat');
      }
    }

    if (command.type === 'get_recap_anchor' || command.type === 'request_recap' || command.type === 'mark_caught_up') {
      assertAttached();
      ensure('tree');
      if (!caller?.recap) {
        throw new Error('Recap is unavailable');
      }
      return caller.recap.dispatch(session, command);
    }

    if (command.type === 'submit_chat_message') {
      assertAttached();
      if (chat && caller?.username) {
        chat.setTyping(caller.username, false);
      }
      const bytes = promptInputBytes(command, caller?.promptWireBytes);
      const text = command.message.trimStart();
      const slash = commandToken(text);
      const extension = slash && native.extensionRunner?.getCommand?.(text.slice(1).split(' ', 1)[0]);
      if (!chat || (command.delivery !== 'nextTurn' && (slash === 'tree' || slash === 'compact' || extension))) {
        if (command.delivery === 'nextTurn') {
          throw new Error('Posting for the next run requires a root chat');
        }
        return dispatchDirectPrompt({ ...command, message: slash ? text : command.message, delivery: command.delivery }, bytes);
      }
      const username = caller?.username;
      if (!username) {
        throw new Error('Conversation chat requires a named caller');
      }
      return admit(async () => {
        assertAttached();
        const before = participation ? session.sessionManager.getLeafId() : null;
        if (command.delivery !== 'nextTurn') {
          await options.onBeforePrompt?.();
          assertOpen();
        }
        const sender = { username, clientId: caller?.clientId, author: caller?.chatAuthor, requestId: caller?.chatRequestId };
        const entryId = (await chat.submit(command, sender, assertAttached)) ?? before;
        if (participation && entryId) {
          await participation.participate(session, entryId);
        }
        return undefined;
      }, bytes);
    }

    if (command.type === 'recall_chat_message' || command.type === 'set_chat_hold' || command.type === 'set_chat_typing' || command.type === 'run_chat_now') {
      const username = caller?.username;
      if (!chat || !username) {
        throw new Error('Conversation chat requires a root surface and a named caller');
      }
      assertAttached();
      switch (command.type) {
        case 'recall_chat_message':
          chat.recall(command.submissionId, username);
          return undefined;
        case 'set_chat_hold':
          chat.hold(command.held, username);
          return undefined;
        case 'set_chat_typing':
          chat.setTyping(username, command.typing);
          return undefined;
        case 'run_chat_now':
          await chat.requestRunNow(assertAttached);
          return undefined;
      }
    }

    if (command.type === 'prompt' || command.type === 'steer' || command.type === 'follow_up') {
      const delivery = command.type === 'follow_up' || (command.type === 'prompt' && command.streamingBehavior === 'blocking') ? 'followUp' : 'steer';
      return dispatchDirectPrompt({ ...command, delivery }, promptInputBytes(command, caller?.promptWireBytes), command.type);
    }

    switch (command.type) {
      case 'dequeue_steering': {
        ensure('steer');
        const { message } = command;
        return message === undefined ? drainQueues(caller?.clientId ?? '') : ownership.discard(() => dequeueSteeringMessage(message));
      }
      case 'abort': {
        ensure('stop');
        if (options.kind === 'child' && !options.stop) {
          throw new Error('child Stop is not available without owner control');
        }
        const drafts = drainQueues(caller?.clientId ?? '', true);
        let watchdog: ReturnType<typeof setTimeout> | undefined;
        try {
          stopping = true;
          const stop = options.stop
            ? options.stop({ path: options.path ?? [], incarnation: options.incarnation ?? '', expectedConversationId: session.sessionId })
            : (native.abort?.() ?? Promise.reject(new Error('Stop is not available on this surface')));
          const stopShell = caller?.archiving && (interaction.bashAdmission || session.isBashRunning);
          await Promise.race([
            stopShell ? Promise.all([stop, abortBash()]) : stop,
            new Promise<never>((_, reject) => {
              watchdog = setTimeout(() => reject(new Error('abort_timeout')), 30_000);
            }),
          ]);
          return drafts;
        } catch (error) {
          throw new ConversationAbortError(error, drafts);
        } finally {
          stopping = false;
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
        const nativeBash = capabilities.nativeBash;
        const execute = nativeBash?.execute?.bind(nativeBash) ?? capabilities.executeBash?.bind(undefined);
        if (!execute) {
          throw new Error('Bash execution is unavailable');
        }
        const controller = new AbortController();
        const execution = execute(command.command, { id: command.id, excludeFromContext: command.excludeFromContext, signal: controller.signal });
        interaction.bashAdmission = { controller, execution };
        try {
          return { result: await execution };
        } finally {
          if (interaction.bashAdmission?.controller === controller) {
            interaction.bashAdmission = undefined;
          }
        }
      }
      case 'abort_bash':
        await abortBash();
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
        const runtime = native.modelRuntime;
        if (command.catalog === 'refresh' && runtime?.refresh) {
          await refreshModelCatalogs(runtime);
        }
        const models = command.catalog && runtime?.getAvailableSnapshot ? runtime.getAvailableSnapshot() : ((await runtime?.getAvailable?.()) ?? []);
        return { models: models.map(mapModel).filter((model): model is NonNullable<typeof model> => model !== null) };
      }
      case 'set_thinking_level': {
        ensure('set_thinking_level');
        if (!isThinkingLevel(command.level)) {
          throw new Error(`Invalid thinking level: ${command.level}`);
        }
        session.setThinkingLevel(command.level);
        return { level: session.thinkingLevel };
      }
      case 'cycle_thinking_level': {
        ensure('cycle_thinking_level');
        return { level: session.cycleThinkingLevel() };
      }
      case 'compact':
        return compact(command.customInstructions);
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
      case 'get_conversation_stats':
        ensure('meta');
        return { stats: session.getSessionStats() };
      case 'get_conversation_meta':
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
          if (!result.cancelled) {
            if (chat && result.editorText !== undefined) {
              // Pi rewinds to the user entry's parent, leaving its earlier chat post behind.
              const target = session.sessionManager.getBranch(command.targetId).at(-1);
              const id = target?.type === 'message' && target.message.role === 'user' ? target.submission?.id : undefined;
              if (id && stagedChatPosts(session.sessionManager.getBranch()).some((post) => post.submission.id === id)) {
                appendCustomEntry?.(CHAT_POST_REWOUND, id, { persist: true });
              }
            }
            chat?.resetBranch();
          }
          if (result.summaryEntry?.usage) {
            scheduleMetaUpdate();
          }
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
      case 'set_conversation_name':
        throw new Error('set_conversation_name is not available on a conversation surface');
      default:
        throw new Error(`${type} is not available on a conversation surface`);
    }
  };

  const getState = async (): Promise<ConversationState> => stateFor(options.session, capabilities, navigation);

  const getMeta = async (): Promise<ConversationMeta> => {
    if (options.kind === 'child' && !(await refreshChildGit())) {
      return makeConversationMeta(options.session, null, 'unavailable');
    }
    return currentMeta();
  };

  const getTree = (): GetTreeResponseData => {
    const manager = options.session.sessionManager;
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
      ...(allowedOperation(options, capabilities, 'tree') ? [{ name: 'tree', description: 'Navigate conversation history', hasArgCompletions: false }] : []),
      ...(allowedOperation(options, capabilities, 'compact') ? [{ name: 'compact', description: 'Manually compact the conversation context', hasArgCompletions: false }] : []),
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

  const invalidateReplay = (): void => {
    if (closed) {
      throw new Error('conversation surface is closed');
    }
    eventBuffer.invalidateReplay();
    codemode.forgetUnanchored();
  };

  const refreshSnapshot = (): ConversationSurfaceSnapshot => {
    invalidateReplay();
    return currentSnapshot();
  };

  const ensureInitialized = async (): Promise<void> => {
    if (closed) {
      throw new Error('conversation surface is closed');
    }
    if (!initialized) {
      ensureSubscription();
      if (options.session.getSteeringMessages) {
        ownership.syncFromPi('steering', options.session.getSteeringMessages({ legacyOnly: chat !== undefined }));
      }
      const followUp = nativeSessionView(options.session).getFollowUpMessages;
      if (followUp) {
        ownership.syncFromPi('followUp', followUp.call(options.session, { legacyOnly: chat !== undefined }));
      }
      initialized = true;
    }
  };

  const initialize = async (): Promise<ConversationSurfaceSnapshot> => {
    await ensureInitialized();
    return currentSnapshot();
  };

  const sync = (after?: number, replayId?: string, attachment?: TranscriptAttachment): ConversationSurfaceSync => {
    if (closed || !initialized) {
      throw new Error('conversation surface is not initialized');
    }
    chat?.publishSnapshot();
    const state = stateFor(options.session, capabilities, navigation);
    // Presentation updates carry no cursor. While they can still arrive, a
    // replay at any cursor, even the current one, can miss them.
    const ephemeral = state.isStreaming || annotator?.hasCallsInFlight() === true;
    const reader = attachment && history();
    const events = after === undefined || ephemeral ? null : eventBuffer.replayFor(after, replayId, reader ? (event) => transcriptEvent(event, reader) : undefined);
    if (attachment) {
      const transcript = transcriptSync(attachment);
      return { cursor: transcript.cursor, replayId: transcript.replayId, state: transcript.state, transcript, events: events ?? undefined };
    }
    if (events === null) {
      const snapshot = currentSnapshot();
      return { cursor: snapshot.cursor, replayId: snapshot.replayId, state: snapshot.state, snapshot };
    }
    return { cursor: eventBuffer.currentCursor, replayId: eventBuffer.replayId, state, events };
  };

  return {
    conversationId: options.conversationId,
    kind: options.kind,
    get currentCursor() {
      return eventBuffer.currentCursor;
    },
    get replayId() {
      return eventBuffer.replayId;
    },
    get history() {
      return history();
    },
    transcriptSync,
    snapshot: currentSnapshot,
    ensureInitialized,
    initialize,
    invalidateReplay,
    setPresenters(presenters) {
      annotator?.close();
      annotator = closed ? undefined : createAnnotator(presenters);
      eventBuffer.invalidateReplay();
    },
    refreshSnapshot,
    ensureReplayCursorAtLeast(cursor) {
      return eventBuffer.ensureReplayCursorAtLeast(cursor);
    },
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
      chat?.close();
      nativeUnsubscribe?.();
      nativeUnsubscribe = undefined;
      annotator?.close();
      annotator = undefined;
      listeners.clear();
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
    receiveConversationMessage,
    async dispatch(command, caller) {
      const result = await dispatch(command, caller);
      if (['set_model', 'cycle_model', 'set_thinking_level', 'cycle_thinking_level', 'set_auto_compaction'].includes(command.type)) {
        refreshSettings();
      }
      return result;
    },
    refreshSettings,
    refreshMeta: scheduleMetaUpdate,
    refreshChatPresence,
    setConversationDirectory(directory) {
      chatPresence?.setConversationDirectory(directory);
    },
    recentConversation: () => recentConversation(manager.getBranch()),
    appendContext,
    get hasUncommittedChat() {
      return chat?.blocksReap ?? false;
    },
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
