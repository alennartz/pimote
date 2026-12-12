import { open, readFile, stat } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { buildContextEntries, parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ChangeHistoryAnchor, GetChangeTranscriptResponseData } from '../../../shared/dist/index.js';
import { mapContextEntries } from '../message-mapper.js';
import { projectChatEntries } from '../session-chat-posts.js';
import type { ChangeHistory, ChangePoint } from './log.js';

export interface TranscriptSource {
  rootSessionFile?: string;
  liveLeafId?: string | null;
  liveBranchIds?: ReadonlyArray<string>;
  liveChildBranchIds?: (source: NonNullable<ChangePoint['source']>) => ReadonlyArray<string> | undefined;
}

type Snapshot = { manager: SessionManager; persistedCurrent?: ReadonlySet<string> | null; validAncestry: Map<string, boolean>; turnOwners: Map<string, string | null> };
type ResolvedAnchor = { point: ChangePoint; snapshot: Snapshot; target: SessionEntry; turnEndEntryId?: string; current: boolean };

interface CachedSnapshot {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly snapshot: Snapshot | undefined;
}

const MAX_SNAPSHOT_CACHE_ENTRIES = 32;
const sharedSnapshotCache = new Map<string, CachedSnapshot>();

function sameSnapshotVersion(cached: CachedSnapshot, info: BigIntStats): boolean {
  return cached.dev === info.dev && cached.ino === info.ino && cached.size === info.size && cached.mtimeNs === info.mtimeNs && cached.ctimeNs === info.ctimeNs;
}

function rememberSnapshot(key: string, entry: CachedSnapshot): void {
  sharedSnapshotCache.delete(key);
  sharedSnapshotCache.set(key, entry);
  if (sharedSnapshotCache.size > MAX_SNAPSHOT_CACHE_ENTRIES) {
    const oldest = sharedSnapshotCache.keys().next().value;
    if (oldest !== undefined) {
      sharedSnapshotCache.delete(oldest);
    }
  }
}

function checkedBranch(manager: SessionManager, leaf: string | null): Array<SessionEntry> | undefined {
  const entries: Array<SessionEntry> = [];
  const seen = new Set<string>();
  let current = leaf;
  while (current !== null) {
    if (seen.has(current)) {
      return undefined;
    }
    seen.add(current);
    const entry = manager.getEntry(current);
    if (!entry || (typeof entry.parentId !== 'string' && entry.parentId !== null)) {
      return undefined;
    }
    entries.push(entry);
    current = entry.parentId;
  }
  return entries.reverse();
}

function hasValidAncestry(snapshot: Snapshot, entryId: string): boolean {
  const pending: Array<string> = [];
  const visited = new Set<string>();
  let current: string | null = entryId;
  let valid = false;
  while (current !== null) {
    const cached = snapshot.validAncestry.get(current);
    if (cached !== undefined) {
      valid = cached;
      break;
    }
    if (visited.has(current)) {
      break;
    }
    visited.add(current);
    pending.push(current);
    const entry = snapshot.manager.getEntry(current);
    if (!entry || (typeof entry.parentId !== 'string' && entry.parentId !== null)) {
      break;
    }
    current = entry.parentId;
  }
  if (current === null) {
    valid = true;
  }
  for (const id of pending) {
    snapshot.validAncestry.set(id, valid);
  }
  return valid;
}

function turnOwner(snapshot: Snapshot, entryId: string): string | null {
  const pending: Array<string> = [];
  let current: string | null = entryId;
  let owner: string | null = null;
  while (current !== null) {
    if (snapshot.turnOwners.has(current)) {
      owner = snapshot.turnOwners.get(current) ?? null;
      break;
    }
    const entry = snapshot.manager.getEntry(current);
    if (!entry) {
      break;
    }
    pending.push(current);
    if (entry.type === 'message' && (entry.message.role === 'assistant' || entry.message.role === 'user')) {
      owner = current;
      break;
    }
    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      break;
    }
    current = entry.parentId;
  }
  for (const id of pending) {
    snapshot.turnOwners.set(id, owner);
  }
  return owner;
}

