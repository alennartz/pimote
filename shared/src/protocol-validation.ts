import type { PimoteCommand, PimoteEvent, PimoteResponse, PimoteServerMessage, PimoteConversationEvent, PimoteTokenTotals } from './protocol.js';
import { isRotationAction } from './rotation.js';
import { isWorkItemAction, isWorkItemState } from './work-queue.js';
import { isTaskWorkspaceCommand } from './task-workspace-validation.js';

const commandTypeList = [
  'prompt',
  'abort',
  'steer',
  'follow_up',
  'submit_chat_message',
  'recall_chat_message',
  'set_chat_hold',
  'set_chat_typing',
  'run_chat_now',
  'bash',
  'abort_bash',
  'set_model',
  'cycle_model',
  'get_available_models',
  'set_thinking_level',
  'cycle_thinking_level',
  'compact',
  'set_auto_compaction',
  'get_state',
  'get_messages',
  'get_conversation_stats',
  'get_conversation_meta',
  'get_commands',
  'complete_args',
  'complete_file_refs',
  'set_conversation_name',
  'dequeue_steering',
  'get_tree',
  'get_transcript_window',
  'get_entry_content',
  'get_recap_anchor',
  'request_recap',
  'mark_caught_up',
  'get_change_history_preview',
  'list_change_histories',
  'get_change_history',
  'compare_change_history',
  'get_change_patch',
  'check_change_quotes',
  'get_change_transcript',
  'navigate_tree',
  'set_tree_label',
  'client_log',
  'new_conversation',
  'fork',
  'fork_conversation',
  'switch_harness',
  'handoff',
  'create_workspace',
  'task_workspace',
  'list_workspaces',
  'list_workspace_parents',
  'search_launcher',
  'list_repos',
  'update_workspace',
  'create_agent_workspace',
  'create_hub',
  'add_hub_member',
  'remove_hub_member',
  'disband_hub',
  'rename_conversation',
  'list_conversations',
  'open_conversation',
  'detach_conversation',
  'expire_draft',
  'archive_view_state',
  'close_conversation',
  'list_users',
  'list_conversation_invitees',
  'invite_to_conversation',
  'delete_conversation',
  'archive_conversation',
  'takeover_workspace',
  'view_conversation',
  'reorder_conversations',
  'get_conversation_browsers',
  'get_rotation',
  'get_backlog',
  'work_item_action',
  'rotation_action',
  'get_global_settings',
  'get_integrations',
  'get_theme_catalog',
  'get_ui_theme',
  'set_theme',
  'conversation_directory',
  'remove_guest',
  'save_team',
  'get_agent_icon',
  'save_agent_icon',
  'get_user_icon',
  'save_user_icon',
  'save_agent_affinity',
  'get_agent_settings',
  'save_agent_settings',
  'list_apps',
  'register_app',
  'update_app',
  'remove_app',
  'resync_apps',
  'list_instruction_variants',
  'file_get',
  'file_put',
  'acknowledge_notification',
  'register_push',
  'unregister_push',
  'kill_conflicting_processes',
  'kill_conflicting_conversations',
  'extension_ui_response',
  'call_abort',
  'call_bind',
  'call_connected',
  'call_end',
  'login_list',
  'login_begin',
  'login_input',
  'login_cancel',
  'logout',
  'subagent_watch_step',
  'subagent_open_view',
  'subagent_close_view',
  'subagent_submit_chat_message',
  'subagent_prompt',
  'subagent_steer',
  'subagent_follow_up',
  'subagent_dequeue_steering',
  'subagent_abort',
  'subagent_bash',
  'subagent_abort_bash',
  'subagent_set_model',
  'subagent_cycle_model',
  'subagent_get_available_models',
  'subagent_set_thinking_level',
  'subagent_cycle_thinking_level',
  'subagent_compact',
  'subagent_set_auto_compaction',
  'subagent_get_state',
  'subagent_get_messages',
  'subagent_get_conversation_stats',
  'subagent_get_conversation_meta',
  'subagent_get_commands',
  'subagent_complete_args',
  'subagent_complete_file_refs',
  'subagent_get_tree',
  'subagent_get_recap_anchor',
  'subagent_request_recap',
  'subagent_mark_caught_up',
  'subagent_navigate_tree',
  'subagent_set_tree_label',
  'subagent_stop',
  'subagent_teardown',
  'subagent_set_hold',
  'subagent_resurrect',
  'subagent_board_read',
  'subagent_board_post',
] as const satisfies ReadonlyArray<PimoteCommand['type']>;
const commandTypes = new Set<string>(commandTypeList);

