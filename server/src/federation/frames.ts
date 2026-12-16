import type {
  ChangeHistoryData,
  GetChangeHistoryResponseData,
  OpenSessionResponseData,
  PimoteAgentMessage,
  PimoteCommand,
  PimoteEvent,
  PimoteSessionEvent,
  PimoteSurfaceEvent,
  SessionInfo,
  SubagentResurrectResponseData,
  TranscriptWindow,
} from '../../../shared/dist/index.js';
import { originOf, qualifyId, qualifyPath, unqualify } from './identity.js';
import { projectBlock, projectCall, projectCard, projectChat, projectMessage, projectSnapshotContent, projectWindow } from './session-content.js';
import { surfaceUrl } from './surfaces.js';
import type { Reply } from './wire.js';
import { qualifyWorkspace } from './workspaces.js';

export function destination(command: PimoteCommand): string {
  if (command.type === 'file_get' || command.type === 'file_put') {
    return originOf(command.path);
  }
  const refs = [
    command.sessionId,
    'workspacePath' in command ? command.workspacePath : undefined,
    'expectedSessionId' in command ? command.expectedSessionId : undefined,
    'savedSessionId' in command ? command.savedSessionId : undefined,
    'childSessionId' in command ? command.childSessionId : undefined,
    ...('sessionIds' in command ? command.sessionIds : []),
  ];
  const origins = new Set(refs.flatMap((ref) => (ref === undefined ? [] : [originOf(ref)])));
  if (origins.size > 1) {
    throw new Error('Choose sessions and workspaces on the same server');
  }
  return origins.values().next().value ?? '';
}

export function toOrigin(origin: string, command: PimoteCommand): PimoteCommand {
  if (!origin) {
    return command;
  }
  const native = { ...command };
  if (native.sessionId) {
    native.sessionId = unqualify(origin, native.sessionId);
  }
  if ('workspacePath' in native && native.workspacePath) {
    native.workspacePath = unqualify(origin, native.workspacePath);
  }
  if ('sessionIds' in native) {
    native.sessionIds = native.sessionIds.map((id) => unqualify(origin, id));
  }
  if ('childSessionId' in native && native.childSessionId) {
    native.childSessionId = unqualify(origin, native.childSessionId);
  }
  if ('expectedSessionId' in native) {
    native.expectedSessionId = unqualify(origin, native.expectedSessionId);
  }
  if (native.type === 'subagent_resurrect') {
    native.savedSessionId = unqualify(origin, native.savedSessionId);
  }
  if (native.type === 'file_get' || native.type === 'file_put') {
    native.path = unqualify(origin, native.path);
  }
  return native;
}

function session<T extends { sessionId: string; cwd?: string }>(origin: string, row: T): T {
  return { ...row, sessionId: qualifyId(origin, row.sessionId), ...(row.cwd && { cwd: qualifyPath(origin, row.cwd) }) };
}

export function fromOrigin(origin: string, event: PimoteEvent, clientId: string, peerClientId: string): PimoteEvent {
  if (!origin) {
    return event;
  }
  const id = (value: string) => qualifyId(origin, value);
  const path = (value: string) => qualifyPath(origin, value);
  function project(input: PimoteSessionEvent): PimoteSessionEvent;
  function project(input: PimoteSurfaceEvent): PimoteSurfaceEvent;
  function project(input: PimoteEvent): PimoteEvent;
  function project(input: PimoteEvent): PimoteEvent {
    const frame = 'sessionId' in input ? { ...input, sessionId: id(input.sessionId) } : input;
    switch (frame.type) {
      case 'event_batch':
        return { ...frame, events: frame.events.map((item) => project(item)) };
      case 'buffered_events':
        return { ...frame, events: frame.events.map((item) => project(item)) };
      case 'rotation_restore':
      case 'rotation_advance':
        return { ...frame, sourceId: id(frame.sourceId) };
      case 'rotation_error': {
        const { retry } = frame;
        return retry ? { ...frame, retry: { ...retry, action: { ...retry.action, sessionId: id(retry.action.sessionId) } } } : frame;
      }
      case 'session_opened':
        return { ...frame, workspace: qualifyWorkspace(origin, frame.workspace) };
      case 'session_replaced':
        return { ...frame, oldSessionId: id(frame.oldSessionId), newSessionId: id(frame.newSessionId), workspace: qualifyWorkspace(origin, frame.workspace) };
      case 'session_state_changed':
        return { ...frame, workspacePath: path(frame.workspacePath), connectedClientId: frame.connectedClientId === peerClientId ? clientId : frame.connectedClientId };
      case 'session_invitation':
      case 'session_deleted':
      case 'session_renamed':
      case 'session_archived':
        return { ...frame, workspacePath: path(frame.workspacePath) };
      case 'subagent_snapshot':
        return { ...frame, rootCwd: frame.rootCwd && path(frame.rootCwd), nodes: frame.nodes.map((node) => session(origin, node)) };
      case 'subagent_event':
        if (frame.kind === 'runtime_replaced') {
          return { ...frame, oldSessionId: id(frame.oldSessionId), newSessionId: id(frame.newSessionId) };
        }
        return frame.kind === 'ready' ? frame : { ...frame, node: session(origin, frame.node) };
      case 'subagent_step': {
        const { step } = frame;
        return step ? { ...frame, step: { ...step, block: projectBlock(origin, step.block), preceding: step.preceding?.map((block) => projectBlock(origin, block)) } } : frame;
      }
      case 'subagent_view_generation':
        return { ...frame, childSessionId: id(frame.childSessionId) };
      case 'subagent_view_event':
        return { ...frame, childSessionId: id(frame.childSessionId), event: project(frame.event) };
      case 'subagent_view_snapshot':
        return { ...frame, childSessionId: id(frame.childSessionId), state: session(origin, frame.state) };
      case 'full_resync':
      case 'full_resync_start':
        return { ...frame, state: session(origin, frame.state) };
      case 'connection_restored':
        return { ...frame, state: frame.state && session(origin, frame.state) };
      case 'transcript_sync':
        return { ...projectSnapshotContent(origin, frame), state: session(origin, frame.state) };
      case 'session_chat':
        return { ...frame, chat: projectChat(origin, frame.chat) };
      case 'custom_entry':
        return { ...frame, message: projectMessage(origin, frame.message) };
      case 'message_end':
        return { ...frame, message: projectMessage(origin, frame.message), toolCallPresentation: frame.toolCallPresentation && projectCard(origin, frame.toolCallPresentation) };
      case 'message_update':
        return frame.content.type === 'tool_call' ? frame : { ...frame, content: { ...frame.content, text: surfaceUrl(origin, 'text', frame.content.text) } };
      case 'presentation_update':
        return frame.presentation ? { ...frame, presentation: projectCard(origin, frame.presentation) } : frame;
      case 'codemode_call_update':
        return { ...frame, call: projectCall(origin, frame.call) };
      case 'panel_update':
        return { ...frame, cards: frame.cards.map((card) => (card.href ? { ...card, href: surfaceUrl(origin, 'href', card.href) } : card)) };
      case 'download_update':
        return { ...frame, downloads: frame.downloads.map((item) => ({ ...item, href: surfaceUrl(origin, 'href', item.href) })) };
      case 'pimote_navigate':
        return { ...frame, url: surfaceUrl(origin, 'url', frame.url) };
      default:
        return frame;
    }
  }
  return project(event);
}

