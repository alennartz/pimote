import type { TaskIndex, TaskIndexRequest } from '@pimote/shared';
import { taskWorkspace } from '#lib/task-workspaces.js';

export const previewLength = 6;

export async function readTaskIndex(request: TaskIndexRequest, all: boolean, signal: AbortSignal): Promise<TaskIndex> {
  const limit = all ? 200 : 30;
  const { index } = await taskWorkspace({ ...request, limit });
  if (!index) {
    throw new Error('Task index unavailable.');
  }
  if (!all) {
    return index;
  }

  const rows = new Map(index.rows.map((row) => [row.id, row]));
  for (let offset = index.rows.length; offset < index.total && !signal.aborted;) {
    const page = await taskWorkspace({ ...request, offset, limit });
    if (!page.index?.rows.length) {
      break;
    }
    for (const row of page.index.rows) {
      rows.set(row.id, row);
    }
    offset += page.index.rows.length;
  }
  return { ...index, rows: [...rows.values()] };
}

// Live updates to the same list should not move the row being read.
export function keepTaskOrder(index: TaskIndex, previous?: TaskIndex): TaskIndex {
  if (!previous) {
    return index;
  }
  const order = new Map(previous.rows.map((row, i) => [row.id, i]));
  const rows = [...index.rows].sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size));
  return { ...index, rows };
}
