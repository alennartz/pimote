import { stat, unlink } from 'node:fs/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { SessionSummaryIndex } from './session-summaries.js';
import type { SessionSummary } from './session-summaries.js';

/**
 * On-disk session records for folders.
 *
 * Pure session-record access — listing, resolution, rename, delete — served by
 * the per-file summary cache; no folder discovery lives here. Folder sets come
 * from the caller (config roots, RepoIndex, the folder registry); this holder
 * only answers "which sessions does this folder have on disk".
 */

export interface SessionRecordOptions {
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

export class SessionRecords {
  constructor(private readonly summaries: SessionSummaryIndex = new SessionSummaryIndex()) {}

  /**
   * List raw pi session records for a given folder path.
   *
   * Served by the per-file summary cache: warm calls stat the session files
   * and parse only the ones written since the previous list, instead of
   * re-reading every session file's full history per request.
   */
  async listSessionRecords(folderPath: string, options: SessionRecordOptions = {}): Promise<Array<SessionSummary>> {
    try {
      return await this.summaries.list(folderPath, { failOnError: options.failOnError, signal: options.signal });
    } catch (error) {
      // An abort is never demoted to a partial result, regardless of
      // failOnError: the caller asked to stop, not for an empty listing.
      if (options.failOnError || isAbortError(error)) {
        throw error;
      }
      console.warn(`[SessionRecords] Failed to list sessions for ${folderPath}:`, error);
      return [];
    }
  }

  /**
   * Resolve a session ID to its file path within a folder.
   * Returns undefined if the session is not found.
   */
  async resolveSessionPath(folderPath: string, sessionId: string): Promise<string | undefined> {
    const piSessions = await this.listSessionRecords(folderPath);
    const match = piSessions.find((s) => s.id === sessionId);
    return match?.path;
  }

  /**
   * Persist a new display name for a session on disk.
   * Returns true if renamed, false if the session was not found or vanished
   * mid-operation: pi's `open()` silently no-ops when the file is gone (its
   * in-memory session never flushes without conversation), so the rename only
   * happened if the file is still there afterwards.
   */
  async renameSession(folderPath: string, sessionId: string, name: string): Promise<boolean> {
    const sessionPath = await this.resolveSessionPath(folderPath, sessionId);
    if (!sessionPath) {
      return false;
    }
    SessionManager.open(sessionPath).appendSessionInfo(name);
    try {
      await stat(sessionPath);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return false;
      }
      throw error;
    }
    return true;
  }

  /**
   * Delete a session file from disk.
   * Returns true if deleted (or already gone — deletion is idempotent), false
   * if the session was not found.
   */
  async deleteSession(folderPath: string, sessionId: string): Promise<boolean> {
    const sessionPath = await this.resolveSessionPath(folderPath, sessionId);
    if (!sessionPath) {
      return false;
    }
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

/** A session's on-disk record: the folder that owns it and its session file. */
export interface SessionRecordLocation {
  folderPath: string;
  sessionFilePath: string;
}

/**
 * Resolve a session id across known folders plus the manager root — the one
 * folderless lookup rule. Known folder records are searched first, manager-root
 * records alongside, deduplicated: the manager root is never a scan root, but
 * its persisted manager sessions resolve like any folder's. Folder sets come
 * from the caller; the manager root always participates.
 */
export async function resolveSessionAcrossFolders(
  sessionRecords: { resolveSessionPath: SessionRecords['resolveSessionPath'] },
  knownFolderPaths: Iterable<string>,
  managerRoot: string,
  sessionId: string,
): Promise<SessionRecordLocation | undefined> {
  const folders = new Set(knownFolderPaths);
  folders.add(managerRoot);
  for (const folderPath of folders) {
    const sessionFilePath = await sessionRecords.resolveSessionPath(folderPath, sessionId);
    if (sessionFilePath) {
      return { folderPath, sessionFilePath };
    }
  }
  return undefined;
}
