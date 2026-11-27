import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AppStoreFile, PersistedAppRecord } from './types.js';

export interface AppStore {
  read(): Promise<AppStoreFile>;
  write(file: AppStoreFile): Promise<void>;
}

function isPlainObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isPersistedAppRecord(value: unknown): value is PersistedAppRecord {
  if (!isPlainObject(value)) {
    return false;
  }
  return (
    'slug' in value &&
    typeof value.slug === 'string' &&
    'title' in value &&
    typeof value.title === 'string' &&
    'target' in value &&
    typeof value.target === 'string' &&
    'createdAt' in value &&
    typeof value.createdAt === 'string' &&
    'updatedAt' in value &&
    typeof value.updatedAt === 'string' &&
    (!('description' in value) || value.description === undefined || typeof value.description === 'string') &&
    (!('icon' in value) || value.icon === undefined || typeof value.icon === 'string') &&
    (!('createdBySessionId' in value) || value.createdBySessionId === undefined || typeof value.createdBySessionId === 'string') &&
    (!('folderPath' in value) || value.folderPath === undefined || typeof value.folderPath === 'string')
  );
}

/** Durable JSON file store for global Apps (`apps.json`), written atomically via temp file + rename. */
export class FileAppStore implements AppStore {
  constructor(private readonly filePath: string) {}

  async read(): Promise<AppStoreFile> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isMissingFileError(error)) {
        return { version: 1, apps: [] };
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Failed to parse Apps store at ${this.filePath} as JSON`, { cause: error });
    }

    if (!isPlainObject(parsed)) {
      throw new Error(`Invalid Apps store at ${this.filePath}: expected an object`);
    }
    if (!('version' in parsed) || parsed.version !== 1 || !('apps' in parsed) || !Array.isArray(parsed.apps)) {
      throw new Error(`Unsupported Apps store format at ${this.filePath}`);
    }

    const apps: Array<PersistedAppRecord> = [];
    for (const entry of parsed.apps) {
      if (!isPersistedAppRecord(entry)) {
        throw new Error(`Invalid App record in ${this.filePath}`);
      }
      const app: PersistedAppRecord = {
        slug: entry.slug,
        title: entry.title,
        target: entry.target,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      };
      if (entry.description !== undefined) {
        app.description = entry.description;
      }
      if (entry.icon !== undefined) {
        app.icon = entry.icon;
      }
      if (entry.createdBySessionId !== undefined) {
        app.createdBySessionId = entry.createdBySessionId;
      }
      if (entry.folderPath !== undefined) {
        app.folderPath = entry.folderPath;
      }
      apps.push(app);
    }

    return { version: 1, apps };
  }

  async write(file: AppStoreFile): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    await rename(tmpPath, this.filePath);
  }
}
