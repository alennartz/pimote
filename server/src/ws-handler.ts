import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { firstPrompt } from './conversation-history.js';
import { listWorkspaceConversations } from './session-catalog.js';
import { AGENT_CONVERSATION_FEATURES, isPimoteCommandEnvelope, isTaskResult, isTeamSessionId, MAX_DIFF_QUOTES } from '../../shared/dist/index.js';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import type {
  PimoteCommand,
  PimoteSessionSurfaceCommand,
  TranscriptAttachment,
  ChatCommand,
  ChangeQuoteRef,
  PimoteResponse,
  PimoteEvent,
  FullResyncEvent,
  OpenSessionCommand,
  RestoreMode,
  SessionClosedEvent,
  SessionStateChangedEvent,
  SessionCommandsChangedEvent,
  WorkspaceInfo,
  CommandInfo,
  GetGlobalSettingsResponseData,
  GetIntegrationsResponseData,
  GetTreeResponseData,
  PimoteSurfaceEvent,
  ServerCapabilitiesEvent,
  SubagentBoardPostResponseData,
  SubagentBoardReadResponseData,
  SubagentCommand,
  SubagentOpenViewResponseData,
  SubagentViewSnapshot,
  SubagentViewEvent,
  SubagentViewGenerationEvent,
  SubagentViewClosedEvent,
  SubagentTopologySnapshot,
  UserSessionsChangedEvent,
  ReorderSessionsResponseData,
  SessionInvitationEvent,
  ListSessionInviteesResponseData,
} from '../../shared/dist/index.js';
import type { PimoteSessionManager, ManagedSlot, OpenSessionOptions, SessionResetOutcome, SessionResetShared, SessionObserver, EventSocket } from './session-manager.js';
import type { ConversationOrchestrator, CreationTarget, HarnessSwitchedEvent } from './conversation-orchestrator.js';
import type { ConversationStore } from './conversation-store.js';
import type { HarnessModelCatalog } from './harness-model-catalog.js';
import { SessionAbortError, getSessionCommands, makeSessionSettingsEvent } from './session-surface.js';
import type { SessionSurfaceCommand, SessionSurfaceCommandResult, SessionSurfaceSnapshot } from './session-surface.js';
import { validateTranscriptRequest } from './transcript-request.js';
import { sendFullResync, SessionEventGate } from './session-resync.js';
import type { SnapshotProjection } from './session-resync.js';
import { ClientSocket } from './federation/client-socket.js';
import { fromClient, projectData } from './federation/frames.js';
import { projectSnapshotContent } from './federation/session-content.js';
import { makeSubagentBoardsEvent, respondToSlotUi, sendObserverEvent, sendRawEvent } from './session-slot.js';
import type { Rotation } from './rotation.js';
import type { RotationFacts } from './rotation-facts.js';
import { NATIVE_HARNESS_ID, NATIVE_SESSION_FEATURES } from './session-features.js';
import { dispatchExternalCommand } from './external-session-surface.js';
import type { ExternalSessions, ExternalSlot } from './external-sessions.js';
import { prepareExternalWorkspace } from './external-workspace.js';
import type { ExternalHarness } from '@pimote/sdk/pimote';
import type { QueueLink, ServeQueue } from './federation/queue-link.js';
import type { Topology } from './federation/topology.js';
import type { Gateway } from './federation/gateway.js';
import type { Federation } from './federation/server.js';
import type { Read } from './federation/wire.js';
import { readCatalog } from './federation/catalog.js';
import { ManagerPrivacy } from './federation/manager-privacy.js';
import { peerProfile, peerRotation } from './federation/profile.js';
import type { ThemeCatalog } from './theme-catalog.js';
import type { UpdateChecker } from './update-check.js';
import {
  isSlotClosing,
  makeDownloadSnapshot,
  replaySlotPendingUiRequests,
  requestSlotPanelResync,
  resolveAllSlotPendingUi,
  sendBatchedEvent,
  runSlotLifecycle,
  sendSlotEvent,
} from './session-manager.js';
import { LoginBusyError } from './login-orchestrator.js';
import type { LoginTransport } from './login-orchestrator.js';
import { getMergedPanelCards } from './panel-state.js';
import { resolveSessionAcrossWorkspaces } from './session-records.js';
import type { SessionRecordLocation, SessionRecords } from './session-records.js';
import type { SessionChangeRecorder } from './session-change-history/recorder.js';
import { ChangeHistoryReview } from './session-change-history/review.js';
import { LinearChangeTranscriptReader } from './session-change-history/linear-transcript.js';
import { ChangeTranscriptReader, matchesSessionFile } from './session-change-history/transcript.js';
import { readTimeline } from './session-change-history/timeline.js';
import { checkChangeQuotes } from './session-change-history/quotes.js';
import type { TranscriptSource } from './session-change-history/transcript.js';
import { validateRootSessionId } from './session-change-history/log.js';
import type { ChangeHistory } from './session-change-history/log.js';
import type { RepoIndex } from './repo-index.js';
import { enrichActiveSessionCounts, isValidWorkspaceName } from './workspace-registry.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import { seedAgentWorkspace } from './manager/seed.js';
import type { Conversations } from './conversations/router.js';
import { agentSessionId, isAgentSessionId } from './agents/id.js';
import type { AgentChat } from './agents/runtime.js';
import { AgentObserver } from './agents/observer.js';
import { agentProjection } from './agents/projection.js';
import { boardEvents, boardMeta, BoardView } from './conversations/board-view.js';
import { createCodeWorkspace } from './workspace-create.js';
import type { WorkspaceListingService } from './workspace-listing.js';
import type { TaskWorkspaces } from './task-workspaces.js';
import { taskHistoryWorkspace, withWorkspaceOpen } from './task-sessions.js';
import type { UserProfiles } from './user-profiles.js';
import { uiTheme } from './theme-preferences.js';
import type { ThemePreferences } from './theme-preferences.js';
import type { AppService } from './apps/index.js';
import { classifyWorkspace, nodeWorkspaceFs } from './workspace-model/index.js';
import { summarizeWorkspaceActivity } from './workspace-live-activity.js';
import type { WorkspaceLiveSession } from './workspace-live-activity.js';
import type { StaticHostStore } from './static-host/store.js';
import { findExternalPiProcesses, killExternalPiProcesses } from './takeover.js';
import type { PushNotificationService } from './push-notification.js';
import type { FileSessionMetadataStore } from './session-metadata.js';
import { archiveSessionRecord, assertArchiveAllowed } from './session-archive.js';
import { makeSessionMeta } from './session-usage.js';
import { listInstructionVariants, readEditableFile, writeEditableFile } from './file-edit.js';
import type { BindCallArgs, EndCallArgs, VoiceOrchestrator } from './voice-orchestrator.js';
import { CallBindError } from './voice-orchestrator.js';
import type { ConfigRuntime } from './config-runtime.js';
import { browserCapability, browserNamespace, browserSessionName, listBrowsers } from './browser/runtime.js';
import { subagentViewErrorCode } from './subagent-host.js';
import type { SubagentViewChange, SubagentViewObserver } from './subagent-host.js';
import type { SessionSurfaceCallerContext } from './session-surface.js';
import { createExternalRecapAccess, createRecapAccess } from './session-recap.js';
import { MAX_CHAT_CONTROL_FRAME_BYTES, MAX_PROMPT_FRAME_BYTES, promptInputBytes } from './session-prompt-admission.js';
import { serializeTreeResponse } from './session-tree.js';
export { mapTreeNodes, serializeTreeResponse } from './session-tree.js';

const EMPTY_TOPOLOGY: SubagentTopologySnapshot = { sequence: 0, ready: false, nodes: [] };

function isChatCommand(command: PimoteCommand): command is ChatCommand {
  return (
    command.type === 'submit_chat_message' ||
    command.type === 'recall_chat_message' ||
    command.type === 'set_chat_hold' ||
    command.type === 'set_chat_typing' ||
    command.type === 'run_chat_now'
  );
}

function isSubagentCommand(command: PimoteCommand): command is SubagentCommand {
  return command.type.startsWith('subagent_');
}

type ChangeHistoryCommand = Extract<
  PimoteCommand,
  {
    type:
      | 'list_change_histories'
      | 'get_change_history_preview'
      | 'get_change_history'
      | 'compare_change_history'
      | 'get_change_patch'
      | 'get_change_transcript'
      | 'check_change_quotes';
  }
>;

function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPointId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validInitialComparison(value: unknown): boolean {
  return (
    isRecord(value) && Object.keys(value).every((key) => key === 'repoIds') && (!('repoIds' in value) || (Array.isArray(value.repoIds) && value.repoIds.every(isNonemptyString)))
  );
}

function validHistoryRevision(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    'through' in value &&
    isPointId(value.through) &&
    'digest' in value &&
    typeof value.digest === 'string' &&
    /^[0-9a-f]{64}$/.test(value.digest)
  );
}

function validChangeQuote(quote: unknown): quote is ChangeQuoteRef {
  return (
    isRecord(quote) &&
    Object.keys(quote).length === 6 &&
    'historyId' in quote &&
    isNonemptyString(quote.historyId) &&
    'revision' in quote &&
    validHistoryRevision(quote.revision) &&
    'from' in quote &&
    isPointId(quote.from) &&
    'to' in quote &&
    isPointId(quote.to) &&
    'repoId' in quote &&
    isNonemptyString(quote.repoId) &&
    'fileKey' in quote &&
    isNonemptyString(quote.fileKey)
  );
}

function liveTranscriptSource(slot: ManagedSlot): TranscriptSource {
  const manager = slot.session.sessionManager;
  return {
    rootSessionFile: slot.session.sessionFile,
    liveLeafId: manager.getLeafId(),
    liveBranchIds: manager.getBranch().map((entry) => entry.id),
    liveChildBranchIds: (anchor) => (anchor.sessionFile ? slot.subagentHost?.readViewBranch(anchor.childPath, anchor.sessionId, anchor.sessionFile) : undefined),
  };
}

function validChangeHistoryCommand(command: ChangeHistoryCommand): boolean {
  if (!isNonemptyString(command.sessionId)) {
    return false;
  }
  const common = ['type', 'id', 'sessionId'];
  let allowed: Array<string>;
  switch (command.type) {
    case 'get_change_history_preview':
    case 'list_change_histories':
      allowed = [...common, 'childSessionId'];
      if (command.type === 'get_change_history_preview') {
        allowed.push('details');
        if (command.details !== undefined && typeof command.details !== 'boolean') {
          return false;
        }
      }
      if (command.childSessionId !== undefined && !isNonemptyString(command.childSessionId)) {
        return false;
      }
      break;
    case 'get_change_history':
      allowed = [...common, 'historyId', 'known', 'initialComparison'];
      if (
        !isNonemptyString(command.historyId) ||
        (command.known !== undefined && !validHistoryRevision(command.known)) ||
        (command.initialComparison !== undefined && (command.known !== undefined || !validInitialComparison(command.initialComparison)))
      ) {
        return false;
      }
      break;
    case 'compare_change_history':
      allowed = [...common, 'historyId', 'from', 'to', 'repoIds'];
      if (
        !isNonemptyString(command.historyId) ||
        !isPointId(command.from) ||
        !isPointId(command.to) ||
        !Array.isArray(command.repoIds) ||
        !command.repoIds.every(isNonemptyString)
      ) {
        return false;
      }
      break;
    case 'get_change_patch':
      allowed = [...common, 'historyId', 'from', 'to', 'repoId', 'fileKey'];
      if (!isNonemptyString(command.historyId) || !isPointId(command.from) || !isPointId(command.to) || !isNonemptyString(command.repoId) || !isNonemptyString(command.fileKey)) {
        return false;
      }
      break;
    case 'check_change_quotes':
      allowed = [...common, 'quotes'];
      if (!Array.isArray(command.quotes) || command.quotes.length > MAX_DIFF_QUOTES || !command.quotes.every(validChangeQuote)) {
        return false;
      }
      break;
    case 'get_change_transcript':
      allowed = [...common, 'historyId', 'pointId'];
      if (!isNonemptyString(command.historyId) || !isPointId(command.pointId)) {
        return false;
      }
      break;
  }
  return Object.keys(command).every((key) => allowed.includes(key));
}

function isRecord(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTreeNode(value: unknown): value is GetTreeResponseData['tree'][number] {
  const pending: Array<unknown> = [value];
  while (pending.length > 0) {
    const candidate = pending.pop();
    if (
      !isRecord(candidate) ||
      !('id' in candidate) ||
      typeof candidate.id !== 'string' ||
      !('type' in candidate) ||
      typeof candidate.type !== 'string' ||
      !('preview' in candidate) ||
      typeof candidate.preview !== 'string' ||
      !('timestamp' in candidate) ||
      typeof candidate.timestamp !== 'string' ||
      !('children' in candidate) ||
      !Array.isArray(candidate.children)
    ) {
      return false;
    }
    for (const child of candidate.children) {
      pending.push(child);
    }
  }
  return true;
}

function isGetTreeResponseData(value: unknown): value is GetTreeResponseData {
  return (
    isRecord(value) &&
    'tree' in value &&
    Array.isArray(value.tree) &&
    value.tree.every(isTreeNode) &&
    'currentLeafId' in value &&
    (value.currentLeafId === null || typeof value.currentLeafId === 'string')
  );
}

function isCancelledResult(value: unknown): boolean {
  return isRecord(value) && 'cancelled' in value && value.cancelled === true;
}

function isPimoteSurfaceEvent(value: unknown): value is PimoteSurfaceEvent {
  return isRecord(value) && 'type' in value && typeof value.type === 'string' && 'sessionId' in value && typeof value.sessionId === 'string';
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isOptionalStringArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === 'string'));
}

interface SessionSurfaceEnvelope {
  type: string;
  id?: string;
  sessionId?: string;
}

function isAddressedSessionSurfaceCommand(value: SessionSurfaceEnvelope): value is PimoteSessionSurfaceCommand & { sessionId: string } {
  if (!isPimoteCommandEnvelope(value) || typeof value.sessionId !== 'string') {
    return false;
  }
  switch (value.type) {
    case 'prompt':
      return (
        typeof value.message === 'string' &&
        isOptionalStringArray(value.images) &&
        (value.streamingBehavior === undefined || value.streamingBehavior === 'streaming' || value.streamingBehavior === 'blocking') &&
        isOptionalString(value.clientMessageId)
      );
    case 'steer':
      return typeof value.message === 'string' && isOptionalStringArray(value.images);
    case 'follow_up':
      return typeof value.message === 'string' && isOptionalStringArray('images' in value ? value.images : undefined);
    case 'submit_chat_message':
      return (
        typeof value.message === 'string' &&
        (value.delivery === 'steer' || value.delivery === 'followUp' || value.delivery === 'nextTurn') &&
        isOptionalString(value.archiveAfterReplyRevision) &&
        isOptionalStringArray(value.images) &&
        isOptionalString(value.clientMessageId)
      );
    case 'request_recap':
      return value.anchorId === null || isNonemptyString(value.anchorId);
    case 'mark_caught_up':
      return isNonemptyString(value.throughId);
    case 'get_recap_anchor':
      return true;
    case 'recall_chat_message':
      return typeof value.submissionId === 'string';
    case 'set_chat_hold':
      return typeof value.held === 'boolean';
    case 'set_chat_typing':
      return typeof value.typing === 'boolean';
    case 'run_chat_now':
    case 'abort':
    case 'abort_bash':
    case 'cycle_model':
    case 'cycle_thinking_level':
    case 'get_state':
    case 'get_messages':
    case 'get_session_stats':
    case 'get_session_meta':
    case 'get_commands':
    case 'get_tree':
      return true;
    case 'get_available_models':
      return value.catalog === undefined || value.catalog === 'snapshot' || value.catalog === 'refresh';
    case 'dequeue_steering':
      return isOptionalString(value.message);
    case 'bash':
      return typeof value.command === 'string' && isOptionalBoolean(value.excludeFromContext);
    case 'set_model':
      return typeof value.provider === 'string' && typeof value.modelId === 'string';
    case 'set_thinking_level':
      return typeof value.level === 'string';
    case 'compact':
      return isOptionalString(value.customInstructions);
    case 'set_auto_compaction':
      return typeof value.enabled === 'boolean';
    case 'complete_args':
      return typeof value.commandName === 'string' && typeof value.prefix === 'string';
    case 'complete_file_refs':
      return typeof value.prefix === 'string';
    case 'navigate_tree':
      return (
        typeof value.targetId === 'string' &&
        isOptionalBoolean(value.summarize) &&
        isOptionalString(value.customInstructions) &&
        isOptionalBoolean(value.replaceInstructions) &&
        isOptionalString(value.label)
      );
    case 'set_tree_label':
      return typeof value.entryId === 'string' && isOptionalString(value.label);
    case 'set_session_name':
      return typeof value.name === 'string';
    default:
      return false;
  }
}

export interface WsSessionManager {
  agentActivity?: PimoteSessionManager['agentActivity'];
  agentFolder?: PimoteSessionManager['agentFolder'];
  resolveAgentFolder?: PimoteSessionManager['resolveAgentFolder'];
  openAgent?: PimoteSessionManager['openAgent'];
  getAgent?: PimoteSessionManager['getAgent'];
  canArchive?: PimoteSessionManager['canArchive'];
  applySessionReset: PimoteSessionManager['applySessionReset'];
  attachObserver: PimoteSessionManager['attachObserver'];
  closeSession: PimoteSessionManager['closeSession'];
  detachObserver: PimoteSessionManager['detachObserver'];
  getAllSessions: PimoteSessionManager['getAllSessions'];
  getModelRuntime?: PimoteSessionManager['getModelRuntime'];
  getLastKnownGitBranch: PimoteSessionManager['getLastKnownGitBranch'];
  getLastKnownGitScope?: PimoteSessionManager['getLastKnownGitScope'];
  getLoginOrchestrator: () => {
    isBusy: ReturnType<PimoteSessionManager['getLoginOrchestrator']>['isBusy'];
    listProviders: ReturnType<PimoteSessionManager['getLoginOrchestrator']>['listProviders'];
    logout: ReturnType<PimoteSessionManager['getLoginOrchestrator']>['logout'];
    runLogin: ReturnType<PimoteSessionManager['getLoginOrchestrator']>['runLogin'];
  };
  getSession: PimoteSessionManager['getSession'];
  getSlot: PimoteSessionManager['getSlot'];
  openSession: PimoteSessionManager['openSession'];
  forkSession: PimoteSessionManager['forkSession'];
  rebuildSessionState: PimoteSessionManager['rebuildSessionState'];
  reKeySession: PimoteSessionManager['reKeySession'];
  withSessionOperation: PimoteSessionManager['withSessionOperation'];
  onSlotEvicted?: PimoteSessionManager['onSlotEvicted'];
}

export interface WsSessionRecords {
  deleteSession: SessionRecords['deleteSession'];
  listSessionRecords: SessionRecords['listSessionRecords'];
  renameSession: SessionRecords['renameSession'];
  resolveSessionPath: SessionRecords['resolveSessionPath'];
}

export interface WsSessionMetadataStore {
  delete: FileSessionMetadataStore['delete'];
  getArchivedLookup: FileSessionMetadataStore['getArchivedLookup'];
  isArchived: FileSessionMetadataStore['isArchived'];
  setArchived: FileSessionMetadataStore['setArchived'];
}

export interface WsWorkspaceRegistry {
  addMember: WorkspaceRegistry['addMember'];
  createHub: WorkspaceRegistry['createHub'];
  disbandHub: WorkspaceRegistry['disbandHub'];
  list: WorkspaceRegistry['list'];
  listLazy: WorkspaceRegistry['listLazy'];
  removeMember: WorkspaceRegistry['removeMember'];
  requestStatusRefresh: WorkspaceRegistry['requestStatusRefresh'];
  update: WorkspaceRegistry['update'];
}

export interface WsRepoIndex {
  invalidateListing: RepoIndex['invalidateListing'];
  listLazy: RepoIndex['listLazy'];
  requestStatusRefresh: RepoIndex['requestStatusRefresh'];
  roots: RepoIndex['roots'];
  listWorkspaceParents: RepoIndex['listWorkspaceParents'];
  resolveWorkspaceParent: RepoIndex['resolveWorkspaceParent'];
  runOpenHooks: RepoIndex['runOpenHooks'];
}

export interface WsVoiceOrchestrator {
  interpreters?: VoiceOrchestrator['interpreters'];
  bindCall: VoiceOrchestrator['bindCall'];
  callHolder: VoiceOrchestrator['callHolder'];
  endCall: VoiceOrchestrator['endCall'];
}

export interface WsServerDependencies {
  conversations?: Conversations;
  getExternalHarnesses?: () => ReadonlyArray<ExternalHarness>;
  externalSessionsDirectory?: string;
  externalReportStore?: StaticHostStore;
  harnessModelCatalog?: HarnessModelCatalog;
  conversationStore?: ConversationStore;
  onModelsCatalogChanged?: () => void;
  topology?: Topology;
  workQueue?: { serve: ServeQueue; connect: (link: QueueLink) => void };
  rotation?: Pick<Rotation, 'snapshot' | 'action' | 'messageSent'> & Partial<Pick<Rotation, 'assertManualArchive' | 'canExpireDraft' | 'dispatch' | 'startHandoff' | 'unpark'>>;
  rotationFacts?: RotationFacts;
  onArchiveAfterReply?: (by: string, sessionId: string, workspacePath: string) => Promise<void>;
  onSessionDeleted?: (id: string) => void;
  refreshRotation?: (id: string, path: string) => void;
  taskWorkspaces?: Pick<TaskWorkspaces, 'request' | 'paths' | 'getByPath' | 'beginOpen' | 'verify'> & Partial<Pick<TaskWorkspaces, 'decorate' | 'primaryFor'>>;
  manifest?: () => Promise<GetGlobalSettingsResponseData>;
  reloadPimoteExtensions?: () => Promise<void>;
  notifySessionArchived?: (transcriptPath: string) => void;
  changeHistoryRecorder?: SessionChangeRecorder;
  configRuntime?: ConfigRuntime;
  capabilities?: () => ServerCapabilitiesEvent;
  themeCatalog?: Pick<ThemeCatalog, 'snapshot' | 'onChange' | 'setDefaultTheme'>;
  appService?: AppService;
  getAppService?: () => AppService | undefined;
  getVoiceOrchestrator?: () => VoiceOrchestrator | undefined;
  getUpdateChecker?: () => UpdateChecker | undefined;
}

