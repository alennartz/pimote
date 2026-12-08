import { mkdir, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SubagentTurnSource } from '@pimote/sdk/subagents';
import type { Checkout, GitObservation } from './git.js';

export interface ChangePoint {
  readonly id: number;
  readonly timestamp: string;
  readonly source: SubagentTurnSource | null;
  readonly observations: Readonly<Record<string, GitObservation>>;
}

export interface ChangeHistory {
  readonly rootSessionId: string;
  readonly location: { readonly folderPath: string; readonly sessionFilePath?: string };
  readonly scope: ReadonlyArray<Checkout>;
  readonly points: ReadonlyArray<ChangePoint>;
}

type ScopeRecord = {
  readonly version: 1;
  readonly type: 'scope';
  readonly rootSessionId: string;
  readonly location: ChangeHistory['location'];
  readonly scope: ReadonlyArray<Checkout>;
};

type PointRecord = { readonly version: 1; readonly type: 'point'; readonly point: ChangePoint };

function isScopeRecord(value: unknown): value is ScopeRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'type' in value &&
    value.type === 'scope' &&
    'rootSessionId' in value &&
    'scope' in value &&
    Array.isArray(value.scope)
  );
}

function isPointRecord(value: unknown): value is PointRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'type' in value &&
    value.type === 'point' &&
    'point' in value &&
    typeof value.point === 'object' &&
    value.point !== null &&
    'id' in value.point
  );
}

export function validateRootSessionId(rootSessionId: string): void {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(rootSessionId)) {
    throw new Error('Invalid root session ID');
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

export class HistoryLog {
  readonly directory: string;

  constructor(stateDir: string) {
    this.directory = join(stateDir, 'session-change-history');
  }

  path(rootSessionId: string): string {
    validateRootSessionId(rootSessionId);
    return join(this.directory, `${rootSessionId}.jsonl`);
  }

  async read(rootSessionId: string): Promise<ChangeHistory | undefined> {
    let content: string;
    try {
      content = await readFile(this.path(rootSessionId), 'utf8');
    } catch (error) {
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    }
    const end = content.lastIndexOf('\n');
    if (end < 0) {
      throw new Error('Incomplete session change history scope');
    }
    const records = content
      .slice(0, end + 1)
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const record: unknown = JSON.parse(line);
        return record;
      });
    const [scope, ...points] = records;
    if (!isScopeRecord(scope) || scope.rootSessionId !== rootSessionId) {
      throw new Error('Invalid session change history scope');
    }
    const result: Array<ChangePoint> = [];
    for (const record of points) {
      if (!isPointRecord(record) || record.point.id !== result.length + 1) {
        throw new Error('Invalid session change history point');
      }
      result.push(record.point);
    }
    return { rootSessionId, location: scope.location, scope: scope.scope, points: result };
  }

  async create(rootSessionId: string, location: ChangeHistory['location'], scope: ReadonlyArray<Checkout>): Promise<void> {
    const path = this.path(rootSessionId);
    await mkdir(this.directory, { recursive: true });
    const file = await open(path, 'wx');
    try {
      const record: ScopeRecord = { version: 1, type: 'scope', rootSessionId, location, scope };
      await file.writeFile(`${JSON.stringify(record)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
  }

  async append(rootSessionId: string, point: ChangePoint): Promise<void> {
    const file = await open(this.path(rootSessionId), 'r+');
    try {
      const size = (await file.stat()).size;
      let cursor = size;
      let end = -1;
      while (cursor > 0 && end < 0) {
        const length = Math.min(cursor, 8192);
        const start = cursor - length;
        const chunk = Buffer.alloc(length);
        await file.read(chunk, 0, length, start);
        const newline = chunk.lastIndexOf(10);
        if (newline >= 0) {
          end = start + newline + 1;
        }
        cursor = start;
      }
      if (end < 0) {
        throw new Error('Incomplete session change history scope');
      }
      if (end !== size) {
        await file.truncate(end);
      }
      const record: PointRecord = { version: 1, type: 'point', point };
      const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
      let written = 0;
      while (written < bytes.length) {
        const result = await file.write(bytes, written, bytes.length - written, end + written);
        if (!result.bytesWritten) {
          throw new Error('Could not append session change history');
        }
        written += result.bytesWritten;
      }
      await file.sync();
    } finally {
      await file.close();
    }
  }
}