const conversationEventTypeList = [
  'agent_start',
  'agent_end',
  'agent_settled',
  'queue_update',
  'conversation_chat',
  'turn_start',
  'turn_end',
  'conversation_meta_updated',
  'conversation_context_usage',
  'conversation_prompt_commands',
  'message_start',
  'message_update',
  'message_end',
  'custom_entry',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  'codemode_call_update',
  'bash_execution_update',
  'presentation_update',
  'auto_compaction_start',
  'auto_compaction_end',
  'auto_retry_start',
  'auto_retry_end',
  'extension_error',
  'tree_navigation_start',
  'tree_navigation_end',
  'subagent_event',
  'subagent_board_post',
] as const satisfies ReadonlyArray<PimoteEvent['type']>;
const conversationEventTypes = new Set<string>(conversationEventTypeList);

const eventTypeList = [
  ...conversationEventTypeList,
  'event_batch',
  'extension_ui_request',
  'extension_ui_resolved',
  'conversation_conflict',
  'queued_drafts_restored',
  'conversation_opened',
  'conversation_closed',
  'conversation_deleted',
  'conversation_renamed',
  'conversation_archived',
  'conversation_replaced',
  'conversation_state_changed',
  'conversation_settings_changed',
  'conversation_commands_changed',
  'connection_restored',
  'workspaces_changed',
  'theme_catalog_changed',
  'conversations_changed',
  'apps_changed',
  'change_history_changed',
  'notification_state',
  'user_conversations_changed',
  'rotation_changed',
  'guest_reply',
  'team_exchange',
  'rotation_archives',
  'rotation_restore',
  'rotation_advance',
  'rotation_error',
  'conversation_invitation',
  'conversation_restore',
  'buffered_events',
  'transcript_sync',
  'full_resync',
  'full_resync_start',
  'full_resync_chunk',
  'full_resync_branch_chunk',
  'full_resync_json_chunk',
  'full_resync_data_chunk',
  'subagent_step',
  'subagent_snapshot',
  'subagent_boards',
  'subagent_view_snapshot',
  'subagent_view_generation',
  'subagent_view_event',
  'subagent_view_closed',
  'panel_update',
  'download_update',
  'pimote_navigate',
  'call_bind_response',
  'call_ready',
  'call_ended',
  'call_status',
  'login_step',
  'version_mismatch',
  'server_capabilities',
  'update_available',
] as const satisfies ReadonlyArray<PimoteEvent['type']>;
const eventTypes = new Set<string>(eventTypeList);

type AssertNever<T extends never> = T;
type _UnlistedCommandType = AssertNever<Exclude<PimoteCommand['type'], (typeof commandTypeList)[number]>>;
type _UnlistedConversationEventType = AssertNever<Exclude<PimoteConversationEvent['type'], (typeof conversationEventTypeList)[number]>>;
type _UnlistedEventType = AssertNever<Exclude<PimoteEvent['type'], (typeof eventTypeList)[number]>>;

interface PimoteEnvelopeFields {
  action?: unknown;
  taskCapableOnly?: unknown;
  context?: unknown;
  phase?: unknown;
  since?: unknown;
  id?: unknown;
  success?: unknown;
  error?: unknown;
  type?: unknown;
  conversationId?: unknown;
  agentId?: unknown;
  username?: unknown;
  revision?: unknown;
  svg?: unknown;
  queue?: unknown;
  force?: unknown;
  archived?: unknown;
  protected?: unknown;
  draft?: unknown;
  restoreArchive?: unknown;
  bindId?: unknown;
  historyId?: unknown;
  workspacePath?: unknown;
  conversationName?: unknown;
  fromUser?: unknown;
  cursor?: unknown;
  timestamp?: unknown;
  serverVersion?: unknown;
  events?: unknown;
  boards?: unknown;
}

function isEnvelopeObject(value: unknown): value is PimoteEnvelopeFields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCommandType(value: unknown): value is PimoteCommand['type'] {
  return typeof value === 'string' && commandTypes.has(value);
}

function isEventType(value: unknown): value is PimoteEvent['type'] {
  return typeof value === 'string' && eventTypes.has(value);
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isPimoteTokenTotals(value: unknown): value is PimoteTokenTotals {
  return (
    typeof value === 'object' &&
    value !== null &&
    'input' in value &&
    isTokenCount(value.input) &&
    'output' in value &&
    isTokenCount(value.output) &&
    'total' in value &&
    isTokenCount(value.total) &&
    (!('cacheRead' in value) || value.cacheRead === undefined || isTokenCount(value.cacheRead)) &&
    (!('cacheWrite' in value) || value.cacheWrite === undefined || isTokenCount(value.cacheWrite)) &&
    (!('reasoning' in value) || value.reasoning === undefined || isTokenCount(value.reasoning))
  );
}

function isNonemptyId(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

function isLauncherContext(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (row: unknown) =>
        isEnvelopeObject(row) &&
        typeof row.workspacePath === 'string' &&
        typeof row.conversationId === 'string' &&
        typeof row.phase === 'string' &&
        (isWorkItemState(row.phase) || row.phase === 'current' || row.phase === 'parked') &&
        Number.isFinite(row.since),
    )
  );
}

