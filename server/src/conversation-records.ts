import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open, stat, unlink } from 'node:fs/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { mapWithConcurrency } from './concurrency.js';
import { ConversationSummaryIndex } from './conversation-summaries.js';
import { matchesSessionFile } from './session-file.js';
import type { ConversationSummary } from './conversation-summaries.js';

const TAIL_READ_INITIAL_BYTES = 64 * 1024;
const TAIL_READ_MAX_BYTES = 1024 * 1024;
const RESOLVE_CONCURRENCY = 8;

interface TailEntryInfo {
  leafId: string | null;
  needsLegacyMigration: boolean;
  endsWithNewline: boolean;
}

interface ParsedTailEntry {
  found: boolean;
  leafId: string | null;
  needsLegacyMigration: boolean;
}

function parseLastEntryFromTail(tailText: string, startsAtFileBegin: boolean): ParsedTailEntry {
  const lines = tailText.split(/\r?\n/);
  const startIndex = startsAtFileBegin ? 0 : 1;
  for (let index = lines.length - 1; index >= startIndex; index--) {
    const trimmed = lines[index].trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || !('type' in parsed)) {
        continue;
      }
      if (parsed.type === 'session') {
        return { found: true, leafId: null, needsLegacyMigration: false };
      }
      if ('id' in parsed && typeof parsed.id === 'string' && parsed.id.length > 0) {
        return { found: true, leafId: parsed.id, needsLegacyMigration: false };
      }
      return { found: true, leafId: null, needsLegacyMigration: true };
    } catch {
      continue;
    }
  }
  return { found: false, leafId: null, needsLegacyMigration: false };
}

/**
 * Append a Pi-compatible `session_info` JSONL entry via async tail-read + O_APPEND
 * without loading the entire session file synchronously into memory.
 * Falls back to `SessionManager.open()` only for legacy v1 files lacking entry IDs
 * or unusually huge tail lines. Returns false if the file vanished (ENOENT).
 */
async function appendSessionInfoAsync(sessionPath: string, name: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(sessionPath, fsConstants.O_RDWR | fsConstants.O_APPEND);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }

  try {
    const fileStats = await fh.stat();
    const fileSize = fileStats.size;
    if (fileSize === 0) {
      await fh.close();
      fh = undefined;
      SessionManager.open(sessionPath).appendSessionInfo(name);
      return true;
    }

    let info: TailEntryInfo | undefined;
    let windowSize = Math.min(fileSize, TAIL_READ_INITIAL_BYTES);
    while (true) {
      const start = fileSize - windowSize;
      const buf = Buffer.allocUnsafe(windowSize);
      let totalRead = 0;
      while (totalRead < windowSize) {
        const { bytesRead } = await fh.read(buf, totalRead, windowSize - totalRead, start + totalRead);
        if (bytesRead === 0) {
          break;
        }
        totalRead += bytesRead;
      }
      const slice = buf.subarray(0, totalRead);
      const endsWithNewline = totalRead > 0 && slice[totalRead - 1] === 0x0a;
      const parsed = parseLastEntryFromTail(slice.toString('utf8'), start === 0);
      if (parsed.found) {
        info = { leafId: parsed.leafId, needsLegacyMigration: parsed.needsLegacyMigration, endsWithNewline };
        break;
      }
      if (start === 0 || windowSize >= TAIL_READ_MAX_BYTES) {
        break;
      }
      windowSize = Math.min(fileSize, windowSize * 4, TAIL_READ_MAX_BYTES);
    }

    if (!info || info.needsLegacyMigration) {
      await fh.close();
      fh = undefined;
      SessionManager.open(sessionPath).appendSessionInfo(name);
      return true;
    }

    const sanitizedName = name.replaceAll(/[\r\n]+/g, ' ').trim();
    let id = randomUUID().slice(0, 8);
    if (id === info.leafId) {
      id = randomUUID();
    }
    const entry = {
      type: 'session_info',
      id,
      parentId: info.leafId,
      timestamp: new Date().toISOString(),
      name: sanitizedName,
    };
    const prefix = info.endsWithNewline ? '' : '\n';
    await fh.write(`${prefix}${JSON.stringify(entry)}\n`, null, 'utf8');
    return true;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * On-disk conversation records for workspaces.
 *
 * Pure conversation-record access — listing, resolution, rename, delete — served by
 * the per-file summary cache; no workspace discovery lives here. Workspace sets come
 * from the caller (config roots, RepoIndex, the workspace registry); this holder
 * only answers "which conversations does this workspace have on disk".
 */

export interface ConversationRecordOptions {
  /** Do not reuse a scan started before a lifecycle transition. */
  fresh?: boolean;
  /** Throw on an I/O error instead of returning a partial result. */
  failOnError?: boolean;
  /** Caller's interruption hook: an aborted listing rejects — it never
   *  degrades to a partial (empty) result, which callers would read as data. */
  signal?: AbortSignal;
}

function isAbortError(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return 'name' in value && value.name === 'AbortError';
}

function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return 'code' in value && typeof value.code === 'string';
}

export class ConversationRecords {
  private readonly conversationIdCache = new Map<string, ConversationRecordLocation>();

  constructor(private readonly summaries: ConversationSummaryIndex = new ConversationSummaryIndex()) {}