/** True when the forwarded input's first token is the retired `/new`
 *  command: such input never dispatches to pi. */
function isForwardedNew(message: string): boolean {
  return message.trim().split(/\s+/)[0] === '/new';
}

/** The synthetic workspace row for a session cwd the registry does not list:
 *  classified on the fly with plain defaults.
 *  Pure construction from explicit inputs — the cwd is never listed or
 *  curated merely because a session was opened there. */
async function buildFallbackWorkspace(workspacePath: string): Promise<WorkspaceInfo> {
  return {
    path: workspacePath,
    name: basename(workspacePath),
    ...(await classifyWorkspace(nodeWorkspaceFs, workspacePath)),
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeSessionCount: 0,
    externalProcessCount: 0,
  };
}

async function resolveWorkspaceInfoForSession(
  workspacePath: string,
  sessionManager: WsSessionManager,
  workspaceRegistry: WsWorkspaceRegistry | undefined,
  taskWorkspaces?: Pick<TaskWorkspaces, 'getByPath'> & Partial<Pick<TaskWorkspaces, 'decorate'>>,
  fallbackOnError = false,
): Promise<WorkspaceInfo> {
  const task = taskWorkspaces?.getByPath(workspacePath);
  if (task) {
    const workspace = taskHistoryWorkspace(task);
    if (workspace.kind === 'unavailable') {
      throw new Error('Task workspace is archived');
    }
    enrichActiveSessionCounts([workspace.value], sessionManager.getAllSessions());
    return workspace.value;
  }
  const listed = workspaceRegistry ? (await workspaceRegistry.listLazy()).find((workspace) => workspace.path === workspacePath) : undefined;
  let workspace: WorkspaceInfo;
  if (listed) {
    workspace = listed;
  } else {
    try {
      workspace = await buildFallbackWorkspace(workspacePath);
    } catch (error) {
      if (!fallbackOnError) {
        throw error;
      }
      workspace = {
        path: workspacePath,
        name: basename(workspacePath),
        nature: 'code',
        shortcutCount: 0,
        favorite: false,
        archived: false,
        tags: [],
        missing: false,
        activeSessionCount: 0,
        externalProcessCount: 0,
      };
    }
  }
  if (listed && workspaceRegistry) {
    void workspaceRegistry.requestStatusRefresh([workspace]).catch(() => {});
  }
  taskWorkspaces?.decorate?.([workspace]);
  enrichActiveSessionCounts([workspace], [...sessionManager.getAllSessions(), ...(sessionManager.agentActivity?.listLiveSessions() ?? [])]);
  return workspace;
}

/** The canonical workspace key containing an edited file — workspace rows are keyed
 *  by canonical path, and a file path is not a workspace key. Falls back to the
 *  lexical containing directory when canonicalization fails. */
async function resolveContainingWorkspace(filePath: string): Promise<string> {
  const workspace = dirname(filePath);
  try {
    return await nodeWorkspaceFs.realpath(workspace);
  } catch {
    return workspace;
  }
}

/** Client ID → WsHandler lookup for targeted cross-client notifications. */
export type ClientRegistry = Map<string, WsHandler>;

/**
 * Register `handler` as the live connection for `clientId`, evicting the
 * previous owner of that id (stale-connection takeover on same-tab reconnect).
 *
 * Ordering invariant: the registry is repointed BEFORE the stale handler is
 * cleaned up and closed, so its close handler skips its own cleanup (the
 * registry no longer names it) and cannot orphan the sessions the replacement
 * now owns. Pending UI responses survive on the ManagedSlot for replay when
 * the replacement's reconnect commands reclaim sessions via claimSession().
 */
export function takeOverClientSlot(clientRegistry: ClientRegistry, clientId: string, handler: WsHandler): void {
  const existing = clientRegistry.get(clientId);
  clientRegistry.set(clientId, handler);
  if (existing) {
    console.log(`[pimote] WebSocket client takeover closing previous connection (clientId=${clientId})`);
    existing.cleanup();
    existing.closeWebSocket();
  }
}

/** Close one live session for every observer and resolve its pending UI. */
export async function closeSessionForObservers(
  sessionManager: Pick<PimoteSessionManager, 'closeSession'>,
  clientRegistry: ClientRegistry,
  sessionId: string,
  slot: ManagedSlot,
  reason?: SessionClosedEvent['reason'],
): Promise<void> {
  await runSlotLifecycle(slot, 'close', async () => {
    const observerClientIds = slot.observers ? [...slot.observers.keys()] : [];
    for (const clientId of observerClientIds) {
      clientRegistry.get(clientId)?.sendSessionClosedEvent(sessionId, reason);
    }
    for (const handler of clientRegistry.values()) {
      if (typeof handler.forgetClosedSlot === 'function') {
        handler.forgetClosedSlot(slot);
      }
    }
    if (slot.sessionState) {
      resolveAllSlotPendingUi(slot);
    }
    await sessionManager.closeSession(sessionId);
  });
}

interface CommandId {
  value: string;
  type: PimoteCommand['type'];
}

interface OpenSessionResponsePayload {
  sessionId: string;
  workspacePath: string;
  workspace: WorkspaceInfo;
  meta?: ReturnType<typeof makeSessionMeta>;
  commands?: Array<CommandInfo>;
  initialSnapshot?: FullResyncEvent;
}

export class WsHandler {
  private subscribedSessions = new Set<string>();
  private windowedSessions = new Set<string>();
  private readonly agentObservers = new Map<string, AgentObserver>();
  private readonly boardObservers = new Map<string, () => void>();
  private fdWarningEmitted = false;
  private viewedSessionId: string | null = null;
  /** Pending login prompt/select inputs keyed by requestId (mirrors pendingUiResponses). */
  private pendingLoginInputs = new Map<string, { resolve: (v: string) => void; reject: (e: unknown) => void }>();
  /** AbortController for the in-flight login flow this connection initiated, if any. */
  private loginAbort: AbortController | null = null;
  private readonly workspaceConnectionId = randomUUID();
  private readonly gateway?: Gateway;
  private readonly client?: ClientSocket;
  private readonly ws: EventSocket & { close(): void };
  private readonly peer: boolean;
  private readonly hiddenManager?: ManagerPrivacy;
  private readonly browserKey = randomUUID();
  /** This connection's child-view observer per root. Socket death detaches every one of them. */
  private readonly viewObservers = new Map<ManagedSlot, SubagentViewObserver>();
  private readonly stepWatches = new Map<string, { slot: ManagedSlot; id: string; controller: AbortController }>();
  /** Open child-view path keys tracked per root slot so empty observers are pruned. */
  private readonly openViewPaths = new Map<ManagedSlot, Set<string>>();
  /** Slots with a `/reload` waiting for their next idle boundary. */
  private readonly deferredReloads = new Set<ManagedSlot>();
  private readonly changeHistoryReview: ChangeHistoryReview | undefined;
  private readonly projectSnapshot?: SnapshotProjection;
  readonly clientId: string;

  private get conversations() {
    return this.peer ? undefined : this.globalSettings?.conversations;
  }

  constructor(
    private readonly managerRoot: string,
    private readonly sessionManager: WsSessionManager,
    private readonly sessionRecords: WsSessionRecords,
    private readonly socket: EventSocket & { close(): void },
    private readonly pushNotificationService: PushNotificationService,
    private readonly sessionMetadataStore: WsSessionMetadataStore,
    clientId: string,
    private readonly clientRegistry: ClientRegistry,
    private readonly voiceOrchestrator?: WsVoiceOrchestrator,
    private readonly repoIndex?: WsRepoIndex,
    private readonly workspaceRegistry?: WsWorkspaceRegistry,
    private readonly workspaceListing?: WorkspaceListingService,
    private readonly reloadPimoteExtensions?: () => Promise<void>,
    private readonly globalSettings?: WsServerDependencies,
    private readonly userProfiles?: UserProfiles,
    /** Honor-system connection identity resolved from the `?user=` query param at socket open. */
    private readonly user: string = 'default',
    private readonly themePreferences?: ThemePreferences,
    private readonly appService?: AppService,
    private readonly acceptsSessionInvites = false,
    federationRole?: { shareManager: boolean } | Federation,
    localId?: string,
    private readonly externalSessions?: ExternalSessions,
    private readonly conversationOrchestrator?: ConversationOrchestrator,
  ) {
    this.clientId = clientId;
    const peer = federationRole && !('gateway' in federationRole) ? federationRole : undefined;
    this.peer = !!peer;
    this.client = localId && !this.peer ? new ClientSocket(socket, localId) : undefined;
    this.ws = this.client ?? socket;
    if (peer && !peer.shareManager) {
      this.hiddenManager = new ManagerPrivacy(managerRoot, (id) =>
        id === agentSessionId(managerRoot)
          ? managerRoot
          : (sessionManager.getAgent?.(id)?.folder ?? externalSessions?.getSummary(id)?.cwd ?? sessionManager.getSession(id)?.workspacePath),
      );
    }
    if (federationRole && 'gateway' in federationRole) {
      this.gateway = federationRole.gateway(this.ws, clientId, user, acceptsSessionInvites, this, () => userProfiles?.autoAdvance(user) ?? true);
    }
    const origin = this.client ?? (this.peer && globalSettings?.topology?.id);
    if (origin) {
      this.projectSnapshot = (snapshot) => projectSnapshotContent(origin, snapshot);
    }
    this.changeHistoryReview = globalSettings?.changeHistoryRecorder ? new ChangeHistoryReview(globalSettings.changeHistoryRecorder) : undefined;
    // Open-time pin initialization, nonblocking: a workspace command arriving
    // before it completes awaits the pending pin. A start failure (including a
    // service that fails synchronously) is contained here — no unhandled
    // rejection — and retried through the next workspace command's error path.
    if (this.workspaceListing && this.repoIndex && this.workspaceRegistry) {
      // Open-time pin initialization, nonblocking. The listing service owns
      // the connection's pin (one business operation, one layer): early
      // workspace commands await its pending pin, omitted-token queries reuse
      // it, and `repin` replaces it. A start failure is contained here — no
      // unhandled rejection — and retried by the next workspace command.
      try {
        void this.workspaceListing.pin(this.workspaceConnectionId).catch(() => {});
      } catch {
        // No pending pin: the next workspace command retries initialization.
      }
    }
  }

  private resolveAppService(): AppService | undefined {
    const service = this.globalSettings?.getAppService?.() ?? this.appService;
    return service?.isEnabled() === false ? undefined : service;
  }

  private resolveVoiceOrchestrator(): WsVoiceOrchestrator | undefined {
    return this.globalSettings?.getVoiceOrchestrator?.() ?? this.voiceOrchestrator;
  }

  getViewedSessionId(): string | null {
    return this.viewedSessionId;
  }

  async readContribution(read: Read, projectedUser?: string) {
    if (projectedUser !== undefined || read.type === 'get_rotation') {
      this.assertCurrentConnection();
    }
    if (projectedUser !== undefined && (!this.peer || this.user !== projectedUser)) {
      throw new Error('Peer observer unavailable');
    }
    if (read.type === 'get_rotation') {
      const rotation = this.globalSettings?.rotation;
      if (!rotation) {
        throw new Error('The work queue is unavailable');
      }
      const snapshot = await rotation.snapshot(this.user);
      const contribution = this.peer ? peerRotation(snapshot) : snapshot;
      return this.hiddenManager ? this.hiddenManager.rotation(contribution) : contribution;
    }
    const { workspaceListing, repoIndex } = this.requireWorkspaceDeps();
    if (read.type === 'list_workspace_parents') {
      return { paths: await repoIndex.listWorkspaceParents() };
    }
    if (read.type === 'list_repos') {
      const repos = await repoIndex.listLazy();
      void repoIndex.requestStatusRefresh(repos.map((repo) => repo.path)).catch(() => {});
      return { repos };
    }
    if (!workspaceListing) {
      throw new Error('Workspace listing is unavailable');
    }
    return readCatalog(workspaceListing, this.workspaceConnectionId, repoIndex.roots, this.hiddenManager ? '' : this.managerRoot, read, this.user, this.hiddenManager?.listed);
  }

  async viewSession(command: Extract<PimoteCommand, { type: 'view_session' }>) {
    this.viewedSessionId = command.sessionId;
    const external = this.externalSessions?.getLive(command.sessionId);
    if (external?.isAttached(this)) {
      external.markViewed();
    }
    const agent = this.sessionManager.agentActivity?.get(command.sessionId);
    if (agent) {
      agent.sessionState.needsAttention = false;
    }
    const viewedSlot = this.sessionManager.getSession(command.sessionId);
    if (viewedSlot) {
      viewedSlot.sessionState.needsAttention = false;
      // Always send current panel state so the client syncs after switching sessions
      this.sendEvent({ type: 'panel_update', sessionId: command.sessionId, cards: getMergedPanelCards(viewedSlot.sessionState.panelState) });
      this.sendSilentDownloadSnapshot(viewedSlot);
    }
    await this.selectSessionForUser(command.sessionId, command.workspacePath, command.automatic === true);
  }

  async handleMessage(raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.sendResponse('unknown', false, undefined, 'Invalid JSON');
      return;
    }

    if (!isPimoteCommandEnvelope(parsed)) {
      if (isRecord(parsed) && 'type' in parsed && typeof parsed.type === 'string') {
        const id = 'id' in parsed && typeof parsed.id === 'string' ? parsed.id : 'unknown';
        this.sendResponse(id, false, undefined, parsed.type === 'task_workspace' ? 'Invalid task workspace request' : `Unknown command type: ${parsed.type}`);
      } else {
        this.sendResponse('unknown', false, undefined, 'Invalid command');
      }
      return;
    }

    const id: CommandId = { type: parsed.type, value: parsed.id ?? 'unknown' };
    // Gateway and native commands share validation and size limits.
    if (parsed.type === 'rotation_action' && Buffer.byteLength(raw) > 64 * 1024) {
      this.sendResponse(id, false, undefined, 'Rotation action is too large');
      return;
    }

