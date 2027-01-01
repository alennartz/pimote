import { createReadStream } from 'node:fs';
import type { Stats } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { attachmentPreview } from '../../shared/dist/index.js';
import { mapWithConcurrency, raceSignal } from './concurrency.js';
import type { ConversationStore } from './conversation-store.js';
import { matchesSessionFile } from './session-file.js';

/**
 * One on-disk conversation's list metadata, derived by streaming each session file once and keeping
 * only what the list needs. Deliberately not pi's `SessionInfo`: that type
 * also materializes `allMessagesText` (every message's full text joined),
 * which no consumer of this listing reads.
 */
export interface ConversationSummary {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  parentSessionPath?: string;
  created: Date;
  modified: Date;
  messageCount: number;
  firstMessage: string;
  contributors?: ReadonlyArray<string>;
}

/**
 * The default session directory for a workspace. Mirrors pi's
 * `getDefaultSessionDir()` — not re-exported by the package root, so the
 * encoding is reproduced here: resolve the cwd, strip one leading separator,
 * turn remaining separators and colons into dashes, wrap in `--` under
 * `<agentDir>/sessions/`. If pi ever changes the encoding, listings would
 * come back empty; `sessionDirFor` is exported so tests can pin the format.
 */
export function sessionDirFor(cwd: string, agentDir: string = getAgentDir()): string {
  const home = homedir();
  const expanded = cwd === '~' ? home : cwd.startsWith('~/') ? join(home, cwd.slice(2)) : cwd;
  const resolved = resolve(expanded);
  const safePath = `--${resolved.replace(/^[/\\]/, '').replaceAll(/[/\\:]/g, '-')}--`;
  return join(agentDir, 'sessions', safePath);
}

interface CacheEntry {
  ino: number;
  mtimeMs: number;
  size: number;
  endedWithNewline: boolean;
  hasFirstMessage: boolean;
  lastActivity: number | undefined;
  /** null = parsed, not a session file (no header); remembered so it isn't re-read. */
  summary: ConversationSummary | null;
}

/** A parsed JSONL line. Only `id` is validated at parse time; consumers narrow
 *  the fields they use against the Pi session file contract. */
interface ParsedEntry {
  type?: unknown;
  id?: unknown;
  timestamp?: unknown;
  cwd?: unknown;
  parentSession?: unknown;
  name?: unknown;
  message?: unknown;
  submission?: unknown;
}

/** A parsed `message` entry's loosely-read fields. */
interface ParsedMessage {
  role?: unknown;
  content?: unknown;
  timestamp?: unknown;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is ReadonlyArray<unknown> {
  return Array.isArray(value);
}

function isParsedEntry(value: unknown): value is ParsedEntry {
  return isObject(value);
}

interface ParsedSessionHeader extends ParsedEntry {
  type: 'session';
  id: string;
}

function isParsedSessionHeader(entry: ParsedEntry): entry is ParsedSessionHeader {
  return entry.type === 'session' && typeof entry.id === 'string';
}

function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return 'code' in value && typeof value.code === 'string';
}

function parseLine(line: string): ParsedEntry | null {
  if (!line.trim()) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(line);
    return isParsedEntry(parsed) ? parsed : null;
  } catch {
    return null; // skip malformed lines
  }
}

function isMessageWithContent(message: unknown): message is ParsedMessage {
  // pi's helper throws on non-object messages. Deliberately total here: one
  // malformed entry must not reject a real session file (see `summarize`).
  if (typeof message !== 'object' || message === null || !('role' in message) || !('content' in message)) {
    return false;
  }
  return typeof message.role === 'string';
}

function collectContributor(entry: ParsedEntry, contributors: Set<string>): void {
  if (entry.type !== 'message' || !isObject(entry.submission) || !('username' in entry.submission) || typeof entry.submission.username !== 'string') {
    return;
  }
  if (isMessageWithContent(entry.message) && entry.message.role === 'user') {
    contributors.add(entry.submission.username);
  }
}

function extractTextContent(message: { content?: unknown }): string {
  const content = message.content;
  if (typeof content === 'string') {
    return attachmentPreview(content);
  }
  if (!isUnknownArray(content)) {
    return '';
  }
  const text = content
    .filter((block): block is { type: 'text'; text?: unknown } => isObject(block) && 'type' in block && block.type === 'text')
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join(' ');
  return attachmentPreview(text);
}

