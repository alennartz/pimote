import { lstat, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ChangeHistoryBranchPreview } from '../../../shared/dist/index.js';
import type { SubagentTurnSource, SubagentTurnStartSource } from '@pimote/sdk/subagents';
import { mapWithConcurrency } from '../concurrency.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { readWorkspaceGit, RecorderGitError, runRecorderGit } from '../git-process.js';
import { getGitScope } from '../git-scope.js';
import type { ConversationRecords } from '../conversation-records.js';
import { CheckoutCaptureCache, discoverCheckouts, resolveCwdCheckout, sameCheckout } from './git.js';
import type { Checkout, GitObservation } from './git.js';
import { HistoryLog, ROOT_HISTORY_ID, legacyRootRefComponent, rootRefComponent, validateRootConversationId } from './log.js';
import type { BranchCounts, ChangeHistory, ChangePoint, ChildAssociation, ChildHistoryTarget, HistoryLogState, WriterHistory } from './log.js';
import { branchCounts, branchDetails } from './review.js';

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

function refPrefix(rootConversationId: string): string {
  return `refs/pimote/conversation-history-v2/${rootRefComponent(rootConversationId)}/`;
}

type RetainedRef = { readonly name: string; readonly oid: string; readonly symbolic: string | undefined };

async function listRefs(checkout: Checkout, prefix: string): Promise<Array<RetainedRef>> {
  const options = { gitDir: checkout.commonGitDir, objectDirectory: join(checkout.commonGitDir, 'objects'), rejectStderr: true };
  const output = await runRecorderGit(checkout.commonGitDir, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', prefix], options);
  return output
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, oid, symbolic] = line.split(' ');
      if (!name.startsWith(prefix) || !/^[0-9a-f]+$/.test(oid)) {
        throw new Error('Invalid history ref');
      }
      return { name, oid, symbolic: symbolic || undefined };
    });
}

async function assertRefDirectories(checkout: Checkout, prefix: string): Promise<void> {
  let directory = checkout.commonGitDir;
  for (const component of prefix.split('/').filter(Boolean)) {
    directory = join(directory, component);
    try {
      const entry = await lstat(directory);
      if (!entry.isDirectory()) {
        throw new Error('Unsafe conversation history ref directory');
      }
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENAMETOOLONG')) {
        return;
      }
      throw error;
    }
  }
}

async function assertDirectRef(checkout: Checkout, ref: string): Promise<void> {
  try {
    await runRecorderGit(checkout.commonGitDir, ['symbolic-ref', '--quiet', ref], {
      gitDir: checkout.commonGitDir,
      objectDirectory: join(checkout.commonGitDir, 'objects'),
    });
  } catch (error) {
    if (error instanceof RecorderGitError && error.exitCode === 1 && !error.signal && !error.stderr) {
      return;
    }
    throw error;
  }
  throw new Error('Symbolic conversation history ref');
}

