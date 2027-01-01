import { isTaskResult } from '../../../shared/dist/index.js';
import type {
  ArchiveIndexRequest,
  ArchiveRow,
  TaskIndexRequest,
  TaskIndexRow,
  TaskRequest,
  TaskResult,
  TaskConversation,
  TaskWorkspace,
  TaskWorkspaceCommand,
} from '../../../shared/dist/index.js';
import { normalizeWindow } from '../workspace-search.js';
import { aggregate, merge } from './catalog.js';
import type { ReadCatalog } from './catalog.js';
import type { Projection } from './identity.js';
import { originOf, qualifyId, qualifyPath, remoteOrigin, unqualify } from './identity.js';
import type { Origin, Reply, Request } from './wire.js';

function taskRow<T extends TaskWorkspace>(origin: Origin, task: T): T {
  if (!origin) {
    return task;
  }
  return {
    ...task,
    id: qualifyId(origin, task.id),
    primary: qualifyPath(origin, task.primary),
    path: qualifyPath(origin, task.path),
    ...(task.basedOn && { basedOn: qualifyId(origin, task.basedOn) }),
    checkouts: task.checkouts.map((checkout) => ({ ...checkout, source: qualifyPath(origin, checkout.source) })),
  };
}

function conversationRow<T extends TaskConversation>(origin: Projection, row: T): T {
  return { ...row, id: qualifyId(origin, row.id), ...(row.cwd && { cwd: qualifyPath(origin, row.cwd) }) };
}

function taskResult(origin: Origin, result: TaskResult): TaskResult {
  if (result.task) {
    return { task: taskRow(origin, result.task) };
  }
  if (result.tasks) {
    return { tasks: result.tasks.map((task) => ({ ...taskRow(origin, task), conversations: task.conversations.map((row) => conversationRow(origin, row)) })) };
  }
  if (result.choices) {
    return { choices: result.choices.map((choice) => ({ ...choice, source: qualifyPath(origin, choice.source) })) };
  }
  if (result.skipped) {
    return { skipped: result.skipped.map((skip) => ({ ...skip, id: qualifyId(origin, skip.id) })) };
  }
  return result;
}

function indexRow(origin: Origin, row: TaskIndexRow): TaskIndexRow {
  return {
    ...taskRow(origin, row),
    matchedConversationIds: row.matchedConversationIds?.map((id) => qualifyId(origin, id)),
    matchedConversations: row.matchedConversations?.map((conversation) => conversationRow(origin, conversation)),
  };
}

function index(read: ReadCatalog, origins: Array<Origin>, params: TaskIndexRequest) {
  const window = normalizeWindow(params);
  const selected = (origin: Origin) => !params.primary || origin === originOf(params.primary);
  // Primaries populate a filter that stays global even when a primary is selected.
  return aggregate(
    origins,
    (origin) => {
      const primary = params.primary && selected(origin) ? unqualify(origin, params.primary) : undefined;
      const query = params.query && unqualify(origin, params.query.trim());
      const limit = selected(origin) ? window.offset + window.limit : 1;
      return read(origin, { type: 'task_workspace', request: { ...params, primary, query, offset: 0, limit } });
    },
    (parts) => {
      const primaries = parts.flatMap(({ origin, data }) => data.primaries.map((row) => ({ ...row, path: qualifyPath(origin, row.path) })));
      primaries.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
      const counts = { active: 0, archived: 0 };
      const included = parts.filter(({ origin }) => selected(origin));
      for (const { data } of included) {
        counts.active += data.counts.active;
        counts.archived += data.counts.archived;
      }
      const rows = merge(included, (data) => data.rows, window, indexRow);
      const total = included.reduce((sum, { data }) => sum + data.total, 0);
      return { index: { primaries, counts, rows, total } } satisfies TaskResult;
    },
  );
}

export function archiveRow(origin: Projection, row: ArchiveRow): ArchiveRow {
  const primary = qualifyPath(origin, row.primary);
  if (row.kind === 'task') {
    return {
      ...row,
      primary,
      task: taskRow(remoteOrigin(origin), row.task),
      conversations: row.conversations.map((conversation) => conversationRow(origin, conversation)),
    };
  }
  return {
    ...row,
    primary,
    ...(row.task && { task: taskRow(remoteOrigin(origin), row.task) }),
    conversation: conversationRow(origin, row.conversation),
  };
}

function archives(read: ReadCatalog, origins: Array<Origin>, params: ArchiveIndexRequest) {
  const window = normalizeWindow(params);
  // Break ties on native timestamps and IDs by origin, not connection order.
  return aggregate(
    [...origins].sort(),
    (origin) => {
      const query = params.query && unqualify(origin, params.query.trim());
      return read(origin, { type: 'archives', request: { ...params, query, offset: 0, limit: window.offset + window.limit } });
    },
    (parts) => {
      const rows = merge(parts, (data) => data.rows, window, archiveRow);
      const total = parts.reduce((sum, { data }) => sum + data.total, 0);
      return { archives: { rows, total } } satisfies TaskResult;
    },
  );
}

export function tasks(request: Request, origins: Array<Origin>, command: TaskWorkspaceCommand, read: ReadCatalog): Promise<Reply> | undefined {
  const params = command.request;
  if (params.op === 'index') {
    return index(read, origins, params);
  }
  if (params.op === 'archives') {
    return archives(read, origins, params);
  }
  return routeTask(request, params, command.id);
}

export function routeTask(request: Request, params: Exclude<TaskRequest, { op: 'index' | 'archives' }>, id?: string): Promise<Reply> | undefined {
  const origin = originOf('primary' in params ? params.primary : params.id);
  const native = { ...params };
  const refs = [
    ...('id' in params && params.id ? [params.id] : []),
    ...('basedOn' in params && params.basedOn ? [params.basedOn] : []),
    ...(params.op === 'archive' ? params.ids : []),
    ...(params.op === 'transcript' ? [params.conversationId] : []),
  ];
  if (refs.some((ref) => originOf(ref) !== origin)) {
    return Promise.resolve({ success: false, error: 'Tasks and conversations must belong to the same server as their primary workspace.' });
  }
  if (!origin) {
    return undefined;
  }
  if ('primary' in native) {
    native.primary = unqualify(origin, native.primary);
  }
  if ('id' in native && native.id) {
    native.id = unqualify(origin, native.id);
  }
  if ('basedOn' in native && native.basedOn) {
    native.basedOn = unqualify(origin, native.basedOn);
  }
  if (native.op === 'transcript') {
    native.conversationId = unqualify(origin, native.conversationId);
  }
  if (native.op === 'archive') {
    native.ids = native.ids.map((id) => unqualify(origin, id));
  }
  return request(origin, { type: 'task_workspace', id, request: native }).then((reply) => {
    if (!reply.success) {
      return reply;
    }
    return isTaskResult(native.op, reply.data) ? { ...reply, data: taskResult(origin, reply.data) } : { success: false, error: 'Invalid task response' };
  });
}
