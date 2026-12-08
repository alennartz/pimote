import { readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { SubagentTurnSource } from '@pimote/sdk/subagents';
import type { FolderRegistry } from '../folder-registry.js';
import { runRecorderGit } from '../git-process.js';
import type { SessionRecords } from '../session-records.js';
import { captureCheckout, discoverCheckouts } from './git.js';
import type { Checkout, GitObservation } from './git.js';
import { HistoryLog, validateRootSessionId } from './log.js';
import type { ChangeHistory } from './log.js';

export type { ChangeHistory, ChangePoint } from './log.js';

async function storageMatches(checkout: Checkout): Promise<boolean> {
  try {
    const info = await stat(checkout.commonGitDir, { bigint: true });
    return `${info.dev}:${info.ino}:${info.birthtimeNs}` === checkout.identity.commonGitDir;
  } catch {
    return false;
  }
}

function refPrefix(rootSessionId: string): string {
  validateRootSessionId(rootSessionId);
  const component = rootSessionId.includes('..') || rootSessionId.endsWith('.lock') ? rootSessionId.replaceAll('.', '%2E') : rootSessionId;
  return `refs/pimote/session-history/${component}/`;
}

export interface RecorderRoot {
  readonly cwd: string;
  readonly sessionFilePath?: string;
}

export interface SessionChangeRecorderOptions {
  readonly stateDir: string;
  readonly folders: Pick<FolderRegistry, 'listLazy'>;
  readonly sessionRecords: Pick<SessionRecords, 'listSessionRecords'>;
  readonly isActive?: (rootSessionId: string) => boolean;
  readonly captureCheckout?: typeof captureCheckout;
}

export class SessionChangeRecorder {
  private readonly log: HistoryLog;
  private readonly rootQueues = new Map<string, Promise<void>>();
  private readonly gitQueues = new Map<string, Promise<void>>();

  constructor(private readonly options: SessionChangeRecorderOptions) {
    this.log = new HistoryLog(options.stateDir);
  }

  private serialize<T>(queues: Map<string, Promise<void>>, key: string, operation: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    queues.set(key, settled);
    void settled.then(() => {
      if (queues.get(key) === settled) {
        queues.delete(key);
      }
    });
    return result;
  }

  private enqueue<T>(rootSessionId: string, operation: () => Promise<T>): Promise<T> {
    try {
      validateRootSessionId(rootSessionId);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.serialize(this.rootQueues, rootSessionId, operation);
  }

  async ensureBaseline(rootSessionId: string, cwd: string, sessionFilePath?: string): Promise<void> {
    await this.enqueue(rootSessionId, () => this.recordBaseline(rootSessionId, { cwd, sessionFilePath })).catch((error: unknown) =>
      console.warn('[session-change-history] Baseline failed:', error),
    );
  }

  async capture(rootSessionId: string, source: SubagentTurnSource, root: RecorderRoot): Promise<void> {
    await this.enqueue(rootSessionId, async () => {
      const history = await this.log.read(rootSessionId);
      if (!history || !history.points.length) {
        await this.recordBaseline(rootSessionId, root);
      } else {
        await this.appendPoint(history, source);
      }
    }).catch((error: unknown) => console.warn('[session-change-history] Capture failed:', error));
  }

  private async recordBaseline(rootSessionId: string, root: RecorderRoot): Promise<void> {
    let history = await this.log.read(rootSessionId);
    if (!history) {
      const scope = await discoverCheckouts(root.cwd, this.options.folders);
      if (!scope.length) {
        return;
      }
      await this.log.create(rootSessionId, { folderPath: root.cwd, sessionFilePath: root.sessionFilePath }, scope);
      history = await this.log.read(rootSessionId);
    }
    if (history && history.points.length === 0) {
      await this.appendPoint(history, null);
    }
  }

  async read(rootSessionId: string): Promise<ChangeHistory | undefined> {
    return this.enqueue(rootSessionId, async () => {
      const history = await this.log.read(rootSessionId);
      if (!history) {
        return undefined;
      }
      const availability = await Promise.all(history.scope.map(async (checkout) => ({ id: checkout.id, available: await storageMatches(checkout) })));
      const missing = availability.filter((item) => !item.available);
      if (!missing.length) {
        return history;
      }
      return {
        ...history,
        points: history.points.map((point) => ({
          ...point,
          observations: { ...point.observations, ...Object.fromEntries(missing.map(({ id }) => [id, { kind: 'unavailable' as const }])) },
        })),
      };
    });
  }

  async delete(rootSessionId: string): Promise<void> {
    await this.enqueue(rootSessionId, () => this.deleteHistory(rootSessionId)).catch((error: unknown) => console.warn('[session-change-history] Ref cleanup failed:', error));
  }

  async cleanupOrphans(): Promise<void> {
    try {
      let names: Array<string>;
      try {
        names = await readdir(this.log.directory);
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
          return;
        }
        throw error;
      }
      const candidates: Array<string> = [];
      for (const name of names) {
        if (!name.endsWith('.jsonl')) {
          continue;
        }
        const id = name.slice(0, -6);
        const history = await this.read(id);
        if (history && (await this.isOrphan(history))) {
          candidates.push(id);
        }
      }
      for (const id of candidates) {
        await this.enqueue(id, async () => {
          const history = await this.log.read(id);
          if (history && (await this.isOrphan(history))) {
            await this.deleteHistory(id);
          }
        }).catch((error: unknown) => console.warn('[session-change-history] Orphan cleanup failed:', error));
      }
    } catch (error) {
      console.warn('[session-change-history] Orphan scan incomplete:', error);
    }
  }

  private async isOrphan(history: ChangeHistory): Promise<boolean> {
    const { folderPath, sessionFilePath } = history.location;
    if (!sessionFilePath || this.options.isActive?.(history.rootSessionId)) {
      return false;
    }
    const records = await this.options.sessionRecords.listSessionRecords(folderPath, { failOnError: true });
    if (records.some((record) => record.id === history.rootSessionId || record.path === sessionFilePath)) {
      return false;
    }
    try {
      await stat(sessionFilePath);
      return false;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        return !this.options.isActive?.(history.rootSessionId);
      }
      throw error;
    }
  }

  private async deleteHistory(rootSessionId: string): Promise<void> {
    const history = await this.log.read(rootSessionId);
    if (!history) {
      return;
    }
    const repositories = new Map(history.scope.map((checkout) => [checkout.commonGitDir, checkout]));
    for (const checkout of repositories.values()) {
      await this.serialize(this.gitQueues, checkout.commonGitDir, () => this.releaseRefs(rootSessionId, checkout));
    }
    await unlink(this.log.path(rootSessionId));
  }

  private async releaseRefs(rootSessionId: string, checkout: Checkout): Promise<void> {
    if (!(await storageMatches(checkout))) {
      throw new Error('Git storage changed');
    }
    const prefix = refPrefix(rootSessionId);
    const options = { gitDir: checkout.commonGitDir, objectDirectory: join(checkout.commonGitDir, 'objects') };
    const refs = (await runRecorderGit(checkout.commonGitDir, ['for-each-ref', '--format=%(refname)', prefix], options)).toString('utf8').split('\n').filter(Boolean);
    for (const ref of refs) {
      if (!ref.startsWith(prefix)) {
        throw new Error('Invalid history ref');
      }
      await runRecorderGit(checkout.commonGitDir, ['update-ref', '-d', ref], options);
    }
  }

  private async appendPoint(history: ChangeHistory, source: SubagentTurnSource | null): Promise<void> {
    const observations: Record<string, GitObservation> = {};
    for (const checkout of history.scope) {
      observations[checkout.id] = await this.captureAndRetain(history.rootSessionId, checkout);
    }
    await this.log.append(history.rootSessionId, {
      id: history.points.length + 1,
      timestamp: new Date().toISOString(),
      source,
      observations,
    });
  }

  private async captureAndRetain(rootSessionId: string, checkout: Checkout): Promise<GitObservation> {
    return this.serialize(this.gitQueues, checkout.commonGitDir, async () => {
      try {
        const observation = await (this.options.captureCheckout ?? captureCheckout)(checkout);
        if (observation.kind === 'unavailable') {
          return observation;
        }
        await runRecorderGit(checkout.commonGitDir, ['update-ref', `${refPrefix(rootSessionId)}${observation.tree}`, observation.tree], {
          gitDir: checkout.commonGitDir,
          objectDirectory: join(checkout.commonGitDir, 'objects'),
        });
        return observation;
      } catch (error) {
        console.warn('[session-change-history] Checkout capture failed:', error);
        return { kind: 'unavailable' };
      }
    });
  }
}
