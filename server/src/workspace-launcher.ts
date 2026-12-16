import type { LauncherContextRow, LauncherSessionHit, SearchLauncherResponseData, TaskWorkspace, WorkspaceInfo } from '../../shared/dist/index.js';
import type { SessionMetadata } from './workspace-listing.js';
import { compareMatches, nameRank } from './workspace-search.js';
import type { OrderKey, Ranked } from './workspace-search.js';

export type RankedLauncher = {
  [K in keyof Omit<SearchLauncherResponseData, 'workspaceOrder'>]: Array<Ranked<NonNullable<SearchLauncherResponseData[K]>[number]>>;
};

/** Each category's top N contains every possible winner of the combined top N. */
export function launcherResponse({ workspaces, tasks, sessions, archivedTasks }: RankedLauncher): SearchLauncherResponseData {
  return {
    workspaceOrder: [...workspaces, ...(tasks ?? [])].sort(compareMatches).map(({ row }) => row.path),
    workspaces: workspaces.map(({ row }) => row),
    tasks: tasks?.map(({ row }) => row),
    sessions: sessions.map(({ row }) => row),
    ...(archivedTasks && { archivedTasks: archivedTasks.map(({ row }) => row) }),
  };
}

// A waiting favorite with maximum activity can reach 181.
const priority = { current: 200, parent: 190, waiting: 90, done: 60, draft: 36, working: 24, parked: 10 };

export function launcherRanking(context: ReadonlyArray<LauncherContextRow>, tasks: ReadonlyArray<TaskWorkspace>, now: number) {
  const current = context.find((row) => row.phase === 'current')?.workspacePath;
  const parent = tasks.find((task) => task.path === current)?.primary;
  const bySession = new Map(context.map((row) => [row.sessionId, row]));
  const byPath = new Map<string, number>();
  for (const { workspacePath, phase } of context) {
    byPath.set(workspacePath, Math.max(byPath.get(workspacePath) ?? -Infinity, priority[phase]));
  }

  const ageDays = (timestamp: number) => Math.max(0, now - timestamp) / 86_400_000;

  function activityScore(activity: number, metadata: SessionMetadata | undefined): number {
    // Each session's weight halves every two weeks, regardless of archive state.
    let weightedCount = 0;
    for (const { summary } of metadata?.sessions ?? []) {
      weightedCount += 2 ** (-ageDays(summary.modified.getTime()) / 14);
    }
    const frequency = weightedCount / (2 + weightedCount);
    const recency = activity ? 1 / (1 + ageDays(activity) / 3) : 0;
    return 18 * recency + 12 * frequency + 45 * recency * frequency;
  }

  function workspace(row: WorkspaceInfo | TaskWorkspace, metadata: SessionMetadata | undefined): OrderKey {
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
    const rank = (byPath.get(row.path) ?? 0) + activityScore(activity, metadata) + favorite * 16 + Number(sibling) * 12 - Number(unavailable) * 150;
    return { ...key, rank };
  }

  function session(hit: LauncherSessionHit): Ranked<LauncherSessionHit> {
    const entry = bySession.get(hit.sessionId);
    const phase = entry?.phase;
    const key = { activity: hit.modified, favorite: 0, name: '', id: hit.sessionId };
    if (hit.archived || hit.taskArchived) {
      return { row: hit, key: { ...key, rank: -2 } };
    }
    const row = phase ? { ...hit, phase } : hit;
    if (entry && (phase === 'waiting' || phase === 'done' || phase === 'draft')) {
      return { row, key: { ...key, rank: priority[phase], activity: -entry.since } };
    }
    const rank = phase === 'working' || phase === 'parked' ? priority[phase] : Number(hit.workspacePath === current);
    return { row, key: { ...key, rank } };
  }

  return { workspace, session };
}

/** A task matching only through its owner follows direct matches of the same strength. */
export function launcherTaskRank(task: TaskWorkspace, query: string, rank: number): number {
  return rank > 1 && nameRank(task.name, query) < rank ? rank - 0.5 : rank;
}