function activityTime(message: ParsedMessage, entryTimestamp: unknown): number | undefined {
  const messageTimestamp = message.timestamp;
  if (typeof messageTimestamp === 'number' && Number.isFinite(new Date(messageTimestamp).getTime())) {
    return messageTimestamp;
  }
  if (typeof entryTimestamp !== 'string' && typeof entryTimestamp !== 'number') {
    return undefined;
  }
  const entryTime = new Date(entryTimestamp).getTime();
  return Number.isNaN(entryTime) ? undefined : entryTime;
}

/**
 * Stream one session file and derive its summary — the SDK's `buildSessionInfo`
 * without `allMessagesText`, so one pass reads/parses each line once and keeps
 * scalars and distinct contributors.
 *
 * Three outcomes, deliberately not conflated: `null` means "not a Pi session
 * file" (no session header); a thrown error means the file could not be read
 * and must surface to the caller — a conversation whose summary is unknown may
 * never silently drop out of a strict listing (the boot GC allow-list runs on
 * exactly that guarantee); everything else is a summary. Malformed entries are
 * skipped rather than rejecting the file, diverging from the SDK's strict
 * parse on purpose: one bad line must not make a real conversation vanish from
 * listings and allow-lists.
 */
interface SummaryScanResult {
  summary: ConversationSummary | null;
  endedWithNewline: boolean;
  hasFirstMessage: boolean;
  lastActivity: number | undefined;
}

async function summarize(filePath: string, stats: Stats): Promise<SummaryScanResult> {
  const contributors = new Set<string>();
  let header: ParsedSessionHeader | null = null;
  let name: string | undefined;
  let messageCount = 0;
  let firstMessage = '';
  let lastActivity: number | undefined;
  let endedWithNewline = false;

  const input = createReadStream(filePath, { encoding: 'utf8' });
  input.on('data', (chunk: string | Buffer) => {
    if (typeof chunk === 'string' && chunk.length > 0) {
      endedWithNewline = chunk.charCodeAt(chunk.length - 1) === 10;
    }
  });
  try {
    const rl = createInterface({ input, crlfDelay: Infinity });
    for await (const line of rl) {
      const entry = parseLine(line);
      if (!entry) {
        continue;
      }
      if (!header) {
        // First parseable line must be a Pi session header; anything else means
        // this file is not a Pi session file.
        if (!isParsedSessionHeader(entry)) {
          return { summary: null, endedWithNewline, hasFirstMessage: false, lastActivity: undefined };
        }
        header = entry;
        continue;
      }
      collectContributor(entry, contributors);
      // Conversation name: latest session_info wins, including explicit clears.
      if (entry.type === 'session_info') {
        name = typeof entry.name === 'string' ? entry.name.trim() || undefined : undefined;
      }
      if (entry.type !== 'message') {
        continue;
      }
      messageCount++;
      const message = entry.message;
      if (!isMessageWithContent(message) || (message.role !== 'user' && message.role !== 'assistant')) {
        continue;
      }
      const activity = activityTime(message, entry.timestamp);
      if (activity !== undefined) {
        lastActivity = Math.max(lastActivity ?? 0, activity);
      }
      if (!firstMessage && message.role === 'user') {
        firstMessage = extractTextContent(message);
      }
    }
  } finally {
    input.destroy();
  }
  if (!header) {
    return { summary: null, endedWithNewline, hasFirstMessage: false, lastActivity: undefined };
  }

  const headerTime = typeof header.timestamp === 'string' ? new Date(header.timestamp).getTime() : Number.NaN;
  const created = Number.isNaN(headerTime) ? stats.mtime : new Date(headerTime);
  const modified = lastActivity !== undefined && lastActivity > 0 ? new Date(lastActivity) : created;

  return {
    summary: {
      path: filePath,
      id: header.id,
      ...(contributors.size && { contributors: [...contributors] }),
      cwd: typeof header.cwd === 'string' ? header.cwd : '',
      name,
      parentSessionPath: typeof header.parentSession === 'string' ? header.parentSession : undefined,
      created,
      modified,
      messageCount,
      firstMessage: firstMessage || '(no messages)',
    },
    endedWithNewline,
    hasFirstMessage: firstMessage.length > 0,
    lastActivity,
  };
}

