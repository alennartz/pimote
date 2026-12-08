import { mkdir, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentPath, SubagentTurnSource } from '@pimote/sdk/subagents';
import type { Checkout, GitObservation } from './git.js';

export const ROOT_HISTORY_ID = 'root';

export interface ChangePoint {
  readonly id: number;
  readonly timestamp: string;
  readonly source: SubagentTurnSource | null;
  readonly observations: Readonly<Record<string, GitObservation>>;
}

export interface ChangeHistory {
  readonly id: string;
  readonly rootSessionId: string;
  readonly location: { readonly folderPath: string; readonly sessionFilePath?: string };
  readonly scope: ReadonlyArray<Checkout>;
  readonly points: ReadonlyArray<ChangePoint>;
}

export interface ChildHistoryTarget {
  readonly historyId: string;
  readonly checkoutId: string;
}

export interface ChildAssociation {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly sessionFile?: string;
  readonly childPath?: AgentPath;
  readonly target: ChildHistoryTarget | null;
}

export interface HistoryLogState {
  readonly rootSessionId: string;
  readonly location: ChangeHistory['location'];
  readonly histories: ReadonlyArray<ChangeHistory>;
  readonly associations: ReadonlyArray<ChildAssociation>;
  readonly releasedStorage: ReadonlyArray<string>;
}

type ScopeRecord = {
  readonly version: 1;
  readonly type: 'scope';
  readonly rootSessionId: string;
  readonly location: ChangeHistory['location'];
  readonly scope: ReadonlyArray<Checkout>;
};
type TimelineRecord = { readonly version: 1; readonly type: 'timeline'; readonly historyId: string; readonly scope: ReadonlyArray<Checkout> };
type PointRecord = { readonly version: 1; readonly type: 'point'; readonly historyId?: string; readonly point: ChangePoint };
type AssociationRecord = { readonly version: 1; readonly type: 'child'; readonly association: ChildAssociation };
type ReleasedRecord = { readonly version: 1; readonly type: 'released'; readonly storageId: string };
type AppendRecord = TimelineRecord | PointRecord | AssociationRecord | ReleasedRecord;

function isScopeRecord(value: unknown): value is ScopeRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'type' in value &&
    value.type === 'scope' &&
    'rootSessionId' in value &&
    'scope' in value &&
    Array.isArray(value.scope)
  );
}

function isTimelineRecord(value: unknown): value is TimelineRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'type' in value &&
    value.type === 'timeline' &&
    'historyId' in value &&
    typeof value.historyId === 'string' &&
    'scope' in value &&
    Array.isArray(value.scope) &&
    value.scope.length > 0
  );
}

function isPointRecord(value: unknown): value is PointRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'type' in value &&
    value.type === 'point' &&
    (!('historyId' in value) || typeof value.historyId === 'string') &&
    'point' in value &&
    typeof value.point === 'object' &&
    value.point !== null &&
    'id' in value.point
  );
}

function isAssociationRecord(value: unknown): value is AssociationRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'type' in value &&
    value.type === 'child' &&
    'association' in value &&
    typeof value.association === 'object' &&
    value.association !== null &&
    'sessionId' in value.association &&
    typeof value.association.sessionId === 'string' &&
    'target' in value.association
  );
}

function isReleasedRecord(value: unknown): value is ReleasedRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'type' in value &&
    value.type === 'released' &&
    'storageId' in value &&
    typeof value.storageId === 'string'
  );
}

