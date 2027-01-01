import { isPimoteCommandEnvelope, isTaskResult } from '../../../shared/dist/index.js';
import type { WorkspaceListingService } from '../workspace-listing.js';
import type { CatalogRead, Ranked } from '../workspace-search.js';
import { compareMatches } from '../workspace-search.js';
import type { Origin, Reply } from './wire.js';

export type { CatalogRead };
export type CatalogResult = Awaited<ReturnType<typeof readCatalog>>;
type NativeResult<K extends CatalogRead['type']> = Extract<CatalogResult, { type: K }>;
export type ReadCatalog = <K extends CatalogRead['type']>(origin: Origin, query: CatalogRead & { type: K }) => Promise<NativeResult<K>>;

export function isCatalogRead(value: unknown): value is CatalogRead {
  if (value && typeof value === 'object' && 'type' in value && value.type === 'archives') {
    const command = { ...value, type: 'task_workspace' };
    return isPimoteCommandEnvelope(command) && command.type === 'task_workspace' && command.request.op === 'archives';
  }
  return (
    isPimoteCommandEnvelope(value) && (value.type === 'list_workspaces' || value.type === 'search_launcher' || (value.type === 'task_workspace' && value.request.op === 'index'))
  );
}

function matches(value: unknown): value is Array<{ row: unknown; key: unknown }> {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'object' && item !== null && 'row' in item && 'key' in item);
}

function isCatalogResult<K extends CatalogRead['type']>(value: unknown, type: K): value is NativeResult<K> {
  if (!value || typeof value !== 'object' || !('type' in value) || value.type !== type) {
    return false;
  }
  if (value.type === 'search_launcher') {
    return (
      'workspaces' in value &&
      matches(value.workspaces) &&
      'conversations' in value &&
      matches(value.conversations) &&
      (!('tasks' in value) || matches(value.tasks)) &&
      (!('archivedTasks' in value) || matches(value.archivedTasks))
    );
  }
  if (!('rows' in value) || !matches(value.rows) || !('total' in value) || typeof value.total !== 'number') {
    return false;
  }
  if (value.type === 'archives') {
    return isTaskResult('archives', { archives: { rows: value.rows.map(({ row }) => row), total: value.total } });
  }
  return value.type === 'list_workspaces'
    ? 'roots' in value && Array.isArray(value.roots) && 'managerRoot' in value && typeof value.managerRoot === 'string'
    : value.type === 'task_workspace' && 'counts' in value && 'primaries' in value && Array.isArray(value.primaries);
}

export function catalogReader(read: (origin: Origin, query: CatalogRead) => Promise<Reply>): ReadCatalog {
  return async (origin, query) => {
    const { success, data, error } = await read(origin, query);
    if (!success || !isCatalogResult(data, query.type)) {
      throw new Error(error ?? 'Invalid catalog reply');
    }
    return data;
  };
}

export async function readCatalog(
  listing: WorkspaceListingService,
  connectionId: string,
  roots: ReadonlyArray<string>,
  managerRoot: string,
  query: CatalogRead,
  viewer: string,
  visible?: (path: string) => boolean,
) {
  const result = await listing.readCatalog(connectionId, query, viewer, visible);
  return result.type === 'list_workspaces' ? { ...result, roots, managerRoot } : result;
}

type Part<T> = { origin: Origin; data: T };

/** Failed origins leave the effective result; a complete outage isn't an empty listing. */
export async function aggregate<T, R>(origins: Array<Origin>, read: (origin: Origin) => Promise<T>, combine: (parts: Array<Part<T>>) => R): Promise<Reply> {
  const replies = await Promise.allSettled(origins.map(async (origin) => ({ origin, data: await read(origin) })));
  const parts = replies.flatMap((reply) => (reply.status === 'fulfilled' ? [reply.value] : []));
  if (!parts.length) {
    const first = replies[0];
    return { success: false, error: first?.status === 'rejected' && first.reason instanceof Error ? first.reason.message : 'No workspace sources available' };
  }
  return { success: true, data: combine(parts) };
}

/** The first offset+limit candidates from each origin cover the global window.
 * Compare native, pinned keys; only the winning rows need qualified identities. */
export function merge<T, R>(
  parts: Array<Part<T>>,
  select: (data: T) => Array<Ranked<R>> | undefined,
  { offset, limit }: { offset: number; limit: number },
  project: (origin: Origin, row: R) => R,
) {
  return mergeRanked(parts, select, { offset, limit }, project).map(({ row }) => row);
}

export function mergeRanked<T, R>(
  parts: Array<Part<T>>,
  select: (data: T) => Array<Ranked<R>> | undefined,
  { offset, limit }: { offset: number; limit: number },
  project: (origin: Origin, row: R) => R,
) {
  return parts
    .flatMap(({ origin, data }) => (select(data) ?? []).map(({ key, row }) => ({ origin, key, row })))
    .sort(compareMatches)
    .slice(offset, offset + limit)
    .map(({ origin, row, key }) => ({ key, row: project(origin, row) }));
}
