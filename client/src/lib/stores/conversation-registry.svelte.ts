// ConversationRegistry — Svelte 5 runes-based conversation state manager
//
// This class MUST live in a .svelte.ts file so the Svelte compiler can
// transform $state() runes on class fields into reactive getter/setter pairs.
// Svelte 5's $state() proxy only wraps plain objects and arrays — class
// instances are returned as-is. That means wrapping `new ConversationRegistry()`
// with $state() does nothing. The runes must be on the individual fields.

import type {
  FullResyncEvent,
  PimoteEvent,
  PimoteCommand,
  PimoteConversationSurfaceCommand,
  PimoteSubagentSurfaceRelayCommand,
  ViewConversationCommand,
  SubagentOpenViewCommand,
  SubagentResurrectCommand,
  PimoteResponse,
  PimoteAgentMessage,
  PimoteCodemodeCall,
  PimoteCodemodeExecution,
  PimoteMessageContent,
  PimoteImageContent,
  PimoteUsage,
  PimoteUsageBreakdown,
  PimoteTokenTotals,
  StreamingMessage,
  ConversationState,
  ConversationFeature,
  PromptCommandInfo,
  ConversationChatSnapshot,
  ChatPendingMessage,
  ConversationMeta,
  SwitchHarnessCommand,
  SwitchHarnessResponseData,
  TeamInfo,
  GitScope,
  OpenConversationResponseData,
  ConversationOpenedEvent,
  DownloadItem,
  DownloadUpdateEvent,
  Card,
  RestoreMode,
  BashResult,
  WorkspaceInfo,
  BashExecutionUpdateEvent,
  AgentPath,
  PimoteSubagentPresentation,
  SubagentNodeSnapshot,
  SubagentSetHoldCommand,
  SubagentOpenViewErrorCode,
  SubagentTopologySnapshot,
  SubagentSnapshotEvent,
  SubagentTopologyEvent as WireSubagentTopologyEvent,
  SubagentViewSnapshot,
  SubagentViewEvent,
  SubagentViewGenerationEvent,
  SubagentViewClosedEvent,
  UserOpenViewRef,
  AssistantRowUsage,
  ToolResultUsageIndex,
  TranscriptQuery,
} from '@pimote/shared';

import { attachmentPreview, isPimoteCommandEnvelope, isPimoteTokenTotals, isTeamConversationId, summarizeAssistantRowUsage } from '@pimote/shared';
import { connection, isConversationNotFoundError } from './connection.svelte.js';
import { finishCodemodeCalls, isCodemodeCall, isCodemodeExecutionArray, upsertCodemodeCall } from './codemode-calls.js';
import { DraftFiles } from '../draft-files.svelte.js';
import { stageShareInDraft } from './share-target.svelte.js';
import { optimisticImageBlocks } from '../image-content.js';
import { commandStore } from './command-store.svelte.js';
import { setEditorText } from './input-bar.svelte.js';
import { panelStore } from './panel-store.svelte.js';
import { TeamBoards } from './team-boards.svelte.js';
import { userIdentity } from './user-identity.svelte.js';
import { downloadUi } from './download-ui.svelte.js';
import { coordinateDownloadUpdate } from '../download-coordinator.js';
import { isCommandInfoArray, isWorkspaceInfo, isObject, isConversationMeta } from '../wire-guards.js';
import { followDecision, moveChipOrder, projectChipOrder } from './user-conversation-facts.js';
import type { UserConversationFacts } from './user-conversation-facts.js';
import { handleDownloadNotificationIntent } from '../download-notification-intent.js';
import type { DownloadNotificationIntent } from '../download-notification-intent.js';
import { clearConversationDraft, getConversationDraft, setConversationDraft } from './persistence.js';
import { joinDrafts } from '../rich/interactive/replies.js';
import { isMobileViewport } from '../mobile-viewport.svelte.js';
import { isStaticReportUrl } from '../static-report-navigation.js';
import { localActivity } from '../local-activity.svelte.js';
import { applyPresentationUpdate } from '../presentation-patch.js';
import type { PendingTranscriptJump } from '../transcript-navigation.js';
import { hasConversationFeature } from '../conversation-harness.js';
import type { ConversationHarness } from '../conversation-harness.js';
import { serverCapabilities } from './server-capabilities.svelte.js';

/** Maximum UTF-8 bytes retained from live bash deltas per execution. */
export const MAX_BASH_LIVE_OUTPUT_BYTES = 256 * 1024;

/** Upper bound for live tool partial output, so a chatty tool cannot grow the
 *  streamed string (and its render) without limit. The final tool result
 *  replaces it on completion. */
export const MAX_TOOL_PARTIAL_CHARS = 256 * 1024;

/** Child view opens that meet a starting or restoring host retry with exponential backoff. */
const SUBAGENT_OPEN_RETRY_BASE_DELAY_MS = 500;
const SUBAGENT_OPEN_RETRY_MAX_DELAY_MS = 8000;
const SUBAGENT_OPEN_RETRY_LIMIT = 8;
const SUBAGENT_VIEW_UNAVAILABLE: SubagentOpenViewErrorCode = 'subagent_view_unavailable';
const SUBAGENT_VIEW_RETRY: SubagentOpenViewErrorCode = 'subagent_view_retry';

const bashTextEncoder = new TextEncoder();
export type SubagentPath = AgentPath;

/** Metadata needed to rebuild a saved child after its live node is gone. */
export interface SubagentResurrectionDraft {
  readonly savedConversationId?: string;
  readonly task?: string;
  readonly channels?: ReadonlyArray<string>;
  readonly model?: string;
}

/** Staged-construction twin of SubagentResurrectionDraft; drafts are published readonly. */
type MutableSubagentResurrectionDraft = {
  -readonly [K in keyof SubagentResurrectionDraft]: SubagentResurrectionDraft[K];
};

/** Stable key used for attachment state. JSON preserves path segment identity. */
export function subagentPathKey(path: AgentPath): string {
  return JSON.stringify(path);
}

function copyAgentPath(path: AgentPath): AgentPath {
  return Object.freeze([...path]);
}

function pathStartsWith(prefix: AgentPath, path: AgentPath): boolean {
  return prefix.length <= path.length && prefix.every((part, index) => part === path[index]);
}

function sameAgentPath(left: AgentPath | null | undefined, right: AgentPath | null | undefined): boolean {
  return left !== null && left !== undefined && right !== null && right !== undefined && left.length === right.length && left.every((part, index) => part === right[index]);
}

function isReadonlyArrayValue<T>(value: ReadonlyArray<T>): boolean {
  return Array.isArray(value);
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isStringArray(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function stringArrayField(value: unknown): ReadonlyArray<string> | undefined {
  return isStringArray(value) ? [...value] : undefined;
}

/** Runtime identity of a borrowed child view carried as PerConversationState. */
function isSubagentAttachmentState(state: PerConversationState): state is SubagentAttachmentState {
  return 'rootConversationId' in state && typeof state.rootConversationId === 'string' && 'path' in state && isStringArray(state.path);
}

/** Model identity from ConversationState: `{provider, id, name}` or a cleared model. */
function isModelInfo(value: unknown): value is ConversationState['model'] {
  return (
    value === null ||
    (isObject(value) &&
      'provider' in value &&
      typeof value.provider === 'string' &&
      'id' in value &&
      typeof value.id === 'string' &&
      'name' in value &&
      typeof value.name === 'string')
  );
}

/** Pi owns tool-result details; only inspect its optional text fields. */
function isContentBlock(value: unknown): value is { type?: unknown; text?: unknown } {
  return isObject(value);
}

function isContentBlockArray(value: unknown): value is Array<{ type?: unknown; text?: unknown }> {
  return Array.isArray(value) && value.every(isContentBlock);
}

function isContextUsage(value: unknown): value is ConversationMeta['contextUsage'] {
  return (
    value === null ||
    (isObject(value) && 'percent' in value && (value.percent === null || typeof value.percent === 'number') && 'contextWindow' in value && typeof value.contextWindow === 'number')
  );
}

function isPromptCommandInfoArray(value: unknown): value is Array<PromptCommandInfo> {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        isObject(item) &&
        'name' in item &&
        typeof item.name === 'string' &&
        'description' in item &&
        typeof item.description === 'string' &&
        (!('argumentHint' in item) || item.argumentHint === undefined || typeof item.argumentHint === 'string'),
    )
  );
}

function isConversationState(value: unknown): value is ConversationState {
  return (
    isObject(value) &&
    'model' in value &&
    isModelInfo(value.model) &&
    'thinkingLevel' in value &&
    typeof value.thinkingLevel === 'string' &&
    'availableThinkingLevels' in value &&
    isStringArray(value.availableThinkingLevels) &&
    'isStreaming' in value &&
    typeof value.isStreaming === 'boolean' &&
    'isCompacting' in value &&
    typeof value.isCompacting === 'boolean' &&
    'autoCompactionEnabled' in value &&
    typeof value.autoCompactionEnabled === 'boolean' &&
    'messageCount' in value &&
    typeof value.messageCount === 'number' &&
    'conversationId' in value &&
    typeof value.conversationId === 'string' &&
    (!('harnessId' in value) || value.harnessId === undefined || typeof value.harnessId === 'string') &&
    (!('harnessLabel' in value) || value.harnessLabel === undefined || typeof value.harnessLabel === 'string') &&
    (!('features' in value) || value.features === undefined || isStringArray(value.features)) &&
    (!('promptCommands' in value) || value.promptCommands === undefined || isPromptCommandInfoArray(value.promptCommands)) &&
    (!('contextUsage' in value) || value.contextUsage === undefined || isContextUsage(value.contextUsage)) &&
    (!('tokenUsage' in value) || value.tokenUsage === undefined || isPimoteTokenTotals(value.tokenUsage)) &&
    (!('sessionFile' in value) || value.sessionFile === undefined || typeof value.sessionFile === 'string') &&
    (!('cwd' in value) || value.cwd === undefined || typeof value.cwd === 'string') &&
    (!('conversationName' in value) || value.conversationName === undefined || typeof value.conversationName === 'string') &&
    (!('isNavigatingTree' in value) || value.isNavigatingTree === undefined || typeof value.isNavigatingTree === 'boolean') &&
    (!('treeNavigationSummarizing' in value) || value.treeNavigationSummarizing === undefined || typeof value.treeNavigationSummarizing === 'boolean')
  );
}

/** Pi owns transcript block details; validate message envelopes and retain them opaquely. */
function isAgentMessageArray(value: unknown): value is Array<PimoteAgentMessage> {
  return (
    Array.isArray(value) &&
    value.every((message) => isObject(message) && 'role' in message && typeof message.role === 'string' && 'content' in message && isContentBlockArray(message.content))
  );
}

function historyPage(response: PimoteResponse) {
  const page = response.data;
  if (!response.success || !isObject(page) || !('entries' in page) || !Array.isArray(page.entries) || !('hasOlder' in page) || typeof page.hasOlder !== 'boolean') {
    throw new Error(response.error || 'Could not load earlier messages.');
  }
  const messages = page.entries.flatMap((entry: unknown) => (isObject(entry) && 'message' in entry && entry.message ? [entry.message] : []));
  if (!isAgentMessageArray(messages) || (page.hasOlder && !messages[0]?.entryId)) {
    throw new Error('Invalid conversation history.');
  }
  return {
    messages,
    hasOlder: page.hasOlder,
    hasNewer: 'hasNewer' in page && page.hasNewer === true,
    firstId: ('firstId' in page && stringField(page.firstId)) || messages[0]?.entryId,
    lastId: ('lastId' in page && stringField(page.lastId)) || messages.at(-1)?.entryId,
  };
}

export async function loadHistoryPage(conversationId: string, anchor: TranscriptQuery['anchor'], signal?: AbortSignal) {
  const page = historyPage(await connection.send({ type: 'get_transcript_window', conversationId, query: { anchor, count: 40 } }));
  if (anchor.kind === 'before' && page.hasOlder && page.firstId === anchor.entryId) {
    throw new Error('Could not advance conversation history.');
  }
  const deferred = page.messages.filter((message) => message.deferred);
  // The content endpoint accepts at most 32 IDs per request, including tool results.
  for (let i = 0; i < deferred.length; i += 32) {
    signal?.throwIfAborted();
    const entryIds = deferred.slice(i, i + 32).flatMap((message) => (message.entryId ? [message.entryId] : []));
    const content = historyPage(await connection.send({ type: 'get_entry_content', conversationId, entryIds }));
    for (const message of content.messages) {
      const index = page.messages.findIndex((preview) => preview.entryId === message.entryId);
      if (index >= 0) {
        page.messages[index] = message;
      }
    }
  }
  if (page.messages.some((message) => message.deferred)) {
    throw new Error('Could not retrieve complete conversation history.');
  }
  return page;
}

function isFullResyncEvent(value: unknown): value is FullResyncEvent {
  return (
    isObject(value) &&
    'type' in value &&
    value.type === 'full_resync' &&
    'conversationId' in value &&
    typeof value.conversationId === 'string' &&
    'state' in value &&
    isConversationState(value.state) &&
    'messages' in value &&
    isAgentMessageArray(value.messages) &&
    (!('cursor' in value) || value.cursor === undefined || typeof value.cursor === 'number') &&
    (!('pendingSteeringMessages' in value) || value.pendingSteeringMessages === undefined || isStringArray(value.pendingSteeringMessages)) &&
    (!('branchEntryIds' in value) || value.branchEntryIds === undefined || isStringArray(value.branchEntryIds)) &&
    (!('streamingMessage' in value) ||
      value.streamingMessage === undefined ||
      (isObject(value.streamingMessage) &&
        'role' in value.streamingMessage &&
        typeof value.streamingMessage.role === 'string' &&
        'content' in value.streamingMessage &&
        isContentBlockArray(value.streamingMessage.content))) &&
    (!('runningToolCallIds' in value) || value.runningToolCallIds === undefined || isStringArray(value.runningToolCallIds)) &&
    (!('codemodeExecutions' in value) || value.codemodeExecutions === undefined || isCodemodeExecutionArray(value.codemodeExecutions))
  );
}

/** Open-conversation response fields this registry consumes, each kept only when it
 *  matches the wire contract. Malformed fields fall back to the caller's
 *  existing defaults. */
type ValidatedOpenConversationData = Partial<
  Pick<OpenConversationResponseData, 'conversationId' | 'workspacePath' | 'workspace' | 'meta' | 'commands' | 'initialSnapshot' | 'archived' | 'archivedTask'>
>;

function validatedOpenConversationData(value: unknown): ValidatedOpenConversationData {
  if (!isObject(value)) {
    return {};
  }
  const data: ValidatedOpenConversationData = {};
  if ('conversationId' in value && typeof value.conversationId === 'string') {
    data.conversationId = value.conversationId;
  }
  if ('workspacePath' in value && typeof value.workspacePath === 'string') {
    data.workspacePath = value.workspacePath;
  }
  if ('workspace' in value && isWorkspaceInfo(value.workspace)) {
    data.workspace = value.workspace;
  }
  if ('meta' in value && isConversationMeta(value.meta)) {
    data.meta = value.meta;
  }
  if ('commands' in value && isCommandInfoArray(value.commands)) {
    data.commands = value.commands;
  }
  if ('archived' in value && value.archived === true) {
    data.archived = true;
    const task = 'archivedTask' in value ? value.archivedTask : undefined;
    if (isObject(task) && 'id' in task && typeof task.id === 'string' && 'primary' in task && typeof task.primary === 'string' && 'name' in task && typeof task.name === 'string') {
      data.archivedTask = { id: task.id, primary: task.primary, name: task.name };
    }
  }
  if ('initialSnapshot' in value && isFullResyncEvent(value.initialSnapshot)) {
    data.initialSnapshot = value.initialSnapshot;
  }
  return data;
}

function pathField(value: unknown): AgentPath | undefined {
  if (Array.isArray(value) && value.every((part) => typeof part === 'string')) {
    return copyAgentPath(value);
  }
  if (typeof value === 'string' && value.length > 0) {
    return copyAgentPath(value.split('/').filter(Boolean));
  }
  return undefined;
}

function candidatePath(value: unknown, owner: AgentPath): AgentPath | undefined {
  const raw = isObject(value) ? (('path' in value ? value.path : undefined) ?? ('id' in value ? value.id : undefined)) : value;
  const path = pathField(raw);
  if (!path || path.length === 0) {
    return undefined;
  }
  if (isObject(value) && 'path' in value && Array.isArray(value.path)) {
    return path;
  }
  return pathStartsWith(owner, path) ? path : copyAgentPath([...owner, ...path]);
}

function draftFromCandidate(value: unknown): SubagentResurrectionDraft {
  if (!isObject(value)) {
    return {};
  }
  const conversationId = 'conversationId' in value ? stringField(value.conversationId) : undefined;
  const task = 'task' in value ? stringField(value.task) : undefined;
  const channels = 'channels' in value ? stringArrayField(value.channels) : undefined;
  const model = 'model' in value ? stringField(value.model) : undefined;
  const draft: MutableSubagentResurrectionDraft = {};
  if (conversationId) {
    draft.savedConversationId = conversationId;
  }
  if (task) {
    draft.task = task;
  }
  if (channels) {
    draft.channels = channels;
  }
  if (model) {
    draft.model = model;
  }
  return draft;
}

function mergeResurrectionDraft(first: SubagentResurrectionDraft, second: SubagentResurrectionDraft): SubagentResurrectionDraft {
  const merged: MutableSubagentResurrectionDraft = {};
  if (first.savedConversationId !== undefined || second.savedConversationId !== undefined) {
    merged.savedConversationId = second.savedConversationId ?? first.savedConversationId;
  }
  if (first.task !== undefined || second.task !== undefined) {
    merged.task = second.task ?? first.task;
  }
  if (first.channels !== undefined || second.channels !== undefined) {
    merged.channels = second.channels ?? first.channels;
  }
  if (first.model !== undefined || second.model !== undefined) {
    merged.model = second.model ?? first.model;
  }
  return merged;
}

function presentationCandidates(presentation: PimoteSubagentPresentation): ReadonlyArray<unknown> {
  const data = presentation.data;
  switch (data.operation) {
    case 'delegation':
      return [...data.parameters.agents, ...data.result.children];
    case 'resurrect':
      return [...data.parameters.agents, ...data.result.affectedAgents];
    case 'teardown':
      return data.result.affectedAgents;
    default:
      return [];
  }
}

function draftFromPresentation(presentation: PimoteSubagentPresentation, target: AgentPath): SubagentResurrectionDraft {
  let draft: SubagentResurrectionDraft = {};
  for (const candidate of presentationCandidates(presentation)) {
    if (sameAgentPath(candidatePath(candidate, presentation.path), target)) {
      draft = mergeResurrectionDraft(draft, draftFromCandidate(candidate));
    }
  }
  return draft;
}

function messagePresentations(message: PimoteAgentMessage): ReadonlyArray<PimoteSubagentPresentation> {
  const fromBlocks = message.content.flatMap((content) => (content.type === 'tool_call' && content.presentation ? [content.presentation] : []));
  return message.presentations ? [...fromBlocks, ...message.presentations] : fromBlocks;
}

function draftFromMessages(messages: ReadonlyArray<PimoteAgentMessage>, target: AgentPath): SubagentResurrectionDraft {
  let draft: SubagentResurrectionDraft = {};
  for (const message of messages) {
    for (const presentation of messagePresentations(message)) {
      draft = mergeResurrectionDraft(draft, draftFromPresentation(presentation, target));
    }
  }
  return draft;
}

export type TrackedSubagent = SubagentNodeSnapshot & { settledSequence?: number };

function copyNode(node: SubagentNodeSnapshot, previous: TrackedSubagent | undefined, sequence: number): TrackedSubagent {
  const copy: TrackedSubagent = {
    ...node,
    path: copyAgentPath(node.path),
    channels: [...(node.channels ?? [])],
    waitingFor: (node.waitingFor ?? []).map(copyAgentPath),
    held: node.held === true,
  };
  if (node.state === 'idle' || node.state === 'errored') {
    const unchanged = previous?.incarnation === node.incarnation && previous.state === node.state;
    copy.settledSequence = unchanged ? previous.settledSequence : sequence;
  }
  return copy;
}

/** A local close keeps its own reason; the server never sends `released`. */
export type SubagentAttachmentCloseReason = SubagentViewClosedEvent['reason'] | 'released';

/** Conversation state plus the identity and lifetime of its borrowed child view. */
export interface SubagentAttachmentState extends PerConversationState {
  readonly rootConversationId: string;
  readonly path: AgentPath;
  incarnation: string;
  viewCursor: number;
  closed: boolean;
  viewGeneration?: string;
  awaitingViewReconnect?: boolean;
  cwdAwaitingGeneration?: string;
  /** Replacement runtime whose state must arrive before cwd is known again. */
  cwdAwaitingRebind?: string;
  closeReason?: SubagentAttachmentCloseReason;
}

function makeSubagentSurfaceCommand(command: PimoteConversationSurfaceCommand, child: SubagentAttachmentState): PimoteSubagentSurfaceRelayCommand {
  const type = `subagent_${command.type}` as const;
  const relay = {
    ...command,
    type,
    conversationId: child.rootConversationId,
    path: child.path,
    incarnation: child.incarnation,
    expectedConversationId: child.conversationId,
  };
  if (!isPimoteCommandEnvelope({ type: command.type }) || !isPimoteCommandEnvelope(relay)) {
    throw new Error('Unsupported conversation-surface command');
  }
  return relay;
}

export interface SubagentRootState {
  readonly rootConversationId: string;
  rootCwd?: string;
  nodes: Array<TrackedSubagent>;
  readonly boards: TeamBoards;
  /** Provider sequence of the last applied snapshot or event. Null before the first snapshot. */
  sequence: number | null;
  /** False until the provider has restored every persisted child. Until then an absent path is not final. */
  ready: boolean;
  attachments: Record<string, SubagentAttachmentState>;
}

export interface SubagentViewClosedNotice {
  readonly rootConversationId: string;
  readonly path: AgentPath;
  readonly reason: SubagentAttachmentCloseReason;
  /** Last known node metadata, when the provider supplied it before removal. */
  readonly node?: SubagentNodeSnapshot;
  /** Durable teardown metadata, available after reload or reconnect. */
  readonly resurrection?: SubagentResurrectionDraft;
}

export type ViewedSurface =
  | { readonly kind: 'root'; readonly rootConversationId: string; readonly conversation: PerConversationState }
  | { readonly kind: 'child'; readonly rootConversationId: string; readonly path: AgentPath; readonly attachment: SubagentAttachmentState };

type ConversationCapabilities = Pick<ConversationState, 'harnessId' | 'harnessLabel' | 'features'>;

function advertisedHarness(conversationId: string, harnessId?: string): ConversationHarness | undefined {
  if (conversationId.includes('~') && !conversationId.startsWith(`${connection.serverId}~`)) {
    return undefined;
  }
  return serverCapabilities.harnesses.find((candidate) => candidate.id === harnessId);
}

