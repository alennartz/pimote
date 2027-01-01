import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { link, lstat, mkdir, open, readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentPath, SubagentTurnSource } from '@pimote/sdk/subagents';
import type { ChangeHistoryBranchPreview } from '../../../shared/dist/index.js';
import type { Checkout, GitObservation } from './git.js';

export const ROOT_HISTORY_ID = 'root';

export type BranchCounts = ChangeHistoryBranchPreview['repositories'][number]['counts'];

export interface ChangePoint {
  readonly id: number;
  readonly timestamp: string;
  readonly source: SubagentTurnSource | null;
  readonly observations: Readonly<Record<string, GitObservation>>;
  readonly branchCounts?: Readonly<Record<string, BranchCounts>>;
}

export interface ChangeHistory {
  readonly id: string;
  readonly rootConversationId: string;
  readonly location: { readonly workspacePath: string; readonly sessionFilePath?: string };
  readonly scope: ReadonlyArray<Checkout>;
  readonly points: ReadonlyArray<ChangePoint>;
}

export interface WriterHistory extends Omit<ChangeHistory, 'points'> {
  readonly pointCount: number;
  readonly baseline?: ChangePoint;
  readonly latest?: ChangePoint;
}

export interface WriterLogState extends Omit<HistoryLogState, 'histories'> {
  readonly histories: ReadonlyArray<WriterHistory>;
}

export interface ChildHistoryTarget {
  readonly historyId: string;
  readonly checkoutId: string;
}

export interface ChildAssociation {
  readonly conversationId: string;
  readonly cwd?: string;
  readonly sessionFile?: string;
  readonly childPath?: AgentPath;
  readonly target: ChildHistoryTarget | null;
}

export interface HistoryLogState {
  readonly rootConversationId: string;
  readonly location: ChangeHistory['location'];
  readonly histories: ReadonlyArray<ChangeHistory>;
  readonly associations: ReadonlyArray<ChildAssociation>;
  readonly releasedStorage: ReadonlyArray<string>;
  readonly legacyRefs: boolean;
}

