import type { ArchiveConversation, ArchiveIndexRequest, ArchiveRow, TaskWorkspace, WorkspaceInfo } from '../../shared/dist/index.js';
import { taskConversation } from './task-index.js';
import { isTaskPrimary } from './task-workspaces.js';
import type { ConversationMetadata, WorkspaceListingDeps } from './workspace-listing.js';
import { compareMatches, taskRank, workspaceRank } from './workspace-search.js';
import type { Ranked } from './workspace-search.js';

type Entry = ConversationMetadata['conversations'][number];

function archivedConversation(entry: Entry, cwd: string, fallback: number): ArchiveConversation {
  return { ...taskConversation(entry.summary, true), cwd, archivedAt: entry.archivedAt ?? fallback };
}

export function rankArchives(
  request: ArchiveIndexRequest,
  window: { offset: number; limit: number },
  viewer: string,
  workspaces: ReadonlyArray<WorkspaceInfo>,
  tasks: ReadonlyArray<TaskWorkspace>,
  metadata: ReadonlyMap<string, ConversationMetadata>,
  { contributed, startedTask }: Pick<WorkspaceListingDeps, 'contributed' | 'startedTask'>,
  visible?: (path: string) => boolean,
) {
  const query = request.query?.trim().toLowerCase() ?? '';
  const all = request.scope === 'all';
  const mine = (entry: Entry) => entry.archivedBy === viewer || contributed?.(viewer, entry.summary.id) || entry.contributors?.includes(viewer);
  const matches = (entry: Entry) => entry.text.includes(query);
  // Only materialize and sort nested conversations for tasks on the requested page.
  const matchesByTime: Array<Ranked<() => ArchiveRow>> = [];
  function add(id: string, activity: number, row: () => ArchiveRow) {
    matchesByTime.push({ row, key: { rank: 1, favorite: 0, activity, name: '', id } });
  }

  function collect(owner: WorkspaceInfo, task?: TaskWorkspace) {
    const cwd = task?.path ?? owner.path;
    const entries = metadata.get(cwd)?.conversations ?? [];
    const context = { primary: owner.path, primaryName: owner.name };
    const contextMatch = workspaceRank(owner, query) || (task && (taskRank(task, owner, query) || task.goal?.toLowerCase().includes(query)));
    if (task?.state === 'archived') {
      if ((!all && task.archivedBy !== viewer && !startedTask?.(viewer, task.id) && !entries.some(mine)) || (!contextMatch && !entries.some(matches))) {
        return;
      }
      // Older task records have no retirement stamp. Their children may have been archived separately.
      const archivedAt = task.archivedAt ?? entries.reduce((last, entry) => Math.max(last, entry.archivedAt ?? entry.summary.modified.getTime()), task.createdAt);
      add(task.id, archivedAt, () => {
        const conversations = entries.map((entry) => archivedConversation(entry, cwd, archivedAt));
        conversations.sort((a, b) => b.archivedAt - a.archivedAt || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
        return { ...context, kind: 'task', task, archivedAt, conversations };
      });
      return;
    }
    for (const entry of entries) {
      if (entry.archived && (all || mine(entry)) && (contextMatch || matches(entry))) {
        const archivedAt = entry.archivedAt ?? entry.summary.modified.getTime();
        add(entry.summary.id, archivedAt, () => ({
          ...context,
          kind: 'conversation',
          ...(task && { task }),
          conversation: archivedConversation(entry, cwd, archivedAt),
          archivedAt,
        }));
      }
    }
  }

  const primaries = new Map<string, WorkspaceInfo>();
  for (const owner of workspaces) {
    if (owner.nature === 'agent' || owner.missing || (visible && !visible(owner.path))) {
      continue;
    }
    collect(owner);
    if (isTaskPrimary(owner)) {
      primaries.set(owner.path, owner);
    }
  }
  for (const task of tasks) {
    const owner = primaries.get(task.primary);
    if (owner && (!visible || visible(task.path))) {
      collect(owner, task);
    }
  }
  matchesByTime.sort(compareMatches);
  const rows = matchesByTime.slice(window.offset, window.offset + window.limit).map(({ row, key }) => ({ row: row(), key }));
  return { rows, total: matchesByTime.length };
}
