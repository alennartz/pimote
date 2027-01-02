import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { firstPrompt } from './conversation-history.js';
import { listWorkspaceConversations } from './conversation-catalog.js';
import { AGENT_CONVERSATION_FEATURES, DEFAULT_USER_NAME, isPimoteCommandEnvelope, isTaskResult, isTeamConversationId, MAX_DIFF_QUOTES } from '../../shared/dist/index.js';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import type {
  PimoteCommand,
  PimoteConversationSurfaceCommand,
  TranscriptAttachment,
  ChatCommand,
  ChangeQuoteRef,
  PimoteResponse,
  PimoteEvent,
  FullResyncEvent,
  OpenConversationCommand,
  RestoreMode,
  ConversationClosedEvent,
  ConversationDirectory,
  ConversationStateChangedEvent,
  ConversationCommandsChangedEvent,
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
  UserConversationsChangedEvent,
  ReorderConversationsResponseData,
  ConversationInvitationEvent,
  ListConversationInviteesResponseData,
} from '../../shared/dist/index.js';
import type {
  PimoteConversationManager,
  ManagedSlot,
  OpenConversationOptions,
  ConversationResetOutcome,
  ConversationResetShared,
  ConversationObserver,
  EventSocket,
} from './conversation-manager.js';
import type { ConversationOrchestrator, CreationTarget, HarnessSwitchedEvent } from './conversation-orchestrator.js';
import type { ConversationStore } from './conversation-store.js';
import type { HarnessModelCatalog } from './harness-model-catalog.js';
import { ConversationAbortError, getConversationCommands, makeConversationSettingsEvent } from './conversation-surface.js';
import type { ConversationSurfaceCommand, ConversationSurfaceCommandResult, ConversationSurfaceSnapshot } from './conversation-surface.js';
import { archivedConversationSnapshot } from './archived-conversation.js';
import { validateTranscriptRequest } from './transcript-request.js';
import { sendFullResync, ConversationEventGate } from './conversation-resync.js';
import type { SnapshotProjection } from './conversation-resync.js';
import { ClientSocket } from './federation/client-socket.js';
import { fromClient, projectData } from './federation/frames.js';
import { projectSnapshotContent } from './federation/conversation-content.js';
import { makeSubagentBoardsEvent, respondToSlotUi, sendObserverEvent, sendRawEvent } from './conversation-slot.js';
import type { Rotation } from './rotation.js';
import type { RotationFacts } from './rotation-facts.js';
import { NATIVE_HARNESS_ID, NATIVE_CONVERSATION_FEATURES } from './conversation-features.js';
import { dispatchExternalCommand } from './external-conversation-surface.js';
import type { ExternalConversations, ExternalSlot } from './external-conversations.js';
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
} from './conversation-manager.js';
import { LoginBusyError } from './login-orchestrator.js';
import type { LoginTransport } from './login-orchestrator.js';
import { getMergedPanelCards } from './panel-state.js';
import { resolveConversationAcrossWorkspaces } from './conversation-records.js';
import type { ConversationRecordLocation, ConversationRecords } from './conversation-records.js';
import type { ConversationChangeRecorder } from './conversation-change-history/recorder.js';
import { ChangeHistoryReview } from './conversation-change-history/review.js';
import { LinearChangeTranscriptReader } from './conversation-change-history/linear-transcript.js';
import { ChangeTranscriptReader, matchesSessionFile } from './conversation-change-history/transcript.js';
import { readTimeline } from './conversation-change-history/timeline.js';
import { checkChangeQuotes } from './conversation-change-history/quotes.js';
import type { TranscriptSource } from './conversation-change-history/transcript.js';
import { validateRootConversationId } from './conversation-change-history/log.js';
import type { ChangeHistory } from './conversation-change-history/log.js';
import type { RepoIndex } from './repo-index.js';
import { enrichActiveConversationCounts, isValidWorkspaceName } from './workspace-registry.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import { seedAgentWorkspace } from './manager/seed.js';
import type { Conversations } from './conversations/router.js';
import { agentConversationId, isAgentConversationId } from './agents/id.js';
import type { AgentChat } from './agents/runtime.js';
import { AgentObserver } from './agents/observer.js';
import { agentProjection } from './agents/projection.js';
import { boardEvents, boardMeta, BoardView } from './conversations/board-view.js';
import { createCodeWorkspace } from './workspace-create.js';
import type { WorkspaceListingService } from './workspace-listing.js';
import type { TaskWorkspaces } from './task-workspaces.js';
import { taskHistoryWorkspace, withWorkspaceOpen } from './task-conversations.js';
import type { UserProfiles } from './user-profiles.js';
import { uiTheme } from './theme-preferences.js';
import type { ThemePreferences } from './theme-preferences.js';
import type { AppService } from './apps/index.js';
import { classifyWorkspace, nodeWorkspaceFs } from './workspace-model/index.js';
import { summarizeWorkspaceActivity } from './workspace-live-activity.js';
import type { WorkspaceLiveConversation } from './workspace-live-activity.js';
import type { StaticHostStore } from './static-host/store.js';
import { findExternalPiProcesses, killExternalPiProcesses } from './takeover.js';
import type { PushNotificationService } from './push-notification.js';
import type { FileConversationMetadataStore } from './conversation-metadata.js';
import { archiveConversationRecord, assertArchiveAllowed } from './conversation-archive.js';
import { makeConversationMeta } from './conversation-usage.js';
import { listInstructionVariants, readEditableFile, writeEditableFile } from './file-edit.js';
import type { BindCallArgs, EndCallArgs, VoiceOrchestrator } from './voice-orchestrator.js';
import { CallBindError } from './voice-orchestrator.js';
import type { ConfigRuntime } from './config-runtime.js';
import { browserCapability, browserNamespace, browserSessionName, listBrowsers } from './browser/runtime.js';
import { subagentViewErrorCode } from './subagent-host.js';
import type { SubagentViewChange, SubagentViewObserver } from './subagent-host.js';
import type { ConversationSurfaceCallerContext } from './conversation-surface.js';
import { createExternalRecapAccess, createRecapAccess } from './conversation-recap.js';
import { MAX_CHAT_CONTROL_FRAME_BYTES, MAX_PROMPT_FRAME_BYTES, promptInputBytes } from './conversation-prompt-admission.js';
import { serializeTreeResponse } from './conversation-tree.js';
export { mapTreeNodes, serializeTreeResponse } from './conversation-tree.js';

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
    liveChildBranchIds: (anchor) => (anchor.sessionFile ? slot.subagentHost?.readViewBranch(anchor.childPath, anchor.conversationId, anchor.sessionFile) : undefined),
  };
}

function validChangeHistoryCommand(command: ChangeHistoryCommand): boolean {
  if (!isNonemptyString(command.conversationId)) {
    return false;
  }
  const common = ['type', 'id', 'conversationId'];
  let allowed: Array<string>;
  switch (command.type) {
    case 'get_change_history_preview':
    case 'list_change_histories':
      allowed = [...common, 'childConversationId'];
      if (command.type === 'get_change_history_preview') {
        allowed.push('details');
        if (command.details !== undefined && typeof command.details !== 'boolean') {
          return false;
        }
      }
      if (command.childConversationId !== undefined && !isNonemptyString(command.childConversationId)) {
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
  return isRecord(value) && 'type' in value && typeof value.type === 'string' && 'conversationId' in value && typeof value.conversationId === 'string';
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

interface ConversationSurfaceEnvelope {
  type: string;
  id?: string;
  conversationId?: string;
}

function isAddressedConversationSurfaceCommand(value: ConversationSurfaceEnvelope): value is PimoteConversationSurfaceCommand & { conversationId: string } {
  if (!isPimoteCommandEnvelope(value) || typeof value.conversationId !== 'string') {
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
    case 'get_conversation_stats':
    case 'get_conversation_meta':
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
    case 'set_conversation_name':
      return typeof value.name === 'string';
    default:
      return false;
  }
}

export interface WsConversationManager {
  agentActivity?: PimoteConversationManager['agentActivity'];
  agentFolder?: PimoteConversationManager['agentFolder'];
  resolveAgentFolder?: PimoteConversationManager['resolveAgentFolder'];
  openAgent?: PimoteConversationManager['openAgent'];
  getAgent?: PimoteConversationManager['getAgent'];
  canArchive?: PimoteConversationManager['canArchive'];
  applyConversationReset: PimoteConversationManager['applyConversationReset'];
  attachObserver: PimoteConversationManager['attachObserver'];
  closeConversation: PimoteConversationManager['closeConversation'];
  detachObserver: PimoteConversationManager['detachObserver'];
  getAllConversations: PimoteConversationManager['getAllConversations'];
  getModelRuntime?: PimoteConversationManager['getModelRuntime'];
  getLastKnownGitBranch: PimoteConversationManager['getLastKnownGitBranch'];
  getLastKnownGitScope?: PimoteConversationManager['getLastKnownGitScope'];
  getLoginOrchestrator: () => {
    isBusy: ReturnType<PimoteConversationManager['getLoginOrchestrator']>['isBusy'];
    listProviders: ReturnType<PimoteConversationManager['getLoginOrchestrator']>['listProviders'];
    logout: ReturnType<PimoteConversationManager['getLoginOrchestrator']>['logout'];
    runLogin: ReturnType<PimoteConversationManager['getLoginOrchestrator']>['runLogin'];
  };
  getConversation: PimoteConversationManager['getConversation'];
  getSlot: PimoteConversationManager['getSlot'];
  openConversation: PimoteConversationManager['openConversation'];
  forkConversation: PimoteConversationManager['forkConversation'];
  rebuildSlotState: PimoteConversationManager['rebuildSlotState'];
  reKeyConversation: PimoteConversationManager['reKeyConversation'];
  withConversationOperation: PimoteConversationManager['withConversationOperation'];
  onSlotEvicted?: PimoteConversationManager['onSlotEvicted'];
}

export interface WsConversationRecords {
  deleteConversation: ConversationRecords['deleteConversation'];
  listConversationRecords: ConversationRecords['listConversationRecords'];
  renameConversation: ConversationRecords['renameConversation'];
  resolveConversationPath: ConversationRecords['resolveConversationPath'];
}

export interface WsConversationMetadataStore {
  delete: FileConversationMetadataStore['delete'];
  getArchivedLookup: FileConversationMetadataStore['getArchivedLookup'];
  isArchived: FileConversationMetadataStore['isArchived'];
  setArchived: FileConversationMetadataStore['setArchived'];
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
  bindCall: VoiceOrchestrator['bindCall'];
  connected: VoiceOrchestrator['connected'];
  hasMedia: VoiceOrchestrator['hasMedia'];
  bindId: VoiceOrchestrator['bindId'];
  callHolder: VoiceOrchestrator['callHolder'];
  endCall: VoiceOrchestrator['endCall'];
}

export interface WsServerDependencies {
  conversations?: Conversations;
  getExternalHarnesses?: () => ReadonlyArray<ExternalHarness>;
  externalConversationsDirectory?: string;
  externalReportStore?: StaticHostStore;
  harnessModelCatalog?: HarnessModelCatalog;
  conversationStore?: ConversationStore;
  onModelsCatalogChanged?: () => void;
  topology?: Topology;
  workQueue?: { serve: ServeQueue; connect: (link: QueueLink) => void };
  rotation?: Pick<Rotation, 'snapshot' | 'action' | 'messageSent'> &
    Partial<Pick<Rotation, 'backlog' | 'workItemAction' | 'assertManualArchive' | 'canExpireDraft' | 'dispatch' | 'startHandoff' | 'unpark'>>;
  rotationFacts?: RotationFacts;
  onArchiveAfterReply?: (by: string, conversationId: string, workspacePath: string) => Promise<void>;
  onConversationDeleted?: (id: string) => void;
  refreshRotation?: (id: string, path: string) => void;
  taskWorkspaces?: Pick<TaskWorkspaces, 'request' | 'paths' | 'getByPath' | 'beginOpen' | 'verify'> & Partial<Pick<TaskWorkspaces, 'decorate' | 'primaryFor'>>;
  manifest?: () => Promise<GetGlobalSettingsResponseData>;
  reloadPimoteExtensions?: () => Promise<void>;
  notifyConversationArchived?: (transcriptPath: string) => void;
  changeHistoryRecorder?: ConversationChangeRecorder;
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

/** The synthetic workspace row for a conversation cwd the registry does not list:
 *  classified on the fly with plain defaults.
 *  Pure construction from explicit inputs — the cwd is never listed or
 *  curated merely because a conversation was opened there. */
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
    activeConversationCount: 0,
    externalProcessCount: 0,
  };
}

async function resolveWorkspaceInfoForConversation(
  workspacePath: string,
  conversationManager: WsConversationManager,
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
    enrichActiveConversationCounts([workspace.value], conversationManager.getAllConversations());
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
        activeConversationCount: 0,
        externalProcessCount: 0,
      };
    }
  }
  if (listed && workspaceRegistry) {
    void workspaceRegistry.requestStatusRefresh([workspace]).catch(() => {});
  }
  taskWorkspaces?.decorate?.([workspace]);
  enrichActiveConversationCounts([workspace], [...conversationManager.getAllConversations(), ...(conversationManager.agentActivity?.listLiveConversations() ?? [])]);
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
 * registry no longer names it) and cannot orphan the conversations the replacement
 * now owns. Pending UI responses survive on the ManagedSlot for replay when
 * the replacement's reconnect commands reclaim conversations via claimConversation().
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

/** Close one live conversation for every observer and resolve its pending UI. */
export async function closeConversationForObservers(
  conversationManager: Pick<PimoteConversationManager, 'closeConversation'>,
  clientRegistry: ClientRegistry,
  conversationId: string,
  slot: ManagedSlot,
  reason?: ConversationClosedEvent['reason'],
): Promise<void> {
  await runSlotLifecycle(slot, 'close', async () => {
    const observerClientIds = slot.observers ? [...slot.observers.keys()] : [];
    for (const clientId of observerClientIds) {
      clientRegistry.get(clientId)?.sendConversationClosedEvent(conversationId, reason);
    }
    for (const handler of clientRegistry.values()) {
      if (typeof handler.forgetClosedSlot === 'function') {
        handler.forgetClosedSlot(slot);
      }
    }
    if (slot.slotState) {
      resolveAllSlotPendingUi(slot);
    }
    await conversationManager.closeConversation(conversationId);
  });
}

interface CommandId {
  value: string;
  type: PimoteCommand['type'];
}

interface OpenConversationResponsePayload {
  conversationId: string;
  workspacePath: string;
  workspace: WorkspaceInfo;
  meta?: ReturnType<typeof makeConversationMeta>;
  commands?: Array<CommandInfo>;
  initialSnapshot?: FullResyncEvent;
}