/** Incrementally parse newly appended JSONL lines from `previous.size` to EOF. */
async function summarizeTail(filePath: string, previous: CacheEntry & { summary: ConversationSummary }): Promise<SummaryScanResult> {
  const contributors = new Set(previous.summary.contributors);
  let name = previous.summary.name;
  let messageCount = previous.summary.messageCount;
  let firstMessage = previous.hasFirstMessage ? previous.summary.firstMessage : '';
  let lastActivity = previous.lastActivity;
  let endedWithNewline = previous.endedWithNewline;

  const input = createReadStream(filePath, { encoding: 'utf8', start: previous.size });
  input.on('data', (chunk: string | Buffer) => {
    if (typeof chunk === 'string' && chunk.length > 0) {
      endedWithNewline = chunk.charCodeAt(chunk.length - 1) === 10;
    }
  });
  try {
    const rl = createInterface({ input, crlfDelay: Infinity });
    for await (const line of rl) {
      const entry = parseLine(line);
      if (!entry) {
        continue;
      }
      collectContributor(entry, contributors);
      if (entry.type === 'session_info') {
        name = typeof entry.name === 'string' ? entry.name.trim() || undefined : undefined;
      }
      if (entry.type !== 'message') {
        continue;
      }
      messageCount++;
      const message = entry.message;
      if (!isMessageWithContent(message) || (message.role !== 'user' && message.role !== 'assistant')) {
        continue;
      }
      const activity = activityTime(message, entry.timestamp);
      if (activity !== undefined) {
        lastActivity = Math.max(lastActivity ?? 0, activity);
      }
      if (!firstMessage && message.role === 'user') {
        firstMessage = extractTextContent(message);
      }
    }
  } finally {
    input.destroy();
  }

  const created = previous.summary.created;
  const modified = lastActivity !== undefined && lastActivity > 0 ? new Date(lastActivity) : created;

  return {
    summary: {
      ...previous.summary,
      ...(contributors.size && { contributors: [...contributors] }),
      name,
      modified,
      messageCount,
      firstMessage: firstMessage || '(no messages)',
    },
    endedWithNewline,
    hasFirstMessage: firstMessage.length > 0,
    lastActivity,
  };
}

/** Options for `ConversationSummaryIndex.list`. */
export interface ConversationSummaryListOptions {
  /** Wait out an older in-flight scan before checking the directory again. */
  fresh?: boolean;
  /** Throw when any session file failed to read/parse instead of returning the
   *  partial listing — callers whose completeness is safety-critical (the boot
   *  GC allow-list) must never see a silently incomplete result. */
  failOnError?: boolean;
  /** Caller's interruption hook (DR-072). The caller races the shared fill
   *  and rejects at once on abort; the fill itself is shared single-flight
   *  work and always completes for the next reader. */
  signal?: AbortSignal;
}

interface WorkspaceListing {
  summaries: Array<ConversationSummary>;
  /** Per-file read/parse failures, surfaced by `list` but never cached. */
  errors: Array<unknown>;
}

/**
 * Per-file summary cache over a workspace's session directory.
 *
 * Conversation listings are pure functions of append-only `.jsonl` files, so a file
 * whose `(mtimeMs, size)` is unchanged since last time is served from cache —
 * a warm dashboard load stats ~600 files and parses only the ones that were
 * written since the previous list. This replaces calling pi's
 * `SessionManager.list()` per request, which re-read and re-parsed every line
 * of every session file (~700 MB here) on every dashboard load.
 *
 * No invalidation API: mtime+size is the invalidation, deletion is pruned by
 * each directory listing. Read/parse failures are never cached — only proven
 * outcomes ("summarized" or "not a session file") are — so a transient error
 * can never pin a conversation's omission until the file is touched. Process-
 * lifetime cache — the boot enumeration warms it before the first client can
 * connect.
 */
export class ConversationSummaryIndex {
  private readonly workspaces = new Map<string, Map<string, CacheEntry>>();
  private readonly inFlight = new Map<string, Promise<WorkspaceListing>>();

  constructor(
    private readonly agentDir?: string,
    readonly isTaskPath?: (path: string) => boolean,
    private readonly conversations?: ConversationStore,
  ) {}

  async isActiveFile(id: string, path: string): Promise<boolean> {
    return this.conversations ? this.conversations.isActivePiFile(id, path) : true;
  }

