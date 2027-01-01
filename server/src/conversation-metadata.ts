import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export interface ConversationMetadataEntry {
  archived: boolean;
  archivedAt?: string;
  archivedBy?: string;
}

interface ConversationMetadataFile {
  version: 1;
  conversations: Record<string, ConversationMetadataEntry>;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMetadataEntry(value: unknown): value is ConversationMetadataEntry {
  if (!isObject(value)) {
    return false;
  }
  return (
    'archived' in value &&
    typeof value.archived === 'boolean' &&
    (!('archivedAt' in value) || typeof value.archivedAt === 'string') &&
    (!('archivedBy' in value) || typeof value.archivedBy === 'string')
  );
}

function parseMetadataEntries(value: unknown): Map<string, ConversationMetadataEntry> {
  const conversations = new Map<string, ConversationMetadataEntry>();
  if (!isObject(value)) {
    return conversations;
  }
  for (const path of Object.keys(value)) {
    const entry: unknown = Object.getOwnPropertyDescriptor(value, path)?.value;
    if (isMetadataEntry(entry)) {
      conversations.set(resolve(path), { archived: entry.archived, archivedAt: entry.archivedAt, archivedBy: entry.archivedBy });
    }
  }
  return conversations;
}

function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  if (!isObject(value)) {
    return false;
  }
  return 'code' in value && typeof value.code === 'string';
}

interface PendingMutation {
  apply: (conversations: Map<string, ConversationMetadataEntry>) => boolean;
  resolve: () => void;
  reject: (error: unknown) => void;
}

export class FileConversationMetadataStore {
  private conversations = new Map<string, ConversationMetadataEntry>();
  private pendingMutations: Array<PendingMutation> = [];
  private flushScheduled = false;
  private flushInFlight = false;

  constructor(private readonly filePath: string) {}

  async initialize(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      const entries: unknown = isObject(parsed) && 'conversations' in parsed ? parsed.conversations : undefined;
      this.conversations = parseMetadataEntries(entries);
    } catch (error: unknown) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        this.conversations = new Map();
        return;
      }
      throw new Error('Failed to load conversation metadata', { cause: error });
    }
  }

  get(path: string): ConversationMetadataEntry | undefined {
    const entry = this.conversations.get(resolve(path));
    return entry ? { ...entry } : undefined;
  }

  isArchived(path: string): boolean {
    return this.conversations.get(resolve(path))?.archived === true;
  }

  getArchivedLookup(paths: Array<string>): Map<string, boolean> {
    return new Map(paths.map((path) => [path, this.isArchived(path)]));
  }

  setArchived(path: string, archived: boolean, actor?: string): Promise<void> {
    return this.setArchivedMany([path], archived, actor);
  }

  /** A task's archive flags move together in one metadata-file replacement. */
  setArchivedMany(paths: ReadonlyArray<string>, archived: boolean, actor?: string): Promise<void> {
    const keys = paths.map((path) => resolve(path));
    return this.enqueueMutation((conversations) => {
      const now = new Date().toISOString();
      let dirty = false;
      for (const key of keys) {
        if (archived) {
          if (conversations.get(key)?.archived) {
            continue;
          }
          conversations.set(key, { archived: true, archivedAt: now, archivedBy: actor });
          dirty = true;
        } else if (conversations.delete(key)) {
          dirty = true;
        }
      }
      return dirty;
    });
  }

  delete(path: string): Promise<void> {
    const key = resolve(path);
    return this.enqueueMutation((conversations) => conversations.delete(key));
  }

  private enqueueMutation(apply: (conversations: Map<string, ConversationMetadataEntry>) => boolean): Promise<void> {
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
        const draft = new Map(this.conversations);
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
          this.conversations = draft;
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

  private async save(conversations: Map<string, ConversationMetadataEntry>): Promise<void> {
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      const tmpPath = this.filePath + '.tmp';
      const payload: ConversationMetadataFile = {
        version: 1,
        conversations: Object.fromEntries(conversations.entries()),
      };
      await writeFile(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      await rename(tmpPath, this.filePath);
    } catch (error) {
      throw new Error('Failed to save conversation metadata', { cause: error });
    }
  }
}
