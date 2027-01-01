import { createHash } from 'node:crypto';
import type { ArchiveIndexRequest, ListWorkspacesCommand, SearchLauncherCommand, TaskIndexRequest, TaskWorkspace, WorkspaceInfo } from '../../shared/dist/index.js';

export type CatalogRead =
  ListWorkspacesCommand | SearchLauncherCommand | { type: 'task_workspace'; request: TaskIndexRequest } | { type: 'archives'; request: ArchiveIndexRequest };

export interface OrderKey {
  rank: number;
  favorite: number;
  activity: number;
  name: string;
  id: string;
}

export interface Ranked<T> {
  row: T;
  key: OrderKey;
}

export function compareOrder(a: OrderKey, b: OrderKey): number {
  return b.rank - a.rank || b.favorite - a.favorite || b.activity - a.activity || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

export function compareMatches(a: { key: OrderKey }, b: { key: OrderKey }): number {
  return compareOrder(a.key, b.key);
}

export function launcherLimits({ query, limit }: Pick<SearchLauncherCommand, 'query' | 'limit'>) {
  const bounded = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(25, Math.trunc(limit))) : 10;
  const browse = limit === undefined && typeof query === 'string' && !query.trim();
  return { limit: bounded, workspaceLimit: browse ? Infinity : bounded };
}

export function normalizeWindow({ offset, limit }: { offset?: number; limit?: number }, maxSize = 200) {
  return {
    offset: typeof offset === 'number' && Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0,
    limit: typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(maxSize, Math.trunc(limit))) : 100,
  };
}

export function workspacePage<T>(ordered: ReadonlyArray<T>, pathOf: (item: T) => string, { offset, limit }: { offset: number; limit: number }, prefixToken: string) {
  let hash = createHash('sha256');
  const append = (start: number, end: number) => {
    for (let i = start; i < Math.min(end, ordered.length); i++) {
      hash.update(JSON.stringify(pathOf(ordered[i])));
    }
  };
  if (offset > 0) {
    append(0, offset);
    if (offset > ordered.length || hash.copy().digest('hex') !== prefixToken) {
      offset = 0;
      hash = createHash('sha256');
    }
  }
  const rows = ordered.slice(offset, offset + limit);
  append(offset, offset + rows.length);
  return { rows, window: { offset, prefixToken: hash.digest('hex') } };
}

export const pathRank = 1;
export const conversationRank = 2;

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
  const name = Math.max(nameRank(row.name, query), row.agent?.name ? nameRank(row.agent.name, query) : 0);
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