function anchoredTurnLeaf(manager: SessionManager, target: SessionEntry): string {
  if (target.type !== 'message' || target.message.role !== 'assistant' || !Array.isArray(target.message.content)) {
    return target.id;
  }
  const remaining = new Set(target.message.content.flatMap((block) => (block.type === 'toolCall' && typeof block.id === 'string' ? [block.id] : [])));
  if (remaining.size === 0) {
    return target.id;
  }
  const children = new Map<string, Array<SessionEntry>>();
  for (const entry of manager.getEntries()) {
    if (typeof entry.parentId === 'string') {
      const siblings = children.get(entry.parentId) ?? [];
      siblings.push(entry);
      children.set(entry.parentId, siblings);
    }
  }
  let cursor = target.id;
  let leaf = cursor;
  const visited = new Set<string>([cursor]);
  while (remaining.size > 0) {
    const candidates = (children.get(cursor) ?? []).filter((entry) => {
      if (entry.type === 'compaction' || entry.type === 'branch_summary') {
        return false;
      }
      return entry.type !== 'message' || (entry.message.role === 'toolResult' && remaining.has(entry.message.toolCallId));
    });
    if (candidates.length !== 1 || visited.has(candidates[0].id)) {
      break;
    }
    const next = candidates[0];
    if (next.type === 'message' && next.message.role === 'toolResult') {
      remaining.delete(next.message.toolCallId);
      leaf = next.id;
    }
    visited.add(next.id);
    cursor = next.id;
  }
  return leaf;
}

/** Resolve recorded anchors against non-mutating Pi session snapshots. */
export class ChangeTranscriptReader {
  private readonly snapshots = new Map<string, Promise<Snapshot | undefined>>();
  private readonly branches = new Map<string, ReadonlySet<string> | null>();
  private readonly points: ReadonlyMap<number, ChangePoint>;

  constructor(
    private readonly history: ChangeHistory,
    private readonly source: TranscriptSource,
  ) {
    this.points = new Map(history.points.map((point) => [point.id, point]));
  }

  private snapshot(path: string, sessionId: string): Promise<Snapshot | undefined> {
    const key = JSON.stringify([path, sessionId]);
    const existing = this.snapshots.get(key);
    if (existing) {
      return existing;
    }
    const loading = this.loadSnapshot(path, sessionId);
    this.snapshots.set(key, loading);
    return loading;
  }

  private async loadSnapshot(path: string, sessionId: string): Promise<Snapshot | undefined> {
    const cacheKey = JSON.stringify([path, sessionId]);
    try {
      const before = await stat(path, { bigint: true });
      const cached = sharedSnapshotCache.get(cacheKey);
      if (cached && sameSnapshotVersion(cached, before)) {
        rememberSnapshot(cacheKey, cached);
        return cached.snapshot;
      }
      const entries = parseSessionEntries(await readFile(path, 'utf8'));
      const header = entries[0];
      const snapshot: Snapshot | undefined =
        header && header.type === 'session' && header.id === sessionId
          ? { manager: SessionManager.inMemory(undefined, undefined, entries), validAncestry: new Map(), turnOwners: new Map() }
          : undefined;
      const after = await stat(path, { bigint: true }).catch(() => null);
      if (
        after &&
        before.dev === after.dev &&
        before.ino === after.ino &&
        before.size === after.size &&
        before.mtimeNs === after.mtimeNs &&
        before.ctimeNs === after.ctimeNs
      ) {
        rememberSnapshot(cacheKey, {
          dev: after.dev,
          ino: after.ino,
          size: after.size,
          mtimeNs: after.mtimeNs,
          ctimeNs: after.ctimeNs,
          snapshot,
        });
      }
      return snapshot;
    } catch {
      sharedSnapshotCache.delete(cacheKey);
      return undefined;
    }
  }

  private currentBranch(path: string, anchor: NonNullable<ChangePoint['source']>, snapshot: Snapshot): ReadonlySet<string> | undefined {
    const key = JSON.stringify([path, anchor.sessionId, anchor.childPath]);
    if (this.branches.has(key)) {
      return this.branches.get(key) ?? undefined;
    }
    let current: ReadonlySet<string> | undefined;
    try {
      const isRoot = anchor.sessionId === this.history.rootSessionId;
      const liveBranch = isRoot ? this.source.liveBranchIds : this.source.liveChildBranchIds?.(anchor);
      if (liveBranch !== undefined) {
        current = new Set(liveBranch);
      } else if (isRoot && this.source.liveLeafId !== undefined) {
        const branch = checkedBranch(snapshot.manager, this.source.liveLeafId);
        current = branch ? new Set(branch.map((entry) => entry.id)) : undefined;
      } else {
        if (snapshot.persistedCurrent === undefined) {
          const branch = checkedBranch(snapshot.manager, snapshot.manager.getLeafId());
          snapshot.persistedCurrent = branch ? new Set(branch.map((entry) => entry.id)) : null;
        }
        current = snapshot.persistedCurrent ?? undefined;
      }
    } catch {
      current = undefined;
    }
    this.branches.set(key, current ?? null);
    return current;
  }

