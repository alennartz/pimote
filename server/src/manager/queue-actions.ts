import { arr, bool, compile, int, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import type { Static, Validator } from '@earendil-works/pi-schema';
import { isRotationAction, isTeamSessionId, rotationReady } from '../../../shared/dist/index.js';
import type { RotationRow } from '../../../shared/dist/index.js';
import { mapWithConcurrency, raceSignal } from '../concurrency.js';
import { localSessionId, originOf, qualifyId, qualifyPath } from '../federation/identity.js';
import type { QueuePeers } from '../federation/queue-link.js';
import { compareRotationRows } from '../rotation.js';
import type { ManagerToolContext, SessionManagerPort } from './types.js';

type Queue = NonNullable<ManagerToolContext['queue']>;
const nativeId = str({ minLength: 1, maxLength: 512, pattern: '^[^~/]+$' });
function parkSchema(id: typeof nativeId) {
  const dependencies = arr(id, { minItems: 1, maxItems: 100 });
  return union([
    obj({ kind: oneOf(['manual']) }),
    obj({ kind: oneOf(['until']), at: int() }),
    obj({ kind: oneOf(['sessions']), sessionIds: dependencies }),
    obj({ kind: oneOf(['tasks']), taskIds: dependencies }),
    obj({ kind: oneOf(['mixed']), sessionIds: dependencies, taskIds: dependencies }),
  ]);
}

const target = { sessionId: nativeId };
const batchAction = union([obj({ ...target, action: oneOf(['close', 'archive', 'unpark']) }), obj({ ...target, action: oneOf(['park']), park: parkSchema(nativeId) })]);
const action = union([
  batchAction,
  obj({ action: oneOf(['rotation']) }),
  obj({ ...target, action: oneOf(['lock']), locked: bool() }),
  obj({ ...target, action: oneOf(['follow_up']), message: str({ minLength: 1, maxLength: 32_000 }) }),
  obj({ ...target, action: oneOf(['inspect']) }),
  obj({ ...target, action: oneOf(['accept']), scope: oneOf(['session', 'task']), reviewToken: str({ minLength: 1, maxLength: 512 }) }),
]);
const validAction = compile(action);
const batchResponse = compile(obj({ outcome: oneOf(['closed', 'not_open', 'parked', 'unparked', 'pending', 'archived']), archiveId: opt(nativeId) }));

export function queueTarget(serverId: string, peers: QueuePeers | undefined, value: string) {
  const origin = originOf(value);
  const remote = peers && origin !== serverId ? origin : '';
  const sessionId = localSessionId(remote || serverId, value);
  return { remote, sessionId, publicId: qualifyId(remote || serverId, sessionId) };
}

export async function requestAction<T>(peers: QueuePeers | undefined, origin: string, command: Static<typeof action>, result: Validator<T>) {
  if (!peers || !peers.origins().includes(origin)) {
    throw new Error('The conversation’s server is unavailable.');
  }
  const { success, data, error } = await peers.request(origin, { type: 'queue_action', ...command });
  if (!success || !result.check(data)) {
    throw new Error(error ?? 'Invalid queue response.');
  }
  return data;
}

export async function changeQueue(queue: Queue, user: string, command: Static<typeof batchAction>, remote = '', peers?: QueuePeers) {
  if (remote) {
    const response = await requestAction(peers, remote, command, batchResponse);
    return { ...response, archiveId: response.archiveId && qualifyId(remote, response.archiveId) };
  }
  const { sessionId } = command;
  switch (command.action) {
    case 'close':
      return { outcome: (await queue.close(user, sessionId)) ? 'closed' : 'not_open' };
    case 'archive': {
      const archiveId = await queue.rotation.archiveOpenSession(user, sessionId);
      return archiveId ? { outcome: 'pending', archiveId } : { outcome: 'archived' };
    }
    case 'park':
    case 'unpark': {
      const change = { op: 'park' as const, sessionId, park: command.action === 'park' ? command.park : null };
      if (!isRotationAction(change)) {
        throw new Error('Invalid parking options.');
      }
      await queue.rotation.action(user, change);
      return { outcome: command.action === 'park' ? 'parked' : 'unparked' };
    }
  }
}

async function sessionNames(sessions: SessionManagerPort, rows: Array<RotationRow>, signal?: AbortSignal) {
  const names = new Map(sessions.getAllSessions().map((live) => [live.sessionId, live.name]));
  const paths = new Set(rows.flatMap((item) => (isTeamSessionId(item.sessionId) || names.has(item.sessionId) ? [] : [item.workspacePath])));
  await mapWithConcurrency([...paths], 4, async (path) => {
    try {
      for (const record of await sessions.listDiskSessions(path, signal)) {
        if (!names.has(record.id)) {
          names.set(record.id, record.name);
        }
      }
    } catch {
      // A missing checkout must not hide the rest of the queue.
      signal?.throwIfAborted();
    }
  });
  return names;
}

async function readRotation(queue: Queue, sessions: SessionManagerPort, user: string, signal?: AbortSignal, visible?: (id: string) => boolean) {
  const snapshot = await queue.rotation.snapshot(user);
  signal?.throwIfAborted();
  const allowed = (row: RotationRow) => !visible || visible(row.sessionId);
  const names = await sessionNames(sessions, snapshot.rows.filter(allowed), signal);
  const rows = snapshot.rows.filter(allowed).map(({ sessionId, workspacePath, teamName, phase, since, mentioned, park, locked, followUp, task }) => {
    const archive = snapshot.archives.find((item) => item.sessionIds.includes(sessionId) && (!visible || item.sessionIds.every(visible)));
    return {
      sessionId,
      name: teamName ?? names.get(sessionId),
      mentioned,
      workspacePath,
      phase,
      since,
      park: visible && park && 'sessionIds' in park && !park.sessionIds.every(visible) ? { kind: 'manual' as const } : park,
      locked: !!locked,
      followUp,
      task: task && { id: task.id, name: task.name, remaining: task.remaining, allDone: task.allDone, taskGoalComplete: task.taskGoalComplete },
      archive: archive && { id: archive.id, scope: archive.scope, by: archive.by, deadline: archive.deadline, held: archive.held },
    };
  });
  return { rows, autoAdvance: snapshot.autoAdvance, delaySeconds: snapshot.delaySeconds };
}

export const phase = oneOf(['waiting', 'done', 'draft', 'working', 'active']);
function rowSchema(id: typeof nativeId) {
  return obj({
    sessionId: id,
    name: opt(str()),
    mentioned: opt(bool()),
    workspacePath: str(),
    phase,
    since: int(),
    park: opt(parkSchema(id)),
    locked: bool(),
    followUp: opt(str()),
    task: opt(obj({ id, name: str(), remaining: int(), allDone: bool(), taskGoalComplete: opt(bool()) })),
    archive: opt(obj({ id, scope: oneOf(['task', 'session']), by: str(), deadline: int(), held: bool() })),
  });
}

export const rotationRow = rowSchema(str({ minLength: 1 }));
const rotationResponse = compile(obj({ rows: arr(rowSchema(nativeId)) }));
type Row = Static<typeof rotationRow>;

function projectRow(serverId: string, remote: string, row: Row) {
  const session = (id: string) => qualifyId(remote || serverId, id);
  const { park, task, archive } = row;
  return {
    ...row,
    sessionId: session(row.sessionId),
    workspacePath: qualifyPath(remote, row.workspacePath),
    park: park && {
      ...park,
      ...('sessionIds' in park && { sessionIds: park.sessionIds.map(session) }),
      ...('taskIds' in park && { taskIds: park.taskIds.map((id) => qualifyId(remote, id)) }),
    },
    task: task && { ...task, id: qualifyId(remote, task.id) },
    archive: archive && { ...archive, id: qualifyId(remote, archive.id) },
  };
}

function group(item: Row) {
  return item.park ? 2 : rotationReady(item.phase) ? 0 : 1;
}

export async function getRotation(queue: Queue, sessions: SessionManagerPort, serverId: string, user: string, peers?: QueuePeers, signal?: AbortSignal) {
  const contributions = (peers?.origins() ?? []).map(async (origin) => {
    try {
      const response = await requestAction(peers, origin, { action: 'rotation' }, rotationResponse);
      return response.rows.filter((row) => !isTeamSessionId(row.sessionId)).map((row) => projectRow(serverId, origin, row));
    } catch (error) {
      console.warn('[voice] Rotation unavailable:', origin, error);
      return [];
    }
  });
  const read = Promise.all([readRotation(queue, sessions, user, signal), ...contributions]);
  const [local, ...remote] = await (signal ? raceSignal(read, signal) : read);
  const rows = local.rows.map((row) => projectRow(serverId, '', row)).concat(...remote);
  return { ...local, rows: rows.sort((a, b) => group(a) - group(b) || compareRotationRows(a, b)) };
}

/** The watch supplies the mapped user and checks current open membership and Manager visibility. */
export async function serveQueueAction(context: ManagerToolContext, user: string, command: unknown, visible: (id: string) => boolean) {
  const { queue, completion } = context;
  if (!queue || !command || typeof command !== 'object' || !('type' in command) || command.type !== 'queue_action') {
    throw new Error('Invalid queue action.');
  }
  const { type: _type, ...request } = command;
  if (!validAction.check(request)) {
    throw new Error('Invalid queue action.');
  }
  if (request.action === 'rotation') {
    const { rows } = await readRotation(queue, context.sessions, user, undefined, visible);
    return { rows };
  }
  const { sessionId } = request;
  if (!visible(sessionId) || (request.action === 'park' && 'sessionIds' in request.park && !request.park.sessionIds.every(visible))) {
    throw new Error('Open this conversation in the caller’s queue first.');
  }
  switch (request.action) {
    case 'close':
    case 'archive':
    case 'park':
    case 'unpark':
      return changeQueue(queue, user, request);
    case 'lock':
      await queue.rotation.action(user, { op: 'lock', sessionId, locked: request.locked });
      return { sessionId, locked: request.locked };
    case 'follow_up':
      if (!request.message.trim()) {
        throw new Error('Provide a nonblank follow-up message.');
      }
      return { sessionId: await queue.rotation.scheduleFollowUp(user, sessionId, request.message) };
    case 'inspect':
    case 'accept':
      if (!completion) {
        throw new Error('Completion is unavailable.');
      }
      return request.action === 'inspect' ? completion.inspect(sessionId) : completion.accept({ sessionId, scope: request.scope, reviewToken: request.reviewToken });
  }
}
