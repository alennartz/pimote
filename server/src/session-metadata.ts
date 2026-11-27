import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface SessionMetadataEntry {
  archived?: boolean;
  archivedAt?: string;
}

interface SessionMetadataFile {
  version: 1;
  sessions: Record<string, SessionMetadataEntry>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isMetadataEntry(value: unknown): value is SessionMetadataEntry {
  if (!isRecord(value)) {
    return false;
  }
  const archived = 'archived' in value ? value.archived : undefined;
  const archivedAt = 'archivedAt' in value ? value.archivedAt : undefined;
  return (archived === undefined || typeof archived === 'boolean') && (archivedAt === undefined || typeof archivedAt === 'string');
}

function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  if (!isRecord(value)) {
    return false;
  }
  return 'code' in value && typeof value.code === 'string';
}

export class FileSessionMetadataStore {
  private sessions = new Map<string, SessionMetadataEntry>();
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async initialize(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      const entries = isRecord(parsed) && isRecord(parsed.sessions) ? parsed.sessions : {};
      this.sessions = new Map(Object.entries(entries).filter((entry): entry is [string, SessionMetadataEntry] => isMetadataEntry(entry[1])));
    } catch (error: unknown) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        this.sessions = new Map();
        return;
      }
      throw new Error('Failed to load session metadata', { cause: error });
    }
  }

  get(path: string): SessionMetadataEntry | undefined {
    const entry = this.sessions.get(path);
    return entry ? { ...entry } : undefined;
  }

  isArchived(path: string): boolean {
    return this.sessions.get(path)?.archived === true;
  }

  getArchivedLookup(paths: Array<string>): Map<string, boolean> {
    return new Map(paths.map((path) => [path, this.isArchived(path)]));
  }

  setArchived(path: string, archived: boolean): Promise<void> {
    return this.mutate(async (sessions) => {
      const existing = sessions.get(path) ?? {};
      if (archived) {
        sessions.set(path, {
          ...existing,
          archived: true,
          archivedAt: existing.archivedAt ?? new Date().toISOString(),
        });
      } else {
        if (Object.keys(existing).length === 0) {
          return;
        }
        sessions.delete(path);
      }
      await this.save(sessions);
      this.sessions = sessions;
    });
  }

  delete(path: string): Promise<void> {
    return this.mutate(async (sessions) => {
      if (!sessions.delete(path)) {
        return;
      }
      await this.save(sessions);
      this.sessions = sessions;
    });
  }

  private mutate(operation: (sessions: Map<string, SessionMetadataEntry>) => Promise<void>): Promise<void> {
    const current = this.mutationQueue.then(() => operation(new Map(this.sessions)));
    this.mutationQueue = current.catch(() => undefined);
    return current;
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