export function validateRootSessionId(rootSessionId: string): void {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(rootSessionId)) {
    throw new Error('Invalid root session ID');
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

export class HistoryLog {
  readonly directory: string;

  constructor(stateDir: string) {
    this.directory = join(stateDir, 'session-change-history');
  }

  path(rootSessionId: string): string {
    validateRootSessionId(rootSessionId);
    return join(this.directory, `${rootSessionId}.jsonl`);
  }

  async read(rootSessionId: string): Promise<HistoryLogState | undefined> {
    let content: string;
    try {
      content = await readFile(this.path(rootSessionId), 'utf8');
    } catch (error) {
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    }
    const end = content.lastIndexOf('\n');
    if (end < 0) {
      throw new Error('Incomplete session change history scope');
    }
    const records = content
      .slice(0, end + 1)
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const record: unknown = JSON.parse(line);
        return record;
      });
    const [owner, ...entries] = records;
    if (!isScopeRecord(owner) || owner.rootSessionId !== rootSessionId) {
      throw new Error('Invalid session change history scope');
    }
    const histories = new Map<string, { scope: ReadonlyArray<Checkout>; points: Array<ChangePoint> }>();
    if (owner.scope.length) {
      histories.set(ROOT_HISTORY_ID, { scope: owner.scope, points: [] });
    }
    const associations = new Map<string, ChildAssociation>();
    const releasedStorage = new Set<string>();
    for (const entry of entries) {
      if (isTimelineRecord(entry)) {
        if (histories.has(entry.historyId)) {
          throw new Error('Duplicate session change history scope');
        }
        histories.set(entry.historyId, { scope: entry.scope, points: [] });
      } else if (isPointRecord(entry)) {
        const history = histories.get(entry.historyId ?? ROOT_HISTORY_ID);
        if (!history || entry.point.id !== history.points.length + 1) {
          throw new Error('Invalid session change history point');
        }
        history.points.push(entry.point);
      } else if (isAssociationRecord(entry)) {
        associations.set(entry.association.sessionId, entry.association);
      } else if (isReleasedRecord(entry)) {
        releasedStorage.add(entry.storageId);
      } else {
        throw new Error('Invalid session change history record');
      }
    }
    return {
      rootSessionId,
      location: owner.location,
      histories: [...histories].map(([id, history]) => ({ id, rootSessionId, location: owner.location, ...history })),
      associations: [...associations.values()],
      releasedStorage: [...releasedStorage],
    };
  }

  async create(rootSessionId: string, location: ChangeHistory['location'], scope: ReadonlyArray<Checkout>): Promise<void> {
    const path = this.path(rootSessionId);
    await mkdir(this.directory, { recursive: true });
    const file = await open(path, 'wx');
    try {
      const record: ScopeRecord = { version: 1, type: 'scope', rootSessionId, location, scope };
      await file.writeFile(`${JSON.stringify(record)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
  }

  async appendTimeline(rootSessionId: string, historyId: string, scope: ReadonlyArray<Checkout>): Promise<void> {
    await this.append(rootSessionId, { version: 1, type: 'timeline', historyId, scope });
  }

  async appendPoint(rootSessionId: string, historyId: string, point: ChangePoint): Promise<void> {
    await this.append(rootSessionId, { version: 1, type: 'point', historyId, point });
  }

  async appendAssociation(rootSessionId: string, association: ChildAssociation): Promise<void> {
    await this.append(rootSessionId, { version: 1, type: 'child', association });
  }

  async appendReleased(rootSessionId: string, storageId: string): Promise<void> {
    await this.append(rootSessionId, { version: 1, type: 'released', storageId });
  }

  private async append(rootSessionId: string, record: AppendRecord): Promise<void> {
    const file = await open(this.path(rootSessionId), 'r+');
    try {
      const size = (await file.stat()).size;
      let cursor = size;
      let end = -1;
      while (cursor > 0 && end < 0) {
        const length = Math.min(cursor, 8192);
        const start = cursor - length;
        const chunk = Buffer.alloc(length);
        await file.read(chunk, 0, length, start);
        const newline = chunk.lastIndexOf(10);
        if (newline >= 0) {
          end = start + newline + 1;
        }
        cursor = start;
      }
      if (end < 0) {
        throw new Error('Incomplete session change history scope');
      }
      if (end !== size) {
        await file.truncate(end);
      }
      const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
      let written = 0;
      while (written < bytes.length) {
        const result = await file.write(bytes, written, bytes.length - written, end + written);
        if (!result.bytesWritten) {
          throw new Error('Could not append session change history');
        }
        written += result.bytesWritten;
      }
      await file.sync();
    } finally {
      await file.close();
    }
  }
}
