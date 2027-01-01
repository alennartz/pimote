import type { LauncherContextRow, LauncherConversationHit, SearchLauncherResponseData, TaskWorkspace, WorkspaceInfo } from '../../shared/dist/index.js';
import type { ConversationMetadata } from './workspace-listing.js';
import { compareMatches, nameRank } from './workspace-search.js';
import type { OrderKey, Ranked } from './workspace-search.js';

export type RankedLauncher = {
  [K in keyof Omit<SearchLauncherResponseData, 'workspaceOrder'>]: Array<Ranked<NonNullable<SearchLauncherResponseData[K]>[number]>>;
};

/** Each category's top N contains every possible winner of the combined top N. */
export function launcherResponse({ workspaces, tasks, conversations, archivedTasks }: RankedLauncher): SearchLauncherResponseData {
  return {
    workspaceOrder: [...workspaces, ...(tasks ?? [])].sort(compareMatches).map(({ row }) => row.path),
    workspaces: workspaces.map(({ row }) => row),
    tasks: tasks?.map(({ row }) => row),
    conversations: conversations.map(({ row }) => row),
    ...(archivedTasks && { archivedTasks: archivedTasks.map(({ row }) => row) }),
  };
}

const HALF_LIFE_MS = 6 * 60 * 60 * 1000;

function decay(since: number, now: number): number {
  return 2 ** (-Math.max(0, now - since) / HALF_LIFE_MS);
}

export function launcherConversationWeight(modified: number, archived: boolean, now: number): number {
  return (archived ? 0.5 : 1) * decay(modified, now);
}

export function launcherActivityWeight(metadata: ConversationMetadata | undefined, now: number): number {
  if (!metadata) {
    return 0;
  }
  // Exponential decay applies equally to the sum and to each individual conversation.
  const { weight, measuredAt } = metadata.launcherActivity;
  return weight * decay(measuredAt, now);
}

function activityScore(metadata: ConversationMetadata | undefined, now: number): number {
  const total = launcherActivityWeight(metadata, now);
  return (75 * total) / (1 + total);
}

// A done favorite with maximum activity can reach 181.
const priority = { current: 200, parent: 190, done: 90, waiting: 60, draft: 36, working: 24, active: 20, parked: 10 };

export function launcherRanking(context: ReadonlyArray<LauncherContextRow>, tasks: ReadonlyArray<TaskWorkspace>, now: number) {
  const current = context.find((row) => row.phase === 'current')?.workspacePath;
  const parent = tasks.find((task) => task.path === current)?.primary;
  const byConversation = new Map(context.map((row) => [row.conversationId, row]));
  const byPath = new Map<string, number>();
  for (const { workspacePath, phase } of context) {
    byPath.set(workspacePath, Math.max(byPath.get(workspacePath) ?? -Infinity, priority[phase]));
  }

  function workspace(row: WorkspaceInfo | TaskWorkspace, metadata: ConversationMetadata | undefined): OrderKey {
    const task = 'primary' in row;
    const activity = Math.max(metadata?.lastActivity ?? 0, task ? row.createdAt : 0);
    const favorite = Number(!task && row.favorite);
    const key = { activity, favorite, name: row.name, id: row.path };
    if (row.path === current) {
      return { ...key, rank: priority.current };
    }
    if (row.path === parent) {
      return { ...key, rank: priority.parent };
    }

    const sibling = task && row.primary === (parent ?? current);
    const unavailable = !task && (row.archived || row.missing);
    const rank = (byPath.get(row.path) ?? 0) + activityScore(metadata, now) + favorite * 16 + Number(sibling) * 12 - Number(unavailable) * 150;
    return { ...key, rank };
  }

  function conversation(hit: LauncherConversationHit): Ranked<LauncherConversationHit> {
    const entry = byConversation.get(hit.conversationId);
    const phase = entry?.phase;
    const key = { activity: hit.modified, favorite: 0, name: '', id: hit.conversationId };
    if (hit.archived || hit.taskArchived) {
      return { row: hit, key: { ...key, rank: -2 } };
    }
    const row = phase ? { ...hit, phase } : hit;
    if (entry && (phase === 'waiting' || phase === 'done' || phase === 'draft')) {
      return { row, key: { ...key, rank: priority[phase], activity: -entry.since } };
    }
    const rank = phase === 'working' || phase === 'active' || phase === 'parked' ? priority[phase] : Number(hit.workspacePath === current);
    return { row, key: { ...key, rank } };
  }

  return { workspace, conversation };
}

/** A task matching only through its owner follows direct matches of the same strength. */
export function launcherTaskRank(task: TaskWorkspace, query: string, rank: number): number {
  return rank > 1 && nameRank(task.name, query) < rank ? rank - 0.5 : rank;
}