  private async resolve(pointId: number): Promise<ResolvedAnchor | undefined> {
    const point = this.points.get(pointId);
    if (!point) {
      throw new RangeError('Unknown history point');
    }
    const anchor = point.source;
    if (!anchor) {
      return undefined;
    }
    const path = anchor.sessionId === this.history.rootSessionId ? this.source.rootSessionFile : anchor.sessionFile;
    if (!path) {
      return undefined;
    }
    const snapshot = await this.snapshot(path, anchor.sessionId);
    if (!snapshot) {
      return undefined;
    }
    const current = this.currentBranch(path, anchor, snapshot);
    if (!current) {
      return undefined;
    }
    const target = snapshot.manager.getEntry(anchor.messageEntryId);
    if (!target || target.type !== 'message' || !hasValidAncestry(snapshot, anchor.messageEntryId)) {
      return undefined;
    }
    let turnEndEntryId: string | undefined;
    try {
      if ('turnEndEntryId' in anchor && anchor.turnEndEntryId !== undefined) {
        if (
          typeof anchor.turnEndEntryId !== 'string' ||
          target.message.role !== 'assistant' ||
          !hasValidAncestry(snapshot, anchor.turnEndEntryId) ||
          turnOwner(snapshot, anchor.turnEndEntryId) !== target.id
        ) {
          return undefined;
        }
        turnEndEntryId = anchor.turnEndEntryId;
      }
      if (!mapContextEntries([target]).some((message) => message.entryId === anchor.messageEntryId)) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    return { point, snapshot, target, turnEndEntryId, current: current.has(turnEndEntryId ?? anchor.messageEntryId) };
  }

  async anchor(pointId: number): Promise<ChangeHistoryAnchor> {
    const point = this.points.get(pointId);
    if (!point) {
      throw new RangeError('Unknown history point');
    }
    if (!point.source) {
      return { kind: 'none' };
    }
    const resolved = await this.resolve(pointId);
    if (!resolved) {
      return { kind: 'unavailable' };
    }
    const anchor: Extract<ChangeHistoryAnchor, { kind: 'available' }> = {
      kind: 'available',
      sessionId: point.source.sessionId,
      entryId: point.source.messageEntryId,
      branch: resolved.current ? 'current' : 'abandoned',
    };
    if (resolved.turnEndEntryId !== undefined) {
      anchor.turnEndEntryId = resolved.turnEndEntryId;
    }
    return anchor;
  }

  async read(pointId: number): Promise<GetChangeTranscriptResponseData> {
    const resolved = await this.resolve(pointId);
    if (!resolved || !resolved.point.source) {
      return { kind: 'unavailable' };
    }
    const anchor = resolved.point.source;
    try {
      const manager = resolved.snapshot.manager;
      const leaf = resolved.turnEndEntryId ?? anchoredTurnLeaf(manager, resolved.target);
      const branch = checkedBranch(manager, leaf);
      if (!branch) {
        return { kind: 'unavailable' };
      }
      const context = buildContextEntries(manager.getEntries(), leaf);
      const entries = anchor.sessionId === this.history.rootSessionId ? projectChatEntries(context, branch) : context;
      const messages = mapContextEntries(entries);
      if (!messages.some((message) => message.entryId === anchor.messageEntryId)) {
        return { kind: 'unavailable' };
      }
      return {
        kind: 'available',
        sessionId: anchor.sessionId,
        entryId: anchor.messageEntryId,
        branch: resolved.current ? 'current' : 'abandoned',
        messages,
      };
    } catch {
      return { kind: 'unavailable' };
    }
  }
}

export async function readChangeTranscript(history: ChangeHistory, pointId: number, source: TranscriptSource): Promise<GetChangeTranscriptResponseData> {
  return new ChangeTranscriptReader(history, source).read(pointId);
}

export async function matchesSessionFile(path: string, sessionId: string): Promise<boolean> {
  try {
    const file = await open(path, 'r');
    try {
      const decoder = new StringDecoder('utf8');
      const buffer = Buffer.allocUnsafe(4096);
      let pending = '';
      while (true) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        pending += bytesRead ? decoder.write(buffer.subarray(0, bytesRead)) : decoder.end();
        let newline = pending.indexOf('\n');
        while (newline !== -1 || (!bytesRead && pending.length > 0)) {
          const line = newline === -1 ? pending : pending.slice(0, newline);
          pending = newline === -1 ? '' : pending.slice(newline + 1);
          const entries = parseSessionEntries(line);
          if (entries.length > 0) {
            return entries[0]?.type === 'session' && entries[0].id === sessionId;
          }
          newline = pending.indexOf('\n');
        }
        if (!bytesRead) {
          return false;
        }
      }
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}
