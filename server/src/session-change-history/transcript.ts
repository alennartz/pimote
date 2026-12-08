import { readFile } from 'node:fs/promises';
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
}

type Snapshot = { manager: SessionManager; current: ReadonlySet<string> };
type ResolvedAnchor = { point: ChangePoint; manager: SessionManager; branch: Array<SessionEntry>; current: boolean };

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

/** Resolve recorded anchors against non-mutating Pi session snapshots. */
export class ChangeTranscriptReader {
  private readonly snapshots = new Map<string, Promise<Snapshot | undefined>>();

  constructor(
    private readonly history: ChangeHistory,
    private readonly source: TranscriptSource,
  ) {}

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
    try {
      const entries = parseSessionEntries(await readFile(path, 'utf8'));
      const header = entries[0];
      if (!header || header.type !== 'session' || header.id !== sessionId) {
        return undefined;
      }
      const manager = SessionManager.inMemory(undefined, undefined, entries);
      const isRoot = sessionId === this.history.rootSessionId;
      if (isRoot && this.source.liveBranchIds !== undefined) {
        return { manager, current: new Set(this.source.liveBranchIds) };
      }
      const leaf = isRoot && this.source.liveLeafId !== undefined ? this.source.liveLeafId : manager.getLeafId();
      const current = checkedBranch(manager, leaf);
      return current ? { manager, current: new Set(current.map((entry) => entry.id)) } : undefined;
    } catch {
      return undefined;
    }
  }

  private async resolve(pointId: number): Promise<ResolvedAnchor | undefined> {
    const point = this.history.points.find((item) => item.id === pointId);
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
    const target = snapshot.manager.getEntry(anchor.messageEntryId);
    if (!target || target.type !== 'message') {
      return undefined;
    }
    const branch = checkedBranch(snapshot.manager, anchor.messageEntryId);
    if (!branch) {
      return undefined;
    }
    try {
      if (!mapContextEntries([target]).some((message) => message.entryId === anchor.messageEntryId)) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    return { point, manager: snapshot.manager, branch, current: snapshot.current.has(anchor.messageEntryId) };
  }

  async anchor(pointId: number): Promise<ChangeHistoryAnchor> {
    const point = this.history.points.find((item) => item.id === pointId);
    if (!point) {
      throw new RangeError('Unknown history point');
    }
    if (!point.source) {
      return { kind: 'none' };
    }
    const resolved = await this.resolve(pointId);
    return resolved
      ? { kind: 'available', sessionId: point.source.sessionId, entryId: point.source.messageEntryId, branch: resolved.current ? 'current' : 'abandoned' }
      : { kind: 'unavailable' };
  }

  async read(pointId: number): Promise<GetChangeTranscriptResponseData> {
    const resolved = await this.resolve(pointId);
    if (!resolved || !resolved.point.source) {
      return { kind: 'unavailable' };
    }
    const anchor = resolved.point.source;
    try {
      const context = buildContextEntries(resolved.manager.getEntries(), anchor.messageEntryId);
      const entries = anchor.sessionId === this.history.rootSessionId ? projectChatEntries(context, resolved.branch) : context;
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
    const [header] = parseSessionEntries(await readFile(path, 'utf8'));
    return header?.type === 'session' && header.id === sessionId;
  } catch {
    return false;
  }
}