  /**
   * Summaries for many workspaces in one pass, keyed by workspace path — the batch
   * entry for cross-workspace consumers (the workspace-listing conversation-derived
   * metadata pass), reusing this index's per-file (mtime, size) cache exactly
   * like `list`. Workspaces without a session directory contribute an empty list.
   */
  async listMany(workspacePaths: Array<string>): Promise<Map<string, Array<ConversationSummary>>> {
    const listings = await mapWithConcurrency(workspacePaths, 10, (workspacePath) => this.list(workspacePath));
    return new Map(workspacePaths.map((workspacePath, index) => [workspacePath, listings[index]]));
  }

  /**
   * Summaries for every session file in the workspace's session directory, newest
   * first. Files that failed to read/parse are omitted from the result and
   * reported — thrown under `failOnError`, warned otherwise.
   */
  async list(workspacePath: string, options: ConversationSummaryListOptions = {}): Promise<Array<ConversationSummary>> {
    options.signal?.throwIfAborted();
    let promise = this.inFlight.get(workspacePath);
    if (options.fresh && promise) {
      await (options.signal ? raceSignal(promise, options.signal) : promise);
      promise = this.inFlight.get(workspacePath);
    }
    if (!promise) {
      promise = this.listWorkspace(workspacePath).finally(() => this.inFlight.delete(workspacePath));
      this.inFlight.set(workspacePath, promise);
    }
    const { summaries, errors } = options.signal ? await raceSignal(promise, options.signal) : await promise;
    options.signal?.throwIfAborted();
    if (errors.length > 0) {
      if (options.failOnError) {
        throw new Error(`Failed to read ${errors.length} session file(s) in ${workspacePath}`, { cause: errors[0] });
      }
      for (const error of errors) {
        console.warn(`[ConversationSummaryIndex] failed to read a session file in ${workspacePath}:`, error);
      }
    }
    if (!this.conversations) {
      return summaries;
    }
    const active = await mapWithConcurrency(summaries, 10, ({ id, path }) => this.isActiveFile(id, path));
    return summaries.filter((_, index) => active[index]);
  }

  private async listWorkspace(workspacePath: string): Promise<WorkspaceListing> {
    const dir = sessionDirFor(workspacePath, this.agentDir);
    const task = this.isTaskPath?.(workspacePath);
    let names: Array<string>;
    try {
      names = await readdir(dir);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        this.workspaces.delete(workspacePath);
        return { summaries: [], errors: [] };
      }
      throw error;
    }

    const files = names.filter((name) => name.endsWith('.jsonl')).map((name) => join(dir, name));
    const live = new Set(files);
    const cache = this.workspaces.get(workspacePath) ?? new Map<string, CacheEntry>();

    const errors: Array<unknown> = [];
    const summaries = await mapWithConcurrency(files, 10, async (file) => {
      try {
        const stats = await stat(file);
        const hit = cache.get(file);
        if (hit && hit.mtimeMs === stats.mtimeMs && hit.size === stats.size && hit.ino === stats.ino) {
          return hit.summary;
        }
        const scanned =
          hit &&
          hit.summary !== null &&
          stats.ino > 0 &&
          hit.ino === stats.ino &&
          stats.size > hit.size &&
          hit.endedWithNewline &&
          (!task || (await matchesSessionFile(file, hit.summary.id, hit.summary.cwd)))
            ? await summarizeTail(file, { ...hit, summary: hit.summary })
            : await summarize(file, stats);
        cache.set(file, {
          ino: stats.ino,
          mtimeMs: stats.mtimeMs,
          size: stats.size,
          endedWithNewline: scanned.endedWithNewline,
          hasFirstMessage: scanned.hasFirstMessage,
          lastActivity: scanned.lastActivity,
          summary: scanned.summary,
        });
        return scanned.summary;
      } catch (error) {
        if (!isErrnoException(error) || error.code !== 'ENOENT') {
          errors.push(error);
        }
        return null;
      }
    });

    for (const key of Array.from(cache.keys())) {
      if (!live.has(key)) {
        cache.delete(key);
      }
    }
    this.workspaces.set(workspacePath, cache);

    // Pi encodes both a/b and a-b as a-b. A task requires an exact header
    // cwd in both directions; legacy non-task conversations can still be moved.
    const owned = summaries.filter((summary): summary is ConversationSummary => summary !== null && (summary.cwd === workspacePath || (!task && !this.isTaskPath?.(summary.cwd))));
    return { summaries: owned.sort((a, b) => b.modified.getTime() - a.modified.getTime()), errors };
  }
}