function describeConversationHarness(harness: ConversationHarness | undefined): ConversationCapabilities {
  return { harnessId: harness?.id, harnessLabel: harness?.label, features: harness?.features };
}

interface PendingNewConversationRequest {
  workspacePath: string;
  harness?: ConversationHarness;
  previousViewedConversationId: string | null;
  previousIdle: boolean;
  cancelled: boolean;
}

// New-conversation requests are independent. A singleton pending id cannot reconcile
// parallel opens or preserve the conversation that each caller is viewing.
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- request reconciliation registry, not reactive UI state
const pendingNewConversationRequests = new Map<string, PendingNewConversationRequest>();
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- picked up only on retry
const failedOpenDrafts = new Map<string, string>();
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- cancellation bookkeeping, not reactive UI state
const cancelledNewConversationIds = new Set<string>();
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- in-flight lifecycle attachment registry, not reactive UI state
const lifecycleAttachmentPromises = new Map<string, Promise<boolean>>();
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- attachment deduplication bookkeeping, not reactive UI state
const attachedConversationIds = new Set<string>();

function utf8ByteLength(value: string): number {
  return bashTextEncoder.encode(value).byteLength;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) {
    return '';
  }
  // Every UTF-16 code unit consumes at least one UTF-8 byte. Avoid encoding a
  // potentially enormous delta just to discover that it exceeds the budget.
  if (value.length <= maxBytes && utf8ByteLength(value) <= maxBytes) {
    return value;
  }

  let low = 0;
  let high = Math.min(value.length, maxBytes);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (utf8ByteLength(value.slice(0, middle)) <= maxBytes) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  const before = value.charCodeAt(low - 1);
  const after = value.charCodeAt(low);
  if (before >= 0xd8_00 && before <= 0xdb_ff && after >= 0xdc_00 && after <= 0xdf_ff) {
    low--;
  }
  return value.slice(0, low);
}

function sameUsage(a: PimoteUsage | undefined, b: PimoteUsage): boolean {
  if (a === b) {
    return true;
  }
  if (!a) {
    return false;
  }
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite === b.cacheWrite &&
    a.totalTokens === b.totalTokens &&
    a.cacheWrite1h === b.cacheWrite1h &&
    a.reasoning === b.reasoning &&
    a.cost.input === b.cost.input &&
    a.cost.output === b.cost.output &&
    a.cost.cacheRead === b.cost.cacheRead &&
    a.cost.cacheWrite === b.cost.cacheWrite &&
    a.cost.total === b.cost.total
  );
}

/** High-frequency streaming deltas whose timestamps should be throttled. */
function isStreamingDeltaEvent(type: PimoteEvent['type']): boolean {
  return type === 'message_update' || type === 'tool_execution_update' || type === 'bash_execution_update' || type === 'presentation_update' || type === 'codemode_call_update';
}

const STREAMING_ACTIVITY_TIMESTAMP_INTERVAL_MS = 5000;

function hasPositiveUsage(usage: PimoteUsage | undefined): usage is PimoteUsage {
  if (!usage) {
    return false;
  }
  const values = [
    usage.input,
    usage.output,
    usage.cacheRead,
    usage.cacheWrite,
    usage.totalTokens,
    usage.cost.input,
    usage.cost.output,
    usage.cost.cacheRead,
    usage.cost.cacheWrite,
    usage.cost.total,
  ];
  return values.every((value) => Number.isFinite(value) && value >= 0) && values.some((value) => value > 0);
}

function isZeroUsage(usage: PimoteUsage | undefined): boolean {
  if (!usage) {
    return false;
  }
  const values = [
    usage.input,
    usage.output,
    usage.cacheRead,
    usage.cacheWrite,
    usage.totalTokens,
    usage.cost.input,
    usage.cost.output,
    usage.cost.cacheRead,
    usage.cost.cacheWrite,
    usage.cost.total,
  ];
  return values.every((value) => value === 0);
}

/** Append a live delta, trusting the caller's tracked byte count when provided
 *  so a growing buffer is never re-encoded in full per delta. */
function appendBoundedBashOutput(current: string, delta: string, maxBytes: number, trackedBytes?: number) {
  const currentBytes = trackedBytes ?? utf8ByteLength(current);
  if (currentBytes >= maxBytes) {
    const boundedCurrent = currentBytes > maxBytes ? truncateUtf8(current, maxBytes) : current;
    return { output: boundedCurrent, bytes: boundedCurrent === current ? currentBytes : utf8ByteLength(boundedCurrent), truncated: delta.length > 0 || boundedCurrent !== current };
  }

  const available = maxBytes - currentBytes;
  // A delta with more code units than the remaining byte budget cannot fit;
  // avoid allocating a full encoded copy for that common high-volume case.
  const deltaBytes = delta.length <= available ? utf8ByteLength(delta) : available + 1;
  if (deltaBytes <= available) {
    return { output: current + delta, bytes: currentBytes + deltaBytes, truncated: false };
  }

  const prefix = truncateUtf8(delta, available);
  return {
    output: current + prefix,
    bytes: currentBytes + utf8ByteLength(prefix),
    truncated: true,
  };
}

/** Reduce a wire `tool_execution_end` result — the full SDK AgentToolResult
 *  (`{content, details, structuredContent}`) — to the display text plus the
 *  structured payload. Anything else (plain strings) passes through as text
 *  with no data. */
function reduceEndEventResult(result: unknown) {
  if (isObject(result) && 'content' in result && isContentBlockArray(result.content)) {
    const texts = result.content.flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : []));
    const structuredContent = 'structuredContent' in result ? result.structuredContent : undefined;
    const details = 'details' in result ? result.details : undefined;
    return { text: texts.length > 0 ? texts.join('\n') : undefined, data: structuredContent ?? details };
  }
  return { text: result, data: undefined };
}

type ToolExecutionRecord = {
  name: string;
  args: unknown;
  partialResult: string;
  status: 'pending' | 'running' | 'completed';
  result?: unknown;
  data?: unknown;
  images?: Array<PimoteImageContent>;
  isError?: boolean;
  durationMs?: number;
  codemodeCalls?: ReadonlyArray<PimoteCodemodeCall>;
  codemodeOwnerKey?: string;
  codemodeCallsByMessageKey?: Readonly<Record<string, ReadonlyArray<PimoteCodemodeCall>>>;
};

function createToolExecution(name: string, args: unknown, status: ToolExecutionRecord['status']): ToolExecutionRecord {
  return { name, args, status, partialResult: '' };
}

function initializeToolExecutionKey(executions: PerConversationState['toolExecutions'], toolCallId: string): void {
  if (!Object.hasOwn(executions, toolCallId) && toolCallId in executions) {
    Object.defineProperty(executions, toolCallId, { value: undefined, writable: true, enumerable: true, configurable: true });
  }
}

function reserveToolExecutionKey(conversation: PerConversationState, toolCallId: string): void {
  if (!Object.hasOwn(conversation.toolExecutions, toolCallId) && toolCallId in conversation.toolExecutions) {
    const executions = { ...conversation.toolExecutions };
    initializeToolExecutionKey(executions, toolCallId);
    conversation.toolExecutions = executions;
  }
}

function reserveCodemodeParents(conversation: PerConversationState, blocks: ReadonlyArray<PimoteMessageContent>): void {
  for (const block of blocks) {
    if (block.type === 'tool_call' && block.toolName === 'codemode' && block.toolCallId) {
      reserveToolExecutionKey(conversation, block.toolCallId);
    }
  }
}

function reserveToolResults(conversation: PerConversationState, blocks: ReadonlyArray<PimoteMessageContent>): void {
  for (const block of blocks) {
    if (block.type === 'tool_result' && block.toolCallId) {
      reserveToolExecutionKey(conversation, block.toolCallId);
    }
  }
}

function rememberCodemodeParents(executions: PerConversationState['toolExecutions'], messageKey: string | null, blocks: ReadonlyArray<PimoteMessageContent>): void {
  if (!messageKey) {
    return;
  }
  for (const block of blocks) {
    if (block.type !== 'tool_call' || block.toolName !== 'codemode' || !block.toolCallId) {
      continue;
    }
    const previous = executions[block.toolCallId];
    const previousOwner = previous?.codemodeOwnerKey;
    if (previousOwner === messageKey) {
      continue;
    }
    const record = previous?.name === 'codemode' && previous.status === 'running' && !previousOwner ? previous : createToolExecution(block.toolName, block.args, 'pending');
    if (previousOwner && previous) {
      // A raw parent ID cannot tell two invocations apart. Keep only the saved rows for each message.
      record.codemodeCallsByMessageKey = previous.codemodeCallsByMessageKey ?? {
        [previousOwner]: finishCodemodeCalls(block.toolCallId, undefined, previous.data),
      };
    }
    record.codemodeOwnerKey = messageKey;
    executions[block.toolCallId] = record;
  }
}

function startToolExecution(executions: PerConversationState['toolExecutions'], toolCallId: string, name: string, args: unknown): void {
  const previous = executions[toolCallId];
  const record = createToolExecution(name, args, 'running');
  if (previous?.status === 'running' && previous.partialResult) {
    record.partialResult = previous.partialResult;
  }
  if (previous?.codemodeOwnerKey !== undefined) {
    record.codemodeOwnerKey = previous.codemodeOwnerKey;
  }
  if (previous?.codemodeCallsByMessageKey !== undefined) {
    record.codemodeCallsByMessageKey = previous.codemodeCallsByMessageKey;
  }
  executions[toolCallId] = record;
}

function finishCodemodeExecution(record: ToolExecutionRecord, toolCallId: string, data: unknown): void {
  if (record.codemodeCallsByMessageKey) {
    if (record.codemodeOwnerKey && data !== undefined) {
      record.codemodeCallsByMessageKey = { ...record.codemodeCallsByMessageKey, [record.codemodeOwnerKey]: finishCodemodeCalls(toolCallId, undefined, data) };
    }
    return;
  }
  const calls = finishCodemodeCalls(toolCallId, record.codemodeCalls, data);
  if (calls.length > 0) {
    record.codemodeCalls = calls;
  }
}

function applyToolResults(executions: PerConversationState['toolExecutions'], message: PimoteAgentMessage): void {
  for (const block of message.content) {
    if (block.type !== 'tool_result' || !block.toolCallId) {
      continue;
    }
    const record = executions[block.toolCallId] ?? createToolExecution(block.toolName ?? 'unknown', undefined, 'completed');
    record.status = 'completed';
    record.result = block.result;
    record.data = block.data;
    record.images = block.images;
    record.isError = block.isError;
    if (block.durationMs !== undefined) {
      record.durationMs = block.durationMs;
    }
    if ((block.toolName ?? record.name) === 'codemode') {
      finishCodemodeExecution(record, block.toolCallId, block.data);
    }
    executions[block.toolCallId] = record;
  }
}

export function projectToolExecutions(messages: ReadonlyArray<PimoteAgentMessage>, messageKeys: ReadonlyArray<string>): PerConversationState['toolExecutions'] {
  const executions: PerConversationState['toolExecutions'] = {};
  for (const [index, message] of messages.entries()) {
    if (message.role === 'assistant') {
      const messageKey = messageKeys[index] ?? null;
      if (messageKey) {
        for (const block of message.content) {
          if (block.type === 'tool_call' && block.toolName === 'codemode' && block.toolCallId) {
            initializeToolExecutionKey(executions, block.toolCallId);
          }
        }
      }
      rememberCodemodeParents(executions, messageKey, message.content);
    } else if (message.role === 'toolResult') {
      for (const block of message.content) {
        if (block.type === 'tool_result' && block.toolCallId) {
          initializeToolExecutionKey(executions, block.toolCallId);
        }
      }
      applyToolResults(executions, message);
    }
  }
  return executions;
}

function cancelPendingCodemodeExecutions(executions: PerConversationState['toolExecutions']): void {
  for (const [toolCallId, record] of Object.entries(executions)) {
    if (record.codemodeCalls?.some((row) => row.status === 'running')) {
      finishCodemodeExecution(record, toolCallId, undefined);
    }
    if (record.name === 'codemode' && record.status === 'running') {
      record.status = 'completed';
    }
  }
}

function findToolCallInMessages(messages: ReadonlyArray<PimoteAgentMessage>, toolCallId: string): PimoteMessageContent | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const block = messages[index].content.find((candidate) => candidate.type === 'tool_call' && candidate.toolCallId === toolCallId);
    if (block) {
      return block;
    }
  }
  return undefined;
}

/** Index where the next confirmed server row belongs. */
function firstOptimisticRow(conversation: Pick<PerConversationState, 'messages' | 'messageKeys' | 'optimisticEntries'>): number {
  for (const entry of conversation.optimisticEntries) {
    const index = conversation.messageKeys.indexOf(entry.key);
    if (index !== -1) {
      return index;
    }
  }
  return conversation.messages.length;
}

/** Zip saved tail IDs into finalized messages. Pi persists every finalized message, aborted ones included. */
function hydrateMessageEntryIds(conversation: Pick<PerConversationState, 'messages' | 'messageKeys' | 'optimisticEntries'>, ids: ReadonlyArray<string>): void {
  const pendingKeys = new Set(conversation.optimisticEntries.map((entry) => entry.key));
  let idIndex = ids.length - 1;
  for (let index = conversation.messages.length - 1; index >= 0 && idIndex >= 0; index--) {
    if (pendingKeys.has(conversation.messageKeys[index])) {
      continue;
    }
    const message = conversation.messages[index];
    if (message.entryId !== undefined && message.entryId !== ids[idIndex]) {
      break;
    }
    message.entryId = ids[idIndex--];
  }
}

export interface BashExecutionState {
  id: string;
  command: string;
  excludeFromContext: boolean;
  output: string;
  status: 'running' | 'complete' | 'cancelled' | 'error';
  result?: BashResult;
  /** True when live output was capped before the native result arrived. */
  outputTruncated?: boolean;
  /** Dispatch failure distinct from a native nonzero exit or cancellation. */
  error?: string;
}

export interface PerConversationState {
  archived?: true;
  archivedTask?: OpenConversationResponseData['archivedTask'];
  durable?: true;
  team?: true;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  historyError?: string;
  conversationId: string;
  harnessId?: string;
  harnessLabel?: string;
  features?: ReadonlyArray<ConversationFeature>;
  promptCommands?: ReadonlyArray<PromptCommandInfo>;
  /** Path of the conversation's JSONL file on the server; undefined until pi persists it. */
  sessionFile: string | undefined;
  /** Whether this conversation belongs in the reconnect restore set. */
  restorable: boolean;
  /** Working directory of this conversation's runtime, or null until known. */
  cwd: string | null;
  /** Invalidates in-flight cwd responses after a newer state arrives. */
  cwdRevision: number;
  workspacePath: string;
  workspaceName: string;
  /** The workspace object this conversation belongs to — canonicalized through the
   *  workspace model when one is bound, so workspace metadata updates flow through
   *  the shared object. Bound from the server's WorkspaceInfo (conversation_opened,
   *  conversation_replaced): `workspacePath` is the workspace's path, never the
   *  conversation's cwd, and the two can differ — the event is the authoritative
   *  link, and the workspace need not appear in any list window. Null until
   *  reported. */
  workspace: WorkspaceInfo | null;
  firstMessage: string | undefined;
  messages: Array<PimoteAgentMessage>;
  /** An unhydrated conversation also starts with an empty message array. */
  transcriptLoaded?: boolean;
  isSwitchingHarness?: boolean;
  /** Raw native branch at the last root snapshot boundary. */
  branchEntryIds?: ReadonlyArray<string>;
  isStreaming: boolean;
  /** Invalidates in-flight streaming snapshots when a newer lifecycle event arrives. */
  streamingRevision: number;
  isCompacting: boolean;
  /** True while a tree navigation (optional branch summary) is in progress. */
  isNavigatingTree?: boolean;
  /** Whether the in-progress tree navigation will produce a branch summary. */
  treeNavigationSummarizing?: boolean;
  model: { provider: string; id: string; name: string } | null;
  thinkingLevel: string;
  /** Server-provided list of thinking levels the current model supports. */
  availableThinkingLevels: Array<string>;
  streamingMessage: StreamingMessage | null;
  streamingKey: string | null;
  /** Last positive assistant snapshot retained until a terminal event. */
  lastPositiveStreamingUsage: PimoteUsage | null;
  /** Partial usage waiting for its terminal assistant message to arrive. */
  pendingAssistantUsage: { key: string; usage: PimoteUsage } | null;
  /** Client-only terminal partials keyed by the stable transcript message key. */
  assistantUsageOverrides: Record<string, PimoteUsage>;
  messageKeys: Array<string>;
  toolExecutions: Record<string, ToolExecutionRecord>;
  /** Transient native bash executions keyed by caller-owned command ID. */
  bashExecutions: Record<string, BashExecutionState>;
  autoCompactionEnabled: boolean;
  messageCount: number;
  status: 'idle' | 'working';
  needsAttention: boolean;
  conflictingProcesses: Array<{ pid: number; command: string }>;
  gitBranch: string | null;
  gitScope: GitScope | null;
  conversationName: string | null;
  extensionTitle: string | null;
  restoreMode: RestoreMode | null;
  isRestoring: boolean;
  panelCards: Array<Card>;
  /** Pending user-approved file downloads offered for this conversation. */
  downloads: Array<DownloadItem>;
  widgetCards: Record<string, Card>;
  contextUsage: ConversationMeta['contextUsage'];
  /** Complete conversation cost in USD, or null when not reported. */
  lifetimeCostUsd: number | null;
  backgroundCostUsd?: number;
  /** Category rollup from persisted usage entries, when supplied by the server. */
  usageBreakdown?: PimoteUsageBreakdown;
  tokenUsage?: PimoteTokenTotals;
  /** Client-owned composer text, persisted per tab across reloads. */
  draftText: string;
  draftOpenReply?: string;
  interruptedCompact?: { text: string; previousSummaryId?: string };
  submittedDoneRevision?: string;
  /** Recalled uploads and locally staged images kept while reviewing changes. */
  chatDraftImages?: ReadonlyArray<string>;
  draftFiles: DraftFiles;
  chat?: ConversationChatSnapshot;
  pendingSteeringMessages: Array<string>;
  lastBotActivityTimestamp: string | null;
  /** Optimistic user entries awaiting their prompt's outcome, oldest first.
   * The user echo stamped with an entry's clientMessageId replaces it in
   * place. Every other confirmed message inserts ahead of the oldest entry. */
  optimisticEntries: Array<OptimisticEntry>;
}

/** An optimistic user entry: its render key and the id its echo carries. */
export interface OptimisticEntry {
  key: string;
  clientMessageId: string;
}

interface ViewNavigator {
  toViewed(conversationId: string | null, opts: { replace: boolean }): void;
  followsSelection?(): boolean;
  toIdle?(): void;
  isIdle?(): boolean;
  canYield?(parking: boolean): boolean;
}

export class ConversationRegistry {
  /** Receives typed updates after their owning conversation snapshot has been reduced. */
  constructor(private readonly onDownloadUpdate?: (event: DownloadUpdateEvent) => void) {}

  /** Client-only URL sync target (see lib/nav.ts). Null in tests/SSR — state changes stay local. */
  private viewNavigator: ViewNavigator | null = null;

  /**
   * In-flight registry→URL navigation: the view the registry chose and is
   * navigating the browser toward. `goto()` commits a tick after the view
   * change, so the URL is stale in between — the route effect defers while
   * this is pending instead of "correcting" back to the stale URL (which would
   * undo the user's click mid-flight). Object wrapper so "navigating home"
   * (target null) is distinguishable from "no navigation". Cleared by the
   * route once the URL catches up or takes the lead.
   */
  private viewNavigation: { target: string | null } | null = null;

  /** Called once from lib/nav.ts at app boot to mirror viewed-conversation changes into the URL. */
  setViewNavigator(nav: ViewNavigator): void {
    this.viewNavigator = nav;
  }

  /** Workspace-model canonicalizer for bindConversationWorkspace — collapses wire
   *  WorkspaceInfo rows onto the client's shared workspace objects. Late-bound
   *  from the workspace store (which already imports the registry) to avoid a
   *  module cycle. */
  private workspaceObjectResolver: ((row: WorkspaceInfo) => WorkspaceInfo) | null = null;

  /** Called once from the workspace store at module boot. */
  setWorkspaceObjectResolver(resolve: (row: WorkspaceInfo) => WorkspaceInfo): void {
    this.workspaceObjectResolver = resolve;
  }

  /** True while the registry has navigated the browser toward its chosen view and the URL has not caught up. */
  isViewNavigationPending(): boolean {
    return this.viewNavigation?.target === this.viewedConversationId;
  }

  /** The URL caught up to the registry's view, or took the lead — drop the in-flight marker. */
  clearViewNavigation(): void {
    this.viewNavigation = null;
  }

  private navigateToViewed(replace: boolean, passive = false): void {
    if (!this.viewNavigator || (passive && this.viewNavigator.followsSelection?.() === false)) {
      return;
    }
    this.viewNavigation = { target: this.viewedConversationId };
    this.viewNavigator.toViewed(this.viewedConversationId, { replace });
  }

  conversations: Record<string, PerConversationState> = $state({});
  openError: string | null = $state(null);
  private viewedId = $state<string | null>(null);
  /** An advance awaiting fresh queue facts belongs to just one visit, even after Back and Forward. */
  viewVersion = 0;
  automaticVisit = $state<number>();
  automaticVisitAtMs = $state(0);
  /** Only explicit local opens, including OS notification clicks, start a reading visit. */
  localVisitAt = $state<number | null>(null);

  get viewedConversationId(): string | null {
    return this.viewedId;
  }

  onConversationLeave?: (conversationId: string) => void;
  onViewedConversationRemoved: (conversationId: string) => void = () => this.goIdle();

  set viewedConversationId(id: string | null) {
    const previous = this.viewedId;
    this.viewVersion++;
    this.automaticVisit = undefined;
    this.localVisitAt = null;
    this.viewedId = id;
    if (previous && previous !== id) {
      this.onConversationLeave?.(previous);
    }
  }

  get idle(): boolean {
    return this.viewedId === null && this.viewNavigator?.isIdle?.() === true;
  }

  canAutoAdvance(parkedDraft?: string): boolean {
    if (this.isViewNavigationPending() || this.viewNavigator?.canYield?.(parkedDraft !== undefined) === false) {
      return false;
    }
    const id = this.viewedId;
    if (id === null) {
      return this.idle;
    }
    return (
      this.viewNavigator?.followsSelection?.() !== false &&
      !this.getSelectedSubagentPath(id) &&
      this.viewed?.draftText === (parkedDraft ?? '') &&
      !this.viewed.chatDraftImages?.length &&
      !this.viewed.draftFiles.items.length
    );
  }

  goIdle(): void {
    this.viewedConversationId = null;
    this.syncViewedPanelStore();
    if (this.viewNavigator?.toIdle) {
      this.viewNavigation = { target: null };
      this.viewNavigator.toIdle();
    }
  }