export class WsHandler {
  private subscribedConversations = new Set<string>();
  private readonly archiveProtection = new Set<string>();
  private windowedConversations = new Set<string>();
  private readonly agentObservers = new Map<string, AgentObserver>();
  private readonly boardObservers = new Map<string, () => void>();
  private fdWarningEmitted = false;
  private viewedConversationId: string | null = null;
  /** Pending login prompt/select inputs keyed by requestId (mirrors pendingUiResponses). */
  private pendingLoginInputs = new Map<string, { resolve: (v: string) => void; reject: (e: unknown) => void }>();
  /** AbortController for the in-flight login flow this connection initiated, if any. */
  private loginAbort: AbortController | null = null;
  private readonly workspaceConnectionId = randomUUID();
  private readonly gateway?: Gateway;
  private readonly client?: ClientSocket;
  private readonly ws: EventSocket & { close(): void };
  private readonly peer: boolean;
  private readonly unsubscribeLive?: () => void;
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
    private readonly conversationManager: WsConversationManager,
    private readonly conversationRecords: WsConversationRecords,
    private readonly socket: EventSocket & { close(): void },
    private readonly pushNotificationService: PushNotificationService,
    private readonly conversationMetadataStore: WsConversationMetadataStore,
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
    private readonly user: string = DEFAULT_USER_NAME,
    private readonly themePreferences?: ThemePreferences,
    private readonly appService?: AppService,
    private readonly acceptsConversationInvites = false,
    federationRole?: { shareManager: boolean } | Federation,
    localId?: string,
    private readonly externalConversations?: ExternalConversations,
    private readonly conversationOrchestrator?: ConversationOrchestrator,
  ) {
    this.clientId = clientId;
    const peer = federationRole && !('gateway' in federationRole) ? federationRole : undefined;
    this.peer = !!peer;
    this.client = localId && !this.peer ? new ClientSocket(socket, localId) : undefined;
    this.ws = this.client ?? socket;
    if (userProfiles) {
      this.unsubscribeLive = this.conversations?.subscribeLive(user, (event) => {
        if (this.isCurrentConnection()) {
          this.sendEvent(event);
        }
      });
    }
    if (peer && !peer.shareManager) {
      this.hiddenManager = new ManagerPrivacy(managerRoot, (id) =>
        id === agentConversationId(managerRoot)
          ? managerRoot
          : (conversationManager.getAgent?.(id)?.folder ?? externalConversations?.getSummary(id)?.cwd ?? conversationManager.getConversation(id)?.workspacePath),
      );
    }
    if (federationRole && 'gateway' in federationRole) {
      this.gateway = federationRole.gateway(this.ws, clientId, user, acceptsConversationInvites, this, () => userProfiles?.autoAdvance(user) ?? true);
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

  getViewedConversationId(): string | null {
    return this.viewedConversationId;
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
      const visible = this.hiddenManager ? this.hiddenManager.rotation(contribution) : contribution;
      if (!this.peer && this.conversations && this.userProfiles) {
        const hosts = new Set(visible.rows.filter((row) => !row.archived).map((row) => row.conversationId));
        return { ...visible, guestRuns: await this.conversations.guestRuns(this.user, hosts) };
      }
      return visible;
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

  async viewConversation(command: Extract<PimoteCommand, { type: 'view_conversation' }>) {
    this.viewedConversationId = command.conversationId;
    const external = this.externalConversations?.getLive(command.conversationId);
    if (external?.isAttached(this)) {
      external.markViewed();
    }
    const agent = this.conversationManager.agentActivity?.get(command.conversationId);
    if (agent) {
      agent.slotState.needsAttention = false;
    }
    const viewedSlot = this.conversationManager.getConversation(command.conversationId);
    if (viewedSlot) {
      viewedSlot.slotState.needsAttention = false;
      // Always send current panel state so the client syncs after switching conversations
      this.sendEvent({ type: 'panel_update', conversationId: command.conversationId, cards: getMergedPanelCards(viewedSlot.slotState.panelState) });
      this.sendSilentDownloadSnapshot(viewedSlot);
    }
    await this.selectConversationForUser(command.conversationId, command.workspacePath, command.automatic === true);
  }

  /** Peers can render the people in an open conversation, not browse the origin's directory or edit its profiles. */
  private async peerParticipantData(command: Extract<PimoteCommand, { type: 'conversation_directory' | 'get_agent_icon' | 'get_user_icon' }>) {
    const { conversationId } = command;
    const conversations = this.globalSettings?.conversations;
    if (!conversations || !conversationId || !this.userProfiles?.hasOpenConversation(this.user, conversationId)) {
      throw new Error('Conversation unavailable');
    }
    if (command.type === 'get_user_icon') {
      if (!this.userProfiles.hasOpenConversation(command.username, conversationId)) {
        throw new Error('User icon unavailable');
      }
      return this.userProfiles.icon(command.username, command.revision);
    }
    if (command.type === 'get_agent_icon') {
      const { agentId } = command;
      if ((this.hiddenManager && agentId === agentConversationId(this.managerRoot)) || (agentId !== conversationId && !conversations.directory.isGuest(conversationId, agentId))) {
        throw new Error('Agent icon unavailable');
      }
      return conversations.directory.agentIcon(agentId, command.revision);
    }
    const directory = await conversations.list(this.user, conversationId);
    const members = directory.members
      .filter((member) => !member.workspacePath || !this.hiddenManager || this.hiddenManager.allows(member.workspacePath))
      .map(({ kind, id, name, handle }) => ({ kind, id, name, handle }));
    const humans = new Set(members.filter((member) => member.kind === 'human').map(({ id }) => id));
    const agents = new Set(members.filter((member) => member.kind === 'agent').map(({ id }) => id));
    return {
      projectedUser: this.user,
      members,
      userIcons: Object.fromEntries(Object.entries(this.userProfiles.iconRevisions()).filter(([name]) => humans.has(name))),
      agentIcons: Object.fromEntries(Object.entries(directory.agentIcons ?? {}).filter(([id]) => agents.has(id))),
      teams: [],
      agents: [],
      humans: [],
      affinity: [],
    } satisfies ConversationDirectory;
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
    if ((parsed.type === 'rotation_action' || parsed.type === 'work_item_action') && Buffer.byteLength(raw) > 64 * 1024) {
      this.sendResponse(id, false, undefined, 'Rotation action is too large');
      return;
    }

    try {
      const command = this.client ? fromClient(this.client.localId, parsed, !!this.gateway) : parsed;
      this.hiddenManager?.assertCommand(command);
      if (this.peer && (command.type === 'get_backlog' || command.type === 'work_item_action')) {
        throw new Error('Backlog items are local to their server');
      }
      if (this.peer && command.type === 'rotation_action' && 'conversationId' in command.action && isTeamConversationId(command.action.conversationId)) {
        throw new Error('Team boards are local to their server');
      }
      const pending = this.gateway?.command(command);
      if (pending) {
        const { success, data, error } = await pending;
        this.sendResponse(id, success, data, error);
        return;
      }
      if ('conversationIds' in command && command.conversationIds.some((id) => isAgentConversationId(id) || isTeamConversationId(id))) {
        throw new Error(`${command.type} is not supported for pinned Agent conversations or Team boards`);
      }
      if (
        command.conversationId &&
        isTeamConversationId(command.conversationId) &&
        (this.peer ||
          ![
            'open_conversation',
            'close_conversation',
            'detach_conversation',
            'view_conversation',
            'get_transcript_window',
            'get_entry_content',
            'get_state',
            'get_messages',
            'get_conversation_meta',
            'conversation_directory',
            'get_commands',
            'prompt',
            'submit_chat_message',
          ].includes(command.type))
      ) {
        throw new Error(`${command.type} is not supported for Team boards`);
      }
      if (
        command.conversationId &&
        isAgentConversationId(command.conversationId) &&
        [
          'archive_conversation',
          'delete_conversation',
          'rename_conversation',
          'invite_to_conversation',
          'remove_guest',
          'list_conversation_invitees',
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
      if (this.peer && (command.type === 'conversation_directory' || command.type === 'get_user_icon' || command.type === 'get_agent_icon')) {
        this.sendResponse(id, true, await this.peerParticipantData(command));
        return;
      }
      switch (command.type) {
        case 'get_user_icon':
        case 'save_user_icon': {
          if (this.peer || !this.userProfiles) {
            throw new Error('User profiles unavailable');
          }
          if (command.type === 'get_user_icon') {
            this.sendResponse(id, true, this.userProfiles.icon(command.username, command.revision));
          } else {
            this.assertCurrentConnection();
            if (await this.userProfiles.saveIcon(this.user, command.svg)) {
              this.conversations?.changed();
            }
            this.sendResponse(id, true);
          }
          break;
        }
        case 'conversation_directory':
        case 'save_team':
        case 'get_agent_icon':
        case 'save_agent_icon':
        case 'save_agent_affinity': {
          const conversations = this.conversations;
          if (!conversations) {
            throw new Error('Conversations unavailable');
          }
          if (command.type === 'conversation_directory') {
            if (command.conversationId !== undefined && typeof command.conversationId !== 'string') {
              throw new Error('Invalid conversation');
            }
            const directory = await conversations.list(this.user, command.conversationId);
            directory.userIcons = this.userProfiles?.iconRevisions();
            if (this.userProfiles?.inheritsIcon(this.user)) {
              directory.inheritedUserIcon = true;
            }
            this.sendResponse(id, true, directory);
          } else if (command.type === 'get_agent_icon') {
            this.sendResponse(id, true, await conversations.directory.agentIcon(command.agentId, command.revision));
          } else if (command.type === 'save_team') {
            const team = await conversations.saveTeam(this.user, command, (user, teamId) =>
              WsHandler.closeForUser(this.conversationManager, this.clientRegistry, this.userProfiles, user, teamId),
            );
            this.sendResponse(id, true, team);
          } else {
            const save = () =>
              command.type === 'save_agent_icon'
                ? conversations.directory.saveAgentIcon(command.agentId, command.svg)
                : conversations.directory.saveAgentAffinity(command.agentId, command.workspaces);
            const runtime = this.globalSettings?.configRuntime;
            await (runtime ? runtime.serializeFileEdit(save) : save());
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
          if ((request.op === 'index' || request.op === 'archives') && !this.workspaceListing) {
            throw new Error('Task listing is unavailable on this connection');
          }
          const result =
            request.op === 'index'
              ? { index: await this.workspaceListing?.taskIndex(request) }
              : request.op === 'archives'
                ? { archives: await this.workspaceListing?.archiveIndex(request, this.user, this.hiddenManager?.listed) }
                : request.op === 'archive' || request.op === 'create'
                  ? await tasks.request(request, this.user)
                  : await tasks.request(request);
          if (result.tasks && this.userProfiles) {
            const open = this.userProfiles.openConversations();
            for (const task of result.tasks) {
              for (const conversation of task.conversations) {
                conversation.openUsers = open.users(task.path, conversation.id);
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

        case 'get_backlog':
        case 'work_item_action': {
          this.assertCurrentConnection();
          const rotation = this.globalSettings?.rotation;
          if (!rotation?.backlog || !rotation.workItemAction) {
            throw new Error('Backlog unavailable');
          }
          this.sendResponse(id, true, command.type === 'get_backlog' ? rotation.backlog(this.user) : await rotation.workItemAction(this.user, command.action));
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

        case 'list_conversations': {
          const folder = await this.conversationManager.agentFolder?.(command.workspacePath);
          if (folder && this.conversationManager.agentActivity) {
            this.hiddenManager?.assertPath(folder);
            const users = this.userProfiles?.openConversations().users(folder, agentConversationId(folder));
            const workspace = await this.resolveWorkspaceInfo(folder);
            const info = this.conversationManager.agentActivity.info(folder, workspace.agent?.name ?? basename(folder), users);
            this.sendResponse(id, true, { conversations: [info] });
            break;
          }
          const { workspacePath } = command;
          const entries = await listWorkspaceConversations(workspacePath, {
            records: this.conversationRecords,
            metadata: this.conversationMetadataStore,
            live: () => this.conversationManager.getAllConversations(),
            external: (path) => this.externalConversations?.list(path, true) ?? [],
          });
          const open = this.userProfiles?.openConversations();
          const conversations = entries
            .filter((row) => (command.includeArchived || !row.archived) && (!row.cwd || row.cwd === workspacePath || !this.hiddenManager || this.hiddenManager.allows(row.cwd)))
            .map((row) => ({
              ...row,
              firstMessage: row.firstMessage || undefined,
              cwd: row.cwd !== workspacePath || row.harnessId ? row.cwd : undefined,
              openUsers: open?.users(workspacePath, row.id),
            }));
          this.sendResponse(id, true, { conversations });
          break;
        }

        case 'get_transcript_window':
        case 'get_entry_content': {
          validateTranscriptRequest(command);
          if (isTeamConversationId(command.conversationId)) {
            const board = this.readBoard(command.conversationId);
            this.sendResponse(id, true, command.type === 'get_transcript_window' ? board.window(command.query) : board.content(command.entryIds, command.leafId));
            break;
          }
          const agent = this.agentObservers.get(command.conversationId);
          if (agent) {
            this.assertCurrentConnection();
            const { history } = agent.projection;
            this.sendResponse(id, true, command.type === 'get_transcript_window' ? await history.window(command.query) : await history.content(command.entryIds, command.leafId));
            break;
          }
          const external = this.externalConversations?.getLive(command.conversationId);
          const slot = external ? undefined : this.conversationManager.getConversation(command.conversationId);
          const history = external?.isAttached(this) ? external.history : slot && !isSlotClosing(slot) && this.isAttachedTo(slot) ? slot.conversationSurface?.history : undefined;
          if (!history) {
            throw new Error('Open the conversation before reading its transcript');
          }
          const result = command.type === 'get_transcript_window' ? history.window(command.query) : history.content(command.entryIds, command.leafId);
          this.sendResponse(id, true, result);
          break;
        }

        case 'open_conversation': {
          validateTranscriptRequest(command);
          if (command.conversationId && command.harnessId !== undefined) {
            throw new Error('The harness is fixed when a conversation is created');
          }
          if (command.provider !== undefined && typeof command.provider !== 'string') {
            throw new Error('Invalid model provider');
          }
          if (command.modelId !== undefined && typeof command.modelId !== 'string') {
            throw new Error('Invalid model ID');
          }
          // New conversation creation
          if (!command.conversationId) {
            if (!command.workspacePath) {
              this.sendResponse(id, false, undefined, 'workspace_required');
              break;
            }
            const target = await this.newConversationTarget(command);
            if (target.harnessId !== NATIVE_HARNESS_ID) {
              await this.openExternalConversation(id, { ...command, ...target }, target.thinkingLevel);
              break;
            }
            const attached = await this.openNewConversationInWorkspace(command.workspacePath, command.transcript, target);
            if (command.transcript) {
              this.windowedConversations.add(attached.conversationId);
            } else {
              this.windowedConversations.delete(attached.conversationId);
            }
            const slot = this.conversationManager.getConversation(attached.conversationId);
            if (attached.meta?.durable) {
              this.sendResponse(id, true, attached);
              break;
            }
            this.sendResponse(id, true, { ...attached, initialSnapshot: slot && !command.transcript ? this.makeFullResyncEvent(attached.conversationId, slot) : undefined });
            await this.sendConflictEventIfNeeded(attached.conversationId, attached.workspacePath);
            break;
          }

          // Existing conversation: attach this observer to the live runtime when present.
          const requestedConversationId = command.conversationId;
          if (command.archived) {
            await this.conversationManager.withConversationOperation(requestedConversationId, async () => {
              const response = await this.readArchive(requestedConversationId, command.workspacePath, command.restoreArchive);
              this.sendResponse(id, true, response);
            });
            break;
          }
          if (command.transcript) {
            this.windowedConversations.add(requestedConversationId);
          } else {
            this.windowedConversations.delete(requestedConversationId);
          }
          await this.conversationManager.withConversationOperation(requestedConversationId, async () => {
            if (isTeamConversationId(requestedConversationId)) {
              this.sendResponse(id, true, await this.attachBoard(requestedConversationId, command.transcript));
              return;
            }
            if (isAgentConversationId(requestedConversationId)) {
              const folder = command.workspacePath
                ? await this.conversationManager.agentFolder?.(command.workspacePath)
                : await this.conversationManager.resolveAgentFolder?.(requestedConversationId);
              if (!folder || agentConversationId(folder) !== requestedConversationId) {
                throw new Error('conversation_not_found');
              }
              this.hiddenManager?.assertPath(folder);
              const agent = await this.conversationManager.openAgent?.(folder);
              if (!agent || agent.id !== requestedConversationId) {
                throw new Error('conversation_not_found');
              }
              this.sendResponse(id, true, await this.attachAgent(agent, command.transcript, true));
              return;
            }
            if (this.externalConversations?.has(requestedConversationId)) {
              const summary = this.externalConversations.getSummary(requestedConversationId);
              if (summary?.cwd && (summary.archived || this.globalSettings?.taskWorkspaces?.getByPath(summary.cwd)?.state === 'archived')) {
                this.hiddenManager?.assertPath(summary.cwd);
                this.sendResponse(id, false, undefined, 'conversation_archived');
                return;
              }
              await this.openExternalConversation(id, command);
              return;
            }
            const existing = this.conversationManager.getConversation(requestedConversationId);
            let conversationId: string;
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
              const existingConversationPath = existing.session.sessionFile;
              if (existingConversationPath && this.conversationMetadataStore.isArchived(existingConversationPath)) {
                this.sendResponse(id, false, undefined, 'conversation_archived');
                return;
              }
              conversationId = requestedConversationId;
              slot = existing;
              restoreMode = await withWorkspaceOpen(tasks, existing.workspacePath, () =>
                this.syncConversationToClient(requestedConversationId, existing, command.lastCursor, command.lastReplayId, undefined, command.transcript),
              );
            } else {
              // Reopen from disk. A ID-only deep link carries no workspace: resolve
              // the conversation's record by searching known workspaces (archived included).
              // No record anywhere → the conversation is gone for good (never persisted,
              // pruned idle slot): report it as a definitive not-found so the client
              // drops its orphan instead of retrying forever.
              const record = await this.findConversationRecord(requestedConversationId, command.workspacePath);
              if (!record) {
                this.sendResponse(id, false, undefined, 'conversation_not_found');
                return;
              }
              if (this.conversationMetadataStore.isArchived(record.sessionFilePath) || this.globalSettings?.taskWorkspaces?.getByPath(record.workspacePath)?.state === 'archived') {
                this.sendResponse(id, false, undefined, 'conversation_archived');
                return;
              }

              conversationId = await this.reopenConversationRecord(requestedConversationId, record);
              const reopenedSlot = this.conversationManager.getConversation(conversationId);
              if (!reopenedSlot) {
                throw new Error(`Conversation slot disappeared after opening ${conversationId}`);
              }
              slot = reopenedSlot;
              restoreMode = await this.syncConversationToClient(conversationId, slot, undefined, undefined, 'disk_full_resync', command.transcript);
              reopenedFromDisk = true;
            }

            this.broadcastNativeSidebar(conversationId, slot.workspacePath);
            await this.linkConversationForUser(conversationId, slot.workspacePath);
            this.sendResponse(id, true, {
              conversationId,
              workspacePath: slot.workspacePath,
              restoreMode,
              workspace: await this.resolveWorkspaceInfo(slot.workspacePath),
              meta: makeConversationMeta(
                slot.session,
                this.conversationManager.getLastKnownGitBranch(conversationId),
                this.conversationManager.getLastKnownGitScope?.(conversationId),
              ),
              commands: getConversationCommands(slot.session),
            });
            if (reopenedFromDisk) {
              await this.sendConflictEventIfNeeded(conversationId, slot.workspacePath);
            }
          });
          break;
        }

        case 'archive_view_state': {
          this.assertCurrentConnection();
          await this.conversationManager.withConversationOperation(command.conversationId, () => this.protectArchive(command.conversationId, command.protected, !!command.draft));
          this.sendResponse(id, true);
          break;
        }

        case 'expire_draft':
        case 'detach_conversation': {
          const detachConversationId = command.conversationId;
          if (!detachConversationId) {
            this.sendResponse(id, false, undefined, 'conversationId is required');
            break;
          }
          await this.detachConversationForUser(detachConversationId, command.type === 'expire_draft' ? { expireDraft: true } : { exceptClientId: this.clientId });
          this.sendResponse(id, true);
          break;
        }

        case 'remove_guest': {
          const access = this.liveConversationAccess(command.conversationId);
          if (!this.conversations || !access || access.archived || !access.isAttached(this)) {
            throw new Error('Open this conversation before removing a guest.');
          }
          await this.conversations.removeGuest(command.conversationId, command.agentId);
          this.sendResponse(id, true);
          break;
        }

        case 'list_conversation_invitees':
        case 'invite_to_conversation': {
          const { access, recipients } = this.conversationInvitees(command.conversationId);
          if (command.type === 'list_conversation_invitees') {
            this.sendResponse(id, true, { users: [...recipients.keys()].sort() } satisfies ListConversationInviteesResponseData);
            break;
          }
          const invitation: ConversationInvitationEvent = {
            type: 'conversation_invitation',
            conversationId: command.conversationId,
            workspacePath: access.workspacePath,
            conversationName: access.conversationName,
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

        case 'close_conversation': {
          const closeConversationId = command.conversationId;
          if (!closeConversationId) {
            this.sendResponse(id, false, undefined, 'conversationId is required');
            break;
          }

          if (isAgentConversationId(closeConversationId) || isTeamConversationId(closeConversationId)) {
            await this.detachConversationForUser(closeConversationId);
            this.sendConversationClosedEvent(closeConversationId);
            this.sendResponse(id, true);
            break;
          }
          if (this.externalConversations?.has(closeConversationId)) {
            const wasObserver = this.subscribedConversations.has(closeConversationId);
            await this.externalConversations.close(closeConversationId);
            await this.unlinkExternalConversation(closeConversationId);
            if (!wasObserver) {
              this.sendConversationClosedEvent(closeConversationId);
            }
            this.sendResponse(id, true);
            break;
          }

          await this.conversationManager.withConversationOperation(closeConversationId, async () => {
            const closingSlot = this.conversationManager.getConversation(closeConversationId);
            if (closingSlot) {
              this.hiddenManager?.assertPath(closingSlot.workspacePath);
              const wasObserver = closingSlot.observers.has(this.clientId);
              await this.closeConversationForObservers(closeConversationId, closingSlot);
              if (!wasObserver) {
                this.sendConversationClosedEvent(closeConversationId);
              }
            } else {
              if (this.hiddenManager) {
                // Even a dormant close removes every holder's profile link.
                await this.findConversationRecord(closeConversationId);
              }
              this.sendConversationClosedEvent(closeConversationId);
            }
            // Closed conversations leave every user's profile — close_conversation only
            // arrives from cancelled opens and legacy clients, and a surviving
            // link would reopen the conversation the user closed. No exclusion,
            // mirroring the archive path.
            if (this.userProfiles) {
              for (const affectedUser of await this.userProfiles.unlinkAll(closeConversationId)) {
                WsHandler.broadcastUserConversationsChanged(this.userProfiles, this.clientRegistry, affectedUser);
              }
            }
          });

          this.sendResponse(id, true);
          break;
        }

        case 'delete_conversation': {
          const deleteConversationId = command.conversationId;
          const deleteWorkspacePath = command.workspacePath;
          if (!deleteConversationId || !deleteWorkspacePath) {
            this.sendResponse(id, false, undefined, 'conversationId and workspacePath are required');
            break;
          }

          const remove = async () => {
            const slot = this.conversationManager.getConversation(deleteConversationId);
            if (slot) {
              this.hiddenManager?.assertPath(slot.workspacePath);
            }
            const tasks = this.globalSettings?.taskWorkspaces;
            if (tasks?.getByPath(deleteWorkspacePath) || (slot && tasks?.getByPath(slot.workspacePath))) {
              throw new Error('Task conversations cannot be deleted. Archive the conversation instead.');
            }
            const deleteActive = async () => {
              if (this.externalConversations?.has(deleteConversationId)) {
                return this.externalConversations.deleteConversation(deleteConversationId, deleteWorkspacePath);
              }
              const file = slot?.session.sessionFile ?? (await this.conversationRecords.resolveConversationPath(deleteWorkspacePath, deleteConversationId));
              if (slot) {
                await this.closeConversationForObservers(deleteConversationId, slot, 'killed');
              }
              const deleted = await this.conversationRecords.deleteConversation(deleteWorkspacePath, deleteConversationId);
              if (deleted && file) {
                await this.conversationMetadataStore.delete(file);
              }
              return deleted;
            };
            const deleted = this.conversationOrchestrator
              ? await this.conversationOrchestrator.deleteHistory(deleteConversationId, deleteWorkspacePath, deleteActive, (file) => this.conversationMetadataStore.delete(file))
              : await deleteActive();
            if (deleted) {
              await this.globalSettings?.conversations?.archiveGuests(deleteConversationId);
            }
            return deleted;
          };
          const deleted = this.conversationOrchestrator
            ? await this.conversationOrchestrator.withTransition(deleteConversationId, remove)
            : await this.conversationManager.withConversationOperation(deleteConversationId, remove);
          if (!deleted) {
            this.sendResponse(id, false, undefined, `Conversation not found: ${deleteConversationId}`);
            break;
          }
          this.globalSettings?.onConversationDeleted?.(deleteConversationId);
          await this.globalSettings?.changeHistoryRecorder?.delete(deleteConversationId);
          if (this.userProfiles) {
            for (const user of await this.userProfiles.unlinkAll(deleteConversationId, 'delete')) {
              WsHandler.broadcastUserConversationsChanged(this.userProfiles, this.clientRegistry, user);
              WsHandler.sendToUser(this.clientRegistry, user, { type: 'rotation_changed' });
            }
          }
          WsHandler.broadcastEvent(this.clientRegistry, { type: 'conversation_deleted', conversationId: deleteConversationId, workspacePath: deleteWorkspacePath });
          this.subscribedConversations.delete(deleteConversationId);
          if (this.viewedConversationId === deleteConversationId) {
            this.viewedConversationId = null;
          }
          this.workspaceListing?.invalidateConversationMetadata([deleteWorkspacePath]);
          this.sendResponse(id, true);
          break;
        }

        case 'archive_conversation': {
          const archiveConversationIds = command.conversationIds;
          const archiveWorkspacePath = command.workspacePath;
          if (!archiveConversationIds?.length || !archiveWorkspacePath) {
            this.sendResponse(id, false, undefined, 'conversationIds and workspacePath are required');
            break;
          }

          if (command.abort !== undefined && (command.abort !== true || command.archived !== true || archiveConversationIds.length !== 1)) {
            throw new Error('Abort and archive requires a single conversation.');
          }
          let archivedCount = 0;
          for (const archiveConversationId of archiveConversationIds) {
            await this.conversationManager.withConversationOperation(archiveConversationId, async () => {
              const external = this.externalConversations;
              if (external?.has(archiveConversationId)) {
                const update = () => external.archive(archiveConversationId, archiveWorkspacePath, command.archived, this.user, command.abort);
                const found = command.archived ? await update() : await withWorkspaceOpen(this.globalSettings?.taskWorkspaces, archiveWorkspacePath, update);
                if (found) {
                  if (command.archived) {
                    await this.globalSettings?.conversations?.archiveGuests(archiveConversationId);
                    await this.unlinkExternalConversation(archiveConversationId, 'archived');
                  } else {
                    await this.resumeReaders(archiveConversationId);
                  }
                  this.globalSettings?.refreshRotation?.(archiveConversationId, archiveWorkspacePath);
                  this.broadcastConversationArchived(archiveConversationId, archiveWorkspacePath, command.archived);
                  archivedCount++;
                }
                return;
              }
              const archiveSlot = this.conversationManager.getConversation(archiveConversationId);
              if (archiveSlot) {
                this.hiddenManager?.assertPath(archiveSlot.workspacePath);
              }
              const archiveConversationPath =
                archiveSlot?.session.sessionFile ?? (await this.conversationRecords.resolveConversationPath(archiveWorkspacePath, archiveConversationId));
              if (!archiveConversationPath) {
                return;
              }

              if (command.archived) {
                assertArchiveAllowed(
                  this.globalSettings?.rotation,
                  archiveConversationId,
                  !command.abort && !!archiveSlot && this.conversationManager.canArchive?.(archiveSlot) === false,
                  this.user,
                );
                if (command.abort && archiveSlot?.workspacePath !== archiveWorkspacePath) {
                  throw new Error('Conversation changed. Refresh and try again.');
                }
              }
              const transcriptPath = command.archived
                ? await archiveConversationRecord(
                    archiveConversationPath,
                    this.conversationMetadataStore,
                    archiveSlot && { slot: archiveSlot, abort: command.abort, close: () => this.closeConversationForObservers(archiveConversationId, archiveSlot, 'archived') },
                    this.user,
                  )
                : undefined;
              if (command.archived) {
                await this.globalSettings?.conversations?.archiveGuests(archiveConversationId);
                await WsHandler.unlinkConversationProfiles(archiveConversationId, this.clientRegistry, this.userProfiles, 'archived');
              } else {
                await withWorkspaceOpen(this.globalSettings?.taskWorkspaces, archiveWorkspacePath, () =>
                  this.conversationMetadataStore.setArchived(archiveConversationPath, false),
                );
                await this.resumeReaders(archiveConversationId);
              }
              this.globalSettings?.refreshRotation?.(archiveConversationId, archiveWorkspacePath);
              this.broadcastConversationArchived(archiveConversationId, archiveWorkspacePath, command.archived);
              if (transcriptPath) {
                this.globalSettings?.notifyConversationArchived?.(transcriptPath);
              }
              archivedCount++;
            });
          }

          this.workspaceListing?.invalidateConversationMetadata([archiveWorkspacePath]);
          this.sendResponse(id, true, { archived: command.archived, count: archivedCount });
          break;
        }

        case 'rename_conversation': {
          const renameConversationId = command.conversationId;
          const renameWorkspacePath = command.workspacePath;
          const renameName = command.name.trim();
          if (!renameConversationId || !renameWorkspacePath) {
            this.sendResponse(id, false, undefined, 'conversationId and workspacePath are required');
            break;
          }
          if (!renameName) {
            this.sendResponse(id, false, undefined, 'name is required');
            break;
          }

          const renameSlot = this.conversationManager.getConversation(renameConversationId);
          if (this.externalConversations?.has(renameConversationId)) {
            if (!(await this.externalConversations.rename(renameConversationId, renameWorkspacePath, renameName))) {
              throw new Error(`Conversation not found in workspace: ${renameConversationId}`);
            }
          } else if (renameSlot) {
            renameSlot.session.setSessionName(renameName);
          } else {
            const renamed = await this.conversationRecords.renameConversation(renameWorkspacePath, renameConversationId, renameName);
            if (!renamed) {
              this.sendResponse(id, false, undefined, `Conversation not found: ${renameConversationId}`);
              break;
            }
          }

          const renameEvent = {
            type: 'conversation_renamed' as const,
            conversationId: renameConversationId,
            workspacePath: renameWorkspacePath,
            name: renameName,
          };
          WsHandler.broadcastEvent(this.clientRegistry, renameEvent);

          this.workspaceListing?.invalidateConversationMetadata([renameWorkspacePath]);
          this.sendResponse(id, true, { name: renameName });
          break;
        }

        case 'takeover_workspace': {
          const result = await withWorkspaceOpen(this.globalSettings?.taskWorkspaces, command.workspacePath, async () => {
            const target = this.conversationOrchestrator?.nativeCreationTarget();
            const killedProcesses = await killExternalPiProcesses(command.workspacePath);
            const { conversationId, workspacePath, workspace } = await this.attachCreatedConversation(
              await this.conversationManager.openConversation(command.workspacePath, undefined, target),
            );
            return { conversationId, workspacePath, workspace, killedProcesses };
          });
          this.sendResponse(id, true, result);
          break;
        }

        // Voice call control
        case 'call_connected': {
          const ok =
            !this.peer &&
            this.isCurrentConnection() &&
            this.resolveVoiceOrchestrator()?.connected({ conversationId: command.conversationId, clientId: this.clientId, bindId: command.bindId });
          this.sendResponse(id, !!ok, undefined, ok ? undefined : 'not_call_holder');
          break;
        }
        case 'call_abort': {
          const voice = this.resolveVoiceOrchestrator();
          const { conversationId } = command;
          if (this.peer || !this.isCurrentConnection() || voice?.callHolder.get(conversationId) !== this.clientId || !voice.hasMedia(conversationId)) {
            this.sendResponse(id, false, undefined, 'not_call_holder');
            break;
          }
          const agent = this.conversationManager.getAgent?.(conversationId);
          if (agent) {
            await agent.cancel();
          } else {
            const slot = this.conversationManager.getSlot(conversationId);
            slot?.eventBusRef.current?.emit('pimote:voice:cancel-pending', undefined);
            await slot?.session.abort();
          }
          this.sendResponse(id, true);
          break;
        }

        case 'call_bind': {
          if (!command.queue && this.externalConversations?.has(command.conversationId)) {
            this.sendResponse(id, false, undefined, 'call_bind_failed_unsupported_conversation');
            break;
          }
          const voice = this.resolveVoiceOrchestrator();
          if (this.peer || !voice || (this.globalSettings?.capabilities && !this.globalSettings.capabilities().voice)) {
            this.sendResponse(id, false, undefined, 'call_bind_failed_internal');
            break;
          }
          const conversationId = command.queue ? agentConversationId(this.managerRoot) : command.conversationId;
          const bind: BindCallArgs = {
            conversationId,
            clientId: this.clientId,
            username: this.user,
            force: command.force === true,
            bindId: command.id,
            queue: command.queue === true,
            car: command.car === true,
          };
          const activate = () => {
            if (!this.isCurrentConnection()) {
              throw new CallBindError('call_bind_failed_internal');
            }
            return voice.bindCall(bind);
          };
          try {
            const data = await this.conversationManager.withConversationOperation(conversationId, async () => {
              // Bind without creating a transcript observer or changing browser selection.
              if (isAgentConversationId(conversationId)) {
                const folder = await this.conversationManager.resolveAgentFolder?.(conversationId);
                const chat = folder && (await this.conversationManager.openAgent?.(folder));
                if (!chat || chat.id !== conversationId) {
                  throw new CallBindError('call_bind_failed_conversation_not_found');
                }
                return activate();
              }
              const existing = this.conversationManager.getSlot(conversationId);
              const slot = existing ?? (await this.attemptCallReopen(conversationId));
              if (!slot) {
                throw new CallBindError('call_bind_failed_conversation_not_found');
              }
              if (!existing) {
                this.broadcastNativeSidebar(conversationId, slot.workspacePath);
              }
              return withWorkspaceOpen(this.globalSettings?.taskWorkspaces, slot.workspacePath, activate);
            });
            this.sendResponse(id, true, data);
            this.sendEvent({ type: 'call_status', conversationId, status: 'binding' });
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
          const voice = this.resolveVoiceOrchestrator();
          const { conversationId, bindId } = command;
          if (!this.peer && this.isCurrentConnection() && voice?.callHolder.get(conversationId) === this.clientId) {
            const end: EndCallArgs = { conversationId, reason: 'user_hangup' };
            if (bindId !== undefined) {
              end.ifBound = { clientId: this.clientId, bindId };
            }
            const endedId = voice.bindId(conversationId);
            await voice.endCall(end);
            if (!end.ifBound) {
              this.sendCallEndedEvent(conversationId, 'user_hangup', endedId);
            }
          }
          this.sendResponse(id, true);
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
          const uiConversationId = command.conversationId;
          if (uiConversationId && this.externalConversations?.has(uiConversationId)) {
            const external = this.externalConversations.getLive(uiConversationId);
            if (!external?.isAttached(this)) {
              throw new Error('Open the conversation before answering its dialogs');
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
              void this.userProfiles.recordParticipation(this.user, uiConversationId, anchor).catch((error: unknown) => {
                console.warn('[WsHandler] Could not record external dialog participation', error);
              });
            }
            this.unparkAfterSubmission(uiConversationId);
            this.sendResponse(id, true);
            break;
          }
          const uiSlot = uiConversationId ? this.conversationManager.getConversation(uiConversationId) : undefined;
          if (uiSlot) {
            if (isSlotClosing(uiSlot)) {
              throw new Error('Conversation is closing');
            }
            const attached = this.isAttachedTo(uiSlot);
            const active = uiSlot.slotState.pendingUiResponses.has(command.requestId);
            const anchor = active && attached && this.userProfiles ? uiSlot.session.sessionManager.getLeafId() : null;
            if (respondToSlotUi(uiSlot, command, this.clientId, attached ? this.user : undefined) === 'answered') {
              this.unparkAfterSubmission(uiSlot.slotState.id);
            }
            if (anchor) {
              await this.recapAccess(uiSlot)?.participate(uiSlot.session, anchor);
            }
          }
          this.sendResponse(id, true);
          break;
        }

        // Multi-conversation & push commands
        case 'view_conversation': {
          await this.viewConversation(command);
          this.sendResponse(id, true);
          break;
        }

        case 'get_conversation_browsers': {
          const access = this.liveConversationAccess(command.conversationId);
          if (!access || !access.isAttached(this)) {
            throw new Error('Open the conversation before viewing its browsers');
          }
          const names = await listBrowsers(browserNamespace(command.conversationId));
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
        case 'reorder_conversations': {
          if (!this.userProfiles) {
            this.sendResponse(id, false, undefined, 'user profiles unavailable');
            break;
          }
          const reorder = await this.userProfiles.reorder(this.user, command.order, command.baseVersion);
          if (reorder.accepted) {
            // The acting connection applied its own order — no echo.
            WsHandler.broadcastUserConversationsChanged(this.userProfiles, this.clientRegistry, this.user, this.clientId);
          } else {
            // A superseded order loses whole; hand the actor the current facts.
            this.sendToClient(WsHandler.userConversationsEvent(this.userProfiles, this.user));
          }
          this.sendResponse(id, true, { accepted: reorder.accepted, orderVersion: reorder.version } satisfies ReorderConversationsResponseData);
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
            WsHandler.broadcastUserConversationsChanged(this.userProfiles, this.clientRegistry, this.user);
            this.sendResponse(id, true, selection);
          } catch (error) {
            this.sendResponse(id, false, undefined, error instanceof Error ? error.message : String(error));
          }
          break;
        }

        case 'get_integrations': {
          const browser = await browserCapability(true);
          const conversations = this.conversationManager.getAllConversations();
          const subagents = conversations.some((slot) => slot.subagentProvider)
            ? 'available'
            : conversations.some((slot) => slot.slotState.extensionsBound)
              ? 'missing'
              : 'unknown';
          this.sendResponse(id, true, { browser, subagents } satisfies GetIntegrationsResponseData);
          break;
        }

        case 'get_agent_settings':
        case 'save_agent_settings': {
          const runtime = this.globalSettings?.configRuntime;
          const models = this.conversationManager.getModelRuntime?.();
          if (this.peer || !runtime || !models) {
            throw new Error('Agent settings unavailable');
          }
          if (command.agentId !== undefined && (typeof command.agentId !== 'string' || !isAgentConversationId(command.agentId))) {
            throw new Error('Invalid Agent');
          }
          const folder = command.agentId ? await this.conversationManager.resolveAgentFolder?.(command.agentId) : undefined;
          const { agentSettings } = await import('./agents/settings.js');
          const data = await agentSettings(runtime, models, command, folder);
          if (command.type === 'save_agent_settings' && folder) {
            this.repoIndex?.invalidateListing();
            WsHandler.broadcastWorkspacesChanged(this.workspaceListing, [folder], [], this.clientRegistry);
            this.conversations?.changed();
          }
          this.sendResponse(id, true, data);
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
          if (!isNonemptyString(command.conversationId) || !Number.isSafeInteger(command.notificationId)) {
            this.sendResponse(id, false, undefined, 'Invalid notification');
            break;
          }
          this.userProfiles?.acknowledgeNotification(this.user, command.conversationId, command.notificationId);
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

        case 'kill_conflicting_conversations': {
          for (const targetConversationId of command.conversationIds) {
            const targetSlot = this.conversationManager.getConversation(targetConversationId);
            if (!targetSlot) {
              continue;
            }

            await this.closeConversationForObservers(targetConversationId, targetSlot, 'killed');
          }
          this.sendResponse(id, true);
          break;
        }

        case 'kill_conflicting_processes': {
          const killManaged = this.conversationManager.getConversation(command.conversationId);
          if (!killManaged) {
            this.sendResponse(id, false, undefined, `Conversation not found: ${command.conversationId}`);
            break;
          }
          const killedProcessCount = await killExternalPiProcesses(killManaged.workspacePath, command.pids);
          this.sendResponse(id, true, { killedCount: killedProcessCount });
          break;
        }

        // Conversation control commands
        case 'submit_chat_message':
        case 'prompt':
        case 'steer':
        case 'follow_up': {
          const bytes = Buffer.byteLength(raw);
          if (bytes > MAX_PROMPT_FRAME_BYTES) {
            throw new Error('Prompt command is too large');
          }
          const send = () => this.handleConversationCommand(command, id, bytes);
          if (this.conversationOrchestrator && command.conversationId) {
            await this.conversationOrchestrator.admitPrompt(command.conversationId, send);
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
          await this.handleConversationCommand(command, id);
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
        case 'new_conversation':
        case 'get_conversation_stats':
        case 'get_recap_anchor':
        case 'request_recap':
        case 'mark_caught_up':
        case 'get_tree':
        case 'get_conversation_meta':
        case 'get_commands':
        case 'complete_args':
        case 'complete_file_refs':
        case 'set_conversation_name':
        case 'dequeue_steering':
        case 'fork':
        case 'fork_conversation':
        case 'navigate_tree':
        case 'set_tree_label': {
          await this.handleConversationCommand(command, id);
          break;
        }

        case 'switch_harness': {
          if (!this.conversationOrchestrator) {
            throw new Error('Harness switching is not available.');
          }
          if (!isNonemptyString(command.conversationId)) {
            throw new Error('conversationId is required');
          }
          if (!isNonemptyString(command.harnessId)) {
            throw new Error('harnessId is required');
          }
          if (!isOptionalString(command.modelId) || !isOptionalString(command.provider) || !isOptionalString(command.compactionPrompt)) {
            throw new Error('Invalid switch_harness parameters');
          }
          if (!this.hasSubscribedConversation(command.conversationId)) {
            throw new Error('Open the conversation before switching harnesses.');
          }
          await this.assertCodingTarget(command.conversationId);
          const result = await this.conversationOrchestrator.switchHarness(command.conversationId, {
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
          if (!isNonemptyString(command.conversationId)) {
            throw new Error('conversationId is required');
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
          await this.assertCodingTarget(command.conversationId, command.workspacePath);
          if (this.globalSettings?.conversations?.busy(command.conversationId)) {
            throw new Error('Wait for the guest Agent to finish before handing off.');
          }
          const user = this.user;
          rotation.startHandoff(user, command.conversationId, (checkSource) => orchestrator.sendHandoff(command.conversationId, command, user, checkSource));
          this.sendResponse(id, true);
          break;
        }

        // -- Global login commands (NOT conversation-scoped) --
        case 'login_list': {
          const providers = await this.conversationManager.getLoginOrchestrator().listProviders();
          this.sendResponse(id, true, { providers });
          break;
        }

        case 'login_begin': {
          const orchestrator = this.conversationManager.getLoginOrchestrator();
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
          await this.conversationManager.getLoginOrchestrator().logout(command.providerId);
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
      this.sendResponse(id, false, error instanceof ConversationAbortError ? error.drafts : undefined, message);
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

  private forgetClosedConversationId(conversationId: string): void {
    for (const slot of this.observedSlots()) {
      if (slot.slotState?.id === conversationId) {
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
    rootConversationId: string,
    path: ReadonlyArray<string>,
    incarnation: string,
    viewGeneration: string,
    snapshot: FullResyncEvent & { cursor: number },
  ): SubagentViewSnapshot {
    const { cursor, ...state } = snapshot;
    return {
      ...state,
      type: 'subagent_view_snapshot',
      conversationId: rootConversationId,
      childConversationId: snapshot.state.conversationId,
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
    const rootConversationId = slot.slotState.id;
    if (change.type === 'generation') {
      return this.sendEvent({
        type: 'subagent_view_generation',
        conversationId: rootConversationId,
        childConversationId: change.childConversationId,
        path,
        incarnation,
        viewGeneration,
      } satisfies SubagentViewGenerationEvent);
    }
    if (change.type === 'snapshot') {
      return sendFullResync(
        { ...change.snapshot, type: 'full_resync', conversationId: change.snapshot.state.conversationId },
        (event) => this.sendSubagentViewChange(slot, { type: 'event', event }, path, incarnation, viewCursor, viewGeneration),
        this.projectSnapshot,
      );
    }
    if (change.type === 'event') {
      if (change.event.type === 'full_resync') {
        return this.sendEvent(
          this.makeSubagentViewSnapshot(rootConversationId, path, incarnation, viewGeneration, {
            ...change.event,
            cursor: viewCursor,
          }),
        );
      }
      return this.sendEvent({
        type: 'subagent_view_event',
        conversationId: rootConversationId,
        childConversationId: change.event.conversationId,
        path,
        incarnation,
        viewCursor,
        viewGeneration,
        event: change.event,
      } satisfies SubagentViewEvent);
    }
    this.untrackOpenViewPath(slot, path);
    return this.sendEvent({ type: 'subagent_view_closed', conversationId: rootConversationId, path, incarnation, reason: change.reason } satisfies SubagentViewClosedEvent);
  }

  private async handleSubagentCommand(command: SubagentCommand, id: CommandId, promptWireBytes?: number): Promise<void> {
    this.assertCurrentConnection();
    const slot = this.conversationManager.getConversation(command.conversationId);
    if (!slot) {
      throw new Error(`Conversation not found: ${command.conversationId}`);
    }
    if (isSlotClosing(slot)) {
      throw new Error('Conversation is closing');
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
      const key = JSON.stringify([command.conversationId, command.path]);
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
              this.sendEvent({ type: 'subagent_step', conversationId: command.conversationId, watchId: watch.id, step });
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
          async (childConversationId) => {
            this.assertCurrentConnection();
            await this.linkViewForUser(slot.slotState.id, command.path, childConversationId);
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
      const unlink = () => this.unlinkViewForUser(slot.slotState.id, command.path);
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
      await host.stop({ path: command.path, incarnation: command.incarnation, expectedConversationId: command.expectedConversationId });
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
        conversationId: command.savedConversationId,
        parentPath: command.parentPath,
        localId: command.localId,
        task: command.task,
        channels: command.channels ?? [],
      };
      const result = await host.resurrect(command.model !== undefined ? { ...resurrectBase, model: command.model } : resurrectBase);
      this.sendResponse(id, true, result);
      return;
    }

    const { type, conversationId, path, incarnation, expectedConversationId, ...fields } = command;
    const view = { path, incarnation, expectedConversationId };
    const relay = { ...fields, conversationId, type: type.slice('subagent_'.length) };
    if (!isAddressedConversationSurfaceCommand(relay)) {
      throw new Error(`Invalid subagent surface command: ${type}`);
    }
    const { conversationId: _conversationId, ...surfaceCommand } = relay;
    // Child queues belong to the borrowed child surface. Never pass the root
    // ledger, because child queue updates do not reconcile against it.
    const caller: ConversationSurfaceCallerContext = { clientId: this.clientId, promptWireBytes, recap: this.recapAccess(slot) };
    const observer = this.viewObserverFor(slot);
    const result = await host.dispatch(observer, view, surfaceCommand, caller);
    this.sendSurfaceResponse(id, result);
  }

  private recapAccess(slot: ManagedSlot): ConversationSurfaceCallerContext['recap'] {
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

  private unparkAfterSubmission(conversationId: string): void {
    void this.globalSettings?.rotation?.messageSent(this.user, conversationId).catch((error: unknown) => {
      console.warn('[WsHandler] Could not unpark conversation after submission', error);
    });
  }

  private externalRecapAccess() {
    const modelRuntime = this.conversationManager.getModelRuntime?.();
    if (!this.userProfiles || !modelRuntime) {
      return undefined;
    }
    return createExternalRecapAccess(this.user, this.userProfiles, () => ({
      modelRuntime,
      recapModel: this.globalSettings?.configRuntime?.snapshot().recapModel,
    }));
  }

  private async dispatchRootSurfaceCommand(slot: ManagedSlot | ExternalSlot, command: PimoteCommand, promptWireBytes?: number): Promise<ConversationSurfaceCommandResult> {
    if (!isAddressedConversationSurfaceCommand(command)) {
      throw new Error(`Unsupported conversation surface command: ${command.type}`);
    }
    const { conversationId, ...surfaceCommand } = command;
    let delivery: ConversationSurfaceCommand = surfaceCommand;
    let route;
    if (
      this.conversations &&
      (surfaceCommand.type === 'prompt' || surfaceCommand.type === 'steer' || surfaceCommand.type === 'follow_up' || surfaceCommand.type === 'submit_chat_message') &&
      !(surfaceCommand.type === 'submit_chat_message' && surfaceCommand.delivery === 'nextTurn') &&
      !/^[!/]/.test(surfaceCommand.message.trimStart()) &&
      ('slotState' in slot ? this.isAttachedTo(slot) : slot.isAttached(this))
    ) {
      route = await this.conversations.address(conversationId, this.user, surfaceCommand.message);
      if (!('slotState' in slot) && !slot.isAttached(this)) {
        throw new Error('Open the conversation before sending commands');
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
      'slotState' in slot
        ? await this.dispatchNativeCommand(slot, delivery, address, promptWireBytes)
        : await dispatchExternalCommand(slot, delivery, this, this.user, this.externalRecapAccess(), address);
    if (route) {
      await this.globalSettings?.rotation?.messageSent(this.user, conversationId);
      await route.accepted();
    } else if (surfaceCommand.type === 'compact') {
      await this.globalSettings?.rotation?.unpark?.(this.user, conversationId);
    } else if (['submit_chat_message', 'prompt', 'steer', 'follow_up'].includes(surfaceCommand.type)) {
      this.unparkAfterSubmission(conversationId);
    }
    return result;
  }

  private async dispatchNativeCommand(
    slot: ManagedSlot,
    surfaceCommand: ConversationSurfaceCommand,
    address: Pick<ConversationSurfaceCallerContext, 'chatAuthor' | 'chatRequestId'>,
    promptWireBytes?: number,
  ): Promise<ConversationSurfaceCommandResult> {
    const surface = slot.conversationSurface;
    if (!surface) {
      throw new Error('Conversation surface is not available');
    }
    const caller: ConversationSurfaceCallerContext = {
      clientId: this.clientId,
      username: this.user,
      isAttached: () => !isSlotClosing(slot) && this.isAttachedTo(slot),
      promptWireBytes,
      recap: this.recapAccess(slot),
      ...address,
    };
    if (surfaceCommand.type === 'navigate_tree') {
      return runSlotLifecycle(slot, 'reset', async () => {
        slot.slotState.treeNavigationInProgress = true;
        slot.slotState.treeNavigationSummarizing = surfaceCommand.summarize === true;
        try {
          const targetId = surface.history.actionTarget(surfaceCommand.targetId);
          const result = await surface.dispatch({ ...surfaceCommand, targetId }, caller);
          slot.slotState.treeNavigationInProgress = false;
          slot.slotState.treeNavigationSummarizing = false;
          if (!isCancelledResult(result)) {
            await this.conversationManager.applyConversationReset(slot);
          }
          return result;
        } finally {
          slot.slotState.treeNavigationInProgress = false;
          slot.slotState.treeNavigationSummarizing = false;
        }
      });
    }
    const result = await surface.dispatch(surfaceCommand, caller);
    if (['set_model', 'cycle_model', 'set_thinking_level', 'cycle_thinking_level', 'set_auto_compaction'].includes(surfaceCommand.type)) {
      this.sendConversationSettingsToObservers(slot.slotState.id, slot);
    }
    return result;
  }

  private async reopenExternalConversation(conversations: ExternalConversations, conversationId: string, requestedPath?: string): Promise<ExternalSlot> {
    const workspacePath = conversations.getSummary(conversationId)?.cwd;
    if (!workspacePath) {
      throw new Error('External conversation not found.');
    }
    const tasks = this.globalSettings?.taskWorkspaces;
    if (requestedPath !== undefined && requestedPath !== workspacePath && (tasks?.getByPath(workspacePath) || tasks?.getByPath(requestedPath))) {
      throw new Error('The conversation does not belong to this task workspace.');
    }
    await this.assertCodingTarget(conversationId, workspacePath);
    return withWorkspaceOpen(tasks, workspacePath, () => conversations.reopen(conversationId));
  }

  private async isAgentHome(path: string): Promise<boolean> {
    return resolve(path) === this.managerRoot || !!(await this.conversationManager.agentFolder?.(path));
  }

  private async assertCodingTarget(conversationId: string, workspacePath?: string): Promise<void> {
    const target =
      workspacePath ??
      this.externalConversations?.getSummary(conversationId)?.cwd ??
      this.conversationManager.getConversation(conversationId)?.workspacePath ??
      this.userProfiles?.get(this.user).find((ref) => ref.conversationId === conversationId)?.workspacePath;
    if (target) {
      this.hiddenManager?.assertPath(target);
      if (await this.isAgentHome(target)) {
        throw new Error('Agent homes have one pinned conversation.');
      }
    }
  }

  private async newConversationTarget(command: OpenConversationCommand): Promise<CreationTarget> {
    const { workspacePath, harnessId, provider, modelId } = command;
    if (workspacePath && (await this.isAgentHome(workspacePath))) {
      if (harnessId !== undefined && harnessId !== NATIVE_HARNESS_ID) {
        throw new Error('Agent homes have one pinned conversation.');
      }
      return { harnessId: NATIVE_HARNESS_ID };
    }
    return this.conversationOrchestrator?.resolveDefaultCreationTarget({ harnessId, provider, modelId }) ?? { harnessId: harnessId ?? NATIVE_HARNESS_ID, provider, modelId };
  }

  private async openExternalConversation(id: CommandId, command: OpenConversationCommand, thinkingLevel?: string, detachId?: string): Promise<void> {
    const conversations = this.externalConversations;
    if (!conversations) {
      throw new Error('External harnesses are not available');
    }
    const existing = command.conversationId;
    const wasLive = existing !== undefined && conversations.getLive(existing) !== undefined;
    let slot: ExternalSlot;
    if (existing) {
      slot = await this.reopenExternalConversation(conversations, existing, command.workspacePath);
    } else {
      const workspacePath = command.workspacePath;
      const harnessId = command.harnessId;
      if (!workspacePath || typeof harnessId !== 'string' || !harnessId) {
        throw new Error('Choose a workspace and a registered harness');
      }
      const tasks = this.globalSettings?.taskWorkspaces;
      slot = await withWorkspaceOpen(tasks, workspacePath, async () => {
        await prepareExternalWorkspace(workspacePath, this.workspaceRegistry, this.repoIndex, tasks, this.conversationManager);
        return conversations.create(workspacePath, harnessId, { modelId: command.modelId, thinkingLevel });
      });
    }
    const { id: conversationId, workspacePath } = slot;
    if (command.transcript) {
      this.windowedConversations.add(conversationId);
    } else {
      this.windowedConversations.delete(conversationId);
    }
    const workspace = await this.resolveWorkspaceInfo(workspacePath);
    await this.linkConversationForUser(conversationId, workspacePath, existing ? undefined : 'start');
    this.attachExternalSlot(slot);
    const restoreMode = existing || command.transcript ? this.syncExternalSlot(slot, wasLive, command) : undefined;
    const snapshot = restoreMode ? undefined : slot.sync().snapshot;
    if (detachId) {
      await this.detachConversationForUser(detachId);
    }
    this.sendResponse(id, true, {
      conversationId,
      workspacePath,
      workspace,
      meta: slot.meta(),
      commands: [],
      restoreMode: existing ? restoreMode : undefined,
      initialSnapshot: snapshot && { ...snapshot, type: 'full_resync', conversationId },
    });
    if (!existing) {
      WsHandler.broadcastExternalOpened(slot, workspace, this.clientRegistry, { user: this.user, excludeClientId: this.clientId });
    }
    this.sendExternalSupplementalState(slot);
  }

  private attachExternalSlot(slot: ExternalSlot): void {
    this.assertCurrentConnection();
    if (this.externalConversations?.getLive(slot.id) !== slot) {
      throw new Error('The external runtime closed while opening');
    }
    slot.attach(
      this,
      (event) => this.sendEvent(event),
      this.user,
      (reason) => this.resyncExternalSlot(slot, reason),
    );
    this.subscribedConversations.add(slot.id);
  }

  private resyncExternalSlot(slot: ExternalSlot, reason?: FullResyncEvent['reason']): void {
    if (!this.isCurrentConnection() || !slot.isAttached(this)) {
      return;
    }
    if (this.windowedConversations.has(slot.id)) {
      const synced = slot.sync(undefined, undefined, {});
      if (synced.transcript) {
        this.sendEvent(reason === undefined ? synced.transcript : { ...synced.transcript, reason });
      }
      return;
    }
    const snapshot = slot.sync().snapshot;
    if (snapshot) {
      const resync: FullResyncEvent = { ...snapshot, type: 'full_resync', conversationId: slot.id };
      if (reason) {
        resync.reason = reason;
      }
      sendFullResync(resync, (event) => this.sendEvent(event), this.projectSnapshot);
    }
  }

  async reattachAfterHarnessSwitch(event: HarnessSwitchedEvent): Promise<void> {
    if (!this.isCurrentConnection() || !this.subscribedConversations.has(event.conversationId)) {
      return;
    }
    const { conversationId, toHarnessId, compacted, summary } = event;
    const windowed = this.windowedConversations.has(conversationId);
    const reason: FullResyncEvent['reason'] | undefined = compacted ? 'compaction' : undefined;

    if (toHarnessId === NATIVE_HARNESS_ID) {
      const slot = this.conversationManager.getConversation(conversationId);
      if (!slot) {
        return;
      }
      const observer = this.makeConversationObserver(slot);
      observer.windowed = windowed;
      await this.claimConversation(conversationId, slot, true, observer);
      const meta = makeConversationMeta(
        slot.session,
        this.conversationManager.getLastKnownGitBranch(conversationId),
        this.conversationManager.getLastKnownGitScope?.(conversationId),
      );
      if (compacted) {
        this.sendEvent({
          type: 'auto_compaction_end',
          conversationId,
          result: { summary: summary ?? '' },
          aborted: false,
          willRetry: false,
          meta,
          cursor: slot.slotState.eventBuffer.currentCursor,
          timestamp: new Date().toISOString(),
        });
      }
      this.sendConversationBaseline(conversationId, slot, reason);
      this.sendEvent(this.makeConversationCommandsEvent(conversationId, slot));
      return;
    }

    const slot = this.externalConversations?.getLive(conversationId);
    if (!slot) {
      return;
    }
    this.attachExternalSlot(slot);
    if (compacted) {
      this.sendEvent({
        type: 'auto_compaction_end',
        conversationId,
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
    this.sendEvent({ type: 'conversation_commands_changed', conversationId, commands: [] });
  }

  hasSubscribedConversation(conversationId: string): boolean {
    return this.subscribedConversations.has(conversationId);
  }

  private syncExternalSlot(slot: ExternalSlot, wasLive: boolean, command?: OpenConversationCommand): RestoreMode {
    const gate = new ConversationEventGate((event) => this.sendEvent(event), this.projectSnapshot);
    try {
      return gate.synchronize(slot, this.clientId, command?.lastCursor, wasLive ? 'full_resync_no_cursor' : 'disk_full_resync', command?.lastReplayId, command?.transcript).mode;
    } catch (error) {
      slot.detach(this);
      this.subscribedConversations.delete(slot.id);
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

  private async requireExternalSlot(conversations: ExternalConversations, conversationId: string, command: PimoteCommand): Promise<ExternalSlot> {
    let slot = conversations.getLive(conversationId);
    if (!slot?.isAttached(this) && this.subscribedConversations.has(conversationId) && command.type !== 'abort') {
      const wasLive = slot !== undefined;
      slot = await this.reopenExternalConversation(conversations, conversationId);
      if (!this.subscribedConversations.has(conversationId)) {
        throw new Error('Open the conversation before sending commands');
      }
      this.attachExternalSlot(slot);
      this.syncExternalSlot(slot, wasLive);
      this.sendExternalSupplementalState(slot);
    }
    if (!slot?.isAttached(this)) {
      throw new Error('Open the conversation before sending commands');
    }
    return slot;
  }

  private async unlinkExternalConversation(conversationId: string, reason?: ConversationClosedEvent['reason']): Promise<void> {
    await WsHandler.unlinkExternalConversationForObservers(conversationId, this.clientRegistry, this.userProfiles, reason);
  }

  static async unlinkExternalConversationForObservers(
    conversationId: string,
    clients: ClientRegistry,
    profiles?: UserProfiles,
    reason?: ConversationClosedEvent['reason'],
  ): Promise<void> {
    for (const handler of clients.values()) {
      if (handler.subscribedConversations.has(conversationId)) {
        handler.sendConversationClosedEvent(conversationId, reason);
      }
    }
    await WsHandler.unlinkConversationProfiles(conversationId, clients, profiles, reason);
  }

  private static async unlinkConversationProfiles(
    conversationId: string,
    clients: ClientRegistry,
    profiles?: UserProfiles,
    reason?: ConversationClosedEvent['reason'],
  ): Promise<void> {
    if (!profiles) {
      return;
    }
    const archived = reason === 'archived';
    for (const handler of clients.values()) {
      handler.archiveProtection.delete(conversationId);
    }
    for (const user of await profiles.unlinkAll(conversationId, archived ? 'archive' : undefined)) {
      WsHandler.broadcastUserConversationsChanged(profiles, clients, user);
      if (archived) {
        WsHandler.sendToUser(clients, user, { type: 'rotation_changed' });
      }
    }
  }

  private async handleConversationCommand(command: PimoteCommand, id: CommandId, promptWireBytes?: number): Promise<void> {
    const conversationId = command.conversationId;
    if (!conversationId) {
      throw new Error('conversationId is required');
    }
    if (command.type === 'abort') {
      const voice = this.resolveVoiceOrchestrator();
      if (voice?.hasMedia(conversationId) && (this.peer || !this.isCurrentConnection() || voice.callHolder.get(conversationId) !== this.clientId)) {
        this.sendResponse(id, false, undefined, 'not_call_holder');
        return;
      }
    }
    if (isTeamConversationId(conversationId)) {
      if (command.type === 'prompt' || command.type === 'submit_chat_message') {
        this.assertCurrentConnection();
        if (!this.conversations || !this.boardObservers.has(conversationId)) {
          throw new Error('Open the Team board first');
        }
        if (
          !isAddressedConversationSurfaceCommand(command) ||
          command.images?.length ||
          (command.type === 'submit_chat_message' && (command.delivery === 'nextTurn' || command.archiveAfterReplyRevision !== undefined))
        ) {
          throw new Error('Team boards accept immediate text messages only');
        }
        promptInputBytes({ ...command, type: 'submit_chat_message' }, promptWireBytes);
        await this.conversations.postTeam(conversationId, this.user, command.message);
        this.sendResponse(id, true, { outcome: 'handled' });
      } else {
        const board = this.readBoard(conversationId);
        switch (command.type) {
          case 'get_state':
            this.sendResponse(id, true, { state: board.state() });
            break;
          case 'get_messages':
            this.sendResponse(id, true, board.tail());
            break;
          case 'get_conversation_meta':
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
    if (isAgentConversationId(conversationId)) {
      const observer = this.agentObservers.get(conversationId);
      if (!observer || !this.isCurrentConnection()) {
        throw new Error('Open the Agent conversation first');
      }
      const submitting = ['prompt', 'submit_chat_message', 'steer', 'follow_up'].includes(command.type);
      if (submitting && !isAddressedConversationSurfaceCommand(command)) {
        throw new Error('Invalid Agent message');
      }
      const route =
        submitting && this.conversations && 'message' in command && typeof command.message === 'string'
          ? await this.conversations.address(conversationId, this.user, command.message, 'clientMessageId' in command ? command.clientMessageId : undefined)
          : undefined;
      const data = await observer.dispatch(command, promptWireBytes, route);
      await route?.accepted();
      if (submitting) {
        this.unparkAfterSubmission(conversationId);
        if (!route?.passive) {
          void this.globalSettings?.rotation?.dispatch?.(conversationId, [this.user]).catch((error: unknown) => {
            console.warn('[WsHandler] Could not advance after Agent submission', error);
          });
        }
      }
      this.sendResponse(id, true, data);
      return;
    }
    if (this.conversationOrchestrator) {
      if (
        (command.type === 'get_tree' || command.type === 'navigate_tree') &&
        !this.hasSubscribedConversation(conversationId) &&
        (await this.conversationOrchestrator.hasTree(conversationId))
      ) {
        throw new Error('Open the conversation before accessing its tree.');
      }
      if (command.type === 'get_tree') {
        const tree = await this.conversationOrchestrator.getTree(conversationId);
        if (tree) {
          this.sendSurfaceResponse(id, tree);
          return;
        }
      } else if (command.type === 'navigate_tree' && (await this.conversationOrchestrator.hasTree(conversationId))) {
        if (!isNonemptyString(command.targetId)) {
          throw new Error('targetId is required');
        }
        const result = await this.conversationOrchestrator.navigateTree(conversationId, command.targetId, {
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
    if (this.externalConversations?.has(conversationId)) {
      const external = await this.requireExternalSlot(this.externalConversations, conversationId, command);
      if (command.type === 'fork_conversation') {
        if (!isNonemptyString(command.entryId)) {
          throw new Error('entryId is required');
        }
        await this.assertCodingTarget(conversationId, external.workspacePath);
        this.sendResponse(id, true, await this.externalConversations.forkConversation(conversationId, command.entryId));
        return;
      }
      this.sendSurfaceResponse(id, await this.dispatchRootSurfaceCommand(external, command, promptWireBytes));
      return;
    }
    const slot = this.conversationManager.getConversation(conversationId);
    if (!slot) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }
    if (isSlotClosing(slot)) {
      throw new Error('Conversation is closing');
    }
    if (isChatCommand(command)) {
      if (!isAddressedConversationSurfaceCommand(command)) {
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
        await this.dispatchPimoteSlashCommand(id, conversationId, slot, special);
        return;
      }
    }

    switch (command.type) {
      case 'new_conversation': {
        const result = await runSlotLifecycle(slot, 'reset', () => slot.runtime.newSession());
        this.sendResponse(id, true, { success: !result.cancelled });
        return;
      }
      case 'set_conversation_name':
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
          return this.conversationManager.forkConversation(slot, slot.conversationSurface?.history.actionTarget(command.entryId) ?? command.entryId, workspacePath);
        });
        if (result.cancelled) {
          this.sendResponse(id, true, result);
          return;
        }
        const attached = await this.attachCreatedConversation(result.conversationId, windowed ? {} : undefined);
        this.sendResponse(id, true, { ...attached, ...result });
        const forkedSlot = this.conversationManager.getConversation(attached.conversationId);
        if (forkedSlot && !windowed) {
          this.sendConversationBaseline(attached.conversationId, forkedSlot);
        }
        await this.sendConflictEventIfNeeded(attached.conversationId, attached.workspacePath);
        return;
      }
      default:
        this.sendSurfaceResponse(id, await this.dispatchRootSurfaceCommand(slot, command, promptWireBytes));
    }
  }

  /** Dispatch slash commands owned by Pimote before pi can queue them as text. */
  private async dispatchPimoteSlashCommand(id: CommandId, conversationId: string, slot: ManagedSlot, command: 'new' | 'reload'): Promise<void> {
    if (command === 'new') {
      // A forwarded /new never dispatches to pi. Run the composer's additive
      // sequence: a fresh conversation in this workspace opened and linked for the
      // acting user, then their user-level detach of the old id. The old slot
      // stays live for its other holders. This actor intercepted nothing
      // locally, so the detach broadcast excludes no one and the response
      // carries the new conversation pointer — otherwise the actor would display a
      // conversation it no longer receives until its next reconnect.
      const oldId = slot.slotState.id;
      const open: OpenConversationCommand = {
        type: 'open_conversation',
        workspacePath: slot.workspacePath,
        transcript: slot.observers.get(this.clientId)?.windowed ? {} : undefined,
      };
      const target = await this.newConversationTarget(open);
      if (target.harnessId !== NATIVE_HARNESS_ID) {
        await this.openExternalConversation(id, { ...open, ...target }, target.thinkingLevel, oldId);
        return;
      }
      const created = await this.openNewConversationInWorkspace(slot.workspacePath, open.transcript, target);
      await this.detachConversationForUser(oldId);
      this.sendResponse(id, true, { conversationId: created.conversationId, workspacePath: created.workspacePath });
      await this.sendConflictEventIfNeeded(created.conversationId, created.workspacePath);
      return;
    }

    if (slot.session.isStreaming || slot.session.isCompacting) {
      // Pi refuses a reload that lands on a live run or compaction. Answer
      // now and reload at the next idle boundary.
      this.sendResponse(id, true);
      this.deferReloadUntilIdle(conversationId, slot);
      return;
    }
    await this.reloadConversation(conversationId, slot);
    this.sendResponse(id, true);
  }

  private makeConversationObserver(slot: ManagedSlot): ConversationObserver {
    return {
      ws: this.ws,
      clientId: this.clientId,
      username: this.user,
      cursor: slot.slotState.eventBuffer.currentCursor,
      onConversationReset: (s, outcome, isFirstObserver, shared) => this.handleConversationReset(s, outcome, isFirstObserver, shared),
    };
  }

  async claimConversation(conversationId: string, slot: ManagedSlot, restoreUi = true, observer = this.makeConversationObserver(slot)): Promise<void> {
    this.assertCurrentConnection();
    this.hiddenManager?.assertPath(slot.workspacePath);
    await this.conversationManager.attachObserver(conversationId, observer);
    if (!this.isCurrentConnection()) {
      if (slot.observers.get(this.clientId) === observer) {
        this.conversationManager.detachObserver(conversationId, this.clientId, observer.ws);
      }
      throw new Error('WebSocket is no longer connected');
    }
    this.subscribedConversations.add(conversationId);

    // Note: do NOT touch `idleSince`. Idleness is an agent-level concept driven by
    // agent_start/agent_settled — attaching an observer does not extend its clock.
    if (restoreUi) {
      this.sendSubagentSnapshot(slot);
      this.replayRootUi(slot);
      slot.conversationSurface?.restoreQueuedDrafts(this.clientId);
    }
  }

  private replayRootUi(slot: ManagedSlot): void {
    replaySlotPendingUiRequests(slot, (event) => this.sendEvent(event), this.user);
    this.sendSilentDownloadSnapshot(slot);
    requestSlotPanelResync(slot, 'claim');
  }

  private liveConversationAccess(conversationId: string) {
    const external = this.externalConversations?.getLive(conversationId);
    if (external) {
      const info = external.summary();
      return {
        workspacePath: external.workspacePath,
        conversationName: info.name ?? '',
        archived: info.archived === true,
        isAttached: (handler: WsHandler) => handler.isCurrentConnection() && external.isAttached(handler),
        attachedUsers: () => external.attachedUsers(),
        subagentPaths: undefined as ReadonlyArray<ReadonlyArray<string>> | undefined,
      };
    }
    const slot = this.conversationManager.getConversation(conversationId);
    if (!slot || isSlotClosing(slot)) {
      return undefined;
    }
    return {
      workspacePath: slot.workspacePath,
      conversationName: slot.session.sessionName ?? '',
      archived: !!(slot.session.sessionFile && this.conversationMetadataStore.isArchived(slot.session.sessionFile)),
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

  private conversationInvitees(conversationId: string) {
    this.assertCurrentConnection();
    const access = this.liveConversationAccess(conversationId);
    if (!access || access.archived) {
      throw new Error('This conversation is no longer available.');
    }
    const members = new Set(access.attachedUsers());
    const isMember = (user: string): boolean => members.has(user) || !!this.userProfiles?.get(user).some((ref) => ref.conversationId === conversationId);
    if (!isMember(this.user)) {
      throw new Error('Open this conversation before inviting another user.');
    }
    const recipients = new Map<string, Array<WsHandler>>();
    for (const connection of this.clientRegistry.values()) {
      if (
        !connection.acceptsConversationInvites ||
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
        handler.sendConversationClosedEvent(id, 'archived');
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
      if (ids.some((id) => handler.userProfiles?.hasOpenConversation(handler.user, id)) && handler.isCurrentConnection()) {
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

  canViewBrowser(conversationId: string, key: string | undefined): boolean {
    return this.browserKey === key && !!this.liveConversationAccess(conversationId)?.isAttached(this);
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

  /** Notify this observer after the conversation manager has rebuilt and re-keyed a slot. */
  private async handleConversationReset(slot: ManagedSlot, outcome: ConversationResetOutcome, firstObserver?: boolean, shared?: ConversationResetShared): Promise<void> {
    if (!this.isAttachedTo(slot)) {
      return;
    }
    if (outcome.kind !== 'rekeyed') {
      const snapshot = shared && !slot.observers.get(this.clientId)?.windowed ? (shared.snapshot ??= slot.conversationSurface?.snapshot()) : undefined;
      this.sendConversationBaseline(slot.slotState.id, slot, outcome.kind === 'compacted' ? 'compaction' : undefined, snapshot);
      this.sendSilentDownloadSnapshot(slot);
      return;
    }

    const { oldId, newId, workspacePath } = outcome;
    this.subscribedConversations.delete(oldId);
    this.subscribedConversations.add(newId);
    if (this.viewedConversationId === oldId) {
      this.viewedConversationId = newId;
    }

    const isFirstObserver = firstObserver ?? slot.observers.keys().next().value === this.clientId;
    const workspace = await (shared ? (shared.workspacePromise ??= this.resolveWorkspaceInfo(workspacePath)) : this.resolveWorkspaceInfo(workspacePath));
    if (!this.isAttachedTo(slot)) {
      return;
    }
    const meta = shared
      ? (shared.meta ??= makeConversationMeta(slot.session, this.conversationManager.getLastKnownGitBranch(newId), this.conversationManager.getLastKnownGitScope?.(newId)))
      : makeConversationMeta(slot.session, this.conversationManager.getLastKnownGitBranch(newId), this.conversationManager.getLastKnownGitScope?.(newId));
    const commands = shared ? (shared.commands ??= getConversationCommands(slot.session)) : getConversationCommands(slot.session);

    this.sendEvent({
      type: 'conversation_replaced',
      oldConversationId: oldId,
      newConversationId: newId,
      workspace,
      meta,
      commands,
    });
    if (slot.observers.get(this.clientId)?.windowed && slot.conversationSurface) {
      this.sendEvent(slot.conversationSurface.transcriptSync());
    }
    this.sendSilentDownloadSnapshot(slot);

    if (isFirstObserver) {
      requestSlotPanelResync(slot, 'reset');
      this.broadcastNativeSidebar(oldId, workspacePath);
      this.broadcastNativeSidebar(newId, workspacePath);
    }
  }

  /** Surface the fd-missing warning at most once per connection (fire-and-forget toast). */
  private emitFdMissingWarning(conversationId: string): void {
    if (this.fdWarningEmitted) {
      return;
    }
    this.fdWarningEmitted = true;
    this.sendEvent({
      type: 'extension_ui_request',
      conversationId,
      requestId: `fd-missing-${Date.now()}`,
      method: 'notify',
      message: 'fd not found — file autocomplete is unavailable. Install fd to enable it.',
      notifyType: 'warning',
    });
  }

  /** Reopen a dormant conversation on behalf of an incoming `call_bind`. Returns
   *  the fresh slot, or null when no conversation record exists or the record is
   *  archived — both definitive, reported as `call_bind_failed_conversation_not_found`.
   *  Throws on reopen failure (corrupt file, open hooks) — the caller maps
   *  that to `call_bind_failed_internal`. */
  private async attemptCallReopen(conversationId: string): Promise<ManagedSlot | null> {
    const record = await this.findConversationRecord(conversationId);
    if (!record) {
      return null;
    }
    if (this.conversationMetadataStore.isArchived(record.sessionFilePath)) {
      return null;
    }
    const openedId = await this.reopenConversationRecord(conversationId, record);
    const slot = this.conversationManager.getSlot(openedId);
    if (!slot) {
      return null;
    }
    return slot;
  }

  private async authorizeChangeHistoryRoot(
    conversationId: string,
    recorder: ConversationChangeRecorder,
  ): Promise<(history: ChangeHistory) => ChangeTranscriptReader | LinearChangeTranscriptReader> {
    validateRootConversationId(conversationId);
    const externalConversations = this.externalConversations;
    if (externalConversations?.has(conversationId)) {
      return (history) => new LinearChangeTranscriptReader(history, externalConversations.savedTranscript(conversationId) ?? []);
    }
    const slot = this.conversationManager.getConversation(conversationId);
    if (slot && slot.session.sessionId === conversationId) {
      return (history) => new ChangeTranscriptReader(history, liveTranscriptSource(slot));
    }
    const record = await this.findConversationRecord(conversationId);
    if (record && (await matchesSessionFile(record.sessionFilePath, conversationId))) {
      return (history) => new ChangeTranscriptReader(history, { rootSessionFile: record.sessionFilePath });
    }
    const histories = await recorder.listHistories(conversationId);
    const stored = histories[0] ? await recorder.read(conversationId, histories[0].id) : undefined;
    if (stored) {
      this.hiddenManager?.assertPath(stored.location.workspacePath);
    }
    const path = stored?.location.sessionFilePath;
    if (!path || !(await matchesSessionFile(path, conversationId))) {
      throw new Error('Unknown conversation');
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
      const { conversationId, quotes } = command;
      const stale = { stale: quotes.map((_, index) => index) };
      const external = this.externalConversations;
      if (external?.has(conversationId)) {
        const slot = external.getLive(conversationId);
        const messages = external.savedTranscript(conversationId);
        if (!slot || !messages) {
          this.sendResponse(id, true, stale);
          return;
        }
        const result = await checkChangeQuotes(recorder, review, (history) => new LinearChangeTranscriptReader(history, messages), command);
        this.sendResponse(id, true, external.getLive(conversationId) === slot && external.savedTranscript(conversationId) === messages ? result : stale);
        return;
      }
      const slot = this.conversationManager.getConversation(conversationId);
      const file = slot?.session.sessionFile;
      if (
        !slot ||
        !file ||
        slot.session.sessionId !== conversationId ||
        isSlotClosing(slot) ||
        this.conversationMetadataStore.isArchived(file) ||
        !(await matchesSessionFile(file, conversationId))
      ) {
        this.sendResponse(id, true, stale);
        return;
      }
      const source = liveTranscriptSource(slot);
      const result = await checkChangeQuotes(recorder, review, (history) => new ChangeTranscriptReader(history, source), command);
      const live = this.conversationManager.getConversation(conversationId);
      const current =
        live &&
        live.session.sessionId === conversationId &&
        !isSlotClosing(live) &&
        live.session.sessionFile === file &&
        live.session.sessionManager.getLeafId() === source.liveLeafId &&
        !this.conversationMetadataStore.isArchived(file);
      this.sendResponse(id, true, current ? result : stale);
      return;
    }
    const createTranscriptReader = await this.authorizeChangeHistoryRoot(command.conversationId, recorder);
    if (command.type === 'get_change_history_preview') {
      const preview = await recorder.branchPreview(command.conversationId, command.childConversationId, command.details);
      this.sendResponse(id, true, { preview });
      return;
    }
    if (command.type === 'list_change_histories') {
      const histories = await recorder.listHistories(command.conversationId);
      if (!command.childConversationId) {
        this.sendResponse(id, true, { histories });
        return;
      }
      const target = await recorder.resolveChildHistory(command.conversationId, command.childConversationId);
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
        const history = await recorder.read(command.conversationId, command.historyId);
        if (!history?.points.length) {
          throw new Error('Unknown history');
        }
        const transcripts = createTranscriptReader(history);
        const data = command.type === 'get_change_history' ? await readTimeline(review, history, transcripts, command) : await transcripts.read(command.pointId);
        this.sendResponse(id, true, data);
        return;
      }
      case 'compare_change_history': {
        const comparison = await review.compare(command.conversationId, command.historyId, command.from, command.to, command.repoIds);
        if (!comparison) {
          throw new Error('Unknown history');
        }
        this.sendResponse(id, true, { comparison });
        return;
      }
      case 'get_change_patch': {
        const patch = await review.getPatch(command.conversationId, command.historyId, command.from, command.to, command.repoId, command.fileKey);
        if (!patch) {
          throw new Error('Unknown history');
        }
        this.sendResponse(id, true, { patch });
        return;
      }
    }
  }

  static async expireArchiveViews(profiles: UserProfiles, registry: ClientRegistry): Promise<void> {
    const affected = await profiles.expireArchiveViews((user, id) => {
      for (const handler of registry.values()) {
        if (handler.user === user && handler.archiveProtection.has(id)) {
          return true;
        }
      }
      return false;
    });
    for (const user of affected) {
      WsHandler.broadcastUserConversationsChanged(profiles, registry, user);
      WsHandler.sendToUser(registry, user, { type: 'rotation_changed' });
    }
  }

  private async protectArchive(id: string, active: boolean, draft?: boolean): Promise<void> {
    const ref = this.userProfiles?.get(this.user).find((row) => row.conversationId === id && row.archived);
    if (!ref || (this.hiddenManager && !this.hiddenManager.allows(ref.workspacePath))) {
      return;
    }
    const released = !active && this.archiveProtection.delete(id);
    if (active) {
      this.archiveProtection.add(id);
    }
    await this.userProfiles?.archiveActivity(this.user, id, this.clientId, released, draft);
  }

  private async resumeReaders(conversationId: string): Promise<void> {
    if (!this.userProfiles) {
      return;
    }
    for (const handler of this.clientRegistry.values()) {
      handler.archiveProtection.delete(conversationId);
    }
    for (const user of await this.userProfiles.resumeArchived(conversationId)) {
      WsHandler.broadcastUserConversationsChanged(this.userProfiles, this.clientRegistry, user);
      WsHandler.sendToUser(this.clientRegistry, user, { type: 'rotation_changed' });
    }
  }

  private async readArchive(conversationId: string, requestedPath?: string, restore?: true) {
    const held = () =>
      this.userProfiles?.get(this.user).some((row) => row.conversationId === conversationId && row.archived && (!requestedPath || requestedPath === row.workspacePath));
    if (restore && !held()) {
      throw new Error('conversation_not_found');
    }
    const external = this.externalConversations?.getRecord(conversationId);
    const record = external ?? (await this.findConversationRecord(conversationId, requestedPath));
    if (!record || (requestedPath !== undefined && requestedPath !== record.workspacePath)) {
      throw new Error('conversation_not_found');
    }
    const { workspacePath } = record;
    await this.assertCodingTarget(conversationId, workspacePath);
    const task = this.globalSettings?.taskWorkspaces?.getByPath(workspacePath);
    const archivedTask = task?.state === 'archived' ? { id: task.id, primary: task.primary, name: task.name } : undefined;
    const archived = 'sessionFilePath' in record ? this.conversationMetadataStore.isArchived(record.sessionFilePath) : record.archived;
    if (!archived && !archivedTask) {
      throw new Error('conversation_not_archived');
    }
    const initialSnapshot = await archivedConversationSnapshot({ ...record, id: conversationId }, !!this.globalSettings?.changeHistoryRecorder);
    this.assertCurrentConnection();
    if (restore) {
      if (!held()) {
        throw new Error('conversation_not_found');
      }
    } else {
      await this.linkConversationForUser(conversationId, workspacePath, 'archive');
    }
    if (!sendFullResync(initialSnapshot, (event) => this.sendEvent(event), this.projectSnapshot)) {
      throw new Error('Could not deliver archived transcript');
    }
    return { conversationId, workspacePath, archived: true, archivedTask };
  }

  private async reopenConversationRecord(conversationId: string, record: ConversationRecordLocation): Promise<string> {
    await this.runOpenHooks(record.workspacePath);
    if (await this.conversationManager.agentFolder?.(record.workspacePath)) {
      throw new Error('conversation_not_found');
    }
    const openedId = await this.conversationManager.openConversation(record.workspacePath, record.sessionFilePath);
    if (openedId !== conversationId && this.globalSettings?.taskWorkspaces?.getByPath(record.workspacePath)) {
      throw new Error('The task conversation changed before it could be opened.');
    }
    return openedId;
  }

  private async findConversationRecord(conversationId: string, workspacePath?: string): Promise<ConversationRecordLocation | undefined> {
    if (workspacePath) {
      const sessionFilePath = await this.conversationRecords.resolveConversationPath(workspacePath, conversationId);
      return sessionFilePath ? { workspacePath, sessionFilePath } : undefined;
    }
    const workspaces = this.workspaceRegistry ? await this.workspaceRegistry.listLazy() : [];
    const record = await resolveConversationAcrossWorkspaces(
      this.conversationRecords,
      [...workspaces.map((workspace) => workspace.path), ...(this.globalSettings?.taskWorkspaces?.paths() ?? [])],
      this.managerRoot,
      conversationId,
    );
    if (record) {
      this.hiddenManager?.assertPath(record.workspacePath);
    }
    return record;
  }

  private broadcastNativeSidebar(conversationId: string, workspacePath: string): void {
    WsHandler.broadcastSidebarUpdate(conversationId, workspacePath, this.conversationManager, this.clientRegistry, this.externalConversations?.workspaceActivity(workspacePath));
  }

  private async resolveWorkspaceInfo(workspacePath: string): Promise<WorkspaceInfo> {
    const workspace = await resolveWorkspaceInfoForConversation(workspacePath, this.conversationManager, this.workspaceRegistry, this.globalSettings?.taskWorkspaces);
    return { ...workspace, activeConversationCount: workspace.activeConversationCount + (this.externalConversations?.workspaceActivity(workspacePath).length ?? 0) };
  }

  /** Share the saved view with every connection of the user, including the opener. */
  private async linkViewForUser(rootConversationId: string, path: ReadonlyArray<string>, childConversationId: string): Promise<void> {
    if (!this.userProfiles) {
      return;
    }
    const root = this.conversationManager.getConversation(rootConversationId);
    if (!root) {
      return;
    }
    const ref = { conversationId: childConversationId, rootConversationId, path: [...path], workspacePath: root.workspacePath };
    if (await this.userProfiles.linkView(this.user, ref)) {
      WsHandler.broadcastUserConversationsChanged(this.userProfiles, this.clientRegistry, this.user);
    }
  }

  private async unlinkViewForUser(rootConversationId: string, path: ReadonlyArray<string>): Promise<void> {
    if (!this.userProfiles) {
      return;
    }
    if (await this.userProfiles.unlinkView(this.user, rootConversationId, path)) {
      WsHandler.broadcastUserConversationsChanged(this.userProfiles, this.clientRegistry, this.user, this.clientId);
    }
  }

  private async linkConversationForUser(conversationId: string, workspacePath: string, mode?: 'start' | 'archive'): Promise<void> {
    if (!this.userProfiles) {
      return;
    }
    if (await this.userProfiles.link(this.user, { conversationId, workspacePath, ...(mode === 'archive' && { archived: true }) }, mode === 'start' ? 'start' : false)) {
      if (this.globalSettings?.rotation) {
        if (isTeamConversationId(conversationId)) {
          WsHandler.sendToUser(this.clientRegistry, this.user, { type: 'rotation_changed' });
        } else {
          this.sendToClient({ type: 'rotation_changed' });
        }
      }
      WsHandler.broadcastUserConversationsChanged(this.userProfiles, this.clientRegistry, this.user, this.clientId);
    }
  }

  /** Selection is one fact per user, so a view on one connection moves every
   *  connection of that user (highlight plus follow) and clears the conversation's
   *  attention for all of them. Selecting a conversation the profile does not hold
   *  links it first — selection is never outside the set. The acting
   *  connection applied its own navigation, so it is not echoed. */
  private async selectConversationForUser(conversationId: string, workspacePath?: string, automatic = false): Promise<void> {
    if (!this.userProfiles) {
      return;
    }
    let changed = false;
    const profiles = this.userProfiles;
    if (!profiles.hasOpenConversation(this.user, conversationId)) {
      if (isTeamConversationId(conversationId)) {
        return;
      }
      changed = await this.conversationManager.withConversationOperation(conversationId, async () => {
        if (profiles.hasOpenConversation(this.user, conversationId)) {
          return false;
        }
        const record = await this.findConversationRecord(conversationId, workspacePath);
        if (
          !record ||
          this.conversationMetadataStore.isArchived(record.sessionFilePath) ||
          this.globalSettings?.taskWorkspaces?.getByPath(record.workspacePath)?.state === 'archived'
        ) {
          return false;
        }
        return profiles.link(this.user, { conversationId, workspacePath: record.workspacePath });
      });
    }
    if (!this.gateway && !this.peer && (await this.userProfiles.select(this.user, conversationId))) {
      changed = true;
    }
    if (changed) {
      WsHandler.broadcastUserConversationsChanged(this.userProfiles, this.clientRegistry, this.user, this.clientId, automatic);
    }
  }

  /** Move every holder's profile link across a conversation rekey, then push each
   *  changed set to that user's connections. A rekey is shared — holders with
   *  no live observer follow too. Connections in `excludeClientIds` applied
   *  the swap locally via conversation_replaced, so their user's broadcast skips
   *  them (no echo). Wired to the manager's onSlotRekeyed hook at boot: one
   *  sweep per rekey, observerless slots included. */
  static async relinkConversationAcrossRekey(
    userProfiles: UserProfiles,
    clientRegistry: ClientRegistry,
    oldId: string,
    newId: string,
    workspacePath: string,
    excludeClientIds: ReadonlySet<string>,
  ): Promise<void> {
    for (const user of await userProfiles.unlinkAll(oldId)) {
      if (await userProfiles.link(user, { conversationId: newId, workspacePath })) {
        WsHandler.broadcastUserConversationsChanged(userProfiles, clientRegistry, user, (clientId) => excludeClientIds.has(clientId));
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

  /** Create a conversation in `workspacePath`, claim it for this connection, and link
   *  it into the user's profile — the server side of the composer's
   *  new-conversation flow (the open_conversation creation path). Workspace-source open
   *  hooks run before the conversation does: a source can materialize a
   *  listed-but-missing workspace on first open. The caller sends its response
   *  first, then pushes the conflict event (response before conflict push). */
  private async openNewConversationInWorkspace(
    workspacePath: string,
    attachment?: TranscriptAttachment,
    options?: OpenConversationOptions,
  ): Promise<OpenConversationResponsePayload> {
    await this.runOpenHooks(workspacePath);
    return this.attachCreatedConversation(await this.conversationManager.openConversation(workspacePath, undefined, options), attachment);
  }

  private readBoard(conversationId: string): BoardView {
    this.assertCurrentConnection();
    if (!this.conversations || !this.boardObservers.has(conversationId)) {
      throw new Error('Open the Team board first');
    }
    return new BoardView(this.conversations.teamFor(conversationId, this.user), this.conversations.directory);
  }

  private detachBoard(conversationId: string): void {
    this.boardObservers.get(conversationId)?.();
    this.boardObservers.delete(conversationId);
  }

  private async attachBoard(conversationId: string, attachment?: TranscriptAttachment) {
    this.assertCurrentConnection();
    const conversations = this.conversations;
    if (!conversations) {
      throw new Error('conversation_not_found');
    }
    const { workspacePath } = conversations.teamFor(conversationId, this.user);
    if (!this.userProfiles?.hasOpenConversation(this.user, conversationId)) {
      await this.linkConversationForUser(conversationId, workspacePath);
      this.assertCurrentConnection();
    }
    const team = conversations.teamFor(conversationId, this.user);
    const board = new BoardView(team, conversations.directory);
    const snapshot = board.snapshot(attachment);
    const next = boardEvents(conversationId, board.latest, !!attachment);
    this.detachBoard(conversationId);
    this.boardObservers.set(
      conversationId,
      conversations.subscribe((id, post) => {
        if (id !== conversationId || !this.isCurrentConnection()) {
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
    return { conversationId, workspacePath, meta: boardMeta, commands: [], restoreMode: attachment ? 'transcript_sync' : 'full_resync_no_cursor' };
  }

  private detachAgent(conversationId: string): void {
    this.agentObservers.get(conversationId)?.detach();
    this.agentObservers.delete(conversationId);
  }

  private async attachAgent(chat: AgentChat, attachment?: TranscriptAttachment, reconnect = false) {
    const { id, folder } = chat;
    this.hiddenManager?.assertPath(folder);
    const workspace = await this.resolveWorkspaceInfo(folder);
    const projection = await agentProjection(chat);
    this.assertCurrentConnection();
    if (!this.userProfiles?.hasOpenConversation(this.user, id)) {
      await this.linkConversationForUser(id, folder);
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
      this.conversationManager.agentActivity?.observe(id),
    );
    this.agentObservers.set(id, observer);
    if (baseline) {
      this.sendEvent(baseline);
    } else if (reconnect) {
      sendFullResync(projection.snapshot(), (event) => this.sendEvent(event), this.projectSnapshot);
    }
    return {
      conversationId: id,
      workspacePath: folder,
      workspace,
      meta: projection.meta(),
      commands: [],
      initialSnapshot,
      restoreMode: attachment ? 'transcript_sync' : 'full_resync_no_cursor',
    };
  }

  private async attachCreatedConversation(conversationId: string, attachment?: TranscriptAttachment): Promise<OpenConversationResponsePayload> {
    const agent = this.conversationManager.getAgent?.(conversationId);
    if (agent) {
      return this.conversationManager.withConversationOperation(conversationId, () => this.attachAgent(agent, attachment));
    }
    const newSlot = this.conversationManager.getConversation(conversationId);
    if (!newSlot) {
      throw new Error(`Conversation slot disappeared after opening ${conversationId}`);
    }
    if (attachment) {
      await this.syncConversationToClient(conversationId, newSlot, undefined, undefined, undefined, attachment);
    } else {
      await this.claimConversation(conversationId, newSlot);
    }
    const workspace = await WsHandler.broadcastConversationOpened(
      conversationId,
      newSlot.workspacePath,
      this.conversationManager,
      this.workspaceRegistry,
      this.clientRegistry,
      { user: this.user, excludeClientId: this.clientId },
      this.globalSettings?.taskWorkspaces,
    );
    await this.linkConversationForUser(conversationId, newSlot.workspacePath, 'start');
    this.broadcastNativeSidebar(conversationId, newSlot.workspacePath);
    return {
      conversationId,
      workspacePath: newSlot.workspacePath,
      workspace,
      meta: makeConversationMeta(newSlot.session, this.conversationManager.getLastKnownGitBranch(conversationId), this.conversationManager.getLastKnownGitScope?.(conversationId)),
      commands: getConversationCommands(newSlot.session),
    };
  }

  /** User-level unlink: the requesting user's link to the conversation drops
   *  everywhere. Every connection of that user detaches from the conversation
   *  (their views exit; the broadcast tells them to drop the entry);
   *  other users' links are untouched. The socket-scoped detach API stays
   *  server-side — only the wire semantics changed. Socket death never
   *  reaches here: cleanup() stays detach-only (sticky membership).
   *  `exceptClientId` omits a connection that applied the change locally
   *  (no echo); the forwarded-/new guard passes none, so its actor is told. */
  private async detachConversationForUser(conversationId: string, { exceptClientId, expireDraft }: { exceptClientId?: string; expireDraft?: boolean } = {}): Promise<void> {
    await WsHandler.closeForUser(this.conversationManager, this.clientRegistry, this.userProfiles, this.user, conversationId, exceptClientId, expireDraft ? this : undefined);
  }

  static async closeForUser(
    manager: WsConversationManager,
    registry: ClientRegistry,
    profiles: UserProfiles | undefined,
    user: string,
    conversationId: string,
    exceptClientId?: string,
    expiringTab?: WsHandler,
  ): Promise<boolean> {
    return manager.withConversationOperation(conversationId, async () => {
      const detachSlot = manager.getConversation(conversationId);
      if (expiringTab) {
        expiringTab.assertCurrentConnection();
        if (
          profiles?.get(user).some((ref) => ref.conversationId === conversationId && ref.archived) ||
          !expiringTab.globalSettings?.rotation?.canExpireDraft?.(user, conversationId)
        ) {
          return false;
        } else if (detachSlot) {
          // Other observers may have private composer text. A lazy conversation path
          // alone proves neither persistence nor idleness (notably during !!).
          if (
            detachSlot.observers.size !== 1 ||
            !detachSlot.observers.has(expiringTab.clientId) ||
            (detachSlot.session.sessionFile && statSync(detachSlot.session.sessionFile, { throwIfNoEntry: false })) ||
            !manager.canArchive?.(detachSlot)
          ) {
            return false;
          }
        } else if (!(await expiringTab.externalConversations?.expireEmptyDraft(conversationId, expiringTab))) {
          return false;
        }
      }
      for (const handler of registry.values()) {
        if (handler.user !== user) {
          continue;
        }
        handler.archiveProtection.delete(conversationId);
        handler.externalConversations?.getLive(conversationId)?.detach(handler);
        if (detachSlot?.observers.has(handler.clientId)) {
          manager.detachObserver(conversationId, handler.clientId, handler.ws);
        }
        if (detachSlot) {
          await handler.detachViewObserver(detachSlot);
        }
        handler.detachAgent(conversationId);
        handler.detachBoard(conversationId);
        handler.subscribedConversations.delete(conversationId);
        if (handler.viewedConversationId === conversationId) {
          handler.viewedConversationId = null;
        }
      }
      if (!profiles || !(await profiles.unlink(user, conversationId))) {
        return false;
      }
      WsHandler.broadcastUserConversationsChanged(profiles, registry, user, exceptClientId);
      if (isTeamConversationId(conversationId)) {
        WsHandler.sendToUser(registry, user, { type: 'rotation_changed' });
      }
      return true;
    });
  }

  private async sendConflictEventIfNeeded(conversationId: string, workspacePath: string): Promise<void> {
    const openConflictPids = await findExternalPiProcesses(workspacePath);

    if (openConflictPids.length > 0) {
      this.sendEvent({
        type: 'conversation_conflict',
        conversationId,
        processes: openConflictPids.map((pid) => ({ pid, command: 'pi' })),
      });
    }
  }

  /** Recover only live observations that still belong to this profile. A new
   * route must not create a runtime, relink membership or replay a command. */
  async resumePeerConversations(conversations: ReadonlyArray<{ conversationId: string; windowed: boolean }>, protectedArchives?: ReadonlyArray<string>) {
    if (!this.peer) {
      throw new Error('Expected a federation observer');
    }
    for (const id of protectedArchives ?? []) {
      await this.protectArchive(id, true);
    }
    for (const { conversationId, windowed } of conversations) {
      await this.conversationManager.withConversationOperation(conversationId, async () => {
        this.assertCurrentConnection();
        const agent = this.conversationManager.getAgent?.(conversationId);
        if (agent && this.userProfiles?.hasOpenConversation(this.user, conversationId) && (!this.hiddenManager || this.hiddenManager.allows(agent.folder))) {
          await this.attachAgent(agent, windowed ? {} : undefined, true);
          return;
        }
        const slot = this.conversationManager.getConversation(conversationId);
        if (!slot || !this.userProfiles?.hasOpenConversation(this.user, conversationId) || (this.hiddenManager && !this.hiddenManager.allows(slot.workspacePath))) {
          return;
        }
        await this.syncConversationToClient(conversationId, slot, undefined, undefined, undefined, windowed ? {} : undefined);
      });
    }
  }

  private async syncConversationToClient(
    conversationId: string,
    slot: ManagedSlot,
    lastCursor?: number,
    lastReplayId?: string,
    noCursorRestoreMode: RestoreMode = 'full_resync_no_cursor',
    attachment?: TranscriptAttachment,
  ): Promise<RestoreMode> {
    const surface = slot.conversationSurface;
    if (!surface) {
      throw new Error('Conversation surface is not available');
    }
    if (surface.ensureInitialized) {
      await surface.ensureInitialized();
    } else {
      await surface.initialize();
    }
    const previousObserver = slot.observers.get(this.clientId);
    const observer = this.makeConversationObserver(slot);
    observer.windowed = !!attachment;
    const target = { observer };
    const gate = new ConversationEventGate((event) => sendObserverEvent(slot, target.observer, event, true), this.projectSnapshot);
    observer.deliver = (event) => isPimoteSurfaceEvent(event) && gate.send(event);
    try {
      await this.claimConversation(conversationId, slot, false, observer);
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
      this.sendEvent({ type: 'panel_update', conversationId, cards: getMergedPanelCards(slot.slotState.panelState) });
      this.replayRootUi(slot);
      return result.mode;
    } catch (error) {
      const current = slot.observers.get(this.clientId);
      if (current === observer) {
        if (previousObserver?.ws === this.ws && this.isCurrentConnection()) {
          slot.observers.set(this.clientId, previousObserver);
          slot.conversationSurface?.refreshChatPresence();
          target.observer = previousObserver;
          gate.flush();
        } else {
          this.conversationManager.detachObserver(conversationId, this.clientId, observer.ws);
          this.subscribedConversations.delete(conversationId);
        }
      } else if (!current || current.ws !== this.ws) {
        this.subscribedConversations.delete(conversationId);
      }
      throw error;
    }
  }

  /** Close one live conversation for every observer and resolve its pending UI. */
  private async closeConversationForObservers(conversationId: string, slot: ManagedSlot, reason?: ConversationClosedEvent['reason']): Promise<void> {
    await closeConversationForObservers(this.conversationManager, this.clientRegistry, conversationId, slot, reason);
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
  sendCallEndedEvent(conversationId: string, reason: 'user_hangup' | 'displaced' | 'server_ended' | 'error', bindId?: string): void {
    this.sendEvent({
      type: 'call_ended',
      conversationId,
      ...(bindId && { bindId }),
      reason,
    });
  }

  /** Send a conversation_closed event to this client and drop its subscription. */
  sendConversationClosedEvent(conversationId: string, reason?: ConversationClosedEvent['reason']): void {
    this.detachAgent(conversationId);
    this.subscribedConversations.delete(conversationId);
    this.windowedConversations.delete(conversationId);
    this.forgetClosedConversationId(conversationId);
    if (this.viewedConversationId === conversationId) {
      this.viewedConversationId = null;
    }
    const event: ConversationClosedEvent = reason ? { type: 'conversation_closed', conversationId, reason } : { type: 'conversation_closed', conversationId };
    this.sendEvent(event);
  }

  private broadcastConversationArchived(conversationId: string, workspacePath: string, archived: boolean): void {
    const event = {
      type: 'conversation_archived' as const,
      conversationId,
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
      if (event.type === 'user_conversations_changed') {
        event = peerProfile(event);
      } else if ((event.type === 'rotation_advance' || event.type === 'rotation_restore') && isTeamConversationId(event.sourceId)) {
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
    this.sendEvent(makeDownloadSnapshot(slot.slotState.id, slot.slotState.downloads));
  }

  private makeFullResyncEvent(pimoteConversationId: string, slot: ManagedSlot): FullResyncEvent {
    if (!slot.conversationSurface) {
      throw new Error('Conversation surface is not available');
    }
    return { ...slot.conversationSurface.snapshot(), type: 'full_resync', conversationId: pimoteConversationId };
  }

  /** Refresh the hierarchy and board directory even after an incremental replay. */
  private sendSubagentSnapshot(slot: ManagedSlot): void {
    this.sendEvent({ type: 'subagent_snapshot', conversationId: slot.slotState.id, ...(slot.subagentHost?.snapshot() ?? EMPTY_TOPOLOGY) });
    this.sendEvent(makeSubagentBoardsEvent(slot));
  }

  /** Send the refreshed transcript, topology, and panels after compaction or a reset. */
  private sendConversationBaseline(pimoteConversationId: string, slot: ManagedSlot, reason?: FullResyncEvent['reason'], precomputed?: ConversationSurfaceSnapshot): void {
    if (!this.isAttachedTo(slot)) {
      return;
    }
    if (slot.observers.get(this.clientId)?.windowed) {
      if (slot.conversationSurface) {
        this.sendEvent({ ...slot.conversationSurface.transcriptSync(), reason });
      }
    } else {
      const snapshot: FullResyncEvent = precomputed
        ? { ...precomputed, type: 'full_resync', conversationId: pimoteConversationId }
        : this.makeFullResyncEvent(pimoteConversationId, slot);
      sendFullResync(reason === undefined ? snapshot : { ...snapshot, reason }, (event) => this.sendEvent(event), this.projectSnapshot);
    }
    this.sendSubagentSnapshot(slot);
    this.sendEvent({ type: 'panel_update', conversationId: pimoteConversationId, cards: getMergedPanelCards(slot.slotState.panelState) });
  }

  /** Fan out settings and panel state without replacing each observer's
   * transcript or client-local transient state. */
  private sendConversationSettingsToObservers(pimoteConversationId: string, slot: ManagedSlot): void {
    slot.conversationSurface?.refreshSettings();
    if (!slot.observers.has(this.clientId)) {
      this.sendEvent(makeConversationSettingsEvent(pimoteConversationId, slot.session));
    }
    const panelUpdate = { type: 'panel_update' as const, conversationId: pimoteConversationId, cards: getMergedPanelCards(slot.slotState.panelState) };
    this.sendEvent(panelUpdate);
    sendSlotEvent(slot, panelUpdate, { exceptClientId: this.clientId });
  }

  private makeConversationCommandsEvent(pimoteConversationId: string, slot: ManagedSlot): ConversationCommandsChangedEvent {
    return {
      type: 'conversation_commands_changed',
      conversationId: pimoteConversationId,
      commands: getConversationCommands(slot.session),
    };
  }

  /** Reload the global Pimote extensions, then the Pi runtime, so the runtime
   * resyncs over the replacement workspace sources. */
  private async reloadConversation(conversationId: string, slot: ManagedSlot): Promise<void> {
    await this.reloadPimoteExtensions?.();
    await slot.session.reload();
    if (this.conversationManager.getConversation(conversationId) !== slot) {
      return;
    }
    this.sendReloadToObservers(conversationId, slot);
    if (this.isAttachedTo(slot)) {
      this.sendSilentDownloadSnapshot(slot);
    }
  }

  /** Run a `/reload` that arrived mid-run once the conversation reaches idle. */
  private deferReloadUntilIdle(conversationId: string, slot: ManagedSlot): void {
    if (this.deferredReloads.has(slot)) {
      return;
    }
    this.deferredReloads.add(slot);
    void (async () => {
      try {
        await slot.session.waitForIdle();
        if (this.conversationManager.getConversation(conversationId) !== slot) {
          return;
        }
        await this.reloadConversation(conversationId, slot);
      } catch (error) {
        console.warn(`[WsHandler] Deferred reload failed for ${conversationId}:`, error);
      } finally {
        this.deferredReloads.delete(slot);
      }
    })();
  }

  /** Reload can change visibility for every windowed observer. Only the requesting
   * legacy observer should have its entire local transcript replaced. */
  private sendReloadToObservers(pimoteConversationId: string, slot: ManagedSlot): void {
    const requester = this.isAttachedTo(slot) ? this.clientId : undefined;
    if (requester) {
      this.sendConversationBaseline(pimoteConversationId, slot);
    }
    for (const observer of slot.observers.values()) {
      if (observer.clientId !== requester && observer.windowed && slot.conversationSurface) {
        sendObserverEvent(slot, observer, slot.conversationSurface.transcriptSync());
      }
    }
    const settings = makeConversationSettingsEvent(pimoteConversationId, slot.session);
    const commands = this.makeConversationCommandsEvent(pimoteConversationId, slot);
    const panelUpdate = { type: 'panel_update' as const, conversationId: pimoteConversationId, cards: getMergedPanelCards(slot.slotState.panelState) };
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

  /** Publish conversation availability. UI opens target the initiating user's
   *  other connections. Manager callers omit the audience to notify all clients. */
  static async broadcastConversationOpened(
    conversationId: string,
    workspacePath: string,
    conversationManager: WsConversationManager,
    workspaceRegistry: WsWorkspaceRegistry | undefined,
    clientRegistry: ClientRegistry,
    audience?: { user: string; excludeClientId: string },
    taskWorkspaces?: Pick<TaskWorkspaces, 'getByPath'>,
  ): Promise<WorkspaceInfo> {
    const workspace = await resolveWorkspaceInfoForConversation(workspacePath, conversationManager, workspaceRegistry, taskWorkspaces, true);
    const event: PimoteEvent = { type: 'conversation_opened', conversationId, workspace, harnessId: NATIVE_HARNESS_ID, harnessLabel: 'Pi', features: NATIVE_CONVERSATION_FEATURES };
    WsHandler.broadcastEvent(clientRegistry, event, audience ? (handler, clientId) => clientId !== audience.excludeClientId && handler.user === audience.user : undefined);
    return workspace;
  }

  private static broadcastExternalOpened(slot: ExternalSlot, workspace: WorkspaceInfo, clients: ClientRegistry, audience?: { user: string; excludeClientId: string }): void {
    const { id: conversationId, harnessId, harnessLabel } = slot;
    const event: PimoteEvent = { type: 'conversation_opened', conversationId, workspace, harnessId, harnessLabel, features: slot.summary().features };
    WsHandler.broadcastEvent(clients, event, audience ? (handler, clientId) => clientId !== audience.excludeClientId && handler.user === audience.user : undefined);
  }

  static async announceManagedExternalConversation(
    slot: ExternalSlot,
    conversationManager: WsConversationManager,
    workspaceRegistry: WsWorkspaceRegistry | undefined,
    clients: ClientRegistry,
    externalCount: number,
  ): Promise<void> {
    const workspace = await resolveWorkspaceInfoForConversation(slot.workspacePath, conversationManager, workspaceRegistry, undefined, true);
    WsHandler.broadcastExternalOpened(slot, { ...workspace, activeConversationCount: workspace.activeConversationCount + externalCount }, clients);
  }

  /** Broadcast the `workspaces_changed` delta to ALL connected clients. Each
   *  mutation site reports the paths it touched; the workspace listing service
   *  builds the delta (re-resolved rows + conversation-count enrichment + epoch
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
  static broadcastUserConversationsChanged(
    userProfiles: UserProfiles,
    clientRegistry: ClientRegistry,
    user: string,
    except?: string | ((clientId: string) => boolean),
    automatic = false,
  ): void {
    let event: UserConversationsChangedEvent | undefined;
    let serialized: string | undefined;
    for (const handler of clientRegistry.values()) {
      if (handler.user !== user) {
        continue;
      }
      if (typeof except === 'function' ? except(handler.clientId) : handler.clientId === except) {
        // The gateway maintains a membership snapshot even for changes the
        // originating tab already knows about. Never echo these to that tab.
        if (handler.peer || handler.gateway) {
          event ??= WsHandler.userConversationsEvent(userProfiles, user);
          const silent = { ...event, federationSilent: true };
          if (handler.gateway) {
            handler.gateway.event(silent);
          } else {
            handler.sendToClient(silent);
          }
        }
        continue;
      }
      event ??= WsHandler.userConversationsEvent(userProfiles, user);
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
  static userConversationsEvent(userProfiles: UserProfiles, user: string): UserConversationsChangedEvent {
    return {
      type: 'user_conversations_changed',
      conversations: userProfiles.get(user),
      views: userProfiles.views(user).map((view) => ({ ...view, path: [...view.path] })),
      order: userProfiles.order(user),
      selectedConversationId: userProfiles.selection(user),
      orderVersion: userProfiles.orderVersion(user),
      selectedThemeId: userProfiles.selectedTheme(user),
      fresh: userProfiles.isFresh(user),
    };
  }

  static broadcastSidebarUpdate(
    conversationId: string,
    workspacePath: string,
    conversationManager: WsConversationManager,
    clientRegistry: ClientRegistry,
    external: ReadonlyArray<WorkspaceLiveConversation> = [],
  ): void {
    const slot = conversationManager.getConversation(conversationId);

    // Compute workspace aggregates
    const agent = conversationManager.agentActivity?.get(conversationId);
    const workspaceConversations = [...conversationManager.getAllConversations(), ...(conversationManager.agentActivity?.listLiveConversations() ?? [])].filter(
      (s) => s.workspacePath === workspacePath,
    );
    const activity = summarizeWorkspaceActivity([...workspaceConversations.map(({ slotState }) => slotState), ...external]);

    // Extract conversation metadata for sidebar display
    let conversationName: string | undefined;
    let firstMessage: string | undefined;
    let messageCount: number | undefined;
    if (slot) {
      const session = slot.session;
      // Empty string explicitly clears a previously displayed conversation name.
      conversationName = session.sessionName ?? '';
      messageCount = session.messages.length;
      firstMessage = firstPrompt(session)?.slice(0, 100);
    }

    const event: ConversationStateChangedEvent = {
      type: 'conversation_state_changed',
      conversationId,
      ...(isAgentConversationId(conversationId)
        ? { features: AGENT_CONVERSATION_FEATURES }
        : { harnessId: NATIVE_HARNESS_ID, harnessLabel: 'Pi', features: NATIVE_CONVERSATION_FEATURES }),
      workspacePath,
      liveStatus: slot?.slotState.status ?? agent?.slotState.status ?? null,
      connectedClientId: null,
      ...activity,
      conversationName,
      firstMessage,
      messageCount: messageCount ?? agent?.messageCount,
      gitBranch: slot ? conversationManager.getLastKnownGitBranch(conversationId) : null,
      gitScope: slot ? conversationManager.getLastKnownGitScope?.(conversationId) : undefined,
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
    this.unsubscribeLive?.();
    for (const id of this.archiveProtection) {
      void this.userProfiles?.archiveActivity(this.user, id, this.clientId, true);
    }
    this.archiveProtection.clear();
    this.gateway?.close();
    const voice = this.resolveVoiceOrchestrator();
    if (voice) {
      for (const [conversationId, holder] of voice.callHolder) {
        if (holder === this.clientId) {
          void voice.endCall({ conversationId, reason: 'server_ended' });
        }
      }
    }
    // If this connection had a login flow in flight, abort it and settle any
    // dangling input promises (mirror of `login_cancel`). The LoginOrchestrator
    // is single-flight and server-wide, so leaving it busy would wedge logins
    // for every client until restart.
    this.loginAbort?.abort();
    this.settlePendingLoginInputs('connection closed');
    this.externalConversations?.detach(this);
    for (const sid of this.subscribedConversations) {
      if (!this.externalConversations?.has(sid)) {
        this.conversationManager.detachObserver(sid, this.clientId, this.ws);
      }
    }
    this.subscribedConversations.clear();
    this.windowedConversations.clear();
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
    this.viewedConversationId = null;
    // Release this connection's workspace-order pins. Release is final in the
    // listing service: a workspace command racing this close can no longer
    // attach owned pins to the connection.
    this.workspaceListing?.releaseConnection(this.workspaceConnectionId);
  }
}
