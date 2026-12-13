import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { arr, bool, int, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import type { TaskRequest, TaskResult } from '../../../shared/dist/index.js';
import { raceSignal } from '../concurrency.js';
import { toolObject } from '../tool-parameters.js';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import { spillRows } from './spill.js';
import type { ManagerToolContext, SessionManagerPort } from './types.js';

type TaskPort = NonNullable<ManagerToolContext['taskWorkspaces']>;
const primary = str({ minLength: 1, description: 'Canonical path of a discovered primary repository or symlink hub.' });
const basedOn = opt(str({ description: 'Active task ID under this primary to start from its committed revisions, default repository defaults.' }));
const checkoutName = str({ minLength: 1, description: 'Exact checkout name from the choices.' });
const checkout = obj({
  name: str(),
  source: str(),
  mode: oneOf(['worktree', 'shared', 'persona']),
  checkoutId: opt(str()),
  startCommit: opt(str()),
  startBranch: opt(str()),
  finalCommit: opt(str()),
  landedCommit: opt(str()),
});
const taskFields = {
  id: str(),
  primary: str(),
  path: str(),
  name: str(),
  state: oneOf(['active', 'ready', 'archived']),
  createdAt: int(),
  basedOn: opt(str()),
  checkouts: arr(checkout),
};
const taskSession = obj({ id: str(), name: str(), updatedAt: int(), archived: bool() });
const choice = obj({
  name: str(),
  source: str(),
  persona: bool(),
  branches: arr(str()),
  defaultBranch: str(),
  inherited: str(),
  sharing: arr(str()),
});
const override = union([
  obj({ name: checkoutName, mode: oneOf(['shared']) }),
  obj({ name: checkoutName, mode: oneOf(['worktree']), branch: str({ minLength: 1, description: 'Branch from this checkout’s choices.' }) }),
]);

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readTasks(tasks: TaskPort, request: Extract<TaskRequest, { op: 'list' | 'choices' }>, signal?: AbortSignal): Promise<JsonToolResult> {
  signal?.throwIfAborted();
  try {
    const pending = tasks.request(request);
    const response = signal ? await raceSignal(pending, signal) : await pending;
    const list = request.op === 'list';
    const result: TaskResult = list
      ? {
          tasks: response.tasks?.map((task) => ({ ...task, sessions: task.sessions.map(({ id, name, updatedAt, archived }) => ({ id, name, updatedAt, archived })) })),
        }
      : response;
    const rows: ReadonlyArray<unknown> | undefined = list ? result.tasks : result.choices;
    if (!rows) {
      return errorToolResult('The requested task information was unavailable.');
    }
    const view = await spillRows(list ? 'pimote_find_tasks' : 'pimote_task_choices', rows, signal);
    return jsonToolResult(result, {
      modelView: { [list ? 'tasks' : 'choices']: view.rows, spill: view.spill, warning: view.warning },
      details: { totalRows: rows.length, inlineRows: view.rows.length, spill: view.spill, warning: view.warning },
    });
  } catch (error) {
    signal?.throwIfAborted();
    return errorToolResult(failure(error));
  }
}

export function registerManagerTaskTools(pi: ExtensionAPI, tasks: TaskPort, sessions: Pick<SessionManagerPort, 'openSession'>): void {
  pi.registerTool({
    name: 'pimote_find_tasks',
    label: 'Find task workspaces',
    exposure: 'direct',
    promptSnippet: 'Find active and archived task workspaces for a primary workspace.',
    promptGuidelines: ['For a new conversation in an existing task, use pimote_start_session with its active task path.'],
    description: 'Returns tasks with checkout revisions, state and sessions, newest first. Archived tasks retain their session history but cannot be opened until restored.',
    parameters: toolObject({ primary }),
    annotations: { readOnlyHint: true },
    outputSchema: obj({ tasks: arr(obj({ ...taskFields, sessions: arr(taskSession) })) }),
    execute: (_id, params, signal) => readTasks(tasks, { op: 'list', primary: params.primary }, signal),
  });
  pi.registerTool({
    name: 'pimote_task_choices',
    label: 'Inspect task starting points',
    exposure: 'direct',
    promptSnippet: 'Inspect starting revisions and sharing before creating a task workspace.',
    description: 'Returns choices for the root and each member: names, branches, inherited starting revisions, persona flags and sharing activity.',
    parameters: toolObject({ primary, basedOn, rootBranch: opt(str({ description: 'Root branch to preview hub membership from, default inherited revision.' })) }),
    annotations: { readOnlyHint: true },
    outputSchema: obj({ choices: arr(choice) }),
    execute: (_id, params, signal) =>
      readTasks(tasks, { op: 'choices', primary: params.primary, basedOn: params.basedOn?.trim() || undefined, rootBranch: params.rootBranch?.trim() || undefined }, signal),
  });
  pi.registerTool({
    name: 'pimote_create_task',
    label: 'Create task workspace',
    exposure: 'direct',
    executionMode: 'sequential',
    promptSnippet: 'Create a separate task workspace and start a fresh conversation.',
    promptGuidelines: ['Before choosing branch or sharing overrides, inspect pimote_task_choices.'],
    description:
      'Creates detached checkouts without copying dirty edits. Returns task, sessionId and firstMessageSent; if opening fails the task remains available and the result includes task and error.',
    parameters: toolObject({
      primary,
      basedOn,
      name: str({ minLength: 1, maxLength: 160, description: 'Display name for the task.' }),
      overrides: opt(arr(override, { description: 'One choice per changed checkout, default isolated code and shared personas; only hub members may be shared.' })),
      firstMessage: opt(str({ description: 'Initial user message dispatched in the background, default no message.' })),
    }),
    outputSchema: obj({ task: obj(taskFields), sessionId: opt(str()), firstMessageSent: opt(bool()), error: opt(str()) }),
    execute: async (_id, params, signal): Promise<JsonToolResult> => {
      signal?.throwIfAborted();
      const { primary, name, basedOn, overrides, firstMessage } = params;
      try {
        const { task } = await tasks.request({ op: 'create', primary, name, basedOn: basedOn?.trim() || undefined, overrides: overrides ?? [] });
        if (!task || task.primary !== primary || tasks.primaryFor(task.path) !== primary) {
          return errorToolResult('The created task is unavailable.');
        }
        const message = firstMessage?.trim() || undefined;
        try {
          const sessionId = await sessions.openSession(task.path, message);
          return jsonToolResult({ task, sessionId, firstMessageSent: message !== undefined });
        } catch (error) {
          return { ...jsonToolResult({ task, error: `Task created, but session opening failed: ${failure(error)}` }), isError: true };
        }
      } catch (error) {
        return errorToolResult(failure(error));
      }
    },
  });
}
