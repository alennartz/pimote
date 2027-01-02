import type {
  AppInfo,
  ArchiveRow,
  BacklogItem,
  ChangeHistoryData,
  LauncherConversationHit,
  RotationArchive,
  RotationPark,
  TaskIndexRow,
  TaskConversation,
  WorkspaceInfo,
  GetChangeHistoryResponseData,
  OpenConversationResponseData,
  PimoteAgentMessage,
  PimoteCommand,
  PimoteEvent,
  PimoteConversationEvent,
  PimoteSurfaceEvent,
  ConversationInfo,
  SubagentResurrectResponseData,
  TranscriptWindow,
} from '../../../shared/dist/index.js';
import type { Projection } from './identity.js';
import { localConversationId, originOf, qualifyId, qualifyPath, remoteOrigin, unqualify } from './identity.js';
import { isRotationSnapshot } from './profile.js';
import { projectBlock, projectCall, projectCard, projectChat, projectMessage, projectSnapshotContent, projectWindow } from './conversation-content.js';
import { surfaceUrl } from './surfaces.js';
import type { Reply } from './wire.js';
import { qualifyWorkspace } from './workspaces.js';
import { archiveRow } from './workspaces-tasks.js';

export function destination(command: PimoteCommand): string {
  if (command.type === 'file_get' || command.type === 'file_put') {
    return originOf(command.path);
  }
  const refs = [
    command.conversationId,
    'workspacePath' in command ? command.workspacePath : undefined,
    'expectedConversationId' in command ? command.expectedConversationId : undefined,
    'savedConversationId' in command ? command.savedConversationId : undefined,
    'childConversationId' in command ? command.childConversationId : undefined,
    ...('conversationIds' in command ? command.conversationIds : []),
  ];
  const origins = new Set(refs.flatMap((ref) => (ref === undefined ? [] : [originOf(ref)])));
  if (origins.size > 1) {
    throw new Error('Choose conversations and workspaces on the same server');
  }
  return origins.values().next().value ?? '';
}

export function toOrigin(origin: string, command: PimoteCommand): PimoteCommand {
  if (!origin) {
    return command;
  }
  const native = mapConversationIds(command, (value) => localConversationId(origin, value));
  if ('workspacePath' in native && native.workspacePath) {
    native.workspacePath = unqualify(origin, native.workspacePath);
  }
  if (native.type === 'file_get' || native.type === 'file_put') {
    native.path = unqualify(origin, native.path);
  }
  return native;
}

function mapConversationIds(command: PimoteCommand, id: (value: string) => string): PimoteCommand {
  const native = { ...command };
  if (native.conversationId) {
    native.conversationId = id(native.conversationId);
  }
  if ('conversationIds' in native) {
    native.conversationIds = native.conversationIds.map(id);
  }
  if ('childConversationId' in native && native.childConversationId) {
    native.childConversationId = id(native.childConversationId);
  }
  if ('expectedConversationId' in native) {
    native.expectedConversationId = id(native.expectedConversationId);
  }
  if (native.type === 'subagent_resurrect') {
    native.savedConversationId = id(native.savedConversationId);
  }
  return native;
}

function mapPark<T extends RotationPark | undefined | null>(park: T, id: (value: string) => string): T {
  return park && 'conversationIds' in park ? { ...park, conversationIds: park.conversationIds.map(id) } : park;
}

/** Normalize the local half of a possibly mixed command before gateway routing. */
export function fromClient(serverId: string, command: PimoteCommand, federated: boolean): PimoteCommand {
  const id = (value: string) => {
    const origin = originOf(value);
    return federated && origin && origin !== serverId ? value : localConversationId(serverId, value);
  };
  const native = mapConversationIds(command, id);
  switch (native.type) {
    case 'reorder_conversations':
      native.order = native.order.map(id);
      break;
    case 'work_item_action': {
      const { action } = native;
      if (action.op === 'park') {
        native.action = { ...action, park: mapPark(action.park, (value) => localConversationId(serverId, value)) };
      }
      break;
    }
    case 'rotation_action': {
      const { action } = native;
      if ('conversationId' in action) {
        native.action =
          action.op === 'park'
            ? { ...action, conversationId: id(action.conversationId), park: mapPark(action.park, id) }
            : { ...action, conversationId: id(action.conversationId) };
      }
      break;
    }
    case 'search_launcher':
      if (native.context) {
        native.context = native.context.map((row) => ({ ...row, conversationId: id(row.conversationId) }));
      }
      break;
    case 'task_workspace':
      if (native.request.op === 'transcript') {
        native.request = { ...native.request, conversationId: id(native.request.conversationId) };
      }
      break;
    default:
      break;
  }
  return native;
}

