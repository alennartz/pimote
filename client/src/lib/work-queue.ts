import { compareWork } from '@pimote/shared';
import type { BacklogItem, RotationRow, RotationSnapshot } from '@pimote/shared';

export type QueueRow = RotationRow | BacklogItem;

export function queueKey(row: QueueRow) {
  return 'conversationId' in row ? `conversation:${row.conversationId}` : `item:${row.id}`;
}

export function queueState(row: QueueRow) {
  return 'conversationId' in row ? row.phase : row.state;
}

export function queueRows({ rows, workItems }: RotationSnapshot): Array<QueueRow> {
  return [...(workItems ?? []), ...rows].sort((a, b) => compareWork(queueState(a), queueState(b)) || a.since - b.since);
}
