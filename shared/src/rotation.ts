import { needsAttention } from './work-queue.js';
import type { WorkItemState } from './work-queue.js';
import type { ConversationRef } from './conversations.js';

export type RotationPhase = 'draft' | 'working' | 'waiting' | 'done' | 'active';

/** Active is a navigation row for an open conversation with no outstanding work. */
export function workState(phase: Exclude<RotationPhase, 'active'>): WorkItemState {
  return phase === 'done' ? 'review' : phase;
}

export function rotationReady(phase: RotationPhase): boolean {
  return phase !== 'active' && needsAttention(workState(phase));
}
export type RotationPark =
  | { kind: 'manual' }
  | { kind: 'until'; at: number }
  | { kind: 'tasks'; taskIds: Array<string> }
  | { kind: 'conversations'; conversationIds: Array<string> }
  | { kind: 'mixed'; conversationIds: Array<string>; taskIds: Array<string> };

export function archivePark(conversationIds: Array<string>, taskIds: Array<string>): RotationPark | undefined {
  if (conversationIds.length && taskIds.length) {
    return { kind: 'mixed', conversationIds, taskIds };
  }
  if (conversationIds.length) {
    return { kind: 'conversations', conversationIds };
  }
  return taskIds.length ? { kind: 'tasks', taskIds } : undefined;
}

export interface RotationFact {
  phase: Exclude<RotationPhase, 'active'>;
  since: number;
  revision: string;
}
export interface RotationRow extends Omit<RotationFact, 'phase'>, ConversationRef {
  phase: RotationPhase;
  durable?: true;
  mentioned?: true;
  teamName?: string;
  requiresAbort?: boolean;
  park?: RotationPark;
  followUp?: string;
  locked?: boolean;
  task?: {
    id: string;
    name: string;
    remaining: number;
    allDone: boolean;
    /** Absent when the task has no goal. */
    taskGoalComplete?: boolean;
    token: string;
  };
}
export interface RotationArchive {
  id: string;
  conversationIds: Array<string>;
  scope: 'task' | 'conversation';
  by: string;
  abort?: true;
  deadline: number;
  held: boolean;
}
export const defaultAdvanceDelay = 0;
export function isAdvanceDelay(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 60;
}

export const defaultParkMinutes = 60;
export function isParkMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 365 * 1440;
}

export type QueuePriorityPosition = 'bottom' | 'top';
export const defaultQueuePriorityPosition: QueuePriorityPosition = 'bottom';
export function isQueuePriorityPosition(value: unknown): value is QueuePriorityPosition {
  return value === 'bottom' || value === 'top';
}

export interface TranscriptWidth {
  pixels: number;
  fullWidth: boolean;
}
export const defaultTranscriptWidth: TranscriptWidth = { pixels: 852, fullWidth: false };
export const minTranscriptWidth = 480;
export function isTranscriptWidth(value: unknown): value is TranscriptWidth {
  return (
    record(value) &&
    Object.keys(value).length === 2 &&
    'pixels' in value &&
    typeof value.pixels === 'number' &&
    Number.isSafeInteger(value.pixels) &&
    value.pixels >= minTranscriptWidth &&
    'fullWidth' in value &&
    typeof value.fullWidth === 'boolean'
  );
}

export type CostBands = readonly [number, number, number, number];
export const defaultCostBands: CostBands = [1, 3, 10, 30];

export function isCostBands(value: unknown): value is CostBands {
  if (!Array.isArray(value) || value.length !== defaultCostBands.length) {
    return false;
  }
  let previous = 0;
  for (const threshold of value) {
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= previous) {
      return false;
    }
    previous = threshold;
  }
  return true;
}

export interface LiveGuest {
  conversationId: string;
  agentId: string;
  name: string;
  /** Team boards only: epoch milliseconds since the request or run began. */
  since?: number;
  /** Team post that prompted this run, when known. */
  requestId?: string;
  queued?: boolean;
  activity?: string;
}

/** Only newly published posts, never private runs or transcript replay. */
export type LiveAgentEvent = LiveGuest & { entryId: string; text: string } & (
    { type: 'guest_reply' } | { type: 'team_exchange'; boardName: string; recipients: Array<{ agentId: string; name: string }> }
  );

export interface RotationSnapshot {
  guestRuns?: Array<LiveGuest>;
  transcriptWidth?: TranscriptWidth;
  costBands?: CostBands;
  delaySeconds?: number;
  parkMinutes?: number;
  queuePriorityPosition?: QueuePriorityPosition;
  autoAdvance: boolean;
  rows: Array<RotationRow>;
  archives: Array<RotationArchive>;
  tasks: Array<{ id: string; name: string; primary: string; path: string }>;
}
export type RotationAction =
  | { op: 'auto'; enabled: boolean; delaySeconds?: number }
  | {
      op: 'preferences';
      transcriptWidth?: TranscriptWidth;
      parkMinutes?: number;
      queuePriorityPosition?: QueuePriorityPosition;
      costBands?: CostBands;
      enabled?: boolean;
      delaySeconds?: number;
    }
  | { op: 'lock'; conversationId: string; locked: boolean; leaving?: true }
  | { op: 'follow_up'; conversationId: string; message: string }
  | { op: 'park'; conversationId: string; park: RotationPark | null }
  | { op: 'archive'; conversationId: string; scope: 'task' | 'conversation'; abort?: true; revision: string; token?: string; preserveToken?: string; discardToken?: string }
  | { op: 'control'; id: string; action: 'hold' | 'resume' | 'cancel' | 'now' };