function workspace(origin: Projection, row: WorkspaceInfo): WorkspaceInfo {
  if (typeof origin === 'string') {
    return qualifyWorkspace(origin, row);
  }
  return row.matchedConversationIds ? { ...row, matchedConversationIds: row.matchedConversationIds.map((id) => qualifyId(origin, id)) } : row;
}

function app(origin: Projection, row: AppInfo): AppInfo {
  return row.createdByConversationId ? { ...row, createdByConversationId: qualifyId(origin, row.createdByConversationId) } : row;
}

function archives(origin: Projection, rows: Array<RotationArchive>) {
  return rows.map((row) => ({ ...row, conversationIds: row.conversationIds.map((id) => qualifyId(origin, id)) }));
}

function conversation<T extends { conversationId: string; cwd?: string }>(origin: Projection, row: T): T {
  return { ...row, conversationId: qualifyId(origin, row.conversationId), ...(row.cwd && { cwd: qualifyPath(origin, row.cwd) }) };
}

export function fromOrigin(origin: Projection, event: PimoteEvent, clientId = '', peerClientId = ''): PimoteEvent {
  if (!origin) {
    return event;
  }
  const id = (value: string) => qualifyId(origin, value);
  const path = (value: string) => qualifyPath(origin, value);
  function project(input: PimoteConversationEvent): PimoteConversationEvent;
  function project(input: PimoteSurfaceEvent): PimoteSurfaceEvent;
  function project(input: PimoteEvent): PimoteEvent;
  function project(input: PimoteEvent): PimoteEvent {
    const frame = 'conversationId' in input ? { ...input, conversationId: id(input.conversationId) } : input;
    switch (frame.type) {
      case 'event_batch':
        return { ...frame, events: frame.events.map((item) => project(item)) };
      case 'buffered_events':
        return { ...frame, events: frame.events.map((item) => project(item)) };
      case 'user_conversations_changed':
        return {
          ...frame,
          conversations: frame.conversations.map((row) => conversation(origin, row)),
          views: frame.views.map((row) => ({ ...conversation(origin, row), rootConversationId: id(row.rootConversationId) })),
          order: frame.order.map(id),
          selectedConversationId: frame.selectedConversationId && id(frame.selectedConversationId),
        };
      case 'server_capabilities':
        return typeof origin === 'string' ? frame : { ...frame, serverId: origin.localId };
      case 'notification_state':
        return { ...frame, pending: frame.pending.map((row) => conversation(origin, row)) };
      case 'apps_changed':
        return { ...frame, apps: frame.apps.map((row) => app(origin, row)) };
      case 'workspaces_changed':
        return { ...frame, changed: frame.changed.map((row) => workspace(origin, row)) };
      case 'rotation_archives':
        return { ...frame, archives: archives(origin, frame.archives) };
      case 'rotation_restore':
      case 'rotation_advance':
        return { ...frame, sourceId: id(frame.sourceId) };
      case 'rotation_error': {
        const { retry } = frame;
        return retry
          ? { ...frame, retry: { ...retry, taskId: qualifyId(remoteOrigin(origin), retry.taskId), action: { ...retry.action, conversationId: id(retry.action.conversationId) } } }
          : frame;
      }
      case 'conversation_opened':
        return { ...frame, workspace: workspace(origin, frame.workspace) };
      case 'conversation_replaced':
        return {
          ...frame,
          oldConversationId: id(frame.oldConversationId),
          newConversationId: id(frame.newConversationId),
          workspace: workspace(origin, frame.workspace),
        };
      case 'conversation_state_changed':
        return { ...frame, workspacePath: path(frame.workspacePath), connectedClientId: frame.connectedClientId === peerClientId ? clientId : frame.connectedClientId };
      case 'conversation_invitation':
      case 'conversation_deleted':
      case 'conversation_renamed':
      case 'conversation_archived':
        return { ...frame, workspacePath: path(frame.workspacePath) };
      case 'subagent_snapshot':
        return { ...frame, rootCwd: frame.rootCwd && path(frame.rootCwd), nodes: frame.nodes.map((node) => conversation(origin, node)) };
      case 'subagent_event':
        if (frame.kind === 'runtime_replaced') {
          return { ...frame, oldConversationId: id(frame.oldConversationId), newConversationId: id(frame.newConversationId) };
        }
        return frame.kind === 'ready' ? frame : { ...frame, node: conversation(origin, frame.node) };
      case 'subagent_step': {
        const { step } = frame;
        return step ? { ...frame, step: { ...step, block: projectBlock(origin, step.block), preceding: step.preceding?.map((block) => projectBlock(origin, block)) } } : frame;
      }
      case 'subagent_view_generation':
        return { ...frame, childConversationId: id(frame.childConversationId) };
      case 'subagent_view_event':
        return { ...frame, childConversationId: id(frame.childConversationId), event: project(frame.event) };
      case 'subagent_view_snapshot':
        return { ...frame, childConversationId: id(frame.childConversationId), state: conversation(origin, frame.state) };
      case 'full_resync':
      case 'full_resync_start':
        return { ...frame, state: conversation(origin, frame.state) };
      case 'connection_restored':
        return { ...frame, state: frame.state && conversation(origin, frame.state) };
      case 'transcript_sync':
        return { ...projectSnapshotContent(origin, frame), state: conversation(origin, frame.state) };
      case 'conversation_chat':
        return { ...frame, chat: projectChat(origin, frame.chat) };
      case 'custom_entry':
        return { ...frame, message: projectMessage(origin, frame.message) };
      case 'message_end':
        return { ...frame, message: projectMessage(origin, frame.message), toolCallPresentation: frame.toolCallPresentation && projectCard(origin, frame.toolCallPresentation) };
      case 'message_update':
        return frame.content.type === 'tool_call' ? frame : { ...frame, content: { ...frame.content, text: surfaceUrl(remoteOrigin(origin), 'text', frame.content.text) } };
      case 'presentation_update':
        return frame.presentation ? { ...frame, presentation: projectCard(origin, frame.presentation) } : frame;
      case 'codemode_call_update':
        return { ...frame, call: projectCall(origin, frame.call) };
      case 'panel_update':
        return { ...frame, cards: frame.cards.map((card) => (card.href ? { ...card, href: surfaceUrl(remoteOrigin(origin), 'href', card.href) } : card)) };
      case 'download_update':
        return { ...frame, downloads: frame.downloads.map((item) => ({ ...item, href: surfaceUrl(remoteOrigin(origin), 'href', item.href) })) };
      case 'pimote_navigate':
        return { ...frame, url: surfaceUrl(remoteOrigin(origin), 'url', frame.url) };
      default:
        return frame;
    }
  }
  return project(event);
}