function object(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sessionRef(value: unknown): value is { sessionId: string } {
  return object(value) && 'sessionId' in value && typeof value.sessionId === 'string';
}

function opened(value: unknown): value is OpenSessionResponseData {
  return sessionRef(value) && (!('workspacePath' in value) || typeof value.workspacePath === 'string');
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

function sessions(value: unknown): value is Array<SessionInfo> {
  return Array.isArray(value) && value.every((row: unknown) => object(row) && 'id' in row && typeof row.id === 'string');
}

function projectData(origin: string, type: PimoteCommand['type'], data: unknown) {
  if (!object(data)) {
    return data;
  }
  const id = (value: string) => qualifyId(origin, value);
  const path = (value: string) => qualifyPath(origin, value);
  switch (type) {
    case 'open_session':
    case 'takeover_workspace':
    case 'fork':
    case 'prompt':
    case 'steer':
    case 'follow_up':
    case 'submit_chat_message': {
      if (!opened(data)) {
        return data;
      }
      const { workspacePath, workspace, initialSnapshot } = data;
      return {
        ...data,
        sessionId: id(data.sessionId),
        workspacePath: workspacePath && path(workspacePath),
        workspace: workspace && qualifyWorkspace(origin, workspace),
        initialSnapshot: initialSnapshot && {
          ...projectSnapshotContent(origin, initialSnapshot),
          sessionId: id(initialSnapshot.sessionId),
          state: session(origin, initialSnapshot.state),
        },
      };
    }
    case 'file_get':
    case 'file_put':
      return 'path' in data && typeof data.path === 'string' ? { ...data, path: path(data.path) } : data;
    case 'list_sessions':
      return 'sessions' in data && sessions(data.sessions) ? { ...data, sessions: data.sessions.map((row) => ({ ...row, id: id(row.id), cwd: row.cwd && path(row.cwd) })) } : data;
    case 'subagent_teardown':
    case 'subagent_resurrect':
      return childResult(data) ? { ...data, sessionId: data.sessionId && id(data.sessionId), node: data.node && session(origin, data.node) } : data;
    case 'get_state':
    case 'subagent_get_state':
      return 'state' in data && sessionRef(data.state) ? { ...data, state: session(origin, data.state) } : data;
    case 'get_session_stats':
    case 'subagent_get_session_stats':
      return 'stats' in data && sessionRef(data.stats) ? { ...data, stats: session(origin, data.stats) } : data;
    case 'get_entry_content':
    case 'get_transcript_window':
      return transcript(data) ? projectWindow(origin, data) : data;
    case 'get_change_history': {
      if (!history(data)) {
        return data;
      }
      const points = (rows: ChangeHistoryData['points']) => rows.map((point) => (point.anchor.kind === 'available' ? { ...point, anchor: session(origin, point.anchor) } : point));
      return 'appendedPoints' in data ? { ...data, appendedPoints: points(data.appendedPoints) } : { ...data, history: { ...data.history, points: points(data.history.points) } };
    }
    case 'get_messages':
    case 'subagent_get_messages':
    case 'get_change_transcript':
      if ('messages' in data && messages(data.messages)) {
        return {
          ...(type === 'get_change_transcript' && sessionRef(data) ? session(origin, data) : data),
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
