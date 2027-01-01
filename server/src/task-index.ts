import type { TaskIndex, TaskIndexRequest, TaskConversation, TaskWorkspace, WorkspaceInfo } from '../../shared/dist/index.js';
import type { ConversationSummary } from './conversation-summaries.js';
import { isTaskPrimary } from './task-workspaces.js';
import type { UserProfiles } from './user-profiles.js';
import { compareMatches, conversationRank, taskRank } from './workspace-search.js';
import type { ConversationMetadata } from './workspace-listing.js';

export type TaskConversationSummary = Pick<ConversationSummary, 'id' | 'name' | 'firstMessage' | 'modified' | 'messageCount'> &
  Pick<TaskConversation, 'harnessId' | 'harnessLabel' | 'features'>;

export function taskConversation(record: TaskConversationSummary, archived: boolean): TaskConversation {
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
  metadata: ReadonlyMap<string, ConversationMetadata>,
  open: ReturnType<UserProfiles['openConversations']> | undefined,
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
    const conversations = query ? meta?.conversations.filter((conversation) => (includeArchived || !conversation.archived) && conversation.text.includes(query)) : undefined;
    const rank = Math.max(taskRank(task, owner, query), conversations?.length ? conversationRank : 0);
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
      matches.push({ task, conversations, key: { rank, activity, favorite: 0, name: '', id: task.id } });
    }
  }
  matches.sort(compareMatches);
  const rows = matches.slice(window.offset, window.offset + window.limit).map(({ task, conversations, key }) => {
    const base = task.basedOn ? byId.get(task.basedOn) : undefined;
    const matchedConversations = conversations?.map(({ summary, archived }) => ({ ...taskConversation(summary, archived), openUsers: open?.users(task.path, summary.id) ?? [] }));
    return {
      key,
      row: {
        ...task,
        lastActivity: key.activity,
        ...(open?.summary(task.path) ?? { openConversationCount: 0, openUsers: [] }),
        ...(base?.primary === task.primary && { basedOnName: base.name }),
        ...(matchedConversations?.length && { matchedConversations, matchedConversationIds: matchedConversations.map((conversation) => conversation.id) }),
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
