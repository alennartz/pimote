// SessionRegistry — Svelte 5 runes-based session state manager
//
// This class MUST live in a .svelte.ts file so the Svelte compiler can
// transform $state() runes on class fields into reactive getter/setter pairs.
// Svelte 5's $state() proxy only wraps plain objects and arrays — class
// instances are returned as-is. That means wrapping `new SessionRegistry()`
// with $state() does nothing. The runes must be on the individual fields.

import type {
  FullResyncEvent,
  PimoteEvent,
  PimoteCommand,
  PimoteSessionSurfaceCommand,
  PimoteSubagentSurfaceRelayCommand,
  ViewSessionCommand,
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
  SessionState,
  SessionFeature,
  PromptCommandInfo,
  SessionChatSnapshot,
  ChatPendingMessage,
  SessionMeta,
  HandoffOrigin,
  HandoffCommand,
  HandoffResponseData,
  SwitchHarnessCommand,
  SwitchHarnessResponseData,
  GitScope,
  OpenSessionCommand,
  OpenSessionResponseData,
  SessionOpenedEvent,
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

import { attachmentPreview, isPimoteCommandEnvelope, isPimoteTokenTotals, summarizeAssistantRowUsage } from '@pimote/shared';
import { connection, isSessionNotFoundError } from './connection.svelte.js';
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
import { isCommandInfoArray, isHandoffOrigin, isWorkspaceInfo, isObject, isSessionMeta } from '../wire-guards.js';
import { followDecision, moveChipOrder, projectChipOrder } from './user-session-facts.js';
import type { UserSessionFacts } from './user-session-facts.js';
import { handleDownloadNotificationIntent } from '../download-notification-intent.js';
import type { DownloadNotificationIntent } from '../download-notification-intent.js';
import { clearSessionDraft, getSessionDraft, setSessionDraft } from './persistence.js';
import { joinDrafts } from '../rich/interactive/replies.js';
import { isMobileViewport } from '../mobile-viewport.svelte.js';
import { isStaticReportUrl } from '../static-report-navigation.js';
import { localActivity } from '../local-activity.svelte.js';
import { applyPresentationUpdate } from '../presentation-patch.js';
import type { PendingTranscriptJump } from '../transcript-navigation.js';
import { getHarnessLabel, hasSessionFeature } from '../session-harness.js';
import type { SessionHarness } from '../session-harness.js';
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
  readonly savedSessionId?: string;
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

/** Runtime identity of a borrowed child view carried as PerSessionState. */
function isSubagentAttachmentState(state: PerSessionState): state is SubagentAttachmentState {
  return 'rootSessionId' in state && typeof state.rootSessionId === 'string' && 'path' in state && isStringArray(state.path);
}

/** Model identity from SessionState: `{provider, id, name}` or a cleared model. */
function isModelInfo(value: unknown): value is SessionState['model'] {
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

function isContextUsage(value: unknown): value is SessionMeta['contextUsage'] {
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

function isSessionState(value: unknown): value is SessionState {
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
    'sessionId' in value &&
    typeof value.sessionId === 'string' &&
    (!('harnessId' in value) || value.harnessId === undefined || typeof value.harnessId === 'string') &&
    (!('harnessLabel' in value) || value.harnessLabel === undefined || typeof value.harnessLabel === 'string') &&
    (!('features' in value) || value.features === undefined || isStringArray(value.features)) &&
    (!('promptCommands' in value) || value.promptCommands === undefined || isPromptCommandInfoArray(value.promptCommands)) &&
    (!('contextUsage' in value) || value.contextUsage === undefined || isContextUsage(value.contextUsage)) &&
    (!('tokenUsage' in value) || value.tokenUsage === undefined || isPimoteTokenTotals(value.tokenUsage)) &&
    (!('sessionFile' in value) || value.sessionFile === undefined || typeof value.sessionFile === 'string') &&
    (!('cwd' in value) || value.cwd === undefined || typeof value.cwd === 'string') &&
    (!('sessionName' in value) || value.sessionName === undefined || typeof value.sessionName === 'string') &&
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

export async function loadHistoryPage(sessionId: string, anchor: TranscriptQuery['anchor'], signal?: AbortSignal) {
  const page = historyPage(await connection.send({ type: 'get_transcript_window', sessionId, query: { anchor, count: 40 } }));
  if (anchor.kind === 'before' && page.hasOlder && page.firstId === anchor.entryId) {
    throw new Error('Could not advance conversation history.');
  }
  const deferred = page.messages.filter((message) => message.deferred);
  // The content endpoint accepts at most 32 IDs per request, including tool results.
  for (let i = 0; i < deferred.length; i += 32) {
    signal?.throwIfAborted();
    const entryIds = deferred.slice(i, i + 32).flatMap((message) => (message.entryId ? [message.entryId] : []));
    const content = historyPage(await connection.send({ type: 'get_entry_content', sessionId, entryIds }));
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
    'sessionId' in value &&
    typeof value.sessionId === 'string' &&
    'state' in value &&
    isSessionState(value.state) &&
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

/** Open-session response fields this registry consumes, each kept only when it
 *  matches the wire contract. Malformed fields fall back to the caller's
 *  existing defaults. */
type ValidatedOpenSessionData = Partial<Pick<OpenSessionResponseData, 'sessionId' | 'workspacePath' | 'workspace' | 'meta' | 'commands' | 'initialSnapshot'>>;

function validatedOpenSessionData(value: unknown): ValidatedOpenSessionData {
  if (!isObject(value)) {
    return {};
  }
  const data: ValidatedOpenSessionData = {};
  if ('sessionId' in value && typeof value.sessionId === 'string') {
    data.sessionId = value.sessionId;
  }
  if ('workspacePath' in value && typeof value.workspacePath === 'string') {
    data.workspacePath = value.workspacePath;
  }
  if ('workspace' in value && isWorkspaceInfo(value.workspace)) {
    data.workspace = value.workspace;
  }
  if ('meta' in value && isSessionMeta(value.meta)) {
    data.meta = value.meta;
  }
  if ('commands' in value && isCommandInfoArray(value.commands)) {
    data.commands = value.commands;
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
  const sessionId = 'sessionId' in value ? stringField(value.sessionId) : undefined;
  const task = 'task' in value ? stringField(value.task) : undefined;
  const channels = 'channels' in value ? stringArrayField(value.channels) : undefined;
  const model = 'model' in value ? stringField(value.model) : undefined;
  const draft: MutableSubagentResurrectionDraft = {};
  if (sessionId) {
    draft.savedSessionId = sessionId;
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
  if (first.savedSessionId !== undefined || second.savedSessionId !== undefined) {
    merged.savedSessionId = second.savedSessionId ?? first.savedSessionId;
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

/** Session state plus the identity and lifetime of its borrowed child view. */
export interface SubagentAttachmentState extends PerSessionState {
  readonly rootSessionId: string;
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

function makeSubagentSurfaceCommand(command: PimoteSessionSurfaceCommand, child: SubagentAttachmentState): PimoteSubagentSurfaceRelayCommand {
  const type = `subagent_${command.type}` as const;
  const relay = {
    ...command,
    type,
    sessionId: child.rootSessionId,
    path: child.path,
    incarnation: child.incarnation,
    expectedSessionId: child.sessionId,
  };
  if (!isPimoteCommandEnvelope({ type: command.type }) || !isPimoteCommandEnvelope(relay)) {
    throw new Error('Unsupported session-surface command');
  }
  return relay;
}

export interface SubagentRootState {
  readonly rootSessionId: string;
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
  readonly rootSessionId: string;
  readonly path: AgentPath;
  readonly reason: SubagentAttachmentCloseReason;
  /** Last known node metadata, when the provider supplied it before removal. */
  readonly node?: SubagentNodeSnapshot;
  /** Durable teardown metadata, available after reload or reconnect. */
  readonly resurrection?: SubagentResurrectionDraft;
}

export type ViewedSurface =
  | { readonly kind: 'root'; readonly rootSessionId: string; readonly session: PerSessionState }
  | { readonly kind: 'child'; readonly rootSessionId: string; readonly path: AgentPath; readonly attachment: SubagentAttachmentState };

type SessionCapabilities = Pick<SessionState, 'harnessId' | 'harnessLabel' | 'features'> & { handedOffFrom?: HandoffOrigin };

export interface OpenNewSessionOptions {
  harness?: SessionHarness;
  harnessId?: string;
  provider?: string;
  modelId?: string;
}

function isSessionHarnessDescriptor(value: SessionHarness | OpenNewSessionOptions | undefined): value is SessionHarness {
  return isObject(value) && 'id' in value && typeof value.id === 'string' && 'label' in value && typeof value.label === 'string';
}

function advertisedHarness(sessionId: string, harnessId?: string): SessionHarness | undefined {
  if (sessionId.includes('~') && !sessionId.startsWith(`${connection.serverId}~`)) {
    return undefined;
  }
  return serverCapabilities.harnesses.find((candidate) => candidate.id === harnessId);
}

function describeSessionHarness(harness: SessionHarness | undefined): SessionCapabilities {
  return { harnessId: harness?.id, harnessLabel: harness?.label, features: harness?.features };
}

interface PendingNewSessionRequest {
  workspacePath: string;
  harness?: SessionHarness;
  previousViewedSessionId: string | null;
  previousIdle: boolean;
  cancelled: boolean;
}

// New-session requests are independent. A singleton pending id cannot reconcile
// parallel opens or preserve the session that each caller is viewing.
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- request reconciliation registry, not reactive UI state
const pendingNewSessionRequests = new Map<string, PendingNewSessionRequest>();
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- picked up only on retry
const failedOpenDrafts = new Map<string, string>();
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- cancellation bookkeeping, not reactive UI state
const cancelledNewSessionIds = new Set<string>();
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- in-flight lifecycle attachment registry, not reactive UI state
const lifecycleAttachmentPromises = new Map<string, Promise<boolean>>();
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- attachment deduplication bookkeeping, not reactive UI state
const attachedSessionIds = new Set<string>();

function openDraftKey(workspacePath: string, harness?: SessionHarness): string {
  return JSON.stringify([workspacePath, harness?.default ? undefined : harness?.id]);
}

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

function initializeToolExecutionKey(executions: PerSessionState['toolExecutions'], toolCallId: string): void {
  if (!Object.hasOwn(executions, toolCallId) && toolCallId in executions) {
    Object.defineProperty(executions, toolCallId, { value: undefined, writable: true, enumerable: true, configurable: true });
  }
}

function reserveToolExecutionKey(session: PerSessionState, toolCallId: string): void {
  if (!Object.hasOwn(session.toolExecutions, toolCallId) && toolCallId in session.toolExecutions) {
    const executions = { ...session.toolExecutions };
    initializeToolExecutionKey(executions, toolCallId);
    session.toolExecutions = executions;
  }
}

function reserveCodemodeParents(session: PerSessionState, blocks: ReadonlyArray<PimoteMessageContent>): void {
  for (const block of blocks) {
    if (block.type === 'tool_call' && block.toolName === 'codemode' && block.toolCallId) {
      reserveToolExecutionKey(session, block.toolCallId);
    }
  }
}

function reserveToolResults(session: PerSessionState, blocks: ReadonlyArray<PimoteMessageContent>): void {
  for (const block of blocks) {
    if (block.type === 'tool_result' && block.toolCallId) {
      reserveToolExecutionKey(session, block.toolCallId);
    }
  }
}

function rememberCodemodeParents(executions: PerSessionState['toolExecutions'], messageKey: string | null, blocks: ReadonlyArray<PimoteMessageContent>): void {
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

function startToolExecution(executions: PerSessionState['toolExecutions'], toolCallId: string, name: string, args: unknown): void {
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

function applyToolResults(executions: PerSessionState['toolExecutions'], message: PimoteAgentMessage): void {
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

export function projectToolExecutions(messages: ReadonlyArray<PimoteAgentMessage>, messageKeys: ReadonlyArray<string>): PerSessionState['toolExecutions'] {
  const executions: PerSessionState['toolExecutions'] = {};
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

function cancelPendingCodemodeExecutions(executions: PerSessionState['toolExecutions']): void {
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
function firstOptimisticRow(session: Pick<PerSessionState, 'messages' | 'messageKeys' | 'optimisticEntries'>): number {
  for (const entry of session.optimisticEntries) {
    const index = session.messageKeys.indexOf(entry.key);
    if (index !== -1) {
      return index;
    }
  }
  return session.messages.length;
}

/** Zip saved tail IDs into finalized messages. Pi persists every finalized message, aborted ones included. */
function hydrateMessageEntryIds(session: Pick<PerSessionState, 'messages' | 'messageKeys' | 'optimisticEntries'>, ids: ReadonlyArray<string>): void {
  const pendingKeys = new Set(session.optimisticEntries.map((entry) => entry.key));
  let idIndex = ids.length - 1;
  for (let index = session.messages.length - 1; index >= 0 && idIndex >= 0; index--) {
    if (pendingKeys.has(session.messageKeys[index])) {
      continue;
    }
    const message = session.messages[index];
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

export interface PerSessionState {
  durable?: true;
  team?: true;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  historyError?: string;
  sessionId: string;
  harnessId?: string;
  harnessLabel?: string;
  features?: ReadonlyArray<SessionFeature>;
  promptCommands?: ReadonlyArray<PromptCommandInfo>;
  /** Source conversation metadata when created via /handoff. */
  handedOffFrom?: HandoffOrigin;
  /** Path of the session's JSONL file on the server; undefined until pi persists it. */
  sessionFile: string | undefined;
  /** Whether this session belongs in the reconnect restore set. */
  restorable: boolean;
  /** Working directory of this conversation's runtime, or null until known. */
  cwd: string | null;
  /** Invalidates in-flight cwd responses after a newer state arrives. */
  cwdRevision: number;
  workspacePath: string;
  workspaceName: string;
  /** The workspace object this session belongs to — canonicalized through the
   *  workspace model when one is bound, so workspace metadata updates flow through
   *  the shared object. Bound from the server's WorkspaceInfo (session_opened,
   *  session_replaced): `workspacePath` is the workspace's path, never the
   *  session's cwd, and the two can differ — the event is the authoritative
   *  link, and the workspace need not appear in any list window. Null until
   *  reported. */
  workspace: WorkspaceInfo | null;
  firstMessage: string | undefined;
  messages: Array<PimoteAgentMessage>;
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
  sessionName: string | null;
  extensionTitle: string | null;
  restoreMode: RestoreMode | null;
  isRestoring: boolean;
  panelCards: Array<Card>;
  /** Pending user-approved file downloads offered for this session. */
  downloads: Array<DownloadItem>;
  widgetCards: Record<string, Card>;
  contextUsage: SessionMeta['contextUsage'];
  /** Complete session cost in USD, or null when not reported. */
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
  chat?: SessionChatSnapshot;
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
  toViewed(sessionId: string | null, opts: { replace: boolean }): void;
  followsSelection?(): boolean;
  toIdle?(): void;
  isIdle?(): boolean;
  canYield?(parking: boolean): boolean;
}

export class SessionRegistry {
  /** Receives typed updates after their owning session snapshot has been reduced. */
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

  /** Called once from lib/nav.ts at app boot to mirror viewed-session changes into the URL. */
  setViewNavigator(nav: ViewNavigator): void {
    this.viewNavigator = nav;
  }

  /** Workspace-model canonicalizer for bindSessionWorkspace — collapses wire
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
    return this.viewNavigation?.target === this.viewedSessionId;
  }

  /** The URL caught up to the registry's view, or took the lead — drop the in-flight marker. */
  clearViewNavigation(): void {
    this.viewNavigation = null;
  }

  private navigateToViewed(replace: boolean, passive = false): void {
    if (!this.viewNavigator || (passive && this.viewNavigator.followsSelection?.() === false)) {
      return;
    }
    this.viewNavigation = { target: this.viewedSessionId };
    this.viewNavigator.toViewed(this.viewedSessionId, { replace });
  }

  sessions: Record<string, PerSessionState> = $state({});
  openError: string | null = $state(null);
  private viewedId = $state<string | null>(null);
  /** An advance awaiting fresh queue facts belongs to just one visit, even after Back and Forward. */
  viewVersion = 0;
  automaticVisit = $state<number>();
  automaticVisitAtMs = $state(0);
  /** Only explicit local opens, including OS notification clicks, start a reading visit. */
  localVisitAt = $state<number | null>(null);

  get viewedSessionId(): string | null {
    return this.viewedId;
  }

  onSessionLeave?: (sessionId: string) => void;
  onViewedSessionRemoved: (sessionId: string) => void = () => this.goIdle();

  set viewedSessionId(id: string | null) {
    const previous = this.viewedId;
    this.viewVersion++;
    this.automaticVisit = undefined;
    this.localVisitAt = null;
    this.viewedId = id;
    if (previous && previous !== id) {
      this.onSessionLeave?.(previous);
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
    this.viewedSessionId = null;
    this.syncViewedPanelStore();
    if (this.viewNavigator?.toIdle) {
      this.viewNavigation = { target: null };
      this.viewNavigator.toIdle();
    }
  }

  /** The server's chip order. `activeSessions` projects through it, so a new
   *  session appends without a re-sort (D6). */
  sessionOrder: Array<string> = $state([]);
  /** Epoch of `sessionOrder`, sent back as `baseVersion` on the next
   *  whole-order write. */
  orderVersion: number = $state(0);
  /** The user's selected session — one fact shared across their connections,
   *  so every one of them highlights it and navigates to it (D1). */
  selectedSessionId: string | null = $state(null);
  /** Root-scoped hierarchy and child surfaces. Deliberately separate from
   * `sessions`: child paths never become root session tabs or URL targets. */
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

  private bashOutputKey(sessionId: string, executionId: string): string {
    return `${sessionId}\u0000${executionId}`;
  }

  private subagentNoticeKey(rootSessionId: string, path: AgentPath): string {
    return `${rootSessionId}\u0000${subagentPathKey(path)}`;
  }

  private clearBashOutputBytes(sessionId: string): void {
    const prefix = `${sessionId}\u0000`;
    for (const key of this.bashOutputBytes.keys()) {
      if (key.startsWith(prefix)) {
        this.bashOutputBytes.delete(key);
      }
    }
  }

  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- mounted view callbacks are not UI state
  private readonly transcriptViews = new Set<(sessionId: string, entryId: string, turnEndEntryId?: string, jump?: PendingTranscriptJump) => boolean>();

  registerTranscriptView(view: (sessionId: string, entryId: string, turnEndEntryId?: string, jump?: PendingTranscriptJump) => boolean): () => void {
    this.transcriptViews.add(view);
    return () => this.transcriptViews.delete(view);
  }

  showTranscriptEntry(sessionId: string, entryId: string, turnEndEntryId?: string, jump?: PendingTranscriptJump): boolean {
    if (this.viewedConversation?.sessionId !== sessionId) {
      return false;
    }
    for (const view of this.transcriptViews) {
      if (view(sessionId, entryId, turnEndEntryId, jump)) {
        return true;
      }
    }
    return false;
  }

  /** Generate stable keys for a batch of messages (used on initial load and resync) */
  generateMessageKeys(count: number): Array<string> {
    return Array.from({ length: count }, () => 'msg-' + this._nextMessageKey++);
  }

  /** Get the currently viewed session's state */
  get viewed(): PerSessionState | null {
    const sessionId = this.viewedSessionId;
    return sessionId === null ? null : (this.sessions[sessionId] ?? null);
  }

  get viewedConversation(): PerSessionState | null {
    return this.viewedSubagentAttachment ?? this.viewed;
  }

  /** Session id of the viewed conversation surface: the child's own id on a
   *  subagent view, the root's id otherwise. Session-scoped UI (extension
   *  dialogs, status entries, notifications) anchors here, so a parent's
   *  pending UI does not hover over a child view. */
  get viewedSurfaceSessionId(): string | null {
    return this.viewedConversation?.sessionId ?? null;
  }

  getSessionState(sessionId: string): PerSessionState | null {
    if (this.sessions[sessionId] && Object.hasOwn(this.sessions, sessionId)) {
      return this.sessions[sessionId];
    }
    for (const root of Object.values(this.subagentRoots)) {
      for (const attachment of Object.values(root.attachments)) {
        if (!attachment.closed && attachment.sessionId === sessionId) {
          return attachment;
        }
      }
    }
    return null;
  }

  /** List sessions that belong to the server restore set, in chip order. */
  get activeSessions(): Array<PerSessionState> {
    return projectChipOrder(
      Object.values(this.sessions).filter((session) => session.restorable),
      this.sessionOrder,
    );
  }

  /**
   * Apply the order and selection one `user_sessions_changed` carries. A
   * refused whole-order write is answered with current facts, which land here
   * and put the server's order back in charge.
   */
  applyUserSessionFacts(facts: UserSessionFacts): void {
    this.sessionOrder = [...facts.order];
    this.orderVersion = facts.orderVersion;
    const selectionChanged = this.selectedSessionId !== facts.selectedSessionId;
    this.selectedSessionId = facts.selectedSessionId;
    const selected = facts.selectedSessionId ? this.sessions[facts.selectedSessionId] : undefined;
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
   * and answering with `view_session` is the loop the follow must not close.
   */
  private followSelection(): void {
    const target = this.selectedSessionId;
    if (!target || this.viewNavigator?.followsSelection?.() === false || (this.viewedSessionId && !this.canAutoAdvance())) {
      return;
    }
    const decision = followDecision({
      selectedSessionId: target,
      viewedSessionId: this.viewedSessionId,
      knownSessionIds: Object.values(this.sessions)
        .filter((session) => session.restorable)
        .map((session) => session.sessionId),
    });
    if (decision === 'navigate') {
      this.switchTo(target);
    }
  }

  /** Record this connection's chosen session as the user's selection. The
   *  server clears its attention for every connection of the user (D3) and
   *  turns the others' views to it (D1). */
  selectSession(sessionId: string, options?: { automatic: boolean }): void {
    this.selectedSessionId = sessionId;
    const session = this.sessions[sessionId];
    if (session) {
      session.needsAttention = false;
    }
    const workspacePath = session?.workspacePath;
    const command: ViewSessionCommand = { type: 'view_session', sessionId };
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
  moveSession(fromIndex: number, toIndex: number): boolean {
    const ids = this.activeSessions.map((session) => session.sessionId);
    const next = moveChipOrder(ids, fromIndex, toIndex);
    if (next.every((id, index) => id === ids[index])) {
      return false;
    }
    this.sessionOrder = next;
    return true;
  }

  /** Push the local order as a whole-order write. The acting connection keeps
   *  its own order — the server echoes only to the user's other connections —
   *  and the response carries the next epoch. */
  pushSessionOrder(): void {
    const order = this.activeSessions.map((session) => session.sessionId);
    connection
      .send({ type: 'reorder_sessions', order, baseVersion: this.orderVersion })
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

  private createSubagentRoot(rootSessionId: string): SubagentRootState {
    return {
      rootSessionId,
      nodes: [],
      boards: new TeamBoards(rootSessionId),
      sequence: null,
      ready: false,
      attachments: {},
    };
  }

  private ensureSubagentRoot(rootSessionId: string): SubagentRootState {
    const existing = this.subagentRoots[rootSessionId];
    if (existing) {
      return existing;
    }
    const created = this.createSubagentRoot(rootSessionId);
    this.subagentRoots[rootSessionId] = created;
    return created;
  }

  getSubagentRoot(rootSessionId: string): SubagentRootState | null {
    return this.subagentRoots[rootSessionId] ?? null;
  }

  getSubagentSnapshot(rootSessionId: string): SubagentTopologySnapshot | null {
    const root = this.subagentRoots[rootSessionId];
    if (!root || root.sequence === null) {
      return null;
    }
    const snapshot = { sequence: root.sequence, ready: root.ready, nodes: root.nodes };
    return root.rootCwd !== undefined ? { ...snapshot, rootCwd: root.rootCwd } : snapshot;
  }

  clearSubagentRoot(rootSessionId: string): void {
    const prefix = `${rootSessionId}\u0000`;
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
    const root = this.subagentRoots[rootSessionId];
    if (root) {
      for (const attachment of Object.values(root.attachments)) {
        if (!attachment.closed) {
          this.closeSubagentAttachment(root, attachment, 'released');
        }
      }
    }
    const { [rootSessionId]: _removed, ...remaining } = this.subagentRoots;
    this.subagentRoots = remaining;
    const { [rootSessionId]: _selected, ...remainingSelected } = this.selectedSubagentPaths;
    this.selectedSubagentPaths = remainingSelected;
    this.subagentClosedNotices = Object.fromEntries(Object.entries(this.subagentClosedNotices).filter(([key]) => !key.startsWith(prefix)));
    this.subagentResurrectionRequests = Object.fromEntries(Object.entries(this.subagentResurrectionRequests).filter(([key]) => !key.startsWith(prefix)));
  }

  getSubagentAttachment(rootSessionId: string, path: AgentPath): SubagentAttachmentState | null {
    return this.subagentRoots[rootSessionId]?.attachments[subagentPathKey(path)] ?? null;
  }

  getSubagentAttachments(rootSessionId: string): ReadonlyArray<SubagentAttachmentState> {
    return Object.values(this.subagentRoots[rootSessionId]?.attachments ?? {});
  }

  getSelectedSubagentPath(rootSessionId: string): AgentPath | null {
    const path = this.selectedSubagentPaths[rootSessionId];
    return path ? copyAgentPath(path) : null;
  }

  /** The currently selected child surface for one root, if it is still live. */
  getSelectedSubagentAttachment(rootSessionId: string): SubagentAttachmentState | null {
    const path = this.getSelectedSubagentPath(rootSessionId);
    if (!path) {
      return null;
    }
    const attachment = this.getSubagentAttachment(rootSessionId, path);
    return attachment && !attachment.closed ? attachment : null;
  }

  /** Root or selected child surface for the current conversation. */
  get viewedSurface(): ViewedSurface | null {
    const rootSessionId = this.viewedSessionId;
    const session = rootSessionId ? this.sessions[rootSessionId] : undefined;
    if (!rootSessionId || !session) {
      return null;
    }
    const attachment = this.getSelectedSubagentAttachment(rootSessionId);
    if (!attachment) {
      return { kind: 'root', rootSessionId, session };
    }
    return { kind: 'child', rootSessionId, path: copyAgentPath(attachment.path), attachment };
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
    const node = this.getSubagentNode(child.rootSessionId, child.path);
    return node?.sessionId === child.sessionId && node.incarnation === child.incarnation ? node : null;
  }

  /** Return the hierarchy node for an attached child, including metadata that
   *  is not present on the borrowed native session snapshot. */
  getSubagentNode(rootSessionId: string, path: AgentPath): SubagentNodeSnapshot | null {
    return this.subagentRoots[rootSessionId]?.nodes.find((node) => sameAgentPath(node.path, path)) ?? null;
  }

  selectSubagentView(rootSessionId: string, path: AgentPath | null): void {
    if (this.viewedSessionId === rootSessionId) {
      this.viewVersion++;
      this.automaticVisit = undefined;
    }
    this.selectedSubagentPaths[rootSessionId] = path ? copyAgentPath(path) : null;
  }

  onSubagentViewClosed(listener: (notice: SubagentViewClosedNotice) => void): () => void {
    this.subagentViewListeners.add(listener);
    return () => this.subagentViewListeners.delete(listener);
  }

  getPendingSubagentResurrection(rootSessionId: string): SubagentViewClosedNotice | null {
    const pending = Object.entries(this.subagentResurrectionRequests).find(([key]) => key.startsWith(`${rootSessionId}\u0000`));
    return pending?.[1] ?? null;
  }

  getSubagentViewClosedNotice(rootSessionId: string, path: AgentPath): SubagentViewClosedNotice | null {
    return this.subagentClosedNotices[this.subagentNoticeKey(rootSessionId, path)] ?? null;
  }

  getLatestSubagentClosedNotice(rootSessionId: string): SubagentViewClosedNotice | null {
    const prefix = `${rootSessionId}\u0000`;
    const notices = Object.entries(this.subagentClosedNotices).filter(([key]) => key.startsWith(prefix));
    return notices.at(-1)?.[1] ?? null;
  }

  requestSubagentResurrection(rootSessionId: string, path: AgentPath, supplied: SubagentResurrectionDraft = {}): void {
    const key = this.subagentNoticeKey(rootSessionId, path);
    const stored = this.subagentClosedNotices[key];
    const node = this.getSubagentNode(rootSessionId, path);
    const attachment = this.getSubagentAttachment(rootSessionId, path);
    const root = this.subagentRoots[rootSessionId];
    const transcriptDraft = draftFromMessages(
      [...(this.sessions[rootSessionId] ? [this.sessions[rootSessionId]] : []), ...Object.values(root?.attachments ?? {})].flatMap((session) => session.messages),
      path,
    );
    const nodeDraft: MutableSubagentResurrectionDraft = {};
    if (node) {
      nodeDraft.savedSessionId = node.sessionId;
      if (node.task !== undefined) {
        nodeDraft.task = node.task;
      }
      nodeDraft.channels = [...node.channels];
      if (node.model !== undefined) {
        nodeDraft.model = node.model;
      }
    }
    const attachmentDraft = attachment?.sessionId ? { savedSessionId: attachment.sessionId } : {};
    const resurrection = mergeResurrectionDraft(mergeResurrectionDraft(transcriptDraft, attachmentDraft), mergeResurrectionDraft(nodeDraft, supplied));
    const base: SubagentViewClosedNotice =
      stored ?? (node ? { rootSessionId, path: copyAgentPath(path), reason: 'teardown', node } : { rootSessionId, path: copyAgentPath(path), reason: 'teardown' });
    const notice: SubagentViewClosedNotice = Object.keys(resurrection).length > 0 ? { ...base, resurrection } : base;
    this.subagentResurrectionRequests = { ...this.subagentResurrectionRequests, [key]: notice };
  }

  clearPendingSubagentResurrection(rootSessionId: string, path: AgentPath): void {
    const key = this.subagentNoticeKey(rootSessionId, path);
    if (this.subagentResurrectionRequests[key]) {
      const { [key]: _removed, ...remaining } = this.subagentResurrectionRequests;
      this.subagentResurrectionRequests = remaining;
    }
    if (this.subagentClosedNotices[key]) {
      const { [key]: _removed, ...remaining } = this.subagentClosedNotices;
      this.subagentClosedNotices = remaining;
    }
  }

  private notifySubagentClosed(rootSessionId: string, path: AgentPath, reason: SubagentAttachmentCloseReason, node?: SubagentNodeSnapshot): void {
    const selected = this.selectedSubagentPaths[rootSessionId];
    if (selected && (sameAgentPath(selected, path) || pathStartsWith(path, selected))) {
      this.selectedSubagentPaths[rootSessionId] = null;
    }
    const notice: SubagentViewClosedNotice = node ? { rootSessionId, path: copyAgentPath(path), reason, node } : { rootSessionId, path: copyAgentPath(path), reason };
    if (reason === 'teardown') {
      const key = this.subagentNoticeKey(rootSessionId, path);
      this.subagentClosedNotices = { ...this.subagentClosedNotices, [key]: notice };
    }
    for (const listener of Array.from(this.subagentViewListeners)) {
      try {
        listener(notice);
      } catch (error) {
        console.error('[SessionRegistry] Subagent view listener error:', error);
      }
    }
  }

  private releaseSubagentAttachmentPayload(attachment: SubagentAttachmentState): void {
    this.clearBashOutputBytes(attachment.sessionId);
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
    this.notifySubagentClosed(root.rootSessionId, attachment.path, reason, node);
  }

  private createSubagentAttachment(rootSessionId: string, snapshot: SubagentViewSnapshot): SubagentAttachmentState {
    const node = this.getSubagentNode(rootSessionId, snapshot.path);
    const parent = this.sessions[rootSessionId];
    return {
      ...this.createSessionState(snapshot.childSessionId, node?.cwd ?? parent?.workspacePath ?? '', snapshot.path.at(-1) ?? 'subagent'),
      rootSessionId,
      path: copyAgentPath(snapshot.path),
      incarnation: snapshot.incarnation,
      viewCursor: snapshot.viewCursor,
      closed: false,
    };
  }

  private createSessionState(sessionId: string, workspacePath: string, workspaceName: string): PerSessionState {
    const team = isTeamSessionId(sessionId);
    return {
      sessionId,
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
      sessionName: null,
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
  addOptimisticUserMessage(sessionId: string, text: string, clientMessageId: string, images: ReadonlyArray<string> = []): void {
    const session = this.getSessionState(sessionId);
    if (!session) {
      return;
    }

    const content: Array<PimoteMessageContent> = [];
    if (text) {
      content.push({ type: 'text', text });
    }
    content.push(...optimisticImageBlocks(images));

    const message: PimoteAgentMessage = { role: 'user', content };
    const key = 'msg-' + this._nextMessageKey++;
    session.messages = [...session.messages, message];
    session.messageKeys = [...session.messageKeys, key];
    session.optimisticEntries = [...session.optimisticEntries, { key, clientMessageId }];
  }

  /** Remove an optimistic user message whose prompt will not echo it
   *  (queued, handled, rejected, or lost with the connection). */
  dropOptimisticUserMessage(sessionId: string, clientMessageId: string): void {
    const session = this.getSessionState(sessionId);
    if (!session) {
      return;
    }
    const entry = session.optimisticEntries.find((e) => e.clientMessageId === clientMessageId);
    if (!entry) {
      return;
    }
    session.optimisticEntries = session.optimisticEntries.filter((e) => e !== entry);
    const idx = session.messageKeys.indexOf(entry.key);
    if (idx === -1) {
      return;
    }
    session.messages = session.messages.filter((_, i) => i !== idx);
    session.messageKeys = session.messageKeys.filter((_, i) => i !== idx);
  }

  private resetAssistantUsageTracking(session: PerSessionState, clearOverrides = false): void {
    session.lastPositiveStreamingUsage = null;
    session.pendingAssistantUsage = null;
    if (clearOverrides) {
      session.assistantUsageOverrides = {};
    }
  }

  clearAssistantUsageTracking(sessionId: string): void {
    const session = this.getSessionState(sessionId);
    if (session) {
      this.resetAssistantUsageTracking(session, true);
    }
  }

  private rememberStreamingUsage(session: PerSessionState, usage: PimoteUsage | undefined): void {
    if (usage === undefined || !session.streamingMessage) {
      return;
    }
    // Mutate usage in-place only when numeric fields change so MessageList's
    // displayEntries doesn't re-clone O(N) rows on every streamed delta.
    if (!sameUsage(session.streamingMessage.usage, usage)) {
      session.streamingMessage.usage = usage;
    }
    if (session.streamingMessage.role === 'assistant' && hasPositiveUsage(usage) && !sameUsage(session.lastPositiveStreamingUsage ?? undefined, usage)) {
      session.lastPositiveStreamingUsage = usage;
    }
  }

  private retainPartialAssistantUsage(session: PerSessionState): void {
    if (!session.streamingKey || !session.lastPositiveStreamingUsage) {
      return;
    }
    if (session.streamingMessage?.role !== 'assistant') {
      return;
    }
    session.pendingAssistantUsage = {
      key: session.streamingKey,
      usage: session.lastPositiveStreamingUsage,
    };
  }

  private storeAssistantUsageOverride(session: PerSessionState, key: string, usage: PimoteUsage): void {
    session.assistantUsageOverrides = {
      ...session.assistantUsageOverrides,
      [key]: usage,
    };
  }

  private persistDraft(session: PerSessionState): void {
    if (!session.sessionId.startsWith('pending-')) {
      setSessionDraft(session.sessionId, { text: session.draftText, openReply: session.draftOpenReply });
    }
  }

  /** Restore client-owned composer state when a session is adopted after a
   * page reload. Existing in-memory entries are never overwritten. */
  hydrateSessionDraft(sessionId: string): void {
    const session = this.getSessionState(sessionId);
    if (!session) {
      return;
    }
    const draft = getSessionDraft(sessionId, connection.serverId);
    session.draftText = draft.text;
    session.draftOpenReply = draft.openReply;
  }

  setDraftOpenReply(sessionId: string, source: string | undefined): void {
    const session = this.getSessionState(sessionId);
    if (!session || session.draftOpenReply === source) {
      return;
    }
    session.draftOpenReply = source;
    this.persistDraft(session);
  }

  /** Save draft text for a session and optionally notify a mounted composer. */
  setDraftText(sessionId: string, text: string, options?: { notify?: boolean }): void {
    const session = this.getSessionState(sessionId);
    if (session) {
      delete session.interruptedCompact;
      session.draftText = text;
      if (!text) {
        session.draftOpenReply = undefined;
      }
      this.persistDraft(session);
    }
    if (options?.notify !== false) {
      setEditorText(sessionId, text);
    }
  }

  // A lost reply isn't a failed compact. A successful one replaces the summary
  // even when the reconnect snapshot carries no compaction reason.
  private reconcileInterruptedCompact(sessionId: string): void {
    const session = this.getSessionState(sessionId);
    if (!session?.interruptedCompact || session.isCompacting) {
      return;
    }
    const pending = session.interruptedCompact;
    delete session.interruptedCompact;
    const summaryId = session.messages.find((message) => message.role === 'compactionSummary')?.entryId;
    if (summaryId === pending.previousSummaryId && !session.draftText && !session.draftFiles.items.length) {
      this.setDraftText(session.sessionId, pending.text);
    }
  }

  private applySubagentHierarchySnapshot(event: SubagentSnapshotEvent): void {
    if (!isReadonlyArrayValue(event.nodes) || typeof event.sequence !== 'number') {
      return;
    }
    const root = this.ensureSubagentRoot(event.sessionId);
    const becameReady = !root.ready && event.ready === true;
    root.sequence = event.sequence;
    root.ready = event.ready === true;
    root.rootCwd = event.rootCwd;
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- temporary index for matching the incoming snapshot
    const previous = new Map(root.nodes.map((node) => [subagentPathKey(node.path), node]));
    root.nodes = event.nodes.map((node) => copyNode(node, previous.get(subagentPathKey(node.path)), event.sequence));
    this.reconcileSubagentAttachments(root);
    if (becameReady) {
      this.resumeWaitingViewOpens(root.rootSessionId);
    }
  }

  /** The provider is ready: open every view the user still wants that waits for a retry or ran out of retries. */
  private resumeWaitingViewOpens(rootSessionId: string): void {
    for (const view of this.userViews) {
      if (view.rootSessionId !== rootSessionId) {
        continue;
      }
      const key = this.subagentNoticeKey(rootSessionId, view.path);
      const attachment = this.getSubagentAttachment(rootSessionId, view.path);
      const waiting = this.subagentOpenRetries.has(key) || this.stalledSubagentOpens.has(key);
      if (this.pendingSubagentCloses.has(key) || (attachment && !attachment.closed && !waiting)) {
        continue;
      }
      void this.openSubagentView(rootSessionId, view.path, false);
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
        (node.sessionId !== attachment.sessionId || attachment.cwdAwaitingRebind !== undefined)
      ) {
        this.awaitSubagentCwdRebind(attachment, node.sessionId);
      }
    }
  }

  private awaitSubagentCwdRebind(attachment: SubagentAttachmentState, sessionId: string): void {
    if (attachment.cwdAwaitingRebind !== sessionId) {
      attachment.cwdAwaitingRebind = sessionId;
      this.applyCwd(attachment, undefined);
    }
  }

  private applySubagentTopologyEvent(event: WireSubagentTopologyEvent): void {
    const root = this.ensureSubagentRoot(event.sessionId);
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
          (attachment.sessionId !== copy.sessionId || attachment.cwdAwaitingRebind !== undefined)
        ) {
          this.awaitSubagentCwdRebind(attachment, copy.sessionId);
        }
        return;
      }
      case 'runtime_replaced': {
        const index = root.nodes.findIndex((candidate) => sameAgentPath(candidate.path, event.path) && candidate.incarnation === event.incarnation);
        if (index >= 0) {
          root.nodes[index] = { ...root.nodes[index], sessionId: event.newSessionId };
        }
        const attachment = root.attachments[subagentPathKey(event.path)];
        if (
          attachment &&
          !attachment.closed &&
          attachment.incarnation === event.incarnation &&
          (attachment.viewGeneration === undefined || attachment.awaitingViewReconnect) &&
          attachment.cwdAwaitingGeneration === undefined &&
          (attachment.sessionId === event.oldSessionId || attachment.cwdAwaitingRebind === event.oldSessionId)
        ) {
          this.awaitSubagentCwdRebind(attachment, event.newSessionId);
        }
        return;
      }
      case 'ready': {
        const becameReady = !root.ready;
        root.ready = true;
        this.reconcileSubagentAttachments(root);
        if (becameReady) {
          this.resumeWaitingViewOpens(root.rootSessionId);
        }
        return;
      }
      case 'node_removed': {
        const removedPath = event.node.path;
        const reason: SubagentAttachmentCloseReason = event.reason === 'removed' ? 'teardown' : 'unavailable';
        const notice: SubagentViewClosedNotice = {
          rootSessionId: root.rootSessionId,
          path: copyAgentPath(removedPath),
          reason,
          node: event.node,
        };
        this.subagentClosedNotices = { ...this.subagentClosedNotices, [this.subagentNoticeKey(root.rootSessionId, removedPath)]: notice };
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
  private applyFinalPresentation(session: PerSessionState, toolCallId: string, presentation: PimoteSubagentPresentation | null): void {
    applyPresentationUpdate(session, presentation === null ? { toolCallId } : { toolCallId, presentation });
  }

  private applySubagentViewGeneration(event: SubagentViewGenerationEvent): void {
    if (typeof event.viewGeneration !== 'string' || event.viewGeneration.length === 0) {
      return;
    }
    const attachment = this.getSubagentAttachment(event.sessionId, event.path);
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
    this.awaitSubagentCwdRebind(attachment, event.childSessionId);
  }

  /** Apply one authoritative child snapshot. The server sends it ahead of the open response. */
  private applySubagentViewSnapshot(snapshot: SubagentViewSnapshot): SubagentAttachmentState | null {
    const root = this.ensureSubagentRoot(snapshot.sessionId);
    const key = subagentPathKey(snapshot.path);
    const current = root.attachments[key];
    const rebind = current !== undefined && (current.sessionId !== snapshot.childSessionId || current.incarnation !== snapshot.incarnation);
    const sameIncarnation = current?.incarnation === snapshot.incarnation;
    if (current && sameIncarnation && !current.closed) {
      if (current.cwdAwaitingRebind !== undefined && snapshot.childSessionId !== current.cwdAwaitingRebind) {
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
    const attachment = current && !rebind ? current : this.createSubagentAttachment(snapshot.sessionId, snapshot);
    attachment.draftText = current?.draftText ?? attachment.draftText;
    attachment.draftOpenReply = current?.draftOpenReply;
    attachment.draftFiles = current?.draftFiles ?? attachment.draftFiles;
    attachment.incarnation = snapshot.incarnation;
    attachment.sessionId = snapshot.childSessionId;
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
      this.hydrateSessionDraft(snapshot.childSessionId);
    }
    const state = ambiguousRebind ? { ...snapshot.state, cwd: undefined } : snapshot.state;
    this.applySessionEvent(attachment, { ...snapshot, state, type: 'full_resync', sessionId: snapshot.childSessionId });
    return this.getSubagentAttachment(snapshot.sessionId, snapshot.path);
  }

  private applySubagentViewEvent(event: SubagentViewEvent): void {
    const attachment = this.getSubagentAttachment(event.sessionId, event.path);
    if (!attachment || attachment.closed || event.childSessionId !== attachment.sessionId) {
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
      this.applySessionEvent(attachment, { ...event.event, state: { ...event.event.state, cwd: undefined } });
    } else if (attachment.cwdAwaitingRebind !== undefined && event.event.type === 'connection_restored' && event.event.state) {
      this.applySessionEvent(attachment, { ...event.event, state: { ...event.event.state, cwd: undefined } });
    } else {
      this.applySessionEvent(attachment, event.event);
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
    const root = this.ensureSubagentRoot(event.sessionId);
    const attachment = root.attachments[subagentPathKey(event.path)];
    if (!attachment) {
      return;
    }
    const node = root.nodes.find((candidate) => sameAgentPath(candidate.path, event.path));
    this.closeSubagentAttachment(root, attachment, event.reason, node);
  }

  /** Prepend recovered queued messages to a session's draft and show it in the composer. */
  restoreQueuedDrafts(sessionId: string, queued: ReadonlyArray<string>, images: ReadonlyArray<string> = []): void {
    // A full resync can replace the session object while a request is in flight.
    // Read the current snapshot and draft only when restoring.
    const session = this.getSessionState(sessionId);
    if (!session || (queued.length === 0 && images.length === 0)) {
      return;
    }
    if (images.length > 0) {
      session.chatDraftImages = [...images, ...(session.chatDraftImages ?? [])];
    }
    this.setDraftText(sessionId, joinDrafts([...queued, session.draftText]));
  }

  async recallChatMessage(sessionId: string, pending: ChatPendingMessage): Promise<void> {
    const response = await this.sendSurfaceCommand(sessionId, { type: 'recall_chat_message', submissionId: pending.submissionId });
    if (!response.success) {
      throw new Error(response.error ?? 'Could not recall message');
    }

    this.restoreQueuedDrafts(sessionId, [pending.message], pending.images);
  }

  handleEvent(input: PimoteEvent): void {
    const event = input;
    const sessionId = 'sessionId' in event ? event.sessionId : undefined;

    // buffered_events: iterate root sub-events. Child-view events never enter
    // this envelope and therefore never advance root replay state.
    if (event.type === 'buffered_events') {
      const buffered = event;
      for (const subEvent of buffered.events) {
        this.handleEvent(subEvent);
      }
      return;
    }

    // Hierarchy and child surfaces are independent of root URL/session state.
    // Process them before looking up `sessions[sessionId]` so a snapshot that
    // races an open response is not discarded.
    if (event.type === 'subagent_boards') {
      this.ensureSubagentRoot(event.sessionId).boards.reconcile(event.boards);
      return;
    }
    if (event.type === 'subagent_board_post') {
      this.subagentRoots[event.sessionId]?.boards.receive(event.post);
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
      if (!this.sessions[event.sessionId] || this.pendingSubagentCloses.has(this.subagentNoticeKey(event.sessionId, event.path))) {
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
    if (!sessionId) {
      return;
    }
    const session = this.getSessionState(sessionId);
    if (session) {
      this.applySessionEvent(session, event);
    }
  }

  private applySessionEvent(session: PerSessionState, event: PimoteEvent): void {
    const sessionId = session.sessionId;
    if (event.type === 'buffered_events') {
      for (const item of event.events) {
        this.applySessionEvent(session, item);
      }
      return;
    }

    switch (event.type) {
      case 'connection_restored':
        if (event.state) {
          this.applyRuntimeState(session, event.state);
          this.reconcileInterruptedCompact(sessionId);
          if (!event.state.isStreaming) {
            cancelPendingCodemodeExecutions(session.toolExecutions);
          }
        } else {
          this.applyCwd(session, undefined);
        }
        break;
      case 'agent_start':
        session.streamingRevision++;
        session.status = 'working';
        session.isStreaming = true;
        break;

      case 'session_chat':
        if (!isSubagentAttachmentState(session)) {
          session.chat = event.chat;
        }
        break;

      case 'queue_update':
        // The SDK publishes this snapshot before consumed-message events and
        // after clearQueue. Abort responses restore drafts, not live queues.
        session.pendingSteeringMessages = session.durable ? [...event.steering, ...event.followUp] : [...event.steering];
        break;

      case 'queued_drafts_restored':
        // Another client aborted the session. Restore only the messages this client sent.
        {
          const drafts = event;
          this.restoreQueuedDrafts(sessionId, [...drafts.steering, ...drafts.followUp], drafts.images);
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
        session.streamingRevision++;
        session.status = 'idle';
        session.isStreaming = false;
        this.retainPartialAssistantUsage(session);
        session.streamingMessage = null;
        session.streamingKey = null;
        session.lastPositiveStreamingUsage = null;
        if (!this.userIsLookingAt(sessionId)) {
          session.needsAttention = true;
        }
        break;
      }

      case 'agent_settled': {
        // Authoritative idle boundary: raised only when the session is genuinely
        // quiescent (no active run, retry, auto-compaction, or queued
        // continuation). This — not the terminal `agent_end` — drives the idle
        // status transition, so the UI stays "working" continuously through a
        // retry, compaction, or queued follow-up instead of flickering
        // working→idle→working. Content cleanup (clearing the stray streaming
        // placeholder, entry IDs, meta) happens on `agent_end` below.
        session.streamingRevision++;
        session.status = 'idle';
        session.isStreaming = false;
        cancelPendingCodemodeExecutions(session.toolExecutions);
        // Native recordBashResult() defers persistence while the model is
        // streaming. Promote those completed transient entries only after the
        // SDK's settled boundary, preserving assistant/message ordering.
        this.flushCompletedBash(sessionId);
        // A user-aborted settle needs no attention flag: the abort came from
        // whoever was engaged with the session.
        const settledEvent = event;
        if (settledEvent.meta) {
          this.applyMeta(session, settledEvent.meta);
        }
        const settledAborted = settledEvent.aborted === true;
        if (!this.userIsLookingAt(sessionId) && !settledAborted) {
          session.needsAttention = true;
        }
        break;
      }

      case 'agent_end': {
        const endEvent = event;
        cancelPendingCodemodeExecutions(session.toolExecutions);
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
        this.retainPartialAssistantUsage(session);
        session.streamingMessage = null;
        session.streamingKey = null;
        session.lastPositiveStreamingUsage = null;
        // Apply entry IDs so navigation targets work on messages received via streaming.
        if (endEvent.messageEntryIds) {
          hydrateMessageEntryIds(session, endEvent.messageEntryIds);
        }
        break;
      }

      case 'turn_end': {
        const turnEnd = event;
        if (turnEnd.meta) {
          this.applyMeta(session, turnEnd.meta);
        }
        break;
      }

      case 'session_meta_updated':
        this.applyMeta(session, event.meta);
        return;

      case 'message_start': {
        const start = event;
        // Chat user rows arrive complete and can post while an assistant is still streaming.
        if (session.chat && start.role === 'user') {
          break;
        }
        // Our own prompt's echo: its optimistic entry is already displayed.
        if (start.role === 'user' && start.clientMessageId !== undefined && session.optimisticEntries.some((e) => e.clientMessageId === start.clientMessageId)) {
          break;
        }
        // Pi emits a second assistant start with an all-zero usage snapshot for
        // an abort or provider error. Keep the prior positive snapshot until
        // that terminal message can receive the client-only fallback.
        const previousPositiveUsage = session.lastPositiveStreamingUsage;
        this.resetAssistantUsageTracking(session);
        session.streamingKey = 'msg-' + this._nextMessageKey++;
        const streamingMessage: StreamingMessage = { role: start.role, content: [] };
        if (start.customType) {
          streamingMessage.customType = start.customType;
        }
        if (start.display !== undefined) {
          streamingMessage.display = start.display;
        }
        session.streamingMessage = streamingMessage;
        if (start.role === 'assistant' && previousPositiveUsage && isZeroUsage(start.usage)) {
          session.lastPositiveStreamingUsage = previousPositiveUsage;
        }
        this.rememberStreamingUsage(session, start.usage);
        break;
      }

      case 'message_update': {
        const update = event;
        if (!session.streamingMessage) {
          break;
        }
        if (update.subtype === 'start') {
          const block: PimoteMessageContent = { type: update.content.type, text: '', streaming: true };
          if (update.content.type === 'tool_call') {
            block.toolCallId = update.toolCallId;
            block.toolName = update.toolName;
          }
          session.streamingMessage.content[update.contentIndex] = block;
          if (session.streamingKey) {
            reserveCodemodeParents(session, [block]);
          }
          rememberCodemodeParents(session.toolExecutions, session.streamingKey, [block]);
        } else if (update.subtype === 'delta') {
          const block = session.streamingMessage.content[update.contentIndex];
          if (block) {
            block.text = (block.text ?? '') + update.content.text;
          }
        } else if (update.subtype === 'end') {
          const block = session.streamingMessage.content[update.contentIndex];
          if (block) {
            block.streaming = false;
          }
        }
        this.rememberStreamingUsage(session, update.usage);
        break;
      }

      case 'custom_entry': {
        // The saved entry precedes any user message that has not echoed yet.
        const index = firstOptimisticRow(session);
        session.messages = [...session.messages.slice(0, index), event.message, ...session.messages.slice(index)];
        session.messageKeys = [...session.messageKeys.slice(0, index), 'msg-' + this._nextMessageKey++, ...session.messageKeys.slice(index)];
        session.messageCount++;
        break;
      }

      case 'message_end': {
        const end = event;
        const message: PimoteAgentMessage = end.message;
        const partialUsage = session.lastPositiveStreamingUsage ?? session.pendingAssistantUsage?.usage;
        let insertedKey: string | null = null;
        const independentRow =
          session.team ||
          (message.role === 'user' && (message.author !== undefined || message.submissionId !== undefined || (Boolean(session.chat) && session.streamingMessage?.role !== 'user')));
        if (message.submissionId !== undefined) {
          const submissionIndex = session.messages.findIndex((row) => row.submissionId === message.submissionId);
          if (submissionIndex !== -1) {
            session.messages[submissionIndex] = message;
            break;
          }
        }

        // Reconcile optimistic entries. The server stamps a started prompt's
        // user echo with the sender's clientMessageId, so our own echo
        // replaces its entry in place. Server events arrive in transcript
        // order, so any other confirmed message (a foreign user message or an
        // assistant turn) belongs ahead of every still-unconfirmed entry.
        const ownEntry =
          message.role === 'user' && end.clientMessageId !== undefined ? session.optimisticEntries.find((e) => e.clientMessageId === end.clientMessageId) : undefined;
        const ownIdx = ownEntry ? session.messageKeys.indexOf(ownEntry.key) : -1;
        if (ownEntry && ownIdx !== -1) {
          const newMessages = [...session.messages];
          newMessages[ownIdx] = message;
          session.messages = newMessages;
          session.optimisticEntries = session.optimisticEntries.filter((e) => e !== ownEntry);
          // The echo's message_start was skipped, so no placeholder exists for
          // it. Clear streaming state only for a user placeholder from an
          // unskipped start — never an assistant placeholder streaming across
          // a mid-run user echo (steering).
          if (session.streamingMessage?.role === 'user') {
            session.streamingMessage = null;
            session.streamingKey = null;
          }
        } else {
          // Untrack entries whose key is gone (key desync): they must not
          // shift insert positions. A resync rebuild repairs the transcript.
          session.optimisticEntries = session.optimisticEntries.filter((e) => session.messageKeys.includes(e.key));
          const insertIdx = firstOptimisticRow(session);
          session.messages = [...session.messages.slice(0, insertIdx), message, ...session.messages.slice(insertIdx)];
          // Always place a key in lockstep with messages. If streamingKey is
          // null here (e.g. agent_end cleared it before message_end, or
          // message_end arrived without a preceding message_start), falling
          // through without a key would desync messages/messageKeys by 1 and
          // poison this session — every subsequent optimistic-user reconcile
          // would resolve to the wrong index, clobbering the previous
          // assistant message and duplicating the user message in the UI.
          const key = (independentRow ? null : session.streamingKey) ?? 'msg-' + this._nextMessageKey++;
          insertedKey = key;
          if (!independentRow && !session.streamingKey) {
            console.error('[session-desync] message_end without streamingKey', {
              sessionId,
              cursor: end.cursor,
              role: message.role,
              messagesLen: session.messages.length,
              keysLen: session.messageKeys.length,
            });
          }
          session.messageKeys = [...session.messageKeys.slice(0, insertIdx), key, ...session.messageKeys.slice(insertIdx)];
          if (!independentRow) {
            session.streamingMessage = null;
            session.streamingKey = null;
          }
        }
        if (message.role === 'assistant') {
          if (insertedKey) {
            reserveCodemodeParents(session, message.content);
          }
          rememberCodemodeParents(session.toolExecutions, insertedKey, message.content);
          if (!hasPositiveUsage(message.usage) && (message.aborted === true || message.errorMessage !== undefined) && insertedKey && partialUsage) {
            this.storeAssistantUsageOverride(session, insertedKey, partialUsage);
          }
          session.lastPositiveStreamingUsage = null;
          session.pendingAssistantUsage = null;
        }
        // Teams have no agent_settled event. A post can also echo from another tab without a clientMessageId.
        if (session.team && !ownEntry && !this.userIsLookingAt(sessionId)) {
          const mine = message.role === 'user' && (message.author?.id ?? message.username) === userIdentity.connectionName;
          if (!mine) {
            session.needsAttention = true;
          }
        }
        session.messageCount++;
        // Capture firstMessage from first user message
        if (message.role === 'user' && session.firstMessage === undefined) {
          const textContent = message.content.find((c: PimoteMessageContent) => c.type === 'text');
          if (textContent && textContent.text) {
            session.firstMessage = attachmentPreview(textContent.text);
          }
        }
        // toolResult messages carry the canonical completion data — update toolExecutions
        if (message.role === 'toolResult') {
          this.applyToolResults(session, message);
          const answered = message.content.find((block) => block.type === 'tool_result')?.toolCallId;
          if (end.toolCallPresentation !== undefined && answered !== undefined) {
            this.applyFinalPresentation(session, answered, end.toolCallPresentation);
          }
        }
        break;
      }

      case 'bash_execution_update': {
        this.updateBash(sessionId, event);
        break;
      }

      case 'presentation_update':
        applyPresentationUpdate(session, event);
        break;

      case 'tool_execution_start':
        reserveToolExecutionKey(session, event.toolCallId);
        startToolExecution(session.toolExecutions, event.toolCallId, event.toolName, event.args);
        break;

      case 'codemode_call_update': {
        const { parentToolCallId, call } = event;
        if (typeof parentToolCallId !== 'string' || !isCodemodeCall(call)) {
          break;
        }
        reserveToolExecutionKey(session, parentToolCallId);
        const record = session.toolExecutions[parentToolCallId] ?? createToolExecution('codemode', undefined, 'running');
        if (!record.codemodeCallsByMessageKey && (record.name === 'codemode' || record.name === '')) {
          record.name = 'codemode';
          if (record.status === 'pending') {
            record.status = 'running';
          }
          record.codemodeCalls = upsertCodemodeCall(record.codemodeCalls ?? [], call);
          session.toolExecutions[parentToolCallId] = record;
        }
        break;
      }

      case 'tool_execution_update': {
        const upd = event;
        const call = Object.hasOwn(session.toolExecutions, upd.toolCallId) ? session.toolExecutions[upd.toolCallId] : undefined;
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
        const call = Object.hasOwn(session.toolExecutions, end.toolCallId) ? session.toolExecutions[end.toolCallId] : undefined;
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
        session.isCompacting = true;
        break;

      case 'auto_compaction_end': {
        session.isCompacting = false;
        const compacted = event;
        if (!compacted.willRetry && (compacted.aborted || compacted.errorMessage)) {
          this.reconcileInterruptedCompact(sessionId);
        }
        if (compacted.meta) {
          this.applyMeta(session, compacted.meta);
        }
        break;
      }

      case 'tree_navigation_start':
        session.isNavigatingTree = true;
        session.branchEntryIds = undefined;
        session.treeNavigationSummarizing = event.summarizing;
        break;

      case 'tree_navigation_end':
        session.isNavigatingTree = false;
        session.treeNavigationSummarizing = false;
        break;

      case 'full_resync': {
        const resync = event;
        const state: SessionState = resync.state;
        const messages: Array<PimoteAgentMessage> = resync.messages;
        const rebuilt = this.createSessionState(session.sessionId, session.workspacePath, session.workspaceName);
        if (resync.reason === 'compaction') {
          rebuilt.bashExecutions = session.bashExecutions;
        } else {
          this.clearBashOutputBytes(sessionId);
        }
        rebuilt.draftText = session.draftText;
        rebuilt.interruptedCompact = session.interruptedCompact;
        rebuilt.draftOpenReply = session.draftOpenReply;
        rebuilt.draftFiles = session.draftFiles;
        rebuilt.submittedDoneRevision = session.submittedDoneRevision;
        if (session.chatDraftImages !== undefined) {
          rebuilt.chatDraftImages = session.chatDraftImages;
        }
        if (resync.chat !== undefined && !isSubagentAttachmentState(session)) {
          rebuilt.chat = resync.chat;
        }
        rebuilt.extensionTitle = session.extensionTitle;
        rebuilt.restoreMode = session.restoreMode;
        rebuilt.isRestoring = session.isRestoring;
        rebuilt.workspace = session.workspace;
        rebuilt.contextUsage = state.contextUsage !== undefined ? state.contextUsage : session.contextUsage;
        rebuilt.tokenUsage = state.tokenUsage;
        rebuilt.lifetimeCostUsd = session.lifetimeCostUsd;
        rebuilt.backgroundCostUsd = session.backgroundCostUsd;
        if (session.usageBreakdown !== undefined) {
          rebuilt.usageBreakdown = session.usageBreakdown;
        }
        rebuilt.gitBranch = session.gitBranch;
        rebuilt.gitScope = session.gitScope;
        rebuilt.pendingSteeringMessages = [...(resync.pendingSteeringMessages ?? session.pendingSteeringMessages)];
        // Don't carry over panelCards — server will send panel_update if panels are active.
        // Carrying over stale cards causes ghost panels after agent teardown + reconnect.
        // widgetCards get the same treatment: unlike panel cards there is no server-side
        // widget snapshot that could correct stale entries, so carrying them over keeps
        // ghost widgets alive forever (a clear emitted while this client was disconnected
        // is unrecoverable). Extensions re-emit live widgets as setWidget events after a
        // reset.
        rebuilt.harnessId = state.harnessId ?? session.harnessId;
        rebuilt.harnessLabel = state.harnessLabel ?? session.harnessLabel;
        rebuilt.features = state.features !== undefined ? [...state.features] : session.features;
        rebuilt.promptCommands = state.promptCommands === undefined ? undefined : [...state.promptCommands];
        rebuilt.handedOffFrom =
          ('handedOffFrom' in resync && isHandoffOrigin(resync.handedOffFrom) ? resync.handedOffFrom : undefined) ??
          ('handedOffFrom' in state && isHandoffOrigin(state.handedOffFrom) ? state.handedOffFrom : undefined) ??
          session.handedOffFrom;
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
        rebuilt.sessionName = state.sessionName ?? null;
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
        if (isSubagentAttachmentState(session)) {
          const child = session;
          this.subagentRoots[child.rootSessionId].attachments[subagentPathKey(child.path)] = { ...child, ...rebuilt };
        } else {
          this.sessions[sessionId] = rebuilt;
        }
        this.reconcileInterruptedCompact(sessionId);
        break;
      }

      case 'session_restore': {
        const restore = event;
        session.restoreMode = restore.status === 'started' ? restore.mode : null;
        session.isRestoring = restore.status === 'started';
        break;
      }

      case 'session_conflict': {
        const conflict = event;
        session.conflictingProcesses = conflict.processes;
        break;
      }

      case 'session_state_changed': {
        const changed = event;
        if (changed.harnessId !== undefined) {
          session.harnessId = changed.harnessId;
        }
        if (changed.harnessLabel !== undefined) {
          session.harnessLabel = changed.harnessLabel;
        }
        if (changed.features !== undefined) {
          session.features = [...changed.features];
          if (!changed.features.includes('promptCommands')) {
            session.promptCommands = undefined;
          }
        }
        if (changed.sessionName !== undefined) {
          session.sessionName = changed.sessionName || null;
        }
        if (changed.gitBranch !== undefined || changed.gitScope !== undefined) {
          for (const candidate of Object.values(this.sessions)) {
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

      case 'session_settings_changed': {
        const settings = event;
        if (settings.features !== undefined) {
          session.features = [...settings.features];
        }
        session.model = settings.model;
        session.thinkingLevel = settings.thinkingLevel;
        session.availableThinkingLevels = settings.availableThinkingLevels;
        session.autoCompactionEnabled = settings.autoCompactionEnabled;
        break;
      }

      case 'session_prompt_commands':
        session.features = [...event.features];
        session.promptCommands = [...event.promptCommands];
        break;

      case 'session_context_usage':
        session.contextUsage = event.contextUsage;
        session.features = [...event.features];
        break;

      case 'session_renamed': {
        session.sessionName = event.name;
        break;
      }

      case 'panel_update': {
        session.panelCards = event.cards;
        if (sessionId === this.viewedSessionId) {
          this.syncViewedPanelStore();
        }
        break;
      }

      case 'download_update': {
        const update = event;
        // Every update is a complete replacement snapshot. Copy the array so
        // subsequent protocol-object mutation cannot leak into this session's
        // reactive state, then notify presentation after reduction so it can
        // inspect the authoritative pending list.
        session.downloads = [...update.downloads];
        this.onDownloadUpdate?.(update);
        break;
      }

      case 'pimote_navigate': {
        const { url } = event;
        if (sessionId !== this.viewedSessionId || typeof url !== 'string' || !url) {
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
        // Other protocol events do not mutate session-registry state here.
        break;
    }

    // Update last bot activity timestamp from server-side timestamp.
    // Throttle high-frequency streaming deltas so dashboard workspace sorting
    // doesn't re-run on every streamed token while coarse boundaries stay immediate.
    if ('timestamp' in event && typeof event.timestamp === 'string' && session.lastBotActivityTimestamp !== event.timestamp) {
      if (!isStreamingDeltaEvent(event.type) || session.lastBotActivityTimestamp === null) {
        session.lastBotActivityTimestamp = event.timestamp;
      } else {
        const nextMs = Date.parse(event.timestamp);
        const prevMs = Date.parse(session.lastBotActivityTimestamp);
        if (Number.isFinite(nextMs) && Number.isFinite(prevMs) && nextMs - prevMs >= STREAMING_ACTIVITY_TIMESTAMP_INTERVAL_MS) {
          session.lastBotActivityTimestamp = event.timestamp;
        }
      }
    }
  }

  private combinedPanelCards(session: PerSessionState | null): Array<Card> {
    if (!session) {
      return [];
    }
    return [...session.panelCards, ...Object.values(session.widgetCards)];
  }

  syncViewedPanelStore(): void {
    panelStore.handlePanelUpdate(this.combinedPanelCards(this.viewed));
  }

  /** Add a session to the registry. If it already exists, resets it. Lifecycle pushes upsert separately. */
  addSession(sessionId: string, workspacePath: string, workspaceName: string, options?: SessionCapabilities & { restoreDraft?: boolean }): void {
    this.clearBashOutputBytes(sessionId);
    const state = this.createSessionState(sessionId, workspacePath, workspaceName);
    state.harnessId = options?.harnessId;
    state.harnessLabel = options?.harnessLabel;
    if (options?.features !== undefined) {
      state.features = [...options.features];
    } else if (serverCapabilities.hasFeatureCatalog) {
      state.features = [];
    }
    if (options?.handedOffFrom !== undefined) {
      state.handedOffFrom = options.handedOffFrom;
    }
    this.sessions[sessionId] = state;
    if (options?.restoreDraft) {
      this.hydrateSessionDraft(sessionId);
    }
  }

  /** Mark a tracked session as restorable or keep its transcript out of reconnect restores. */
  setRestorable(sessionId: string, restorable: boolean): void {
    const session = this.sessions[sessionId];
    if (!session || session.restorable === restorable) {
      return;
    }
    session.restorable = restorable;
    if (!restorable && this.viewedSessionId === sessionId && this.viewNavigator?.toIdle && this.viewNavigator.followsSelection?.() !== false) {
      this.onViewedSessionRemoved(sessionId);
    }
  }

  /** Record the workspace path resolved by the server for a session deep link. */
  setSessionWorkspace(sessionId: string, workspacePath: string): void {
    if (!Object.hasOwn(this.sessions, sessionId)) {
      return;
    }
    const session = this.sessions[sessionId];
    if (!session || session.workspacePath === workspacePath) {
      return;
    }
    session.workspacePath = workspacePath;
    session.workspaceName = session.team ? 'Team' : workspacePath.split('/').pop() || 'Unknown';
  }

  /** Point a session at its workspace object — the workspace model's canonical
   *  row when a resolver is bound, else the wire row as-is. Called at every
   *  wire moment a session identity is created (session_opened,
   *  session_replaced). */
  bindSessionWorkspace(sessionId: string, workspace: WorkspaceInfo): void {
    if (!Object.hasOwn(this.sessions, sessionId)) {
      return;
    }
    const session = this.sessions[sessionId];
    session.workspace = this.workspaceObjectResolver ? this.workspaceObjectResolver(workspace) : workspace;
    session.workspaceName = session.workspace.agent?.name ?? session.workspace.name;
    if (workspace.nature === 'agent') {
      session.durable = true;
    }
  }

  private removeSessionEntry(sessionId: string): boolean {
    this.clearBashOutputBytes(sessionId);
    this.clearSubagentRoot(sessionId);
    // A session removal has no download_update event to reconcile against;
    // explicitly drop any queued one-shot actions owned by that session.
    downloadUi.clearSession(sessionId);
    if (!this.sessions[sessionId]) {
      return false;
    }
    // Reassign rather than delete to reliably trigger Svelte 5 $state reactivity
    const { [sessionId]: _, ...rest } = this.sessions;
    this.sessions = rest;
    // The actor of a close is not echoed, so the local facts drop the id here.
    if (this.selectedSessionId === sessionId) {
      this.selectedSessionId = null;
    }
    if (this.sessionOrder.includes(sessionId)) {
      this.sessionOrder = this.sessionOrder.filter((id) => id !== sessionId);
    }
    return true;
  }

  /** Remove a session from the registry without changing the current view. */
  removeSessionQuietly(sessionId: string): void {
    this.removeSessionEntry(sessionId);
  }

  /** Remove a session from the registry. */
  removeSession(sessionId: string, options?: { passive?: boolean }): void {
    const wasViewed = this.viewedSessionId === sessionId;
    this.removeSessionEntry(sessionId);
    if (wasViewed) {
      if (this.viewNavigator?.toIdle && this.viewNavigator.followsSelection?.() !== false) {
        this.onViewedSessionRemoved(sessionId);
        return;
      }
      // Non-queue hosts retain the first active session as their fallback.
      const remaining = this.activeSessions.map((session) => session.sessionId);
      this.viewedSessionId = remaining.length > 0 ? remaining[0] : null;
      this.syncViewedPanelStore();
      this.navigateToViewed(true, options?.passive);
    }
  }

  /** Replace a session in-place — same slot in the registry, new session ID.
   *  Used when the underlying pi session resets (newSession, fork, switchSession). */
  replaceSession(oldSessionId: string, newSessionId: string, workspacePath: string, workspaceName: string, options?: { passive?: boolean }): void {
    const old = this.sessions[oldSessionId];
    if (!old) {
      return;
    }
    // A root replacement closes the provider host. Child paths belong to the
    // old root identity and must not leak into the new root slot.
    this.clearSubagentRoot(oldSessionId);

    // A reset/replacement creates a new session identity and does not migrate
    // one-shot registrations or their actionable toasts.
    this.clearBashOutputBytes(oldSessionId);
    this.clearBashOutputBytes(newSessionId);
    downloadUi.clearSession(oldSessionId);

    // Remove old entry, add new entry with clean state but same slot identity
    const { [oldSessionId]: _, ...rest } = this.sessions;
    const next = this.createSessionState(newSessionId, workspacePath, workspaceName);
    next.harnessId = old.harnessId;
    next.harnessLabel = old.harnessLabel;
    next.features = old.features;
    next.model = old.model;
    next.thinkingLevel = old.thinkingLevel;
    next.availableThinkingLevels = old.availableThinkingLevels;
    next.autoCompactionEnabled = old.autoCompactionEnabled;
    next.gitBranch = old.gitBranch;
    next.gitScope = old.gitScope;
    rest[newSessionId] = next;
    this.sessions = rest;

    // A rekeyed session keeps its chip slot and its selection: the order names
    // the identity that replaced the old one.
    if (this.sessionOrder.includes(oldSessionId)) {
      this.sessionOrder = this.sessionOrder.map((id) => (id === oldSessionId ? newSessionId : id));
    }
    if (this.selectedSessionId === oldSessionId) {
      this.selectedSessionId = newSessionId;
    }

    // If the old session was being viewed, view the new one
    if (this.viewedSessionId === oldSessionId) {
      this.viewedSessionId = newSessionId;
      this.syncViewedPanelStore();
      this.navigateToViewed(true, options?.passive);
    }
  }

  /** Switch viewed session, clears needsAttention for target */
  switchTo(sessionId: string, opts?: { replace?: boolean; automatic?: boolean; local?: boolean }): void {
    this.viewedSessionId = sessionId;
    if (opts?.local) {
      this.localVisitAt = Date.now();
    }
    if (opts?.automatic) {
      this.automaticVisitAtMs = Date.now();
      this.automaticVisit = this.viewVersion;
    }
    const session = this.sessions[sessionId];
    if (session) {
      session.needsAttention = false;
    }
    this.syncViewedPanelStore();
    this.navigateToViewed(opts?.replace ?? false);
  }

  stageWorkspaceShare(sessionId: string): void {
    if (this.viewedSessionId !== sessionId || sessionId.startsWith('pending-') || !stageShareInDraft(this.sessions[sessionId] ?? null)) {
      return;
    }
    if (this.viewedSubagentAttachment) {
      this.selectSubagentView(sessionId, null);
    }
  }

  /** Attention is user-level (D3): a session this user already looks at from
   *  any connection needs none. */
  private userIsLookingAt(sessionId: string): boolean {
    return sessionId === this.viewedConversation?.sessionId || sessionId === this.selectedSessionId;
  }

  /** Leave the conversation view and return to the dashboard (viewedSessionId = null). */
  goHome(opts?: { replace?: boolean }): void {
    this.viewedSessionId = null;
    this.syncViewedPanelStore();
    this.navigateToViewed(opts?.replace ?? false);
  }

  /**
   * Adopt a session id arriving from the URL (route param) without re-navigating —
   * the browser is already at /sessions/<id>. Returns false for unknown ids so the
   * route page can redirect home (stale deep links).
   */
  adoptRouteView(sessionId: string): boolean {
    if (!this.isActiveSession(sessionId)) {
      return false;
    }
    this.clearViewNavigation();
    if (this.viewedSessionId === sessionId) {
      return true;
    }
    this.viewedSessionId = sessionId;
    this.syncViewedPanelStore();
    return true;
  }

  /**
   * Adopt the home route arrived from the URL (back/forward) without
   * re-navigating — the browser is already at '/'. Mirror of adoptRouteView:
   * only the session route adopts its param, so history navigation back to
   * the dashboard would otherwise leave viewedSessionId set and keep
   * session-scoped layout chrome (extension status bar, mobile header)
   * visible on the home page.
   */
  adoptHomeRoute(): void {
    this.clearViewNavigation();
    if (this.viewedSessionId === null) {
      return;
    }
    this.viewedSessionId = null;
    this.syncViewedPanelStore();
  }

  /** Check if a session ID has a live server attachment. */
  isActiveSession(sessionId: string): boolean {
    return this.sessions[sessionId]?.restorable === true;
  }

  /** Return row usage, including an active-view-only terminal partial fallback. */
  getAssistantRowUsage(sessionId: string, messageIndex: number, toolResultUsageIndex?: ToolResultUsageIndex): AssistantRowUsage | null {
    const session = this.getSessionState(sessionId);
    const message = session?.messages[messageIndex];
    if (!session || !message || message.role !== 'assistant') {
      return null;
    }

    const key = session.messageKeys[messageIndex];
    const fallback = key ? session.assistantUsageOverrides[key] : undefined;
    const snapshot = !hasPositiveUsage(message.usage) && fallback ? { ...message, usage: fallback } : message;
    const usage = sessionId === this.viewedConversation?.sessionId ? snapshot : message;
    return summarizeAssistantRowUsage(usage, session.messages, toolResultUsageIndex);
  }

  updateMeta(sessionId: string, meta: SessionMeta): void {
    const session = this.getSessionState(sessionId);
    if (session) {
      this.applyMeta(session, meta);
    }
  }

  private applyMeta(session: PerSessionState, meta: SessionMeta): void {
    if (meta.durable) {
      session.durable = true;
    }
    if (meta.team) {
      session.team = true;
    }
    session.gitBranch = meta.gitBranch;
    session.gitScope = meta.gitScope ?? null;
    session.contextUsage = meta.contextUsage;
    session.lifetimeCostUsd = meta.lifetimeCostUsd ?? null;
    session.tokenUsage = meta.tokenUsage;
    if (meta.usageBreakdown === undefined) {
      delete session.usageBreakdown;
    } else {
      session.usageBreakdown = meta.usageBreakdown;
    }
    if (meta.handedOffFrom !== undefined) {
      session.handedOffFrom = meta.handedOffFrom;
    }
    // A child can have a different working directory. Only root metadata updates workspace-wide branch labels.
    if (isSubagentAttachmentState(session)) {
      return;
    }
    for (const candidate of Object.values(this.sessions)) {
      if (candidate.workspacePath === session.workspacePath) {
        candidate.gitBranch = meta.gitBranch;
        candidate.gitScope = meta.gitScope ?? null;
      }
    }
  }

  async loadOlderMessages(sessionId: string): Promise<void> {
    const session = this.sessions[sessionId];
    const entryId = session?.messages[0]?.entryId;
    if (!session?.durable || !session.hasOlder || !entryId || session.loadingOlder) {
      return;
    }
    session.loadingOlder = true;
    session.historyError = undefined;
    try {
      const { messages, hasOlder } = await loadHistoryPage(sessionId, { kind: 'before', entryId });
      if (this.sessions[sessionId] !== session || session.messages[0]?.entryId !== entryId) {
        return;
      }
      const keys = this.generateMessageKeys(messages.length);
      session.messages = [...messages, ...session.messages];
      session.messageKeys = [...keys, ...session.messageKeys];
      session.toolExecutions = { ...projectToolExecutions(messages, keys), ...session.toolExecutions };
      session.firstMessage = this.firstUserMessage(session.messages);
      session.hasOlder = hasOlder;
    } catch (error) {
      session.historyError = error instanceof Error ? error.message : 'Could not load earlier messages.';
    } finally {
      session.loadingOlder = false;
    }
  }

  /** Replace transient output with the saved tool result. */
  private applyToolResults(session: PerSessionState, message: PimoteAgentMessage): void {
    reserveToolResults(session, message.content);
    applyToolResults(session.toolExecutions, message);
  }

  /** The tool_call block for `toolCallId`, searched from the newest message. */
  private findToolCall(session: PerSessionState, toolCallId: string): PimoteMessageContent | undefined {
    return (
      session.streamingMessage?.content.find((content) => content.type === 'tool_call' && content.toolCallId === toolCallId) ?? findToolCallInMessages(session.messages, toolCallId)
    );
  }

  rebuildToolExecutions(session: PerSessionState, runningToolCallIds: ReadonlyArray<string> = [], codemodeExecutions?: Array<PimoteCodemodeExecution>): void {
    session.toolExecutions = projectToolExecutions(session.messages, session.messageKeys);
    if (session.streamingMessage?.role === 'assistant') {
      if (session.streamingKey) {
        reserveCodemodeParents(session, session.streamingMessage.content);
      }
      rememberCodemodeParents(session.toolExecutions, session.streamingKey, session.streamingMessage.content);
    }
    for (const toolCallId of runningToolCallIds) {
      const call = this.findToolCall(session, toolCallId);
      reserveToolExecutionKey(session, toolCallId);
      startToolExecution(session.toolExecutions, toolCallId, call?.toolName ?? '', call?.args);
    }
    if (isCodemodeExecutionArray(codemodeExecutions)) {
      for (const { toolCallId, calls } of codemodeExecutions) {
        const record = Object.hasOwn(session.toolExecutions, toolCallId) ? session.toolExecutions[toolCallId] : undefined;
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
  startBash(sessionId: string, execution: Pick<BashExecutionState, 'id' | 'command' | 'excludeFromContext'>): void {
    const session = this.getSessionState(sessionId);
    if (!session) {
      return;
    }

    this.bashOutputBytes.set(this.bashOutputKey(sessionId, execution.id), 0);
    session.bashExecutions = {
      ...session.bashExecutions,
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
  updateBash(sessionId: string, update: Pick<BashExecutionUpdateEvent, 'id' | 'delta'>): void {
    const session = this.getSessionState(sessionId);
    if (!session) {
      return;
    }

    let targetId = update.id;
    if (!targetId) {
      const runningIds = Object.values(session.bashExecutions)
        .filter((execution) => execution.status === 'running')
        .map((execution) => execution.id);
      if (runningIds.length !== 1) {
        return;
      }
      targetId = runningIds[0];
    }

    const execution = session.bashExecutions[targetId];
    if (!execution || execution.status !== 'running') {
      return;
    }

    const outputKey = this.bashOutputKey(sessionId, targetId);
    const bounded = appendBoundedBashOutput(execution.output, update.delta, MAX_BASH_LIVE_OUTPUT_BYTES, this.bashOutputBytes.get(outputKey));
    this.bashOutputBytes.set(outputKey, bounded.bytes);
    if (execution.output !== bounded.output) {
      execution.output = bounded.output;
    }
    if (bounded.truncated && !execution.outputTruncated) {
      execution.outputTruncated = true;
    }
  }

  private appendBashMessage(session: PerSessionState, execution: BashExecutionState, result: BashResult): void {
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
    session.messages = [...session.messages, message];
    session.messageKeys = [...session.messageKeys, key];
    session.messageCount++;
  }

  /** Promote completed entries once the SDK's model turn has settled. */
  private flushCompletedBash(sessionId: string): void {
    const session = this.getSessionState(sessionId);
    if (!session || session.isStreaming) {
      return;
    }

    const completed = Object.values(session.bashExecutions).filter((execution) => execution.status === 'complete' || execution.status === 'cancelled');
    if (completed.length === 0) {
      return;
    }

    const remaining = { ...session.bashExecutions };
    for (const execution of completed) {
      if (!execution.result) {
        continue;
      }
      this.appendBashMessage(session, execution, execution.result);
      delete remaining[execution.id];
      this.bashOutputBytes.delete(this.bashOutputKey(sessionId, execution.id));
    }
    session.bashExecutions = remaining;
  }

  /** Promote a successful native result to the message list and remove its transient state. */
  completeBash(sessionId: string, id: string, result: BashResult): void {
    const session = this.getSessionState(sessionId);
    const execution = session?.bashExecutions[id];
    if (!session || !execution) {
      return;
    }
    this.bashOutputBytes.delete(this.bashOutputKey(sessionId, id));

    // If the model is still streaming, retain a completed transient entry until
    // agent_settled. Pi queues the native history entry until that same boundary;
    // appending it now would place it before the active assistant message and
    // shift positional navigation targets.
    const completed: BashExecutionState = { ...execution, output: result.output, status: result.cancelled ? 'cancelled' : 'complete', result };
    if (execution.outputTruncated) {
      completed.outputTruncated = false;
    }
    if (session.isStreaming) {
      session.bashExecutions = { ...session.bashExecutions, [id]: completed };
      return;
    }

    this.appendBashMessage(session, completed, result);
    const { [id]: _removed, ...remaining } = session.bashExecutions;
    session.bashExecutions = remaining;
    this.bashOutputBytes.delete(this.bashOutputKey(sessionId, id));
  }

  /** Retain a failed dispatch as a visible, non-context transient entry. */
  failBash(sessionId: string, id: string, error: string): void {
    const session = this.getSessionState(sessionId);
    const execution = session?.bashExecutions[id];
    if (!session || !execution) {
      return;
    }
    this.bashOutputBytes.delete(this.bashOutputKey(sessionId, id));

    session.bashExecutions = {
      ...session.bashExecutions,
      [id]: {
        ...execution,
        status: 'error',
        error,
      },
    };
  }

  /** Drop transient bash state, e.g. after a full resync or session close. */
  clearBash(sessionId: string): void {
    const session = this.getSessionState(sessionId);
    if (!session) {
      return;
    }
    this.clearBashOutputBytes(sessionId);
    session.bashExecutions = {};
  }

  /** Whether a session has a bash outcome that still needs reconciliation. */
  hasPendingBash(sessionId: string): boolean {
    const session = this.getSessionState(sessionId);
    return session ? Object.values(session.bashExecutions).some((execution) => execution.status !== 'error') : false;
  }

  /** Clear conflicting processes for a session (after user dismisses or kills them) */
  clearConflict(sessionId: string): void {
    const session = this.sessions[sessionId];
    if (session) {
      session.conflictingProcesses = [];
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
    const desired = new Set(this.userViews.map((view) => `${view.rootSessionId}\u0000${subagentPathKey(view.path)}`));
    for (const root of Object.values(this.subagentRoots)) {
      for (const [key, attachment] of Object.entries(root.attachments)) {
        if (attachment.closed) {
          continue;
        }
        if (desired.has(`${root.rootSessionId}\u0000${key}`)) {
          continue;
        }
        if (this.pendingSubagentOpens.has(`${attachment.rootSessionId}\u0000${key}`)) {
          continue;
        }
        void this.closeSubagentView(root.rootSessionId, attachment.path);
      }
    }
    for (const view of this.userViews) {
      if (!this.sessions[view.rootSessionId] || this.pendingSubagentCloses.has(this.subagentNoticeKey(view.rootSessionId, view.path))) {
        continue;
      }
      const attachment = this.getSubagentAttachment(view.rootSessionId, view.path);
      if (!reattach && attachment && !attachment.closed) {
        continue;
      }
      void this.openSubagentView(view.rootSessionId, view.path, false);
    }
  }

  /** Open one child view. The transcript arrives as view frames ahead of the
   *  response, so the attachment exists by the time the response lands. */
  openSubagentView(rootSessionId: string, path: AgentPath, select = true): Promise<SubagentAttachmentState | null> {
    this.cancelSubagentOpenRetry(rootSessionId, path);
    return this.requestSubagentView(rootSessionId, path, select, 0);
  }

  private cancelSubagentOpenRetry(rootSessionId: string, path: AgentPath): void {
    const key = this.subagentNoticeKey(rootSessionId, path);
    const timer = this.subagentOpenRetries.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.subagentOpenRetries.delete(key);
    }
  }

  /** The host is starting, replacing, or restoring. Keep the view and open it again after a bounded backoff. */
  private scheduleSubagentOpenRetry(rootSessionId: string, path: AgentPath, select: boolean, attempt: number): void {
    this.cancelSubagentOpenRetry(rootSessionId, path);
    const key = `${rootSessionId}\u0000${subagentPathKey(path)}`;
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
      if (!this.sessions[rootSessionId]) {
        return;
      }
      void this.requestSubagentView(rootSessionId, target, select, attempt + 1);
    }, delay);
    this.subagentOpenRetries.set(key, timer);
  }

  private requestSubagentView(rootSessionId: string, path: AgentPath, select: boolean, attempt: number): Promise<SubagentAttachmentState | null> {
    const key = this.subagentNoticeKey(rootSessionId, path);
    const close = this.pendingSubagentCloses.get(key);
    if (close) {
      return select ? close.then(() => this.requestSubagentView(rootSessionId, path, select, attempt)) : Promise.resolve(null);
    }
    const previous = this.getSubagentAttachment(rootSessionId, path);
    const pendingBash = previous ? this.hasPendingBash(previous.sessionId) : false;
    const running = this.pendingSubagentOpens.get(key);
    if (running) {
      return running;
    }
    // The attachment's cursor is what this client actually applied; the wire
    // cursor can run ahead of it when an event was rejected on identity.
    const viewCursor = previous && !previous.closed ? previous.viewCursor : undefined;
    const command: SubagentOpenViewCommand = { type: 'subagent_open_view', sessionId: rootSessionId, path: copyAgentPath(path) };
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
            this.markSubagentViewUnavailable(rootSessionId, path);
          } else if (response.error === SUBAGENT_VIEW_RETRY) {
            this.scheduleSubagentOpenRetry(rootSessionId, path, select, attempt);
          }
          return null;
        }
        const attachment = this.getSubagentAttachment(rootSessionId, path);
        if (!attachment || attachment.closed) {
          return null;
        }
        if (select) {
          this.selectSubagentView(rootSessionId, attachment.path);
        }
        const { meta, commands } = validatedOpenSessionData(response.data);
        if (meta) {
          this.applyMeta(attachment, meta);
        }
        if (commands) {
          commandStore.setCommands(attachment.sessionId, commands);
        }
        if (pendingBash) {
          void fetchFullSessionData(attachment.sessionId);
        }

        return attachment;
      })
      .catch((error: unknown) => {
        console.error('[SessionRegistry] Failed to open child view:', error);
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
  private markSubagentViewUnavailable(rootSessionId: string, path: AgentPath): void {
    const root = this.subagentRoots[rootSessionId];
    const attachment = root?.attachments[subagentPathKey(path)];
    if (root && attachment && !attachment.closed) {
      this.closeSubagentAttachment(root, attachment, 'unavailable');
    }
    void connection.send({ type: 'subagent_close_view', sessionId: rootSessionId, path: copyAgentPath(path) }).catch(() => undefined);
  }

  /** Release one child surface while retaining its transcript and draft for a
   * later explicit reopen. */
  closeSubagentView(rootSessionId: string, path: AgentPath): Promise<boolean> {
    const key = this.subagentNoticeKey(rootSessionId, path);
    const closing = this.pendingSubagentCloses.get(key);
    if (closing) {
      return closing;
    }
    const hadRetry = this.subagentOpenRetries.has(key);
    this.cancelSubagentOpenRetry(rootSessionId, path);
    const wasStalled = this.stalledSubagentOpens.delete(key);
    const wasOpening = this.pendingSubagentOpens.delete(key);
    const attachment = this.getSubagentAttachment(rootSessionId, path);
    if ((!attachment || attachment.closed) && !hadRetry && !wasStalled && !wasOpening) {
      return Promise.resolve(false);
    }
    const operation = connection
      .send({ type: 'subagent_close_view', sessionId: rootSessionId, path: copyAgentPath(path) })
      .then((response) => {
        if (!response.success) {
          return false;
        }
        this.userViews = this.userViews.filter((view) => this.subagentNoticeKey(view.rootSessionId, view.path) !== key);
        const root = this.subagentRoots[rootSessionId];
        if (root && attachment && !attachment.closed) {
          this.closeSubagentAttachment(root, attachment, 'released');
        }
        if (sameAgentPath(this.getSelectedSubagentPath(rootSessionId), path)) {
          this.selectSubagentView(rootSessionId, null);
        }
        return true;
      })
      .catch((error: unknown) => {
        console.error('[SessionRegistry] Failed to close child view:', error);
        return false;
      })
      .finally(() => this.pendingSubagentCloses.delete(key));
    this.pendingSubagentCloses.set(key, operation);
    return operation;
  }

  async teardownSubagentView(rootSessionId: string, path: AgentPath, incarnation: string): Promise<PimoteResponse> {
    return connection.send({
      type: 'subagent_teardown',
      sessionId: rootSessionId,
      path: copyAgentPath(path),
      incarnation,
    });
  }

  /** Set or clear the user hold on one child. The node's `held` flag changes through `node_updated`. */
  async setSubagentHold(rootSessionId: string, path: AgentPath, incarnation: string, held: boolean): Promise<PimoteResponse> {
    const command: SubagentSetHoldCommand = {
      type: 'subagent_set_hold',
      sessionId: rootSessionId,
      path: copyAgentPath(path),
      incarnation,
      held,
    };
    return connection.send(command);
  }

  async stopSubagent(rootSessionId: string, path: AgentPath, incarnation: string, expectedSessionId: string): Promise<PimoteResponse> {
    return connection.send({
      type: 'subagent_stop',
      sessionId: rootSessionId,
      path: copyAgentPath(path),
      incarnation,
      expectedSessionId,
    });
  }

  async resurrectSubagent(request: {
    rootSessionId: string;
    savedSessionId: string;
    parentPath: AgentPath;
    localId: string;
    task: string;
    model?: string;
  }): Promise<PimoteResponse> {
    const command: SubagentResurrectCommand = {
      type: 'subagent_resurrect',
      sessionId: request.rootSessionId,
      savedSessionId: request.savedSessionId,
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
  async switchHarness(sessionId: string, opts: { harnessId: string; modelId?: string; provider?: string; compactionPrompt?: string }): Promise<SwitchHarnessResponseData> {
    const command: SwitchHarnessCommand = {
      type: 'switch_harness',
      sessionId,
      harnessId: opts.harnessId,
      ...(opts.modelId !== undefined && { modelId: opts.modelId }),
      ...(opts.provider !== undefined && { provider: opts.provider }),
      ...(opts.compactionPrompt !== undefined && { compactionPrompt: opts.compactionPrompt }),
    };
    const response = await connection.send(command);
    if (!response.success) {
      throw new Error(response.error || 'Could not switch harness.');
    }
    const data = isObject(response.data) ? (response.data as Partial<SwitchHarnessResponseData>) : undefined;
    const session = this.sessions[sessionId];
    const nextHarnessId = typeof data?.harnessId === 'string' ? data.harnessId : opts.harnessId;
    const nextHarnessLabel = typeof data?.harnessLabel === 'string' ? data.harnessLabel : (serverCapabilities.harnessById(nextHarnessId)?.label ?? nextHarnessId);
    const nextModel = data && 'model' in data && isModelInfo(data.model) ? data.model : (session?.model ?? null);
    if (session) {
      session.harnessId = nextHarnessId;
      session.harnessLabel = nextHarnessLabel;
      if (data && 'model' in data && isModelInfo(data.model)) {
        session.model = data.model;
      }
    }
    return {
      sessionId: typeof data?.sessionId === 'string' ? data.sessionId : sessionId,
      harnessId: nextHarnessId,
      harnessLabel: nextHarnessLabel,
      model: nextModel,
    };
  }

  /** Distill and hand off an active conversation into a new linked conversation. */
  async handoff(
    sessionId: string,
    opts: {
      prompt: string;
      harnessId?: string;
      modelId?: string;
      provider?: string;
      workspacePath?: string;
      fromEntryId?: string;
      openInComposer?: boolean;
    },
  ): Promise<HandoffResponseData> {
    const command: HandoffCommand = {
      type: 'handoff',
      sessionId,
      prompt: opts.prompt,
      ...(opts.harnessId !== undefined && { harnessId: opts.harnessId }),
      ...(opts.modelId !== undefined && { modelId: opts.modelId }),
      ...(opts.provider !== undefined && { provider: opts.provider }),
      ...(opts.workspacePath !== undefined && { workspacePath: opts.workspacePath }),
      ...(opts.fromEntryId !== undefined && { fromEntryId: opts.fromEntryId }),
      ...(opts.openInComposer !== undefined && { openInComposer: opts.openInComposer }),
    };
    const response = await connection.send(command);
    if (!response.success) {
      throw new Error(response.error || 'Could not hand off conversation.');
    }
    const raw = isObject(response.data) ? response.data : undefined;
    const data = validatedOpenSessionData(response.data);
    const newSessionId = data.sessionId;
    if (!newSessionId || newSessionId === sessionId) {
      throw new Error('The server did not open a new session.');
    }
    const targetWorkspacePath = data.workspacePath ?? opts.workspacePath ?? this.sessions[sessionId]?.workspacePath ?? '';
    const harnessId = raw && 'harnessId' in raw && typeof raw.harnessId === 'string' ? raw.harnessId : opts.harnessId;
    const draftText = raw && 'draftText' in raw && typeof raw.draftText === 'string' ? raw.draftText : undefined;
    const harness = harnessId ? advertisedHarness(newSessionId, harnessId) : undefined;
    const sourceSession = this.sessions[sessionId];
    const sourceTitle = sourceSession?.sessionName ?? sourceSession?.firstMessage;
    const optimisticOrigin: HandoffOrigin = {
      sessionId,
      ...(opts.fromEntryId !== undefined && { entryId: opts.fromEntryId }),
      ...(sourceTitle && { title: sourceTitle }),
    };

    const hasServerAttachment = Boolean(data.workspace || data.meta || data.initialSnapshot || attachedSessionIds.has(newSessionId));
    if (hasServerAttachment) {
      bindCreatedSession(newSessionId, data, targetWorkspacePath, harness);
      if (data.initialSnapshot?.sessionId === newSessionId) {
        this.handleEvent(data.initialSnapshot);
        connection.recordAppliedInitialSnapshot(newSessionId, data.initialSnapshot);
      }
      attachedSessionIds.add(newSessionId);
    } else {
      const opened = await openExistingSession(newSessionId, targetWorkspacePath || undefined, {
        switchTo: false,
        harness: {
          ...describeSessionHarness(harness),
          ...(harnessId !== undefined && !harness && { harnessId }),
          handedOffFrom: optimisticOrigin,
        },
      });
      if (!opened) {
        throw new Error('The handoff succeeded, but the new session could not be opened.');
      }
    }

    const created = this.sessions[newSessionId];
    if (created && !created.handedOffFrom) {
      created.handedOffFrom = optimisticOrigin;
    }
    if (draftText !== undefined) {
      this.setDraftText(newSessionId, draftText);
    }
    this.switchTo(newSessionId, { local: true });
    this.selectSession(newSessionId);

    return {
      sessionId: newSessionId,
      workspacePath: targetWorkspacePath,
      ...(harnessId !== undefined && { harnessId }),
      ...(draftText !== undefined && { draftText }),
    };
  }

  /** Dispatch to a session. Only the borrowed-view address differs. */
  async sendSurfaceCommand(sessionId: string, command: PimoteSessionSurfaceCommand): Promise<PimoteResponse> {
    const session = this.getSessionState(sessionId);
    if (!session) {
      throw new Error('session view is closed');
    }
    const type = command.type;
    const child = isSubagentAttachmentState(session) ? session : null;
    const streamingRevision = session.streamingRevision;
    const cwdRevision = session.cwdRevision;
    const singleDequeue = command.type === 'dequeue_steering' && typeof command.message === 'string';
    const request: PimoteCommand = child ? makeSubagentSurfaceCommand(command, child) : { ...command, sessionId: session.sessionId };
    const response = await connection.send(request);
    this.applySurfaceCommandResponse(sessionId, type, response, session, streamingRevision, cwdRevision, singleDequeue);
    return response;
  }

  private applyCwd(session: PerSessionState, cwd: string | undefined): void {
    const next = cwd || null;
    if (isSubagentAttachmentState(session) && session.cwd !== next) {
      session.gitBranch = null;
      session.gitScope = null;
    }
    session.cwd = next;
    session.cwdRevision++;
  }

  private applyRuntimeState(session: PerSessionState, state: SessionState, updateCwd = true): void {
    const { sessionId: _sessionId, cwd, ...runtime } = state;
    if (updateCwd) {
      this.applyCwd(session, cwd);
    }
    Object.assign(session, runtime, {
      harnessId: state.harnessId ?? session.harnessId,
      harnessLabel: state.harnessLabel ?? session.harnessLabel,
      features: state.features !== undefined ? [...state.features] : session.features,
      promptCommands: state.promptCommands === undefined ? undefined : [...state.promptCommands],
      contextUsage: state.contextUsage !== undefined ? state.contextUsage : session.contextUsage,
      tokenUsage: state.tokenUsage,
      model: state.model ? { ...state.model } : null,
      availableThinkingLevels: [...state.availableThinkingLevels],
      sessionName: state.sessionName ?? null,
      status: state.isStreaming ? 'working' : 'idle',
    });
  }

  private applySurfaceCommandResponse(
    sessionId: string,
    commandType: string,
    response: PimoteResponse,
    requestedSession: PerSessionState,
    streamingRevision: number,
    cwdRevision: number,
    singleDequeue = false,
  ): void {
    const session = this.getSessionState(sessionId);
    if (!session || !isObject(response.data)) {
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
      this.restoreQueuedDrafts(sessionId, [...data.steering, ...data.followUp], images);
      if (commandType === 'dequeue_steering') {
        session.pendingSteeringMessages = [];
      }
    }
    if (!response.success) {
      return;
    }
    if ('state' in data && isSessionState(data.state)) {
      const state = data.state;
      const current = session === requestedSession && session.streamingRevision === streamingRevision;
      const currentCwd = session === requestedSession && session.cwdRevision === cwdRevision && (!isSubagentAttachmentState(session) || session.cwdAwaitingRebind === undefined);
      this.applyRuntimeState(session, { ...state, isStreaming: current ? state.isStreaming : session.isStreaming }, currentCwd);
    }
    if ('model' in data && isModelInfo(data.model)) {
      session.model = data.model;
    }
    if ('thinkingLevel' in data && typeof data.thinkingLevel === 'string') {
      session.thinkingLevel = data.thinkingLevel;
    }
    if ('availableThinkingLevels' in data && isStringArray(data.availableThinkingLevels)) {
      session.availableThinkingLevels = [...data.availableThinkingLevels];
    }
    if ((commandType === 'set_thinking_level' || commandType === 'cycle_thinking_level') && 'level' in data && typeof data.level === 'string') {
      session.thinkingLevel = data.level;
    }
    if (commandType === 'set_auto_compaction' && 'enabled' in data && typeof data.enabled === 'boolean') {
      session.autoCompactionEnabled = data.enabled;
    }
    if (commandType === 'get_session_meta' && 'meta' in data && isSessionMeta(data.meta)) {
      this.updateMeta(sessionId, data.meta);
    }
    if (commandType === 'get_messages' && 'messages' in data && isAgentMessageArray(data.messages)) {
      this.clearBash(sessionId);
      this.clearAssistantUsageTracking(sessionId);
      session.messages = [...data.messages];
      if ('hasOlder' in data && typeof data.hasOlder === 'boolean') {
        session.hasOlder = data.hasOlder;
      }
      session.messageKeys = this.generateMessageKeys(session.messages.length);
      session.messageCount = session.messages.length;
      session.firstMessage = this.firstUserMessage(session.messages);
      this.rebuildToolExecutions(session);
    }
    if (commandType === 'get_commands' && 'commands' in data && isCommandInfoArray(data.commands)) {
      commandStore.setCommands(sessionId, data.commands);
    }
  }
}

// Create singleton instance — fields are reactive via $state() runes above
export const sessionRegistry = new SessionRegistry((event) => {
  coordinateDownloadUpdate(event, downloadUi);
});

function applyOpenSessionData(sessionId: string, data: Pick<OpenSessionResponseData, 'meta' | 'commands'>): void {
  if (data.meta) {
    sessionRegistry.updateMeta(sessionId, data.meta);
  }
  if (data.commands) {
    commandStore.setCommands(sessionId, data.commands);
  }
}

async function fetchFullSessionData(sessionId: string, registry: SessionRegistry = sessionRegistry): Promise<void> {
  try {
    await Promise.all([registry.sendSurfaceCommand(sessionId, { type: 'get_state' }), registry.sendSurfaceCommand(sessionId, { type: 'get_messages' })]);
  } catch (error) {
    console.error('[SessionRegistry] Failed to fetch session data:', error);
  }
}

export interface AppNotificationIntent {
  sessionId: string;
  workspacePath?: string;
  openDownloads?: boolean;
}

function queueDownloadNotificationIntent(intent: DownloadNotificationIntent): void {
  const workspacePath = intent.workspacePath ?? sessionRegistry.sessions[intent.sessionId]?.workspacePath;
  if (!workspacePath) {
    return;
  }

  // Keep the intent in the connection layer until a socket is open and all
  // existing subscriptions have been restored. This avoids adding/removing a
  // temporary session when a notification click lands during reconnect.
  connection.pendingAdopt = {
    sessionId: intent.sessionId,
    workspacePath,
    openDownloads: true,
  };
  connection.connect();
}

/**
 * Route every OS notification click through one app-level adapter. Download
 * intents open only the owning session's inbox; ordinary notifications retain
 * their existing session-switch/adopt behavior.
 */
export async function routeNotificationIntent(source: AppNotificationIntent): Promise<void> {
  const intent = { ...source, sessionId: connection.publicSessionId(source.sessionId) };
  if (intent.openDownloads === true) {
    const downloadIntent: DownloadNotificationIntent = intent.workspacePath
      ? { sessionId: intent.sessionId, workspacePath: intent.workspacePath, openDownloads: true }
      : { sessionId: intent.sessionId, openDownloads: true };

    // A focused existing window can be in backoff or mid-restore. Queue the
    // inbox intent instead of attempting open_session over a dead socket.
    if (!connection.ready) {
      queueDownloadNotificationIntent(downloadIntent);
      return;
    }

    await handleDownloadNotificationIntent(downloadIntent, {
      hasSession: (sessionId) => sessionRegistry.isActiveSession(sessionId),
      switchToSession,
      openExistingSession: (sessionId, workspacePath) => openExistingSession(sessionId, workspacePath, { switchTo: true }),
      openDownloadInbox: (sessionId) => downloadUi.openDownloadInbox(sessionId),
    });

    // The socket may have dropped during the adoption request. Preserve the
    // intent for the next successful restore rather than losing the click.
    if (!connection.ready && !sessionRegistry.isActiveSession(intent.sessionId)) {
      queueDownloadNotificationIntent(downloadIntent);
    }
    return;
  }

  if (sessionRegistry.isActiveSession(intent.sessionId)) {
    switchToSession(intent.sessionId);
    return;
  }

  // The intent may carry no workspace (stale payload). Every session this client
  // has opened before keeps its workspace in the subscribed map — resolve through
  // it rather than silently dropping the click.
  const workspacePath = intent.workspacePath ?? connection.subscribedSessions.get(intent.sessionId);

  // A focused existing window can be in backoff or mid-restore. Queue the
  // adopt intent instead of attempting open_session over a dead socket.
  if (workspacePath && !connection.ready) {
    connection.pendingAdopt = { sessionId: intent.sessionId, workspacePath };
    connection.connect();
    return;
  }

  if (workspacePath) {
    await openExistingSession(intent.sessionId, workspacePath, { switchTo: true });
  }
  // No workspace resolvable anywhere: stay put. An unresolvable session must not
  // bounce the view the user is already on.
}

/** Remove every client-side trace of a session before its server command settles. */
function removeSessionLocally(sessionId: string, passive = false): void {
  attachedSessionIds.delete(sessionId);
  lifecycleAttachmentPromises.delete(sessionId);
  sessionRegistry.removeSession(sessionId, { passive });
  connection.removeSubscribedSession(sessionId);
  commandStore.removeSession(sessionId);
}

/** Drop every client-side trace of a session that is gone server-side
 *  (`session_not_found`) so no orphan lingers. */
function dropSession(sessionId: string, passive = false): void {
  removeSessionLocally(sessionId, passive);
}

export async function openTeam(team: TeamInfo): Promise<void> {
  const sessionId = connection.publicSessionId(team.id);
  if (sessionRegistry.isActiveSession(sessionId)) {
    switchToSession(sessionId);
    return;
  }
  if (!(await openExistingSession(sessionId, team.workspacePath))) {
    throw new Error('Could not open the Team board.');
  }
}

/** Open a session by id. `workspacePath` may be unknown for a deep link — the
 *  server then resolves the workspace and reports it in the response. Explicit
 *  opens preserve the original request semantics and always ask the server. */
export async function openExistingSession(
  sessionId: string,
  workspacePath: string | undefined,
  opts?: { switchTo?: boolean; reportFailure?: boolean; harness?: SessionCapabilities },
): Promise<boolean> {
  const workspaceName = workspacePath ? workspacePath.split('/').pop() || 'Unknown' : 'Unknown';
  const shouldSwitch = opts?.switchTo !== false;
  const reportFailure = opts?.reportFailure ?? shouldSwitch;
  if (reportFailure) {
    sessionRegistry.openError = null;
  }
  const existing = sessionRegistry.sessions[sessionId];
  const alreadyTracked = !!existing;
  if (!existing) {
    const harness = opts?.harness;
    const features = harness?.features ?? advertisedHarness(sessionId, harness?.harnessId)?.features;
    sessionRegistry.addSession(sessionId, workspacePath ?? '', workspaceName, { ...harness, features, restoreDraft: true });
  } else {
    if (existing.features === undefined && opts?.harness?.features !== undefined) {
      existing.features = [...opts.harness.features];
    }
    if (existing.handedOffFrom === undefined && opts?.harness?.handedOffFrom !== undefined) {
      existing.handedOffFrom = opts.harness.handedOffFrom;
    }
  }
  connection.addSubscribedSession(sessionId, workspacePath ?? '');
  if (shouldSwitch) {
    sessionRegistry.switchTo(sessionId, { local: true });
  }

  try {
    const response = await connection.send({ type: 'open_session', workspacePath, sessionId });
    if (!response.success) {
      if (reportFailure) {
        sessionRegistry.openError = response.error ? `Could not reopen session: ${response.error}` : 'Could not reopen session.';
      }
      if (response.error === 'session_archived') {
        connection.removeSubscribedSession(sessionId);
        if (alreadyTracked) {
          sessionRegistry.setRestorable(sessionId, false);
        } else {
          dropSession(sessionId);
        }
        return false;
      }
      if (isSessionNotFoundError(response.error)) {
        dropSession(sessionId);
        return false;
      }
      // A transient failure must not wipe a pre-existing tab. Only tear down
      // state that this attachment created.
      if (!alreadyTracked) {
        dropSession(sessionId);
      }
      return false;
    }

    sessionRegistry.setRestorable(sessionId, true);
    const data = validatedOpenSessionData(response.data);
    const resolvedWorkspace = data.workspacePath ?? workspacePath;
    if (resolvedWorkspace) {
      sessionRegistry.setSessionWorkspace(sessionId, resolvedWorkspace);
      connection.addSubscribedSession(sessionId, resolvedWorkspace);
    }
    if (data.workspace) {
      sessionRegistry.bindSessionWorkspace(sessionId, data.workspace);
    }
    applyOpenSessionData(sessionId, data);
    cancelledNewSessionIds.delete(sessionId);
    if (shouldSwitch) {
      sessionRegistry.selectSession(sessionId);
    }
    attachedSessionIds.add(sessionId);
    return true;
  } catch (error) {
    console.error('[SessionRegistry] Failed to open existing session:', error);
    if (reportFailure) {
      sessionRegistry.openError = error instanceof Error ? `Could not reopen session: ${error.message}` : 'Could not reopen session.';
    }
    if (!alreadyTracked) {
      dropSession(sessionId);
    }
    return false;
  }
}

/** Attach one lifecycle push in the background. Attachments dedupe by real
 * session ID; explicit opens do not use this cache. */
function attachOpenedSessionInBackground(sessionId: string, workspacePath: string): void {
  if (attachedSessionIds.has(sessionId) || lifecycleAttachmentPromises.has(sessionId)) {
    return;
  }
  const opening = openExistingSession(sessionId, workspacePath, { switchTo: false });
  lifecycleAttachmentPromises.set(sessionId, opening);
  void opening.then(
    (attached) => {
      if (lifecycleAttachmentPromises.get(sessionId) !== opening) {
        return;
      }
      lifecycleAttachmentPromises.delete(sessionId);
      if (attached) {
        attachedSessionIds.add(sessionId);
      }
    },
    () => {
      if (lifecycleAttachmentPromises.get(sessionId) === opening) {
        lifecycleAttachmentPromises.delete(sessionId);
      }
    },
  );
}

/** Attach a lifecycle push in the background. It never changes the viewed
 *  session and never reconciles an optimistic placeholder. */
function attachOpenedSession(event: SessionOpenedEvent): void {
  const sessionId = event.sessionId;
  if (sessionId.startsWith('pending-') || cancelledNewSessionIds.has(sessionId)) {
    return;
  }
  const workspace = event.workspace;
  const workspacePath = workspace?.path ?? '';
  const existing = sessionRegistry.sessions[sessionId];
  const { harnessId, harnessLabel, features } = event;
  const handedOffFrom = 'handedOffFrom' in event && isHandoffOrigin(event.handedOffFrom) ? event.handedOffFrom : undefined;
  if (!existing) {
    sessionRegistry.addSession(sessionId, workspacePath, workspace?.name ?? 'Unknown', { restoreDraft: true, harnessId, harnessLabel, features, handedOffFrom });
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
    if (handedOffFrom !== undefined) {
      existing.handedOffFrom = handedOffFrom;
    }
    if (workspacePath && existing.workspacePath !== workspacePath) {
      sessionRegistry.setSessionWorkspace(sessionId, workspacePath);
    }
  }
  if (workspace) {
    sessionRegistry.bindSessionWorkspace(sessionId, workspace);
  }
  connection.addSubscribedSession(sessionId, workspacePath);
  attachOpenedSessionInBackground(sessionId, workspacePath);
}

/** Remove a failed optimistic placeholder without changing a deliberate view.
 * When the placeholder still owns the view, restore the view captured before
 * this request. Missing history intentionally falls back to the dashboard. */
function cleanupFailedNewSession(placeholderId: string, request: PendingNewSessionRequest): void {
  const placeholderWasViewed = sessionRegistry.viewedSessionId === placeholderId;
  const placeholder = sessionRegistry.sessions[placeholderId];
  if (placeholder) {
    if (!request.cancelled && placeholder.draftText) {
      failedOpenDrafts.set(openDraftKey(request.workspacePath, request.harness), placeholder.draftText);
    }
    sessionRegistry.removeSessionQuietly(placeholderId);
  }
  if (!placeholderWasViewed || request.cancelled) {
    return;
  }

  const previousId = request.previousViewedSessionId;
  if (previousId !== null && sessionRegistry.sessions[previousId]) {
    sessionRegistry.switchTo(previousId, { replace: true });
  } else if (request.previousIdle) {
    sessionRegistry.goIdle();
  } else {
    sessionRegistry.goHome({ replace: true });
  }
}

async function reconcileNewSessionResponse(tempId: string, response: PimoteResponse): Promise<PimoteResponse> {
  const request = pendingNewSessionRequests.get(tempId);
  if (!request) {
    return response;
  }
  pendingNewSessionRequests.delete(tempId);
  const placeholder = sessionRegistry.sessions[tempId];

  if (!response.success) {
    if (request.harness && !request.cancelled && sessionRegistry.viewedSessionId === tempId) {
      sessionRegistry.openError = response.error ? `Could not start session: ${response.error}` : 'Could not start session.';
    }
    cleanupFailedNewSession(tempId, request);
    return response;
  }

  const data = validatedOpenSessionData(response.data);
  const realId = data.sessionId;
  if (!realId) {
    cleanupFailedNewSession(tempId, request);
    return response;
  }

  // A closed placeholder owns this request. The server can still finish the
  // open, so close the real session after the response instead of sending a
  // meaningless close_session for pending-*.
  if (request.cancelled) {
    if (data.meta?.durable || data.workspace?.nature === 'agent') {
      return { ...response, success: false, error: 'session_open_cancelled' };
    }
    cancelledNewSessionIds.add(realId);
    if (sessionRegistry.sessions[realId]) {
      removeSessionLocally(realId);
    }
    if (placeholder) {
      sessionRegistry.removeSessionQuietly(tempId);
    }
    connection.send({ type: 'close_session', sessionId: realId }).catch(() => {});
    return { ...response, success: false, error: 'session_open_cancelled' };
  }

  registerCreatedSession(realId, data, request.workspacePath, request.harness);
  const placeholderWasViewed = sessionRegistry.viewedSessionId === tempId;
  if (placeholder) {
    if (placeholder.draftFiles.items.length) {
      sessionRegistry.sessions[realId].draftFiles = placeholder.draftFiles;
    }
    if (placeholder.draftText) {
      const { durable, draftText } = sessionRegistry.sessions[realId];
      const previous = durable && draftText && draftText !== placeholder.draftText ? `${draftText}\n\n` : '';
      sessionRegistry.setDraftText(realId, previous + placeholder.draftText, { notify: false });
    }
    sessionRegistry.removeSessionQuietly(tempId);
  }
  if (placeholderWasViewed) {
    sessionRegistry.switchTo(realId);
    sessionRegistry.selectSession(realId);
  }
  return response;
}

function registerCreatedSession(realId: string, data: ValidatedOpenSessionData, fallbackWorkspacePath: string, harness?: SessionHarness): void {
  bindCreatedSession(realId, data, fallbackWorkspacePath, harness);

  // A lifecycle push can create and attach this real session before the
  // command response. New-session opens carry their empty snapshot in the
  // response; existing lifecycle attachments keep their already replayed data.
  const lifecycleAttachment = lifecycleAttachmentPromises.get(realId);
  const fetchInitialSnapshot = () => {
    if (attachedSessionIds.has(realId) || !sessionRegistry.sessions[realId]) {
      return;
    }
    attachedSessionIds.add(realId);
    void fetchFullSessionData(realId);
  };
  if (data.initialSnapshot?.sessionId === realId) {
    sessionRegistry.handleEvent(data.initialSnapshot);
    connection.recordAppliedInitialSnapshot(realId, data.initialSnapshot);
    attachedSessionIds.add(realId);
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

function bindCreatedSession(realId: string, data: ValidatedOpenSessionData, fallbackWorkspacePath: string, harness?: SessionHarness): void {
  const workspace = data.workspace;
  const workspacePath = data.workspacePath ?? workspace?.path ?? fallbackWorkspacePath;
  const realState = sessionRegistry.sessions[realId];
  if (!realState) {
    sessionRegistry.addSession(realId, workspacePath, workspace?.name ?? workspacePath.split('/').pop() ?? 'Unknown', { ...describeSessionHarness(harness), restoreDraft: true });
  } else if (realState.features === undefined && harness?.features !== undefined) {
    realState.features = [...harness.features];
  }
  if (workspacePath) {
    sessionRegistry.setSessionWorkspace(realId, workspacePath);
  }
  if (workspace) {
    sessionRegistry.bindSessionWorkspace(realId, workspace);
  }
  connection.addSubscribedSession(realId, workspacePath);
  applyOpenSessionData(realId, data);
}

export async function forkSession(sessionId: string, entryId: string, workspacePath: string): Promise<{ sessionId: string; selectedText?: string } | null> {
  const response = await connection.send({ type: 'fork', sessionId, entryId, workspacePath });
  if (!response.success) {
    throw new Error(response.error || 'Could not fork this session.');
  }
  const result = isObject(response.data) ? response.data : undefined;
  if (result && 'cancelled' in result && result.cancelled === true) {
    return null;
  }
  const data = validatedOpenSessionData(response.data);
  if (!data.sessionId || data.sessionId === sessionId) {
    throw new Error('The server did not open a new session.');
  }
  bindCreatedSession(data.sessionId, data, workspacePath);
  attachedSessionIds.add(data.sessionId);
  const selectedText = result && 'selectedText' in result && typeof result.selectedText === 'string' ? result.selectedText : undefined;
  return { sessionId: data.sessionId, selectedText };
}

/** Start a new session and return the server response. Each call owns one
 * placeholder and one continuation, so parallel opens can resolve in any order. */
export async function openNewSession(workspacePath: string, harnessOrOptions?: SessionHarness | OpenNewSessionOptions): Promise<PimoteResponse> {
  sessionRegistry.openError = null;
  const placeholderId = `pending-${crypto.randomUUID()}`;
  const workspaceName = workspacePath.split('/').pop() || 'Unknown';
  const previousViewedSessionId = sessionRegistry.viewedSessionId;
  const previousIdle = sessionRegistry.idle;
  const explicitHarness = isSessionHarnessDescriptor(harnessOrOptions)
    ? harnessOrOptions
    : (harnessOrOptions?.harness ?? (harnessOrOptions?.harnessId ? serverCapabilities.harnessById(harnessOrOptions.harnessId) : undefined));
  const provider = isSessionHarnessDescriptor(harnessOrOptions) ? undefined : harnessOrOptions?.provider;
  const modelId = isSessionHarnessDescriptor(harnessOrOptions) ? undefined : harnessOrOptions?.modelId;
  const explicitHarnessId = isSessionHarnessDescriptor(harnessOrOptions)
    ? harnessOrOptions.default
      ? undefined
      : harnessOrOptions.id
    : harnessOrOptions?.harnessId !== undefined
      ? explicitHarness?.default && !modelId && !provider
        ? undefined
        : harnessOrOptions.harnessId
      : explicitHarness && !explicitHarness.default
        ? explicitHarness.id
        : undefined;
  const selectedHarness = explicitHarness ?? serverCapabilities.defaultHarness;
  sessionRegistry.addSession(placeholderId, workspacePath, workspaceName, describeSessionHarness(selectedHarness));
  const draftKey = openDraftKey(workspacePath, selectedHarness);
  const retryDraft = failedOpenDrafts.get(draftKey);
  if (retryDraft) {
    failedOpenDrafts.delete(draftKey);
    sessionRegistry.setDraftText(placeholderId, retryDraft, { notify: false });
  }
  sessionRegistry.switchTo(placeholderId);
  const request: PendingNewSessionRequest = {
    workspacePath,
    harness: selectedHarness,
    previousViewedSessionId,
    previousIdle,
    cancelled: false,
  };
  pendingNewSessionRequests.set(placeholderId, request);

  try {
    const command: OpenSessionCommand = { type: 'open_session', workspacePath };
    if (explicitHarnessId) {
      command.harnessId = explicitHarnessId;
    }
    if (provider) {
      command.provider = provider;
    }
    if (modelId) {
      command.modelId = modelId;
    }
    const response = await connection.send(command);
    return await reconcileNewSessionResponse(placeholderId, response);
  } catch (error) {
    return reconcileNewSessionResponse(placeholderId, { id: '', success: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Cancel one optimistic open. The wire request cannot be withdrawn, but its
 *  continuation will close the real session if the server later succeeds. */
function cancelNewSession(placeholderId: string): boolean {
  const request = pendingNewSessionRequests.get(placeholderId);
  if (!request) {
    return false;
  }
  request.cancelled = true;
  if (sessionRegistry.sessions[placeholderId]) {
    sessionRegistry.removeSession(placeholderId);
  }
  connection.removeSubscribedSession(placeholderId);
  commandStore.removeSession(placeholderId);
  return true;
}

// A socket drop invalidates lifecycle attachment state. Reconnect restore
// commands rebuild server ownership; a later push must not trust stale cache.
connection.onDisconnect(() => {
  sessionRegistry.prepareSubagentViewsForReconnect();
  attachedSessionIds.clear();
  lifecycleAttachmentPromises.clear();
  cancelledNewSessionIds.clear();
});

// Subscribe to connection events and route to the registry
connection.onEvent((event) => {
  switch (event.type) {
    case 'session_opened': {
      attachOpenedSession(event);
      break;
    }
    case 'session_closed': {
      if (event.reason !== 'archived') {
        clearSessionDraft(event.sessionId);
      }
      removeSessionLocally(event.sessionId, true);
      // The ordered close push is authoritative. A later legitimate session
      // with this identity can now attach normally.
      cancelledNewSessionIds.delete(event.sessionId);
      break;
    }
    case 'session_replaced': {
      const replaced = event;
      const workspace = replaced.workspace;
      const workspaceName = workspace?.name ?? 'Unknown';
      sessionRegistry.replaceSession(replaced.oldSessionId, replaced.newSessionId, workspace?.path ?? '', workspaceName, { passive: true });
      if (workspace) {
        sessionRegistry.bindSessionWorkspace(replaced.newSessionId, workspace);
      }
      const data: Pick<OpenSessionResponseData, 'meta' | 'commands'> = {};
      if (replaced.meta) {
        data.meta = replaced.meta;
      }
      if (replaced.commands) {
        data.commands = replaced.commands;
      }
      applyOpenSessionData(replaced.newSessionId, data);
      connection.removeSubscribedSession(replaced.oldSessionId);
      connection.addSubscribedSession(replaced.newSessionId, workspace?.path ?? '');
      commandStore.removeSession(replaced.oldSessionId);
      void fetchFullSessionData(replaced.newSessionId);
      break;
    }
    case 'session_commands_changed': {
      const commands = event;
      commandStore.setCommands(commands.sessionId, commands.commands);
      break;
    }
    default: {
      // Route all other events with sessionId to the registry
      if ('sessionId' in event) {
        sessionRegistry.handleEvent(event);
      }
      break;
    }
  }
});

// When a restore/open succeeds during the reconnect sync, rebind the session's
// workspace row from the response. Restores (live reclaim, disk reopen) emit no
// session_opened event, so without this a restarted client keeps the hydrated
// workspace-less state and the session chip falls back to the code-nature glyph.
connection.onSessionRestored = (sessionId, data) => {
  if (!sessionRegistry.sessions[sessionId]) {
    if (!connection.subscribedSessions.has(sessionId)) {
      return;
    }
    const workspacePath = data.workspacePath ?? connection.subscribedSessions.get(sessionId) ?? '';
    sessionRegistry.addSession(sessionId, workspacePath, workspacePath.split('/').pop() || 'Unknown', { restoreDraft: true });
  }
  if (data.workspacePath) {
    sessionRegistry.setSessionWorkspace(sessionId, data.workspacePath);
  }
  if (data.workspace) {
    sessionRegistry.bindSessionWorkspace(sessionId, data.workspace);
  }
  applyOpenSessionData(sessionId, data);
  attachedSessionIds.add(sessionId);
};

// When restoring/opening is rejected because the session is gone server-side
// (never persisted, pruned idle slot), delete the orphan locally. This fires
// from the reconnect restore loop where no `openExistingSession` call frame
// owns the cleanup.
connection.onSessionNotFound = (sessionId) => {
  dropSession(sessionId, true);
};

// A non-definitive reconnect failure still leaves this client without a valid
// observer. No client-side detach is sent: cleanup rests on the server's
// same-id takeover eviction (DR-067), which detaches the tab's dead socket's
// observers. This callback removes only the local session entry.
connection.onSessionRestoreFailed = (sessionId) => {
  if (sessionRegistry.viewedSessionId === sessionId) {
    sessionRegistry.openError = 'Could not restore session.';
  }
  dropSession(sessionId, true);
};

// The user's server profile no longer holds this session (another connection
// detached or closed it, or a stale local stray lost the reconcile). Remove
// it locally the same way a definitive not-found does.
connection.onSessionDropped = (sessionId) => {
  dropSession(sessionId, true);
};

// The reconcile adopted a profile session this tab never tracked. Create the
// registry entry BEFORE the open goes out: the server replays session state
// (full_resync) before the open_session response, and handleEvent drops
// events for sessions the registry does not track — a late entry would
// render the session empty forever.
connection.onReconcileAdopt = (sessionId, workspacePath) => {
  if (sessionRegistry.sessions[sessionId]) {
    return;
  }
  sessionRegistry.addSession(sessionId, workspacePath, workspacePath.split('/').pop() || 'Unknown', { restoreDraft: true });
};

connection.onSessionArchived = (sessionId) => {
  sessionRegistry.setRestorable(sessionId, false);
};

// Order and selection ride one event: apply both, then let the selection move
// this connection's view. The connect burst's event decides the landing
// session, so a reconnect lands where the user last was (D8).
connection.onUserSessionFacts = (facts) => {
  sessionRegistry.applyUserSessionFacts(facts);
};

connection.onUserViews = (views) => {
  sessionRegistry.applyUserViews(views);
};

connection.onPendingAdopt = (sessionId, workspacePath, { openDownloads }) => {
  const intent: AppNotificationIntent = { sessionId, workspacePath };
  if (openDownloads) {
    intent.openDownloads = true;
  }
  void routeNotificationIntent(intent);
};

// After restore completes, refresh per-session supplemental data and restore
// the correct viewed session on the server.
connection.onReconnected = () => {
  for (const session of sessionRegistry.activeSessions) {
    if (session.sessionId.startsWith('pending-')) {
      continue;
    }
    // A bash response can be accepted by the server just before the socket
    // drops. Incremental replay intentionally excludes the live delta stream,
    // so reconcile pending executions from the durable session snapshot before
    // allowing the user to submit another command. Never re-dispatch the text.
    if (sessionRegistry.hasPendingBash(session.sessionId)) {
      void fetchFullSessionData(session.sessionId);
    }
  }
  const viewedId = sessionRegistry.viewedSessionId;
  if (viewedId && !viewedId.startsWith('pending-')) {
    sessionRegistry.selectSession(viewedId);
  }
  sessionRegistry.restoreUserViews();
};

// Helper that also makes the session the user's selection
export function switchToSession(sessionId: string): void {
  sessionRegistry.switchTo(sessionId, { local: true });
  sessionRegistry.selectSession(sessionId);
}

/** Abort a session and recover the queues acknowledged by the server into its draft. */
export async function abortSession(sessionId: string): Promise<void> {
  if (!hasSessionFeature(sessionRegistry.getSessionState(sessionId), 'cancel')) {
    return;
  }
  try {
    const response = await sessionRegistry.sendSurfaceCommand(sessionId, { type: 'abort' });
    if (!response.success) {
      console.error('[SessionRegistry] Failed to abort session:', response.error ?? 'unknown error');
    }
  } catch (error) {
    console.error('[SessionRegistry] Failed to send abort:', error);
  }
}

/** Remove a session from the client before its server command settles. */
export function removeSessionOptimistically(sessionId: string): boolean {
  if (!sessionRegistry.sessions[sessionId]) {
    return false;
  }
  clearSessionDraft(sessionId);
  if (cancelNewSession(sessionId)) {
    return true;
  }
  removeSessionLocally(sessionId);
  return true;
}

/** Close a session optimistically, then let the server finish the close. */
export function closeSession(sessionId: string): void {
  if (!removeSessionOptimistically(sessionId)) {
    return;
  }
  // cancelNewSession handled its own continuation and must never detach the
  // temporary placeholder id.
  if (pendingNewSessionRequests.has(sessionId)) {
    return;
  }
  connection.send({ type: 'detach_session', sessionId }).catch(() => {});
}

/** Open another session in the same workspace with the same harness. */
export function newSessionInWorkspace(sessionId: string): Promise<PimoteResponse | undefined> {
  const session = sessionRegistry.sessions[sessionId];
  if (!session?.workspacePath) {
    return Promise.resolve(undefined);
  }
  const harness = session.harnessId
    ? (advertisedHarness(sessionId, session.harnessId) ?? {
        id: session.harnessId,
        label: getHarnessLabel(session),
        features: session.features,
      })
    : undefined;
  return openNewSession(session.workspacePath, harness);
}

/** In-flight replacement per session: a fast double-fire (double-tap on the
 *  control, /new while a placeholder open is unresolved) reuses the running
 *  replacement instead of creating a second fresh session. */
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- replacement deduplication bookkeeping, not reactive UI state
const inFlightReplacements = new Map<string, Promise<PimoteResponse | undefined>>();

/** Start a fresh session in this workspace and drop the old one from the user's
 *  open-session list everywhere: open (attach, view, profile link), then a
 *  user-level detach of the old id. Returns the running replacement on re-entry. */
export async function replaceSessionWithFresh(sessionId: string): Promise<PimoteResponse | undefined> {
  const running = inFlightReplacements.get(sessionId);
  if (running) {
    return running;
  }
  const replacement = (async () => {
    const response = await newSessionInWorkspace(sessionId);
    // Only a successful open may unlink the old id: on failure the user stays
    // in it, and a cancelled open already tore the fresh session down.
    if (response?.success) {
      closeSession(sessionId);
    }
    return response;
  })();
  inFlightReplacements.set(sessionId, replacement);
  try {
    return await replacement;
  } finally {
    inFlightReplacements.delete(sessionId);
  }
}