  /**
   * List conversation records backed by Pi sessions for a given workspace path.
   *
   * Served by the per-file summary cache: warm calls stat the session files
   * and parse only the ones written since the previous list, instead of
   * re-reading every session file's full history per request.
   */
  async listConversationRecords(workspacePath: string, options: ConversationRecordOptions = {}): Promise<Array<ConversationSummary>> {
    try {
      const records = await this.summaries.list(workspacePath, options);
      for (const record of records) {
        this.conversationIdCache.set(record.id, { workspacePath, sessionFilePath: record.path });
      }
      return records;
    } catch (error) {
      // An abort is never demoted to a partial result, regardless of
      // failOnError: the caller asked to stop, not for an empty listing.
      if (options.failOnError || isAbortError(error)) {
        throw error;
      }
      console.warn(`[ConversationRecords] Failed to list conversations for ${workspacePath}:`, error);
      return [];
    }
  }

  /** Fast-path lookup for a previously indexed conversation id within `allowedWorkspaces`. */
  async resolveCachedLocation(conversationId: string, allowedWorkspaces: ReadonlySet<string>): Promise<ConversationRecordLocation | undefined> {
    const cached = this.conversationIdCache.get(conversationId);
    if (!cached || !allowedWorkspaces.has(cached.workspacePath)) {
      return undefined;
    }
    if (!(await this.summaries.isActiveFile(conversationId, cached.sessionFilePath))) {
      this.conversationIdCache.delete(conversationId);
      return undefined;
    }
    if (this.summaries.isTaskPath?.(cached.workspacePath)) {
      return (await matchesSessionFile(cached.sessionFilePath, conversationId, cached.workspacePath)) ? cached : undefined;
    }
    try {
      await stat(cached.sessionFilePath);
      return cached;
    } catch {
      this.conversationIdCache.delete(conversationId);
      return undefined;
    }
  }

  /**
   * Resolve a conversation ID to its file path within a workspace.
   * Returns undefined if the conversation is not found.
   */
  async resolveConversationPath(workspacePath: string, conversationId: string): Promise<string | undefined> {
    const piConversations = await this.listConversationRecords(workspacePath);
    const match = piConversations.find((s) => s.id === conversationId);
    return match?.path;
  }

  /**
   * Persist a new display name for a conversation on disk.
   * Returns true if renamed, false if the conversation was not found or vanished
   * mid-operation.
   */
  async renameConversation(workspacePath: string, conversationId: string, name: string): Promise<boolean> {
    const sessionPath = await this.resolveConversationPath(workspacePath, conversationId);
    if (!sessionPath) {
      return false;
    }
    const appended = await appendSessionInfoAsync(sessionPath, name);
    if (!appended) {
      this.conversationIdCache.delete(conversationId);
      return false;
    }
    try {
      await stat(sessionPath);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        this.conversationIdCache.delete(conversationId);
        return false;
      }
      throw error;
    }
    return true;
  }

  /**
   * Delete a session file from disk.
   * Returns true if deleted (or already gone — deletion is idempotent), false
   * if the conversation was not found.
   */
  async deleteConversation(workspacePath: string, conversationId: string): Promise<boolean> {
    const sessionPath = await this.resolveConversationPath(workspacePath, conversationId);
    if (!sessionPath) {
      return false;
    }
    this.conversationIdCache.delete(conversationId);
    try {
      await unlink(sessionPath);
    } catch (error) {
      // Deleted between resolution and unlink — the goal state is reached.
      if (!isErrnoException(error) || error.code !== 'ENOENT') {
        throw error;
      }
    }
    return true;
  }
}

/** A conversation's on-disk record: the workspace that owns it and its session file. */
export interface ConversationRecordLocation {
  workspacePath: string;
  sessionFilePath: string;
}

/**
 * Resolve a conversation id across known workspaces plus the manager root — the one
 * ID-only lookup rule. Known workspace records are searched first, manager-root
 * records alongside, deduplicated: the manager root is never a scan root, but
 * its persisted manager conversations resolve like any workspace's. Workspace sets come
 * from the caller; the manager root always participates.
 */
export async function resolveConversationAcrossWorkspaces(
  conversationRecords: { resolveConversationPath: ConversationRecords['resolveConversationPath']; resolveCachedLocation?: ConversationRecords['resolveCachedLocation'] },
  knownWorkspacePaths: Iterable<string>,
  managerRoot: string,
  conversationId: string,
): Promise<ConversationRecordLocation | undefined> {
  const workspaces = new Set(knownWorkspacePaths);
  workspaces.add(managerRoot);
  if (conversationRecords.resolveCachedLocation) {
    const cached = await conversationRecords.resolveCachedLocation(conversationId, workspaces);
    if (cached) {
      return cached;
    }
  }
  const indexedWorkspaces = [...workspaces].map((workspacePath, index) => ({ workspacePath, index }));
  let foundIndex = Number.POSITIVE_INFINITY;
  let found: ConversationRecordLocation | undefined;
  await mapWithConcurrency(indexedWorkspaces, RESOLVE_CONCURRENCY, async ({ workspacePath, index }) => {
    if (index > foundIndex) {
      return;
    }
    const sessionFilePath = await conversationRecords.resolveConversationPath(workspacePath, conversationId);
    if (sessionFilePath && index < foundIndex) {
      foundIndex = index;
      found = { workspacePath, sessionFilePath };
    }
  });
  return found;
}
