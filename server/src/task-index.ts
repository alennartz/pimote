import type { TaskIndex, TaskIndexRequest, TaskSession, TaskWorkspace, WorkspaceInfo } from '../../shared/dist/index.js';
import type { SessionSummary } from './session-summaries.js';
import { isTaskPrimary } from './task-workspaces.js';
import type { UserProfiles } from './user-profiles.js';
import { compareMatches, sessionRank, taskRank } from './workspace-search.js';
import type { SessionMetadata } from './workspace-listing.js';

export type TaskSessionSummary = Pick<SessionSummary, 'id' | 'name' | 'firstMessage' | 'modified' | 'messageCount'> & Pick<TaskSession, 'harnessId' | 'harnessLabel' | 'features'>;

export function taskSession(record: TaskSessionSummary, archived: boolean): TaskSession {
  return {
    id: record.id,
    ...(record.harnessId && { harnessId: record.harnessId, harnessLabel: record.harnessLabel }),
    ...(record.features && { features: record.features }),
    name: record.name || record.firstMessage.slice(0, 120) || 'Untitled conversation',
    firstMessage: record.firstMessage,
    messageCount: record.messageCount,
    updatedAt: record.modified.getTime(),
    archived,
  };
}

function inTab(task: TaskWorkspace, request: TaskIndexRequest): boolean {
  switch (request.tab) {
    case 'active':
      return task.state !== 'archived';
    case 'all':
      return task.state !== 'archived' || request.includeArchived === true;
    default:
      return task.state === request.tab;
  }
}

export function buildTaskIndex(...args: Parameters<typeof rankTaskIndex>): TaskIndex {
  const result = rankTaskIndex(...args);
  return { ...result, rows: result.rows.map(({ row }) => row) };
}

export function rankTaskIndex(
  request: TaskIndexRequest,
  window: { offset: number; limit: number },
  workspaces: ReadonlyArray<WorkspaceInfo>,
  tasks: ReadonlyArray<TaskWorkspace>,
  metadata: ReadonlyMap<string, SessionMetadata>,
  open: ReturnType<UserProfiles['openSessions']> | undefined,
) {
  const query = request.query?.trim().toLowerCase() ?? '';
  const eligible = workspaces.filter((row) => isTaskPrimary(row) && (!row.archived || request.includeArchived));
  const primaries = new Map(eligible.map((row) => [row.path, row]));
  const matchedPrimaries = new Set<string>();
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const counts = { active: 0, ready: 0, archived: 0 };
  const matches = [];
  for (const task of tasks) {
    const owner = primaries.get(task.primary);
    if (!owner) {
      continue;
    }
    const meta = metadata.get(task.path);
    const includeArchived = request.includeArchived || task.state === 'archived';
    const sessions = query ? meta?.sessions.filter((session) => (includeArchived || !session.archived) && session.text.includes(query)) : undefined;
    const rank = Math.max(taskRank(task, owner, query), sessions?.length ? sessionRank : 0);
    if (!rank) {
      continue;
    }
    matchedPrimaries.add(task.primary);
    if (request.primary && task.primary !== request.primary) {
      continue;
    }
    counts[task.state]++;
    if (task.state === 'ready') {
      counts.active++;
    }
    if (inTab(task, request)) {
      const activity = Math.max(task.createdAt, meta?.lastActivity ?? 0);
      matches.push({ task, sessions, key: { rank, activity, favorite: 0, name: '', id: task.id } });
    }
  }
  matches.sort(compareMatches);
  const rows = matches.slice(window.offset, window.offset + window.limit).map(({ task, sessions, key }) => {
    const base = task.basedOn ? byId.get(task.basedOn) : undefined;
    const matchedSessions = sessions?.map(({ summary, archived }) => ({ ...taskSession(summary, archived), openUsers: open?.users(task.path, summary.id) ?? [] }));
    return {
      key,
      row: {
        ...task,
        lastActivity: key.activity,
        ...(open?.summary(task.path) ?? { openSessionCount: 0, openUsers: [] }),
        ...(base?.primary === task.primary && { basedOnName: base.name }),
        ...(matchedSessions?.length && { matchedSessions, matchedSessionIds: matchedSessions.map((session) => session.id) }),
      },
    };
  });
  return {
    rows,
    counts,
    total: matches.length,
    primaries: eligible
      .flatMap(({ path, name }) => (!query || matchedPrimaries.has(path) ? [{ path, name }] : []))
      .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)),
  };
}