export function isInstructionVariantName(name: unknown): name is string {
  return typeof name === 'string' && /^AGENTS\.[^/\\\0]+\.md$/.test(name);
}

/** Validate the command discriminator and routing fields before dispatch. */
export function isPimoteCommandEnvelope(value: unknown): value is PimoteCommand {
  return (
    isEnvelopeObject(value) &&
    isCommandType(value.type) &&
    (value.type !== 'list_instruction_variants' || (typeof value.workspacePath === 'string' && value.workspacePath !== '')) &&
    (value.type !== 'open_conversation' || value.archived === undefined || (value.archived === true && isNonemptyId(value.conversationId))) &&
    (value.type !== 'open_conversation' || value.restoreArchive === undefined || (value.restoreArchive === true && value.archived === true)) &&
    (value.type !== 'archive_view_state' ||
      (isNonemptyId(value.conversationId) && typeof value.protected === 'boolean' && (value.draft === undefined || (value.draft === true && value.protected)))) &&
    (value.type !== 'task_workspace' || isTaskWorkspaceCommand(value)) &&
    (value.type !== 'get_agent_icon' || (isNonemptyId(value.agentId) && isNonemptyId(value.revision))) &&
    (value.type !== 'save_agent_icon' || (isNonemptyId(value.agentId) && (typeof value.svg === 'string' || value.svg === null))) &&
    (value.type !== 'get_user_icon' || (isNonemptyId(value.username) && isNonemptyId(value.revision))) &&
    (value.type !== 'save_user_icon' || (value.conversationId === undefined && (typeof value.svg === 'string' || value.svg === null))) &&
    (value.type !== 'remove_guest' || (isNonemptyId(value.conversationId) && isNonemptyId(value.agentId))) &&
    (value.type !== 'search_launcher' ||
      ((value.taskCapableOnly === undefined || typeof value.taskCapableOnly === 'boolean') && (value.context === undefined || isLauncherContext(value.context)))) &&
    (value.type !== 'rotation_action' || isRotationAction(value.action)) &&
    (value.type !== 'work_item_action' || isWorkItemAction(value.action)) &&
    (value.type !== 'call_connected' || (isNonemptyId(value.id) && isNonemptyId(value.conversationId) && isNonemptyId(value.bindId))) &&
    (value.type !== 'call_bind' ||
      (isNonemptyId(value.id) &&
        (value.force === undefined || typeof value.force === 'boolean') &&
        (value.queue === true ? value.conversationId === undefined : (value.queue === undefined || value.queue === false) && isNonemptyId(value.conversationId)))) &&
    (value.id === undefined || typeof value.id === 'string') &&
    (value.conversationId === undefined || typeof value.conversationId === 'string')
  );
}

function isPimoteResponseEnvelope(value: PimoteEnvelopeFields): value is PimoteResponse {
  return typeof value.id === 'string' && typeof value.success === 'boolean' && (value.error === undefined || typeof value.error === 'string');
}

/** Validate response/event discriminants and common routing fields from the server. */
export function isPimoteServerMessageEnvelope(value: unknown): value is PimoteServerMessage {
  if (!isEnvelopeObject(value)) {
    return false;
  }
  if (isPimoteResponseEnvelope(value)) {
    return true;
  }
  if (!isEventType(value.type)) {
    return false;
  }
  if (value.conversationId !== undefined && typeof value.conversationId !== 'string') {
    return false;
  }
  if (value.type === 'call_ended' && (!isNonemptyId(value.conversationId) || (value.bindId !== undefined && !isNonemptyId(value.bindId)))) {
    return false;
  }
  if (value.cursor !== undefined && (typeof value.cursor !== 'number' || !Number.isFinite(value.cursor))) {
    return false;
  }
  if (value.timestamp !== undefined && typeof value.timestamp !== 'string') {
    return false;
  }
  if (conversationEventTypes.has(value.type) && typeof value.conversationId !== 'string') {
    return false;
  }
  if (conversationEventTypes.has(value.type) && value.type !== 'bash_execution_update' && value.type !== 'presentation_update' && typeof value.cursor !== 'number') {
    return false;
  }
  if (value.type === 'subagent_boards' && (typeof value.conversationId !== 'string' || !Array.isArray(value.boards))) {
    return false;
  }
  if (value.type === 'change_history_changed' && (typeof value.conversationId !== 'string' || typeof value.historyId !== 'string')) {
    return false;
  }
  if (
    value.type === 'conversation_invitation' &&
    (typeof value.conversationId !== 'string' || typeof value.workspacePath !== 'string' || typeof value.conversationName !== 'string' || typeof value.fromUser !== 'string')
  ) {
    return false;
  }
  if (value.type === 'version_mismatch' && typeof value.serverVersion !== 'string') {
    return false;
  }
  if (value.type === 'event_batch' && !Array.isArray(value.events)) {
    return false;
  }
  return true;
}
