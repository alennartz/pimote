/** Review is a request for acceptance. Only the source can report completion. */
export type WorkItemState = 'draft' | 'working' | 'waiting' | 'review' | 'completed';

export interface WorkItem<T> {
  /** Stable within the source, not necessarily the ID of the underlying resource. */
  id: string;
  state: WorkItemState;
  since: number;
  revision: string;
  data: T;
}

export function needsAttention(state: WorkItemState): boolean {
  return state === 'review' || state === 'waiting' || state === 'draft';
}

const priority = { review: 0, waiting: 1, working: 2, draft: 3, completed: 4 };

export function compareWork(a: WorkItemState, b: WorkItemState): number {
  return priority[a] - priority[b];
}
