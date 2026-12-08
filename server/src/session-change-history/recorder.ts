import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { SubagentTurnSource, SubagentTurnStartSource } from '@pimote/sdk/subagents';
import type { FolderRegistry } from '../folder-registry.js';
import { runRecorderGit } from '../git-process.js';
import { getGitScope } from '../git-scope.js';
import type { SessionRecords } from '../session-records.js';
import { captureCheckout, discoverCheckouts, resolveCwdCheckout, sameCheckout } from './git.js';
import type { Checkout, GitObservation } from './git.js';
import { HistoryLog, ROOT_HISTORY_ID, rootIdFromStorageName, rootRefComponent, validateRootSessionId } from './log.js';
import type { ChangeHistory, ChildAssociation, ChildHistoryTarget, HistoryLogState } from './log.js';

export type { ChangeHistory, ChangePoint, ChildHistoryTarget } from './log.js';

async function storageMatches(checkout: Checkout): Promise<boolean> {
  try {
    const info = await stat(checkout.commonGitDir, { bigint: true });
    return `${info.dev}:${info.ino}:${info.birthtimeNs}` === checkout.identity.commonGitDir;
  } catch {
    return false;
  }
}

function storageId(checkout: Checkout): string {
  return JSON.stringify([checkout.commonGitDir, checkout.identity.commonGitDir]);
}

function refPrefix(rootSessionId: string): string {
  return `refs/pimote/session-history/${rootRefComponent(rootSessionId)}/`;
}

export interface RecorderRoot {
  readonly cwd: string;
  readonly sessionFilePath?: string;
}

export interface HistorySummary {
  readonly id: string;
  readonly kind: 'root' | 'checkout';
  readonly checkouts: ReadonlyArray<{ readonly id: string; readonly label: string }>;
}

export interface SessionChangeRecorderOptions {
  readonly stateDir: string;
  readonly folders: Pick<FolderRegistry, 'readHistoryFolder'>;
  readonly sessionRecords: Pick<SessionRecords, 'listSessionRecords'>;
  readonly isActive?: (rootSessionId: string) => boolean;
  readonly captureCheckout?: typeof captureCheckout;
}

type ChildSource = SubagentTurnStartSource | SubagentTurnSource;

export class SessionChangeRecorder {
  private readonly log: HistoryLog;
  private readonly rootQueues = new Map<string, Promise<void>>();
  private readonly gitQueues = new Map<string, Promise<void>>();
  private readonly changeListeners = new Set<(rootSessionId: string, historyId: string) => void>();

  constructor(private readonly options: SessionChangeRecorderOptions) {
    this.log = new HistoryLog(options.stateDir);
  }

  getGitScope(cwd: string): ReturnType<typeof getGitScope> {
    return getGitScope(cwd, this.options.folders);
  }

