import { isRotationPark } from './rotation.js';
import type { RotationPark } from './rotation.js';

import type { WorkItemState } from '@pimote/sdk/pimote';
export type { WorkItemState } from '@pimote/sdk/pimote';

export interface WorkItemFacts {
  /** Stable within the source, not necessarily the ID of the underlying resource. */
  id: string;
  state: WorkItemState;
  since: number;
  revision: string;
  park?: RotationPark;
}

export interface WorkItem<T> extends WorkItemFacts {
  data: T;
}

export function needsAttention(state: WorkItemState): boolean {
  return state !== 'active';
}

const priority = { done: 0, blocked: 1, new: 2, active: 3 } satisfies Record<WorkItemState, number>;

export function compareWork(a: WorkItemState, b: WorkItemState): number {
  return priority[a] - priority[b];
}

export function isWorkItemState(value: unknown): value is WorkItemState {
  return typeof value === 'string' && Object.hasOwn(priority, value);
}

export interface BacklogItem extends WorkItemFacts {
  source: string;
  title: string;
  description?: string;
  url?: string;
  priority?: number;
  taskId?: string;
  queued: boolean;
  locked?: boolean;
}

export type WorkItemAction =
  | { op: 'create'; title: string; description?: string }
  | { op: 'pull' | 'remove'; id: string }
  | { op: 'park'; id: string; park: RotationPark | null }
  | { op: 'lock'; id: string; locked: boolean }
  | { op: 'state'; id: string; state: WorkItemState }
  | { op: 'task'; id: string; taskId: string | null };

export function isWorkItemAction(value: unknown): value is WorkItemAction {
  if (!value || typeof value !== 'object' || !('op' in value)) {
    return false;
  }
  if (value.op === 'create') {
    return (
      'title' in value &&
      typeof value.title === 'string' &&
      !!value.title.trim() &&
      value.title.length <= 512 &&
      (!('description' in value) || (typeof value.description === 'string' && value.description.length <= 32_000))
    );
  }
  if (!('id' in value) || typeof value.id !== 'string' || !value.id || value.id.length > 512) {
    return false;
  }
  switch (value.op) {
    case 'pull':
    case 'remove':
      return true;
    case 'park':
      return 'park' in value && (value.park === null || isRotationPark(value.park));
    case 'lock':
      return 'locked' in value && typeof value.locked === 'boolean';
    case 'state':
      return 'state' in value && isWorkItemState(value.state);
    case 'task':
      return 'taskId' in value && (value.taskId === null || (typeof value.taskId === 'string' && !!value.taskId));
    default:
      return false;
  }
}
