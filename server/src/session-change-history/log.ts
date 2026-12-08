import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { link, mkdir, open, stat, unlink } from 'node:fs/promises';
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

const LEGACY_ROOT_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

function refComponent(name: string): string {
  return name.includes('..') || name.endsWith('.lock') ? name.replaceAll('.', '%2E') : name;
}

export function validateRootSessionId(rootSessionId: string): void {
  if (typeof rootSessionId !== 'string' || !rootSessionId.length) {
    throw new Error('Invalid root session ID');
  }
}

export function rootStorageName(rootSessionId: string): string {
  validateRootSessionId(rootSessionId);
  const name = LEGACY_ROOT_ID.test(rootSessionId) ? rootSessionId : `%${Buffer.from(rootSessionId, 'utf16le').toString('base64url')}`;
  const ref = refComponent(name);
  if (Buffer.byteLength(name) > 249 || Buffer.byteLength(ref) > 255) {
    throw new Error('Root session ID exceeds history storage limits');
  }
  return name;
}

export function rootRefComponent(rootSessionId: string): string {
  return refComponent(rootStorageName(rootSessionId));
}

export function rootIdFromStorageName(name: string): string | undefined {
  if (LEGACY_ROOT_ID.test(name)) {
    return name;
  }
  if (!name.startsWith('%')) {
    return undefined;
  }
  const bytes = Buffer.from(name.slice(1), 'base64url');
  if (!bytes.length || bytes.length % 2 !== 0) {
    return undefined;
  }
  const rootSessionId = bytes.toString('utf16le');
  try {
    return rootStorageName(rootSessionId) === name ? rootSessionId : undefined;
  } catch {
    return undefined;
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

type MutableHistory = Omit<ChangeHistory, 'points'> & { points: Array<ChangePoint> };
type RecoveredLog = {
  state: {
    rootSessionId: string;
    location: ChangeHistory['location'];
    histories: Array<MutableHistory>;
    associations: Array<ChildAssociation>;
    releasedStorage: Array<string>;
  };
  histories: Map<string, MutableHistory>;
  associations: Map<string, number>;
  releasedStorage: Set<string>;
};
type CachedLog = { recovered: RecoveredLog; version: BigIntStats };

function recoveredScope(owner: ScopeRecord): RecoveredLog {
  const state = { rootSessionId: owner.rootSessionId, location: owner.location, histories: [], associations: [], releasedStorage: [] };
  const recovered: RecoveredLog = { state, histories: new Map(), associations: new Map(), releasedStorage: new Set() };
  if (owner.scope.length) {
    addTimeline(recovered, ROOT_HISTORY_ID, owner.scope);
  }
  return recovered;
}

function addTimeline(recovered: RecoveredLog, id: string, scope: ReadonlyArray<Checkout>): void {
  if (recovered.histories.has(id)) {
    throw new Error('Duplicate session change history scope');
  }
  const history: MutableHistory = { id, rootSessionId: recovered.state.rootSessionId, location: recovered.state.location, scope, points: [] };
  recovered.histories.set(id, history);
  recovered.state.histories.push(history);
}

function applyRecord(recovered: RecoveredLog, entry: unknown): void {
  if (isTimelineRecord(entry)) {
    addTimeline(recovered, entry.historyId, entry.scope);
  } else if (isPointRecord(entry)) {
    const history = recovered.histories.get(entry.historyId ?? ROOT_HISTORY_ID);
    if (!history || entry.point.id !== history.points.length + 1) {
      throw new Error('Invalid session change history point');
    }
    history.points.push(entry.point);
  } else if (isAssociationRecord(entry)) {
    const position = recovered.associations.get(entry.association.sessionId);
    if (position === undefined) {
      recovered.associations.set(entry.association.sessionId, recovered.state.associations.length);
      recovered.state.associations.push(entry.association);
    } else {
      recovered.state.associations[position] = entry.association;
    }
  } else if (isReleasedRecord(entry)) {
    if (!recovered.releasedStorage.has(entry.storageId)) {
      recovered.releasedStorage.add(entry.storageId);
      recovered.state.releasedStorage.push(entry.storageId);
    }
  } else {
    throw new Error('Invalid session change history record');
  }
}

function sameVersion(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function assertAppendable(recovered: RecoveredLog, record: AppendRecord): void {
  if (record.type === 'timeline' && (recovered.histories.has(record.historyId) || !record.scope.length)) {
    throw new Error('Invalid session change history scope');
  }
  if (record.type === 'point') {
    const history = recovered.histories.get(record.historyId ?? ROOT_HISTORY_ID);
    if (!history || record.point.id !== history.points.length + 1) {
      throw new Error('Invalid session change history point');
    }
  }
}

export class HistoryLog {
  readonly directory: string;
  private readonly cached = new Map<string, CachedLog>();

  private remember(rootSessionId: string, log: CachedLog): void {
    this.cached.delete(rootSessionId);
    this.cached.set(rootSessionId, log);
    if (this.cached.size > 64) {
      const oldest = this.cached.keys().next().value;
      if (oldest !== undefined) {
        this.cached.delete(oldest);
      }
    }
  }

  constructor(stateDir: string) {
    this.directory = join(stateDir, 'session-change-history');
  }

  path(rootSessionId: string): string {
    return join(this.directory, `${rootStorageName(rootSessionId)}.jsonl`);
  }

  async read(rootSessionId: string): Promise<HistoryLogState | undefined> {
    const path = this.path(rootSessionId);
    let version: BigIntStats;
    try {
      version = await stat(path, { bigint: true });
    } catch (error) {
      this.cached.delete(rootSessionId);
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    }
    const cached = this.cached.get(rootSessionId);
    if (cached && sameVersion(cached.version, version)) {
      this.remember(rootSessionId, cached);
      return cached.recovered.state;
    }
    this.cached.delete(rootSessionId);
    let file;
    try {
      file = await open(path, 'r');
    } catch (error) {
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    }
    try {
      const initial = await file.stat({ bigint: true });
      if (initial.size > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('Session change history is too large');
      }
      const stream = file.createReadStream({ encoding: 'utf8', autoClose: false, end: initial.size > 0n ? Number(initial.size) - 1 : undefined });
      let pending = '';
      let recovered: RecoveredLog | undefined;
      for await (const chunk of stream) {
        pending += chunk;
        let start = 0;
        let newline: number;
        while ((newline = pending.indexOf('\n', start)) !== -1) {
          const line = pending.slice(start, newline);
          start = newline + 1;
          if (!line) {
            continue;
          }
          const record: unknown = JSON.parse(line);
          if (!recovered) {
            if (!isScopeRecord(record) || record.rootSessionId !== rootSessionId) {
              throw new Error('Invalid session change history scope');
            }
            recovered = recoveredScope(record);
          } else {
            applyRecord(recovered, record);
          }
        }
        pending = pending.slice(start);
      }
      if (!recovered) {
        throw new Error('Incomplete session change history scope');
      }
      const final = await file.stat({ bigint: true });
      let current: BigIntStats | undefined;
      try {
        current = await stat(path, { bigint: true });
      } catch (error) {
        if (!isMissing(error)) {
          throw error;
        }
      }
      if (current && sameVersion(initial, final) && sameVersion(initial, current)) {
        this.remember(rootSessionId, { recovered, version: final });
      }
      return recovered.state;
    } finally {
      await file.close();
    }
  }

  async create(rootSessionId: string, location: ChangeHistory['location'], scope: ReadonlyArray<Checkout>): Promise<void> {
    const path = this.path(rootSessionId);
    await mkdir(this.directory, { recursive: true });
    const temporary = join(this.directory, `.${randomUUID()}.tmp`);
    let created = false;
    try {
      const file = await open(temporary, 'wx');
      created = true;
      try {
        const record: ScopeRecord = { version: 1, type: 'scope', rootSessionId, location, scope };
        await file.writeFile(`${JSON.stringify(record)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      await link(temporary, path);
    } finally {
      if (created) {
        await unlink(temporary).catch(() => {});
      }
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

  async remove(rootSessionId: string): Promise<void> {
    await unlink(this.path(rootSessionId));
    this.cached.delete(rootSessionId);
  }

  private async append(rootSessionId: string, record: AppendRecord): Promise<void> {
    await this.read(rootSessionId);
    const cached = this.cached.get(rootSessionId);
    if (!cached) {
      throw new Error('Session change history is unavailable or changed during recovery');
    }
    const path = this.path(rootSessionId);
    const file = await open(path, 'r+');
    try {
      const initial = await file.stat({ bigint: true });
      if (!sameVersion(initial, cached.version)) {
        throw new Error('Session change history changed before append');
      }
      assertAppendable(cached.recovered, record);
      const size = Number(initial.size);
      let cursor = size;
      let end = -1;
      while (cursor > 0 && end < 0) {
        const length = Math.min(cursor, 8192);
        const start = cursor - length;
        const chunk = Buffer.alloc(length);
        const { bytesRead } = await file.read(chunk, 0, length, start);
        if (bytesRead !== length) {
          throw new Error('Could not read session change history tail');
        }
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
      const final = await file.stat({ bigint: true });
      if (final.dev !== initial.dev || final.ino !== initial.ino || final.size !== BigInt(end + bytes.length) || !sameVersion(final, await stat(path, { bigint: true }))) {
        throw new Error('Session change history changed during append');
      }
      applyRecord(cached.recovered, record);
      cached.version = final;
      this.remember(rootSessionId, cached);
    } catch (error) {
      this.cached.delete(rootSessionId);
      throw error;
    } finally {
      await file.close();
    }
  }
}