  /** The server's chip order. `activeConversations` projects through it, so a new
   *  conversation appends without a re-sort (D6). */
  conversationOrder: Array<string> = $state([]);
  /** Epoch of `conversationOrder`, sent back as `baseVersion` on the next
   *  whole-order write. */
  orderVersion: number = $state(0);
  /** The user's selected conversation — one fact shared across their connections,
   *  so every one of them highlights it and navigates to it (D1). */
  selectedConversationId: string | null = $state(null);
  /** Root-scoped hierarchy and child surfaces. Deliberately separate from
   * `conversations`: child paths never become root conversation tabs or URL targets. */
  subagentRoots: Record<string, SubagentRootState> = $state({});
  private selectedSubagentPaths: Record<string, AgentPath | null> = $state({});
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- listeners are an imperative edge, not UI state
  private subagentViewListeners = new Set<(notice: SubagentViewClosedNotice) => void>();
  // A transcript can request resurrection after the last child has been removed.
  private subagentClosedNotices: Record<string, SubagentViewClosedNotice> = $state({});
  private subagentResurrectionRequests: Record<string, SubagentViewClosedNotice> = $state({});
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- in-flight child opens are request bookkeeping
  private pendingSubagentOpens = new Map<string, Promise<SubagentAttachmentState | null>>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- retry timers are request bookkeeping
  private subagentOpenRetries = new Map<string, ReturnType<typeof setTimeout>>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- in-flight child closes are request bookkeeping
  private pendingSubagentCloses = new Map<string, Promise<boolean>>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- open bookkeeping: views whose retries ran out
  private stalledSubagentOpens = new Set<string>();
  /** The user's open child views, as the server profile states them. */
  private userViews: Array<UserOpenViewRef> = [];
  private _nextMessageKey: number = 0;
  // Byte accounting lives outside the reactive execution object so the public
  // state shape stays focused on rendering and existing callers remain stable.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- internal accounting, not UI state
  private bashOutputBytes = new Map<string, number>();

  private bashOutputKey(conversationId: string, executionId: string): string {
    return `${conversationId}\u0000${executionId}`;
  }

  private subagentNoticeKey(rootConversationId: string, path: AgentPath): string {
    return `${rootConversationId}\u0000${subagentPathKey(path)}`;
  }

  private clearBashOutputBytes(conversationId: string): void {
    const prefix = `${conversationId}\u0000`;
    for (const key of this.bashOutputBytes.keys()) {
      if (key.startsWith(prefix)) {
        this.bashOutputBytes.delete(key);
      }
    }
  }

  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- mounted view callbacks are not UI state
  private readonly transcriptViews = new Set<(conversationId: string, entryId: string, turnEndEntryId?: string, jump?: PendingTranscriptJump) => boolean>();

  registerTranscriptView(view: (conversationId: string, entryId: string, turnEndEntryId?: string, jump?: PendingTranscriptJump) => boolean): () => void {
    this.transcriptViews.add(view);
    return () => this.transcriptViews.delete(view);
  }

  showTranscriptEntry(conversationId: string, entryId: string, turnEndEntryId?: string, jump?: PendingTranscriptJump): boolean {
    if (this.viewedConversation?.conversationId !== conversationId) {
      return false;
    }
    for (const view of this.transcriptViews) {
      if (view(conversationId, entryId, turnEndEntryId, jump)) {
        return true;
      }
    }
    return false;
  }

  /** Generate stable keys for a batch of messages (used on initial load and resync) */
  generateMessageKeys(count: number): Array<string> {
    return Array.from({ length: count }, () => 'msg-' + this._nextMessageKey++);
  }

  /** Get the currently viewed conversation's state */
  get viewed(): PerConversationState | null {
    const conversationId = this.viewedConversationId;
    return conversationId === null ? null : (this.conversations[conversationId] ?? null);
  }

  get viewedConversation(): PerConversationState | null {
    return this.viewedSubagentAttachment ?? this.viewed;
  }

  /** Conversation id of the viewed conversation surface: the child's own id on a
   *  subagent view, the root's id otherwise. Conversation-scoped UI (extension
   *  dialogs, status entries, notifications) anchors here, so a parent's
   *  pending UI does not hover over a child view. */
  get viewedSurfaceConversationId(): string | null {
    return this.viewedConversation?.conversationId ?? null;
  }

  getConversationState(conversationId: string): PerConversationState | null {
    if (this.conversations[conversationId] && Object.hasOwn(this.conversations, conversationId)) {
      return this.conversations[conversationId];
    }
    for (const root of Object.values(this.subagentRoots)) {
      for (const attachment of Object.values(root.attachments)) {
        if (!attachment.closed && attachment.conversationId === conversationId) {
          return attachment;
        }
      }
    }
    return null;
  }

  /** List conversations that belong to the server restore set, in chip order. */
  get activeConversations(): Array<PerConversationState> {
    return projectChipOrder(
      Object.values(this.conversations).filter((conversation) => conversation.restorable),
      this.conversationOrder,
    );
  }

  /**
   * Apply the order and selection one `user_conversations_changed` carries. A
   * refused whole-order write is answered with current facts, which land here
   * and put the server's order back in charge.
   */
  applyUserConversationFacts(facts: UserConversationFacts): void {
    this.conversationOrder = [...facts.order];
    this.orderVersion = facts.orderVersion;
    const selectionChanged = this.selectedConversationId !== facts.selectedConversationId;
    this.selectedConversationId = facts.selectedConversationId;
    const selected = facts.selectedConversationId ? this.conversations[facts.selectedConversationId] : undefined;
    if (selected) {
      selected.needsAttention = false;
    }
    // A selection made by another device's queue is shared, but is not an
    // instruction to move this reader. Later order-only updates must not replay it.
    if (selectionChanged && !facts.automatic) {
      this.followSelection();
    }
  }

  /**
   * Move the view to the user's selection when another connection set it.
   * Nothing goes back over the wire: the server already holds this selection,
   * and answering with `view_conversation` is the loop the follow must not close.
   */
  private followSelection(): void {
    const target = this.selectedConversationId;
    if (!target || this.viewNavigator?.followsSelection?.() === false || (this.viewedConversationId && !this.canAutoAdvance())) {
      return;
    }
    const decision = followDecision({
      selectedConversationId: target,
      viewedConversationId: this.viewedConversationId,
      knownConversationIds: Object.values(this.conversations)
        .filter((conversation) => conversation.restorable)
        .map((conversation) => conversation.conversationId),
    });
    if (decision === 'navigate') {
      this.switchTo(target);
    }
  }

  /** Record this connection's chosen conversation as the user's selection. The
   *  server clears its attention for every connection of the user (D3) and
   *  turns the others' views to it (D1). */
  selectConversation(conversationId: string, options?: { automatic: boolean }): void {
    this.selectedConversationId = conversationId;
    const conversation = this.conversations[conversationId];
    if (conversation) {
      conversation.needsAttention = false;
    }
    const workspacePath = conversation?.workspacePath;
    const command: ViewConversationCommand = { type: 'view_conversation', conversationId };
    if (options?.automatic) {
      command.automatic = true;
    }
    if (workspacePath) {
      command.workspacePath = workspacePath;
    }
    connection.send(command).catch(() => {});
  }

  /** Move a chip in the local projection only. Returns false when the order
   *  would not change. */
  moveConversation(fromIndex: number, toIndex: number): boolean {
    const ids = this.activeConversations.map((conversation) => conversation.conversationId);
    const next = moveChipOrder(ids, fromIndex, toIndex);
    if (next.every((id, index) => id === ids[index])) {
      return false;
    }
    this.conversationOrder = next;
    return true;
  }

  /** Push the local order as a whole-order write. The acting connection keeps
   *  its own order — the server echoes only to the user's other connections —
   *  and the response carries the next epoch. */
  pushConversationOrder(): void {
    const order = this.activeConversations.map((conversation) => conversation.conversationId);
    connection
      .send({ type: 'reorder_conversations', order, baseVersion: this.orderVersion })
      .then((response) => {
        // A refused write is answered with current facts instead: those arrive
        // as an event and put the server's order back in charge.
        const data = response.data;
        if (isObject(data) && 'accepted' in data && data.accepted === true && 'orderVersion' in data && typeof data.orderVersion === 'number') {
          this.orderVersion = data.orderVersion;
        }
      })
      .catch(() => {});
  }

  private createSubagentRoot(rootConversationId: string): SubagentRootState {
    return {
      rootConversationId,
      nodes: [],
      boards: new TeamBoards(rootConversationId),
      sequence: null,
      ready: false,
      attachments: {},
    };
  }

  private ensureSubagentRoot(rootConversationId: string): SubagentRootState {
    const existing = this.subagentRoots[rootConversationId];
    if (existing) {
      return existing;
    }
    const created = this.createSubagentRoot(rootConversationId);
    this.subagentRoots[rootConversationId] = created;
    return created;
  }

  getSubagentRoot(rootConversationId: string): SubagentRootState | null {
    return this.subagentRoots[rootConversationId] ?? null;
  }

  getSubagentSnapshot(rootConversationId: string): SubagentTopologySnapshot | null {
    const root = this.subagentRoots[rootConversationId];
    if (!root || root.sequence === null) {
      return null;
    }
    const snapshot = { sequence: root.sequence, ready: root.ready, nodes: root.nodes };
    return root.rootCwd !== undefined ? { ...snapshot, rootCwd: root.rootCwd } : snapshot;
  }