interface RotationFields {
  kind?: unknown;
  at?: unknown;
  taskIds?: unknown;
  conversationIds?: unknown;
  op?: unknown;
  message?: unknown;
  conversationId?: unknown;
  id?: unknown;
  revision?: unknown;
  scope?: unknown;
  action?: unknown;
  enabled?: unknown;
  delaySeconds?: unknown;
  transcriptWidth?: unknown;
  parkMinutes?: unknown;
  queuePriorityPosition?: unknown;
  costBands?: unknown;
  locked?: unknown;
  leaving?: unknown;
  token?: unknown;
  abort?: unknown;
  preserveToken?: unknown;
  discardToken?: unknown;
  park?: unknown;
}
function record(value: unknown): value is RotationFields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

function dependencyIds(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.length > 0 && value.length <= 100 && value.every(identifier);
}

export function isRotationPark(value: unknown): value is RotationPark {
  if (!record(value)) {
    return false;
  }
  const keys = Object.keys(value).length;
  switch (value.kind) {
    case 'manual':
      return keys === 1;
    case 'until':
      return keys === 2 && typeof value.at === 'number' && Number.isSafeInteger(value.at) && value.at > 0 && value.at <= 8_640_000_000_000_000;
    case 'conversations':
      return keys === 2 && dependencyIds(value.conversationIds);
    case 'tasks':
      return keys === 2 && dependencyIds(value.taskIds);
    case 'mixed':
      return keys === 3 && dependencyIds(value.conversationIds) && dependencyIds(value.taskIds);
    default:
      return false;
  }
}
export function isRotationAction(value: unknown): value is RotationAction {
  if (!record(value)) {
    return false;
  }
  switch (value.op) {
    case 'preferences':
      return (
        (value.transcriptWidth !== undefined || value.parkMinutes !== undefined || value.queuePriorityPosition !== undefined || value.costBands !== undefined) &&
        (value.transcriptWidth === undefined || isTranscriptWidth(value.transcriptWidth)) &&
        (value.queuePriorityPosition === undefined || isQueuePriorityPosition(value.queuePriorityPosition)) &&
        (value.parkMinutes === undefined || isParkMinutes(value.parkMinutes)) &&
        (value.costBands === undefined || isCostBands(value.costBands)) &&
        (value.enabled === undefined || typeof value.enabled === 'boolean') &&
        (value.delaySeconds === undefined || isAdvanceDelay(value.delaySeconds))
      );
    case 'auto':
      return typeof value.enabled === 'boolean' && (value.delaySeconds === undefined || isAdvanceDelay(value.delaySeconds));
    case 'lock':
      return identifier(value.conversationId) && typeof value.locked === 'boolean' && (value.leaving === undefined || (value.leaving === true && !value.locked));
    case 'follow_up':
      return identifier(value.conversationId) && typeof value.message === 'string' && value.message.trim().length > 0 && value.message.length <= 32_000;
    case 'park':
      return identifier(value.conversationId) && (value.park === null || isRotationPark(value.park));
    case 'control':
      return identifier(value.id) && (value.action === 'hold' || value.action === 'resume' || value.action === 'cancel' || value.action === 'now');
    case 'archive':
      return (
        identifier(value.conversationId) &&
        typeof value.revision === 'string' &&
        value.revision.length <= 512 &&
        (value.abort === undefined || (value.scope === 'conversation' && value.abort === true)) &&
        (value.discardToken === undefined || (value.scope === 'task' && identifier(value.discardToken) && value.preserveToken === undefined)) &&
        (value.preserveToken === undefined || (value.scope === 'task' && identifier(value.preserveToken))) &&
        (value.scope === 'task' ? identifier(value.token) : value.scope === 'conversation' && (value.token === undefined || identifier(value.token)))
      );
    default:
      return false;
  }
}

export type RotationEvent =
  | LiveAgentEvent
  | { type: 'rotation_archives'; archives: Array<RotationArchive> }
  | { type: 'rotation_restore'; sourceId: string }
  | { type: 'rotation_changed' }
  | { type: 'rotation_advance'; sourceId: string; reason: 'dispatch' | 'archive' | 'unlock' | 'park' }
  | { type: 'rotation_error'; message: string; retry?: { taskId: string; taskName: string; landed: Record<string, string>; action: Extract<RotationAction, { op: 'archive' }> } };
