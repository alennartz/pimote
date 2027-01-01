import type { ToolRegistry } from './registry.js';
import { arr, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import type { TaskRequest } from '../../../shared/dist/index.js';
import { toolObject } from '../tool-parameters.js';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import { spillRows } from './spill.js';
import { taskFields } from './task-tools.js';
import type { ManagerToolContext } from './types.js';

type TaskPort = NonNullable<ManagerToolContext['taskWorkspaces']>;
type Change = Extract<TaskRequest, { op: 'isolate' | 'ready' | 'reopen' | 'archive' | 'restore' }>;
const taskId = str({ minLength: 1, description: 'Task ID from pimote_find_tasks.' });
const name = str({ minLength: 1, description: 'Exact checkout name in this task.' });
const landed = obj({ name, commit: str({ pattern: '^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$', description: 'Full landed commit ID.' }) });
const replacement = obj({ name, ref: str({ minLength: 1, description: 'Branch name or full commit ID in the source repository.' }) });
const taskOutput = obj({ task: obj(taskFields) });

function revisions(entries: Array<[string, string]>) {
  const refs = Object.fromEntries(entries);
  if (Object.keys(refs).length !== entries.length) {
    throw new Error('Specify each checkout only once.');
  }
  return refs;
}

export function registerTaskLifecycle(pi: ToolRegistry, tasks: TaskPort): void {
  async function change(request: () => Change, signal?: AbortSignal): Promise<JsonToolResult> {
    signal?.throwIfAborted();
    try {
      const input = request();
      const { task, skipped } = await tasks.request(input);
      if (input.op === 'archive') {
        if (!skipped) {
          return errorToolResult('Archive outcomes are unavailable. Check pimote_find_tasks before retrying.');
        }
        const reasons = new Map(skipped.map(({ id, reason }) => [id, reason]));
        const results = input.ids.map((id) => (reasons.has(id) ? { id, outcome: 'skipped', reason: reasons.get(id) } : { id, outcome: 'archived' }));
        const { rows, spill, warning } = await spillRows('pimote_archive_tasks', results);
        const skippedCount = skipped.length;
        const result = jsonToolResult({ results, skippedCount }, { modelView: { results: rows, skippedCount, spill, warning } });
        return skippedCount ? { ...result, isError: true } : result;
      }
      if (!task || task.id !== input.id) {
        return errorToolResult('Updated task unavailable. Check pimote_find_tasks before retrying.');
      }
      const { rows, spill, warning } = await spillRows('pimote_task_checkouts', task.checkouts);
      return jsonToolResult({ task }, { modelView: { task: { ...task, checkouts: rows }, spill, warning } });
    } catch (error) {
      return errorToolResult(error instanceof Error ? error.message : String(error));
    }
  }

  pi.registerTool({
    name: 'pimote_isolate_task_checkout',
    label: 'Isolate task checkout',
    annotations: { destructiveHint: true },
    exposure: 'direct',
    executionMode: 'sequential',
    promptSnippet: 'Give a task its own checkout of a shared hub member.',
    description: 'Replaces the shared link with a detached worktree without copying dirty edits. Requires an idle workspace and returns the active task.',
    parameters: toolObject({ taskId, name, branch: str({ minLength: 1, description: 'Starting branch in the member repository.' }) }),
    outputSchema: taskOutput,
    execute: (_id, { taskId, name, branch }, signal) => change(() => ({ op: 'isolate', id: taskId, name, branch }), signal),
  });
  pi.registerTool({
    name: 'pimote_mark_task_ready',
    label: 'Mark task ready',
    annotations: { destructiveHint: false },
    exposure: 'direct',
    executionMode: 'sequential',
    promptSnippet: 'Flag finished work for later cleanup without removing checkouts.',
    description: 'Returns the ready task without verifying or merging commits. Archive checks each checkout tip or reported squash against its repository’s default branch.',
    parameters: toolObject({
      taskId,
      landed: opt(arr(landed, { description: 'One entry per worktree whose changes landed under a different commit; defaults to no new entries.' })),
    }),
    outputSchema: taskOutput,
    execute: (_id, { taskId, landed }, signal) => change(() => ({ op: 'ready', id: taskId, landed: revisions((landed ?? []).map(({ name, commit }) => [name, commit])) }), signal),
  });
  pi.registerTool({
    name: 'pimote_reopen_task',
    label: 'Reopen task',
    annotations: { destructiveHint: true },
    exposure: 'direct',
    executionMode: 'sequential',
    promptSnippet: 'Return a ready task to active work before archival.',
    description: 'Clears recorded landed and final commits and returns the active task. Archived tasks require restoration.',
    parameters: toolObject({ taskId }),
    outputSchema: taskOutput,
    execute: (_id, { taskId }, signal) => change(() => ({ op: 'reopen', id: taskId }), signal),
  });
  pi.registerTool({
    name: 'pimote_archive_tasks',
    label: 'Archive task workspaces',
    exposure: 'direct',
    executionMode: 'sequential',
    annotations: { destructiveHint: true },
    promptSnippet: 'Retire ready task checkouts while retaining their Conversation history.',
    description:
      'Removes dedicated worktrees including ignored files after idle, checkout identity and cleanliness checks, skipping tasks whose tips or verified squashes are missing from the default branches. Shared files and Conversation archive flags are unchanged. Returns results per distinct ID and skippedCount; skips flag an error with a reason per skipped task and do not roll back successes.',
    parameters: toolObject({
      primary: str({ minLength: 1, description: 'Canonical path of the primary repository or hub owning these tasks.' }),
      taskIds: arr(taskId, { minItems: 1, description: 'Ready tasks to archive under this primary.' }),
    }),
    outputSchema: obj({ results: arr(obj({ id: str(), outcome: oneOf(['archived', 'skipped']), reason: opt(str()) })), skippedCount: int() }),
    execute: (_id, { primary, taskIds }, signal) => change(() => ({ op: 'archive', primary, ids: [...new Set(taskIds)] }), signal),
  });
  pi.registerTool({
    name: 'pimote_restore_task',
    label: 'Restore archived task',
    annotations: { destructiveHint: false },
    exposure: 'direct',
    executionMode: 'sequential',
    promptSnippet: 'Recreate an archived task workspace at its original path.',
    description: 'Rebuilds detached worktrees and shared links and returns the active task without opening a Conversation. Unavailable saved commits require replacements.',
    parameters: toolObject({
      taskId,
      replacements: opt(arr(replacement, { description: 'One override per worktree, default each saved final commit.' })),
    }),
    outputSchema: taskOutput,
    execute: (_id, { taskId, replacements }, signal) =>
      change(() => ({ op: 'restore', id: taskId, replacements: revisions((replacements ?? []).map(({ name, ref }) => [name, ref])) }), signal),
  });
}