function object(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function conversationRef(value: unknown): value is { conversationId: string } {
  return object(value) && 'conversationId' in value && typeof value.conversationId === 'string';
}

function opened(value: unknown): value is OpenConversationResponseData {
  return conversationRef(value) && (!('workspacePath' in value) || typeof value.workspacePath === 'string');
}

function childResult(value: unknown): value is SubagentResurrectResponseData {
  return object(value) && 'path' in value && Array.isArray(value.path);
}

function transcript(value: unknown): value is TranscriptWindow {
  return object(value) && 'entries' in value && Array.isArray(value.entries);
}

function history(value: unknown): value is GetChangeHistoryResponseData {
  return (
    object(value) &&
    (('appendedPoints' in value && Array.isArray(value.appendedPoints)) ||
      ('history' in value && object(value.history) && 'points' in value.history && Array.isArray(value.history.points)))
  );
}

function messages(value: unknown): value is Array<PimoteAgentMessage> {
  return Array.isArray(value) && value.every((row: unknown) => object(row) && 'content' in row && Array.isArray(row.content));
}

function conversations(value: unknown): value is Array<ConversationInfo> {
  return Array.isArray(value) && value.every((row: unknown) => object(row) && 'id' in row && typeof row.id === 'string');
}

export function projectData(origin: Projection, type: PimoteCommand['type'], data: unknown) {
  if (!object(data)) {
    return data;
  }
  const id = (value: string) => qualifyId(origin, value);
  const path = (value: string) => qualifyPath(origin, value);
  const workItem = (row: BacklogItem) => ({ ...row, park: mapPark(row.park, id) });
  switch (type) {
    case 'get_backlog':
      return 'items' in data && Array.isArray(data.items) ? { ...data, items: data.items.map(workItem) } : data;
    case 'get_rotation':
      return isRotationSnapshot(data)
        ? {
            ...data,
            rows: data.rows.map((row) => ({ ...conversation(origin, row), park: mapPark(row.park, id) })),
            workItems: data.workItems?.map(workItem),
            guestRuns: data.guestRuns?.map((guest) => conversation(origin, guest)),
            archives: archives(origin, data.archives),
          }
        : data;
    case 'list_workspaces':
    case 'search_launcher':
      return {
        ...data,
        ...('workspaces' in data && Array.isArray(data.workspaces) && { workspaces: data.workspaces.map((row: WorkspaceInfo) => workspace(origin, row)) }),
        ...('conversations' in data && Array.isArray(data.conversations) && { conversations: data.conversations.map((row: LauncherConversationHit) => conversation(origin, row)) }),
      };
    case 'task_workspace': {
      if (typeof origin === 'string') {
        return data;
      }
      if ('archives' in data && object(data.archives) && 'rows' in data.archives && Array.isArray(data.archives.rows)) {
        return { ...data, archives: { ...data.archives, rows: data.archives.rows.map((row: ArchiveRow) => archiveRow(origin, row)) } };
      }
      const taskConversation = (row: TaskConversation) => ({ ...row, id: id(row.id) });
      if ('tasks' in data && Array.isArray(data.tasks)) {
        return { ...data, tasks: data.tasks.map((task: { conversations: Array<TaskConversation> }) => ({ ...task, conversations: task.conversations.map(taskConversation) })) };
      }
      if ('index' in data && object(data.index) && 'rows' in data.index && Array.isArray(data.index.rows)) {
        const rows = data.index.rows.map((row: TaskIndexRow) => ({
          ...row,
          matchedConversationIds: row.matchedConversationIds?.map(id),
          matchedConversations: row.matchedConversations?.map(taskConversation),
        }));
        return { ...data, index: { ...data.index, rows } };
      }
      return data;
    }
    case 'list_apps':
      return 'apps' in data && Array.isArray(data.apps) ? { ...data, apps: data.apps.map((row: AppInfo) => app(origin, row)) } : data;
    case 'register_app':
    case 'update_app':
      return 'app' in data && object(data.app) && 'createdByConversationId' in data.app && typeof data.app.createdByConversationId === 'string'
        ? { ...data, app: { ...data.app, createdByConversationId: id(data.app.createdByConversationId) } }
        : data;
    case 'call_bind':
      return conversationRef(data) ? conversation(origin, data) : data;
    case 'open_conversation':
    case 'takeover_workspace':
    case 'fork':
    case 'fork_conversation':
    case 'switch_harness':
    case 'prompt':
    case 'steer':
    case 'follow_up':
    case 'submit_chat_message': {
      if (!opened(data)) {
        return data;
      }
      const { workspacePath, initialSnapshot, archivedTask } = data;
      return {
        ...data,
        conversationId: id(data.conversationId),
        workspacePath: workspacePath && path(workspacePath),
        ...(archivedTask && { archivedTask: { ...archivedTask, id: qualifyId(remoteOrigin(origin), archivedTask.id), primary: path(archivedTask.primary) } }),
        workspace: data.workspace && workspace(origin, data.workspace),
        initialSnapshot: initialSnapshot && {
          ...projectSnapshotContent(origin, initialSnapshot),
          conversationId: id(initialSnapshot.conversationId),
          state: conversation(origin, initialSnapshot.state),
        },
      };
    }
    case 'file_get':
    case 'file_put':
      return 'path' in data && typeof data.path === 'string' ? { ...data, path: path(data.path) } : data;
    case 'list_conversations':
      return 'conversations' in data && conversations(data.conversations)
        ? {
            ...data,
            conversations: data.conversations.map((row) => ({
              ...row,
              id: id(row.id),
              cwd: row.cwd && path(row.cwd),
            })),
          }
        : data;
    case 'subagent_teardown':
    case 'subagent_resurrect':
      return childResult(data) ? { ...data, conversationId: data.conversationId && id(data.conversationId), node: data.node && conversation(origin, data.node) } : data;
    case 'get_state':
    case 'subagent_get_state':
      return 'state' in data && conversationRef(data.state) ? { ...data, state: conversation(origin, data.state) } : data;
    case 'get_conversation_stats':
    case 'subagent_get_conversation_stats':
      return 'stats' in data && conversationRef(data.stats) ? { ...data, stats: conversation(origin, data.stats) } : data;
    case 'get_entry_content':
    case 'get_transcript_window':
      return transcript(data) ? projectWindow(origin, data) : data;
    case 'get_change_history': {
      if (!history(data)) {
        return data;
      }
      const points = (rows: ChangeHistoryData['points']) =>
        rows.map((point) => (point.anchor.kind === 'available' ? { ...point, anchor: conversation(origin, point.anchor) } : point));
      return 'appendedPoints' in data ? { ...data, appendedPoints: points(data.appendedPoints) } : { ...data, history: { ...data.history, points: points(data.history.points) } };
    }
    case 'get_messages':
    case 'subagent_get_messages':
    case 'get_change_transcript':
      if ('messages' in data && messages(data.messages)) {
        return {
          ...(type === 'get_change_transcript' && conversationRef(data) ? conversation(origin, data) : data),
          messages: data.messages.map((message) => projectMessage(origin, message)),
        };
      }
      return data;
    default:
      return data;
  }
}

export function projectReply(origin: string, command: PimoteCommand, reply: Reply): Reply {
  return origin && reply.success ? { ...reply, data: projectData(origin, command.type, reply.data) } : reply;
}