  clearSubagentRoot(rootConversationId: string): void {
    const prefix = `${rootConversationId}\u0000`;
    for (const [key, timer] of this.subagentOpenRetries) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        this.subagentOpenRetries.delete(key);
      }
    }
    for (const entries of [this.stalledSubagentOpens, this.pendingSubagentOpens]) {
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) {
          entries.delete(key);
        }
      }
    }
    const root = this.subagentRoots[rootConversationId];
    if (root) {
      for (const attachment of Object.values(root.attachments)) {
        if (!attachment.closed) {
          this.closeSubagentAttachment(root, attachment, 'released');
        }
      }
    }
    const { [rootConversationId]: _removed, ...remaining } = this.subagentRoots;
    this.subagentRoots = remaining;
    const { [rootConversationId]: _selected, ...remainingSelected } = this.selectedSubagentPaths;
    this.selectedSubagentPaths = remainingSelected;
    this.subagentClosedNotices = Object.fromEntries(Object.entries(this.subagentClosedNotices).filter(([key]) => !key.startsWith(prefix)));
    this.subagentResurrectionRequests = Object.fromEntries(Object.entries(this.subagentResurrectionRequests).filter(([key]) => !key.startsWith(prefix)));
  }

  getSubagentAttachment(rootConversationId: string, path: AgentPath): SubagentAttachmentState | null {
    return this.subagentRoots[rootConversationId]?.attachments[subagentPathKey(path)] ?? null;
  }

  getSubagentAttachments(rootConversationId: string): ReadonlyArray<SubagentAttachmentState> {
    return Object.values(this.subagentRoots[rootConversationId]?.attachments ?? {});
  }

  getSelectedSubagentPath(rootConversationId: string): AgentPath | null {
    const path = this.selectedSubagentPaths[rootConversationId];
    return path ? copyAgentPath(path) : null;
  }

  /** The currently selected child surface for one root, if it is still live. */
  getSelectedSubagentAttachment(rootConversationId: string): SubagentAttachmentState | null {
    const path = this.getSelectedSubagentPath(rootConversationId);
    if (!path) {
      return null;
    }
    const attachment = this.getSubagentAttachment(rootConversationId, path);
    return attachment && !attachment.closed ? attachment : null;
  }

  /** Root or selected child surface for the current conversation. */
  get viewedSurface(): ViewedSurface | null {
    const rootConversationId = this.viewedConversationId;
    const conversation = rootConversationId ? this.conversations[rootConversationId] : undefined;
    if (!rootConversationId || !conversation) {
      return null;
    }
    const attachment = this.getSelectedSubagentAttachment(rootConversationId);
    if (!attachment) {
      return { kind: 'root', rootConversationId, conversation };
    }
    return { kind: 'child', rootConversationId, path: copyAgentPath(attachment.path), attachment };
  }

  get viewedSubagentAttachment(): SubagentAttachmentState | null {
    const surface = this.viewedSurface;
    return surface?.kind === 'child' ? surface.attachment : null;
  }

  get viewedSubagentNode(): SubagentNodeSnapshot | null {
    const child = this.viewedSubagentAttachment;
    if (!child) {
      return null;
    }
    const node = this.getSubagentNode(child.rootConversationId, child.path);
    return node?.conversationId === child.conversationId && node.incarnation === child.incarnation ? node : null;
  }

  /** Return the hierarchy node for an attached child, including metadata that
   *  is not present on the borrowed native session snapshot. */
  getSubagentNode(rootConversationId: string, path: AgentPath): SubagentNodeSnapshot | null {
    return this.subagentRoots[rootConversationId]?.nodes.find((node) => sameAgentPath(node.path, path)) ?? null;
  }

  selectSubagentView(rootConversationId: string, path: AgentPath | null): void {
    if (this.viewedConversationId === rootConversationId) {
      this.viewVersion++;
      this.automaticVisit = undefined;
    }
    this.selectedSubagentPaths[rootConversationId] = path ? copyAgentPath(path) : null;
  }

  onSubagentViewClosed(listener: (notice: SubagentViewClosedNotice) => void): () => void {
    this.subagentViewListeners.add(listener);
    return () => this.subagentViewListeners.delete(listener);
  }

  getPendingSubagentResurrection(rootConversationId: string): SubagentViewClosedNotice | null {
    const pending = Object.entries(this.subagentResurrectionRequests).find(([key]) => key.startsWith(`${rootConversationId}\u0000`));
    return pending?.[1] ?? null;
  }

  getSubagentViewClosedNotice(rootConversationId: string, path: AgentPath): SubagentViewClosedNotice | null {
    return this.subagentClosedNotices[this.subagentNoticeKey(rootConversationId, path)] ?? null;
  }

  getLatestSubagentClosedNotice(rootConversationId: string): SubagentViewClosedNotice | null {
    const prefix = `${rootConversationId}\u0000`;
    const notices = Object.entries(this.subagentClosedNotices).filter(([key]) => key.startsWith(prefix));
    return notices.at(-1)?.[1] ?? null;
  }

  requestSubagentResurrection(rootConversationId: string, path: AgentPath, supplied: SubagentResurrectionDraft = {}): void {
    const key = this.subagentNoticeKey(rootConversationId, path);
    const stored = this.subagentClosedNotices[key];
    const node = this.getSubagentNode(rootConversationId, path);
    const attachment = this.getSubagentAttachment(rootConversationId, path);
    const root = this.subagentRoots[rootConversationId];
    const transcriptDraft = draftFromMessages(
      [...(this.conversations[rootConversationId] ? [this.conversations[rootConversationId]] : []), ...Object.values(root?.attachments ?? {})].flatMap(
        (conversation) => conversation.messages,
      ),
      path,
    );
    const nodeDraft: MutableSubagentResurrectionDraft = {};
    if (node) {
      nodeDraft.savedConversationId = node.conversationId;
      if (node.task !== undefined) {
        nodeDraft.task = node.task;
      }
      nodeDraft.channels = [...node.channels];
      if (node.model !== undefined) {
        nodeDraft.model = node.model;
      }
    }
    const attachmentDraft = attachment?.conversationId ? { savedConversationId: attachment.conversationId } : {};
    const resurrection = mergeResurrectionDraft(mergeResurrectionDraft(transcriptDraft, attachmentDraft), mergeResurrectionDraft(nodeDraft, supplied));
    const base: SubagentViewClosedNotice =
      stored ?? (node ? { rootConversationId, path: copyAgentPath(path), reason: 'teardown', node } : { rootConversationId, path: copyAgentPath(path), reason: 'teardown' });
    const notice: SubagentViewClosedNotice = Object.keys(resurrection).length > 0 ? { ...base, resurrection } : base;
    this.subagentResurrectionRequests = { ...this.subagentResurrectionRequests, [key]: notice };
  }

  clearPendingSubagentResurrection(rootConversationId: string, path: AgentPath): void {
    const key = this.subagentNoticeKey(rootConversationId, path);
    if (this.subagentResurrectionRequests[key]) {
      const { [key]: _removed, ...remaining } = this.subagentResurrectionRequests;
      this.subagentResurrectionRequests = remaining;
    }
    if (this.subagentClosedNotices[key]) {
      const { [key]: _removed, ...remaining } = this.subagentClosedNotices;
      this.subagentClosedNotices = remaining;
    }
  }

  private notifySubagentClosed(rootConversationId: string, path: AgentPath, reason: SubagentAttachmentCloseReason, node?: SubagentNodeSnapshot): void {
    const selected = this.selectedSubagentPaths[rootConversationId];
    if (selected && (sameAgentPath(selected, path) || pathStartsWith(path, selected))) {
      this.selectedSubagentPaths[rootConversationId] = null;
    }
    const notice: SubagentViewClosedNotice = node ? { rootConversationId, path: copyAgentPath(path), reason, node } : { rootConversationId, path: copyAgentPath(path), reason };
    if (reason === 'teardown') {
      const key = this.subagentNoticeKey(rootConversationId, path);
      this.subagentClosedNotices = { ...this.subagentClosedNotices, [key]: notice };
    }
    for (const listener of Array.from(this.subagentViewListeners)) {
      try {
        listener(notice);
      } catch (error) {
        console.error('[ConversationRegistry] Subagent view listener error:', error);
      }
    }
  }

  private releaseSubagentAttachmentPayload(attachment: SubagentAttachmentState): void {
    this.clearBashOutputBytes(attachment.conversationId);
    attachment.messages = [];
    attachment.messageKeys = [];
    attachment.messageCount = 0;
    attachment.branchEntryIds = undefined;
    attachment.streamingMessage = null;
    attachment.streamingKey = null;
    attachment.isStreaming = false;
    attachment.lastPositiveStreamingUsage = null;
    attachment.pendingAssistantUsage = null;
    attachment.assistantUsageOverrides = {};
    attachment.toolExecutions = {};
    attachment.bashExecutions = {};
    attachment.panelCards = [];
    attachment.widgetCards = {};
    attachment.downloads = [];
    attachment.optimisticEntries = [];
    attachment.pendingSteeringMessages = [];
  }

  private closeSubagentAttachment(root: SubagentRootState, attachment: SubagentAttachmentState, reason: SubagentAttachmentCloseReason, node?: SubagentNodeSnapshot): void {
    if (attachment.closed) {
      // A topology removal is more specific than an unavailable snapshot that
      // raced it. Update the stored reason without emitting a duplicate notice.
      if (reason === 'teardown') {
        attachment.closeReason = reason;
        this.releaseSubagentAttachmentPayload(attachment);
      }
      return;
    }
    attachment.closed = true;
    attachment.closeReason = reason;
    if (reason === 'teardown' || reason === 'replaced') {
      this.releaseSubagentAttachmentPayload(attachment);
    }
    this.notifySubagentClosed(root.rootConversationId, attachment.path, reason, node);
  }

  private createSubagentAttachment(rootConversationId: string, snapshot: SubagentViewSnapshot): SubagentAttachmentState {
    const node = this.getSubagentNode(rootConversationId, snapshot.path);
    const parent = this.conversations[rootConversationId];
    return {
      ...this.createConversationState(snapshot.childConversationId, node?.cwd ?? parent?.workspacePath ?? '', snapshot.path.at(-1) ?? 'subagent'),
      rootConversationId,
      path: copyAgentPath(snapshot.path),
      incarnation: snapshot.incarnation,
      viewCursor: snapshot.viewCursor,
      closed: false,
    };
  }

  private createConversationState(conversationId: string, workspacePath: string, workspaceName: string): PerConversationState {
    const team = isTeamConversationId(conversationId);
    return {
      conversationId,
      durable: team || undefined,
      team: team || undefined,
      sessionFile: undefined,
      restorable: true,
      cwd: null,
      cwdRevision: 0,
      workspacePath,
      workspaceName: team ? 'Team' : workspaceName,
      workspace: null,
      firstMessage: undefined,
      messages: [],
      isStreaming: false,
      streamingRevision: 0,
      isCompacting: false,
      isNavigatingTree: false,
      treeNavigationSummarizing: false,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      streamingMessage: null,
      streamingKey: null,
      lastPositiveStreamingUsage: null,
      pendingAssistantUsage: null,
      assistantUsageOverrides: {},
      messageKeys: [],
      toolExecutions: {},
      bashExecutions: {},
      autoCompactionEnabled: false,
      messageCount: 0,
      status: 'idle',
      needsAttention: false,
      conflictingProcesses: [],
      conversationName: null,
      extensionTitle: null,
      restoreMode: null,
      isRestoring: false,
      panelCards: [],
      downloads: [],
      widgetCards: {},
      gitBranch: null,
      gitScope: null,
      contextUsage: null,
      lifetimeCostUsd: null,
      draftText: '',
      draftFiles: new DraftFiles(),
      pendingSteeringMessages: [],
      lastBotActivityTimestamp: null,
      optimisticEntries: [],
    };
  }

  firstUserMessage(messages: Array<PimoteAgentMessage>): string | undefined {
    for (const message of messages) {
      if (message.role !== 'user') {
        continue;
      }
      const textContent = message.content.find((c: PimoteMessageContent) => c.type === 'text');
      if (textContent?.text) {
        return attachmentPreview(textContent.text);
      }
    }
    return undefined;
  }

  /** Add an optimistic user message so it renders immediately before the server round-trip.
   *  `clientMessageId` must match the prompt command's id. */
  addOptimisticUserMessage(conversationId: string, text: string, clientMessageId: string, images: ReadonlyArray<string> = []): void {
    const conversation = this.getConversationState(conversationId);
    if (!conversation) {
      return;
    }

    const content: Array<PimoteMessageContent> = [];
    if (text) {
      content.push({ type: 'text', text });
    }
    content.push(...optimisticImageBlocks(images));

    const message: PimoteAgentMessage = { role: 'user', content };
    const key = 'msg-' + this._nextMessageKey++;
    conversation.messages = [...conversation.messages, message];
    conversation.messageKeys = [...conversation.messageKeys, key];
    conversation.optimisticEntries = [...conversation.optimisticEntries, { key, clientMessageId }];
  }

  /** Remove an optimistic user message whose prompt will not echo it
   *  (queued, handled, rejected, or lost with the connection). */
  dropOptimisticUserMessage(conversationId: string, clientMessageId: string): void {
    const conversation = this.getConversationState(conversationId);
    if (!conversation) {
      return;
    }
    const entry = conversation.optimisticEntries.find((e) => e.clientMessageId === clientMessageId);
    if (!entry) {
      return;
    }
    conversation.optimisticEntries = conversation.optimisticEntries.filter((e) => e !== entry);
    const idx = conversation.messageKeys.indexOf(entry.key);
    if (idx === -1) {
      return;
    }
    conversation.messages = conversation.messages.filter((_, i) => i !== idx);
    conversation.messageKeys = conversation.messageKeys.filter((_, i) => i !== idx);
  }

  private resetAssistantUsageTracking(conversation: PerConversationState, clearOverrides = false): void {
    conversation.lastPositiveStreamingUsage = null;
    conversation.pendingAssistantUsage = null;
    if (clearOverrides) {
      conversation.assistantUsageOverrides = {};
    }
  }

  clearAssistantUsageTracking(conversationId: string): void {
    const conversation = this.getConversationState(conversationId);
    if (conversation) {
      this.resetAssistantUsageTracking(conversation, true);
    }
  }

  private rememberStreamingUsage(conversation: PerConversationState, usage: PimoteUsage | undefined): void {
    if (usage === undefined || !conversation.streamingMessage) {
      return;
    }
    // Mutate usage in-place only when numeric fields change so MessageList's
    // displayEntries doesn't re-clone O(N) rows on every streamed delta.
    if (!sameUsage(conversation.streamingMessage.usage, usage)) {
      conversation.streamingMessage.usage = usage;
    }
    if (conversation.streamingMessage.role === 'assistant' && hasPositiveUsage(usage) && !sameUsage(conversation.lastPositiveStreamingUsage ?? undefined, usage)) {
      conversation.lastPositiveStreamingUsage = usage;
    }
  }

  private retainPartialAssistantUsage(conversation: PerConversationState): void {
    if (!conversation.streamingKey || !conversation.lastPositiveStreamingUsage) {
      return;
    }
    if (conversation.streamingMessage?.role !== 'assistant') {
      return;
    }
    conversation.pendingAssistantUsage = {
      key: conversation.streamingKey,
      usage: conversation.lastPositiveStreamingUsage,
    };
  }

  private storeAssistantUsageOverride(conversation: PerConversationState, key: string, usage: PimoteUsage): void {
    conversation.assistantUsageOverrides = {
      ...conversation.assistantUsageOverrides,
      [key]: usage,
    };
  }

  private persistDraft(conversation: PerConversationState): void {
    if (!conversation.conversationId.startsWith('pending-')) {
      setConversationDraft(conversation.conversationId, { text: conversation.draftText, openReply: conversation.draftOpenReply });
    }
  }

  /** Restore client-owned composer state when a conversation is adopted after a
   * page reload. Existing in-memory entries are never overwritten. */
  hydrateConversationDraft(conversationId: string): void {
    const conversation = this.getConversationState(conversationId);
    if (!conversation) {
      return;
    }
    const draft = getConversationDraft(conversationId, connection.serverId);
    conversation.draftText = draft.text;
    conversation.draftOpenReply = draft.openReply;
  }

  setDraftOpenReply(conversationId: string, source: string | undefined): void {
    const conversation = this.getConversationState(conversationId);
    if (!conversation || conversation.draftOpenReply === source) {
      return;
    }
    conversation.draftOpenReply = source;
    this.persistDraft(conversation);
  }

  /** Save draft text for a conversation and optionally notify a mounted composer. */
  setDraftText(conversationId: string, text: string, options?: { notify?: boolean }): void {
    const conversation = this.getConversationState(conversationId);
    if (conversation) {
      delete conversation.interruptedCompact;
      conversation.draftText = text;
      if (!text) {
        conversation.draftOpenReply = undefined;
      }
      this.persistDraft(conversation);
    }
    if (options?.notify !== false) {
      setEditorText(conversationId, text);
    }
  }

  // A lost reply isn't a failed compact. A successful one replaces the summary
  // even when the reconnect snapshot carries no compaction reason.
  private reconcileInterruptedCompact(conversationId: string): void {
    const conversation = this.getConversationState(conversationId);
    if (!conversation?.interruptedCompact || conversation.isCompacting) {
      return;
    }
    const pending = conversation.interruptedCompact;
    delete conversation.interruptedCompact;
    const summaryId = conversation.messages.find((message) => message.role === 'compactionSummary')?.entryId;
    if (summaryId === pending.previousSummaryId && !conversation.draftText && !conversation.draftFiles.items.length) {
      this.setDraftText(conversation.conversationId, pending.text);
    }
  }

  private applySubagentHierarchySnapshot(event: SubagentSnapshotEvent): void {
    if (!isReadonlyArrayValue(event.nodes) || typeof event.sequence !== 'number') {
      return;
    }
    const root = this.ensureSubagentRoot(event.conversationId);
    const becameReady = !root.ready && event.ready === true;
    root.sequence = event.sequence;
    root.ready = event.ready === true;
    root.rootCwd = event.rootCwd;
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- temporary index for matching the incoming snapshot
    const previous = new Map(root.nodes.map((node) => [subagentPathKey(node.path), node]));
    root.nodes = event.nodes.map((node) => copyNode(node, previous.get(subagentPathKey(node.path)), event.sequence));
    this.reconcileSubagentAttachments(root);
    if (becameReady) {
      this.resumeWaitingViewOpens(root.rootConversationId);
    }
  }

  /** The provider is ready: open every view the user still wants that waits for a retry or ran out of retries. */
  private resumeWaitingViewOpens(rootConversationId: string): void {
    for (const view of this.userViews) {
      if (view.rootConversationId !== rootConversationId) {
        continue;
      }
      const key = this.subagentNoticeKey(rootConversationId, view.path);
      const attachment = this.getSubagentAttachment(rootConversationId, view.path);
      const waiting = this.subagentOpenRetries.has(key) || this.stalledSubagentOpens.has(key);
      if (this.pendingSubagentCloses.has(key) || (attachment && !attachment.closed && !waiting)) {
        continue;
      }
      void this.openSubagentView(rootConversationId, view.path, false);
    }
  }

  /** Close attachments whose child is gone or replaced. Absence is final only once the provider is ready. */
  private reconcileSubagentAttachments(root: SubagentRootState): void {
    for (const attachment of Object.values(root.attachments)) {
      if (attachment.closed) {
        continue;
      }
      const node = root.nodes.find((candidate) => sameAgentPath(candidate.path, attachment.path));
      if (!node) {
        if (root.ready) {
          this.closeSubagentAttachment(root, attachment, 'unavailable');
        }
      } else if (node.incarnation !== attachment.incarnation) {
        this.closeSubagentAttachment(root, attachment, 'replaced');
      } else if (
        (attachment.viewGeneration === undefined || attachment.awaitingViewReconnect) &&
        attachment.cwdAwaitingGeneration === undefined &&
        (node.conversationId !== attachment.conversationId || attachment.cwdAwaitingRebind !== undefined)
      ) {
        this.awaitSubagentCwdRebind(attachment, node.conversationId);
      }
    }
  }

  private awaitSubagentCwdRebind(attachment: SubagentAttachmentState, conversationId: string): void {
    if (attachment.cwdAwaitingRebind !== conversationId) {
      attachment.cwdAwaitingRebind = conversationId;
      this.applyCwd(attachment, undefined);
    }
  }

  private applySubagentTopologyEvent(event: WireSubagentTopologyEvent): void {
    const root = this.ensureSubagentRoot(event.conversationId);
    // A snapshot already includes every event at or below its sequence.
    if (root.sequence !== null && event.sequence <= root.sequence) {
      return;
    }
    root.sequence = event.sequence;
    this.applySubagentNodeEvent(root, event);
  }

  private applySubagentNodeEvent(root: SubagentRootState, event: WireSubagentTopologyEvent): void {
    switch (event.kind) {
      case 'node_added':
      case 'node_updated': {
        const index = root.nodes.findIndex((candidate) => sameAgentPath(candidate.path, event.node.path));
        const copy = copyNode(event.node, root.nodes[index], event.sequence);
        if (index >= 0) {
          root.nodes[index] = copy;
        } else {
          root.nodes = [...root.nodes, copy];
        }
        const attachment = root.attachments[subagentPathKey(copy.path)];
        if (
          attachment &&
          !attachment.closed &&
          attachment.incarnation === copy.incarnation &&
          (attachment.viewGeneration === undefined || attachment.awaitingViewReconnect) &&
          attachment.cwdAwaitingGeneration === undefined &&
          (attachment.conversationId !== copy.conversationId || attachment.cwdAwaitingRebind !== undefined)
        ) {
          this.awaitSubagentCwdRebind(attachment, copy.conversationId);
        }
        return;
      }
      case 'runtime_replaced': {
        const index = root.nodes.findIndex((candidate) => sameAgentPath(candidate.path, event.path) && candidate.incarnation === event.incarnation);
        if (index >= 0) {
          root.nodes[index] = { ...root.nodes[index], conversationId: event.newConversationId };
        }
        const attachment = root.attachments[subagentPathKey(event.path)];
        if (
          attachment &&
          !attachment.closed &&
          attachment.incarnation === event.incarnation &&
          (attachment.viewGeneration === undefined || attachment.awaitingViewReconnect) &&
          attachment.cwdAwaitingGeneration === undefined &&
          (attachment.conversationId === event.oldConversationId || attachment.cwdAwaitingRebind === event.oldConversationId)
        ) {
          this.awaitSubagentCwdRebind(attachment, event.newConversationId);
        }
        return;
      }
      case 'ready': {
        const becameReady = !root.ready;
        root.ready = true;
        this.reconcileSubagentAttachments(root);
        if (becameReady) {
          this.resumeWaitingViewOpens(root.rootConversationId);
        }
        return;
      }
      case 'node_removed': {
        const removedPath = event.node.path;
        const reason: SubagentAttachmentCloseReason = event.reason === 'removed' ? 'teardown' : 'unavailable';
        const notice: SubagentViewClosedNotice = {
          rootConversationId: root.rootConversationId,
          path: copyAgentPath(removedPath),
          reason,
          node: event.node,
        };
        this.subagentClosedNotices = { ...this.subagentClosedNotices, [this.subagentNoticeKey(root.rootConversationId, removedPath)]: notice };
        root.nodes = root.nodes.filter((node) => !pathStartsWith(removedPath, node.path));
        for (const attachment of Object.values(root.attachments)) {
          if (pathStartsWith(removedPath, attachment.path)) {
            this.closeSubagentAttachment(root, attachment, reason, event.node);
          }
        }
        return;
      }
      default:
        return;
    }
  }

  /** Replace a call's card with its final value from a buffered native event. `null` removes it. */
  private applyFinalPresentation(conversation: PerConversationState, toolCallId: string, presentation: PimoteSubagentPresentation | null): void {
    applyPresentationUpdate(conversation, presentation === null ? { toolCallId } : { toolCallId, presentation });
  }

  private applySubagentViewGeneration(event: SubagentViewGenerationEvent): void {
    if (typeof event.viewGeneration !== 'string' || event.viewGeneration.length === 0) {
      return;
    }
    const attachment = this.getSubagentAttachment(event.conversationId, event.path);
    if (!attachment || attachment.closed || attachment.incarnation !== event.incarnation) {
      return;
    }
    if (attachment.viewGeneration === event.viewGeneration && attachment.cwdAwaitingGeneration === undefined) {
      attachment.awaitingViewReconnect = false;
      return;
    }
    attachment.awaitingViewReconnect = false;
    if (attachment.cwdAwaitingGeneration !== event.viewGeneration) {
      attachment.cwdAwaitingGeneration = event.viewGeneration;
      this.applyCwd(attachment, undefined);
    }
    this.awaitSubagentCwdRebind(attachment, event.childConversationId);
  }

  /** Apply one authoritative child snapshot. The server sends it ahead of the open response. */
  private applySubagentViewSnapshot(snapshot: SubagentViewSnapshot): SubagentAttachmentState | null {
    const root = this.ensureSubagentRoot(snapshot.conversationId);
    const key = subagentPathKey(snapshot.path);
    const current = root.attachments[key];
    const rebind = current !== undefined && (current.conversationId !== snapshot.childConversationId || current.incarnation !== snapshot.incarnation);
    const sameIncarnation = current?.incarnation === snapshot.incarnation;
    if (current && sameIncarnation && !current.closed) {
      if (current.cwdAwaitingRebind !== undefined && snapshot.childConversationId !== current.cwdAwaitingRebind) {
        return current;
      }
      const generation = current.cwdAwaitingGeneration ?? (current.awaitingViewReconnect ? undefined : current.viewGeneration);
      if (generation !== undefined && snapshot.viewGeneration !== generation) {
        return current;
      }
    }
    const changedGeneration = current?.cwdAwaitingGeneration !== undefined && current.cwdAwaitingGeneration !== current.viewGeneration;
    // An equal cursor still replaces: presentation updates change the view without a cursor.
    if (current && !current.closed && !rebind && !current.awaitingViewReconnect && !changedGeneration && snapshot.viewCursor < current.viewCursor) {
      return current;
    }
    const ambiguousRebind = current && !current.closed && sameIncarnation && !rebind && current.cwdAwaitingRebind !== undefined && current.cwdAwaitingGeneration === undefined;
    const attachment = current && !rebind ? current : this.createSubagentAttachment(snapshot.conversationId, snapshot);
    attachment.draftText = current?.draftText ?? attachment.draftText;
    attachment.draftOpenReply = current?.draftOpenReply;
    attachment.draftFiles = current?.draftFiles ?? attachment.draftFiles;
    attachment.incarnation = snapshot.incarnation;
    attachment.conversationId = snapshot.childConversationId;
    attachment.viewCursor = snapshot.viewCursor;
    attachment.closed = false;
    attachment.viewGeneration = snapshot.viewGeneration;
    attachment.awaitingViewReconnect = false;
    attachment.cwdAwaitingGeneration = undefined;
    if (!ambiguousRebind) {
      attachment.cwdAwaitingRebind = undefined;
    }
    attachment.closeReason = undefined;
    root.attachments[key] = attachment;
    if (!current) {
      this.hydrateConversationDraft(snapshot.childConversationId);
    }
    const state = ambiguousRebind ? { ...snapshot.state, cwd: undefined } : snapshot.state;
    this.applyConversationEvent(attachment, { ...snapshot, state, type: 'full_resync', conversationId: snapshot.childConversationId });
    return this.getSubagentAttachment(snapshot.conversationId, snapshot.path);
  }

  private applySubagentViewEvent(event: SubagentViewEvent): void {
    const attachment = this.getSubagentAttachment(event.conversationId, event.path);
    if (!attachment || attachment.closed || event.childConversationId !== attachment.conversationId) {
      return;
    }
    if (event.incarnation && attachment.incarnation !== event.incarnation) {
      return;
    }
    const generation = attachment.cwdAwaitingGeneration ?? (attachment.awaitingViewReconnect ? undefined : attachment.viewGeneration);
    if (generation !== undefined && event.viewGeneration !== generation) {
      return;
    }
    const ephemeral = !('cursor' in event.event) || typeof event.event.cursor !== 'number';
    if (event.viewCursor < attachment.viewCursor || (event.viewCursor === attachment.viewCursor && !ephemeral && event.event.type !== 'connection_restored')) {
      return;
    }
    if (attachment.cwdAwaitingGeneration !== undefined && event.event.type === 'connection_restored') {
      attachment.viewGeneration = attachment.cwdAwaitingGeneration;
      attachment.cwdAwaitingGeneration = undefined;
      attachment.cwdAwaitingRebind = undefined;
    } else if (attachment.awaitingViewReconnect && event.event.type === 'connection_restored') {
      attachment.viewGeneration = event.viewGeneration;
      attachment.awaitingViewReconnect = false;
    }
    if (attachment.cwdAwaitingRebind !== undefined && event.event.type === 'full_resync') {
      this.applyConversationEvent(attachment, { ...event.event, state: { ...event.event.state, cwd: undefined } });
    } else if (attachment.cwdAwaitingRebind !== undefined && event.event.type === 'connection_restored' && event.event.state) {
      this.applyConversationEvent(attachment, { ...event.event, state: { ...event.event.state, cwd: undefined } });
    } else {
      this.applyConversationEvent(attachment, event.event);
    }
    if (event.event.type === 'buffered_events') {
      for (const buffered of event.event.events) {
        if ('cursor' in buffered && typeof buffered.cursor === 'number') {
          attachment.viewCursor = Math.max(attachment.viewCursor, buffered.cursor);
        }
      }
    } else if ('cursor' in event.event && typeof event.event.cursor === 'number') {
      attachment.viewCursor = Math.max(attachment.viewCursor, event.event.cursor);
    }
  }

  prepareSubagentViewsForReconnect(): void {
    for (const root of Object.values(this.subagentRoots)) {
      for (const attachment of Object.values(root.attachments)) {
        attachment.awaitingViewReconnect = true;
        attachment.cwdAwaitingGeneration = undefined;
        attachment.cwdAwaitingRebind = undefined;
        this.applyCwd(attachment, undefined);
      }
    }
  }

  private applySubagentViewClosed(event: SubagentViewClosedEvent): void {
    const root = this.ensureSubagentRoot(event.conversationId);
    const attachment = root.attachments[subagentPathKey(event.path)];
    if (!attachment) {
      return;
    }
    const node = root.nodes.find((candidate) => sameAgentPath(candidate.path, event.path));
    this.closeSubagentAttachment(root, attachment, event.reason, node);
  }

  /** Prepend recovered queued messages to a conversation's draft and show it in the composer. */
  restoreQueuedDrafts(conversationId: string, queued: ReadonlyArray<string>, images: ReadonlyArray<string> = []): void {
    // A full resync can replace the conversation object while a request is in flight.
    // Read the current snapshot and draft only when restoring.
    const conversation = this.getConversationState(conversationId);
    if (!conversation || (queued.length === 0 && images.length === 0)) {
      return;
    }
    if (images.length > 0) {
      conversation.chatDraftImages = [...images, ...(conversation.chatDraftImages ?? [])];
    }
    this.setDraftText(conversationId, joinDrafts([...queued, conversation.draftText]));
  }

  async recallChatMessage(conversationId: string, pending: ChatPendingMessage): Promise<void> {
    const response = await this.sendSurfaceCommand(conversationId, { type: 'recall_chat_message', submissionId: pending.submissionId });
    if (!response.success) {
      throw new Error(response.error ?? 'Could not recall message');
    }

    this.restoreQueuedDrafts(conversationId, [pending.message], pending.images);
  }

  handleEvent(input: PimoteEvent): void {
    const event = input;
    const conversationId = 'conversationId' in event ? event.conversationId : undefined;

    // buffered_events: iterate root sub-events. Child-view events never enter
    // this envelope and therefore never advance root replay state.
    if (event.type === 'buffered_events') {
      const buffered = event;
      for (const subEvent of buffered.events) {
        this.handleEvent(subEvent);
      }
      return;
    }

    // Hierarchy and child surfaces are independent of root URL/conversation state.
    // Process them before looking up `conversations[conversationId]` so a snapshot that
    // races an open response is not discarded.
    if (event.type === 'subagent_boards') {
      this.ensureSubagentRoot(event.conversationId).boards.reconcile(event.boards);
      return;
    }
    if (event.type === 'subagent_board_post') {
      this.subagentRoots[event.conversationId]?.boards.receive(event.post);
      return;
    }
    if (event.type === 'subagent_step') {
      return;
    }
    if (event.type === 'subagent_snapshot') {
      this.applySubagentHierarchySnapshot(event);
      return;
    }
    if (event.type === 'subagent_event') {
      this.applySubagentTopologyEvent(event);
      return;
    }
    if (event.type === 'subagent_view_snapshot' || event.type === 'subagent_view_event' || event.type === 'subagent_view_generation') {
      if (!this.conversations[event.conversationId] || this.pendingSubagentCloses.has(this.subagentNoticeKey(event.conversationId, event.path))) {
        return;
      }
      if (event.type === 'subagent_view_snapshot') {
        this.applySubagentViewSnapshot(event);
      } else if (event.type === 'subagent_view_generation') {
        this.applySubagentViewGeneration(event);
      } else {
        this.applySubagentViewEvent(event);
      }
      return;
    }
    if (event.type === 'subagent_view_closed') {
      this.applySubagentViewClosed(event);
      return;
    }
    if (!conversationId) {
      return;
    }
    const conversation = this.getConversationState(conversationId);
    if (conversation) {
      this.applyConversationEvent(conversation, event);
    }
  }

  private applyConversationEvent(conversation: PerConversationState, event: PimoteEvent): void {
    const conversationId = conversation.conversationId;
    if (event.type === 'buffered_events') {
      for (const item of event.events) {
        this.applyConversationEvent(conversation, item);
      }
      return;
    }

    switch (event.type) {
      case 'connection_restored':
        if (event.state) {
          this.applyRuntimeState(conversation, event.state);
          this.reconcileInterruptedCompact(conversationId);
          if (!event.state.isStreaming) {
            cancelPendingCodemodeExecutions(conversation.toolExecutions);
          }
        } else {
          this.applyCwd(conversation, undefined);
        }
        break;
      case 'agent_start':
        conversation.streamingRevision++;
        conversation.status = 'working';
        conversation.isStreaming = true;
        break;

      case 'conversation_chat':
        if (!isSubagentAttachmentState(conversation)) {
          conversation.chat = event.chat;
        }
        break;

      case 'queue_update':
        // The SDK publishes this snapshot before consumed-message events and
        // after clearQueue. Abort responses restore drafts, not live queues.
        conversation.pendingSteeringMessages = conversation.durable ? [...event.steering, ...event.followUp] : [...event.steering];
        break;

      case 'queued_drafts_restored':
        // Another client aborted the conversation. Restore only the messages this client sent.
        {
          const drafts = event;
          this.restoreQueuedDrafts(conversationId, [...drafts.steering, ...drafts.followUp], drafts.images);
        }
        break;

      case 'auto_retry_end': {
        // success:true is followed immediately by a fresh agent_start for the
        // retried attempt — no-op so the working state doesn't flicker.
        // success:false is the terminal signal we get when a retry is
        // user-aborted during the backoff sleep: the SDK fires no subsequent
        // agent_end in that path (the prior agent_end already went out as
        // willRetry:true, which we intentionally ignored). Without handling
        // this here, isStreaming would stay true forever and the Abort button
        // would appear to do nothing. Treat success:false as terminal.
        const retryEvent = event;
        if (retryEvent.success) {
          break;
        }
        conversation.streamingRevision++;
        conversation.status = 'idle';
        conversation.isStreaming = false;
        this.retainPartialAssistantUsage(conversation);
        conversation.streamingMessage = null;
        conversation.streamingKey = null;
        conversation.lastPositiveStreamingUsage = null;
        if (!this.userIsLookingAt(conversationId)) {
          conversation.needsAttention = true;
        }
        break;
      }

      case 'agent_settled': {
        // Authoritative idle boundary: raised only when the conversation is genuinely
        // quiescent (no active run, retry, auto-compaction, or queued
        // continuation). This — not the terminal `agent_end` — drives the idle
        // status transition, so the UI stays "working" continuously through a
        // retry, compaction, or queued follow-up instead of flickering
        // working→idle→working. Content cleanup (clearing the stray streaming
        // placeholder, entry IDs, meta) happens on `agent_end` below.
        conversation.streamingRevision++;
        conversation.status = 'idle';
        conversation.isStreaming = false;
        cancelPendingCodemodeExecutions(conversation.toolExecutions);
        // Native recordBashResult() defers persistence while the model is
        // streaming. Promote those completed transient entries only after the
        // SDK's settled boundary, preserving assistant/message ordering.
        this.flushCompletedBash(conversationId);
        // A user-aborted settle needs no attention flag: the abort came from
        // whoever was engaged with the conversation.
        const settledEvent = event;
        if (settledEvent.meta) {
          this.applyMeta(conversation, settledEvent.meta);
        }
        const settledAborted = settledEvent.aborted === true;
        if (!this.userIsLookingAt(conversationId) && !settledAborted) {
          conversation.needsAttention = true;
        }
        break;
      }

      case 'agent_end': {
        const endEvent = event;
        cancelPendingCodemodeExecutions(conversation.toolExecutions);
        // A `willRetry` agent_end is not a real end — the SDK detected a
        // retryable error and will re-run the prompt after backoff (a fresh
        // agent_start follows). Skipping it avoids dropping the in-flight
        // streaming message mid-retry. The idle status transition is driven by
        // `agent_settled`, not here — this branch only does per-attempt content
        // cleanup for a genuine (non-retry) end.
        if (endEvent.willRetry) {
          break;
        }
        // Clear any in-flight streaming message. The SDK does not emit message_end
        // for a partial message when a run ends abnormally (e.g. user abort during a
        // thinking block), so without this the streaming placeholder would linger
        // indefinitely and the UI would continue to look "streaming".
        this.retainPartialAssistantUsage(conversation);
        conversation.streamingMessage = null;
        conversation.streamingKey = null;
        conversation.lastPositiveStreamingUsage = null;
        // Apply entry IDs so navigation targets work on messages received via streaming.
        if (endEvent.messageEntryIds) {
          hydrateMessageEntryIds(conversation, endEvent.messageEntryIds);
        }
        break;
      }

      case 'turn_end': {
        const turnEnd = event;
        if (turnEnd.meta) {
          this.applyMeta(conversation, turnEnd.meta);
        }
        break;
      }

      case 'conversation_meta_updated':
        this.applyMeta(conversation, event.meta);
        return;

      case 'message_start': {
        const start = event;
        // Chat user rows arrive complete and can post while an assistant is still streaming.
        if (conversation.chat && start.role === 'user') {
          break;
        }
        // Our own prompt's echo: its optimistic entry is already displayed.
        if (start.role === 'user' && start.clientMessageId !== undefined && conversation.optimisticEntries.some((e) => e.clientMessageId === start.clientMessageId)) {
          break;
        }
        // Pi emits a second assistant start with an all-zero usage snapshot for
        // an abort or provider error. Keep the prior positive snapshot until
        // that terminal message can receive the client-only fallback.
        const previousPositiveUsage = conversation.lastPositiveStreamingUsage;
        this.resetAssistantUsageTracking(conversation);
        conversation.streamingKey = 'msg-' + this._nextMessageKey++;
        const streamingMessage: StreamingMessage = { role: start.role, content: [] };
        if (start.customType) {
          streamingMessage.customType = start.customType;
        }
        if (start.display !== undefined) {
          streamingMessage.display = start.display;
        }
        conversation.streamingMessage = streamingMessage;
        if (start.role === 'assistant' && previousPositiveUsage && isZeroUsage(start.usage)) {
          conversation.lastPositiveStreamingUsage = previousPositiveUsage;
        }
        this.rememberStreamingUsage(conversation, start.usage);
        break;
      }

      case 'message_update': {
        const update = event;
        if (!conversation.streamingMessage) {
          break;
        }
        if (update.subtype === 'start') {
          const block: PimoteMessageContent = { type: update.content.type, text: '', streaming: true };
          if (update.content.type === 'tool_call') {
            block.toolCallId = update.toolCallId;
            block.toolName = update.toolName;
          }
          conversation.streamingMessage.content[update.contentIndex] = block;
          if (conversation.streamingKey) {
            reserveCodemodeParents(conversation, [block]);
          }
          rememberCodemodeParents(conversation.toolExecutions, conversation.streamingKey, [block]);
        } else if (update.subtype === 'delta') {
          const block = conversation.streamingMessage.content[update.contentIndex];
          if (block) {
            block.text = (block.text ?? '') + update.content.text;
          }
        } else if (update.subtype === 'end') {
          const block = conversation.streamingMessage.content[update.contentIndex];
          if (block) {
            block.streaming = false;
          }
        }
        this.rememberStreamingUsage(conversation, update.usage);
        break;
      }

      case 'custom_entry': {
        // The saved entry precedes any user message that has not echoed yet.
        const index = firstOptimisticRow(conversation);
        conversation.messages = [...conversation.messages.slice(0, index), event.message, ...conversation.messages.slice(index)];
        conversation.messageKeys = [...conversation.messageKeys.slice(0, index), 'msg-' + this._nextMessageKey++, ...conversation.messageKeys.slice(index)];
        conversation.messageCount++;
        break;
      }

      case 'message_end': {
        const end = event;
        const message: PimoteAgentMessage = end.message;
        const partialUsage = conversation.lastPositiveStreamingUsage ?? conversation.pendingAssistantUsage?.usage;
        let insertedKey: string | null = null;
        const independentRow =
          conversation.team ||
          (message.role === 'user' &&
            (message.author !== undefined || message.submissionId !== undefined || (Boolean(conversation.chat) && conversation.streamingMessage?.role !== 'user')));
        if (message.submissionId !== undefined) {
          const submissionIndex = conversation.messages.findIndex((row) => row.submissionId === message.submissionId);
          if (submissionIndex !== -1) {
            conversation.messages[submissionIndex] = message;
            break;
          }
        }

        // Reconcile optimistic entries. The server stamps a started prompt's
        // user echo with the sender's clientMessageId, so our own echo
        // replaces its entry in place. Server events arrive in transcript
        // order, so any other confirmed message (a foreign user message or an
        // assistant turn) belongs ahead of every still-unconfirmed entry.
        const ownEntry =
          message.role === 'user' && end.clientMessageId !== undefined ? conversation.optimisticEntries.find((e) => e.clientMessageId === end.clientMessageId) : undefined;
        const ownIdx = ownEntry ? conversation.messageKeys.indexOf(ownEntry.key) : -1;
        if (ownEntry && ownIdx !== -1) {
          const newMessages = [...conversation.messages];
          newMessages[ownIdx] = message;
          conversation.messages = newMessages;
          conversation.optimisticEntries = conversation.optimisticEntries.filter((e) => e !== ownEntry);
          // The echo's message_start was skipped, so no placeholder exists for
          // it. Clear streaming state only for a user placeholder from an
          // unskipped start — never an assistant placeholder streaming across
          // a mid-run user echo (steering).
          if (conversation.streamingMessage?.role === 'user') {
            conversation.streamingMessage = null;
            conversation.streamingKey = null;
          }
        } else {
          // Untrack entries whose key is gone (key desync): they must not
          // shift insert positions. A resync rebuild repairs the transcript.
          conversation.optimisticEntries = conversation.optimisticEntries.filter((e) => conversation.messageKeys.includes(e.key));
          const insertIdx = firstOptimisticRow(conversation);
          conversation.messages = [...conversation.messages.slice(0, insertIdx), message, ...conversation.messages.slice(insertIdx)];
          // Always place a key in lockstep with messages. If streamingKey is
          // null here (e.g. agent_end cleared it before message_end, or
          // message_end arrived without a preceding message_start), falling
          // through without a key would desync messages/messageKeys by 1 and
          // poison this conversation — every subsequent optimistic-user reconcile
          // would resolve to the wrong index, clobbering the previous
          // assistant message and duplicating the user message in the UI.
          const key = (independentRow ? null : conversation.streamingKey) ?? 'msg-' + this._nextMessageKey++;
          insertedKey = key;
          if (!independentRow && !conversation.streamingKey) {
            console.error('[conversation-desync] message_end without streamingKey', {
              conversationId,
              cursor: end.cursor,
              role: message.role,
              messagesLen: conversation.messages.length,
              keysLen: conversation.messageKeys.length,
            });
          }
          conversation.messageKeys = [...conversation.messageKeys.slice(0, insertIdx), key, ...conversation.messageKeys.slice(insertIdx)];
          if (!independentRow) {
            conversation.streamingMessage = null;
            conversation.streamingKey = null;
          }
        }
        if (message.role === 'assistant') {
          if (insertedKey) {
            reserveCodemodeParents(conversation, message.content);
          }
          rememberCodemodeParents(conversation.toolExecutions, insertedKey, message.content);
          if (!hasPositiveUsage(message.usage) && (message.aborted === true || message.errorMessage !== undefined) && insertedKey && partialUsage) {
            this.storeAssistantUsageOverride(conversation, insertedKey, partialUsage);
          }
          conversation.lastPositiveStreamingUsage = null;
          conversation.pendingAssistantUsage = null;
        }
        // Teams have no agent_settled event. A post can also echo from another tab without a clientMessageId.
        if (conversation.team && !ownEntry && !this.userIsLookingAt(conversationId)) {
          const mine = message.role === 'user' && (message.author?.id ?? message.username) === userIdentity.connectionName;
          if (!mine) {
            conversation.needsAttention = true;
          }
        }
        conversation.messageCount++;
        // Capture firstMessage from first user message
        if (message.role === 'user' && conversation.firstMessage === undefined) {
          const textContent = message.content.find((c: PimoteMessageContent) => c.type === 'text');
          if (textContent && textContent.text) {
            conversation.firstMessage = attachmentPreview(textContent.text);
          }
        }
        // toolResult messages carry the canonical completion data — update toolExecutions
        if (message.role === 'toolResult') {
          this.applyToolResults(conversation, message);
          const answered = message.content.find((block) => block.type === 'tool_result')?.toolCallId;
          if (end.toolCallPresentation !== undefined && answered !== undefined) {
            this.applyFinalPresentation(conversation, answered, end.toolCallPresentation);
          }
        }
        break;
      }

      case 'bash_execution_update': {
        this.updateBash(conversationId, event);
        break;
      }

      case 'presentation_update':
        applyPresentationUpdate(conversation, event);
        break;

      case 'tool_execution_start':
        reserveToolExecutionKey(conversation, event.toolCallId);
        startToolExecution(conversation.toolExecutions, event.toolCallId, event.toolName, event.args);
        break;

      case 'codemode_call_update': {
        const { parentToolCallId, call } = event;
        if (typeof parentToolCallId !== 'string' || !isCodemodeCall(call)) {
          break;
        }
        reserveToolExecutionKey(conversation, parentToolCallId);
        const record = conversation.toolExecutions[parentToolCallId] ?? createToolExecution('codemode', undefined, 'running');
        if (!record.codemodeCallsByMessageKey && (record.name === 'codemode' || record.name === '')) {
          record.name = 'codemode';
          if (record.status === 'pending') {
            record.status = 'running';
          }
          record.codemodeCalls = upsertCodemodeCall(record.codemodeCalls ?? [], call);
          conversation.toolExecutions[parentToolCallId] = record;
        }
        break;
      }

      case 'tool_execution_update': {
        const upd = event;
        const call = Object.hasOwn(conversation.toolExecutions, upd.toolCallId) ? conversation.toolExecutions[upd.toolCallId] : undefined;
        if (call && upd.replace) {
          call.partialResult = upd.content.slice(-MAX_TOOL_PARTIAL_CHARS);
        } else if (call && call.partialResult.length < MAX_TOOL_PARTIAL_CHARS) {
          const remaining = MAX_TOOL_PARTIAL_CHARS - call.partialResult.length;
          call.partialResult += upd.content.slice(0, remaining);
        }
        break;
      }

      case 'tool_execution_end': {
        const end = event;
        const call = Object.hasOwn(conversation.toolExecutions, end.toolCallId) ? conversation.toolExecutions[end.toolCallId] : undefined;
        if (call) {
          call.status = 'completed';
          // The wire end event carries the full SDK AgentToolResult
          // ({content, details, structuredContent}); reduce it to display text
          // plus the structured payload so live and replayed rendering match.
          const reduced = reduceEndEventResult(end.result);
          call.result = reduced.text;
          if (reduced.data !== undefined) {
            call.data = reduced.data;
          }
          call.isError = end.isError;
          if (end.durationMs !== undefined) {
            call.durationMs = end.durationMs;
          }
          if (call.name === 'codemode') {
            const details = isObject(end.result) && 'details' in end.result ? end.result.details : reduced.data;
            finishCodemodeExecution(call, end.toolCallId, details);
          }
        }
        break;
      }

      case 'auto_compaction_start':
        conversation.isCompacting = true;
        break;

      case 'auto_compaction_end': {
        conversation.isCompacting = false;
        const compacted = event;
        if (!compacted.willRetry && (compacted.aborted || compacted.errorMessage)) {
          this.reconcileInterruptedCompact(conversationId);
        }
        if (compacted.meta) {
          this.applyMeta(conversation, compacted.meta);
        }
        break;
      }

      case 'tree_navigation_start':
        conversation.isNavigatingTree = true;
        conversation.branchEntryIds = undefined;
        conversation.treeNavigationSummarizing = event.summarizing;
        break;

      case 'tree_navigation_end':
        conversation.isNavigatingTree = false;
        conversation.treeNavigationSummarizing = false;
        break;

      case 'full_resync': {
        const resync = event;
        const state: ConversationState = resync.state;
        const messages: Array<PimoteAgentMessage> = resync.messages;
        const rebuilt = this.createConversationState(conversation.conversationId, conversation.workspacePath, conversation.workspaceName);
        if (resync.reason === 'compaction') {
          rebuilt.bashExecutions = conversation.bashExecutions;
        } else {
          this.clearBashOutputBytes(conversationId);
        }
        rebuilt.draftText = conversation.draftText;
        rebuilt.interruptedCompact = conversation.interruptedCompact;
        rebuilt.draftOpenReply = conversation.draftOpenReply;
        rebuilt.draftFiles = conversation.draftFiles;
        rebuilt.submittedDoneRevision = conversation.submittedDoneRevision;
        if (conversation.chatDraftImages !== undefined) {
          rebuilt.chatDraftImages = conversation.chatDraftImages;
        }
        if (resync.chat !== undefined && !isSubagentAttachmentState(conversation)) {
          rebuilt.chat = resync.chat;
        }
        rebuilt.extensionTitle = conversation.extensionTitle;
        rebuilt.restoreMode = conversation.restoreMode;
        rebuilt.isRestoring = conversation.isRestoring;
        rebuilt.isSwitchingHarness = conversation.isSwitchingHarness;
        rebuilt.transcriptLoaded = true;
        rebuilt.workspace = conversation.workspace;
        rebuilt.archived = conversation.archived;
        rebuilt.archivedTask = conversation.archivedTask;
        rebuilt.durable = conversation.durable;
        rebuilt.team = conversation.team;
        if (conversation.team) {
          rebuilt.needsAttention = conversation.needsAttention;
        }
        rebuilt.contextUsage = state.contextUsage !== undefined ? state.contextUsage : conversation.contextUsage;
        rebuilt.tokenUsage = state.tokenUsage;
        rebuilt.lifetimeCostUsd = conversation.lifetimeCostUsd;
        rebuilt.backgroundCostUsd = conversation.backgroundCostUsd;
        if (conversation.usageBreakdown !== undefined) {
          rebuilt.usageBreakdown = conversation.usageBreakdown;
        }
        rebuilt.gitBranch = conversation.gitBranch;
        rebuilt.gitScope = conversation.gitScope;
        rebuilt.pendingSteeringMessages = [...(resync.pendingSteeringMessages ?? conversation.pendingSteeringMessages)];
        // Don't carry over panelCards — server will send panel_update if panels are active.
        // Carrying over stale cards causes ghost panels after agent teardown + reconnect.
        // widgetCards get the same treatment: unlike panel cards there is no server-side
        // widget snapshot that could correct stale entries, so carrying them over keeps
        // ghost widgets alive forever (a clear emitted while this client was disconnected
        // is unrecoverable). Extensions re-emit live widgets as setWidget events after a
        // reset.
        rebuilt.harnessId = state.harnessId ?? conversation.harnessId;
        rebuilt.harnessLabel = state.harnessLabel ?? conversation.harnessLabel;
        rebuilt.features = state.features !== undefined ? [...state.features] : conversation.features;
        rebuilt.promptCommands = state.promptCommands === undefined ? undefined : [...state.promptCommands];
        rebuilt.model = state.model;
        rebuilt.thinkingLevel = state.thinkingLevel;
        rebuilt.availableThinkingLevels = state.availableThinkingLevels;
        rebuilt.isStreaming = state.isStreaming;
        rebuilt.isCompacting = state.isCompacting;
        rebuilt.isNavigatingTree = state.isNavigatingTree ?? false;
        rebuilt.treeNavigationSummarizing = state.treeNavigationSummarizing ?? false;
        rebuilt.autoCompactionEnabled = state.autoCompactionEnabled;
        rebuilt.messageCount = state.messageCount;
        rebuilt.sessionFile = state.sessionFile;
        rebuilt.cwd = state.cwd || null;
        rebuilt.conversationName = state.conversationName ?? null;
        rebuilt.messages = [...messages];
        rebuilt.hasOlder = resync.hasOlder;
        rebuilt.branchEntryIds = resync.branchEntryIds !== undefined ? [...resync.branchEntryIds] : undefined;
        rebuilt.firstMessage = this.firstUserMessage(messages);
        rebuilt.status = state.isStreaming ? 'working' : 'idle';
        rebuilt.messageKeys = this.generateMessageKeys(messages.length);
        if (resync.streamingMessage) {
          // The in-flight message: later deltas extend its last block.
          const blocks = resync.streamingMessage.content;
          rebuilt.streamingKey = 'msg-' + this._nextMessageKey++;
          rebuilt.streamingMessage = {
            ...resync.streamingMessage,
            content: blocks.map((block, i) => ({ ...block, streaming: i === blocks.length - 1 })),
          };
          if (rebuilt.streamingMessage.role === 'assistant' && hasPositiveUsage(rebuilt.streamingMessage.usage)) {
            rebuilt.lastPositiveStreamingUsage = rebuilt.streamingMessage.usage;
          }
        }
        this.rebuildToolExecutions(rebuilt, resync.runningToolCallIds, resync.codemodeExecutions);
        if (isSubagentAttachmentState(conversation)) {
          const child = conversation;
          this.subagentRoots[child.rootConversationId].attachments[subagentPathKey(child.path)] = { ...child, ...rebuilt };
        } else {
          this.conversations[conversationId] = rebuilt;
        }
        this.reconcileInterruptedCompact(conversationId);
        break;
      }

      case 'conversation_restore': {
        const restore = event;
        conversation.restoreMode = restore.status === 'started' ? restore.mode : null;
        conversation.isRestoring = restore.status === 'started';
        break;
      }

      case 'conversation_conflict': {
        const conflict = event;
        conversation.conflictingProcesses = conflict.processes;
        break;
      }

      case 'conversation_state_changed': {
        const changed = event;
        if (changed.harnessId !== undefined) {
          conversation.harnessId = changed.harnessId;
        }
        if (changed.harnessLabel !== undefined) {
          conversation.harnessLabel = changed.harnessLabel;
        }
        if (changed.features !== undefined) {
          conversation.features = [...changed.features];
          if (!changed.features.includes('promptCommands')) {
            conversation.promptCommands = undefined;
          }
        }
        if (changed.conversationName !== undefined) {
          conversation.conversationName = changed.conversationName || null;
        }
        if (changed.gitBranch !== undefined || changed.gitScope !== undefined) {
          for (const candidate of Object.values(this.conversations)) {
            if (candidate.workspacePath === changed.workspacePath) {
              if (changed.gitBranch !== undefined) {
                candidate.gitBranch = changed.gitBranch;
              }
              if (changed.gitScope !== undefined) {
                candidate.gitScope = changed.gitScope;
              }
            }
          }
        }
        break;
      }

      case 'conversation_settings_changed': {
        const settings = event;
        if (settings.features !== undefined) {
          conversation.features = [...settings.features];
        }
        conversation.model = settings.model;
        conversation.thinkingLevel = settings.thinkingLevel;
        conversation.availableThinkingLevels = settings.availableThinkingLevels;
        conversation.autoCompactionEnabled = settings.autoCompactionEnabled;
        break;
      }

      case 'conversation_prompt_commands':
        conversation.features = [...event.features];
        conversation.promptCommands = [...event.promptCommands];
        break;

      case 'conversation_context_usage':
        conversation.contextUsage = event.contextUsage;
        conversation.features = [...event.features];
        break;

      case 'conversation_renamed': {
        conversation.conversationName = event.name;
        break;
      }

      case 'panel_update': {
        conversation.panelCards = event.cards;
        if (conversationId === this.viewedConversationId) {
          this.syncViewedPanelStore();
        }
        break;
      }

      case 'download_update': {
        const update = event;
        // Every update is a complete replacement snapshot. Copy the array so
        // subsequent protocol-object mutation cannot leak into this conversation's
        // reactive state, then notify presentation after reduction so it can
        // inspect the authoritative pending list.
        conversation.downloads = [...update.downloads];
        this.onDownloadUpdate?.(update);
        break;
      }

      case 'pimote_navigate': {
        const { url } = event;
        if (conversationId !== this.viewedConversationId || typeof url !== 'string' || !url) {
          break;
        }
        const report = isStaticReportUrl(url, window.location.origin);
        if (report && !localActivity.isActive()) {
          break;
        }
        if (report && isMobileViewport()) {
          window.location.assign(url);
        } else {
          window.open(url, '_blank', 'noopener,noreferrer');
        }
        break;
      }

      default:
        // Other protocol events do not mutate conversation-registry state here.
        break;
    }

    // Update last bot activity timestamp from server-side timestamp.
    // Throttle high-frequency streaming deltas so dashboard workspace sorting
    // doesn't re-run on every streamed token while coarse boundaries stay immediate.
    if ('timestamp' in event && typeof event.timestamp === 'string' && conversation.lastBotActivityTimestamp !== event.timestamp) {
      if (!isStreamingDeltaEvent(event.type) || conversation.lastBotActivityTimestamp === null) {
        conversation.lastBotActivityTimestamp = event.timestamp;
      } else {
        const nextMs = Date.parse(event.timestamp);
        const prevMs = Date.parse(conversation.lastBotActivityTimestamp);
        if (Number.isFinite(nextMs) && Number.isFinite(prevMs) && nextMs - prevMs >= STREAMING_ACTIVITY_TIMESTAMP_INTERVAL_MS) {
          conversation.lastBotActivityTimestamp = event.timestamp;
        }
      }
    }
  }

  private combinedPanelCards(conversation: PerConversationState | null): Array<Card> {
    if (!conversation) {
      return [];
    }
    return [...conversation.panelCards, ...Object.values(conversation.widgetCards)];
  }

  syncViewedPanelStore(): void {
    panelStore.handlePanelUpdate(this.combinedPanelCards(this.viewed));
  }

  /** Add a conversation to the registry. If it already exists, resets it. Lifecycle pushes upsert separately. */
  addConversation(conversationId: string, workspacePath: string, workspaceName: string, options?: ConversationCapabilities & { restoreDraft?: boolean }): void {
    this.clearBashOutputBytes(conversationId);
    const state = this.createConversationState(conversationId, workspacePath, workspaceName);
    state.harnessId = options?.harnessId;
    state.harnessLabel = options?.harnessLabel;
    if (options?.features !== undefined) {
      state.features = [...options.features];
    } else if (serverCapabilities.hasFeatureCatalog) {
      state.features = [];
    }
    this.conversations[conversationId] = state;
    if (options?.restoreDraft) {
      this.hydrateConversationDraft(conversationId);
    }
  }

  /** Mark a tracked conversation as restorable or keep its transcript out of reconnect restores. */
  setRestorable(conversationId: string, restorable: boolean): void {
    const conversation = this.conversations[conversationId];
    if (!conversation || conversation.restorable === restorable) {
      return;
    }
    conversation.restorable = restorable;
    if (!restorable && this.viewedConversationId === conversationId && this.viewNavigator?.toIdle && this.viewNavigator.followsSelection?.() !== false) {
      this.onViewedConversationRemoved(conversationId);
    }
  }

  /** Record the workspace path resolved by the server for a conversation deep link. */
  setConversationWorkspace(conversationId: string, workspacePath: string): void {
    if (!Object.hasOwn(this.conversations, conversationId)) {
      return;
    }
    const conversation = this.conversations[conversationId];
    if (!conversation || conversation.workspacePath === workspacePath) {
      return;
    }
    conversation.workspacePath = workspacePath;
    conversation.workspaceName = conversation.team ? 'Team' : workspacePath.split('/').pop() || 'Unknown';
  }

  /** Point a conversation at its workspace object — the workspace model's canonical
   *  row when a resolver is bound, else the wire row as-is. Called at every
   *  wire moment a conversation identity is created (conversation_opened,
   *  conversation_replaced). */
  bindConversationWorkspace(conversationId: string, workspace: WorkspaceInfo): void {
    if (!Object.hasOwn(this.conversations, conversationId)) {
      return;
    }
    const conversation = this.conversations[conversationId];
    conversation.workspace = this.workspaceObjectResolver ? this.workspaceObjectResolver(workspace) : workspace;
    conversation.workspaceName = conversation.workspace.agent?.name ?? conversation.workspace.name;
    if (workspace.nature === 'agent') {
      conversation.durable = true;
    }
  }

  private removeConversationEntry(conversationId: string): boolean {
    this.clearBashOutputBytes(conversationId);
    this.clearSubagentRoot(conversationId);
    // A conversation removal has no download_update event to reconcile against;
    // explicitly drop any queued one-shot actions owned by that conversation.
    downloadUi.clearConversation(conversationId);
    if (!this.conversations[conversationId]) {
      return false;
    }
    // Reassign rather than delete to reliably trigger Svelte 5 $state reactivity
    const { [conversationId]: _, ...rest } = this.conversations;
    this.conversations = rest;
    // The actor of a close is not echoed, so the local facts drop the id here.
    if (this.selectedConversationId === conversationId) {
      this.selectedConversationId = null;
    }
    if (this.conversationOrder.includes(conversationId)) {
      this.conversationOrder = this.conversationOrder.filter((id) => id !== conversationId);
    }
    return true;
  }

  /** Remove a conversation from the registry without changing the current view. */
  removeConversationQuietly(conversationId: string): void {
    this.removeConversationEntry(conversationId);
  }

  /** Remove a conversation from the registry. */
  removeConversation(conversationId: string, options?: { passive?: boolean }): void {
    const wasViewed = this.viewedConversationId === conversationId;
    this.removeConversationEntry(conversationId);
    if (wasViewed) {
      if (this.viewNavigator?.toIdle && this.viewNavigator.followsSelection?.() !== false) {
        this.onViewedConversationRemoved(conversationId);
        return;
      }
      // Non-queue hosts retain the first active conversation as their fallback.
      const remaining = this.activeConversations.map((conversation) => conversation.conversationId);
      this.viewedConversationId = remaining.length > 0 ? remaining[0] : null;
      this.syncViewedPanelStore();
      this.navigateToViewed(true, options?.passive);
    }
  }

  /** Replace a conversation in-place — same slot in the registry, new conversation ID.
   *  Used when the underlying pi session resets (newSession, fork, switchSession). */
  replaceConversation(oldConversationId: string, newConversationId: string, workspacePath: string, workspaceName: string, options?: { passive?: boolean }): void {
    const old = this.conversations[oldConversationId];
    if (!old) {
      return;
    }
    // A root replacement closes the provider host. Child paths belong to the
    // old root identity and must not leak into the new root slot.
    this.clearSubagentRoot(oldConversationId);

    // A reset/replacement creates a new conversation identity and does not migrate
    // one-shot registrations or their actionable toasts.
    this.clearBashOutputBytes(oldConversationId);
    this.clearBashOutputBytes(newConversationId);
    downloadUi.clearConversation(oldConversationId);

    // Remove old entry, add new entry with clean state but same slot identity
    const { [oldConversationId]: _, ...rest } = this.conversations;
    const next = this.createConversationState(newConversationId, workspacePath, workspaceName);
    next.harnessId = old.harnessId;
    next.harnessLabel = old.harnessLabel;
    next.features = old.features;
    next.model = old.model;
    next.thinkingLevel = old.thinkingLevel;
    next.availableThinkingLevels = old.availableThinkingLevels;
    next.autoCompactionEnabled = old.autoCompactionEnabled;
    next.gitBranch = old.gitBranch;
    next.gitScope = old.gitScope;
    rest[newConversationId] = next;
    this.conversations = rest;

    // A rekeyed conversation keeps its chip slot and its selection: the order names
    // the identity that replaced the old one.
    if (this.conversationOrder.includes(oldConversationId)) {
      this.conversationOrder = this.conversationOrder.map((id) => (id === oldConversationId ? newConversationId : id));
    }
    if (this.selectedConversationId === oldConversationId) {
      this.selectedConversationId = newConversationId;
    }

    // If the old conversation was being viewed, view the new one
    if (this.viewedConversationId === oldConversationId) {
      this.viewedConversationId = newConversationId;
      this.syncViewedPanelStore();
      this.navigateToViewed(true, options?.passive);
    }
  }

  /** Switch viewed conversation, clears needsAttention for target */
  switchTo(conversationId: string, opts?: { replace?: boolean; automatic?: boolean; local?: boolean }): void {
    this.viewedConversationId = conversationId;
    if (opts?.local) {
      this.localVisitAt = Date.now();
    }
    if (opts?.automatic) {
      this.automaticVisitAtMs = Date.now();
      this.automaticVisit = this.viewVersion;
    }
    const conversation = this.conversations[conversationId];
    if (conversation) {
      conversation.needsAttention = false;
    }
    this.syncViewedPanelStore();
    this.navigateToViewed(opts?.replace ?? false);
  }

  stageWorkspaceShare(conversationId: string): void {
    if (this.viewedConversationId !== conversationId || conversationId.startsWith('pending-') || !stageShareInDraft(this.conversations[conversationId] ?? null)) {
      return;
    }
    if (this.viewedSubagentAttachment) {
      this.selectSubagentView(conversationId, null);
    }
  }

  /** Attention is user-level (D3): a conversation this user already looks at from
   *  any connection needs none. */
  private userIsLookingAt(conversationId: string): boolean {
    return conversationId === this.viewedConversation?.conversationId || conversationId === this.selectedConversationId;
  }

  /** Leave the conversation view and return to the dashboard (viewedConversationId = null). */
  goHome(opts?: { replace?: boolean }): void {
    this.viewedConversationId = null;
    this.syncViewedPanelStore();
    this.navigateToViewed(opts?.replace ?? false);
  }

  /**
   * Adopt a conversation id arriving from the URL (route param) without re-navigating —
   * the browser is already at /conversations/<id>. Returns false for unknown ids so the
   * route page can redirect home (stale deep links).
   */
  adoptRouteView(conversationId: string): boolean {
    if (!this.isActiveConversation(conversationId)) {
      return false;
    }
    this.clearViewNavigation();
    if (this.viewedConversationId === conversationId) {
      return true;
    }
    this.viewedConversationId = conversationId;
    this.syncViewedPanelStore();
    return true;
  }

  /**
   * Adopt the home route arrived from the URL (back/forward) without
   * re-navigating — the browser is already at '/'. Mirror of adoptRouteView:
   * only the conversation route adopts its param, so history navigation back to
   * the dashboard would otherwise leave viewedConversationId set and keep
   * conversation-scoped layout chrome (extension status bar, mobile header)
   * visible on the home page.
   */
  adoptHomeRoute(): void {
    this.clearViewNavigation();
    if (this.viewedConversationId === null) {
      return;
    }
    this.viewedConversationId = null;
    this.syncViewedPanelStore();
  }

  /** Check if a conversation ID has a live server attachment. */
  isActiveConversation(conversationId: string): boolean {
    return this.conversations[conversationId]?.restorable === true;
  }

  /** Return row usage, including an active-view-only terminal partial fallback. */
  getAssistantRowUsage(conversationId: string, messageIndex: number, toolResultUsageIndex?: ToolResultUsageIndex): AssistantRowUsage | null {
    const conversation = this.getConversationState(conversationId);
    const message = conversation?.messages[messageIndex];
    if (!conversation || !message || message.role !== 'assistant') {
      return null;
    }

    const key = conversation.messageKeys[messageIndex];
    const fallback = key ? conversation.assistantUsageOverrides[key] : undefined;
    const snapshot = !hasPositiveUsage(message.usage) && fallback ? { ...message, usage: fallback } : message;
    const usage = conversationId === this.viewedConversation?.conversationId ? snapshot : message;
    return summarizeAssistantRowUsage(usage, conversation.messages, toolResultUsageIndex);
  }

  updateMeta(conversationId: string, meta: ConversationMeta): void {
    const conversation = this.getConversationState(conversationId);
    if (conversation) {
      this.applyMeta(conversation, meta);
    }
  }

  private applyMeta(conversation: PerConversationState, meta: ConversationMeta): void {
    if (meta.durable) {
      conversation.durable = true;
    }
    if (meta.team) {
      conversation.team = true;
    }
    conversation.gitBranch = meta.gitBranch;
    conversation.gitScope = meta.gitScope ?? null;
    conversation.contextUsage = meta.contextUsage;
    conversation.lifetimeCostUsd = conversation.team ? null : (meta.lifetimeCostUsd ?? null);
    conversation.backgroundCostUsd = meta.backgroundCostUsd;
    conversation.tokenUsage = meta.tokenUsage;
    if (meta.usageBreakdown === undefined) {
      delete conversation.usageBreakdown;
    } else {
      conversation.usageBreakdown = meta.usageBreakdown;
    }
    // A child can have a different working directory. Only root metadata updates workspace-wide branch labels.
    if (isSubagentAttachmentState(conversation)) {
      return;
    }
    for (const candidate of Object.values(this.conversations)) {
      if (candidate.workspacePath === conversation.workspacePath) {
        candidate.gitBranch = meta.gitBranch;
        candidate.gitScope = meta.gitScope ?? null;
      }
    }
  }

  async loadOlderMessages(conversationId: string): Promise<void> {
    const conversation = this.conversations[conversationId];
    const entryId = conversation?.messages[0]?.entryId;
    if (!conversation?.durable || !conversation.hasOlder || !entryId || conversation.loadingOlder) {
      return;
    }
    conversation.loadingOlder = true;
    conversation.historyError = undefined;
    try {
      const { messages, hasOlder } = await loadHistoryPage(conversationId, { kind: 'before', entryId });
      if (this.conversations[conversationId] !== conversation || conversation.messages[0]?.entryId !== entryId) {
        return;
      }
      const keys = this.generateMessageKeys(messages.length);
      conversation.messages = [...messages, ...conversation.messages];
      conversation.messageKeys = [...keys, ...conversation.messageKeys];
      conversation.toolExecutions = { ...projectToolExecutions(messages, keys), ...conversation.toolExecutions };
      conversation.firstMessage = this.firstUserMessage(conversation.messages);
      conversation.hasOlder = hasOlder;
    } catch (error) {
      conversation.historyError = error instanceof Error ? error.message : 'Could not load earlier messages.';
    } finally {
      conversation.loadingOlder = false;
    }
  }

  /** Replace transient output with the saved tool result. */
  private applyToolResults(conversation: PerConversationState, message: PimoteAgentMessage): void {
    reserveToolResults(conversation, message.content);
    applyToolResults(conversation.toolExecutions, message);
  }

  /** The tool_call block for `toolCallId`, searched from the newest message. */
  private findToolCall(conversation: PerConversationState, toolCallId: string): PimoteMessageContent | undefined {
    return (
      conversation.streamingMessage?.content.find((content) => content.type === 'tool_call' && content.toolCallId === toolCallId) ??
      findToolCallInMessages(conversation.messages, toolCallId)
    );
  }

  rebuildToolExecutions(conversation: PerConversationState, runningToolCallIds: ReadonlyArray<string> = [], codemodeExecutions?: Array<PimoteCodemodeExecution>): void {
    conversation.toolExecutions = projectToolExecutions(conversation.messages, conversation.messageKeys);
    if (conversation.streamingMessage?.role === 'assistant') {
      if (conversation.streamingKey) {
        reserveCodemodeParents(conversation, conversation.streamingMessage.content);
      }
      rememberCodemodeParents(conversation.toolExecutions, conversation.streamingKey, conversation.streamingMessage.content);
    }
    for (const toolCallId of runningToolCallIds) {
      const call = this.findToolCall(conversation, toolCallId);
      reserveToolExecutionKey(conversation, toolCallId);
      startToolExecution(conversation.toolExecutions, toolCallId, call?.toolName ?? '', call?.args);
    }
    if (isCodemodeExecutionArray(codemodeExecutions)) {
      for (const { toolCallId, calls } of codemodeExecutions) {
        const record = Object.hasOwn(conversation.toolExecutions, toolCallId) ? conversation.toolExecutions[toolCallId] : undefined;
        if (record && (record.name === 'codemode' || record.name === '') && !record.codemodeCallsByMessageKey) {
          record.name = 'codemode';
          if (record.status === 'pending' && calls.some((row) => row.status === 'running')) {
            record.status = 'running';
          }
          record.codemodeCalls = record.status === 'completed' ? finishCodemodeCalls(toolCallId, calls, record.data) : calls;
        }
      }
    }
  }

  /** Begin tracking a caller-owned native bash execution. */
  startBash(conversationId: string, execution: Pick<BashExecutionState, 'id' | 'command' | 'excludeFromContext'>): void {
    const conversation = this.getConversationState(conversationId);
    if (!conversation) {
      return;
    }

    this.bashOutputBytes.set(this.bashOutputKey(conversationId, execution.id), 0);
    conversation.bashExecutions = {
      ...conversation.bashExecutions,
      [execution.id]: {
        id: execution.id,
        command: execution.command,
        excludeFromContext: execution.excludeFromContext,
        output: '',
        status: 'running',
      },
    };
  }

  /** Apply one live SDK bash output update to its transient execution. */
  updateBash(conversationId: string, update: Pick<BashExecutionUpdateEvent, 'id' | 'delta'>): void {
    const conversation = this.getConversationState(conversationId);
    if (!conversation) {
      return;
    }

    let targetId = update.id;
    if (!targetId) {
      const runningIds = Object.values(conversation.bashExecutions)
        .filter((execution) => execution.status === 'running')
        .map((execution) => execution.id);
      if (runningIds.length !== 1) {
        return;
      }
      targetId = runningIds[0];
    }

    const execution = conversation.bashExecutions[targetId];
    if (!execution || execution.status !== 'running') {
      return;
    }

    const outputKey = this.bashOutputKey(conversationId, targetId);
    const bounded = appendBoundedBashOutput(execution.output, update.delta, MAX_BASH_LIVE_OUTPUT_BYTES, this.bashOutputBytes.get(outputKey));
    this.bashOutputBytes.set(outputKey, bounded.bytes);
    if (execution.output !== bounded.output) {
      execution.output = bounded.output;
    }
    if (bounded.truncated && !execution.outputTruncated) {
      execution.outputTruncated = true;
    }
  }

  private appendBashMessage(conversation: PerConversationState, execution: BashExecutionState, result: BashResult): void {
    const message: PimoteAgentMessage = {
      role: 'bashExecution',
      content: [{ type: 'text', text: `$ ${execution.command}\n${result.output}` }],
      command: execution.command,
      output: result.output,
      cancelled: result.cancelled,
      truncated: result.truncated,
      excludeFromContext: execution.excludeFromContext,
    };
    if (result.exitCode !== undefined) {
      message.exitCode = result.exitCode;
    }
    if (result.fullOutputPath !== undefined) {
      message.fullOutputPath = result.fullOutputPath;
    }

    const key = 'msg-' + this._nextMessageKey++;
    conversation.messages = [...conversation.messages, message];
    conversation.messageKeys = [...conversation.messageKeys, key];
    conversation.messageCount++;
  }

  /** Promote completed entries once the SDK's model turn has settled. */
  private flushCompletedBash(conversationId: string): void {
    const conversation = this.getConversationState(conversationId);
    if (!conversation || conversation.isStreaming) {
      return;
    }

    const completed = Object.values(conversation.bashExecutions).filter((execution) => execution.status === 'complete' || execution.status === 'cancelled');
    if (completed.length === 0) {
      return;
    }

    const remaining = { ...conversation.bashExecutions };
    for (const execution of completed) {
      if (!execution.result) {
        continue;
      }
      this.appendBashMessage(conversation, execution, execution.result);
      delete remaining[execution.id];
      this.bashOutputBytes.delete(this.bashOutputKey(conversationId, execution.id));
    }
    conversation.bashExecutions = remaining;
  }

  /** Promote a successful native result to the message list and remove its transient state. */
  completeBash(conversationId: string, id: string, result: BashResult): void {
    const conversation = this.getConversationState(conversationId);
    const execution = conversation?.bashExecutions[id];
    if (!conversation || !execution) {
      return;
    }
    this.bashOutputBytes.delete(this.bashOutputKey(conversationId, id));

    // If the model is still streaming, retain a completed transient entry until
    // agent_settled. Pi queues the native history entry until that same boundary;
    // appending it now would place it before the active assistant message and
    // shift positional navigation targets.
    const completed: BashExecutionState = { ...execution, output: result.output, status: result.cancelled ? 'cancelled' : 'complete', result };
    if (execution.outputTruncated) {
      completed.outputTruncated = false;
    }
    if (conversation.isStreaming) {
      conversation.bashExecutions = { ...conversation.bashExecutions, [id]: completed };
      return;
    }

    this.appendBashMessage(conversation, completed, result);
    const { [id]: _removed, ...remaining } = conversation.bashExecutions;
    conversation.bashExecutions = remaining;
    this.bashOutputBytes.delete(this.bashOutputKey(conversationId, id));
  }

  /** Retain a failed dispatch as a visible, non-context transient entry. */
  failBash(conversationId: string, id: string, error: string): void {
    const conversation = this.getConversationState(conversationId);
    const execution = conversation?.bashExecutions[id];
    if (!conversation || !execution) {
      return;
    }
    this.bashOutputBytes.delete(this.bashOutputKey(conversationId, id));

    conversation.bashExecutions = {
      ...conversation.bashExecutions,
      [id]: {
        ...execution,
        status: 'error',
        error,
      },
    };
  }

  /** Drop transient bash state, e.g. after a full resync or conversation close. */
  clearBash(conversationId: string): void {
    const conversation = this.getConversationState(conversationId);
    if (!conversation) {
      return;
    }
    this.clearBashOutputBytes(conversationId);
    conversation.bashExecutions = {};
  }

  /** Whether a conversation has a bash outcome that still needs reconciliation. */
  hasPendingBash(conversationId: string): boolean {
    const conversation = this.getConversationState(conversationId);
    return conversation ? Object.values(conversation.bashExecutions).some((execution) => execution.status !== 'error') : false;
  }

  /** Clear conflicting processes for a conversation (after user dismisses or kills them) */
  clearConflict(conversationId: string): void {
    const conversation = this.conversations[conversationId];
    if (conversation) {
      conversation.conflictingProcesses = [];
    }
  }

  /** Adopt the server's open-view set: close views the user dropped, attach
   *  views this client does not already observe. */
  applyUserViews(views: ReadonlyArray<UserOpenViewRef>): void {
    this.userViews = views.map((view) => ({ ...view, path: [...view.path] }));
    this.reconcileUserViews(false);
  }

  /** Re-attach every view the user holds open. Socket death detaches this
   *  client's observers, so a locally open attachment proves nothing until the
   *  server answers a fresh open. */
  restoreUserViews(): void {
    this.reconcileUserViews(true);
  }

  private reconcileUserViews(reattach: boolean): void {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local predicate set, never rendered
    const desired = new Set(this.userViews.map((view) => `${view.rootConversationId}\u0000${subagentPathKey(view.path)}`));
    for (const root of Object.values(this.subagentRoots)) {
      for (const [key, attachment] of Object.entries(root.attachments)) {
        if (attachment.closed) {
          continue;
        }
        if (desired.has(`${root.rootConversationId}\u0000${key}`)) {
          continue;
        }
        if (this.pendingSubagentOpens.has(`${attachment.rootConversationId}\u0000${key}`)) {
          continue;
        }
        void this.closeSubagentView(root.rootConversationId, attachment.path);
      }
    }
    for (const view of this.userViews) {
      if (!this.conversations[view.rootConversationId] || this.pendingSubagentCloses.has(this.subagentNoticeKey(view.rootConversationId, view.path))) {
        continue;
      }
      const attachment = this.getSubagentAttachment(view.rootConversationId, view.path);
      if (!reattach && attachment && !attachment.closed) {
        continue;
      }
      void this.openSubagentView(view.rootConversationId, view.path, false);
    }
  }

  /** Open one child view. The transcript arrives as view frames ahead of the
   *  response, so the attachment exists by the time the response lands. */
  openSubagentView(rootConversationId: string, path: AgentPath, select = true): Promise<SubagentAttachmentState | null> {
    this.cancelSubagentOpenRetry(rootConversationId, path);
    return this.requestSubagentView(rootConversationId, path, select, 0);
  }

  private cancelSubagentOpenRetry(rootConversationId: string, path: AgentPath): void {
    const key = this.subagentNoticeKey(rootConversationId, path);
    const timer = this.subagentOpenRetries.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.subagentOpenRetries.delete(key);
    }
  }

  /** The host is starting, replacing, or restoring. Keep the view and open it again after a bounded backoff. */
  private scheduleSubagentOpenRetry(rootConversationId: string, path: AgentPath, select: boolean, attempt: number): void {
    this.cancelSubagentOpenRetry(rootConversationId, path);
    const key = `${rootConversationId}\u0000${subagentPathKey(path)}`;
    if (attempt >= SUBAGENT_OPEN_RETRY_LIMIT) {
      this.stalledSubagentOpens.add(key);
      return;
    }
    const target = copyAgentPath(path);
    const delay = Math.min(SUBAGENT_OPEN_RETRY_MAX_DELAY_MS, SUBAGENT_OPEN_RETRY_BASE_DELAY_MS * 2 ** attempt);
    const timer = setTimeout(() => {
      if (this.subagentOpenRetries.get(key) !== timer) {
        return;
      }
      this.subagentOpenRetries.delete(key);
      if (!this.conversations[rootConversationId]) {
        return;
      }
      void this.requestSubagentView(rootConversationId, target, select, attempt + 1);
    }, delay);
    this.subagentOpenRetries.set(key, timer);
  }

  private requestSubagentView(rootConversationId: string, path: AgentPath, select: boolean, attempt: number): Promise<SubagentAttachmentState | null> {
    const key = this.subagentNoticeKey(rootConversationId, path);
    const close = this.pendingSubagentCloses.get(key);
    if (close) {
      return select ? close.then(() => this.requestSubagentView(rootConversationId, path, select, attempt)) : Promise.resolve(null);
    }
    const previous = this.getSubagentAttachment(rootConversationId, path);
    const pendingBash = previous ? this.hasPendingBash(previous.conversationId) : false;
    const running = this.pendingSubagentOpens.get(key);
    if (running) {
      return running;
    }
    // The attachment's cursor is what this client actually applied; the wire
    // cursor can run ahead of it when an event was rejected on identity.
    const viewCursor = previous && !previous.closed ? previous.viewCursor : undefined;
    const command: SubagentOpenViewCommand = { type: 'subagent_open_view', conversationId: rootConversationId, path: copyAgentPath(path) };
    if (viewCursor !== undefined) {
      command.viewCursor = viewCursor;
      if (previous?.viewGeneration !== undefined) {
        command.viewGeneration = previous.viewGeneration;
      }
    }
    this.stalledSubagentOpens.delete(key);
    const operation = connection
      .send(command)
      .then((response) => {
        if (this.pendingSubagentOpens.get(key) !== operation) {
          return null;
        }
        if (!response.success) {
          if (response.error === SUBAGENT_VIEW_UNAVAILABLE) {
            this.markSubagentViewUnavailable(rootConversationId, path);
          } else if (response.error === SUBAGENT_VIEW_RETRY) {
            this.scheduleSubagentOpenRetry(rootConversationId, path, select, attempt);
          }
          return null;
        }
        const attachment = this.getSubagentAttachment(rootConversationId, path);
        if (!attachment || attachment.closed) {
          return null;
        }
        if (select) {
          this.selectSubagentView(rootConversationId, attachment.path);
        }
        const { meta, commands } = validatedOpenConversationData(response.data);
        if (meta) {
          this.applyMeta(attachment, meta);
        }
        if (commands) {
          commandStore.setCommands(attachment.conversationId, commands);
        }
        if (pendingBash) {
          void fetchFullConversationData(attachment.conversationId);
        }

        return attachment;
      })
      .catch((error: unknown) => {
        console.error('[ConversationRegistry] Failed to open child view:', error);
        return null;
      })
      .finally(() => {
        if (this.pendingSubagentOpens.get(key) === operation) {
          this.pendingSubagentOpens.delete(key);
        }
      });
    this.pendingSubagentOpens.set(key, operation);
    return operation;
  }

  /** The server holds no view for this path. Drop the local ghost and forget
   *  the user's stale entry so the open set converges. */
  private markSubagentViewUnavailable(rootConversationId: string, path: AgentPath): void {
    const root = this.subagentRoots[rootConversationId];
    const attachment = root?.attachments[subagentPathKey(path)];
    if (root && attachment && !attachment.closed) {
      this.closeSubagentAttachment(root, attachment, 'unavailable');
    }
    void connection.send({ type: 'subagent_close_view', conversationId: rootConversationId, path: copyAgentPath(path) }).catch(() => undefined);
  }

  /** Release one child surface while retaining its transcript and draft for a
   * later explicit reopen. */
  closeSubagentView(rootConversationId: string, path: AgentPath): Promise<boolean> {
    const key = this.subagentNoticeKey(rootConversationId, path);
    const closing = this.pendingSubagentCloses.get(key);
    if (closing) {
      return closing;
    }
    const hadRetry = this.subagentOpenRetries.has(key);
    this.cancelSubagentOpenRetry(rootConversationId, path);
    const wasStalled = this.stalledSubagentOpens.delete(key);
    const wasOpening = this.pendingSubagentOpens.delete(key);
    const attachment = this.getSubagentAttachment(rootConversationId, path);
    if ((!attachment || attachment.closed) && !hadRetry && !wasStalled && !wasOpening) {
      return Promise.resolve(false);
    }
    const operation = connection
      .send({ type: 'subagent_close_view', conversationId: rootConversationId, path: copyAgentPath(path) })
      .then((response) => {
        if (!response.success) {
          return false;
        }
        this.userViews = this.userViews.filter((view) => this.subagentNoticeKey(view.rootConversationId, view.path) !== key);
        const root = this.subagentRoots[rootConversationId];
        if (root && attachment && !attachment.closed) {
          this.closeSubagentAttachment(root, attachment, 'released');
        }
        if (sameAgentPath(this.getSelectedSubagentPath(rootConversationId), path)) {
          this.selectSubagentView(rootConversationId, null);
        }
        return true;
      })
      .catch((error: unknown) => {
        console.error('[ConversationRegistry] Failed to close child view:', error);
        return false;
      })
      .finally(() => this.pendingSubagentCloses.delete(key));
    this.pendingSubagentCloses.set(key, operation);
    return operation;
  }

  async teardownSubagentView(rootConversationId: string, path: AgentPath, incarnation: string): Promise<PimoteResponse> {
    return connection.send({
      type: 'subagent_teardown',
      conversationId: rootConversationId,
      path: copyAgentPath(path),
      incarnation,
    });
  }

  /** Set or clear the user hold on one child. The node's `held` flag changes through `node_updated`. */
  async setSubagentHold(rootConversationId: string, path: AgentPath, incarnation: string, held: boolean): Promise<PimoteResponse> {
    const command: SubagentSetHoldCommand = {
      type: 'subagent_set_hold',
      conversationId: rootConversationId,
      path: copyAgentPath(path),
      incarnation,
      held,
    };
    return connection.send(command);
  }

  async stopSubagent(rootConversationId: string, path: AgentPath, incarnation: string, expectedConversationId: string): Promise<PimoteResponse> {
    return connection.send({
      type: 'subagent_stop',
      conversationId: rootConversationId,
      path: copyAgentPath(path),
      incarnation,
      expectedConversationId,
    });
  }

  async resurrectSubagent(request: {
    rootConversationId: string;
    savedConversationId: string;
    parentPath: AgentPath;
    localId: string;
    task: string;
    model?: string;
  }): Promise<PimoteResponse> {
    const command: SubagentResurrectCommand = {
      type: 'subagent_resurrect',
      conversationId: request.rootConversationId,
      savedConversationId: request.savedConversationId,
      parentPath: copyAgentPath(request.parentPath),
      localId: request.localId,
      task: request.task,
    };
    if (request.model !== undefined && request.model.trim()) {
      command.model = request.model.trim();
    }
    return connection.send(command);
  }

  /** Switch an active conversation to a different harness in place. */
  async switchHarness(conversationId: string, opts: { harnessId: string; modelId?: string; provider?: string; compactionPrompt?: string }): Promise<SwitchHarnessResponseData> {
    const command: SwitchHarnessCommand = {
      type: 'switch_harness',
      conversationId,
      harnessId: opts.harnessId,
      ...(opts.modelId !== undefined && { modelId: opts.modelId }),
      ...(opts.provider !== undefined && { provider: opts.provider }),
      ...(opts.compactionPrompt !== undefined && { compactionPrompt: opts.compactionPrompt }),
    };
    const origin = this.conversations[conversationId];
    if (!origin) {
      throw new Error('Conversation view is closed.');
    }
    if (origin.durable) {
      throw new Error('Agent and Team conversations cannot switch harnesses.');
    }
    if (origin.isSwitchingHarness) {
      throw new Error('A harness switch is already in progress.');
    }
    origin.isSwitchingHarness = true;
    let response: PimoteResponse;
    try {
      response = await connection.send(command);
    } finally {
      // The switch can replace the conversation snapshot before its acknowledgement.
      const current = this.conversations[conversationId];
      if (current) {
        current.isSwitchingHarness = false;
      }
    }
    if (!response.success) {
      throw new Error(response.error || 'Could not switch harness.');
    }
    const data = isObject(response.data) ? (response.data as Partial<SwitchHarnessResponseData>) : undefined;
    const conversation = this.conversations[conversationId];
    const nextHarnessId = typeof data?.harnessId === 'string' ? data.harnessId : opts.harnessId;
    const nextHarnessLabel = typeof data?.harnessLabel === 'string' ? data.harnessLabel : (serverCapabilities.harnessById(nextHarnessId)?.label ?? nextHarnessId);
    const nextModel = data && 'model' in data && isModelInfo(data.model) ? data.model : (conversation?.model ?? null);
    if (conversation === origin) {
      conversation.harnessId = nextHarnessId;
      conversation.harnessLabel = nextHarnessLabel;
      if (data && 'model' in data && isModelInfo(data.model)) {
        conversation.model = data.model;
      }
    }
    return {
      conversationId: typeof data?.conversationId === 'string' ? data.conversationId : conversationId,
      harnessId: nextHarnessId,
      harnessLabel: nextHarnessLabel,
      model: nextModel,
    };
  }

  /** Dispatch to a conversation. Only the borrowed-view address differs. */
  async sendSurfaceCommand(conversationId: string, command: PimoteConversationSurfaceCommand): Promise<PimoteResponse> {
    const conversation = this.getConversationState(conversationId);
    if (!conversation) {
      throw new Error('conversation view is closed');
    }
    const type = command.type;
    if (conversation.archived) {
      throw new Error('Conversation is archived.');
    }
    if (conversation.isSwitchingHarness && (type === 'prompt' || type === 'submit_chat_message')) {
      throw new Error('A harness switch is in progress.');
    }
    const harnessId = conversation.harnessId ?? 'pi';
    const child = isSubagentAttachmentState(conversation) ? conversation : null;
    const streamingRevision = conversation.streamingRevision;
    const cwdRevision = conversation.cwdRevision;
    const singleDequeue = command.type === 'dequeue_steering' && typeof command.message === 'string';
    const request: PimoteCommand = child ? makeSubagentSurfaceCommand(command, child) : { ...command, conversationId: conversation.conversationId };
    const response = await connection.send(request);
    if ((this.getConversationState(conversationId)?.harnessId ?? 'pi') === harnessId) {
      this.applySurfaceCommandResponse(conversationId, type, response, conversation, streamingRevision, cwdRevision, singleDequeue);
    }
    return response;
  }

  private applyCwd(conversation: PerConversationState, cwd: string | undefined): void {
    const next = cwd || null;
    if (isSubagentAttachmentState(conversation) && conversation.cwd !== next) {
      conversation.gitBranch = null;
      conversation.gitScope = null;
    }
    conversation.cwd = next;
    conversation.cwdRevision++;
  }

  private applyRuntimeState(conversation: PerConversationState, state: ConversationState, updateCwd = true): void {
    const { conversationId: _conversationId, cwd, ...runtime } = state;
    if (updateCwd) {
      this.applyCwd(conversation, cwd);
    }
    Object.assign(conversation, runtime, {
      harnessId: state.harnessId ?? conversation.harnessId,
      harnessLabel: state.harnessLabel ?? conversation.harnessLabel,
      features: state.features !== undefined ? [...state.features] : conversation.features,
      promptCommands: state.promptCommands === undefined ? undefined : [...state.promptCommands],
      contextUsage: state.contextUsage !== undefined ? state.contextUsage : conversation.contextUsage,
      tokenUsage: state.tokenUsage,
      model: state.model ? { ...state.model } : null,
      availableThinkingLevels: [...state.availableThinkingLevels],
      conversationName: state.conversationName ?? null,
      status: state.isStreaming ? 'working' : 'idle',
    });
  }

  private applySurfaceCommandResponse(
    conversationId: string,
    commandType: string,
    response: PimoteResponse,
    requestedConversation: PerConversationState,
    streamingRevision: number,
    cwdRevision: number,
    singleDequeue = false,
  ): void {
    const conversation = this.getConversationState(conversationId);
    if (!conversation || !isObject(response.data)) {
      return;
    }
    const data = response.data;
    if (
      // Single-message dequeues return the recalled text only; the composer
      // already shows it and the pill shrinks via the authoritative queue_update.
      !singleDequeue &&
      (commandType === 'abort' || commandType === 'dequeue_steering') &&
      'steering' in data &&
      Array.isArray(data.steering) &&
      data.steering.every((text) => typeof text === 'string') &&
      'followUp' in data &&
      Array.isArray(data.followUp) &&
      data.followUp.every((text) => typeof text === 'string')
    ) {
      const images = 'images' in data && isStringArray(data.images) ? data.images : undefined;
      this.restoreQueuedDrafts(conversationId, [...data.steering, ...data.followUp], images);
      if (commandType === 'dequeue_steering') {
        conversation.pendingSteeringMessages = [];
      }
    }
    if (!response.success) {
      return;
    }
    if ('state' in data && isConversationState(data.state)) {
      const state = data.state;
      const current = conversation === requestedConversation && conversation.streamingRevision === streamingRevision;
      const currentCwd =
        conversation === requestedConversation &&
        conversation.cwdRevision === cwdRevision &&
        (!isSubagentAttachmentState(conversation) || conversation.cwdAwaitingRebind === undefined);
      this.applyRuntimeState(conversation, { ...state, isStreaming: current ? state.isStreaming : conversation.isStreaming }, currentCwd);
    }
    if ('model' in data && isModelInfo(data.model)) {
      conversation.model = data.model;
    }
    if ('thinkingLevel' in data && typeof data.thinkingLevel === 'string') {
      conversation.thinkingLevel = data.thinkingLevel;
    }
    if ('availableThinkingLevels' in data && isStringArray(data.availableThinkingLevels)) {
      conversation.availableThinkingLevels = [...data.availableThinkingLevels];
    }
    if ((commandType === 'set_thinking_level' || commandType === 'cycle_thinking_level') && 'level' in data && typeof data.level === 'string') {
      conversation.thinkingLevel = data.level;
    }
    if (commandType === 'set_auto_compaction' && 'enabled' in data && typeof data.enabled === 'boolean') {
      conversation.autoCompactionEnabled = data.enabled;
    }
    if (commandType === 'get_conversation_meta' && 'meta' in data && isConversationMeta(data.meta)) {
      this.updateMeta(conversationId, data.meta);
    }
    if (commandType === 'get_messages' && 'messages' in data && isAgentMessageArray(data.messages)) {
      this.clearBash(conversationId);
      this.clearAssistantUsageTracking(conversationId);
      conversation.messages = [...data.messages];
      conversation.transcriptLoaded = true;
      if ('hasOlder' in data && typeof data.hasOlder === 'boolean') {
        conversation.hasOlder = data.hasOlder;
      }
      conversation.messageKeys = this.generateMessageKeys(conversation.messages.length);
      conversation.messageCount = conversation.messages.length;
      conversation.firstMessage = this.firstUserMessage(conversation.messages);
      this.rebuildToolExecutions(conversation);
    }
    if (commandType === 'get_commands' && 'commands' in data && isCommandInfoArray(data.commands)) {
      commandStore.setCommands(conversationId, data.commands);
    }
  }
}