function ownerBytes(rootConversationId: string): Buffer {
  return Buffer.from(JSON.stringify({ version: 1, rootConversationId }));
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

export interface ConversationChangeRecorderOptions {
  readonly stateDir: string;
  readonly workspaces: Pick<WorkspaceRegistry, 'readHistoryWorkspace'>;
  readonly conversationRecords: Pick<ConversationRecords, 'listConversationRecords'>;
  readonly isActive?: (rootConversationId: string) => boolean;
  readonly captureCheckout?: CheckoutCaptureCache['capture'];
}

type ChildSource = SubagentTurnStartSource | SubagentTurnSource;
type AvailableObservation = Extract<GitObservation, { kind: 'available' }>;

export class ConversationChangeRecorder {
  private readonly log: HistoryLog;
  private readonly captureCache = new CheckoutCaptureCache();
  private readonly rootQueues = new Map<string, Promise<void>>();
  private readonly gitQueues = new Map<string, Promise<void>>();
  private readonly legacyCounts = new WeakMap<ChangePoint, Map<string, Promise<BranchCounts>>>();
  private readonly changeListeners = new Set<(rootConversationId: string, historyId: string) => void>();

  constructor(private readonly options: ConversationChangeRecorderOptions) {
    this.log = new HistoryLog(options.stateDir);
  }

  getGitScope(cwd: string): ReturnType<typeof getGitScope> {
    return getGitScope(cwd, this.options.workspaces);
  }

  onChange(listener: (rootConversationId: string, historyId: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private publishChange(rootConversationId: string, historyId: string): void {
    for (const listener of this.changeListeners) {
      try {
        listener(rootConversationId, historyId);
      } catch (error) {
        console.warn('[conversation-change-history] Change listener failed:', error);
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

  private enqueue<T>(rootConversationId: string, operation: () => Promise<T>): Promise<T> {
    try {
      validateRootConversationId(rootConversationId);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.serialize(this.rootQueues, rootConversationId, operation);
  }

  async ensureBaseline(rootConversationId: string, cwd: string, sessionFilePath?: string): Promise<void> {
    await this.enqueue(rootConversationId, () => this.recordRootBoundary(rootConversationId, { cwd, sessionFilePath }, null)).catch((error: unknown) =>
      console.warn('[conversation-change-history] Baseline failed:', error),
    );
  }

  async ensureChildBaseline(rootConversationId: string, source: SubagentTurnStartSource, root: RecorderRoot): Promise<void> {
    await this.enqueue(rootConversationId, async () => {
      const rootKnown = await this.attempt('Root baseline', () => this.recordRootBoundary(rootConversationId, root, null));
      await this.attempt('Child baseline', () => this.recordChildBoundary(rootConversationId, source, root, rootKnown));
    }).catch((error: unknown) => console.warn('[conversation-change-history] Child baseline failed:', error));
  }

  async capture(rootConversationId: string, source: SubagentTurnSource, root: RecorderRoot): Promise<void> {
    await this.enqueue(rootConversationId, async () => {
      const isChild = source.conversationId !== rootConversationId || (source.childPath?.length ?? 0) > 0;
      const sessionFile =
        isChild && !source.sessionFile
          ? (await this.log.readForWrite(rootConversationId))?.associations.find((item) => item.conversationId === source.conversationId)?.sessionFile
          : undefined;
      const anchoredSource = sessionFile ? { ...source, sessionFile } : source;
      const rootKnown = await this.attempt('Root capture', () => this.recordRootBoundary(rootConversationId, root, anchoredSource));
      if (isChild) {
        await this.attempt('Child capture', () => this.recordChildBoundary(rootConversationId, anchoredSource, root, rootKnown));
      }
    }).catch((error: unknown) => console.warn('[conversation-change-history] Capture failed:', error));
  }

  private async attempt(label: string, operation: () => Promise<void>): Promise<boolean> {
    try {
      await operation();
      return true;
    } catch (error) {
      console.warn(`[conversation-change-history] ${label} failed:`, error);
      return false;
    }
  }

  private async recordRootBoundary(rootConversationId: string, root: RecorderRoot, source: SubagentTurnSource | null): Promise<void> {
    let state = await this.log.readForWrite(rootConversationId);
    let history = state?.histories.find((item) => item.id === ROOT_HISTORY_ID);
    if (!history) {
      const discovery = await discoverCheckouts(root.cwd, this.options.workspaces);
      if (discovery.kind === 'unavailable') {
        throw new Error('Root checkout scope is unavailable');
      }
      if (discovery.kind === 'none') {
        return;
      }
      const scope = discovery.value;
      if (state) {
        await this.log.appendTimeline(rootConversationId, ROOT_HISTORY_ID, scope);
      } else {
        await this.log.create(rootConversationId, { workspacePath: root.cwd, sessionFilePath: root.sessionFilePath }, scope);
      }
      state = await this.log.readForWrite(rootConversationId);
      history = state?.histories.find((item) => item.id === ROOT_HISTORY_ID);
    }
    if (history && (source || !history.pointCount)) {
      await this.appendPoint(history, source);
    }
  }

  private async recordChildBoundary(rootConversationId: string, source: ChildSource, root: RecorderRoot, rootKnown: boolean): Promise<void> {
    const target = await this.associateChild(rootConversationId, source, root, rootKnown);
    if (!target || target.historyId === ROOT_HISTORY_ID) {
      return;
    }
    const state = await this.log.readForWrite(rootConversationId);
    const history = state?.histories.find((item) => item.id === target.historyId);
    if (!history) {
      return;
    }
    if ('messageEntryId' in source) {
      await this.appendPoint(history, source);
    } else if (!history.pointCount) {
      await this.appendPoint(history, null);
    }
  }

  private async associateChild(rootConversationId: string, source: ChildSource, root: RecorderRoot, rootKnown: boolean): Promise<ChildHistoryTarget | undefined> {
    let state = await this.log.readForWrite(rootConversationId);
    const previous = state?.associations.find((item) => item.conversationId === source.conversationId);
    if (!source.cwd) {
      return previous?.target ?? undefined;
    }
    if (!rootKnown && !state?.histories.some((item) => item.id === ROOT_HISTORY_ID)) {
      return previous?.cwd === source.cwd ? (previous.target ?? undefined) : undefined;
    }
    if (previous && previous.cwd === source.cwd && state) {
      const association: ChildAssociation = {
        conversationId: source.conversationId,
        cwd: source.cwd,
        sessionFile: source.sessionFile ?? previous.sessionFile,
        childPath: source.childPath ?? previous.childPath,
        target: previous.target,
      };
      if (JSON.stringify(previous) !== JSON.stringify(association)) {
        await this.log.appendAssociation(rootConversationId, association);
      }
      return previous.target ?? undefined;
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
            await this.log.create(rootConversationId, { workspacePath: root.cwd, sessionFilePath: root.sessionFilePath }, []);
          }
          const id = `checkout-${checkout.id}`;
          const scope = [{ ...checkout, label: basename(checkout.checkoutPath) || 'Git checkout' }];
          await this.log.appendTimeline(rootConversationId, id, scope);
          state = await this.log.readForWrite(rootConversationId);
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
      conversationId: source.conversationId,
      cwd: source.cwd,
      sessionFile: source.sessionFile ?? previous?.sessionFile,
      childPath: source.childPath ?? previous?.childPath,
      target,
    };
    if (JSON.stringify(previous) !== JSON.stringify(association)) {
      await this.log.appendAssociation(rootConversationId, association);
      const affected = new Set([previous?.target?.historyId, target?.historyId]);
      for (const historyId of affected) {
        if (historyId) {
          this.publishChange(rootConversationId, historyId);
        }
      }
    }
    return target ?? undefined;
  }

  async branchPreview(rootConversationId: string, childConversationId?: string, details = false): Promise<ChangeHistoryBranchPreview | null> {
    const durable = this.rootQueues.has(rootConversationId) ? this.log.lastDurableState(rootConversationId) : undefined;
    const state = durable ?? (await this.enqueue(rootConversationId, () => this.log.readForWrite(rootConversationId)));
    const target = childConversationId ? state?.associations.find((item) => item.conversationId === childConversationId)?.target : undefined;
    if (childConversationId && !target) {
      return null;
    }
    const history = state?.histories.find((item) => item.id === (target?.historyId ?? ROOT_HISTORY_ID));
    if (!history?.baseline || !history.latest) {
      return null;
    }
    const { baseline, latest, scope } = history;
    const checkout = target ? scope.find((item) => item.id === target.checkoutId) : undefined;
    if (target && !checkout) {
      return null;
    }
    const reviewScope = checkout && !(history.id === ROOT_HISTORY_ID && checkout.label === '.') ? [checkout] : scope;
    const repositories = await mapWithConcurrency(checkout ? [checkout] : [...scope], 4, async (item) => {
      const counts = (await storageMatches(item)) ? await this.previewCounts(item, baseline, latest) : null;
      const repo: ChangeHistoryBranchPreview['repositories'][number] = { label: item.label, counts };
      if (details) {
        repo.branch = await readWorkspaceGit(item.gitDir, ['--git-dir=.', 'branch', '--show-current']);
      }
      return { item, repo };
    });
    if (details) {
      const changed = repositories.filter(({ repo: { counts } }) => {
        if (!counts) {
          return false;
        }
        const files = counts.addedFiles + counts.modifiedFiles + counts.deletedFiles + counts.renamedFiles;
        return files > 0 && files <= 1024;
      });
      await mapWithConcurrency(changed.slice(0, 16), 4, async ({ item, repo }) => {
        repo.details = await branchDetails(item, baseline.observations[item.id], latest.observations[item.id]);
      });
    }
    const preview: ChangeHistoryBranchPreview = { historyId: history.id, repositories: repositories.map(({ repo }) => repo) };
    if (target) {
      preview.repoIds = reviewScope.map((item) => item.id);
    }
    return preview;
  }

  private previewCounts(checkout: Checkout, baseline: ChangePoint, latest: ChangePoint): Promise<BranchCounts> {
    const prepared = latest.branchCounts?.[checkout.id];
    if (prepared !== undefined) {
      return Promise.resolve(prepared);
    }
    let cached = this.legacyCounts.get(latest);
    if (!cached) {
      cached = new Map();
      this.legacyCounts.set(latest, cached);
    }
    const previous = cached.get(checkout.id);
    if (previous) {
      return previous;
    }
    const result = branchCounts(checkout, baseline.observations[checkout.id], latest.observations[checkout.id]);
    cached.set(checkout.id, result);
    return result;
  }

  async listHistories(rootConversationId: string): Promise<ReadonlyArray<HistorySummary>> {
    return this.enqueue(rootConversationId, async () => {
      const state = await this.log.read(rootConversationId);
      return (state?.histories ?? [])
        .filter((history) => history.points.length > 0)
        .map((history) => ({
          id: history.id,
          kind: history.id === ROOT_HISTORY_ID ? 'root' : 'checkout',
          checkouts: history.scope.map(({ id, label }) => ({ id, label })),
        }));
    });
  }

  async resolveChildHistory(rootConversationId: string, childConversationId: string): Promise<ChildHistoryTarget | undefined> {
    return this.enqueue(rootConversationId, async () => {
      const state = await this.log.read(rootConversationId);
      const target = state?.associations.find((item) => item.conversationId === childConversationId)?.target;
      if (!target) {
        return undefined;
      }
      const history = state?.histories.find((item) => item.id === target.historyId);
      return history?.scope.some((checkout) => checkout.id === target.checkoutId) ? target : undefined;
    });
  }

  async read(rootConversationId: string, historyId = ROOT_HISTORY_ID): Promise<ChangeHistory | undefined> {
    return this.enqueue(rootConversationId, async () => {
      const state = await this.log.read(rootConversationId);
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

  async delete(rootConversationId: string): Promise<void> {
    await this.enqueue(rootConversationId, () => this.deleteHistory(rootConversationId)).catch((error: unknown) =>
      console.warn('[conversation-change-history] Ref cleanup failed:', error),
    );
  }

  async cleanupOrphans(): Promise<void> {
    try {
      let roots: Array<string>;
      try {
        roots = await this.log.listRoots();
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
          return;
        }
        throw error;
      }
      const candidates: Array<string> = [];
      const scanWorkspaceRecords = new Map<string, Promise<{ readonly ids: ReadonlySet<string>; readonly paths: ReadonlySet<string> }>>();
      for (const id of roots) {
        let state: HistoryLogState | undefined;
        try {
          state = await this.enqueue(id, () => this.log.read(id));
        } catch (error) {
          console.warn('[conversation-change-history] Skipping unreadable history:', error);
          continue;
        }
        if (state && (await this.isOrphan(state, scanWorkspaceRecords))) {
          candidates.push(id);
        }
      }
      for (const id of candidates) {
        await this.enqueue(id, async () => {
          const state = await this.log.read(id);
          if (state && (await this.isOrphan(state))) {
            await this.deleteHistory(id);
          }
        }).catch((error: unknown) => console.warn('[conversation-change-history] Orphan cleanup failed:', error));
      }
    } catch (error) {
      console.warn('[conversation-change-history] Orphan scan incomplete:', error);
    }
  }

  private async isOrphan(
    state: HistoryLogState,
    workspaceCache?: Map<string, Promise<{ readonly ids: ReadonlySet<string>; readonly paths: ReadonlySet<string> }>>,
  ): Promise<boolean> {
    const { workspacePath, sessionFilePath } = state.location;
    if (!sessionFilePath || this.options.isActive?.(state.rootConversationId)) {
      return false;
    }
    let lookup = workspaceCache?.get(workspacePath);
    if (!lookup) {
      lookup = this.options.conversationRecords.listConversationRecords(workspacePath, { failOnError: true }).then((records) => ({
        ids: new Set(records.map((record) => record.id)),
        paths: new Set(records.map((record) => record.path)),
      }));
      workspaceCache?.set(workspacePath, lookup);
    }
    const known = await lookup;
    if (known.ids.has(state.rootConversationId) || known.paths.has(sessionFilePath)) {
      return false;
    }
    try {
      await stat(sessionFilePath);
      return false;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        return !this.options.isActive?.(state.rootConversationId);
      }
      throw error;
    }
  }

  private async deleteHistory(rootConversationId: string): Promise<void> {
    const state = await this.log.read(rootConversationId);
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
        await this.serialize(this.gitQueues, checkout.commonGitDir, () => this.releaseRefs(rootConversationId, checkout, state));
        await this.log.appendReleased(rootConversationId, id);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, 'Could not release all conversation history refs');
    }
    await this.log.remove(rootConversationId);
  }

  private async ensureRefOwner(rootConversationId: string, checkout: Checkout): Promise<string> {
    const prefix = refPrefix(rootConversationId);
    const ownerName = `${prefix}owner`;
    await assertRefDirectories(checkout, `${prefix}trees/`);
    await assertDirectRef(checkout, ownerName);
    const owner = (await listRefs(checkout, ownerName)).find((ref) => ref.name === ownerName);
    if (owner?.symbolic) {
      throw new Error('Symbolic conversation history ref');
    }
    if (!owner) {
      const created = (await this.ownedRefs(rootConversationId, checkout, true)).find((ref) => ref.name === ownerName);
      if (!created) {
        throw new Error('Conversation history ref owner is missing');
      }
      return created.oid;
    }
    const contents = await runRecorderGit(checkout.commonGitDir, ['cat-file', 'blob', owner.oid], {
      gitDir: checkout.commonGitDir,
      objectDirectory: join(checkout.commonGitDir, 'objects'),
    });
    if (!contents.equals(ownerBytes(rootConversationId))) {
      throw new Error('Conversation history ref owner mismatch');
    }
    return owner.oid;
  }

  private async ownedRefs(rootConversationId: string, checkout: Checkout, create: boolean): Promise<Array<RetainedRef>> {
    const prefix = refPrefix(rootConversationId);
    const ownerName = `${prefix}owner`;
    await assertRefDirectories(checkout, `${prefix}trees/`);
    await assertDirectRef(checkout, ownerName);
    const options = { gitDir: checkout.commonGitDir, objectDirectory: join(checkout.commonGitDir, 'objects') };
    const namespace = 'refs/pimote/conversation-history-v2/';
    const component = rootRefComponent(rootConversationId);
    const findOwned = async (): Promise<Array<RetainedRef>> => {
      const matches = (await listRefs(checkout, namespace)).filter((ref) => ref.name.slice(namespace.length).split('/')[0].toLowerCase() === component);
      if (matches.some((ref) => !ref.name.startsWith(prefix) || ref.symbolic)) {
        throw new Error('Ambiguous conversation history ref namespace');
      }
      return matches;
    };
    let refs = await findOwned();
    let owner = refs.find((ref) => ref.name === ownerName);
    if (!owner && refs.length) {
      throw new Error('Conversation history ref owner is missing');
    }
    if (!owner && create) {
      const oid = (await runRecorderGit(checkout.commonGitDir, ['hash-object', '-w', '--stdin'], { ...options, input: ownerBytes(rootConversationId) })).toString('utf8').trim();
      await runRecorderGit(checkout.commonGitDir, ['update-ref', '--no-deref', ownerName, oid, ''], { ...options, disableHooks: true });
      refs = await findOwned();
      owner = refs.find((ref) => ref.name === ownerName);
    }
    if (owner) {
      const contents = await runRecorderGit(checkout.commonGitDir, ['cat-file', 'blob', owner.oid], options);
      if (!contents.equals(ownerBytes(rootConversationId))) {
        throw new Error('Conversation history ref owner mismatch');
      }
    }
    if (refs.some((ref) => ref.name !== ownerName && ref.name !== `${prefix}trees/${ref.oid}`)) {
      throw new Error('Invalid conversation history tree ref');
    }
    return refs;
  }

  private async releaseRefs(rootConversationId: string, checkout: Checkout, state: HistoryLogState): Promise<void> {
    if (!(await storageMatches(checkout))) {
      throw new Error('Git storage changed');
    }
    const refs = await this.ownedRefs(rootConversationId, checkout, false);
    if (state.legacyRefs) {
      const legacyPrefix = 'refs/pimote/conversation-history/';
      const component = legacyRootRefComponent(rootConversationId);
      await assertRefDirectories(checkout, `${legacyPrefix}${component}/`);
      const legacy = (await listRefs(checkout, legacyPrefix)).filter((ref) => ref.name.slice(legacyPrefix.length).split('/')[0].toLowerCase() === component.toLowerCase());
      if (legacy.length) {
        throw new Error('Unverified legacy conversation history refs');
      }
    }
    if (refs.length) {
      const commands = refs.map((ref) => `delete ${ref.name} ${ref.oid}\n`).join('');
      await runRecorderGit(checkout.commonGitDir, ['update-ref', '--no-deref', '--stdin'], {
        gitDir: checkout.commonGitDir,
        objectDirectory: join(checkout.commonGitDir, 'objects'),
        disableHooks: true,
        input: Buffer.from(commands),
      });
    }
  }

  private async appendPoint(history: WriterHistory, source: SubagentTurnSource | null): Promise<void> {
    // Group checkouts by commonGitDir so independent repositories capture in
    // parallel while worktrees sharing a Git object store stay serialized.
    const groups = new Map<string, Array<Checkout>>();
    for (const checkout of history.scope) {
      let group = groups.get(checkout.commonGitDir);
      if (!group) {
        group = [];
        groups.set(checkout.commonGitDir, group);
      }
      group.push(checkout);
    }
    const captured = await mapWithConcurrency([...groups.values()], 4, async (checkouts) => {
      const pairs: Array<readonly [string, AvailableObservation]> = [];
      for (const checkout of checkouts) {
        const observation = await this.captureObservation(checkout);
        if (observation.kind === 'unavailable') {
          return undefined;
        }
        pairs.push([checkout.id, observation]);
      }
      return pairs;
    });
    if (captured.some((group) => group === undefined)) {
      return;
    }
    const observations = Object.fromEntries(captured.flatMap((group) => group ?? []));
    if (isDeepStrictEqual(history.latest?.observations, observations)) {
      return;
    }
    const timestamp = new Date().toISOString();
    const retained = await mapWithConcurrency([...history.scope], 4, (checkout) => this.retainObservation(history.rootConversationId, checkout, observations[checkout.id]));
    if (retained.some((success) => !success)) {
      return;
    }
    const counts = await mapWithConcurrency([...history.scope], 4, async (checkout) => {
      const observation = observations[checkout.id];
      const previous = history.latest?.branchCounts?.[checkout.id];
      return [
        checkout.id,
        previous !== undefined && previous !== null && isDeepStrictEqual(history.latest?.observations[checkout.id], observation)
          ? previous
          : await branchCounts(checkout, history.baseline ? history.baseline.observations[checkout.id] : observation, observation),
      ] as const;
    });
    await this.log.appendPoint(history.rootConversationId, history.id, {
      id: history.pointCount + 1,
      timestamp,
      source,
      observations,
      branchCounts: Object.fromEntries(counts),
    });
    this.publishChange(history.rootConversationId, history.id);
  }

  private async captureObservation(checkout: Checkout): Promise<GitObservation> {
    return this.serialize(this.gitQueues, checkout.commonGitDir, async () => {
      try {
        return await (this.options.captureCheckout ? this.options.captureCheckout(checkout) : this.captureCache.capture(checkout));
      } catch (error) {
        console.warn('[conversation-change-history] Checkout capture failed:', error);
        return { kind: 'unavailable' };
      }
    });
  }

  private async retainObservation(rootConversationId: string, checkout: Checkout, observation: AvailableObservation): Promise<boolean> {
    return this.serialize(this.gitQueues, checkout.commonGitDir, async () => {
      try {
        if (!(await storageMatches(checkout))) {
          throw new Error('Git storage is unavailable');
        }
        const owner = await this.ensureRefOwner(rootConversationId, checkout);
        const prefix = refPrefix(rootConversationId);
        await assertDirectRef(checkout, `${prefix}trees/${observation.tree}`);
        await runRecorderGit(checkout.commonGitDir, ['update-ref', '--no-deref', '--stdin'], {
          gitDir: checkout.commonGitDir,
          objectDirectory: join(checkout.commonGitDir, 'objects'),
          disableHooks: true,
          input: Buffer.from(`verify ${prefix}owner ${owner}\nupdate ${prefix}trees/${observation.tree} ${observation.tree}\n`),
        });
        return true;
      } catch (error) {
        if (!this.options.captureCheckout) {
          this.captureCache.invalidate(checkout);
        }
        console.warn('[conversation-change-history] Checkout retention failed:', error);
        return false;
      }
    });
  }
}