    try {
      const command = this.client ? fromClient(this.client.localId, parsed, !!this.gateway) : parsed;
      this.hiddenManager?.assertCommand(command);
      if (this.peer && command.type === 'rotation_action' && 'sessionId' in command.action && isTeamSessionId(command.action.sessionId)) {
        throw new Error('Team boards are local to their server');
      }
      const pending = this.gateway?.command(command);
      if (pending) {
        const { success, data, error } = await pending;
        this.sendResponse(id, success, data, error);
        return;
      }
      if ('sessionIds' in command && command.sessionIds.some((id) => isAgentSessionId(id) || isTeamSessionId(id))) {
        throw new Error(`${command.type} is not supported for pinned Agent conversations or Team boards`);
      }
      if (
        command.sessionId &&
        isTeamSessionId(command.sessionId) &&
        (this.peer ||
          ![
            'open_session',
            'close_session',
            'detach_session',
            'view_session',
            'get_transcript_window',
            'get_entry_content',
            'get_state',
            'get_messages',
            'get_session_meta',
            'get_commands',
            'prompt',
            'submit_chat_message',
          ].includes(command.type))
      ) {
        throw new Error(`${command.type} is not supported for Team boards`);
      }
      if (
        command.sessionId &&
        isAgentSessionId(command.sessionId) &&
        [
          'archive_session',
          'delete_session',
          'rename_session',
          'invite_to_session',
          'list_session_invitees',
          'call_bind',
          'expire_draft',
          'handoff',
          'switch_harness',
          'fork_conversation',
        ].includes(command.type)
      ) {
        throw new Error(`${command.type} is not supported for pinned Agent conversations`);
      }
      if (isSubagentCommand(command)) {
        const promptWireBytes =
          command.type === 'subagent_submit_chat_message' || command.type === 'subagent_prompt' || command.type === 'subagent_steer' || command.type === 'subagent_follow_up'
            ? Buffer.byteLength(raw)
            : undefined;
        if (promptWireBytes !== undefined && promptWireBytes > MAX_PROMPT_FRAME_BYTES) {
          throw new Error('Prompt command is too large');
        }
        await this.handleSubagentCommand(command, id, promptWireBytes);
        return;
      }
      switch (command.type) {
        case 'conversation_directory':
        case 'save_team':
        case 'save_agent_affinity': {
          const conversations = this.conversations;
          if (!conversations) {
            throw new Error('Conversations unavailable');
          }
          if (command.type === 'conversation_directory') {
            if (command.conversationId !== undefined && typeof command.conversationId !== 'string') {
              throw new Error('Invalid conversation');
            }
            this.sendResponse(id, true, await conversations.list(this.user, command.conversationId));
          } else if (command.type === 'save_team') {
            const prior = command.teamId ? conversations.teamFor(command.teamId, this.user) : undefined;
            const team = await conversations.directory.saveTeam(this.user, command);
            for (const member of prior?.members ?? []) {
              if (member.kind === 'human' && !team.members.some((m) => m.kind === 'human' && m.id === member.id)) {
                await WsHandler.closeForUser(this.sessionManager, this.clientRegistry, this.userProfiles, member.id, team.id);
              }
            }
            conversations.changed();
            this.sendResponse(id, true, team);
          } else {
            await conversations.directory.saveAgentAffinity(command.agentId, command.workspaces);
            conversations.changed();
            this.sendResponse(id, true);
          }
          break;
        }
        case 'list_change_histories':
        case 'get_change_history_preview':
        case 'get_change_history':
        case 'compare_change_history':
        case 'get_change_patch':
        case 'check_change_quotes':
        case 'get_change_transcript': {
          try {
            if (!validChangeHistoryCommand(command)) {
              throw new Error('Invalid request');
            }
            await this.sendChangeHistoryResponse(command, id);
          } catch {
            this.sendResponse(id, false, undefined, 'Invalid or unavailable change history request');
          }
          break;
        }
        // Server-level commands
        case 'task_workspace': {
          this.assertCurrentConnection();
          const tasks = this.globalSettings?.taskWorkspaces;
          if (!tasks) {
            throw new Error('Task workspaces are unavailable on this connection');
          }
          const { request } = command;
          if (request.op === 'index' && !this.workspaceListing) {
            throw new Error('Task listing is unavailable on this connection');
          }
          const result = request.op === 'index' ? { index: await this.workspaceListing?.taskIndex(request) } : await tasks.request(request);
          if (result.tasks && this.userProfiles) {
            const open = this.userProfiles.openSessions();
            for (const task of result.tasks) {
              for (const session of task.sessions) {
                session.openUsers = open.users(task.path, session.id);
              }
            }
          }
          if (!isTaskResult(command.request.op, result)) {
            throw new Error('Invalid task workspace response');
          }
          this.sendResponse(id, true, result);
          break;
        }

        case 'list_workspaces': {
          const { repoIndex, workspaceListing } = this.requireWorkspaceDeps();
          if (!workspaceListing) {
            throw new Error('Workspace management is not available on this connection');
          }
          // Raw-param delegation: the listing service owns pinning, ordering,
          // search, windowing, and normalization — including the connection's
          // pin. Omitted tokens reuse it (awaiting the open-time pin), an
          // explicit token passes through, and `repin` replaces the pin and
          // serves the window under its fresh token.
          const result = await workspaceListing.query({
            connectionId: this.workspaceConnectionId,
            token: command.orderToken,
            repin: command.repin,
            offset: command.offset,
            limit: command.limit,
            query: command.query,
            includeArchived: command.includeArchived,
            ...(command.prefixToken !== undefined && { prefixToken: command.prefixToken }),
          });
          this.sendResponse(id, true, {
            workspaces: result.rows,
            roots: repoIndex.roots,
            managerRoot: this.managerRoot,
            total: result.total,
            orderToken: result.orderToken,
            more: result.more,
            epoch: result.epoch,
            ...(result.window && { window: result.window }),
          });
          break;
        }

        case 'search_launcher': {
          const { workspaceListing } = this.requireWorkspaceDeps();
          if (!workspaceListing) {
            throw new Error('Workspace management is not available on this connection');
          }
          const result = await workspaceListing.searchLauncher({
            viewer: this.user,
            query: typeof command.query === 'string' ? command.query : '',
            scope: command.scope,
            taskCapableOnly: command.taskCapableOnly,
            context: command.context,
            limit: command.limit,
            includeArchived: command.includeArchived,
          });
          this.sendResponse(id, true, result);
          break;
        }

        case 'list_workspace_parents':
        case 'list_repos':
        case 'get_rotation': {
          this.sendResponse(id, true, await this.readContribution(command));
          break;
        }

        case 'update_workspace': {
          const { workspaceRegistry } = this.requireWorkspaceDeps();
          await workspaceRegistry.update({
            workspacePath: command.workspacePath,
            favorite: command.favorite,
            archived: command.archived,
            addTags: command.addTags,
            removeTags: command.removeTags,
          });
          this.sendResponse(id, true);
          break;
        }

        case 'create_hub': {
          const { repoIndex, workspaceRegistry } = this.requireWorkspaceDeps();
          const hubInput: Parameters<typeof workspaceRegistry.createHub>[0] = {
            name: command.name,
            root: await repoIndex.resolveWorkspaceParent(command.root),
            memberPaths: command.memberPaths,
          };
          if (command.body !== undefined) {
            hubInput.body = command.body;
          }
          if ('description' in command || 'prompt' in command) {
            throw new Error('Create a Team from Agents, not as a filesystem hub.');
          }
          const created = await workspaceRegistry.createHub(hubInput);
          // WorkspaceRegistry.createHub invalidates discovery before it
          // broadcasts; the next list is backed by the on-disk hub shape.
          this.sendResponse(id, true, { workspacePath: created.path });
          break;
        }

        case 'create_agent_workspace': {
          const { repoIndex, workspaceListing } = this.requireWorkspaceDeps();
          if (!isValidWorkspaceName(command.name)) {
            this.sendResponse(id, false, undefined, 'Invalid workspace name');
            break;
          }
          const parent = await repoIndex.resolveWorkspaceParent(command.root);
          try {
            const workspacePath = await seedAgentWorkspace(parent, command.name, command.description, command.prompt);
            repoIndex.invalidateListing();
            WsHandler.broadcastWorkspacesChanged(workspaceListing, [workspacePath], [], this.clientRegistry);
            this.sendResponse(id, true, { workspacePath });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.sendResponse(id, false, undefined, `Failed to create Agent: ${message}`);
          }
          break;
        }

        case 'add_hub_member': {
          const { workspaceRegistry } = this.requireWorkspaceDeps();
          // Validation errors fall through to the outer catch, which responds
          // with the user-presentable message. The registry's onChange (wired
          // in server.ts) broadcasts the workspaces_changed delta.
          await workspaceRegistry.addMember(command.hubPath, command.memberPath);
          this.sendResponse(id, true);
          break;
        }

        case 'remove_hub_member': {
          const { workspaceRegistry } = this.requireWorkspaceDeps();
          await workspaceRegistry.removeMember(command.hubPath, command.memberPath);
          this.sendResponse(id, true);
          break;
        }

        case 'disband_hub': {
          const { workspaceRegistry } = this.requireWorkspaceDeps();
          // Validation errors fall through to the outer catch, which responds
          // with the user-presentable message. The registry's onChange (wired
          // in server.ts) broadcasts the workspaces_changed delta with the hub
          // path in removedPaths.
          const disbanded = await workspaceRegistry.disbandHub(command.hubPath);
          this.sendResponse(id, true, { removedWorktreePaths: disbanded.removedWorktreePaths });
          break;
        }

        case 'create_workspace': {
          const name = command.name;

          // Validate name: non-empty, no path separators, not . or ..
          if (!isValidWorkspaceName(name)) {
            this.sendResponse(id, false, undefined, 'Invalid workspace name');
            break;
          }

          const deps = this.requireWorkspaceDeps();
          const root = await deps.repoIndex.resolveWorkspaceParent(command.root);
          try {
            const created = await createCodeWorkspace(root, name, command.body);
            // Otherwise the 30s listing TTL hides the new repo from the index.
            // Listing-only: the new workspace's first probe fills its own slot;
            // untouched repos keep warm git probes.
            deps.repoIndex.invalidateListing();
            WsHandler.broadcastWorkspacesChanged(deps.workspaceListing, [created.workspacePath], [], this.clientRegistry);
            this.sendResponse(id, true, { workspacePath: created.workspacePath });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.sendResponse(id, false, undefined, `Failed to create workspace: ${message}`);
          }
          break;
        }

        case 'list_sessions': {
          const folder = await this.sessionManager.agentFolder?.(command.workspacePath);
          if (folder && this.sessionManager.agentActivity) {
            this.hiddenManager?.assertPath(folder);
            const users = this.userProfiles?.openSessions().users(folder, agentSessionId(folder));
            const workspace = await this.resolveWorkspaceInfo(folder);
            const info = this.sessionManager.agentActivity.info(folder, workspace.agent?.name ?? basename(folder), users);
            this.sendResponse(id, true, { sessions: [info] });
            break;
          }
          const { workspacePath } = command;
          const entries = await listWorkspaceConversations(workspacePath, {
            records: this.sessionRecords,
            metadata: this.sessionMetadataStore,
            live: () => this.sessionManager.getAllSessions(),
            external: (path) => this.externalSessions?.list(path, true) ?? [],
          });
          const open = this.userProfiles?.openSessions();
          const sessions = entries
            .filter((row) => (command.includeArchived || !row.archived) && (!row.cwd || row.cwd === workspacePath || !this.hiddenManager || this.hiddenManager.allows(row.cwd)))
            .map((row) => ({
              ...row,
              firstMessage: row.firstMessage || undefined,
              cwd: row.cwd !== workspacePath || row.harnessId ? row.cwd : undefined,
              openUsers: open?.users(workspacePath, row.id),
            }));
          this.sendResponse(id, true, { sessions });
          break;
        }

        case 'get_transcript_window':
        case 'get_entry_content': {
          validateTranscriptRequest(command);
          if (isTeamSessionId(command.sessionId)) {
            const board = this.readBoard(command.sessionId);
            this.sendResponse(id, true, command.type === 'get_transcript_window' ? board.window(command.query) : board.content(command.entryIds, command.leafId));
            break;
          }
          const agent = this.agentObservers.get(command.sessionId);
          if (agent) {
            this.assertCurrentConnection();
            const { history } = agent.projection;
            this.sendResponse(id, true, command.type === 'get_transcript_window' ? await history.window(command.query) : await history.content(command.entryIds, command.leafId));
            break;
          }
          const external = this.externalSessions?.getLive(command.sessionId);
          const slot = external ? undefined : this.sessionManager.getSession(command.sessionId);
          const history = external?.isAttached(this) ? external.history : slot && !isSlotClosing(slot) && this.isAttachedTo(slot) ? slot.sessionSurface?.history : undefined;
          if (!history) {
            throw new Error('Open the conversation before reading its transcript');
          }
          const result = command.type === 'get_transcript_window' ? history.window(command.query) : history.content(command.entryIds, command.leafId);
          this.sendResponse(id, true, result);
          break;
        }

        case 'open_session': {
          validateTranscriptRequest(command);
          if (command.sessionId && command.harnessId !== undefined) {
            throw new Error('The harness is fixed when a conversation is created');
          }
          if (command.provider !== undefined && typeof command.provider !== 'string') {
            throw new Error('Invalid model provider');
          }
          if (command.modelId !== undefined && typeof command.modelId !== 'string') {
            throw new Error('Invalid model ID');
          }
          // New session creation
          if (!command.sessionId) {
            if (!command.workspacePath) {
              this.sendResponse(id, false, undefined, 'workspace_required');
              break;
            }
            const target = await this.newSessionTarget(command);
            if (target.harnessId !== NATIVE_HARNESS_ID) {
              await this.openExternalSession(id, { ...command, ...target }, target.thinkingLevel);
              break;
            }
            const attached = await this.openNewSessionInWorkspace(command.workspacePath, command.transcript, target);
            if (command.transcript) {
              this.windowedSessions.add(attached.sessionId);
            } else {
              this.windowedSessions.delete(attached.sessionId);
            }
            const slot = this.sessionManager.getSession(attached.sessionId);
            if (attached.meta?.durable) {
              this.sendResponse(id, true, attached);
              break;
            }
            this.sendResponse(id, true, { ...attached, initialSnapshot: slot && !command.transcript ? this.makeFullResyncEvent(attached.sessionId, slot) : undefined });
            await this.sendConflictEventIfNeeded(attached.sessionId, attached.workspacePath);
            break;
          }

          // Existing session: attach this observer to the live runtime when present.
          const requestedSessionId = command.sessionId;
          if (command.transcript) {
            this.windowedSessions.add(requestedSessionId);
          } else {
            this.windowedSessions.delete(requestedSessionId);
          }
          await this.sessionManager.withSessionOperation(requestedSessionId, async () => {
            if (isTeamSessionId(requestedSessionId)) {
              this.sendResponse(id, true, await this.attachBoard(requestedSessionId, command.transcript));
              return;
            }
            if (isAgentSessionId(requestedSessionId)) {
              const folder = command.workspacePath
                ? await this.sessionManager.agentFolder?.(command.workspacePath)
                : await this.sessionManager.resolveAgentFolder?.(requestedSessionId);
              if (!folder || agentSessionId(folder) !== requestedSessionId) {
                throw new Error('session_not_found');
              }
              this.hiddenManager?.assertPath(folder);
              const agent = await this.sessionManager.openAgent?.(folder);
              if (!agent || agent.id !== requestedSessionId) {
                throw new Error('session_not_found');
              }
              this.sendResponse(id, true, await this.attachAgent(agent, command.transcript, true));
              return;
            }
            if (this.externalSessions?.has(requestedSessionId)) {
              await this.openExternalSession(id, command);
              return;
            }
            const existing = this.sessionManager.getSession(requestedSessionId);
            let sessionId: string;
            let slot: ManagedSlot;
            let restoreMode: RestoreMode;
            let reopenedFromDisk = false;
            if (existing) {
              this.hiddenManager?.assertPath(existing.workspacePath);
              const tasks = this.globalSettings?.taskWorkspaces;
              if (
                command.workspacePath !== undefined &&
                command.workspacePath !== existing.workspacePath &&
                (tasks?.getByPath(existing.workspacePath) || tasks?.getByPath(command.workspacePath))
              ) {
                throw new Error('The conversation does not belong to this task workspace.');
              }
              const existingSessionPath = existing.session.sessionFile;
              if (existingSessionPath && this.sessionMetadataStore.isArchived(existingSessionPath)) {
                this.sendResponse(id, false, undefined, 'session_archived');
                return;
              }
              sessionId = requestedSessionId;
              slot = existing;
              restoreMode = await withWorkspaceOpen(tasks, existing.workspacePath, () =>
                this.syncSessionToClient(requestedSessionId, existing, command.lastCursor, command.lastReplayId, undefined, command.transcript),
              );
            } else {
              // Reopen from disk. A ID-only deep link carries no workspace: resolve
              // the session's record by searching known workspaces (archived included).
              // No record anywhere → the session is gone for good (never persisted,
              // pruned idle slot): report it as a definitive not-found so the client
              // drops its orphan instead of retrying forever.
              const record = await this.findSessionRecord(requestedSessionId, command.workspacePath);
              if (!record) {
                this.sendResponse(id, false, undefined, 'session_not_found');
                return;
              }
              if (this.sessionMetadataStore.isArchived(record.sessionFilePath)) {
                this.sendResponse(id, false, undefined, 'session_archived');
                return;
              }

              sessionId = await this.reopenSessionRecord(requestedSessionId, record);
              const reopenedSlot = this.sessionManager.getSession(sessionId);
              if (!reopenedSlot) {
                throw new Error(`Session slot disappeared after opening ${sessionId}`);
              }
              slot = reopenedSlot;
              restoreMode = await this.syncSessionToClient(sessionId, slot, undefined, undefined, 'disk_full_resync', command.transcript);
              reopenedFromDisk = true;
            }

            this.broadcastNativeSidebar(sessionId, slot.workspacePath);
            await this.linkSessionForUser(sessionId, slot.workspacePath);
            this.sendResponse(id, true, {
              sessionId,
              workspacePath: slot.workspacePath,
              restoreMode,
              workspace: await this.resolveWorkspaceInfo(slot.workspacePath),
              meta: makeSessionMeta(slot.session, this.sessionManager.getLastKnownGitBranch(sessionId), this.sessionManager.getLastKnownGitScope?.(sessionId)),
              commands: getSessionCommands(slot.session),
            });
            if (reopenedFromDisk) {
              await this.sendConflictEventIfNeeded(sessionId, slot.workspacePath);
            }
          });
          break;
        }

        case 'expire_draft':
        case 'detach_session': {
          const detachSessionId = command.sessionId;
          if (!detachSessionId) {
            this.sendResponse(id, false, undefined, 'sessionId is required');
            break;
          }
          await this.detachSessionForUser(detachSessionId, command.type === 'expire_draft' ? { expireDraft: true } : { exceptClientId: this.clientId });
          this.sendResponse(id, true);
          break;
        }

        case 'list_session_invitees':
        case 'invite_to_session': {
          const { access, recipients } = this.sessionInvitees(command.sessionId);
          if (command.type === 'list_session_invitees') {
            this.sendResponse(id, true, { users: [...recipients.keys()].sort() } satisfies ListSessionInviteesResponseData);
            break;
          }
          const invitation: SessionInvitationEvent = {
            type: 'session_invitation',
            sessionId: command.sessionId,
            workspacePath: access.workspacePath,
            sessionName: access.sessionName,
            fromUser: this.user,
          };
          let sent = false;
          for (const connection of recipients.get(command.user) ?? []) {
            if (connection.sendEvent(invitation)) {
              sent = true;
            }
          }
          if (!sent) {
            throw new Error('This user is not available for an invitation.');
          }
          this.sendResponse(id, true);
          break;
        }

        case 'list_users': {
          this.sendResponse(id, true, { users: this.userProfiles?.summaries() ?? [] });
          break;
        }

        case 'close_session': {
          const closeSessionId = command.sessionId;
          if (!closeSessionId) {
            this.sendResponse(id, false, undefined, 'sessionId is required');
            break;
          }

          if (isAgentSessionId(closeSessionId) || isTeamSessionId(closeSessionId)) {
            await this.detachSessionForUser(closeSessionId);
            this.sendSessionClosedEvent(closeSessionId);
            this.sendResponse(id, true);
            break;
          }
          if (this.externalSessions?.has(closeSessionId)) {
            const wasObserver = this.subscribedSessions.has(closeSessionId);
            await this.externalSessions.close(closeSessionId);
            await this.unlinkExternalSession(closeSessionId);
            if (!wasObserver) {
              this.sendSessionClosedEvent(closeSessionId);
            }
            this.sendResponse(id, true);
            break;
          }

          await this.sessionManager.withSessionOperation(closeSessionId, async () => {
            const closingSlot = this.sessionManager.getSession(closeSessionId);
            if (closingSlot) {
              this.hiddenManager?.assertPath(closingSlot.workspacePath);
              const wasObserver = closingSlot.observers.has(this.clientId);
              await this.closeSessionForObservers(closeSessionId, closingSlot);
              if (!wasObserver) {
                this.sendSessionClosedEvent(closeSessionId);
              }
            } else {
              if (this.hiddenManager) {
                // Even a dormant close removes every holder's profile link.
                await this.findSessionRecord(closeSessionId);
              }
              this.sendSessionClosedEvent(closeSessionId);
            }
            // Closed sessions leave every user's profile — close_session only
            // arrives from cancelled opens and legacy clients, and a surviving
            // link would reopen the session the user closed. No exclusion,
            // mirroring the archive path.
            if (this.userProfiles) {
              for (const affectedUser of await this.userProfiles.unlinkAll(closeSessionId)) {
                WsHandler.broadcastUserSessionsChanged(this.userProfiles, this.clientRegistry, affectedUser);
              }
            }
          });

          this.sendResponse(id, true);
          break;
        }

        case 'delete_session': {
          const deleteSessionId = command.sessionId;
          const deleteWorkspacePath = command.workspacePath;
          if (!deleteSessionId || !deleteWorkspacePath) {
            this.sendResponse(id, false, undefined, 'sessionId and workspacePath are required');
            break;
          }

          const remove = async () => {
            const slot = this.sessionManager.getSession(deleteSessionId);
            if (slot) {
              this.hiddenManager?.assertPath(slot.workspacePath);
            }
            const tasks = this.globalSettings?.taskWorkspaces;
            if (tasks?.getByPath(deleteWorkspacePath) || (slot && tasks?.getByPath(slot.workspacePath))) {
              throw new Error('Task conversations cannot be deleted. Archive the conversation instead.');
            }
            const deleteActive = async () => {
              if (this.externalSessions?.has(deleteSessionId)) {
                return this.externalSessions.deleteSession(deleteSessionId, deleteWorkspacePath);
              }
              const file = slot?.session.sessionFile ?? (await this.sessionRecords.resolveSessionPath(deleteWorkspacePath, deleteSessionId));
              if (slot) {
                await this.closeSessionForObservers(deleteSessionId, slot, 'killed');
              }
              const deleted = await this.sessionRecords.deleteSession(deleteWorkspacePath, deleteSessionId);
              if (deleted && file) {
                await this.sessionMetadataStore.delete(file);
              }
              return deleted;
            };
            return this.conversationOrchestrator
              ? this.conversationOrchestrator.deleteHistory(deleteSessionId, deleteWorkspacePath, deleteActive, (file) => this.sessionMetadataStore.delete(file))
              : deleteActive();
          };
          const deleted = this.conversationOrchestrator
            ? await this.conversationOrchestrator.withTransition(deleteSessionId, remove)
            : await this.sessionManager.withSessionOperation(deleteSessionId, remove);
          if (!deleted) {
            this.sendResponse(id, false, undefined, `Session not found: ${deleteSessionId}`);
            break;
          }
          this.globalSettings?.onSessionDeleted?.(deleteSessionId);
          await this.globalSettings?.changeHistoryRecorder?.delete(deleteSessionId);
          if (this.userProfiles) {
            for (const user of await this.userProfiles.unlinkAll(deleteSessionId, 'delete')) {
              WsHandler.broadcastUserSessionsChanged(this.userProfiles, this.clientRegistry, user);
              WsHandler.sendToUser(this.clientRegistry, user, { type: 'rotation_changed' });
            }
          }
          WsHandler.broadcastEvent(this.clientRegistry, { type: 'session_deleted', sessionId: deleteSessionId, workspacePath: deleteWorkspacePath });
          this.subscribedSessions.delete(deleteSessionId);
          if (this.viewedSessionId === deleteSessionId) {
            this.viewedSessionId = null;
          }
          this.workspaceListing?.invalidateSessionMetadata([deleteWorkspacePath]);
          this.sendResponse(id, true);
          break;
        }

        case 'archive_session': {
          const archiveSessionIds = command.sessionIds;
          const archiveWorkspacePath = command.workspacePath;
          if (!archiveSessionIds?.length || !archiveWorkspacePath) {
            this.sendResponse(id, false, undefined, 'sessionIds and workspacePath are required');
            break;
          }

          if (command.abort !== undefined && (command.abort !== true || command.archived !== true || archiveSessionIds.length !== 1)) {
            throw new Error('Abort and archive requires a single conversation.');
          }
          let archivedCount = 0;
          for (const archiveSessionId of archiveSessionIds) {
            await this.sessionManager.withSessionOperation(archiveSessionId, async () => {
              const external = this.externalSessions;
              if (external?.has(archiveSessionId)) {
                const update = () => external.archive(archiveSessionId, archiveWorkspacePath, command.archived, this.user, command.abort);
                const found = command.archived ? await update() : await withWorkspaceOpen(this.globalSettings?.taskWorkspaces, archiveWorkspacePath, update);
                if (found) {
                  if (command.archived) {
                    await this.unlinkExternalSession(archiveSessionId, 'archived');
                  }
                  this.globalSettings?.refreshRotation?.(archiveSessionId, archiveWorkspacePath);
                  this.broadcastSessionArchived(archiveSessionId, archiveWorkspacePath, command.archived);
                  archivedCount++;
                }
                return;
              }
              const archiveSlot = this.sessionManager.getSession(archiveSessionId);
              if (archiveSlot) {
                this.hiddenManager?.assertPath(archiveSlot.workspacePath);
              }
              const archiveSessionPath = archiveSlot?.session.sessionFile ?? (await this.sessionRecords.resolveSessionPath(archiveWorkspacePath, archiveSessionId));
              if (!archiveSessionPath) {
                return;
              }

              if (command.archived) {
                assertArchiveAllowed(
                  this.globalSettings?.rotation,
                  archiveSessionId,
                  !command.abort && !!archiveSlot && this.sessionManager.canArchive?.(archiveSlot) === false,
                  this.user,
                );
                if (command.abort && archiveSlot?.workspacePath !== archiveWorkspacePath) {
                  throw new Error('Conversation changed. Refresh and try again.');
                }
              }
              const transcriptPath = command.archived
                ? await archiveSessionRecord(
                    archiveSessionPath,
                    this.sessionMetadataStore,
                    archiveSlot && { slot: archiveSlot, abort: command.abort, close: () => this.closeSessionForObservers(archiveSessionId, archiveSlot, 'archived') },
                  )
                : undefined;
              if (!command.archived) {
                await this.sessionMetadataStore.setArchived(archiveSessionPath, false);
              }
              // Archived sessions leave every user's profile; each affected
              // user's connections (including any that archived) are told —
              // no exclusion, the archiving connection can belong to another
              // user. Unarchive does not relink; reopening links (open_session).
              if (command.archived) {
                await WsHandler.unlinkSessionProfiles(archiveSessionId, this.clientRegistry, this.userProfiles, 'archived');
              }
              this.globalSettings?.refreshRotation?.(archiveSessionId, archiveWorkspacePath);
              this.broadcastSessionArchived(archiveSessionId, archiveWorkspacePath, command.archived);
              if (transcriptPath) {
                this.globalSettings?.notifySessionArchived?.(transcriptPath);
              }
              archivedCount++;
            });
          }

          this.workspaceListing?.invalidateSessionMetadata([archiveWorkspacePath]);
          this.sendResponse(id, true, { archived: command.archived, count: archivedCount });
          break;
        }

        case 'rename_session': {
          const renameSessionId = command.sessionId;
          const renameWorkspacePath = command.workspacePath;
          const renameName = command.name.trim();
          if (!renameSessionId || !renameWorkspacePath) {
            this.sendResponse(id, false, undefined, 'sessionId and workspacePath are required');
            break;
          }
          if (!renameName) {
            this.sendResponse(id, false, undefined, 'name is required');
            break;
          }

          const renameSlot = this.sessionManager.getSession(renameSessionId);
          if (this.externalSessions?.has(renameSessionId)) {
            if (!(await this.externalSessions.rename(renameSessionId, renameWorkspacePath, renameName))) {
              throw new Error(`Session not found in workspace: ${renameSessionId}`);
            }
          } else if (renameSlot) {
            renameSlot.session.setSessionName(renameName);
          } else {
            const renamed = await this.sessionRecords.renameSession(renameWorkspacePath, renameSessionId, renameName);
            if (!renamed) {
              this.sendResponse(id, false, undefined, `Session not found: ${renameSessionId}`);
              break;
            }
          }

          const renameEvent = {
            type: 'session_renamed' as const,
            sessionId: renameSessionId,
            workspacePath: renameWorkspacePath,
            name: renameName,
          };
          WsHandler.broadcastEvent(this.clientRegistry, renameEvent);

          this.workspaceListing?.invalidateSessionMetadata([renameWorkspacePath]);
          this.sendResponse(id, true, { name: renameName });
          break;
        }

        case 'takeover_workspace': {
          const result = await withWorkspaceOpen(this.globalSettings?.taskWorkspaces, command.workspacePath, async () => {
            const target = this.conversationOrchestrator?.nativeCreationTarget();
            const killedProcesses = await killExternalPiProcesses(command.workspacePath);
            const { sessionId, workspacePath, workspace } = await this.attachCreatedSession(await this.sessionManager.openSession(command.workspacePath, undefined, target));
            return { sessionId, workspacePath, workspace, killedProcesses };
          });
          this.sendResponse(id, true, result);
          break;
        }

        // Voice call control
        case 'open_voice_interpreter': {
          const interpreters = this.resolveVoiceOrchestrator()?.interpreters;
          if (this.peer || !interpreters || (this.globalSettings?.capabilities && !this.globalSettings.capabilities().voice)) {
            this.sendResponse(id, false, undefined, 'voice_disabled');
            break;
          }
          const sessionId = await interpreters.open(this.user);
          this.sendResponse(id, true, { sessionId });
          break;
        }

        case 'call_abort': {
          const voice = this.resolveVoiceOrchestrator();
          if (this.peer || !voice?.interpreters || voice.callHolder.get(command.sessionId) !== this.clientId) {
            this.sendResponse(id, false, undefined, 'not_call_holder');
            break;
          }
          await voice.interpreters.abort(command.sessionId, this.user);
          this.sendResponse(id, true);
          break;
        }

        case 'call_bind': {
          if (this.externalSessions?.has(command.sessionId)) {
            this.sendResponse(id, false, undefined, 'call_bind_failed_unsupported_session');
            break;
          }
          const voiceOrchestrator = this.resolveVoiceOrchestrator();
          if (!voiceOrchestrator) {
            this.sendResponse(id, false, undefined, 'call_bind_failed_internal');
            break;
          }
          const privateCall = voiceOrchestrator.interpreters?.has(command.sessionId);
          if (privateCall && this.peer) {
            this.sendResponse(id, false, undefined, 'call_bind_failed_session_not_found');
            break;
          }
          const reopenResult = privateCall
            ? undefined
            : await this.sessionManager
                .withSessionOperation(command.sessionId, async () => {
                  const existingSlot = this.sessionManager.getSlot(command.sessionId);
                  if (existingSlot) {
                    return { slot: existingSlot, reopened: false };
                  }
                  // A voice call needs a holder, not an observer: reopen a dormant
                  // (idle-reaped or never-opened) session from its disk record so
                  // thin clients can call sessions they are not viewing. No observer
                  // attaches and no transcript syncs — the call-holder reap guard
                  // holds the session for the call, then idle reaping reclaims it.
                  return { slot: await this.attemptCallReopen(command.sessionId), reopened: true };
                })
                .catch((error: unknown) => {
                  console.warn('[voice] call_bind reopen failed:', error instanceof Error ? error.message : error);
                  return { error: true as const };
                });
          if (reopenResult && 'error' in reopenResult) {
            this.sendResponse(id, false, undefined, 'call_bind_failed_internal');
            break;
          }
          if (reopenResult && !reopenResult.slot) {
            this.sendResponse(id, false, undefined, 'call_bind_failed_session_not_found');
            break;
          }
          if (reopenResult?.reopened && reopenResult.slot) {
            // A dormant workspace's sidebar counts changed: the session is live again.
            this.broadcastNativeSidebar(command.sessionId, reopenResult.slot.workspacePath);
          }
          try {
            const bind: BindCallArgs = {
              sessionId: command.sessionId,
              clientId: this.clientId,
              username: this.user,
              force: command.force ?? false,
              bindId: command.id,
            };
            if (command.car === true) {
              bind.car = true;
            }
            const data = reopenResult?.slot
              ? await withWorkspaceOpen(this.globalSettings?.taskWorkspaces, reopenResult.slot.workspacePath, () => voiceOrchestrator.bindCall(bind))
              : await voiceOrchestrator.bindCall(bind);
            this.sendResponse(id, true, data);
            this.sendEvent({ type: 'call_status', sessionId: command.sessionId, status: 'binding' });
          } catch (error) {
            if (error instanceof CallBindError) {
              this.sendResponse(id, false, undefined, error.code);
            } else {
              console.warn('[voice] call_bind failed', error);
              this.sendResponse(id, false, undefined, 'call_bind_failed_internal');
            }
          }
          break;
        }

        case 'call_end': {
          const voiceOrchestrator = this.resolveVoiceOrchestrator();
          const holder = voiceOrchestrator?.callHolder.get(command.sessionId);
          if (voiceOrchestrator?.interpreters?.has(command.sessionId) && holder !== this.clientId) {
            this.sendResponse(id, true);
            break;
          }
          const end: EndCallArgs = { sessionId: command.sessionId, reason: 'user_hangup' };
          if (command.bindId !== undefined) {
            end.ifBound = { clientId: this.clientId, bindId: command.bindId };
          }
          await voiceOrchestrator?.endCall(end);
          this.sendResponse(id, true);
          if (!end.ifBound) {
            (holder ? (this.clientRegistry.get(holder) ?? this) : this).sendCallEndedEvent(command.sessionId, 'user_hangup');
          }
          break;
        }

        // Client diagnostic logs (voice/call tracing)
        case 'client_log': {
          // Forward to the server's logger so client-side traces interleave
          // with the server-side voice extension logs in the same journal.
          const clientWall = new Date(command.clientTimestampMs).toISOString();
          const serverWall = new Date().toISOString();
          const driftMs = Date.now() - command.clientTimestampMs;
          const line = `[voice_trace][client/${command.tag}] ${command.message} ${JSON.stringify({ clientWall, serverWall, driftMs, ...(command.data ?? {}) })}`;
          if (command.level === 'error') {
            console.error(line);
          } else if (command.level === 'warn') {
            console.warn(line);
          } else {
            console.log(line);
          }
          this.sendResponse(id, true);
          break;
        }

        // Extension UI
        case 'extension_ui_response': {
          const uiSessionId = command.sessionId;
          if (uiSessionId && this.externalSessions?.has(uiSessionId)) {
            const external = this.externalSessions.getLive(uiSessionId);
            if (!external?.isAttached(this)) {
              throw new Error('Open the external session before answering its dialogs');
            }
            const { requestId, value, cancelled = false } = command;
            if (
              typeof requestId !== 'string' ||
              !requestId ||
              typeof cancelled !== 'boolean' ||
              (cancelled ? value !== undefined : typeof value !== 'string') ||
              command.confirmed !== undefined ||
              command.vote !== undefined ||
              command.questionControl !== undefined
            ) {
              throw new Error('Expected a selection or cancellation');
            }
            if (!external.answer(requestId, value)) {
              throw new Error('Invalid selection');
            }
            const anchor = external.messages().at(-1)?.entryId;
            if (anchor && this.userProfiles) {
              void this.userProfiles.recordParticipation(this.user, uiSessionId, anchor).catch((error: unknown) => {
                console.warn('[WsHandler] Could not record external dialog participation', error);
              });
            }
            this.unparkAfterSubmission(uiSessionId);
            this.sendResponse(id, true);
            break;
          }
          const uiSlot = uiSessionId ? this.sessionManager.getSession(uiSessionId) : undefined;
          if (uiSlot) {
            if (isSlotClosing(uiSlot)) {
              throw new Error('Session is closing');
            }
            const attached = this.isAttachedTo(uiSlot);
            const active = uiSlot.sessionState.pendingUiResponses.has(command.requestId);
            const anchor = active && attached && this.userProfiles ? uiSlot.session.sessionManager.getLeafId() : null;
            if (respondToSlotUi(uiSlot, command, this.clientId, attached ? this.user : undefined) === 'answered') {
              this.unparkAfterSubmission(uiSlot.sessionState.id);
            }
            if (anchor) {
              await this.recapAccess(uiSlot)?.participate(uiSlot.session, anchor);
            }
          }
          this.sendResponse(id, true);
          break;
        }

        // Multi-session & push commands
        case 'view_session': {
          await this.viewSession(command);
          this.sendResponse(id, true);
          break;
        }

        case 'get_session_browsers': {
          const access = this.liveSessionAccess(command.sessionId);
          if (!access || !access.isAttached(this)) {
            throw new Error('Open the conversation before viewing its browsers');
          }
          const names = await listBrowsers(browserNamespace(command.sessionId));
          const children: Record<string, string> = {};
          if (names.length) {
            for (const path of access.subagentPaths ?? []) {
              const name = browserSessionName(path);
              if (names.includes(name)) {
                children[JSON.stringify(path)] = name;
              }
            }
          }
          this.sendResponse(id, true, { names, children, key: this.browserKey });
          break;
        }

        case 'rotation_action': {
          this.assertCurrentConnection();
          const rotation = this.globalSettings?.rotation;
          if (!rotation) {
            throw new Error('The work queue is unavailable');
          }
          await rotation.action(this.user, command.action);
          this.sendResponse(id, true);
          break;
        }
        case 'reorder_sessions': {
          if (!this.userProfiles) {
            this.sendResponse(id, false, undefined, 'user profiles unavailable');
            break;
          }
          const reorder = await this.userProfiles.reorder(this.user, command.order, command.baseVersion);
          if (reorder.accepted) {
            // The acting connection applied its own order — no echo.
            WsHandler.broadcastUserSessionsChanged(this.userProfiles, this.clientRegistry, this.user, this.clientId);
          } else {
            // A superseded order loses whole; hand the actor the current facts.
            this.sendToClient(WsHandler.userSessionsEvent(this.userProfiles, this.user));
          }
          this.sendResponse(id, true, { accepted: reorder.accepted, orderVersion: reorder.version } satisfies ReorderSessionsResponseData);
          break;
        }

        case 'get_ui_theme':
        case 'get_theme_catalog': {
          if (!this.themePreferences) {
            this.sendResponse(id, false, undefined, 'theme catalog unavailable');
            break;
          }
          const data = command.type === 'get_ui_theme' ? uiTheme(this.themePreferences.resolve(this.user).theme) : this.themePreferences.getCatalog();
          this.sendResponse(id, true, data);
          break;
        }

        case 'set_theme': {
          if (!this.themePreferences || !this.userProfiles) {
            this.sendResponse(id, false, undefined, 'theme preferences unavailable');
            break;
          }
          try {
            const selection = await this.themePreferences.setTheme(this.user, command.themeId);
            WsHandler.broadcastUserSessionsChanged(this.userProfiles, this.clientRegistry, this.user);
            this.sendResponse(id, true, selection);
          } catch (error) {
            this.sendResponse(id, false, undefined, error instanceof Error ? error.message : String(error));
          }
          break;
        }

        case 'get_integrations': {
          const browser = await browserCapability(true);
          const sessions = this.sessionManager.getAllSessions();
          const subagents = sessions.some((slot) => slot.subagentProvider) ? 'available' : sessions.some((slot) => slot.sessionState.extensionsBound) ? 'missing' : 'unknown';
          this.sendResponse(id, true, { browser, subagents } satisfies GetIntegrationsResponseData);
          break;
        }

        case 'get_global_settings': {
          const manifest = this.globalSettings?.manifest ? await this.globalSettings.manifest() : { files: [] };
          this.sendResponse(id, true, manifest);
          break;
        }

        case 'list_apps': {
          const appService = this.resolveAppService();
          if (!appService) {
            this.sendResponse(id, false, undefined, 'Apps gateway is not configured');
            break;
          }
          this.sendResponse(id, true, appService.snapshot());
          break;
        }

        case 'register_app': {
          const appService = this.resolveAppService();
          if (!appService) {
            this.sendResponse(id, false, undefined, 'Apps gateway is not configured');
            break;
          }
          try {
            const result = await appService.register({
              slug: command.slug,
              title: command.title,
              target: command.target,
              description: command.description,
              icon: command.icon,
              overwrite: command.overwrite,
            });
            this.sendResponse(id, true, result);
          } catch (error) {
            this.sendResponse(id, false, undefined, error instanceof Error ? error.message : String(error));
          }
          break;
        }

        case 'update_app': {
          const appService = this.resolveAppService();
          if (!appService) {
            this.sendResponse(id, false, undefined, 'Apps gateway is not configured');
            break;
          }
          try {
            const result = await appService.update({
              slug: command.slug,
              title: command.title,
              description: command.description,
              icon: command.icon,
              target: command.target,
            });
            this.sendResponse(id, true, result);
          } catch (error) {
            this.sendResponse(id, false, undefined, error instanceof Error ? error.message : String(error));
          }
          break;
        }

        case 'remove_app': {
          const appService = this.resolveAppService();
          if (!appService) {
            this.sendResponse(id, false, undefined, 'Apps gateway is not configured');
            break;
          }
          try {
            const result = await appService.remove(command.slug);
            this.sendResponse(id, true, result);
          } catch (error) {
            this.sendResponse(id, false, undefined, error instanceof Error ? error.message : String(error));
          }
          break;
        }

        case 'resync_apps': {
          const appService = this.resolveAppService();
          if (!appService) {
            this.sendResponse(id, false, undefined, 'Apps gateway is not configured');
            break;
          }
          try {
            const result = await appService.resync();
            this.sendResponse(id, true, result);
          } catch (error) {
            this.sendResponse(id, false, undefined, error instanceof Error ? error.message : String(error));
          }
          break;
        }

        case 'list_instruction_variants': {
          this.sendResponse(id, true, await listInstructionVariants(command.workspacePath));
          break;
        }

        case 'file_get': {
          this.sendResponse(id, true, await readEditableFile(command.path));
          break;
        }

        case 'file_put': {
          const runtime = this.globalSettings?.configRuntime;
          const data = runtime ? await runtime.putFile(command.path, command.content) : await writeEditableFile(command.path, command.content);
          if (basename(data.path) === 'SOUL.md' || data.path.endsWith(`${sep}.pimote${sep}agent.json`)) {
            const workspacePath = await this.resolveOwningWorkspaceRow(data.path).catch((error: unknown) => {
              console.warn('[WsHandler] Workspace resolution failed:', error instanceof Error ? error.message : String(error));
              return undefined;
            });
            if (workspacePath !== undefined) {
              // Refresh Agent identity without dropping warm Git probes.
              this.repoIndex?.invalidateListing();
              WsHandler.broadcastWorkspacesChanged(this.workspaceListing, [workspacePath], [], this.clientRegistry);
            }
          }
          this.sendResponse(id, true, data);
          break;
        }

        case 'acknowledge_notification': {
          this.assertCurrentConnection();
          if (!isNonemptyString(command.sessionId) || !Number.isSafeInteger(command.notificationId)) {
            this.sendResponse(id, false, undefined, 'Invalid notification');
            break;
          }
          this.userProfiles?.acknowledgeNotification(this.user, command.sessionId, command.notificationId);
          this.sendResponse(id, true);
          break;
        }

        case 'register_push': {
          const sub = command.subscription;
          if (
            !sub ||
            typeof sub !== 'object' ||
            typeof sub.endpoint !== 'string' ||
            !sub.endpoint ||
            !sub.keys ||
            typeof sub.keys !== 'object' ||
            typeof sub.keys.p256dh !== 'string' ||
            !sub.keys.p256dh ||
            typeof sub.keys.auth !== 'string' ||
            !sub.keys.auth
          ) {
            this.sendResponse(id, false, undefined, 'Invalid push subscription: endpoint, keys.p256dh, and keys.auth are required');
            break;
          }
          try {
            await this.pushNotificationService.addSubscription(this.user, sub);
          } catch {
            this.sendResponse(id, false, undefined, 'Failed to save push subscription');
            break;
          }
          this.sendResponse(id, true);
          break;
        }

        case 'unregister_push': {
          await this.pushNotificationService.removeSubscription(this.user, command.endpoint);
          this.sendResponse(id, true);
          break;
        }

        case 'kill_conflicting_sessions': {
          for (const targetSessionId of command.sessionIds) {
            const targetSlot = this.sessionManager.getSession(targetSessionId);
            if (!targetSlot) {
              continue;
            }

            await this.closeSessionForObservers(targetSessionId, targetSlot, 'killed');
          }
          this.sendResponse(id, true);
          break;
        }

        case 'kill_conflicting_processes': {
          const killManaged = this.sessionManager.getSession(command.sessionId);
          if (!killManaged) {
            this.sendResponse(id, false, undefined, `Session not found: ${command.sessionId}`);
            break;
          }
          const killedProcessCount = await killExternalPiProcesses(killManaged.workspacePath, command.pids);
          this.sendResponse(id, true, { killedCount: killedProcessCount });
          break;
        }

        // Session control commands
        case 'submit_chat_message':
        case 'prompt':
        case 'steer':
        case 'follow_up': {
          const bytes = Buffer.byteLength(raw);
          if (bytes > MAX_PROMPT_FRAME_BYTES) {
            throw new Error('Prompt command is too large');
          }
          const send = () => this.handleSessionCommand(command, id, bytes);
          if (this.conversationOrchestrator && command.sessionId) {
            await this.conversationOrchestrator.admitPrompt(command.sessionId, send);
          } else {
            await send();
          }
          break;
        }
        case 'recall_chat_message':
        case 'set_chat_hold':
        case 'set_chat_typing':
        case 'run_chat_now': {
          if (Buffer.byteLength(raw) > MAX_CHAT_CONTROL_FRAME_BYTES) {
            throw new Error('Chat command is too large');
          }
          await this.handleSessionCommand(command, id);
          break;
        }
        case 'abort':
        case 'bash':
        case 'abort_bash':
        case 'set_model':
        case 'cycle_model':
        case 'get_available_models':
        case 'set_thinking_level':
        case 'cycle_thinking_level':
        case 'compact':
        case 'set_auto_compaction':
        case 'get_state':
        case 'get_messages':
        case 'new_session':
        case 'get_session_stats':
        case 'get_recap_anchor':
        case 'request_recap':
        case 'mark_caught_up':
        case 'get_tree':
        case 'get_session_meta':
        case 'get_commands':
        case 'complete_args':
        case 'complete_file_refs':
        case 'set_session_name':
        case 'dequeue_steering':
        case 'fork':
        case 'fork_conversation':
        case 'navigate_tree':
        case 'set_tree_label': {
          await this.handleSessionCommand(command, id);
          break;
        }

        case 'switch_harness': {
          if (!this.conversationOrchestrator) {
            throw new Error('Harness switching is not available.');
          }
          if (!isNonemptyString(command.sessionId)) {
            throw new Error('sessionId is required');
          }
          if (!isNonemptyString(command.harnessId)) {
            throw new Error('harnessId is required');
          }
          if (!isOptionalString(command.modelId) || !isOptionalString(command.provider) || !isOptionalString(command.compactionPrompt)) {
            throw new Error('Invalid switch_harness parameters');
          }
          if (!this.hasSubscribedSession(command.sessionId)) {
            throw new Error('Open the conversation before switching harnesses.');
          }
          await this.assertCodingTarget(command.sessionId);
          const result = await this.conversationOrchestrator.switchHarness(command.sessionId, {
            harnessId: command.harnessId,
            modelId: command.modelId,
            provider: command.provider,
            compactionPrompt: command.compactionPrompt,
          });
          this.sendResponse(id, true, result);
          break;
        }

        case 'handoff': {
          const rotation = this.globalSettings?.rotation;
          const orchestrator = this.conversationOrchestrator;
          if (!orchestrator || !rotation?.startHandoff) {
            throw new Error('Handoff is not available.');
          }
          if (!isNonemptyString(command.sessionId)) {
            throw new Error('sessionId is required');
          }
          if (typeof command.prompt !== 'string' || !command.prompt.trim()) {
            throw new Error('Handoff prompt must not be empty.');
          }
          if (
            !isOptionalString(command.harnessId) ||
            !isOptionalString(command.modelId) ||
            !isOptionalString(command.provider) ||
            !isOptionalString(command.workspacePath) ||
            !isOptionalString(command.fromEntryId)
          ) {
            throw new Error('Invalid handoff parameters');
          }
          if (command.workspacePath !== undefined && (!isAbsolute(command.workspacePath) || command.workspacePath.includes('\0'))) {
            throw new Error('Enter an absolute working directory path.');
          }
          await this.assertCodingTarget(command.sessionId, command.workspacePath);
          if (this.globalSettings?.conversations?.busy(command.sessionId)) {
            throw new Error('Wait for the guest Agent to finish before handing off.');
          }
          const user = this.user;
          rotation.startHandoff(user, command.sessionId, (checkSource) => orchestrator.sendHandoff(command.sessionId, command, user, checkSource));
          this.sendResponse(id, true);
          break;
        }

        // -- Global login commands (NOT session-scoped) --
        case 'login_list': {
          const providers = await this.sessionManager.getLoginOrchestrator().listProviders();
          this.sendResponse(id, true, { providers });
          break;
        }

        case 'login_begin': {
          const orchestrator = this.sessionManager.getLoginOrchestrator();
          if (orchestrator.isBusy()) {
            this.sendResponse(id, true, { ok: false, reason: 'busy' });
            break;
          }
          const transport = this.createLoginTransport();
          const flowController = this.loginAbort;
          // Drive the flow async — it emits login_step events as it goes and a
          // terminal `done` step on completion. Respond `ok` immediately.
          orchestrator
            .runLogin(command.providerId, transport)
            .catch((error: unknown) => {
              if (error instanceof LoginBusyError) {
                return;
              }
              console.error('[WsHandler] login flow error:', error);
            })
            .finally(() => {
              // Settle any inputs still outstanding when the flow ends for a
              // reason other than a client cancel (provider-side timeout,
              // network error during the manual-input race) so the promises pi
              // awaited don't dangle, and clear the now-completed controller.
              this.settlePendingLoginInputs();
              if (this.loginAbort === flowController) {
                this.loginAbort = null;
              }
            });
          this.sendResponse(id, true, { ok: true });
          break;
        }

        case 'login_input': {
          const pending = this.pendingLoginInputs.get(command.requestId);
          if (pending) {
            this.pendingLoginInputs.delete(command.requestId);
            pending.resolve(command.value);
          }
          this.sendResponse(id, true);
          break;
        }

        case 'login_cancel': {
          this.loginAbort?.abort();
          this.settlePendingLoginInputs('login cancelled');
          this.sendResponse(id, true);
          break;
        }

        case 'logout': {
          await this.sessionManager.getLoginOrchestrator().logout(command.providerId);
          this.sendResponse(id, true, { ok: true });
          break;
        }

        default: {
          this.sendResponse(id, false, undefined, `Unknown command type: ${(command as { type: string }).type}`);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[WsHandler] Error handling command ${parsed.type}:`, message);
      this.sendResponse(id, false, error instanceof SessionAbortError ? error.drafts : undefined, message);
    }
  }

  private viewObserverFor(slot: ManagedSlot): SubagentViewObserver {
    let observer = this.viewObservers.get(slot);
    if (!observer) {
      observer = {
        clientId: this.clientId,
        projectSnapshot: this.projectSnapshot,
        deliver: (change, path, incarnation, viewCursor, viewGeneration) => this.sendSubagentViewChange(slot, change, path, incarnation, viewCursor, viewGeneration),
      };
      this.viewObservers.set(slot, observer);
    }
    return observer;
  }

  private trackOpenViewPath(slot: ManagedSlot, path: ReadonlyArray<string>): void {
    let paths = this.openViewPaths.get(slot);
    if (!paths) {
      paths = new Set();
      this.openViewPaths.set(slot, paths);
    }
    paths.add(JSON.stringify(path));
  }

  private untrackOpenViewPath(slot: ManagedSlot, path: ReadonlyArray<string>): void {
    const paths = this.openViewPaths.get(slot);
    if (paths) {
      paths.delete(JSON.stringify(path));
      if (paths.size === 0) {
        this.openViewPaths.delete(slot);
        this.viewObservers.delete(slot);
      }
    } else {
      this.viewObservers.delete(slot);
    }
  }

  /** Drop strong references to a closed/archived/deleted root slot. */
  forgetClosedSlot(slot: ManagedSlot): void {
    for (const [key, watch] of this.stepWatches) {
      if (watch.slot === slot) {
        watch.controller.abort();
        this.stepWatches.delete(key);
      }
    }
    this.viewObservers.delete(slot);
    this.openViewPaths.delete(slot);
  }

  private forgetClosedSessionId(sessionId: string): void {
    for (const slot of this.observedSlots()) {
      if (slot.sessionState?.id === sessionId) {
        this.forgetClosedSlot(slot);
      }
    }
  }

  private observedSlots(): Set<ManagedSlot> {
    return new Set([...this.viewObservers.keys(), ...Array.from(this.stepWatches.values(), (watch) => watch.slot)]);
  }

  /** Detach this connection's child views on one root. */
  private async detachViewObserver(slot: ManagedSlot): Promise<void> {
    const observer = this.viewObservers.get(slot);
    this.forgetClosedSlot(slot);
    if (observer) {
      await slot.subagentHost?.detachObserver(observer);
    }
  }

  private makeSubagentViewSnapshot(
    rootSessionId: string,
    path: ReadonlyArray<string>,
    incarnation: string,
    viewGeneration: string,
    snapshot: FullResyncEvent & { cursor: number },
  ): SubagentViewSnapshot {
    const { cursor, ...state } = snapshot;
    return {
      ...state,
      type: 'subagent_view_snapshot',
      sessionId: rootSessionId,
      childSessionId: snapshot.state.sessionId,
      path,
      incarnation,
      viewCursor: cursor,
      viewGeneration,
    };
  }

  private sendSubagentViewChange(
    slot: ManagedSlot,
    change: SubagentViewChange,
    path: ReadonlyArray<string>,
    incarnation: string,
    viewCursor: number,
    viewGeneration: string,
  ): boolean {
    const rootSessionId = slot.sessionState.id;
    if (change.type === 'generation') {
      return this.sendEvent({
        type: 'subagent_view_generation',
        sessionId: rootSessionId,
        childSessionId: change.childSessionId,
        path,
        incarnation,
        viewGeneration,
      } satisfies SubagentViewGenerationEvent);
    }
    if (change.type === 'snapshot') {
      return sendFullResync(
        { ...change.snapshot, type: 'full_resync', sessionId: change.snapshot.state.sessionId },
        (event) => this.sendSubagentViewChange(slot, { type: 'event', event }, path, incarnation, viewCursor, viewGeneration),
        this.projectSnapshot,
      );
    }
    if (change.type === 'event') {
      if (change.event.type === 'full_resync') {
        return this.sendEvent(
          this.makeSubagentViewSnapshot(rootSessionId, path, incarnation, viewGeneration, {
            ...change.event,
            cursor: viewCursor,
          }),
        );
      }
      return this.sendEvent({
        type: 'subagent_view_event',
        sessionId: rootSessionId,
        childSessionId: change.event.sessionId,
        path,
        incarnation,
        viewCursor,
        viewGeneration,
        event: change.event,
      } satisfies SubagentViewEvent);
    }
    this.untrackOpenViewPath(slot, path);
    return this.sendEvent({ type: 'subagent_view_closed', sessionId: rootSessionId, path, incarnation, reason: change.reason } satisfies SubagentViewClosedEvent);
  }

  private async handleSubagentCommand(command: SubagentCommand, id: CommandId, promptWireBytes?: number): Promise<void> {
    this.assertCurrentConnection();
    const slot = this.sessionManager.getSession(command.sessionId);
    if (!slot) {
      throw new Error(`Session not found: ${command.sessionId}`);
    }
    if (isSlotClosing(slot)) {
      throw new Error('Session is closing');
    }
    const host = slot.subagentHost;

    if (command.type === 'subagent_watch_step') {
      if (
        !this.isAttachedTo(slot) ||
        !Array.isArray(command.path) ||
        typeof command.watchId !== 'string' ||
        !command.watchId ||
        command.watchId.length > 128 ||
        typeof command.enabled !== 'boolean'
      ) {
        throw new Error('Invalid subagent step watch');
      }
      const key = JSON.stringify([command.sessionId, command.path]);
      const previous = this.stepWatches.get(key);
      if (previous && (command.enabled || previous.id === command.watchId)) {
        previous.controller.abort();
        this.stepWatches.delete(key);
      }
      if (command.enabled && host) {
        const controller = new AbortController();
        const watch = { slot, id: command.watchId, controller };
        this.stepWatches.set(key, watch);
        try {
          await host.watchStep(command, controller.signal, (step) => {
            if (this.stepWatches.get(key) === watch && this.isAttachedTo(slot)) {
              this.sendEvent({ type: 'subagent_step', sessionId: command.sessionId, watchId: watch.id, step });
            }
          });
        } catch (error) {
          controller.abort();
          if (this.stepWatches.get(key) === watch) {
            this.stepWatches.delete(key);
          }
          throw error;
        }
      }
      this.sendResponse(id, true);
      return;
    }

    if (command.type === 'subagent_open_view') {
      let opened: SubagentOpenViewResponseData;
      if (!host) {
        this.sendResponse(id, false, undefined, 'subagent_view_retry');
        return;
      }
      const observer = this.viewObserverFor(slot);
      this.trackOpenViewPath(slot, command.path);
      try {
        opened = await host.openView(
          observer,
          command.path,
          command.viewCursor,
          async (childSessionId) => {
            this.assertCurrentConnection();
            await this.linkViewForUser(slot.sessionState.id, command.path, childSessionId);
          },
          command.viewGeneration,
        );
      } catch (error) {
        this.untrackOpenViewPath(slot, command.path);
        // Only a ready provider without the path is a final answer. Every
        // other failure keeps the user's view, so a transient state can
        // never remove it from their devices.
        console.error('[WsHandler] Child view open failed:', error);
        this.sendResponse(id, false, undefined, subagentViewErrorCode(error) ?? (error instanceof Error ? error.message : String(error)));
        return;
      }
      if (!this.isCurrentConnection()) {
        this.untrackOpenViewPath(slot, command.path);
        await host.closeView(observer, command.path).catch(() => undefined);
        return;
      }
      this.sendResponse(id, true, opened);
      return;
    }

    if (command.type === 'subagent_close_view') {
      const unlink = () => this.unlinkViewForUser(slot.sessionState.id, command.path);
      const observer = this.viewObservers.get(slot);
      if (host && observer) {
        await host.closeView(observer, command.path, unlink);
      } else {
        await unlink();
      }
      this.untrackOpenViewPath(slot, command.path);
      this.sendResponse(id, true);
      return;
    }

    if (!host) {
      throw new Error('Subagent provider is not available for this conversation');
    }

    if (command.type === 'subagent_board_read' || command.type === 'subagent_board_post') {
      if (!this.isAttachedTo(slot)) {
        throw new Error('Open the conversation before using its subagent boards');
      }
      if (!host.boards) {
        throw new Error('Subagent boards are not available for this conversation');
      }
      if (command.type === 'subagent_board_read') {
        const posts = host.boards.read(command);
        this.sendResponse(id, true, { posts } satisfies SubagentBoardReadResponseData);
      } else {
        const post = await host.boards.post(command);
        this.sendResponse(id, true, { post } satisfies SubagentBoardPostResponseData);
      }
      return;
    }

    if (command.type === 'subagent_stop') {
      await host.stop({ path: command.path, incarnation: command.incarnation, expectedSessionId: command.expectedSessionId });
      this.sendResponse(id, true);
      return;
    }

    if (command.type === 'subagent_set_hold') {
      await host.setHold({ path: command.path, incarnation: command.incarnation, held: command.held });
      this.sendResponse(id, true);
      return;
    }

    if (command.type === 'subagent_teardown') {
      const result = await host.teardown({ path: command.path, incarnation: command.incarnation });
      this.sendResponse(id, true, result);
      return;
    }

    if (command.type === 'subagent_resurrect') {
      const resurrectBase = {
        sessionId: command.savedSessionId,
        parentPath: command.parentPath,
        localId: command.localId,
        task: command.task,
        channels: command.channels ?? [],
      };
      const result = await host.resurrect(command.model !== undefined ? { ...resurrectBase, model: command.model } : resurrectBase);
      this.sendResponse(id, true, result);
      return;
    }

    const { type, sessionId, path, incarnation, expectedSessionId, ...fields } = command;
    const view = { path, incarnation, expectedSessionId };
    const relay = { ...fields, sessionId, type: type.slice('subagent_'.length) };
    if (!isAddressedSessionSurfaceCommand(relay)) {
      throw new Error(`Invalid subagent surface command: ${type}`);
    }
    const { sessionId: _sessionId, ...surfaceCommand } = relay;
    // Child queues belong to the borrowed child surface. Never pass the root
    // ledger, because child queue updates do not reconcile against it.
    const caller: SessionSurfaceCallerContext = { clientId: this.clientId, promptWireBytes, recap: this.recapAccess(slot) };
    const observer = this.viewObserverFor(slot);
    const result = await host.dispatch(observer, view, surfaceCommand, caller);
    this.sendSurfaceResponse(id, result);
  }

  private recapAccess(slot: ManagedSlot): SessionSurfaceCallerContext['recap'] {
    if (!this.userProfiles) {
      return undefined;
    }
    return createRecapAccess(this.user, this.userProfiles, () => ({
      modelRuntime: slot.session.modelRuntime,
      recapModel: this.globalSettings?.configRuntime?.snapshot().recapModel,
    }));
  }

  private sendSurfaceResponse(id: CommandId, data: unknown): void {
    if (isGetTreeResponseData(data)) {
      this.sendTreeResponse(id.value, data);
    } else {
      this.sendResponse(id, true, data);
    }
  }

  private unparkAfterSubmission(sessionId: string): void {
    void this.globalSettings?.rotation?.messageSent(this.user, sessionId).catch((error: unknown) => {
      console.warn('[WsHandler] Could not unpark session after submission', error);
    });
  }

  private externalRecapAccess() {
    const modelRuntime = this.sessionManager.getModelRuntime?.();
    if (!this.userProfiles || !modelRuntime) {
      return undefined;
    }
    return createExternalRecapAccess(this.user, this.userProfiles, () => ({
      modelRuntime,
      recapModel: this.globalSettings?.configRuntime?.snapshot().recapModel,
    }));
  }

  private async dispatchRootSurfaceCommand(slot: ManagedSlot | ExternalSlot, command: PimoteCommand, promptWireBytes?: number): Promise<SessionSurfaceCommandResult> {
    if (!isAddressedSessionSurfaceCommand(command)) {
      throw new Error(`Unsupported session surface command: ${command.type}`);
    }
    const { sessionId, ...surfaceCommand } = command;
    let delivery: SessionSurfaceCommand = surfaceCommand;
    let route;
    if (
      this.conversations &&
      (surfaceCommand.type === 'prompt' || surfaceCommand.type === 'steer' || surfaceCommand.type === 'follow_up' || surfaceCommand.type === 'submit_chat_message') &&
      !(surfaceCommand.type === 'submit_chat_message' && surfaceCommand.delivery === 'nextTurn') &&
      !/^[!/]/.test(surfaceCommand.message.trimStart()) &&
      ('sessionState' in slot ? this.isAttachedTo(slot) : slot.isAttached(this))
    ) {
      route = await this.conversations.address(sessionId, this.user, surfaceCommand.message);
      if (!('sessionState' in slot) && !slot.isAttached(this)) {
        throw new Error('Open the external session before sending commands');
      }
      if (route?.invitesGuest && 'images' in surfaceCommand && surfaceCommand.images?.length) {
        throw new Error('Guest Agents cannot receive images. Remove the image or send it to the coding agent.');
      }
      if (route?.passive) {
        if (surfaceCommand.type === 'submit_chat_message' && surfaceCommand.archiveAfterReplyRevision !== undefined) {
          throw new Error('Cannot archive after a mention');
        }
        delivery = { ...surfaceCommand, type: 'submit_chat_message', delivery: 'nextTurn' };
      }
    }
    const address = { chatAuthor: route?.passive ? route.author : undefined, chatRequestId: route?.requestId };
    const result =
      'sessionState' in slot
        ? await this.dispatchNativeCommand(slot, delivery, address, promptWireBytes)
        : await dispatchExternalCommand(slot, delivery, this, this.user, this.externalRecapAccess(), address);
    if (route) {
      await this.globalSettings?.rotation?.messageSent(this.user, sessionId);
      await route.accepted();
    } else if (surfaceCommand.type === 'compact') {
      await this.globalSettings?.rotation?.unpark?.(this.user, sessionId);
    } else if (['submit_chat_message', 'prompt', 'steer', 'follow_up'].includes(surfaceCommand.type)) {
      this.unparkAfterSubmission(sessionId);
    }
    return result;
  }

  private async dispatchNativeCommand(
    slot: ManagedSlot,
    surfaceCommand: SessionSurfaceCommand,
    address: Pick<SessionSurfaceCallerContext, 'chatAuthor' | 'chatRequestId'>,
    promptWireBytes?: number,
  ): Promise<SessionSurfaceCommandResult> {
    const surface = slot.sessionSurface;
    if (!surface) {
      throw new Error('Session surface is not available');
    }
    const caller: SessionSurfaceCallerContext = {
      clientId: this.clientId,
      username: this.user,
      isAttached: () => !isSlotClosing(slot) && this.isAttachedTo(slot),
      promptWireBytes,
      recap: this.recapAccess(slot),
      ...address,
    };
    if (surfaceCommand.type === 'navigate_tree') {
      return runSlotLifecycle(slot, 'reset', async () => {
        slot.sessionState.treeNavigationInProgress = true;
        slot.sessionState.treeNavigationSummarizing = surfaceCommand.summarize === true;
        try {
          const targetId = surface.history.actionTarget(surfaceCommand.targetId);
          const result = await surface.dispatch({ ...surfaceCommand, targetId }, caller);
          slot.sessionState.treeNavigationInProgress = false;
          slot.sessionState.treeNavigationSummarizing = false;
          if (!isCancelledResult(result)) {
            await this.sessionManager.applySessionReset(slot);
          }
          return result;
        } finally {
          slot.sessionState.treeNavigationInProgress = false;
          slot.sessionState.treeNavigationSummarizing = false;
        }
      });
    }
    const result = await surface.dispatch(surfaceCommand, caller);
    if (['set_model', 'cycle_model', 'set_thinking_level', 'cycle_thinking_level', 'set_auto_compaction'].includes(surfaceCommand.type)) {
      this.sendSessionSettingsToObservers(slot.sessionState.id, slot);
    }
    return result;
  }

  private async reopenExternalSession(sessions: ExternalSessions, sessionId: string, requestedPath?: string): Promise<ExternalSlot> {
    const workspacePath = sessions.getSummary(sessionId)?.cwd;
    if (!workspacePath) {
      throw new Error('External session not found.');
    }
    const tasks = this.globalSettings?.taskWorkspaces;
    if (requestedPath !== undefined && requestedPath !== workspacePath && (tasks?.getByPath(workspacePath) || tasks?.getByPath(requestedPath))) {
      throw new Error('The conversation does not belong to this task workspace.');
    }
    await this.assertCodingTarget(sessionId, workspacePath);
    return withWorkspaceOpen(tasks, workspacePath, () => sessions.reopen(sessionId));
  }

  private async isAgentHome(path: string): Promise<boolean> {
    return resolve(path) === this.managerRoot || !!(await this.sessionManager.agentFolder?.(path));
  }

  private async assertCodingTarget(sessionId: string, workspacePath?: string): Promise<void> {
    const target =
      workspacePath ??
      this.externalSessions?.getSummary(sessionId)?.cwd ??
      this.sessionManager.getSession(sessionId)?.workspacePath ??
      this.userProfiles?.get(this.user).find((ref) => ref.sessionId === sessionId)?.workspacePath;
    if (target) {
      this.hiddenManager?.assertPath(target);
      if (await this.isAgentHome(target)) {
        throw new Error('Agent homes have one pinned conversation.');
      }
    }
  }

  private async newSessionTarget(command: OpenSessionCommand): Promise<CreationTarget> {
    const { workspacePath, harnessId, provider, modelId } = command;
    if (workspacePath && (await this.isAgentHome(workspacePath))) {
      if (harnessId !== undefined && harnessId !== NATIVE_HARNESS_ID) {
        throw new Error('Agent homes have one pinned conversation.');
      }
      return { harnessId: NATIVE_HARNESS_ID };
    }
    return this.conversationOrchestrator?.resolveDefaultCreationTarget({ harnessId, provider, modelId }) ?? { harnessId: harnessId ?? NATIVE_HARNESS_ID, provider, modelId };
  }

  private async openExternalSession(id: CommandId, command: OpenSessionCommand, thinkingLevel?: string, detachId?: string): Promise<void> {
    const sessions = this.externalSessions;
    if (!sessions) {
      throw new Error('External harnesses are not available');
    }
    const existing = command.sessionId;
    const wasLive = existing !== undefined && sessions.getLive(existing) !== undefined;
    let slot: ExternalSlot;
    if (existing) {
      slot = await this.reopenExternalSession(sessions, existing, command.workspacePath);
    } else {
      const workspacePath = command.workspacePath;
      const harnessId = command.harnessId;
      if (!workspacePath || typeof harnessId !== 'string' || !harnessId) {
        throw new Error('Choose a workspace and a registered harness');
      }
      const tasks = this.globalSettings?.taskWorkspaces;
      slot = await withWorkspaceOpen(tasks, workspacePath, async () => {
        await prepareExternalWorkspace(workspacePath, this.workspaceRegistry, this.repoIndex, tasks, this.sessionManager);
        return sessions.create(workspacePath, harnessId, { modelId: command.modelId, thinkingLevel });
      });
    }
    const { id: sessionId, workspacePath } = slot;
    if (command.transcript) {
      this.windowedSessions.add(sessionId);
    } else {
      this.windowedSessions.delete(sessionId);
    }
    const workspace = await this.resolveWorkspaceInfo(workspacePath);
    await this.linkSessionForUser(sessionId, workspacePath);
    this.attachExternalSlot(slot);
    const restoreMode = existing || command.transcript ? this.syncExternalSlot(slot, wasLive, command) : undefined;
    const snapshot = restoreMode ? undefined : slot.sync().snapshot;
    if (detachId) {
      await this.detachSessionForUser(detachId);
    }
    this.sendResponse(id, true, {
      sessionId,
      workspacePath,
      workspace,
      meta: slot.meta(),
      commands: [],
      restoreMode: existing ? restoreMode : undefined,
      initialSnapshot: snapshot && { ...snapshot, type: 'full_resync', sessionId },
    });
    if (!existing) {
      WsHandler.broadcastExternalOpened(slot, workspace, this.clientRegistry, { user: this.user, excludeClientId: this.clientId });
    }
    this.sendExternalSupplementalState(slot);
  }

  private attachExternalSlot(slot: ExternalSlot): void {
    this.assertCurrentConnection();
    if (this.externalSessions?.getLive(slot.id) !== slot) {
      throw new Error('The external runtime closed while opening');
    }
    slot.attach(
      this,
      (event) => this.sendEvent(event),
      this.user,
      (reason) => this.resyncExternalSlot(slot, reason),
    );
    this.subscribedSessions.add(slot.id);
  }

  private resyncExternalSlot(slot: ExternalSlot, reason?: FullResyncEvent['reason']): void {
    if (!this.isCurrentConnection() || !slot.isAttached(this)) {
      return;
    }
    if (this.windowedSessions.has(slot.id)) {
      const synced = slot.sync(undefined, undefined, {});
      if (synced.transcript) {
        this.sendEvent(reason === undefined ? synced.transcript : { ...synced.transcript, reason });
      }
      return;
    }
    const snapshot = slot.sync().snapshot;
    if (snapshot) {
      const resync: FullResyncEvent = { ...snapshot, type: 'full_resync', sessionId: slot.id };
      if (reason) {
        resync.reason = reason;
      }
      sendFullResync(resync, (event) => this.sendEvent(event), this.projectSnapshot);
    }
  }

  async reattachAfterHarnessSwitch(event: HarnessSwitchedEvent): Promise<void> {
    if (!this.isCurrentConnection() || !this.subscribedSessions.has(event.sessionId)) {
      return;
    }
    const { sessionId, toHarnessId, compacted, summary } = event;
    const windowed = this.windowedSessions.has(sessionId);
    const reason: FullResyncEvent['reason'] | undefined = compacted ? 'compaction' : undefined;

    if (toHarnessId === NATIVE_HARNESS_ID) {
      const slot = this.sessionManager.getSession(sessionId);
      if (!slot) {
        return;
      }
      const observer = this.makeSessionObserver(slot);
      observer.windowed = windowed;
      await this.claimSession(sessionId, slot, true, observer);
      const meta = makeSessionMeta(slot.session, this.sessionManager.getLastKnownGitBranch(sessionId), this.sessionManager.getLastKnownGitScope?.(sessionId));
      if (compacted) {
        this.sendEvent({
          type: 'auto_compaction_end',
          sessionId,
          result: { summary: summary ?? '' },
          aborted: false,
          willRetry: false,
          meta,
          cursor: slot.sessionState.eventBuffer.currentCursor,
          timestamp: new Date().toISOString(),
        });
      }
      this.sendSessionBaseline(sessionId, slot, reason);
      this.sendEvent(this.makeSessionCommandsEvent(sessionId, slot));
      return;
    }

    const slot = this.externalSessions?.getLive(sessionId);
    if (!slot) {
      return;
    }
    this.attachExternalSlot(slot);
    if (compacted) {
      this.sendEvent({
        type: 'auto_compaction_end',
        sessionId,
        result: { summary: summary ?? '' },
        aborted: false,
        willRetry: false,
        meta: slot.meta(),
        cursor: slot.sync().cursor,
        timestamp: new Date().toISOString(),
      });
    }
    this.resyncExternalSlot(slot, reason);
    this.sendExternalSupplementalState(slot);
    this.sendEvent({ type: 'session_commands_changed', sessionId, commands: [] });
  }

  hasSubscribedSession(sessionId: string): boolean {
    return this.subscribedSessions.has(sessionId);
  }

  private syncExternalSlot(slot: ExternalSlot, wasLive: boolean, command?: OpenSessionCommand): RestoreMode {
    const gate = new SessionEventGate((event) => this.sendEvent(event), this.projectSnapshot);
    try {
      return gate.synchronize(slot, this.clientId, command?.lastCursor, wasLive ? 'full_resync_no_cursor' : 'disk_full_resync', command?.lastReplayId, command?.transcript).mode;
    } catch (error) {
      slot.detach(this);
      this.subscribedSessions.delete(slot.id);
      throw error;
    }
  }

  private sendExternalSupplementalState(slot: ExternalSlot): void {
    for (const event of slot.deliverySnapshot()) {
      this.sendEvent(event);
    }
    slot.restoreFollowUpDraft(this);
    for (const dialog of slot.pendingDialogs()) {
      this.sendEvent(dialog);
    }
  }

  private async requireExternalSlot(sessions: ExternalSessions, sessionId: string, command: PimoteCommand): Promise<ExternalSlot> {
    let slot = sessions.getLive(sessionId);
    if (!slot?.isAttached(this) && this.subscribedSessions.has(sessionId) && command.type !== 'abort') {
      const wasLive = slot !== undefined;
      slot = await this.reopenExternalSession(sessions, sessionId);
      if (!this.subscribedSessions.has(sessionId)) {
        throw new Error('Open the external session before sending commands');
      }
      this.attachExternalSlot(slot);
      this.syncExternalSlot(slot, wasLive);
      this.sendExternalSupplementalState(slot);
    }
    if (!slot?.isAttached(this)) {
      throw new Error('Open the external session before sending commands');
    }
    return slot;
  }

  private async unlinkExternalSession(sessionId: string, reason?: SessionClosedEvent['reason']): Promise<void> {
    await WsHandler.unlinkExternalSessionForObservers(sessionId, this.clientRegistry, this.userProfiles, reason);
  }

  static async unlinkExternalSessionForObservers(sessionId: string, clients: ClientRegistry, profiles?: UserProfiles, reason?: SessionClosedEvent['reason']): Promise<void> {
    for (const handler of clients.values()) {
      if (handler.subscribedSessions.has(sessionId)) {
        handler.sendSessionClosedEvent(sessionId, reason);
      }
    }
    await WsHandler.unlinkSessionProfiles(sessionId, clients, profiles, reason);
  }

  private static async unlinkSessionProfiles(sessionId: string, clients: ClientRegistry, profiles?: UserProfiles, reason?: SessionClosedEvent['reason']): Promise<void> {
    if (!profiles) {
      return;
    }
    const archived = reason === 'archived';
    for (const user of await profiles.unlinkAll(sessionId, archived ? 'archive' : undefined)) {
      WsHandler.broadcastUserSessionsChanged(profiles, clients, user);
      if (archived) {
        WsHandler.sendToUser(clients, user, { type: 'rotation_changed' });
      }
    }
  }

  private async handleSessionCommand(command: PimoteCommand, id: CommandId, promptWireBytes?: number): Promise<void> {
    const sessionId = command.sessionId;
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    if (isTeamSessionId(sessionId)) {
      if (command.type === 'prompt' || command.type === 'submit_chat_message') {
        this.assertCurrentConnection();
        if (!this.conversations || !this.boardObservers.has(sessionId)) {
          throw new Error('Open the Team board first');
        }
        if (
          !isAddressedSessionSurfaceCommand(command) ||
          command.images?.length ||
          (command.type === 'submit_chat_message' && (command.delivery === 'nextTurn' || command.archiveAfterReplyRevision !== undefined))
        ) {
          throw new Error('Team boards accept immediate text messages only');
        }
        promptInputBytes({ ...command, type: 'submit_chat_message' }, promptWireBytes);
        await this.conversations.postTeam(sessionId, this.user, command.message);
        this.sendResponse(id, true, { outcome: 'handled' });
      } else {
        const board = this.readBoard(sessionId);
        switch (command.type) {
          case 'get_state':
            this.sendResponse(id, true, { state: board.state() });
            break;
          case 'get_messages':
            this.sendResponse(id, true, board.tail());
            break;
          case 'get_session_meta':
            this.sendResponse(id, true, { meta: boardMeta });
            break;
          case 'get_commands':
            this.sendResponse(id, true, { commands: [] });
            break;
          default:
            throw new Error(`${command.type} is not supported for Team boards`);
        }
      }
      return;
    }
    if (isAgentSessionId(sessionId)) {
      const observer = this.agentObservers.get(sessionId);
      if (!observer || !this.isCurrentConnection()) {
        throw new Error('Open the Agent conversation first');
      }
      const submitting = ['prompt', 'submit_chat_message', 'steer', 'follow_up'].includes(command.type);
      if (submitting && !isAddressedSessionSurfaceCommand(command)) {
        throw new Error('Invalid Agent message');
      }
      const route =
        submitting && this.conversations && 'message' in command && typeof command.message === 'string'
          ? await this.conversations.address(sessionId, this.user, command.message, 'clientMessageId' in command ? command.clientMessageId : undefined)
          : undefined;
      const data = await observer.dispatch(command, promptWireBytes, route);
      await route?.accepted();
      if (submitting) {
        this.unparkAfterSubmission(sessionId);
      }
      this.sendResponse(id, true, data);
      return;
    }
    if (this.conversationOrchestrator) {
      if ((command.type === 'get_tree' || command.type === 'navigate_tree') && !this.hasSubscribedSession(sessionId) && (await this.conversationOrchestrator.hasTree(sessionId))) {
        throw new Error('Open the conversation before accessing its tree.');
      }
      if (command.type === 'get_tree') {
        const tree = await this.conversationOrchestrator.getTree(sessionId);
        if (tree) {
          this.sendSurfaceResponse(id, tree);
          return;
        }
      } else if (command.type === 'navigate_tree' && (await this.conversationOrchestrator.hasTree(sessionId))) {
        if (!isNonemptyString(command.targetId)) {
          throw new Error('targetId is required');
        }
        const result = await this.conversationOrchestrator.navigateTree(sessionId, command.targetId, {
          summarize: command.summarize,
          customInstructions: command.customInstructions,
          replaceInstructions: command.replaceInstructions,
          label: command.label,
        });
        if (result) {
          this.sendResponse(id, true, result);
          return;
        }
      }
    }
    if (this.externalSessions?.has(sessionId)) {
      const external = await this.requireExternalSlot(this.externalSessions, sessionId, command);
      if (command.type === 'fork_conversation') {
        if (!isNonemptyString(command.entryId)) {
          throw new Error('entryId is required');
        }
        await this.assertCodingTarget(sessionId, external.workspacePath);
        this.sendResponse(id, true, await this.externalSessions.forkConversation(sessionId, command.entryId));
        return;
      }
      this.sendSurfaceResponse(id, await this.dispatchRootSurfaceCommand(external, command, promptWireBytes));
      return;
    }
    const slot = this.sessionManager.getSession(sessionId);
    if (!slot) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (isSlotClosing(slot)) {
      throw new Error('Session is closing');
    }
    if (isChatCommand(command)) {
      if (!isAddressedSessionSurfaceCommand(command)) {
        throw new Error(`Invalid chat command: ${command.type}`);
      }
      if (!this.isAttachedTo(slot)) {
        throw new Error('Open the conversation before using its chat');
      }
    }
    const canRunSlash =
      command.type === 'prompt' || command.type === 'steer' || command.type === 'follow_up' || (command.type === 'submit_chat_message' && command.delivery !== 'nextTurn');
    if (canRunSlash) {
      const text = command.message.trim();
      const special = text === '/reload' ? 'reload' : isForwardedNew(text) ? 'new' : undefined;
      if (special) {
        await this.dispatchPimoteSlashCommand(id, sessionId, slot, special);
        return;
      }
    }

    switch (command.type) {
      case 'new_session': {
        const result = await runSlotLifecycle(slot, 'reset', () => slot.runtime.newSession());
        this.sendResponse(id, true, { success: !result.cancelled });
        return;
      }
      case 'set_session_name':
        slot.session.setSessionName(command.name);
        this.sendResponse(id, true);
        return;
      case 'fork': {
        if (!command.entryId) {
          throw new Error('entryId is required');
        }
        let workspacePath = slot.workspacePath;
        if (command.workspacePath !== undefined) {
          if (typeof command.workspacePath !== 'string' || !isAbsolute(command.workspacePath) || command.workspacePath.includes('\0')) {
            throw new Error('Enter an absolute working directory path.');
          }
          workspacePath = resolve(command.workspacePath);
        }
        const windowed = slot.observers.get(this.clientId)?.windowed;
        const result = await runSlotLifecycle(slot, 'reset', async () => {
          if (workspacePath !== slot.workspacePath) {
            await this.runOpenHooks(workspacePath);
          }
          return this.sessionManager.forkSession(slot, slot.sessionSurface?.history.actionTarget(command.entryId) ?? command.entryId, workspacePath);
        });
        if (result.cancelled) {
          this.sendResponse(id, true, result);
          return;
        }
        const attached = await this.attachCreatedSession(result.sessionId, windowed ? {} : undefined);
        this.sendResponse(id, true, { ...attached, ...result });
        const forkedSlot = this.sessionManager.getSession(attached.sessionId);
        if (forkedSlot && !windowed) {
          this.sendSessionBaseline(attached.sessionId, forkedSlot);
        }
        await this.sendConflictEventIfNeeded(attached.sessionId, attached.workspacePath);
        return;
      }
      default:
        this.sendSurfaceResponse(id, await this.dispatchRootSurfaceCommand(slot, command, promptWireBytes));
    }
  }

  /** Dispatch slash commands owned by Pimote before pi can queue them as text. */
  private async dispatchPimoteSlashCommand(id: CommandId, sessionId: string, slot: ManagedSlot, command: 'new' | 'reload'): Promise<void> {
    if (command === 'new') {
      // A forwarded /new never dispatches to pi. Run the composer's additive
      // sequence: a fresh session in this workspace opened and linked for the
      // acting user, then their user-level detach of the old id. The old slot
      // stays live for its other holders. This actor intercepted nothing
      // locally, so the detach broadcast excludes no one and the response
      // carries the new session pointer — otherwise the actor would display a
      // session it no longer receives until its next reconnect.
      const oldId = slot.sessionState.id;
      const open: OpenSessionCommand = { type: 'open_session', workspacePath: slot.workspacePath, transcript: slot.observers.get(this.clientId)?.windowed ? {} : undefined };
      const target = await this.newSessionTarget(open);
      if (target.harnessId !== NATIVE_HARNESS_ID) {
        await this.openExternalSession(id, { ...open, ...target }, target.thinkingLevel, oldId);
        return;
      }
      const created = await this.openNewSessionInWorkspace(slot.workspacePath, open.transcript, target);
      await this.detachSessionForUser(oldId);
      this.sendResponse(id, true, { sessionId: created.sessionId, workspacePath: created.workspacePath });
      await this.sendConflictEventIfNeeded(created.sessionId, created.workspacePath);
      return;
    }

    if (slot.session.isStreaming || slot.session.isCompacting) {
      // Pi refuses a reload that lands on a live run or compaction. Answer
      // now and reload at the next idle boundary.
      this.sendResponse(id, true);
      this.deferReloadUntilIdle(sessionId, slot);
      return;
    }
    await this.reloadSession(sessionId, slot);
    this.sendResponse(id, true);
  }

  private makeSessionObserver(slot: ManagedSlot): SessionObserver {
    return {
      ws: this.ws,
      clientId: this.clientId,
      username: this.user,
      cursor: slot.sessionState.eventBuffer.currentCursor,
      onSessionReset: (s, outcome, isFirstObserver, shared) => this.handleSessionReset(s, outcome, isFirstObserver, shared),
    };
  }

  async claimSession(sessionId: string, slot: ManagedSlot, restoreUi = true, observer = this.makeSessionObserver(slot)): Promise<void> {
    this.assertCurrentConnection();
    this.hiddenManager?.assertPath(slot.workspacePath);
    await this.sessionManager.attachObserver(sessionId, observer);
    if (!this.isCurrentConnection()) {
      if (slot.observers.get(this.clientId) === observer) {
        this.sessionManager.detachObserver(sessionId, this.clientId, observer.ws);
      }
      throw new Error('WebSocket is no longer connected');
    }
    this.subscribedSessions.add(sessionId);

    // Note: do NOT touch `idleSince`. Idleness is an agent-level concept driven by
    // agent_start/agent_settled — attaching an observer does not extend its clock.
    if (restoreUi) {
      this.sendSubagentSnapshot(slot);
      this.replayRootUi(slot);
      slot.sessionSurface?.restoreQueuedDrafts(this.clientId);
    }
  }

  private replayRootUi(slot: ManagedSlot): void {
    replaySlotPendingUiRequests(slot, (event) => this.sendEvent(event), this.user);
    this.sendSilentDownloadSnapshot(slot);
    requestSlotPanelResync(slot, 'claim');
  }

  private liveSessionAccess(sessionId: string) {
    const external = this.externalSessions?.getLive(sessionId);
    if (external) {
      const info = external.summary();
      return {
        workspacePath: external.workspacePath,
        sessionName: info.name ?? '',
        archived: info.archived === true,
        isAttached: (handler: WsHandler) => handler.isCurrentConnection() && external.isAttached(handler),
        attachedUsers: () => external.attachedUsers(),
        subagentPaths: undefined as ReadonlyArray<ReadonlyArray<string>> | undefined,
      };
    }
    const slot = this.sessionManager.getSession(sessionId);
    if (!slot || isSlotClosing(slot)) {
      return undefined;
    }
    return {
      workspacePath: slot.workspacePath,
      sessionName: slot.session.sessionName ?? '',
      archived: !!(slot.session.sessionFile && this.sessionMetadataStore.isArchived(slot.session.sessionFile)),
      isAttached: (handler: WsHandler) => handler.isAttachedTo(slot),
      attachedUsers: () => {
        const users = new Set<string>();
        for (const observer of slot.observers.values()) {
          const connection = this.clientRegistry.get(observer.clientId);
          if (connection?.isAttachedTo(slot)) {
            users.add(connection.user);
          }
        }
        return [...users];
      },
      subagentPaths: slot.subagentHost?.snapshot().nodes.map(({ path }) => path),
    };
  }

  private sessionInvitees(sessionId: string) {
    this.assertCurrentConnection();
    const access = this.liveSessionAccess(sessionId);
    if (!access || access.archived) {
      throw new Error('This conversation is no longer available.');
    }
    const members = new Set(access.attachedUsers());
    const isMember = (user: string): boolean => members.has(user) || !!this.userProfiles?.get(user).some((ref) => ref.sessionId === sessionId);
    if (!isMember(this.user)) {
      throw new Error('Open this conversation before inviting another user.');
    }
    const recipients = new Map<string, Array<WsHandler>>();
    for (const connection of this.clientRegistry.values()) {
      if (
        !connection.acceptsSessionInvites ||
        (connection.hiddenManager && !connection.hiddenManager.allows(access.workspacePath)) ||
        !connection.isCurrentConnection() ||
        isMember(connection.user)
      ) {
        continue;
      }
      const connections = recipients.get(connection.user);
      if (connections) {
        connections.push(connection);
      } else {
        recipients.set(connection.user, [connection]);
      }
    }
    return { access, recipients };
  }

  static finishRetirement(registry: ClientRegistry, id: string, slot: ManagedSlot, committed: boolean) {
    for (const handler of registry.values()) {
      handler.forgetClosedSlot(slot);
      if (!handler.isAttachedTo(slot)) {
        continue;
      }
      if (committed) {
        handler.sendSessionClosedEvent(id, 'archived');
      } else {
        handler.sendToClient({ type: 'rotation_restore', sourceId: id });
      }
    }
  }

  static listUsers(profiles: UserProfiles, registry: ClientRegistry) {
    const connected = new Set<string>();
    for (const handler of registry.values()) {
      if (handler.isCurrentConnection()) {
        connected.add(handler.user);
      }
    }
    const names = new Set([...profiles.summaries().map(({ name }) => name), ...connected]);
    return [...names].sort().map((username) => ({ username, connected: connected.has(username) }));
  }

  static rotationParticipants(registry: ClientRegistry, ids: ReadonlyArray<string>): Array<string> {
    const names = new Set<string>();
    for (const handler of registry.values()) {
      if (ids.some((id) => handler.userProfiles?.hasOpenSession(handler.user, id)) && handler.isCurrentConnection()) {
        names.add(handler.user);
      }
    }
    return [...names];
  }

  static hasPeer(registry: ClientRegistry, user: string) {
    return [...registry.values()].some((handler) => handler.peer && handler.user === user && handler.isCurrentConnection());
  }

  static sendToUser(registry: ClientRegistry, user: string, event: PimoteEvent) {
    for (const handler of registry.values()) {
      if (handler.user === user && handler.userProfiles && handler.isCurrentConnection()) {
        if (event.type === 'notification_state' && handler.peer) {
          continue;
        }
        // Each peer applies its own view's preference to the dispatch receipt.
        if (event.type === 'rotation_advance' && !handler.peer && !handler.userProfiles.autoAdvance(user)) {
          continue;
        }
        handler.sendToClient(event);
      }
    }
  }

  canViewBrowser(sessionId: string, key: string | undefined): boolean {
    return this.browserKey === key && !!this.liveSessionAccess(sessionId)?.isAttached(this);
  }

  private isCurrentConnection(): boolean {
    return this.clientRegistry.get(this.clientId) === this && this.ws.readyState === 1;
  }

  private isAttachedTo(slot: ManagedSlot): boolean {
    return this.isCurrentConnection() && slot.observers.get(this.clientId)?.ws === this.ws;
  }

  private assertCurrentConnection(): void {
    if (!this.isCurrentConnection()) {
      throw new Error('WebSocket is no longer connected');
    }
  }

  /** Notify this observer after the session manager has rebuilt and re-keyed a slot. */
  private async handleSessionReset(slot: ManagedSlot, outcome: SessionResetOutcome, firstObserver?: boolean, shared?: SessionResetShared): Promise<void> {
    if (!this.isAttachedTo(slot)) {
      return;
    }
    if (outcome.kind !== 'rekeyed') {
      const snapshot = shared && !slot.observers.get(this.clientId)?.windowed ? (shared.snapshot ??= slot.sessionSurface?.snapshot()) : undefined;
      this.sendSessionBaseline(slot.sessionState.id, slot, outcome.kind === 'compacted' ? 'compaction' : undefined, snapshot);
      this.sendSilentDownloadSnapshot(slot);
      return;
    }

    const { oldId, newId, workspacePath } = outcome;
    this.subscribedSessions.delete(oldId);
    this.subscribedSessions.add(newId);
    if (this.viewedSessionId === oldId) {
      this.viewedSessionId = newId;
    }

    const isFirstObserver = firstObserver ?? slot.observers.keys().next().value === this.clientId;
    const workspace = await (shared ? (shared.workspacePromise ??= this.resolveWorkspaceInfo(workspacePath)) : this.resolveWorkspaceInfo(workspacePath));
    if (!this.isAttachedTo(slot)) {
      return;
    }
    const meta = shared
      ? (shared.meta ??= makeSessionMeta(slot.session, this.sessionManager.getLastKnownGitBranch(newId), this.sessionManager.getLastKnownGitScope?.(newId)))
      : makeSessionMeta(slot.session, this.sessionManager.getLastKnownGitBranch(newId), this.sessionManager.getLastKnownGitScope?.(newId));
    const commands = shared ? (shared.commands ??= getSessionCommands(slot.session)) : getSessionCommands(slot.session);

    this.sendEvent({
      type: 'session_replaced',
      oldSessionId: oldId,
      newSessionId: newId,
      workspace,
      meta,
      commands,
    });
    if (slot.observers.get(this.clientId)?.windowed && slot.sessionSurface) {
      this.sendEvent(slot.sessionSurface.transcriptSync());
    }
    this.sendSilentDownloadSnapshot(slot);

    if (isFirstObserver) {
      requestSlotPanelResync(slot, 'reset');
      this.broadcastNativeSidebar(oldId, workspacePath);
      this.broadcastNativeSidebar(newId, workspacePath);
    }
  }

  /** Surface the fd-missing warning at most once per connection (fire-and-forget toast). */
  private emitFdMissingWarning(sessionId: string): void {
    if (this.fdWarningEmitted) {
      return;
    }
    this.fdWarningEmitted = true;
    this.sendEvent({
      type: 'extension_ui_request',
      sessionId,
      requestId: `fd-missing-${Date.now()}`,
      method: 'notify',
      message: 'fd not found — file autocomplete is unavailable. Install fd to enable it.',
      notifyType: 'warning',
    });
  }

  /** Reopen a dormant session on behalf of an incoming `call_bind`. Returns
   *  the fresh slot, or null when no session record exists or the record is
   *  archived — both definitive, reported as `call_bind_failed_session_not_found`.
   *  Throws on reopen failure (corrupt file, open hooks) — the caller maps
   *  that to `call_bind_failed_internal`. */
  private async attemptCallReopen(sessionId: string): Promise<ManagedSlot | null> {
    const record = await this.findSessionRecord(sessionId);
    if (!record) {
      return null;
    }
    if (this.sessionMetadataStore.isArchived(record.sessionFilePath)) {
      return null;
    }
    const openedId = await this.reopenSessionRecord(sessionId, record);
    const slot = this.sessionManager.getSlot(openedId);
    if (!slot) {
      return null;
    }
    return slot;
  }

  private async authorizeChangeHistoryRoot(
    sessionId: string,
    recorder: SessionChangeRecorder,
  ): Promise<(history: ChangeHistory) => ChangeTranscriptReader | LinearChangeTranscriptReader> {
    validateRootSessionId(sessionId);
    const externalSessions = this.externalSessions;
    if (externalSessions?.has(sessionId)) {
      return (history) => new LinearChangeTranscriptReader(history, externalSessions.savedTranscript(sessionId) ?? []);
    }
    const slot = this.sessionManager.getSession(sessionId);
    if (slot && slot.session.sessionId === sessionId) {
      return (history) => new ChangeTranscriptReader(history, liveTranscriptSource(slot));
    }
    const record = await this.findSessionRecord(sessionId);
    if (record && (await matchesSessionFile(record.sessionFilePath, sessionId))) {
      return (history) => new ChangeTranscriptReader(history, { rootSessionFile: record.sessionFilePath });
    }
    const histories = await recorder.listHistories(sessionId);
    const stored = histories[0] ? await recorder.read(sessionId, histories[0].id) : undefined;
    if (stored) {
      this.hiddenManager?.assertPath(stored.location.workspacePath);
    }
    const path = stored?.location.sessionFilePath;
    if (!path || !(await matchesSessionFile(path, sessionId))) {
      throw new Error('Unknown session');
    }
    return (history) => new ChangeTranscriptReader(history, { rootSessionFile: path });
  }

  private async sendChangeHistoryResponse(command: ChangeHistoryCommand, id: CommandId): Promise<void> {
    const recorder = this.globalSettings?.changeHistoryRecorder;
    const review = this.changeHistoryReview;
    if (!recorder || !review) {
      throw new Error('Change history is unavailable');
    }
    if (command.type === 'check_change_quotes') {
      const { sessionId, quotes } = command;
      const stale = { stale: quotes.map((_, index) => index) };
      const external = this.externalSessions;
      if (external?.has(sessionId)) {
        const slot = external.getLive(sessionId);
        const messages = external.savedTranscript(sessionId);
        if (!slot || !messages) {
          this.sendResponse(id, true, stale);
          return;
        }
        const result = await checkChangeQuotes(recorder, review, (history) => new LinearChangeTranscriptReader(history, messages), command);
        this.sendResponse(id, true, external.getLive(sessionId) === slot && external.savedTranscript(sessionId) === messages ? result : stale);
        return;
      }
      const slot = this.sessionManager.getSession(sessionId);
      const file = slot?.session.sessionFile;
      if (
        !slot ||
        !file ||
        slot.session.sessionId !== sessionId ||
        isSlotClosing(slot) ||
        this.sessionMetadataStore.isArchived(file) ||
        !(await matchesSessionFile(file, sessionId))
      ) {
        this.sendResponse(id, true, stale);
        return;
      }
      const source = liveTranscriptSource(slot);
      const result = await checkChangeQuotes(recorder, review, (history) => new ChangeTranscriptReader(history, source), command);
      const live = this.sessionManager.getSession(sessionId);
      const current =
        live &&
        live.session.sessionId === sessionId &&
        !isSlotClosing(live) &&
        live.session.sessionFile === file &&
        live.session.sessionManager.getLeafId() === source.liveLeafId &&
        !this.sessionMetadataStore.isArchived(file);
      this.sendResponse(id, true, current ? result : stale);
      return;
    }
    const createTranscriptReader = await this.authorizeChangeHistoryRoot(command.sessionId, recorder);
    if (command.type === 'get_change_history_preview') {
      const preview = await recorder.branchPreview(command.sessionId, command.childSessionId, command.details);
      this.sendResponse(id, true, { preview });
      return;
    }
    if (command.type === 'list_change_histories') {
      const histories = await recorder.listHistories(command.sessionId);
      if (!command.childSessionId) {
        this.sendResponse(id, true, { histories });
        return;
      }
      const target = await recorder.resolveChildHistory(command.sessionId, command.childSessionId);
      const selected = target && histories.find((history) => history.id === target.historyId && history.checkouts.some((checkout) => checkout.id === target.checkoutId));
      const selectedCheckout = selected?.checkouts.find((checkout) => checkout.id === target?.checkoutId);
      const repoIds = selected?.kind === 'root' && selectedCheckout?.label === '.' ? selected.checkouts.map((checkout) => checkout.id) : target ? [target.checkoutId] : [];
      const selection = target && selected ? { kind: 'available' as const, historyId: target.historyId, repoIds } : { kind: 'unavailable' as const };
      this.sendResponse(id, true, { histories, selection });
      return;
    }
    switch (command.type) {
      case 'get_change_history':
      case 'get_change_transcript': {
        const history = await recorder.read(command.sessionId, command.historyId);
        if (!history?.points.length) {
          throw new Error('Unknown history');
        }
        const transcripts = createTranscriptReader(history);
        const data = command.type === 'get_change_history' ? await readTimeline(review, history, transcripts, command) : await transcripts.read(command.pointId);
        this.sendResponse(id, true, data);
        return;
      }
      case 'compare_change_history': {
        const comparison = await review.compare(command.sessionId, command.historyId, command.from, command.to, command.repoIds);
        if (!comparison) {
          throw new Error('Unknown history');
        }
        this.sendResponse(id, true, { comparison });
        return;
      }
      case 'get_change_patch': {
        const patch = await review.getPatch(command.sessionId, command.historyId, command.from, command.to, command.repoId, command.fileKey);
        if (!patch) {
          throw new Error('Unknown history');
        }
        this.sendResponse(id, true, { patch });
        return;
      }
    }
  }

  private async reopenSessionRecord(sessionId: string, record: SessionRecordLocation): Promise<string> {
    await this.runOpenHooks(record.workspacePath);
    if (await this.sessionManager.agentFolder?.(record.workspacePath)) {
      throw new Error('session_not_found');
    }
    const openedId = await this.sessionManager.openSession(record.workspacePath, record.sessionFilePath);
    if (openedId !== sessionId && this.globalSettings?.taskWorkspaces?.getByPath(record.workspacePath)) {
      throw new Error('The task conversation changed before it could be opened.');
    }
    return openedId;
  }

  private async findSessionRecord(sessionId: string, workspacePath?: string): Promise<SessionRecordLocation | undefined> {
    if (workspacePath) {
      const sessionFilePath = await this.sessionRecords.resolveSessionPath(workspacePath, sessionId);
      return sessionFilePath ? { workspacePath, sessionFilePath } : undefined;
    }
    const workspaces = this.workspaceRegistry ? await this.workspaceRegistry.listLazy() : [];
    const record = await resolveSessionAcrossWorkspaces(
      this.sessionRecords,
      [...workspaces.map((workspace) => workspace.path), ...(this.globalSettings?.taskWorkspaces?.paths() ?? [])],
      this.managerRoot,
      sessionId,
    );
    if (record) {
      this.hiddenManager?.assertPath(record.workspacePath);
    }
    return record;
  }

  private broadcastNativeSidebar(sessionId: string, workspacePath: string): void {
    WsHandler.broadcastSidebarUpdate(sessionId, workspacePath, this.sessionManager, this.clientRegistry, this.externalSessions?.workspaceActivity(workspacePath));
  }

  private async resolveWorkspaceInfo(workspacePath: string): Promise<WorkspaceInfo> {
    const workspace = await resolveWorkspaceInfoForSession(workspacePath, this.sessionManager, this.workspaceRegistry, this.globalSettings?.taskWorkspaces);
    return { ...workspace, activeSessionCount: workspace.activeSessionCount + (this.externalSessions?.workspaceActivity(workspacePath).length ?? 0) };
  }

  /** Share the saved view with every connection of the user, including the opener. */
  private async linkViewForUser(rootSessionId: string, path: ReadonlyArray<string>, childSessionId: string): Promise<void> {
    if (!this.userProfiles) {
      return;
    }
    const root = this.sessionManager.getSession(rootSessionId);
    if (!root) {
      return;
    }
    const ref = { sessionId: childSessionId, rootSessionId, path: [...path], workspacePath: root.workspacePath };
    if (await this.userProfiles.linkView(this.user, ref)) {
      WsHandler.broadcastUserSessionsChanged(this.userProfiles, this.clientRegistry, this.user);
    }
  }

  private async unlinkViewForUser(rootSessionId: string, path: ReadonlyArray<string>): Promise<void> {
    if (!this.userProfiles) {
      return;
    }
    if (await this.userProfiles.unlinkView(this.user, rootSessionId, path)) {
      WsHandler.broadcastUserSessionsChanged(this.userProfiles, this.clientRegistry, this.user, this.clientId);
    }
  }

  private async linkSessionForUser(sessionId: string, workspacePath: string): Promise<void> {
    if (!this.userProfiles) {
      return;
    }
    if (await this.userProfiles.link(this.user, { sessionId, workspacePath })) {
      if (this.globalSettings?.rotation) {
        this.sendToClient({ type: 'rotation_changed' });
      }
      WsHandler.broadcastUserSessionsChanged(this.userProfiles, this.clientRegistry, this.user, this.clientId);
    }
  }

  /** Selection is one fact per user, so a view on one connection moves every
   *  connection of that user (highlight plus follow) and clears the session's
   *  attention for all of them. Selecting a session the profile does not hold
   *  links it first — selection is never outside the set. The acting
   *  connection applied its own navigation, so it is not echoed. */
  private async selectSessionForUser(sessionId: string, workspacePath?: string, automatic = false): Promise<void> {
    if (!this.userProfiles) {
      return;
    }
    let changed = false;
    const held = this.userProfiles.get(this.user).some((ref) => ref.sessionId === sessionId);
    if (!held) {
      if (isTeamSessionId(sessionId)) {
        return;
      }
      const record = workspacePath ? await this.findSessionRecord(sessionId, workspacePath) : await this.findSessionRecord(sessionId);
      if (!record || this.sessionMetadataStore.isArchived(record.sessionFilePath)) {
        return;
      }
      changed = await this.userProfiles.link(this.user, { sessionId, workspacePath: record.workspacePath });
    }
    if (!this.gateway && !this.peer && (await this.userProfiles.select(this.user, sessionId))) {
      changed = true;
    }
    if (changed) {
      WsHandler.broadcastUserSessionsChanged(this.userProfiles, this.clientRegistry, this.user, this.clientId, automatic);
    }
  }

  /** Move every holder's profile link across a session rekey, then push each
   *  changed set to that user's connections. A rekey is shared — holders with
   *  no live observer follow too. Connections in `excludeClientIds` applied
   *  the swap locally via session_replaced, so their user's broadcast skips
   *  them (no echo). Wired to the manager's onSlotRekeyed hook at boot: one
   *  sweep per rekey, observerless slots included. */
  static async relinkSessionAcrossRekey(
    userProfiles: UserProfiles,
    clientRegistry: ClientRegistry,
    oldId: string,
    newId: string,
    workspacePath: string,
    excludeClientIds: ReadonlySet<string>,
  ): Promise<void> {
    for (const user of await userProfiles.unlinkAll(oldId)) {
      if (await userProfiles.link(user, { sessionId: newId, workspacePath })) {
        WsHandler.broadcastUserSessionsChanged(userProfiles, clientRegistry, user, (clientId) => excludeClientIds.has(clientId));
      }
    }
  }

  private async runOpenHooks(workspacePath: string): Promise<void> {
    const tasks = this.globalSettings?.taskWorkspaces;
    // Only the task lifecycle can materialize a managed checkout, never a source hook.
    if (tasks?.getByPath(workspacePath)) {
      return;
    }
    await tasks?.verify(workspacePath);
    await this.repoIndex?.runOpenHooks(workspacePath);
    this.hiddenManager?.assertPath(workspacePath);
  }

  /** Create a session in `workspacePath`, claim it for this connection, and link
   *  it into the user's profile — the server side of the composer's
   *  new-session flow (the open_session creation path). Workspace-source open
   *  hooks run before the session does: a source can materialize a
   *  listed-but-missing workspace on first open. The caller sends its response
   *  first, then pushes the conflict event (response before conflict push). */
  private async openNewSessionInWorkspace(workspacePath: string, attachment?: TranscriptAttachment, options?: OpenSessionOptions): Promise<OpenSessionResponsePayload> {
    await this.runOpenHooks(workspacePath);
    return this.attachCreatedSession(await this.sessionManager.openSession(workspacePath, undefined, options), attachment);
  }

  private readBoard(sessionId: string): BoardView {
    this.assertCurrentConnection();
    if (!this.conversations || !this.boardObservers.has(sessionId)) {
      throw new Error('Open the Team board first');
    }
    return new BoardView(this.conversations.teamFor(sessionId, this.user), this.conversations.directory);
  }

  private detachBoard(sessionId: string): void {
    this.boardObservers.get(sessionId)?.();
    this.boardObservers.delete(sessionId);
  }

  private async attachBoard(sessionId: string, attachment?: TranscriptAttachment) {
    this.assertCurrentConnection();
    const conversations = this.conversations;
    if (!conversations) {
      throw new Error('session_not_found');
    }
    const { workspacePath } = conversations.teamFor(sessionId, this.user);
    if (!this.userProfiles?.hasOpenSession(this.user, sessionId)) {
      await this.linkSessionForUser(sessionId, workspacePath);
      this.assertCurrentConnection();
    }
    const team = conversations.teamFor(sessionId, this.user);
    const board = new BoardView(team, conversations.directory);
    const snapshot = board.snapshot(attachment);
    const next = boardEvents(sessionId, board.latest, !!attachment);
    this.detachBoard(sessionId);
    this.boardObservers.set(
      sessionId,
      conversations.subscribe((id, post) => {
        if (id !== sessionId || !this.isCurrentConnection()) {
          return;
        }
        try {
          conversations.teamFor(id, this.user);
        } catch {
          this.detachBoard(id);
          return;
        }
        const event = next(post);
        if (event) {
          this.sendEvent(event);
        }
      }),
    );
    if (snapshot.type === 'transcript_sync') {
      this.sendEvent(snapshot);
    } else {
      sendFullResync(snapshot, (event) => this.sendEvent(event), this.projectSnapshot);
    }
    return { sessionId, workspacePath, meta: boardMeta, commands: [], restoreMode: attachment ? 'transcript_sync' : 'full_resync_no_cursor' };
  }

  private detachAgent(sessionId: string): void {
    this.agentObservers.get(sessionId)?.detach();
    this.agentObservers.delete(sessionId);
  }

  private async attachAgent(chat: AgentChat, attachment?: TranscriptAttachment, reconnect = false) {
    const { id, folder } = chat;
    this.hiddenManager?.assertPath(folder);
    const workspace = await this.resolveWorkspaceInfo(folder);
    const projection = await agentProjection(chat);
    this.assertCurrentConnection();
    if (!this.userProfiles?.hasOpenSession(this.user, id)) {
      await this.linkSessionForUser(id, folder);
      this.assertCurrentConnection();
    }
    const initialSnapshot = !attachment && !reconnect ? projection.snapshot() : undefined;
    const initial = attachment?.initial;
    const prepared = initial && initial.anchor.kind !== 'tail' ? await projection.prepareWindow(initial) : undefined;
    this.assertCurrentConnection();
    const baseline = attachment ? projection.transcriptSync(attachment, prepared) : undefined;
    this.detachAgent(id);
    const observer = new AgentObserver(
      chat,
      projection,
      attachment,
      (event) => {
        if (this.isCurrentConnection()) {
          this.sendEvent(event);
        }
      },
      () => this.detachAgent(id),
      this.sessionManager.agentActivity?.observe(id),
    );
    this.agentObservers.set(id, observer);
    if (baseline) {
      this.sendEvent(baseline);
    } else if (reconnect) {
      sendFullResync(projection.snapshot(), (event) => this.sendEvent(event), this.projectSnapshot);
    }
    return {
      sessionId: id,
      workspacePath: folder,
      workspace,
      meta: projection.meta(),
      commands: [],
      initialSnapshot,
      restoreMode: attachment ? 'transcript_sync' : 'full_resync_no_cursor',
    };
  }

  private async attachCreatedSession(sessionId: string, attachment?: TranscriptAttachment): Promise<OpenSessionResponsePayload> {
    const agent = this.sessionManager.getAgent?.(sessionId);
    if (agent) {
      return this.sessionManager.withSessionOperation(sessionId, () => this.attachAgent(agent, attachment));
    }
    const newSlot = this.sessionManager.getSession(sessionId);
    if (!newSlot) {
      throw new Error(`Session slot disappeared after opening ${sessionId}`);
    }
    if (attachment) {
      await this.syncSessionToClient(sessionId, newSlot, undefined, undefined, undefined, attachment);
    } else {
      await this.claimSession(sessionId, newSlot);
    }
    const workspace = await WsHandler.broadcastSessionOpened(
      sessionId,
      newSlot.workspacePath,
      this.sessionManager,
      this.workspaceRegistry,
      this.clientRegistry,
      { user: this.user, excludeClientId: this.clientId },
      this.globalSettings?.taskWorkspaces,
    );
    await this.linkSessionForUser(sessionId, newSlot.workspacePath);
    this.broadcastNativeSidebar(sessionId, newSlot.workspacePath);
    return {
      sessionId,
      workspacePath: newSlot.workspacePath,
      workspace,
      meta: makeSessionMeta(newSlot.session, this.sessionManager.getLastKnownGitBranch(sessionId), this.sessionManager.getLastKnownGitScope?.(sessionId)),
      commands: getSessionCommands(newSlot.session),
    };
  }

  /** User-level unlink: the requesting user's link to the session drops
   *  everywhere. Every connection of that user detaches from the session
   *  (their views exit; the broadcast tells them to drop the entry);
   *  other users' links are untouched. The socket-scoped detach API stays
   *  server-side — only the wire semantics changed. Socket death never
   *  reaches here: cleanup() stays detach-only (sticky membership).
   *  `exceptClientId` omits a connection that applied the change locally
   *  (no echo); the forwarded-/new guard passes none, so its actor is told. */
  private async detachSessionForUser(sessionId: string, { exceptClientId, expireDraft }: { exceptClientId?: string; expireDraft?: boolean } = {}): Promise<void> {
    await WsHandler.closeForUser(this.sessionManager, this.clientRegistry, this.userProfiles, this.user, sessionId, exceptClientId, expireDraft ? this : undefined);
  }

  static async closeForUser(
    manager: WsSessionManager,
    registry: ClientRegistry,
    profiles: UserProfiles | undefined,
    user: string,
    sessionId: string,
    exceptClientId?: string,
    expiringTab?: WsHandler,
  ): Promise<boolean> {
    return manager.withSessionOperation(sessionId, async () => {
      const detachSlot = manager.getSession(sessionId);
      if (expiringTab) {
        expiringTab.assertCurrentConnection();
        if (!expiringTab.globalSettings?.rotation?.canExpireDraft?.(user, sessionId)) {
          return false;
        }
        if (detachSlot) {
          // Other observers may have private composer text. A lazy session path
          // alone proves neither persistence nor idleness (notably during !!).
          if (
            detachSlot.observers.size !== 1 ||
            !detachSlot.observers.has(expiringTab.clientId) ||
            (detachSlot.session.sessionFile && statSync(detachSlot.session.sessionFile, { throwIfNoEntry: false })) ||
            !manager.canArchive?.(detachSlot)
          ) {
            return false;
          }
        } else if (!(await expiringTab.externalSessions?.expireEmptyDraft(sessionId, expiringTab))) {
          return false;
        }
      }
      for (const handler of registry.values()) {
        if (handler.user !== user) {
          continue;
        }
        handler.externalSessions?.getLive(sessionId)?.detach(handler);
        if (detachSlot?.observers.has(handler.clientId)) {
          manager.detachObserver(sessionId, handler.clientId, handler.ws);
        }
        if (detachSlot) {
          await handler.detachViewObserver(detachSlot);
        }
        handler.detachAgent(sessionId);
        handler.detachBoard(sessionId);
        handler.subscribedSessions.delete(sessionId);
        if (handler.viewedSessionId === sessionId) {
          handler.viewedSessionId = null;
        }
      }
      if (!profiles || !(await profiles.unlink(user, sessionId))) {
        return false;
      }
      WsHandler.broadcastUserSessionsChanged(profiles, registry, user, exceptClientId);
      return true;
    });
  }

  private async sendConflictEventIfNeeded(sessionId: string, workspacePath: string): Promise<void> {
    const openConflictPids = await findExternalPiProcesses(workspacePath);

    if (openConflictPids.length > 0) {
      this.sendEvent({
        type: 'session_conflict',
        sessionId,
        processes: openConflictPids.map((pid) => ({ pid, command: 'pi' })),
      });
    }
  }

  /** Recover only live observations that still belong to this profile. A new
   * route must not create a runtime, relink membership or replay a command. */
  async resumePeerSessions(sessions: ReadonlyArray<{ sessionId: string; windowed: boolean }>) {
    if (!this.peer) {
      throw new Error('Expected a federation observer');
    }
    for (const { sessionId, windowed } of sessions) {
      await this.sessionManager.withSessionOperation(sessionId, async () => {
        this.assertCurrentConnection();
        const agent = this.sessionManager.getAgent?.(sessionId);
        if (agent && this.userProfiles?.hasOpenSession(this.user, sessionId) && (!this.hiddenManager || this.hiddenManager.allows(agent.folder))) {
          await this.attachAgent(agent, windowed ? {} : undefined, true);
          return;
        }
        const slot = this.sessionManager.getSession(sessionId);
        if (!slot || !this.userProfiles?.hasOpenSession(this.user, sessionId) || (this.hiddenManager && !this.hiddenManager.allows(slot.workspacePath))) {
          return;
        }
        await this.syncSessionToClient(sessionId, slot, undefined, undefined, undefined, windowed ? {} : undefined);
      });
    }
  }

  private async syncSessionToClient(
    sessionId: string,
    slot: ManagedSlot,
    lastCursor?: number,
    lastReplayId?: string,
    noCursorRestoreMode: RestoreMode = 'full_resync_no_cursor',
    attachment?: TranscriptAttachment,
  ): Promise<RestoreMode> {
    const surface = slot.sessionSurface;
    if (!surface) {
      throw new Error('Session surface is not available');
    }
    if (surface.ensureInitialized) {
      await surface.ensureInitialized();
    } else {
      await surface.initialize();
    }
    const previousObserver = slot.observers.get(this.clientId);
    const observer = this.makeSessionObserver(slot);
    observer.windowed = !!attachment;
    const target = { observer };
    const gate = new SessionEventGate((event) => sendObserverEvent(slot, target.observer, event, true), this.projectSnapshot);
    observer.deliver = (event) => isPimoteSurfaceEvent(event) && gate.send(event);
    try {
      await this.claimSession(sessionId, slot, false, observer);
      if (slot.observers.get(this.clientId) !== observer) {
        throw new Error('WebSocket is no longer connected');
      }
      const result = gate.synchronize(surface, this.clientId, lastCursor, noCursorRestoreMode, lastReplayId, attachment);
      if (slot.observers.get(this.clientId) !== observer) {
        throw new Error('WebSocket is no longer connected');
      }
      delete observer.deliver;
      observer.cursor = Math.max(observer.cursor, result.cursor);
      this.sendSubagentSnapshot(slot);
      this.sendEvent({ type: 'panel_update', sessionId, cards: getMergedPanelCards(slot.sessionState.panelState) });
      this.replayRootUi(slot);
      return result.mode;
    } catch (error) {
      const current = slot.observers.get(this.clientId);
      if (current === observer) {
        if (previousObserver?.ws === this.ws && this.isCurrentConnection()) {
          slot.observers.set(this.clientId, previousObserver);
          slot.sessionSurface?.refreshChatPresence();
          target.observer = previousObserver;
          gate.flush();
        } else {
          this.sessionManager.detachObserver(sessionId, this.clientId, observer.ws);
          this.subscribedSessions.delete(sessionId);
        }
      } else if (!current || current.ws !== this.ws) {
        this.subscribedSessions.delete(sessionId);
      }
      throw error;
    }
  }

  /** Close one live session for every observer and resolve its pending UI. */
  private async closeSessionForObservers(sessionId: string, slot: ManagedSlot, reason?: SessionClosedEvent['reason']): Promise<void> {
    await closeSessionForObservers(this.sessionManager, this.clientRegistry, sessionId, slot, reason);
  }

  /** Close this handler's WebSocket connection. */
  closeWebSocket(): void {
    try {
      this.ws.close();
    } catch {
      // Already closed or errored — ignore
    }
  }

  /** Send a `call_ended` event to this client for a server-initiated teardown. */
  sendCallEndedEvent(sessionId: string, reason: 'user_hangup' | 'displaced' | 'server_ended' | 'error'): void {
    this.sendEvent({
      type: 'call_ended',
      sessionId,
      reason,
    });
  }

  /** Send a session_closed event to this client and drop its subscription. */
  sendSessionClosedEvent(sessionId: string, reason?: SessionClosedEvent['reason']): void {
    this.detachAgent(sessionId);
    this.subscribedSessions.delete(sessionId);
    this.windowedSessions.delete(sessionId);
    this.forgetClosedSessionId(sessionId);
    if (this.viewedSessionId === sessionId) {
      this.viewedSessionId = null;
    }
    const event: SessionClosedEvent = reason ? { type: 'session_closed', sessionId, reason } : { type: 'session_closed', sessionId };
    this.sendEvent(event);
  }

  private broadcastSessionArchived(sessionId: string, workspacePath: string, archived: boolean): void {
    const event = {
      type: 'session_archived' as const,
      sessionId,
      workspacePath,
      archived,
    };
    WsHandler.broadcastEvent(this.clientRegistry, event);
  }

  private sendTreeResponse(id: string, { tree, currentLeafId }: GetTreeResponseData): void {
    this.sendSerializedResponse(serializeTreeResponse(id, tree, currentLeafId));
  }

  private sendResponse(command: CommandId | string, success: boolean, data?: unknown, error?: string): void {
    const response: PimoteResponse = { id: typeof command === 'string' ? command : command.value, success };
    if (data !== undefined) {
      response.data = success && typeof command !== 'string' && this.client ? projectData(this.client, command.type, data) : data;
    }
    if (error !== undefined) {
      response.error = error;
    }

    try {
      this.sendSerializedResponse(JSON.stringify(response));
    } catch (error_) {
      console.error('[WsHandler] Failed to send response:', error_);
    }
  }

  private sendSerializedResponse(serialized: string): void {
    try {
      this.socket.send(serialized);
    } catch (error) {
      console.error('[WsHandler] Failed to send response:', error);
    }
  }

  private sendEvent(event: PimoteEvent): boolean {
    if (this.peer) {
      if (event.type === 'user_sessions_changed') {
        event = peerProfile(event);
      } else if ((event.type === 'rotation_advance' || event.type === 'rotation_restore') && isTeamSessionId(event.sourceId)) {
        return false;
      }
    }
    const visible = this.hiddenManager ? this.hiddenManager.event(event) : event;
    return !!visible && (this.gateway?.event(visible) || sendBatchedEvent(this.ws, visible));
  }

  /** Reject + clear any outstanding login prompt/select inputs for this
   *  connection. pi attaches a `.catch` to the manual-code promise, so rejecting
   *  is safe and won't surface an unhandled rejection. */
  private settlePendingLoginInputs(reason = 'login flow ended'): void {
    for (const [, pending] of this.pendingLoginInputs) {
      pending.reject(new Error(reason));
    }
    this.pendingLoginInputs.clear();
  }

  /** Build a connection-bound LoginTransport: events flow to this client, and
   *  prompt/select inputs resolve via this connection's pendingLoginInputs map. */
  private createLoginTransport(): LoginTransport {
    const controller = new AbortController();
    this.loginAbort = controller;
    const awaitInput = (requestId: string): Promise<string> =>
      new Promise<string>((resolve, reject) => {
        this.pendingLoginInputs.set(requestId, { resolve, reject });
      });
    return {
      emit: (step) => {
        this.sendEvent({ type: 'login_step', step });
      },
      requestInput: ({ requestId, message, placeholder, allowEmpty }) => {
        this.sendEvent({ type: 'login_step', step: { kind: 'prompt', requestId, message, placeholder, allowEmpty } });
        return awaitInput(requestId);
      },
      requestSelect: ({ requestId, message, options }) => {
        this.sendEvent({ type: 'login_step', step: { kind: 'select', requestId, message, options } });
        return awaitInput(requestId);
      },
      signal: controller.signal,
    };
  }

  /** Send the current download state without treating any item as newly offered. */
  private sendSilentDownloadSnapshot(slot: ManagedSlot): void {
    this.sendEvent(makeDownloadSnapshot(slot.sessionState.id, slot.sessionState.downloads));
  }

  private makeFullResyncEvent(pimoteSessionId: string, slot: ManagedSlot): FullResyncEvent {
    if (!slot.sessionSurface) {
      throw new Error('Session surface is not available');
    }
    return { ...slot.sessionSurface.snapshot(), type: 'full_resync', sessionId: pimoteSessionId };
  }

  /** Refresh the hierarchy and board directory even after an incremental replay. */
  private sendSubagentSnapshot(slot: ManagedSlot): void {
    this.sendEvent({ type: 'subagent_snapshot', sessionId: slot.sessionState.id, ...(slot.subagentHost?.snapshot() ?? EMPTY_TOPOLOGY) });
    this.sendEvent(makeSubagentBoardsEvent(slot));
  }

  /** Send the refreshed transcript, topology, and panels after compaction or a reset. */
  private sendSessionBaseline(pimoteSessionId: string, slot: ManagedSlot, reason?: FullResyncEvent['reason'], precomputed?: SessionSurfaceSnapshot): void {
    if (!this.isAttachedTo(slot)) {
      return;
    }
    if (slot.observers.get(this.clientId)?.windowed) {
      if (slot.sessionSurface) {
        this.sendEvent({ ...slot.sessionSurface.transcriptSync(), reason });
      }
    } else {
      const snapshot: FullResyncEvent = precomputed ? { ...precomputed, type: 'full_resync', sessionId: pimoteSessionId } : this.makeFullResyncEvent(pimoteSessionId, slot);
      sendFullResync(reason === undefined ? snapshot : { ...snapshot, reason }, (event) => this.sendEvent(event), this.projectSnapshot);
    }
    this.sendSubagentSnapshot(slot);
    this.sendEvent({ type: 'panel_update', sessionId: pimoteSessionId, cards: getMergedPanelCards(slot.sessionState.panelState) });
  }

  /** Fan out settings and panel state without replacing each observer's
   * transcript or client-local transient state. */
  private sendSessionSettingsToObservers(pimoteSessionId: string, slot: ManagedSlot): void {
    slot.sessionSurface?.refreshSettings();
    if (!slot.observers.has(this.clientId)) {
      this.sendEvent(makeSessionSettingsEvent(pimoteSessionId, slot.session));
    }
    const panelUpdate = { type: 'panel_update' as const, sessionId: pimoteSessionId, cards: getMergedPanelCards(slot.sessionState.panelState) };
    this.sendEvent(panelUpdate);
    sendSlotEvent(slot, panelUpdate, { exceptClientId: this.clientId });
  }

  private makeSessionCommandsEvent(pimoteSessionId: string, slot: ManagedSlot): SessionCommandsChangedEvent {
    return {
      type: 'session_commands_changed',
      sessionId: pimoteSessionId,
      commands: getSessionCommands(slot.session),
    };
  }

  /** Reload the global Pimote extensions, then the Pi runtime, so the runtime
   * resyncs over the replacement workspace sources. */
  private async reloadSession(sessionId: string, slot: ManagedSlot): Promise<void> {
    await this.reloadPimoteExtensions?.();
    await slot.session.reload();
    if (this.sessionManager.getSession(sessionId) !== slot) {
      return;
    }
    this.sendReloadToObservers(sessionId, slot);
    if (this.isAttachedTo(slot)) {
      this.sendSilentDownloadSnapshot(slot);
    }
  }

  /** Run a `/reload` that arrived mid-run once the session reaches idle. */
  private deferReloadUntilIdle(sessionId: string, slot: ManagedSlot): void {
    if (this.deferredReloads.has(slot)) {
      return;
    }
    this.deferredReloads.add(slot);
    void (async () => {
      try {
        await slot.session.waitForIdle();
        if (this.sessionManager.getSession(sessionId) !== slot) {
          return;
        }
        await this.reloadSession(sessionId, slot);
      } catch (error) {
        console.warn(`[WsHandler] Deferred reload failed for ${sessionId}:`, error);
      } finally {
        this.deferredReloads.delete(slot);
      }
    })();
  }

  /** Reload can change visibility for every windowed observer. Only the requesting
   * legacy observer should have its entire local transcript replaced. */
  private sendReloadToObservers(pimoteSessionId: string, slot: ManagedSlot): void {
    const requester = this.isAttachedTo(slot) ? this.clientId : undefined;
    if (requester) {
      this.sendSessionBaseline(pimoteSessionId, slot);
    }
    for (const observer of slot.observers.values()) {
      if (observer.clientId !== requester && observer.windowed && slot.sessionSurface) {
        sendObserverEvent(slot, observer, slot.sessionSurface.transcriptSync());
      }
    }
    const settings = makeSessionSettingsEvent(pimoteSessionId, slot.session);
    const commands = this.makeSessionCommandsEvent(pimoteSessionId, slot);
    const panelUpdate = { type: 'panel_update' as const, sessionId: pimoteSessionId, cards: getMergedPanelCards(slot.sessionState.panelState) };
    sendSlotEvent(slot, settings, { exceptClientId: requester });
    sendSlotEvent(slot, commands);
    sendSlotEvent(slot, panelUpdate, { exceptClientId: requester });
  }

  /** Send only while the observer still owns this connected socket. */
  sendToObserver(ws: EventSocket, event: PimoteEvent): void {
    if (this.ws === ws && this.ws.readyState === 1) {
      this.sendEvent(event);
    }
  }

  /** Send an event to this client (public for broadcast use). */
  sendToClient(event: PimoteEvent): void {
    this.sendEvent(event);
  }

  /** Send a pre-serialized non-streaming event to this client. */
  sendRawToClient(serialized: string): boolean {
    return sendRawEvent(this.ws, serialized);
  }

  /** Serialize one non-streaming broadcast payload at most once across matching clients. */
  static broadcastEvent(clientRegistry: ClientRegistry, event: PimoteEvent, filter?: (handler: WsHandler, clientId: string) => boolean): void {
    let serialized: string | undefined;
    for (const [clientId, handler] of clientRegistry) {
      if (filter && !filter(handler, clientId)) {
        continue;
      }
      if (!handler.gateway && !handler.peer && handler.sendToClient === WsHandler.prototype.sendToClient) {
        serialized ??= JSON.stringify(event);
        handler.sendRawToClient(serialized);
      } else {
        handler.sendToClient(event);
      }
    }
  }

  /** Publish session availability. UI opens target the initiating user's
   *  other connections. Manager callers omit the audience to notify all clients. */
  static async broadcastSessionOpened(
    sessionId: string,
    workspacePath: string,
    sessionManager: WsSessionManager,
    workspaceRegistry: WsWorkspaceRegistry | undefined,
    clientRegistry: ClientRegistry,
    audience?: { user: string; excludeClientId: string },
    taskWorkspaces?: Pick<TaskWorkspaces, 'getByPath'>,
  ): Promise<WorkspaceInfo> {
    const workspace = await resolveWorkspaceInfoForSession(workspacePath, sessionManager, workspaceRegistry, taskWorkspaces, true);
    const event: PimoteEvent = { type: 'session_opened', sessionId, workspace, harnessId: NATIVE_HARNESS_ID, harnessLabel: 'Pi', features: NATIVE_SESSION_FEATURES };
    WsHandler.broadcastEvent(clientRegistry, event, audience ? (handler, clientId) => clientId !== audience.excludeClientId && handler.user === audience.user : undefined);
    return workspace;
  }

  private static broadcastExternalOpened(slot: ExternalSlot, workspace: WorkspaceInfo, clients: ClientRegistry, audience?: { user: string; excludeClientId: string }): void {
    const { id: sessionId, harnessId, harnessLabel } = slot;
    const event: PimoteEvent = { type: 'session_opened', sessionId, workspace, harnessId, harnessLabel, features: slot.summary().features };
    WsHandler.broadcastEvent(clients, event, audience ? (handler, clientId) => clientId !== audience.excludeClientId && handler.user === audience.user : undefined);
  }

  static async announceManagedExternalSession(
    slot: ExternalSlot,
    sessionManager: WsSessionManager,
    workspaceRegistry: WsWorkspaceRegistry | undefined,
    clients: ClientRegistry,
    externalCount: number,
  ): Promise<void> {
    const workspace = await resolveWorkspaceInfoForSession(slot.workspacePath, sessionManager, workspaceRegistry, undefined, true);
    WsHandler.broadcastExternalOpened(slot, { ...workspace, activeSessionCount: workspace.activeSessionCount + externalCount }, clients);
  }

  /** Broadcast the `workspaces_changed` delta to ALL connected clients. Each
   *  mutation site reports the paths it touched; the workspace listing service
   *  builds the delta (re-resolved rows + session-count enrichment + epoch
   *  bump) and this only sends it. Used after registry mutations (via the
   *  registry's onChange in server.ts), after create_workspace (workspace creation
   *  isn't a registry mutation), and after a repo-index refresh. The build,
   *  retry, and send run as one server-wide queued operation. */
  private static workspaceDeltaQueue: Promise<void> = Promise.resolve();

  static broadcastWorkspacesChanged(
    workspaceListing: WorkspaceListingService | undefined,
    changedPaths: Array<string>,
    removedPaths: Array<string>,
    clientRegistry: ClientRegistry,
  ): void {
    if (!workspaceListing) {
      return;
    }
    // Capture mutation targets before waiting behind an older delta. Mutation
    // callbacks own these arrays and can reuse their storage after returning.
    const queuedChangedPaths = [...changedPaths];
    const queuedRemovedPaths = [...removedPaths];
    WsHandler.workspaceDeltaQueue = WsHandler.workspaceDeltaQueue
      .then(async () => {
        let event: PimoteEvent;
        try {
          event = await workspaceListing.buildDelta(queuedChangedPaths, queuedRemovedPaths);
        } catch {
          // One immediate retry: a transient registry failure must not drop
          // the delta outright — dropped deltas leave phantom rows that only a
          // purge (manual refresh, reconnect) can clear.
          try {
            event = await workspaceListing.buildDelta(queuedChangedPaths, queuedRemovedPaths);
          } catch (error) {
            console.warn('[WsHandler] workspaces_changed delta failed:', error instanceof Error ? error.message : String(error));
            return;
          }
        }

        WsHandler.broadcastEvent(clientRegistry, event);
      })
      .catch((error: unknown) => {
        // Keep the server-wide queue usable if a send or an unexpected error
        // escapes the build/retry path.
        console.warn('[WsHandler] workspaces_changed delta failed:', error instanceof Error ? error.message : String(error));
      });
  }

  /** The workspace-management wiring required by workspace commands. */
  private requireWorkspaceDeps() {
    if (!this.repoIndex || !this.workspaceRegistry) {
      throw new Error('Workspace management is not available on this connection');
    }
    return { repoIndex: this.repoIndex, workspaceRegistry: this.workspaceRegistry, workspaceListing: this.workspaceListing };
  }

  /** Push the user's current profile set to their connections, excluding the
   *  given client id (no echo) or every client a predicate rejects. */
  static broadcastUserSessionsChanged(
    userProfiles: UserProfiles,
    clientRegistry: ClientRegistry,
    user: string,
    except?: string | ((clientId: string) => boolean),
    automatic = false,
  ): void {
    let event: UserSessionsChangedEvent | undefined;
    let serialized: string | undefined;
    for (const handler of clientRegistry.values()) {
      if (handler.user !== user) {
        continue;
      }
      if (typeof except === 'function' ? except(handler.clientId) : handler.clientId === except) {
        // The gateway maintains a membership snapshot even for changes the
        // originating tab already knows about. Never echo these to that tab.
        if (handler.peer || handler.gateway) {
          event ??= WsHandler.userSessionsEvent(userProfiles, user);
          const silent = { ...event, federationSilent: true };
          if (handler.gateway) {
            handler.gateway.event(silent);
          } else {
            handler.sendToClient(silent);
          }
        }
        continue;
      }
      event ??= WsHandler.userSessionsEvent(userProfiles, user);
      if (automatic) {
        event.automatic = true;
      }
      if (!handler.gateway && !handler.peer && handler.sendToClient === WsHandler.prototype.sendToClient) {
        serialized ??= JSON.stringify(event);
        handler.sendRawToClient(serialized);
      } else {
        handler.sendToClient(event);
      }
    }
  }

  /** The user's profile as one wire event: the set, the order, the selection,
   *  and the order epoch travel together so a client reconciles them in one
   *  pass. */
  static userSessionsEvent(userProfiles: UserProfiles, user: string): UserSessionsChangedEvent {
    return {
      type: 'user_sessions_changed',
      sessions: userProfiles.get(user),
      views: userProfiles.views(user).map((view) => ({ ...view, path: [...view.path] })),
      order: userProfiles.order(user),
      selectedSessionId: userProfiles.selection(user),
      orderVersion: userProfiles.orderVersion(user),
      selectedThemeId: userProfiles.selectedTheme(user),
      fresh: userProfiles.isFresh(user),
    };
  }

  static broadcastSidebarUpdate(
    sessionId: string,
    workspacePath: string,
    sessionManager: WsSessionManager,
    clientRegistry: ClientRegistry,
    external: ReadonlyArray<WorkspaceLiveSession> = [],
  ): void {
    const slot = sessionManager.getSession(sessionId);

    // Compute workspace aggregates
    const agent = sessionManager.agentActivity?.get(sessionId);
    const workspaceSessions = [...sessionManager.getAllSessions(), ...(sessionManager.agentActivity?.listLiveSessions() ?? [])].filter((s) => s.workspacePath === workspacePath);
    const activity = summarizeWorkspaceActivity([...workspaceSessions.map(({ sessionState }) => sessionState), ...external]);

    // Extract session metadata for sidebar display
    let sessionName: string | undefined;
    let firstMessage: string | undefined;
    let messageCount: number | undefined;
    if (slot) {
      const session = slot.session;
      // Empty string explicitly clears a previously displayed session name.
      sessionName = session.sessionName ?? '';
      messageCount = session.messages.length;
      firstMessage = firstPrompt(session)?.slice(0, 100);
    }

    const event: SessionStateChangedEvent = {
      type: 'session_state_changed',
      sessionId,
      ...(isAgentSessionId(sessionId) ? { features: AGENT_CONVERSATION_FEATURES } : { harnessId: NATIVE_HARNESS_ID, harnessLabel: 'Pi', features: NATIVE_SESSION_FEATURES }),
      workspacePath,
      liveStatus: slot?.sessionState.status ?? agent?.sessionState.status ?? null,
      connectedClientId: null,
      ...activity,
      sessionName,
      firstMessage,
      messageCount: messageCount ?? agent?.messageCount,
      gitBranch: slot ? sessionManager.getLastKnownGitBranch(sessionId) : null,
      gitScope: slot ? sessionManager.getLastKnownGitScope?.(sessionId) : undefined,
    };

    WsHandler.broadcastEvent(clientRegistry, event);
  }

  /** Resolve nested Agent settings to the enclosing registered workspace. */
  private async resolveOwningWorkspaceRow(filePath: string): Promise<string | undefined> {
    const workspace = await resolveContainingWorkspace(filePath);
    const rows = this.workspaceRegistry ? await this.workspaceRegistry.listLazy() : undefined;
    let owner: string | undefined;
    for (const row of rows ?? []) {
      const prefix = row.path.endsWith(sep) ? row.path : row.path + sep;
      if (workspace !== row.path && !workspace.startsWith(prefix)) {
        continue;
      }
      if (owner === undefined || row.path.length > owner.length) {
        owner = row.path;
      }
    }
    return owner;
  }

  cleanup(): void {
    this.gateway?.close();
    const voice = this.resolveVoiceOrchestrator();
    if (voice?.interpreters) {
      for (const [sessionId, holder] of voice.callHolder) {
        if (holder === this.clientId && voice.interpreters.has(sessionId)) {
          void voice.endCall({ sessionId, reason: 'server_ended' });
        }
      }
    }
    // If this connection had a login flow in flight, abort it and settle any
    // dangling input promises (mirror of `login_cancel`). The LoginOrchestrator
    // is single-flight and server-wide, so leaving it busy would wedge logins
    // for every client until restart.
    this.loginAbort?.abort();
    this.settlePendingLoginInputs('connection closed');
    this.externalSessions?.detach(this);
    for (const sid of this.subscribedSessions) {
      if (!this.externalSessions?.has(sid)) {
        this.sessionManager.detachObserver(sid, this.clientId, this.ws);
      }
    }
    this.subscribedSessions.clear();
    this.windowedSessions.clear();
    for (const id of this.agentObservers.keys()) {
      this.detachAgent(id);
    }
    for (const id of this.boardObservers.keys()) {
      this.detachBoard(id);
    }
    // Every root this connection opened a view on, subscribed or not.
    for (const slot of this.observedSlots()) {
      void this.detachViewObserver(slot).catch(() => undefined);
    }
    this.viewedSessionId = null;
    // Release this connection's workspace-order pins. Release is final in the
    // listing service: a workspace command racing this close can no longer
    // attach owned pins to the connection.
    this.workspaceListing?.releaseConnection(this.workspaceConnectionId);
  }
}