// Create singleton instance — fields are reactive via $state() runes above
export const conversationRegistry = new ConversationRegistry((event) => {
  coordinateDownloadUpdate(event, downloadUi);
});

function applyOpenConversationData(conversationId: string, data: Pick<OpenConversationResponseData, 'meta' | 'commands'>): void {
  if (data.meta) {
    conversationRegistry.updateMeta(conversationId, data.meta);
  }
  if (data.commands) {
    commandStore.setCommands(conversationId, data.commands);
  }
}

async function fetchFullConversationData(conversationId: string, registry: ConversationRegistry = conversationRegistry): Promise<void> {
  try {
    await Promise.all([registry.sendSurfaceCommand(conversationId, { type: 'get_state' }), registry.sendSurfaceCommand(conversationId, { type: 'get_messages' })]);
  } catch (error) {
    console.error('[ConversationRegistry] Failed to fetch conversation data:', error);
  }
}

export interface AppNotificationIntent {
  conversationId: string;
  workspacePath?: string;
  openDownloads?: boolean;
}

function queueDownloadNotificationIntent(intent: DownloadNotificationIntent): void {
  const workspacePath = intent.workspacePath ?? conversationRegistry.conversations[intent.conversationId]?.workspacePath;
  if (!workspacePath) {
    return;
  }

  // Keep the intent in the connection layer until a socket is open and all
  // existing subscriptions have been restored. This avoids adding/removing a
  // temporary conversation when a notification click lands during reconnect.
  connection.pendingAdopt = {
    conversationId: intent.conversationId,
    workspacePath,
    openDownloads: true,
  };
  connection.connect();
}

