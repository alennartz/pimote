import type { ToolRegistry } from './registry.js';
import { arr, bool, int, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import type { TaskRequest } from '../../../shared/dist/index.js';
import { MAX_TASK_GOAL_LENGTH } from '../../../shared/dist/index.js';
import { omitBlank } from './arguments.js';
import { raceSignal } from '../concurrency.js';
import { requestQueueTask, startQueueConversation } from '../federation/queue-workspaces.js';
import { localConversationId, originOf, qualifyId } from '../federation/identity.js';
import { toolObject } from '../tool-parameters.js';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import { rowResult } from './row-result.js';
import { spillRows } from './spill.js';
import type { ManagerToolContext, ConversationManagerPort } from './types.js';

type TaskPort = NonNullable<ManagerToolContext['taskWorkspaces']>;
const primary = str({ minLength: 1, description: 'Canonical path of a discovered primary repository or symlink hub.' });
const basedOn = opt(str({ description: 'Active task ID under this primary to inherit committed revisions from, default the repositories’ starting revisions.' }));
const checkoutName = str({ minLength: 1, description: 'Exact checkout name from the choices.' });
const checkout = obj({
  name: str(),
  source: str(),
  mode: oneOf(['worktree', 'shared', 'agent']),
  checkoutId: opt(str()),
  startCommit: opt(str()),
  startBranch: opt(str()),
  finalCommit: opt(str()),
  landedCommit: opt(str()),
});
export const taskFields = {
  id: str(),
  primary: str(),
  path: str(),
  name: str(),
  goal: opt(str()),
  goalUpdatedAt: opt(int()),
  state: oneOf(['active', 'ready', 'archived']),
  createdAt: int(),
  basedOn: opt(str()),
  checkouts: arr(checkout),
};
const conversationFields = { id: str(), name: str(), updatedAt: int(), archived: bool(), harnessId: opt(str()), harnessLabel: opt(str()) };
const indexedTask = obj({
  ...taskFields,
  basedOnName: opt(str()),
  lastActivity: int(),
  openConversationCount: int(),
  openUsers: arr(str()),
  matchedConversationIds: opt(arr(str())),
  matchedConversations: opt(arr(obj({ ...conversationFields, features: opt(arr(str())), openUsers: opt(arr(str())), messageCount: opt(int()), firstMessage: opt(str()) }))),
});
const choice = obj({
  name: str(),
  source: str(),
  agent: bool(),
  branches: arr(str()),
  defaultBranch: str(),
  inherited: str(),
  sharing: arr(str()),
});
const override = union([
  obj({ name: checkoutName, mode: oneOf(['shared'], { description: 'Use the existing member checkout.' }) }),
  obj({
    name: checkoutName,
    mode: oneOf(['worktree'], { description: 'Create a detached checkout.' }),
    branch: str({ minLength: 1, description: 'Branch from this checkout’s choices.' }),
  }),
]);
const searchParameters = toolObject({
  query: opt(str({ description: 'Case-insensitive substring of task or primary name, Conversation title or first message, or path if it contains a slash; default no filter.' })),
  primary: opt(str({ description: 'Exact primary path, default all eligible primaries.' })),
  tab: opt(oneOf(['active', 'ready', 'archived', 'all'], { description: 'Task state filter, default all; active includes ready.' })),
  includeArchived: opt(
    bool({
      description: 'Include archived primaries, archived Conversations and archived tasks under all, default false; archived tasks always include their archived Conversations.',
    }),
  ),
  offset: opt(int({ minimum: 0, description: 'Zero-based result offset, default 0.' })),
  limit: opt(int({ minimum: 1, maximum: 200, description: 'Maximum tasks per page, default 25.' })),
});

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readTasks<T>(signal: AbortSignal | undefined, load: () => Promise<T>, render: (data: T) => Promise<JsonToolResult>): Promise<JsonToolResult> {
  signal?.throwIfAborted();
  try {
    const pending = load();
    return await render(signal ? await raceSignal(pending, signal) : await pending);
  } catch (error) {
    signal?.throwIfAborted();
    return errorToolResult(failure(error));
  }
}

function previewText(text: string): string {
  let prefix = '';
  for (const character of text) {
    prefix += character;
    if (prefix.length >= 1024) {
      break;
    }
  }
  return `${prefix}…`;
}

export function registerManagerTaskTools(
  pi: ToolRegistry,
  tasks: TaskPort,
  conversations: Pick<ConversationManagerPort, 'openConversation'>,
  taskIndex?: ManagerToolContext['taskIndex'],
  serverId = '',
  queue?: ManagerToolContext['queue'],
): void {
  const requestTask = (request: Extract<TaskRequest, { op: 'choices' | 'create' }>) =>
    queue && originOf(request.primary) ? requestQueueTask(queue.peers, request) : tasks.request(request);
  if (taskIndex) {
    pi.registerTool({
      name: 'pimote_search_tasks',
      label: 'Search task workspaces',
      exposure: 'direct',
      promptSnippet: 'Find tasks across primary workspaces by name, state or Conversation.',
      description:
        'Returns rows ranked by match then recent activity, with open users and matching Conversations. Counts precede tab selection, total follows it, and truncated indicates another page at nextOffset. Oversized pages include a JSONL spill or warning.',
      parameters: searchParameters,
      prepareArguments: omitBlank('tab', 'primary', 'query'),
      annotations: { readOnlyHint: true },
      outputSchema: obj({
        rows: arr(indexedTask),
        counts: obj({ active: int(), ready: int(), archived: int() }),
        total: int(),
        truncated: bool(),
        nextOffset: opt(int()),
        message: opt(str()),
      }),
      execute: (_id, params, signal) => {
        const offset = Math.max(0, params.offset ?? 0);
        const limit = Math.max(1, Math.min(200, params.limit ?? 25));
        return readTasks(
          signal,
          () =>
            taskIndex({
              op: 'index',
              tab: params.tab ?? 'all',
              query: params.query?.trim() || undefined,
              primary: params.primary || undefined,
              includeArchived: params.includeArchived ?? false,
              offset,
              limit,
            }),
          ({ rows, counts, total }) => {
            const end = offset + rows.length;
            const matches = rows.map((row) => ({
              ...row,
              matchedConversationIds: row.matchedConversationIds?.map((id) => qualifyId(serverId, id)),
              matchedConversations: row.matchedConversations?.map((conversation) => ({ ...conversation, id: qualifyId(serverId, conversation.id) })),
            }));
            return rowResult('pimote_search_tasks', 'rows', matches, signal, {
              counts,
              total,
              truncated: end < total,
              nextOffset: end < total ? end : undefined,
              message: offset > 0 && offset >= total ? 'Offset is past the last matching task.' : undefined,
            });
          },
        );
      },
    });
  }
  pi.registerTool({
    name: 'pimote_find_tasks',
    label: 'Find task workspaces',
    exposure: 'direct',
    promptSnippet: 'List tasks and their Conversations under one primary workspace.',
    promptGuidelines: ['For a new Conversation in an existing task, get its path from pimote_find_tasks and use pimote_start_conversation.'],
    description:
      'Returns tasks with goals, checkout revisions, state and Conversations, newest task first, with a JSONL spill or warning for oversized lists. Archived tasks retain their Conversation history but cannot be opened until restored.',
    parameters: toolObject({ primary, taskId: opt(str({ description: 'Exact task ID, default all tasks under the primary.' })) }),
    annotations: { readOnlyHint: true },
    outputSchema: obj({ tasks: arr(obj({ ...taskFields, conversations: arr(obj(conversationFields)) })) }),
    execute: (_id, params, signal) =>
      readTasks(
        signal,
        () => tasks.request({ op: 'list', primary: params.primary, id: params.taskId?.trim() || undefined }),
        (response) =>
          rowResult(
            'pimote_find_tasks',
            'tasks',
            response.tasks?.map((task) => ({
              ...task,
              conversations: task.conversations.map(({ id, name, updatedAt, archived, harnessId, harnessLabel }) => ({
                id: qualifyId(serverId, id),
                name,
                updatedAt,
                archived,
                harnessId,
                harnessLabel,
              })),
            })),
            signal,
          ),
      ),
  });
  pi.registerTool({
    name: 'pimote_task_transcript',
    label: 'Preview task transcript',
    exposure: 'direct',
    promptSnippet: 'Read a task Conversation without opening or restoring it.',
    promptGuidelines: ['For task and Conversation IDs to use with pimote_task_transcript, check pimote_find_tasks.'],
    description:
      'Returns transcript with user and assistant text in branch order after verifying task membership. Oversized previews include a JSONL spill or warning; the reader rejects files over 64 MiB or 100,000 lines and transcripts over 8 MiB of text.',
    parameters: toolObject({
      taskId: str({ minLength: 1, description: 'Task ID, including archived tasks.' }),
      conversationId: str({ minLength: 1, description: 'ID of a Conversation belonging to the task.' }),
    }),
    annotations: { readOnlyHint: true },
    outputSchema: obj({ transcript: arr(obj({ role: oneOf(['user', 'assistant']), text: str() })) }),
    execute: (_id, params, signal) =>
      readTasks(
        signal,
        () => tasks.request({ op: 'transcript', id: params.taskId, conversationId: localConversationId(serverId, params.conversationId) }),
        ({ transcript }) => rowResult('pimote_task_transcript', 'transcript', transcript, signal, {}, ({ role, text }) => ({ role, text: previewText(text) })),
      ),
  });
  pi.registerTool({
    name: 'pimote_task_choices',
    label: 'Inspect task starting points',
    exposure: 'direct',
    promptSnippet: 'Inspect starting revisions and sharing before creating a task workspace.',
    description:
      'Returns choices for the root and each member: names, branches, inherited starting revisions, Agent flags and sharing activity. Oversized results include a JSONL spill or warning.',
    parameters: toolObject({ primary, basedOn, rootBranch: opt(str({ description: 'Root branch to preview hub membership from, default inherited revision.' })) }),
    annotations: { readOnlyHint: true },
    outputSchema: obj({ choices: arr(choice) }),
    execute: (_id, params, signal) =>
      readTasks(
        signal,
        () => requestTask({ op: 'choices', primary: params.primary, basedOn: params.basedOn?.trim() || undefined, rootBranch: params.rootBranch?.trim() || undefined }),
        (result) => rowResult('pimote_task_choices', 'choices', result.choices, signal),
      ),
  });
  pi.registerTool({
    name: 'pimote_create_task',
    label: 'Create task workspace',
    annotations: { destructiveHint: false },
    exposure: 'direct',
    executionMode: 'sequential',
    promptSnippet: 'Create a separate task workspace and start a fresh Conversation.',
    promptGuidelines: ['Before choosing overrides in pimote_create_task, inspect pimote_task_choices.'],
    description:
      'Creates detached checkouts without copying dirty edits. Returns task, conversationId and firstMessageSent; if opening fails the task remains available and the result includes task and error.',
    parameters: toolObject({
      primary,
      basedOn,
      name: str({ minLength: 1, maxLength: 160, description: 'Display name for the task.' }),
      goal: opt(str({ maxLength: MAX_TASK_GOAL_LENGTH, description: 'Desired outcome shared across all Conversations in the task, default no goal.' })),
      overrides: opt(arr(override, { description: 'One choice per changed checkout; code is isolated by default, hub members may be shared, and Agents are always shared.' })),
      firstMessage: opt(str({ description: 'Initial user message dispatched in the background, default no message.' })),
      harnessId: opt(str({ description: 'Registered harness ID from pimote_find_conversations. Omit or leave blank to use the Pimote default model and effort.' })),
    }),
    prepareArguments: omitBlank('goal'),
    outputSchema: obj({ task: obj(taskFields), conversationId: opt(str()), firstMessageSent: opt(bool()), error: opt(str()) }),
    execute: async (_id, params, signal): Promise<JsonToolResult> => {
      signal?.throwIfAborted();
      const { primary, name, goal, basedOn, overrides, firstMessage } = params;
      try {
        const remote = queue && originOf(primary);
        const { task } = await requestTask({ op: 'create', primary, name, goal, basedOn: basedOn?.trim() || undefined, overrides: overrides ?? [] });
        if (!task || task.primary !== primary || (remote ? originOf(task.path) !== remote : tasks.primaryFor(task.path) !== primary)) {
          return errorToolResult('The created task is unavailable.');
        }
        signal?.throwIfAborted();
        const message = firstMessage?.trim() || undefined;
        const view = await spillRows('pimote_create_task', task.checkouts, signal);
        signal?.throwIfAborted();
        const modelTask = { ...task, checkouts: view.rows };
        try {
          const harnessId = params.harnessId?.trim() || undefined;
          const conversationId = remote
            ? await startQueueConversation(queue.peers, task.path, message, harnessId)
            : qualifyId(serverId, harnessId ? await conversations.openConversation(task.path, message, harnessId) : await conversations.openConversation(task.path, message));
          const opened = { conversationId, firstMessageSent: message !== undefined };
          return jsonToolResult({ task, ...opened }, { modelView: { task: modelTask, ...opened, spill: view.spill, warning: view.warning } });
        } catch (error) {
          const reason = `Task created, but conversation opening failed: ${failure(error)}`;
          return { ...jsonToolResult({ task, error: reason }, { modelView: { task: modelTask, error: reason, spill: view.spill, warning: view.warning } }), isError: true };
        }
      } catch (error) {
        signal?.throwIfAborted();
        return errorToolResult(failure(error));
      }
    },
  });
}
