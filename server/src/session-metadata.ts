import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { HandoffOrigin } from '../../shared/dist/index.js';

export interface SessionMetadataEntry {
  archived?: boolean;
  archivedAt?: string;
  handedOffFrom?: HandoffOrigin;
}

interface SessionMetadataFile {
  version: 1;
  sessions: Record<string, SessionMetadataEntry>;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHandoffOrigin(value: unknown): value is HandoffOrigin {
  if (!isObject(value)) {
    return false;
  }
  const sessionId = 'sessionId' in value ? value.sessionId : undefined;
  const entryId = 'entryId' in value ? value.entryId : undefined;
  const title = 'title' in value ? value.title : undefined;
  return typeof sessionId === 'string' && sessionId.length > 0 && (entryId === undefined || typeof entryId === 'string') && (title === undefined || typeof title === 'string');
}

function isMetadataEntry(value: unknown): value is SessionMetadataEntry {
  if (!isObject(value)) {
    return false;
  }
  const archived = 'archived' in value ? value.archived : undefined;
  const archivedAt = 'archivedAt' in value ? value.archivedAt : undefined;
  const handedOffFrom = 'handedOffFrom' in value ? value.handedOffFrom : undefined;
  return (
    (archived === undefined || typeof archived === 'boolean') &&
    (archivedAt === undefined || typeof archivedAt === 'string') &&
    (handedOffFrom === undefined || isHandoffOrigin(handedOffFrom))
  );
}

function parseMetadataEntries(value: unknown): Map<string, SessionMetadataEntry> {
  const sessions = new Map<string, SessionMetadataEntry>();
  if (!isObject(value)) {
    return sessions;
  }
  for (const path of Object.keys(value)) {
    const entry: unknown = Object.getOwnPropertyDescriptor(value, path)?.value;
    if (isMetadataEntry(entry)) {
      sessions.set(resolve(path), entry);
    }
  }
  return sessions;
}

function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  if (!isObject(value)) {
    return false;
  }
  return 'code' in value && typeof value.code === 'string';
}

interface PendingMutation {
  apply: (sessions: Map<string, SessionMetadataEntry>) => boolean;
  resolve: () => void;
  reject: (error: unknown) => void;
}

export class FileSessionMetadataStore {
  private sessions = new Map<string, SessionMetadataEntry>();
  private pendingMutations: Array<PendingMutation> = [];
  private flushScheduled = false;
  private flushInFlight = false;

  constructor(private readonly filePath: string) {}

  async initialize(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      const entries: unknown = isObject(parsed) && 'sessions' in parsed ? parsed.sessions : undefined;
      this.sessions = parseMetadataEntries(entries);
    } catch (error: unknown) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        this.sessions = new Map();
        return;
      }
      throw new Error('Failed to load session metadata', { cause: error });
    }
  }

  get(path: string): SessionMetadataEntry | undefined {
    const entry = this.sessions.get(resolve(path));
    return entry ? { ...entry } : undefined;
  }

  isArchived(path: string): boolean {
    return this.sessions.get(resolve(path))?.archived === true;
  }

  getArchivedLookup(paths: Array<string>): Map<string, boolean> {
    return new Map(paths.map((path) => [path, this.isArchived(path)]));
  }

  getHandedOffFrom(path: string): HandoffOrigin | undefined {
    const origin = this.sessions.get(resolve(path))?.handedOffFrom;
    return origin ? { ...origin } : undefined;
  }

  setHandedOffFrom(path: string, handedOffFrom: HandoffOrigin): Promise<void> {
    const key = resolve(path);
    return this.enqueueMutation((sessions) => {
      const existing = sessions.get(key);
      sessions.set(key, { ...existing, handedOffFrom: { ...handedOffFrom } });
      return true;
    });
  }

  setArchived(path: string, archived: boolean): Promise<void> {
    return this.setArchivedMany([path], archived);
  }

  /** A task's archive flags move together in one metadata-file replacement. */
  setArchivedMany(paths: ReadonlyArray<string>, archived: boolean): Promise<void> {
    const keys = paths.map((path) => resolve(path));
    return this.enqueueMutation((sessions) => {
      const now = new Date().toISOString();
      let dirty = false;
      for (const key of keys) {
        if (archived) {
          const existing = sessions.get(key);
          sessions.set(key, { ...existing, archived: true, archivedAt: existing?.archivedAt ?? now });
          dirty = true;
        } else {
          const existing = sessions.get(key);
          if (!existing) {
            continue;
          }
          if (existing.handedOffFrom) {
            if (existing.archived || existing.archivedAt !== undefined) {
              sessions.set(key, { handedOffFrom: existing.handedOffFrom });
              dirty = true;
            }
          } else if (sessions.delete(key)) {
            dirty = true;
          }
        }
      }
      return dirty;
    });
  }

  delete(path: string): Promise<void> {
    const key = resolve(path);
    return this.enqueueMutation((sessions) => sessions.delete(key));
  }

  private enqueueMutation(apply: (sessions: Map<string, SessionMetadataEntry>) => boolean): Promise<void> {
    return new Promise<void>((resolveMutation, rejectMutation) => {
      this.pendingMutations.push({ apply, resolve: resolveMutation, reject: rejectMutation });
      if (!this.flushScheduled && !this.flushInFlight) {
        this.flushScheduled = true;
        queueMicrotask(() => {
          this.flushScheduled = false;
          void this.drainMutations();
        });
      }
    });
  }

  private async drainMutations(): Promise<void> {
    if (this.flushInFlight) {
      return;
    }
    this.flushInFlight = true;
    try {
      while (this.pendingMutations.length > 0) {
        const batch = this.pendingMutations;
        this.pendingMutations = [];
        const draft = new Map(this.sessions);
        let dirty = false;
        for (const item of batch) {
          if (item.apply(draft)) {
            dirty = true;
          }
        }
        if (!dirty) {
          for (const item of batch) {
            item.resolve();
          }
          continue;
        }
        try {
          await this.save(draft);
          this.sessions = draft;
          for (const item of batch) {
            item.resolve();
          }
        } catch (error) {
          for (const item of batch) {
            item.reject(error);
          }
        }
      }
    } finally {
      this.flushInFlight = false;
    }
  }

  private async save(sessions: Map<string, SessionMetadataEntry>): Promise<void> {
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      const tmpPath = this.filePath + '.tmp';
      const payload: SessionMetadataFile = {
        version: 1,
        sessions: Object.fromEntries(sessions.entries()),
      };
      await writeFile(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      await rename(tmpPath, this.filePath);
    } catch (error) {
      throw new Error('Failed to save session metadata', { cause: error });
    }
  }
}