/**
 * Route every OS notification click through one app-level adapter. Download
 * intents open only the owning conversation's inbox; ordinary notifications retain
 * their existing conversation-switch/adopt behavior.
 */
export async function routeNotificationIntent(source: AppNotificationIntent): Promise<void> {
  const intent = { ...source, conversationId: connection.publicConversationId(source.conversationId) };
  if (intent.openDownloads === true) {
    const downloadIntent: DownloadNotificationIntent = intent.workspacePath
      ? { conversationId: intent.conversationId, workspacePath: intent.workspacePath, openDownloads: true }
      : { conversationId: intent.conversationId, openDownloads: true };

    // A focused existing window can be in backoff or mid-restore. Queue the
    // inbox intent instead of attempting open_conversation over a dead socket.
    if (!connection.ready) {
      queueDownloadNotificationIntent(downloadIntent);
      return;
    }

    await handleDownloadNotificationIntent(downloadIntent, {
      hasConversation: (conversationId) => conversationRegistry.isActiveConversation(conversationId),
      switchToConversation,
      openExistingConversation: (conversationId, workspacePath) => openExistingConversation(conversationId, workspacePath, { switchTo: true }),
      openDownloadInbox: (conversationId) => downloadUi.openDownloadInbox(conversationId),
    });

    // The socket may have dropped during the adoption request. Preserve the
    // intent for the next successful restore rather than losing the click.
    if (!connection.ready && !conversationRegistry.isActiveConversation(intent.conversationId)) {
      queueDownloadNotificationIntent(downloadIntent);
    }
    return;
  }

  if (conversationRegistry.isActiveConversation(intent.conversationId)) {
    switchToConversation(intent.conversationId);
    return;
  }

  // The intent may carry no workspace (stale payload). Every conversation this client
  // has opened before keeps its workspace in the subscribed map — resolve through
  // it rather than silently dropping the click.
  const workspacePath = intent.workspacePath ?? connection.subscribedConversations.get(intent.conversationId);

  // A focused existing window can be in backoff or mid-restore. Queue the
  // adopt intent instead of attempting open_conversation over a dead socket.
  if (workspacePath && !connection.ready) {
    connection.pendingAdopt = { conversationId: intent.conversationId, workspacePath };
    connection.connect();
    return;
  }

  if (workspacePath) {
    await openExistingConversation(intent.conversationId, workspacePath, { switchTo: true });
  }
  // No workspace resolvable anywhere: stay put. An unresolvable conversation must not
  // bounce the view the user is already on.
}

