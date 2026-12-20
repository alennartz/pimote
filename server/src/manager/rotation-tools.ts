import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { arr, bool, int, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import type { RotationAction, RotationRow } from '../../../shared/dist/index.js';
import { archivePark, isRotationAction } from '../../../shared/dist/index.js';
import { mapWithConcurrency, raceSignal } from '../concurrency.js';
import { toolObject } from '../tool-parameters.js';
import { localSessionId, qualifyId } from '../federation/identity.js';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import { rowResult } from './row-result.js';
import type { ManagerToolContext, SessionManagerPort } from './types.js';

type Queue = NonNullable<ManagerToolContext['queue']>;
const username = str({ minLength: 1, description: 'Exact username whose work queue to use.' });
const sessionId = str({ minLength: 1, description: 'Session ID from this user’s queue.' });
const batch = { username, sessionIds: arr(sessionId, { minItems: 1 }) };
const dependencies = arr(str({ minLength: 1 }), { minItems: 1, maxItems: 100 });
const park = union([
  obj({ kind: oneOf(['manual']) }),
  obj({ kind: oneOf(['until']), at: int() }),
  obj({ kind: oneOf(['sessions']), sessionIds: dependencies }),
  obj({ kind: oneOf(['tasks']), taskIds: dependencies }),
  obj({ kind: oneOf(['mixed']), sessionIds: dependencies, taskIds: dependencies }),
]);
const row = obj({
  sessionId,
  name: opt(str()),
  workspacePath: str(),
  phase: oneOf(['waiting', 'done', 'draft', 'working']),
  since: int(),
  park: opt(park),
  locked: bool(),
  followUp: opt(str()),
  task: opt(obj({ id: str(), name: str(), remaining: int(), allDone: bool(), taskGoalComplete: opt(bool()) })),
  archive: opt(obj({ id: str(), scope: oneOf(['task', 'session']), by: str(), deadline: int(), held: bool() })),
});
const mutation = { exposure: 'direct', executionMode: 'sequential', annotations: { destructiveHint: false } } as const;
const batchOutput = obj({ results: arr(obj({ sessionId, outcome: oneOf(['closed', 'not_open', 'parked', 'unparked', 'error']), error: opt(str()) })) });

async function forUser(queue: Queue, user: string, signal: AbortSignal | undefined, run: () => Promise<JsonToolResult>) {
  signal?.throwIfAborted();
  if (!queue.listUsers().some((entry) => entry.username === user)) {
    return errorToolResult('Unknown username. Check pimote_list_users.');
  }
  try {
    return await run();
  } catch (error) {
    signal?.throwIfAborted();
    return errorToolResult(error instanceof Error ? error.message : String(error));
  }
}

export function queueBatch(
  tool: string,
  queue: Queue,
  serverId: string,
  params: { username: string; sessionIds: Array<string>; afterSessionIds?: Array<string> },
  signal: AbortSignal | undefined,
  change: (id: string, afterSessionIds: Array<string>) => Promise<{ outcome: string; archiveId?: string }>,
) {
  return forUser(queue, params.username, signal, async () => {
    const ids = params.sessionIds.map((id) => localSessionId(serverId, id));
    const after = (params.afterSessionIds ?? []).map((id) => localSessionId(serverId, id));
    const results = [];
    for (const id of new Set(ids)) {
      signal?.throwIfAborted();
      const sessionId = qualifyId(serverId, id);
      try {
        results.push({ sessionId, ...(await change(id, after)) });
      } catch (error) {
        signal?.throwIfAborted();
        results.push({ sessionId, outcome: 'error', error: error instanceof Error ? error.message : String(error) });
      }
    }
    const response = await rowResult(tool, 'results', results, signal);
    return results.some((result) => result.outcome === 'error') ? { ...response, isError: true } : response;
  });
}

async function sessionNames(sessions: SessionManagerPort, rows: Array<RotationRow>, signal?: AbortSignal) {
  const names = new Map(sessions.getAllSessions().map((live) => [live.sessionId, live.name]));
  const paths = new Set(rows.flatMap((item) => (names.has(item.sessionId) ? [] : [item.workspacePath])));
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

function group(item: RotationRow) {
  return item.park ? 2 : item.phase === 'working' ? 1 : 0;
}

async function getRotation(queue: Queue, sessions: SessionManagerPort, serverId: string, user: string, signal?: AbortSignal) {
  const read = queue.rotation.snapshot(user);
  const snapshot = await (signal ? raceSignal(read, signal) : read);
  const names = await sessionNames(sessions, snapshot.rows, signal);
  const rows = [...snapshot.rows]
    .sort((a, b) => group(a) - group(b))
    .map(({ sessionId: id, workspacePath, phase, since, park, locked, followUp, task }) => {
      const archive = snapshot.archives.find((item) => item.sessionIds.includes(id));
      return {
        sessionId: qualifyId(serverId, id),
        name: names.get(id),
        workspacePath,
        phase,
        since,
        park: park && 'sessionIds' in park ? { ...park, sessionIds: park.sessionIds.map((dependency) => qualifyId(serverId, dependency)) } : park,
        locked: !!locked,
        followUp,
        task: task && { id: task.id, name: task.name, remaining: task.remaining, allDone: task.allDone, taskGoalComplete: task.taskGoalComplete },
        archive: archive && { id: archive.id, scope: archive.scope, by: archive.by, deadline: archive.deadline, held: archive.held },
      };
    });
  return rowResult('pimote_get_rotation', 'rows', rows, signal, { username: user, autoAdvance: snapshot.autoAdvance, delaySeconds: snapshot.delaySeconds });
}

export function registerRotationTools(pi: ExtensionAPI, { queue, sessions, serverId = '' }: ManagerToolContext) {
  if (!queue) {
    return;
  }
  const { rotation } = queue;
  pi.registerTool({
    name: 'pimote_list_users',
    label: 'List users',
    exposure: 'direct',
    promptSnippet: 'Find known usernames and check who is connected.',
    description: 'Returns users with username and connected status, counting multiple connections once per username.',
    annotations: { readOnlyHint: true },
    parameters: toolObject({}),
    outputSchema: obj({ users: arr(obj({ username: str(), connected: bool() })) }),
    execute: async (_id, _params, signal) => {
      signal?.throwIfAborted();
      return rowResult('pimote_list_users', 'users', queue.listUsers(), signal);
    },
  });
  pi.registerTool({
    name: 'pimote_get_rotation',
    label: 'Inspect work queue',
    exposure: 'direct',
    promptSnippet: 'Inspect one user’s open sessions in work queue order.',
    promptGuidelines: ['For personal queue requests, use pimote_get_rotation with the speaker’s username; if unclear, ask rather than guessing.'],
    description:
      'Returns username, autoAdvance, delaySeconds and rows grouped Done, Waiting, Drafts, Working, then Parked. Rows include sessionId, name when available, workspacePath, phase, since (Unix ms or zero), locked and optional park, scheduled followUp, task and pending archive. Large lists include a JSONL spill path or warning.',
    annotations: { readOnlyHint: true },
    parameters: toolObject({ username }),
    outputSchema: obj({ username, autoAdvance: bool(), delaySeconds: opt(int()), rows: arr(row) }),
    execute: (_id, params, signal) => forUser(queue, params.username, signal, () => getRotation(queue, sessions, serverId, params.username, signal)),
  });
  pi.registerTool({
    ...mutation,
    name: 'pimote_close_sessions',
    label: 'Close sessions',
    promptSnippet: 'Remove sessions from one user’s queue without archiving them.',
    description:
      'Detaches all of this user’s tabs without stopping work or affecting other users. Returns results with sessionId and outcome (closed, not_open or error with a reason).',
    parameters: toolObject(batch),
    outputSchema: batchOutput,
    execute: (_id, params, signal) =>
      queueBatch('pimote_close_sessions', queue, serverId, params, signal, async (id) => ({
        outcome: (await queue.close(params.username, id)) ? 'closed' : 'not_open',
      })),
  });
  pi.registerTool({
    ...mutation,
    name: 'pimote_park_sessions',
    label: 'Park sessions',
    promptSnippet: 'Defer sessions manually, until a time, or until other work is archived.',
    description:
      'Parks for one user, replacing any schedule; defaults to manual. Choose a deadline or archive dependencies, not both. Returns results with sessionId and outcome (parked or error with a reason).',
    parameters: toolObject({
      ...batch,
      until: opt(int({ description: 'Future Unix timestamp in milliseconds.' })),
      afterSessionIds: opt(arr(str({ minLength: 1 }), { maxItems: 100, description: 'Other sessions in this queue that must all be archived.' })),
      afterTaskIds: opt(arr(str({ minLength: 1 }), { maxItems: 100, description: 'Other active tasks that must all be archived.' })),
    }),
    outputSchema: batchOutput,
    execute: async (_id, params, signal) => {
      if ((params.afterSessionIds?.length || params.afterTaskIds?.length) && params.until !== undefined) {
        return errorToolResult('Choose a deadline or archive dependencies, not both.');
      }
      return queueBatch('pimote_park_sessions', queue, serverId, params, signal, async (id, afterSessionIds) => {
        const park =
          archivePark(afterSessionIds, params.afterTaskIds ?? []) ?? (params.until === undefined ? { kind: 'manual' as const } : { kind: 'until' as const, at: params.until });
        const action: RotationAction = { op: 'park', sessionId: id, park };
        if (!isRotationAction(action)) {
          throw new Error('Invalid parking options.');
        }
        await rotation.action(params.username, action);
        return { outcome: 'parked' };
      });
    },
  });
  pi.registerTool({
    ...mutation,
    name: 'pimote_unpark_sessions',
    label: 'Unpark sessions',
    promptSnippet: 'Return sessions to rotation and cancel any scheduled follow-ups.',
    description: 'Clears parking and cancels scheduled prompts on these drafts for one user. Returns results with sessionId and outcome (unparked or error with a reason).',
    parameters: toolObject(batch),
    outputSchema: batchOutput,
    execute: (_id, params, signal) =>
      queueBatch('pimote_unpark_sessions', queue, serverId, params, signal, async (id) => {
        await rotation.action(params.username, { op: 'park', sessionId: id, park: null });
        return { outcome: 'unparked' };
      }),
  });
  pi.registerTool({
    ...mutation,
    name: 'pimote_set_session_lock',
    label: 'Set session lock',
    promptSnippet: 'Lock or unlock automatic navigation for one user’s session.',
    description: 'Returns sessionId and locked. Unlocking after a contribution can advance the user to the next session.',
    parameters: toolObject({ username, sessionId, locked: bool() }),
    outputSchema: obj({ sessionId, locked: bool() }),
    execute: (_id, params, signal) =>
      forUser(queue, params.username, signal, async () => {
        const sessionId = localSessionId(serverId, params.sessionId);
        await rotation.action(params.username, { op: 'lock', sessionId, locked: params.locked });
        return jsonToolResult({ sessionId: qualifyId(serverId, sessionId), locked: params.locked });
      }),
  });
  pi.registerTool({
    ...mutation,
    name: 'pimote_schedule_follow_up',
    label: 'Schedule follow-up',
    promptSnippet: 'Start a new conversation automatically when a session is archived.',
    description: 'Creates a parked draft in the same workspace and returns its sessionId. Closing the original does not trigger it; unparking the draft cancels the schedule.',
    parameters: toolObject({ username, sessionId, message: str({ minLength: 1, maxLength: 32_000, description: 'First prompt for the new conversation.' }) }),
    outputSchema: obj({ sessionId }),
    execute: (_id, params, signal) =>
      forUser(queue, params.username, signal, async () => {
        if (!params.message.trim()) {
          throw new Error('Provide a nonblank follow-up message.');
        }
        const sessionId = await rotation.scheduleFollowUp(params.username, localSessionId(serverId, params.sessionId), params.message);
        return jsonToolResult({ sessionId: qualifyId(serverId, sessionId) });
      }),
  });
}
