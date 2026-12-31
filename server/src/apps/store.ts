import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AppStoreFile, CaddyGatewayConfig, PersistedAppRecord } from './types.js';
import { parseCaddyGatewayConfig } from './validation.js';

export interface AppStore {
  read(): Promise<AppStoreFile>;
  write(file: AppStoreFile): Promise<void>;
}

export interface AppGatewayStore {
  read(): Promise<Array<CaddyGatewayConfig>>;
  write(gateways: ReadonlyArray<CaddyGatewayConfig>): Promise<void>;
}

function isPlainObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isUnsupportedDirectorySync(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EINVAL' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS' || code === 'EISDIR';
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') {
    return;
  }
  let dir;
  try {
    dir = await open(directory, 'r');
  } catch (error) {
    if (isUnsupportedDirectorySync(error)) {
      return;
    }
    throw error;
  }
  try {
    try {
      await dir.sync();
    } catch (error) {
      if (!isUnsupportedDirectorySync(error)) {
        throw error;
      }
    }
  } finally {
    await dir.close();
  }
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
    (!('createdByConversationId' in value) || value.createdByConversationId === undefined || typeof value.createdByConversationId === 'string') &&
    (!('workspacePath' in value) || value.workspacePath === undefined || typeof value.workspacePath === 'string')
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
      if (entry.createdByConversationId !== undefined) {
        app.createdByConversationId = entry.createdByConversationId;
      }
      if (entry.workspacePath !== undefined) {
        app.workspacePath = entry.workspacePath;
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

/** Records Caddy servers that can still contain Pimote routes. */
export class FileAppGatewayStore implements AppGatewayStore {
  constructor(private readonly filePath: string) {}

  async read(): Promise<Array<CaddyGatewayConfig>> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isMissingFileError(error)) {
        return [];
      }
      throw error;
    }
    const file: unknown = JSON.parse(raw);
    if (!isPlainObject(file) || !('version' in file) || file.version !== 1 || !('gateways' in file) || !Array.isArray(file.gateways)) {
      throw new Error(`Invalid Apps gateway store at ${this.filePath}`);
    }
    return file.gateways.map((value: unknown) => {
      if (
        !isPlainObject(value) ||
        !('caddyAdminUrl' in value) ||
        typeof value.caddyAdminUrl !== 'string' ||
        !('caddyListen' in value) ||
        typeof value.caddyListen !== 'string' ||
        !('caddyServerName' in value) ||
        typeof value.caddyServerName !== 'string'
      ) {
        throw new Error(`Invalid Apps gateway in ${this.filePath}`);
      }
      return parseCaddyGatewayConfig(value, this.filePath);
    });
  }

  async write(gateways: ReadonlyArray<CaddyGatewayConfig>): Promise<void> {
    const directory = dirname(this.filePath);
    await mkdir(directory, { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(`${JSON.stringify({ version: 1, gateways }, null, 2)}\n`, 'utf8');
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.filePath);
      await syncDirectory(directory);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
