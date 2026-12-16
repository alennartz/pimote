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

const priority = { current: 200, waiting: 90, done: 60, draft: 36, working: 24, parked: -40 };

export function launcherRanking(context: ReadonlyArray<LauncherContextRow>, tasks: ReadonlyArray<TaskWorkspace>, now: number) {
  const current = context.find((row) => row.phase === 'current')?.workspacePath;
  const parent = tasks.find((task) => task.path === current)?.primary;
  const bySession = new Map(context.map((row) => [row.sessionId, row]));
  const byPath = new Map<string, number>();
  for (const { workspacePath, phase } of context) {
    byPath.set(workspacePath, Math.max(byPath.get(workspacePath) ?? -Infinity, priority[phase]));
  }

  function workspace(row: WorkspaceInfo | TaskWorkspace, metadata: SessionMetadata | undefined): OrderKey {
    const task = 'primary' in row;
    const activity = Math.max(metadata?.unarchivedActivity ?? 0, task ? row.createdAt : 0);
    const ageDays = Math.max(0, now - activity) / 86_400_000;
    const favorite = Number(!task && row.favorite);
    const key = { activity, favorite, name: row.name, id: row.path };
    if (row.path === current) {
      return { ...key, rank: priority.current };
    }
    if (row.path === parent) {
      return { ...key, rank: 150 };
    }

    // A busy checkout is a useful signal, but years of history shouldn't drown out today's work.
    const volume = Math.min(12, 4 * Math.log2(1 + (metadata?.unarchivedCount ?? 0)));
    const recent = activity ? 18 / (1 + ageDays / 3) : 0;
    const sibling = task && row.primary === (parent ?? current);
    const unavailable = !task && (row.archived || row.missing);
    const rank = (byPath.get(row.path) ?? 0) + volume + recent + favorite * 16 + Number(sibling) * 12 - Number(unavailable) * 150;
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
    return { row, key: { ...key, rank: phase === 'parked' ? -1 : Number(hit.workspacePath === current) } };
  }

  return { workspace, session };
}

/** A task matching only through its owner follows direct matches of the same strength. */
export function launcherTaskRank(task: TaskWorkspace, query: string, rank: number): number {
  return rank > 1 && nameRank(task.name, query) < rank ? rank - 0.5 : rank;
}