/** Remove every client-side trace of a conversation before its server command settles. */
function removeConversationLocally(conversationId: string, passive = false): void {
  attachedConversationIds.delete(conversationId);
  lifecycleAttachmentPromises.delete(conversationId);
  conversationRegistry.removeConversation(conversationId, { passive });
  connection.removeSubscribedConversation(conversationId);
  commandStore.removeConversation(conversationId);
}

/** Drop every client-side trace of a conversation that is gone server-side
 *  (`conversation_not_found`) so no orphan lingers. */
function dropConversation(conversationId: string, passive = false): void {
  removeConversationLocally(conversationId, passive);
}

export async function openTeam(team: TeamInfo): Promise<void> {
  const conversationId = connection.publicConversationId(team.id);
  if (conversationRegistry.isActiveConversation(conversationId)) {
    switchToConversation(conversationId);
    return;
  }
  if (!(await openExistingConversation(conversationId, team.workspacePath))) {
    throw new Error('Could not open the Team board.');
  }
}

function beginArchiveRead(conversationId: string): void {
  if (!Object.hasOwn(conversationRegistry.conversations, conversationId)) {
    return;
  }
  const entry = conversationRegistry.conversations[conversationId];
  entry.archived = true;
  entry.features = [];
  // The transcript can arrive before the response that says a task must be restored.
  entry.isRestoring = true;
}

function applyExistingOpen(conversationId: string, data: ValidatedOpenConversationData): void {
  if (!Object.hasOwn(conversationRegistry.conversations, conversationId)) {
    return;
  }
  const entry = conversationRegistry.conversations[conversationId];
  if (entry.archived) {
    entry.isRestoring = false;
  }
  entry.archived = data.archived;
  entry.archivedTask = data.archivedTask;
  conversationRegistry.setRestorable(conversationId, true);
  if (data.workspacePath) {
    conversationRegistry.setConversationWorkspace(conversationId, data.workspacePath);
  }
  if (data.workspace) {
    conversationRegistry.bindConversationWorkspace(conversationId, data.workspace);
  }
  applyOpenConversationData(conversationId, data);
  attachedConversationIds.add(conversationId);
}

export async function resumeArchivedConversation(conversationId: string): Promise<void> {
  const entry = conversationRegistry.conversations[conversationId];
  if (!entry?.archived) {
    return;
  }
  if (entry.archivedTask) {
    throw new Error('Restore the task before sending.');
  }
  const workspacePath = entry.workspacePath;
  await connection.unarchiveForSend(conversationId, workspacePath);
  if (!conversationRegistry.conversations[conversationId]) {
    return;
  }
  const response = await connection.send({ type: 'open_conversation', conversationId, workspacePath });
  if (!response.success) {
    throw new Error(response.error || 'Could not resume this conversation.');
  }
  const data = validatedOpenConversationData(response.data);
  if (data.archived) {
    throw new Error('Conversation is still archived.');
  }
  applyExistingOpen(conversationId, data);
}

/** Open a conversation by id. `workspacePath` may be unknown for a deep link — the
 *  server then resolves the workspace and reports it in the response. Explicit
 *  opens preserve the original request semantics and always ask the server. */