  onChange(listener: (rootSessionId: string, historyId: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private publishChange(rootSessionId: string, historyId: string): void {
    for (const listener of this.changeListeners) {
      try {
        listener(rootSessionId, historyId);
      } catch (error) {
        console.warn('[session-change-history] Change listener failed:', error);
      }
    }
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

  async ensureChildBaseline(rootSessionId: string, source: SubagentTurnStartSource, root: RecorderRoot): Promise<void> {
    await this.enqueue(rootSessionId, async () => {
      const rootKnown = await this.attempt('Root baseline', () => this.recordBaseline(rootSessionId, root));
      await this.attempt('Child baseline', () => this.recordChildBoundary(rootSessionId, source, root, rootKnown));
    }).catch((error: unknown) => console.warn('[session-change-history] Child baseline failed:', error));
  }

  async capture(rootSessionId: string, source: SubagentTurnSource, root: RecorderRoot): Promise<void> {
    await this.enqueue(rootSessionId, async () => {
      const isChild = source.sessionId !== rootSessionId || (source.childPath?.length ?? 0) > 0;
      const sessionFile =
        isChild && !source.sessionFile ? (await this.log.read(rootSessionId))?.associations.find((item) => item.sessionId === source.sessionId)?.sessionFile : undefined;
      const anchoredSource = sessionFile ? { ...source, sessionFile } : source;
      const rootKnown = await this.attempt('Root capture', async () => {
        const state = await this.log.read(rootSessionId);
        const history = state?.histories.find((item) => item.id === ROOT_HISTORY_ID);
        if (!history || !history.points.length) {
          await this.recordBaseline(rootSessionId, root);
        } else {
          await this.appendPoint(history, anchoredSource);
        }
      });
      if (isChild) {
        await this.attempt('Child capture', () => this.recordChildBoundary(rootSessionId, anchoredSource, root, rootKnown));
      }
    }).catch((error: unknown) => console.warn('[session-change-history] Capture failed:', error));
  }

  private async attempt(label: string, operation: () => Promise<void>): Promise<boolean> {
    try {
      await operation();
      return true;
    } catch (error) {
      console.warn(`[session-change-history] ${label} failed:`, error);
      return false;
    }
  }

  private async recordBaseline(rootSessionId: string, root: RecorderRoot): Promise<void> {
    let state = await this.log.read(rootSessionId);
    let history = state?.histories.find((item) => item.id === ROOT_HISTORY_ID);
    if (!history) {
      const discovery = await discoverCheckouts(root.cwd, this.options.folders);
      if (discovery.kind === 'unavailable') {
        throw new Error('Root checkout scope is unavailable');
      }
      if (discovery.kind === 'none') {
        return;
      }
      const scope = discovery.value;
      if (state) {
        await this.log.appendTimeline(rootSessionId, ROOT_HISTORY_ID, scope);
      } else {
        await this.log.create(rootSessionId, { folderPath: root.cwd, sessionFilePath: root.sessionFilePath }, scope);
      }
      state = await this.log.read(rootSessionId);
      history = state?.histories.find((item) => item.id === ROOT_HISTORY_ID);
    }
    if (history && history.points.length === 0) {
      await this.appendPoint(history, null);
    }
  }

  private async recordChildBoundary(rootSessionId: string, source: ChildSource, root: RecorderRoot, rootKnown: boolean): Promise<void> {
    const target = await this.associateChild(rootSessionId, source, root, rootKnown);
    if (!target || target.historyId === ROOT_HISTORY_ID) {
      return;
    }
    const state = await this.log.read(rootSessionId);
    const history = state?.histories.find((item) => item.id === target.historyId);
    if (!history) {
      return;
    }
    if (!history.points.length) {
      await this.appendPoint(history, null);
    } else if ('messageEntryId' in source) {
      await this.appendPoint(history, source);
    }
  }

  private async associateChild(rootSessionId: string, source: ChildSource, root: RecorderRoot, rootKnown: boolean): Promise<ChildHistoryTarget | undefined> {
    let state = await this.log.read(rootSessionId);
    const previous = state?.associations.find((item) => item.sessionId === source.sessionId);
    if (!source.cwd) {
      return previous?.target ?? undefined;
    }
    if (!rootKnown && !state?.histories.some((item) => item.id === ROOT_HISTORY_ID)) {
      return previous?.cwd === source.cwd ? (previous.target ?? undefined) : undefined;
    }
    const knownCheckouts = state?.histories.flatMap((history) => history.scope) ?? [];
    const discovery = await resolveCwdCheckout(source.cwd, knownCheckouts);
    if (discovery.kind === 'unavailable') {
      return previous?.cwd === source.cwd ? (previous.target ?? undefined) : undefined;
    }
    let target: ChildHistoryTarget | null = null;
    if (discovery.kind === 'found') {
      const checkout = discovery.value;
      const rootHistory = state?.histories.find((item) => item.id === ROOT_HISTORY_ID);
      const member = rootHistory?.scope.find((item) => sameCheckout(item, checkout));
      if (member) {
        target = { historyId: ROOT_HISTORY_ID, checkoutId: member.id };
      } else {
        let history = state?.histories.find((item) => item.id !== ROOT_HISTORY_ID && item.scope.some((item) => sameCheckout(item, checkout)));
        if (!history) {
          if (!state) {
            await this.log.create(rootSessionId, { folderPath: root.cwd, sessionFilePath: root.sessionFilePath }, []);
          }
          const id = `checkout-${checkout.id}`;
          const scope = [{ ...checkout, label: basename(checkout.checkoutPath) || 'Git checkout' }];
          await this.log.appendTimeline(rootSessionId, id, scope);
          state = await this.log.read(rootSessionId);
          history = state?.histories.find((item) => item.id === id);
        }
        if (history) {
          target = { historyId: history.id, checkoutId: history.scope[0].id };
        }
      }
    }
    if (!state) {
      return undefined;
    }
    const association: ChildAssociation = {
      sessionId: source.sessionId,
      cwd: source.cwd,
      sessionFile: source.sessionFile ?? previous?.sessionFile,
      childPath: source.childPath ?? previous?.childPath,
      target,
    };
    if (JSON.stringify(previous) !== JSON.stringify(association)) {
      await this.log.appendAssociation(rootSessionId, association);
      const affected = new Set([previous?.target?.historyId, target?.historyId]);
      for (const historyId of affected) {
        if (historyId) {
          this.publishChange(rootSessionId, historyId);
        }
      }
    }
    return target ?? undefined;
  }

  async listHistories(rootSessionId: string): Promise<ReadonlyArray<HistorySummary>> {
    return this.enqueue(rootSessionId, async () => {
      const state = await this.log.read(rootSessionId);
      return (state?.histories ?? [])
        .filter((history) => history.points.length > 0)
        .map((history) => ({
          id: history.id,
          kind: history.id === ROOT_HISTORY_ID ? 'root' : 'checkout',
          checkouts: history.scope.map(({ id, label }) => ({ id, label })),
        }));
    });
  }

  async resolveChildHistory(rootSessionId: string, childSessionId: string): Promise<ChildHistoryTarget | undefined> {
    return this.enqueue(rootSessionId, async () => {
      const state = await this.log.read(rootSessionId);
      const target = state?.associations.find((item) => item.sessionId === childSessionId)?.target;
      if (!target) {
        return undefined;
      }
      const history = state?.histories.find((item) => item.id === target.historyId);
      return history?.scope.some((checkout) => checkout.id === target.checkoutId) ? target : undefined;
    });
  }

  async read(rootSessionId: string, historyId = ROOT_HISTORY_ID): Promise<ChangeHistory | undefined> {
    return this.enqueue(rootSessionId, async () => {
      const state = await this.log.read(rootSessionId);
      const history = state?.histories.find((item) => item.id === historyId);
      if (!history) {
        return undefined;
      }
      const availability = await Promise.all(history.scope.map(async (checkout) => ({ id: checkout.id, available: await storageMatches(checkout) })));
      const missing = availability.filter((item) => !item.available);
      if (!missing.length) {
        return { ...history, points: [...history.points] };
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
        const id = rootIdFromStorageName(name.slice(0, -6));
        if (!id) {
          continue;
        }
        let state: HistoryLogState | undefined;
        try {
          state = await this.enqueue(id, () => this.log.read(id));
        } catch (error) {
          console.warn('[session-change-history] Skipping unreadable history:', error);
          continue;
        }
        if (state && (await this.isOrphan(state))) {
          candidates.push(id);
        }
      }
      for (const id of candidates) {
        await this.enqueue(id, async () => {
          const state = await this.log.read(id);
          if (state && (await this.isOrphan(state))) {
            await this.deleteHistory(id);
          }
        }).catch((error: unknown) => console.warn('[session-change-history] Orphan cleanup failed:', error));
      }
    } catch (error) {
      console.warn('[session-change-history] Orphan scan incomplete:', error);
    }
  }

  private async isOrphan(state: HistoryLogState): Promise<boolean> {
    const { folderPath, sessionFilePath } = state.location;
    if (!sessionFilePath || this.options.isActive?.(state.rootSessionId)) {
      return false;
    }
    const records = await this.options.sessionRecords.listSessionRecords(folderPath, { failOnError: true });
    if (records.some((record) => record.id === state.rootSessionId || record.path === sessionFilePath)) {
      return false;
    }
    try {
      await stat(sessionFilePath);
      return false;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        return !this.options.isActive?.(state.rootSessionId);
      }
      throw error;
    }
  }

  private async deleteHistory(rootSessionId: string): Promise<void> {
    const state = await this.log.read(rootSessionId);
    if (!state) {
      return;
    }
    const repositories = new Map(state.histories.flatMap((history) => history.scope.map((checkout) => [storageId(checkout), checkout] as const)));
    const released = new Set(state.releasedStorage);
    const failures: Array<unknown> = [];
    for (const [id, checkout] of repositories) {
      if (released.has(id)) {
        continue;
      }
      try {
        await this.serialize(this.gitQueues, checkout.commonGitDir, () => this.releaseRefs(rootSessionId, checkout));
        await this.log.appendReleased(rootSessionId, id);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, 'Could not release all session history refs');
    }
    await this.log.remove(rootSessionId);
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
      await runRecorderGit(checkout.commonGitDir, ['update-ref', '-d', ref], { ...options, disableHooks: true });
    }
  }

  private async appendPoint(history: ChangeHistory, source: SubagentTurnSource | null): Promise<void> {
    const observations: Record<string, GitObservation> = {};
    for (const checkout of history.scope) {
      observations[checkout.id] = await this.captureAndRetain(history.rootSessionId, checkout);
    }
    await this.log.appendPoint(history.rootSessionId, history.id, {
      id: history.points.length + 1,
      timestamp: new Date().toISOString(),
      source,
      observations,
    });
    this.publishChange(history.rootSessionId, history.id);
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
          disableHooks: true,
        });
        return observation;
      } catch (error) {
        console.warn('[session-change-history] Checkout capture failed:', error);
        return { kind: 'unavailable' };
      }
    });
  }
}