type ScopeRecord = {
  readonly version: 1;
  readonly type: 'scope';
  readonly rootConversationId: string;
  readonly location: ChangeHistory['location'];
  readonly scope: ReadonlyArray<Checkout>;
  readonly refNamespace?: 'owned-v2';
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
    'rootConversationId' in value &&
    typeof value.rootConversationId === 'string' &&
    value.rootConversationId.length > 0 &&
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
    'conversationId' in value.association &&
    typeof value.association.conversationId === 'string' &&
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

export function validateRootConversationId(rootConversationId: string): void {
  if (typeof rootConversationId !== 'string' || !rootConversationId.length) {
    throw new Error('Invalid root conversation ID');
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function rootDigest(rootConversationId: string): string {
  validateRootConversationId(rootConversationId);
  return createHash('sha256').update(Buffer.from(rootConversationId, 'utf16le')).digest('hex');
}

export function rootStorageName(rootConversationId: string): string {
  return UUID.test(rootConversationId) ? rootConversationId : `~${rootDigest(rootConversationId)}`;
}

export function rootRefComponent(rootConversationId: string): string {
  return UUID.test(rootConversationId) ? rootConversationId : `h-${rootDigest(rootConversationId)}`;
}

export function legacyRootRefComponent(rootConversationId: string): string {
  validateRootConversationId(rootConversationId);
  const name = LEGACY_ROOT_ID.test(rootConversationId) ? rootConversationId : `%${Buffer.from(rootConversationId, 'utf16le').toString('base64url')}`;
  return refComponent(name);
}

function legacyStorageName(rootConversationId: string): string | undefined {
  validateRootConversationId(rootConversationId);
  const name = LEGACY_ROOT_ID.test(rootConversationId) ? rootConversationId : `%${Buffer.from(rootConversationId, 'utf16le').toString('base64url')}`;
  return Buffer.byteLength(name) <= 249 ? name : undefined;
}

async function readScope(path: string): Promise<ScopeRecord | undefined> {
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
    const chunks: Array<Buffer> = [];
    let offset = 0;
    while (true) {
      const chunk = Buffer.alloc(8192);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
      if (!bytesRead) {
        throw new Error('Incomplete conversation change history scope');
      }
      const data = chunk.subarray(0, bytesRead);
      let start = 0;
      let newline: number;
      while ((newline = data.indexOf(10, start)) >= 0) {
        chunks.push(data.subarray(start, newline));
        const line = Buffer.concat(chunks);
        chunks.length = 0;
        start = newline + 1;
        if (!line.length) {
          continue;
        }
        const record: unknown = JSON.parse(line.toString('utf8'));
        if (!isScopeRecord(record)) {
          throw new Error('Invalid conversation change history scope');
        }
        return record;
      }
      chunks.push(data.subarray(start));
      offset += bytesRead;
    }
  } finally {
    await file.close();
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

type MutableHistory = Omit<ChangeHistory, 'points'> & { points: Array<ChangePoint> };
type RecoveredLog = {
  state: {
    rootConversationId: string;
    location: ChangeHistory['location'];
    histories: Array<MutableHistory>;
    associations: Array<ChildAssociation>;
    releasedStorage: Array<string>;
    legacyRefs: boolean;
  };
  histories: Map<string, MutableHistory>;
  associations: Map<string, number>;
  releasedStorage: Set<string>;
};
type CachedLog = { recovered: RecoveredLog; version: BigIntStats; path: string };
type MutableWriterHistory = { -readonly [K in keyof WriterHistory]: WriterHistory[K] };
type WriterLog = {
  state: Omit<WriterLogState, 'histories' | 'associations' | 'releasedStorage'> & {
    histories: Array<MutableWriterHistory>;
    associations: Array<ChildAssociation>;
    releasedStorage: Array<string>;
  };
  histories: Map<string, MutableWriterHistory>;
  associations: Map<string, number>;
  releasedStorage: Set<string>;
  version: BigIntStats;
  path: string;
};

function writerFrom(recovered: RecoveredLog, version: BigIntStats, path: string): WriterLog {
  const histories = recovered.state.histories.map(({ points, ...history }) => ({ ...history, pointCount: points.length, baseline: points[0], latest: points.at(-1) }));
  return {
    state: { ...recovered.state, histories, associations: [...recovered.state.associations], releasedStorage: [...recovered.state.releasedStorage] },
    histories: new Map(histories.map((history) => [history.id, history])),
    associations: new Map(recovered.associations),
    releasedStorage: new Set(recovered.releasedStorage),
    version,
    path,
  };
}

function applyWriterRecord(writer: WriterLog, record: AppendRecord): void {
  if (record.type === 'timeline') {
    const history: MutableWriterHistory = {
      id: record.historyId,
      rootConversationId: writer.state.rootConversationId,
      location: writer.state.location,
      scope: record.scope,
      pointCount: 0,
    };
    writer.histories.set(history.id, history);
    writer.state.histories.push(history);
  } else if (record.type === 'point') {
    const history = writer.histories.get(record.historyId ?? ROOT_HISTORY_ID);
    if (!history) {
      throw new Error('Invalid conversation change history point');
    }
    history.pointCount++;
    history.baseline ??= record.point;
    history.latest = record.point;
  } else if (record.type === 'child') {
    const position = writer.associations.get(record.association.conversationId);
    if (position === undefined) {
      writer.associations.set(record.association.conversationId, writer.state.associations.length);
      writer.state.associations.push(record.association);
    } else {
      writer.state.associations[position] = record.association;
    }
  } else if (!writer.releasedStorage.has(record.storageId)) {
    writer.releasedStorage.add(record.storageId);
    writer.state.releasedStorage.push(record.storageId);
  }
}

function recoveredScope(owner: ScopeRecord): RecoveredLog {
  const state = {
    rootConversationId: owner.rootConversationId,
    location:
      'folderPath' in owner.location && typeof owner.location.folderPath === 'string' && !owner.location.workspacePath
        ? { workspacePath: owner.location.folderPath, sessionFilePath: owner.location.sessionFilePath }
        : owner.location,
    histories: [],
    associations: [],
    releasedStorage: [],
    legacyRefs: owner.refNamespace !== 'owned-v2',
  };
  const recovered: RecoveredLog = { state, histories: new Map(), associations: new Map(), releasedStorage: new Set() };
  if (owner.scope.length) {
    addTimeline(recovered, ROOT_HISTORY_ID, owner.scope);
  }
  return recovered;
}

function addTimeline(recovered: RecoveredLog, id: string, scope: ReadonlyArray<Checkout>): void {
  if (recovered.histories.has(id)) {
    throw new Error('Duplicate conversation change history scope');
  }
  const history: MutableHistory = { id, rootConversationId: recovered.state.rootConversationId, location: recovered.state.location, scope, points: [] };
  recovered.histories.set(id, history);
  recovered.state.histories.push(history);
}

function applyRecord(recovered: RecoveredLog, entry: unknown): void {
  if (isTimelineRecord(entry)) {
    addTimeline(recovered, entry.historyId, entry.scope);
  } else if (isPointRecord(entry)) {
    const history = recovered.histories.get(entry.historyId ?? ROOT_HISTORY_ID);
    if (!history || entry.point.id !== history.points.length + 1) {
      throw new Error('Invalid conversation change history point');
    }
    history.points.push(entry.point);
  } else if (isAssociationRecord(entry)) {
    const position = recovered.associations.get(entry.association.conversationId);
    if (position === undefined) {
      recovered.associations.set(entry.association.conversationId, recovered.state.associations.length);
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
    throw new Error('Invalid conversation change history record');
  }
}

function sameVersion(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function assertAppendable(writer: WriterLog, record: AppendRecord): void {
  if (record.type === 'timeline' && (writer.histories.has(record.historyId) || !record.scope.length)) {
    throw new Error('Invalid conversation change history scope');
  }
  if (record.type === 'point') {
    const history = writer.histories.get(record.historyId ?? ROOT_HISTORY_ID);
    if (!history || record.point.id !== history.pointCount + 1) {
      throw new Error('Invalid conversation change history point');
    }
  }
}

export class HistoryLog {
  readonly directory: string;
  private readonly cached = new Map<string, CachedLog>();
  private readonly writers = new Map<string, WriterLog>();

  private remember(rootConversationId: string, log: CachedLog): void {
    this.cached.delete(rootConversationId);
    this.cached.set(rootConversationId, log);
    if (this.cached.size > 64) {
      const oldest = this.cached.keys().next().value;
      if (oldest !== undefined) {
        this.cached.delete(oldest);
      }
    }
  }

  constructor(stateDir: string) {
    this.directory = join(stateDir, 'conversation-change-history');
  }

  path(rootConversationId: string): string {
    return join(this.directory, `${rootStorageName(rootConversationId)}.jsonl`);
  }

  private async findPath(rootConversationId: string): Promise<string | undefined> {
    const legacy = legacyStorageName(rootConversationId);
    const preferred = rootStorageName(rootConversationId);
    const names = [...new Set([legacy, preferred, `~${rootDigest(rootConversationId)}`].filter((name): name is string => name !== undefined))];
    let found: string | undefined;
    for (const name of names) {
      const path = join(this.directory, `${name}.jsonl`);
      const scope = await readScope(path);
      if (!scope) {
        continue;
      }
      if (scope.rootConversationId === rootConversationId) {
        if (found) {
          throw new Error('Multiple conversation change history files for one root');
        }
        found = path;
      } else if (name !== legacy) {
        throw new Error('Conversation change history storage owner mismatch');
      }
    }
    return found;
  }

  async listRoots(): Promise<Array<string>> {
    const roots = new Set<string>();
    for (const name of await readdir(this.directory)) {
      if (!name.endsWith('.jsonl')) {
        continue;
      }
      try {
        const scope = await readScope(join(this.directory, name));
        if (!scope) {
          continue;
        }
        const names = [legacyStorageName(scope.rootConversationId), rootStorageName(scope.rootConversationId), `~${rootDigest(scope.rootConversationId)}`];
        if (names.some((candidate) => `${candidate}.jsonl` === name)) {
          roots.add(scope.rootConversationId);
        }
      } catch (error) {
        console.warn('[conversation-change-history] Skipping unreadable history:', error);
      }
    }
    return [...roots];
  }

  async read(rootConversationId: string): Promise<HistoryLogState | undefined> {
    const cached = this.cached.get(rootConversationId);
    if (cached) {
      try {
        const version = await stat(cached.path, { bigint: true });
        if (sameVersion(cached.version, version)) {
          this.remember(rootConversationId, cached);
          return cached.recovered.state;
        }
      } catch (error) {
        if (!isMissing(error)) {
          throw error;
        }
      }
      this.cached.delete(rootConversationId);
    }
    const path = await this.findPath(rootConversationId);
    if (!path) {
      this.cached.delete(rootConversationId);
      this.writers.delete(rootConversationId);
      return undefined;
    }
    let version: BigIntStats;
    try {
      version = await stat(path, { bigint: true });
    } catch (error) {
      this.cached.delete(rootConversationId);
      this.writers.delete(rootConversationId);
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    }
    const writer = this.writers.get(rootConversationId);
    if (writer && (writer.path !== path || !sameVersion(writer.version, version))) {
      this.writers.delete(rootConversationId);
    }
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
        throw new Error('Conversation change history is too large');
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
            if (!isScopeRecord(record) || record.rootConversationId !== rootConversationId) {
              throw new Error('Invalid conversation change history scope');
            }
            recovered = recoveredScope(record);
          } else {
            applyRecord(recovered, record);
          }
        }
        pending = pending.slice(start);
      }
      if (!recovered) {
        throw new Error('Incomplete conversation change history scope');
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
        this.remember(rootConversationId, { recovered, version: final, path });
      }
      return recovered.state;
    } finally {
      await file.close();
    }
  }

  lastDurableState(rootConversationId: string): WriterLogState | undefined {
    return this.writers.get(rootConversationId)?.state;
  }

  async readForWrite(rootConversationId: string): Promise<WriterLogState | undefined> {
    const writer = this.writers.get(rootConversationId);
    if (writer) {
      try {
        if (sameVersion(writer.version, await stat(writer.path, { bigint: true }))) {
          return writer.state;
        }
      } catch (error) {
        if (!isMissing(error)) {
          throw error;
        }
      }
      this.writers.delete(rootConversationId);
    }
    await this.read(rootConversationId);
    const cached = this.cached.get(rootConversationId);
    if (!cached) {
      return undefined;
    }
    const recovered = writerFrom(cached.recovered, cached.version, cached.path);
    this.writers.set(rootConversationId, recovered);
    return recovered.state;
  }

  async create(rootConversationId: string, location: ChangeHistory['location'], scope: ReadonlyArray<Checkout>): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    let existing: string | undefined;
    try {
      existing = await this.findPath(rootConversationId);
    } catch (error) {
      throw Object.assign(new Error('Conversation change history already exists', { cause: error }), { code: 'EEXIST' });
    }
    if (existing) {
      throw Object.assign(new Error('Conversation change history already exists'), { code: 'EEXIST' });
    }
    let path = this.path(rootConversationId);
    try {
      await lstat(path);
      path = join(this.directory, `~${rootDigest(rootConversationId)}.jsonl`);
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
    const temporary = join(this.directory, `.${randomUUID()}.tmp`);
    let created = false;
    try {
      const file = await open(temporary, 'wx');
      created = true;
      try {
        const record: ScopeRecord = { version: 1, type: 'scope', rootConversationId, location, scope, refNamespace: 'owned-v2' };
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

  async appendTimeline(rootConversationId: string, historyId: string, scope: ReadonlyArray<Checkout>): Promise<void> {
    await this.append(rootConversationId, { version: 1, type: 'timeline', historyId, scope });
  }

  async appendPoint(rootConversationId: string, historyId: string, point: ChangePoint): Promise<void> {
    await this.append(rootConversationId, { version: 1, type: 'point', historyId, point });
  }

  async appendAssociation(rootConversationId: string, association: ChildAssociation): Promise<void> {
    await this.append(rootConversationId, { version: 1, type: 'child', association });
  }

  async appendReleased(rootConversationId: string, storageId: string): Promise<void> {
    await this.append(rootConversationId, { version: 1, type: 'released', storageId });
  }

  async remove(rootConversationId: string): Promise<void> {
    const path = await this.findPath(rootConversationId);
    if (!path) {
      throw new Error('Conversation change history is unavailable');
    }
    const owner = await lstat(path, { bigint: true });
    if (!owner.isFile()) {
      throw new Error('Invalid conversation change history file');
    }
    for (const name of await readdir(this.directory)) {
      if (!/^\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.test(name)) {
        continue;
      }
      const temporary = join(this.directory, name);
      let candidate: BigIntStats;
      try {
        candidate = await lstat(temporary, { bigint: true });
      } catch (error) {
        if (isMissing(error)) {
          continue;
        }
        throw error;
      }
      if (candidate.isFile() && candidate.dev === owner.dev && candidate.ino === owner.ino) {
        await unlink(temporary);
      }
    }
    await unlink(path);
    this.cached.delete(rootConversationId);
    this.writers.delete(rootConversationId);
  }

  private async append(rootConversationId: string, record: AppendRecord): Promise<void> {
    await this.readForWrite(rootConversationId);
    const writer = this.writers.get(rootConversationId);
    if (!writer) {
      throw new Error('Conversation change history is unavailable or changed during recovery');
    }
    const path = writer.path;
    const file = await open(path, 'r+');
    try {
      const initial = await file.stat({ bigint: true });
      if (!sameVersion(initial, writer.version)) {
        throw new Error('Conversation change history changed before append');
      }
      assertAppendable(writer, record);
      const size = Number(initial.size);
      let cursor = size;
      let end = -1;
      while (cursor > 0 && end < 0) {
        const length = Math.min(cursor, 8192);
        const start = cursor - length;
        const chunk = Buffer.alloc(length);
        const { bytesRead } = await file.read(chunk, 0, length, start);
        if (bytesRead !== length) {
          throw new Error('Could not read conversation change history tail');
        }
        const newline = chunk.lastIndexOf(10);
        if (newline >= 0) {
          end = start + newline + 1;
        }
        cursor = start;
      }
      if (end < 0) {
        throw new Error('Incomplete conversation change history scope');
      }
      if (end !== size) {
        await file.truncate(end);
      }
      const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
      let written = 0;
      while (written < bytes.length) {
        const result = await file.write(bytes, written, bytes.length - written, end + written);
        if (!result.bytesWritten) {
          throw new Error('Could not append conversation change history');
        }
        written += result.bytesWritten;
      }
      await file.sync();
      const final = await file.stat({ bigint: true });
      if (final.dev !== initial.dev || final.ino !== initial.ino || final.size !== BigInt(end + bytes.length) || !sameVersion(final, await stat(path, { bigint: true }))) {
        throw new Error('Conversation change history changed during append');
      }
      const cached = this.cached.get(rootConversationId);
      if (cached && sameVersion(initial, cached.version)) {
        applyRecord(cached.recovered, record);
        cached.version = final;
        this.remember(rootConversationId, cached);
      } else {
        this.cached.delete(rootConversationId);
      }
      applyWriterRecord(writer, record);
      writer.version = final;
    } catch (error) {
      this.cached.delete(rootConversationId);
      this.writers.delete(rootConversationId);
      throw error;
    } finally {
      await file.close();
    }
  }
}
