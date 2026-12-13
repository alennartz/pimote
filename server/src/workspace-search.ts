import type { TaskWorkspace, WorkspaceInfo } from '../../shared/dist/index.js';

export const pathRank = 1;
export const sessionRank = 2;

export function nameRank(name: string, query: string): number {
  const lower = name.toLowerCase();
  if (lower === query) {
    return 6;
  }
  if (lower.startsWith(query)) {
    return 5;
  }
  return lower.includes(query) ? 4 : 0;
}

export function workspaceRank(row: WorkspaceInfo, query: string): number {
  if (!query) {
    return 1;
  }
  const name = Math.max(nameRank(row.name, query), row.persona?.name ? nameRank(row.persona.name, query) : 0);
  if (name) {
    return name;
  }
  if (row.tags.some((tag) => tag.toLowerCase().includes(query))) {
    return 3;
  }
  return row.path.toLowerCase().includes(query) ? pathRank : 0;
}

export function taskRank(task: TaskWorkspace, primary: WorkspaceInfo | undefined, query: string): number {
  if (!query) {
    return 1;
  }
  const name = Math.max(nameRank(task.name, query), primary ? nameRank(primary.name, query) : 0);
  // An incidental match on the scan root or the server's task storage
  // directory should not pull in every task and all of its conversations.
  if (name || !query.includes('/')) {
    return name;
  }
  return task.primary.toLowerCase().includes(query) || task.path.toLowerCase().includes(query) ? pathRank : 0;
}