export async function openExistingConversation(
  conversationId: string,
  workspacePath: string | undefined,
  opts?: { switchTo?: boolean; reportFailure?: boolean; harness?: ConversationCapabilities; archived?: boolean },
): Promise<boolean> {
  const workspaceName = workspacePath ? workspacePath.split('/').pop() || 'Unknown' : 'Unknown';
  const shouldSwitch = opts?.switchTo !== false;
  const reportFailure = opts?.reportFailure ?? shouldSwitch;
  if (reportFailure) {
    conversationRegistry.openError = null;
  }
  if (!Object.hasOwn(conversationRegistry.conversations, conversationId) && conversationId in conversationRegistry.conversations) {
    return false;
  }
  const existing = conversationRegistry.conversations[conversationId];
  const alreadyTracked = !!existing;
  if (!existing) {
    const harness = opts?.harness;
    const features = harness?.features ?? advertisedHarness(conversationId, harness?.harnessId)?.features;
    conversationRegistry.addConversation(conversationId, workspacePath ?? '', workspaceName, { ...harness, features, restoreDraft: true });
  } else if (existing.features === undefined && opts?.harness?.features !== undefined) {
    existing.features = [...opts.harness.features];
  }
  let archived = opts?.archived ?? existing?.archived;
  if (archived) {
    beginArchiveRead(conversationId);
  }
  connection.addSubscribedConversation(conversationId, workspacePath ?? '', archived);
  if (shouldSwitch) {
    conversationRegistry.switchTo(conversationId, { local: true });
  }

  try {
    let response = await connection.send({ type: 'open_conversation', workspacePath, conversationId, ...(archived && { archived: true }) });
    if (!response.success && response.error === 'conversation_archived' && !archived && reportFailure) {
      // Deep links don't know the archive state until the server resolves the ID.
      archived = true;
      beginArchiveRead(conversationId);
      connection.addSubscribedConversation(conversationId, workspacePath ?? '', true);
      response = await connection.send({ type: 'open_conversation', workspacePath, conversationId, archived: true });
    }
    if (!response.success) {
      if (reportFailure) {
        conversationRegistry.openError = response.error ? `Could not reopen conversation: ${response.error}` : 'Could not reopen conversation.';
      }
      if (response.error === 'conversation_archived') {
        connection.removeSubscribedConversation(conversationId);
        if (alreadyTracked) {
          conversationRegistry.setRestorable(conversationId, false);
        } else {
          dropConversation(conversationId);
        }
        return false;
      }
      if (isConversationNotFoundError(response.error)) {
        dropConversation(conversationId);
        return false;
      }
      // A transient failure must not wipe a pre-existing tab. Only tear down
      // state that this attachment created.
      if (!alreadyTracked) {
        dropConversation(conversationId);
      }
      return false;
    }

    const data = validatedOpenConversationData(response.data);
    if (archived && !data.archived) {
      throw new Error('Archived transcript unavailable.');
    }
    connection.addSubscribedConversation(conversationId, data.workspacePath ?? workspacePath ?? '', data.archived);
    applyExistingOpen(conversationId, data);
    cancelledNewConversationIds.delete(conversationId);
    // Route adoption may have selected before the archive link existed.
    if (shouldSwitch || (archived && reportFailure && conversationRegistry.viewedConversationId === conversationId)) {
      conversationRegistry.selectConversation(conversationId);
    }
    return true;
  } catch (error) {
    console.error('[ConversationRegistry] Failed to open existing conversation:', error);
    if (reportFailure) {
      conversationRegistry.openError = error instanceof Error ? `Could not reopen conversation: ${error.message}` : 'Could not reopen conversation.';
    }
    if (!alreadyTracked) {
      dropConversation(conversationId);
    }
    return false;
  }
}

/** Attach one lifecycle push in the background. Attachments dedupe by real
 * conversation ID; explicit opens do not use this cache. */
function attachOpenedConversationInBackground(conversationId: string, workspacePath: string): void {
  if (attachedConversationIds.has(conversationId) || lifecycleAttachmentPromises.has(conversationId)) {
    return;
  }
  const opening = openExistingConversation(conversationId, workspacePath, { switchTo: false });
  lifecycleAttachmentPromises.set(conversationId, opening);
  void opening.then(
    (attached) => {
      if (lifecycleAttachmentPromises.get(conversationId) !== opening) {
        return;
      }
      lifecycleAttachmentPromises.delete(conversationId);
      if (attached) {
        attachedConversationIds.add(conversationId);
      }
    },
    () => {
      if (lifecycleAttachmentPromises.get(conversationId) === opening) {
        lifecycleAttachmentPromises.delete(conversationId);
      }
    },
  );
}

/** Attach a lifecycle push in the background. It never changes the viewed
 *  conversation and never reconciles an optimistic placeholder. */
function attachOpenedConversation(event: ConversationOpenedEvent): void {
  const conversationId = event.conversationId;
  if (conversationId.startsWith('pending-') || cancelledNewConversationIds.has(conversationId)) {
    return;
  }
  const workspace = event.workspace;
  const workspacePath = workspace?.path ?? '';
  const existing = conversationRegistry.conversations[conversationId];
  const { harnessId, harnessLabel, features } = event;
  if (!existing) {
    conversationRegistry.addConversation(conversationId, workspacePath, workspace?.name ?? 'Unknown', { restoreDraft: true, harnessId, harnessLabel, features });
  } else {
    if (harnessId !== undefined) {
      existing.harnessId = harnessId;
    }
    if (harnessLabel !== undefined) {
      existing.harnessLabel = harnessLabel;
    }
    if (features !== undefined) {
      existing.features = [...features];
    }
    if (workspacePath && existing.workspacePath !== workspacePath) {
      conversationRegistry.setConversationWorkspace(conversationId, workspacePath);
    }
  }
  if (workspace) {
    conversationRegistry.bindConversationWorkspace(conversationId, workspace);
  }
  connection.addSubscribedConversation(conversationId, workspacePath);
  attachOpenedConversationInBackground(conversationId, workspacePath);
}

/** Remove a failed optimistic placeholder without changing a deliberate view.
 * When the placeholder still owns the view, restore the view captured before
 * this request. Missing history intentionally falls back to the dashboard. */
function cleanupFailedNewConversation(placeholderId: string, request: PendingNewConversationRequest): void {
  const placeholderWasViewed = conversationRegistry.viewedConversationId === placeholderId;
  const placeholder = conversationRegistry.conversations[placeholderId];
  if (placeholder) {
    if (!request.cancelled && placeholder.draftText) {
      failedOpenDrafts.set(request.workspacePath, placeholder.draftText);
    }
    conversationRegistry.removeConversationQuietly(placeholderId);
  }
  if (!placeholderWasViewed || request.cancelled) {
    return;
  }

  const previousId = request.previousViewedConversationId;
  if (previousId !== null && conversationRegistry.conversations[previousId]) {
    conversationRegistry.switchTo(previousId, { replace: true });
  } else if (request.previousIdle) {
    conversationRegistry.goIdle();
  } else {
    conversationRegistry.goHome({ replace: true });
  }
}

async function reconcileNewConversationResponse(tempId: string, response: PimoteResponse): Promise<PimoteResponse> {
  const request = pendingNewConversationRequests.get(tempId);
  if (!request) {
    return response;
  }
  pendingNewConversationRequests.delete(tempId);
  const placeholder = conversationRegistry.conversations[tempId];

  if (!response.success) {
    if (!request.cancelled && conversationRegistry.viewedConversationId === tempId) {
      conversationRegistry.openError = response.error ? `Could not start conversation: ${response.error}` : 'Could not start conversation.';
    }
    cleanupFailedNewConversation(tempId, request);
    return response;
  }

  const data = validatedOpenConversationData(response.data);
  const realId = data.conversationId;
  if (!realId) {
    cleanupFailedNewConversation(tempId, request);
    return response;
  }

  // A closed placeholder owns this request. The server can still finish the
  // open, so close the real conversation after the response instead of sending a
  // meaningless close_conversation for pending-*.
  if (request.cancelled) {
    if (data.meta?.durable || data.workspace?.nature === 'agent') {
      return { ...response, success: false, error: 'conversation_open_cancelled' };
    }
    cancelledNewConversationIds.add(realId);
    if (conversationRegistry.conversations[realId]) {
      removeConversationLocally(realId);
    }
    if (placeholder) {
      conversationRegistry.removeConversationQuietly(tempId);
    }
    connection.send({ type: 'close_conversation', conversationId: realId }).catch(() => {});
    return { ...response, success: false, error: 'conversation_open_cancelled' };
  }

  const durable = data.meta?.durable || data.workspace?.nature === 'agent';
  registerCreatedConversation(realId, data, request.workspacePath, durable ? undefined : request.harness);
  const placeholderWasViewed = conversationRegistry.viewedConversationId === tempId;
  if (placeholder) {
    if (placeholder.draftFiles.items.length) {
      conversationRegistry.conversations[realId].draftFiles = placeholder.draftFiles;
    }
    if (placeholder.draftText) {
      const { durable, draftText } = conversationRegistry.conversations[realId];
      const previous = durable && draftText && draftText !== placeholder.draftText ? `${draftText}\n\n` : '';
      conversationRegistry.setDraftText(realId, previous + placeholder.draftText, { notify: false });
    }
    conversationRegistry.removeConversationQuietly(tempId);
  }
  if (placeholderWasViewed) {
    conversationRegistry.switchTo(realId);
    conversationRegistry.selectConversation(realId);
  }
  return response;
}

function registerCreatedConversation(realId: string, data: ValidatedOpenConversationData, fallbackWorkspacePath: string, harness?: ConversationHarness): void {
  bindCreatedConversation(realId, data, fallbackWorkspacePath, harness);

  // A lifecycle push can create and attach this real conversation before the
  // command response. New-conversation opens carry their empty snapshot in the
  // response; existing lifecycle attachments keep their already replayed data.
  const lifecycleAttachment = lifecycleAttachmentPromises.get(realId);
  const fetchInitialSnapshot = () => {
    if (attachedConversationIds.has(realId) || !conversationRegistry.conversations[realId]) {
      return;
    }
    attachedConversationIds.add(realId);
    void fetchFullConversationData(realId);
  };
  if (data.initialSnapshot?.conversationId === realId) {
    conversationRegistry.handleEvent(data.initialSnapshot);
    connection.recordAppliedInitialSnapshot(realId, data.initialSnapshot);
    attachedConversationIds.add(realId);
  } else if (lifecycleAttachment) {
    void lifecycleAttachment.then((attached) => {
      if (!attached) {
        fetchInitialSnapshot();
      }
    });
  } else {
    fetchInitialSnapshot();
  }
}

function bindCreatedConversation(realId: string, data: ValidatedOpenConversationData, fallbackWorkspacePath: string, harness?: ConversationHarness): void {
  const workspace = data.workspace;
  const workspacePath = data.workspacePath ?? workspace?.path ?? fallbackWorkspacePath;
  const realState = conversationRegistry.conversations[realId];
  if (!realState) {
    conversationRegistry.addConversation(realId, workspacePath, workspace?.name ?? workspacePath.split('/').pop() ?? 'Unknown', {
      ...describeConversationHarness(harness),
      restoreDraft: true,
    });
  } else if (realState.features === undefined && harness?.features !== undefined) {
    realState.features = [...harness.features];
  }
  if (workspacePath) {
    conversationRegistry.setConversationWorkspace(realId, workspacePath);
  }
  if (workspace) {
    conversationRegistry.bindConversationWorkspace(realId, workspace);
  }
  connection.addSubscribedConversation(realId, workspacePath);
  applyOpenConversationData(realId, data);
}

export async function forkConversation(conversationId: string, entryId: string, workspacePath: string): Promise<{ conversationId: string; selectedText?: string } | null> {
  const response = await connection.send({ type: 'fork', conversationId, entryId, workspacePath });
  if (!response.success) {
    throw new Error(response.error || 'Could not fork this conversation.');
  }
  const result = isObject(response.data) ? response.data : undefined;
  if (result && 'cancelled' in result && result.cancelled === true) {
    return null;
  }
  const data = validatedOpenConversationData(response.data);
  if (!data.conversationId || data.conversationId === conversationId) {
    throw new Error('The server did not open a new conversation.');
  }
  bindCreatedConversation(data.conversationId, data, workspacePath);
  attachedConversationIds.add(data.conversationId);
  const selectedText = result && 'selectedText' in result && typeof result.selectedText === 'string' ? result.selectedText : undefined;
  return { conversationId: data.conversationId, selectedText };
}

/** Start a new conversation and return the server response. Each call owns one
 * placeholder and one continuation, so parallel opens can resolve in any order. */
export async function openNewConversation(workspacePath: string, nature?: WorkspaceInfo['nature']): Promise<PimoteResponse> {
  conversationRegistry.openError = null;
  const placeholderId = `pending-${crypto.randomUUID()}`;
  const workspaceName = workspacePath.split('/').pop() || 'Unknown';
  const previousViewedConversationId = conversationRegistry.viewedConversationId;
  const previousIdle = conversationRegistry.idle;
  const agent = nature === 'agent' || !!connection.managerLabel(workspacePath);
  const harness = agent ? undefined : serverCapabilities.defaultHarness;
  conversationRegistry.addConversation(placeholderId, workspacePath, workspaceName, describeConversationHarness(harness));
  if (agent) {
    conversationRegistry.conversations[placeholderId].durable = true;
  }
  const retryDraft = failedOpenDrafts.get(workspacePath);
  if (retryDraft) {
    failedOpenDrafts.delete(workspacePath);
    conversationRegistry.setDraftText(placeholderId, retryDraft, { notify: false });
  }
  conversationRegistry.switchTo(placeholderId);
  const request: PendingNewConversationRequest = {
    workspacePath,
    harness,
    previousViewedConversationId,
    previousIdle,
    cancelled: false,
  };
  pendingNewConversationRequests.set(placeholderId, request);

  try {
    const response = await connection.send({ type: 'open_conversation', workspacePath });
    return await reconcileNewConversationResponse(placeholderId, response);
  } catch (error) {
    return reconcileNewConversationResponse(placeholderId, { id: '', success: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Cancel one optimistic open. The wire request cannot be withdrawn, but its
 *  continuation will close the real conversation if the server later succeeds. */
function cancelNewConversation(placeholderId: string): boolean {
  const request = pendingNewConversationRequests.get(placeholderId);
  if (!request) {
    return false;
  }
  request.cancelled = true;
  if (conversationRegistry.conversations[placeholderId]) {
    conversationRegistry.removeConversation(placeholderId);
  }
  connection.removeSubscribedConversation(placeholderId);
  commandStore.removeConversation(placeholderId);
  return true;
}

// A socket drop invalidates lifecycle attachment state. Reconnect restore
// commands rebuild server ownership; a later push must not trust stale cache.
connection.onDisconnect(() => {
  conversationRegistry.prepareSubagentViewsForReconnect();
  attachedConversationIds.clear();
  lifecycleAttachmentPromises.clear();
  cancelledNewConversationIds.clear();
});

// Subscribe to connection events and route to the registry
connection.onEvent((event) => {
  switch (event.type) {
    case 'conversation_opened': {
      attachOpenedConversation(event);
      break;
    }
    case 'conversation_closed': {
      if (event.reason !== 'archived') {
        clearConversationDraft(event.conversationId);
      }
      removeConversationLocally(event.conversationId, true);
      // The ordered close push is authoritative. A later legitimate conversation
      // with this identity can now attach normally.
      cancelledNewConversationIds.delete(event.conversationId);
      break;
    }
    case 'conversation_replaced': {
      const replaced = event;
      const workspace = replaced.workspace;
      const workspaceName = workspace?.name ?? 'Unknown';
      conversationRegistry.replaceConversation(replaced.oldConversationId, replaced.newConversationId, workspace?.path ?? '', workspaceName, { passive: true });
      if (workspace) {
        conversationRegistry.bindConversationWorkspace(replaced.newConversationId, workspace);
      }
      const data: Pick<OpenConversationResponseData, 'meta' | 'commands'> = {};
      if (replaced.meta) {
        data.meta = replaced.meta;
      }
      if (replaced.commands) {
        data.commands = replaced.commands;
      }
      applyOpenConversationData(replaced.newConversationId, data);
      connection.removeSubscribedConversation(replaced.oldConversationId);
      connection.addSubscribedConversation(replaced.newConversationId, workspace?.path ?? '');
      commandStore.removeConversation(replaced.oldConversationId);
      void fetchFullConversationData(replaced.newConversationId);
      break;
    }
    case 'conversation_commands_changed': {
      const commands = event;
      commandStore.setCommands(commands.conversationId, commands.commands);
      break;
    }
    default: {
      // Route all other events with conversationId to the registry
      if ('conversationId' in event) {
        conversationRegistry.handleEvent(event);
      }
      break;
    }
  }
});

// When a restore/open succeeds during the reconnect sync, rebind the conversation's
// workspace row from the response. Restores (live reclaim, disk reopen) emit no
// conversation_opened event, so without this a restarted client keeps the hydrated
// workspace-less state and the conversation chip falls back to the code-nature glyph.
connection.onConversationRestored = (conversationId, data) => {
  if (!conversationRegistry.conversations[conversationId]) {
    if (!connection.subscribedConversations.has(conversationId)) {
      return;
    }
    const workspacePath = data.workspacePath ?? connection.subscribedConversations.get(conversationId) ?? '';
    conversationRegistry.addConversation(conversationId, workspacePath, workspacePath.split('/').pop() || 'Unknown', { restoreDraft: true });
  }
  applyExistingOpen(conversationId, validatedOpenConversationData(data));
};

// When restoring/opening is rejected because the conversation is gone server-side
// (never persisted, pruned idle slot), delete the orphan locally. This fires
// from the reconnect restore loop where no `openExistingConversation` call frame
// owns the cleanup.
connection.onConversationNotFound = (conversationId) => {
  dropConversation(conversationId, true);
};

// A non-definitive reconnect failure still leaves this client without a valid
// observer. No client-side detach is sent: cleanup rests on the server's
// same-id takeover eviction (DR-067), which detaches the tab's dead socket's
// observers. This callback removes only the local conversation entry.
connection.onConversationRestoreFailed = (conversationId) => {
  if (conversationRegistry.viewedConversationId === conversationId) {
    conversationRegistry.openError = 'Could not restore conversation.';
  }
  dropConversation(conversationId, true);
};

// The user's server profile no longer holds this conversation (another connection
// detached or closed it, or a stale local stray lost the reconcile). Remove
// it locally the same way a definitive not-found does.
connection.onConversationDropped = (conversationId) => {
  dropConversation(conversationId, true);
};

// The reconcile adopted a profile conversation this tab never tracked. Create the
// registry entry BEFORE the open goes out: the server replays conversation state
// (full_resync) before the open_conversation response, and handleEvent drops
// events for conversations the registry does not track — a late entry would
// render the conversation empty forever.
connection.onReconcileAdopt = (conversationId, workspacePath, archived) => {
  if (!conversationRegistry.conversations[conversationId]) {
    conversationRegistry.addConversation(conversationId, workspacePath, workspacePath.split('/').pop() || 'Unknown', { restoreDraft: true });
  }
  if (archived) {
    beginArchiveRead(conversationId);
  }
};

connection.onConversationArchived = (conversationId) => {
  conversationRegistry.setRestorable(conversationId, false);
};

// Order and selection ride one event: apply both, then let the selection move
// this connection's view. The connect burst's event decides the landing
// conversation, so a reconnect lands where the user last was (D8).
connection.onUserConversationFacts = (facts) => {
  conversationRegistry.applyUserConversationFacts(facts);
};

connection.onUserViews = (views) => {
  conversationRegistry.applyUserViews(views);
};

connection.onPendingAdopt = (conversationId, workspacePath, { openDownloads }) => {
  const intent: AppNotificationIntent = { conversationId, workspacePath };
  if (openDownloads) {
    intent.openDownloads = true;
  }
  void routeNotificationIntent(intent);
};

// After restore completes, refresh per-conversation supplemental data and restore
// the correct viewed conversation on the server.
connection.onReconnected = () => {
  for (const conversation of conversationRegistry.activeConversations) {
    if (conversation.conversationId.startsWith('pending-')) {
      continue;
    }
    // A bash response can be accepted by the server just before the socket
    // drops. Incremental replay intentionally excludes the live delta stream,
    // so reconcile pending executions from the durable conversation snapshot before
    // allowing the user to submit another command. Never re-dispatch the text.
    if (conversationRegistry.hasPendingBash(conversation.conversationId)) {
      void fetchFullConversationData(conversation.conversationId);
    }
  }
  const viewedId = conversationRegistry.viewedConversationId;
  if (viewedId && !viewedId.startsWith('pending-')) {
    conversationRegistry.selectConversation(viewedId);
  }
  conversationRegistry.restoreUserViews();
};

// Helper that also makes the conversation the user's selection
export function switchToConversation(conversationId: string): void {
  conversationRegistry.switchTo(conversationId, { local: true });
  conversationRegistry.selectConversation(conversationId);
}

/** Abort a conversation and recover the queues acknowledged by the server into its draft. */
export async function abortConversation(conversationId: string): Promise<void> {
  if (!hasConversationFeature(conversationRegistry.getConversationState(conversationId), 'cancel')) {
    return;
  }
  try {
    const response = await conversationRegistry.sendSurfaceCommand(conversationId, { type: 'abort' });
    if (!response.success) {
      console.error('[ConversationRegistry] Failed to abort conversation:', response.error ?? 'unknown error');
    }
  } catch (error) {
    console.error('[ConversationRegistry] Failed to send abort:', error);
  }
}

/** Remove a conversation from the client before its server command settles. */
export function removeConversationOptimistically(conversationId: string): boolean {
  if (!conversationRegistry.conversations[conversationId]) {
    return false;
  }
  clearConversationDraft(conversationId);
  if (cancelNewConversation(conversationId)) {
    return true;
  }
  removeConversationLocally(conversationId);
  return true;
}

/** Close a conversation optimistically, then let the server finish the close. */
export function closeConversation(conversationId: string): void {
  if (!removeConversationOptimistically(conversationId)) {
    return;
  }
  // cancelNewConversation handled its own continuation and must never detach the
  // temporary placeholder id.
  if (pendingNewConversationRequests.has(conversationId)) {
    return;
  }
  connection.send({ type: 'detach_conversation', conversationId }).catch(() => {});
}

/** Open another conversation in the same workspace. */
export function newConversationInWorkspace(conversationId: string): Promise<PimoteResponse | undefined> {
  const conversation = conversationRegistry.conversations[conversationId];
  if (!conversation?.workspacePath || conversation.durable) {
    return Promise.resolve(undefined);
  }
  return openNewConversation(conversation.workspacePath);
}

/** In-flight replacement per conversation: a fast double-fire (double-tap on the
 *  control, /new while a placeholder open is unresolved) reuses the running
 *  replacement instead of creating a second fresh conversation. */
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- replacement deduplication bookkeeping, not reactive UI state
const inFlightReplacements = new Map<string, Promise<PimoteResponse | undefined>>();

/** Start a fresh conversation in this workspace and drop the old one from the user's
 *  open-conversation list everywhere: open (attach, view, profile link), then a
 *  user-level detach of the old id. Returns the running replacement on re-entry. */
export async function replaceConversationWithFresh(conversationId: string): Promise<PimoteResponse | undefined> {
  const running = inFlightReplacements.get(conversationId);
  if (running) {
    return running;
  }
  const replacement = (async () => {
    const response = await newConversationInWorkspace(conversationId);
    // Only a successful open may unlink the old id: on failure the user stays
    // in it, and a cancelled open already tore the fresh conversation down.
    if (response?.success) {
      closeConversation(conversationId);
    }
    return response;
  })();
  inFlightReplacements.set(conversationId, replacement);
  try {
    return await replacement;
  } finally {
    inFlightReplacements.delete(conversationId);
  }
}
