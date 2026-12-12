import { isTaskResult } from '@pimote/shared';
import type { TaskRequest, TaskResult } from '@pimote/shared';
import { connection } from './stores/connection.svelte.js';

export async function taskWorkspace(request: TaskRequest): Promise<TaskResult> {
  const response = await connection.send({ type: 'task_workspace', request });
  if (!response.success) {
    throw new Error(response.error ?? 'Task workspace request failed');
  }
  if (!isTaskResult(request.op, response.data)) {
    throw new Error('Invalid task workspace response');
  }
  return response.data;
}
