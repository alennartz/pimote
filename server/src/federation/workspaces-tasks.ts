import { isPimoteCommandEnvelope, isTaskResult } from '../../../shared/dist/index.js';
import type { TaskIndex, TaskIndexRequest, TaskIndexRow, TaskResult, TaskSession, TaskWorkspace } from '../../../shared/dist/index.js';
import { nameRank, pathRank, sessionRank } from '../workspace-search.js';
import { originOf, qualifyId, qualifyPath, unqualify } from './identity.js';
import type { Frame, Origin, Request } from './wire.js';
import { aggregate, checked, mergeWindow, prefix, windowOf } from './workspaces-window.js';

function isIndex(data: unknown): data is { index: TaskIndex } {
  return isTaskResult('index', data);
}

function taskRow<T extends TaskWorkspace>(origin: Origin, task: T): T {
  return {
    ...task,
    id: qualifyId(origin, task.id),
    primary: qualifyPath(origin, task.primary),
    path: qualifyPath(origin, task.path),
    ...(task.basedOn && { basedOn: qualifyId(origin, task.basedOn) }),
    checkouts: task.checkouts.map((checkout) => ({ ...checkout, source: qualifyPath(origin, checkout.source) })),
  };
}

function sessionRow(origin: Origin, row: TaskSession): TaskSession {
  return { ...row, id: qualifyId(origin, row.id) };
}

function taskResult(origin: Origin, result: TaskResult): TaskResult {
  if (result.task) {
    return { task: taskRow(origin, result.task) };
  }
  if (result.tasks) {
    return { tasks: result.tasks.map((task) => ({ ...taskRow(origin, task), sessions: task.sessions.map((row) => sessionRow(origin, row)) })) };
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
    matchedSessionIds: row.matchedSessionIds?.map((id) => qualifyId(origin, id)),
    matchedSessions: row.matchedSessions?.map((session) => sessionRow(origin, session)),
  };
}

function index(request: Request, origins: Array<Origin>, command: Frame, params: TaskIndexRequest) {
  const window = windowOf(params);
  const query = params.query?.trim().toLowerCase() ?? '';
  const selected = (origin: Origin) => !params.primary || origin === originOf(params.primary);
  // Primaries populate a filter that stays global even when a primary is selected.
  const read = (origin: Origin) => {
    const primary = params.primary && selected(origin) ? unqualify(origin, params.primary) : undefined;
    const nativeQuery = params.query && unqualify(origin, params.query.trim());
    return prefix(
      selected(origin) ? window.end : 1,
      (offset, limit) => checked(request(origin, { ...command, request: { ...params, primary, query: nativeQuery, offset, limit } }), isIndex),
      (data) => data.index,
    );
  };
  return aggregate(origins, read, (parts) => {
    const primaries = parts.flatMap(({ origin, data }) => data.first.index.primaries.map((row) => ({ ...row, path: qualifyPath(origin, row.path) })));
    primaries.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
    const names = new Map(primaries.map(({ path, name }) => [path, name]));
    const rank = (row: TaskIndexRow) =>
      query ? Math.max(nameRank(row.name, query), nameRank(names.get(row.primary) ?? '', query), row.matchedSessionIds?.length ? sessionRank : pathRank) : 1;
    const counts = { active: 0, ready: 0, archived: 0 };
    const included = parts.filter(({ origin }) => selected(origin));
    for (const { data } of included) {
      counts.active += data.first.index.counts.active;
      counts.ready += data.first.index.counts.ready;
      counts.archived += data.first.index.counts.archived;
    }
    const rows = mergeWindow(
      included.map(({ origin, data }) => data.rows.map((row) => indexRow(origin, row))),
      (a, b) => rank(b) - rank(a) || b.lastActivity - a.lastActivity || a.id.localeCompare(b.id),
      window,
    );
    const total = included.reduce((sum, { data }) => sum + data.first.index.total, 0);
    return { index: { primaries, counts, rows, total } } satisfies TaskResult;
  });
}

export async function tasks(request: Request, origins: Array<Origin>, command: Frame): Promise<Frame> {
  if (!isPimoteCommandEnvelope(command) || command.type !== 'task_workspace') {
    return { success: false, error: 'Invalid task request' };
  }
  const params = command.request;
  if (params.op === 'index') {
    return index(request, origins, command, params);
  }
  const origin = originOf('primary' in params ? params.primary : params.id);
  const native = { ...params };
  const refs = [
    ...('id' in params && params.id ? [params.id] : []),
    ...('basedOn' in params && params.basedOn ? [params.basedOn] : []),
    ...(params.op === 'archive' ? params.ids : []),
    ...(params.op === 'transcript' ? [params.sessionId] : []),
  ];
  if (refs.some((ref) => originOf(ref) !== origin)) {
    return { success: false, error: 'Tasks and sessions must belong to the same server as their primary workspace.' };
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
    native.sessionId = unqualify(origin, native.sessionId);
  }
  if (native.op === 'archive') {
    native.ids = native.ids.map((id) => unqualify(origin, id));
  }
  const reply = await request(origin, { ...command, request: native });
  if (!reply.success) {
    return reply;
  }
  return isTaskResult(native.op, reply.data) ? { ...reply, data: taskResult(origin, reply.data) } : { success: false, error: 'Invalid task response' };
}
