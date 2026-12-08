import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { runRecorderGit, runRecorderGitPreview } from '../git-process.js';
import type { RecorderGitOptions } from '../git-process.js';
import type { Checkout, GitObservation } from './git.js';
import type { ChangeHistory, ChangePoint } from './log.js';
import type { SessionChangeRecorder } from './recorder.js';

export interface ChangeFile {
  readonly key: string;
  readonly path: string;
  readonly oldPath?: string;
  readonly status: 'added' | 'modified' | 'deleted' | 'renamed';
  readonly content: 'text' | 'binary' | 'omitted';
  readonly added: number | null;
  readonly removed: number | null;
  readonly beforeSize?: number | null;
  readonly afterSize?: number | null;
  readonly beforeMtime?: number | null;
  readonly afterMtime?: number | null;
}

export interface ChangeSummary {
  readonly files: number;
  readonly addedFiles: number;
  readonly modifiedFiles: number;
  readonly deletedFiles: number;
  readonly renamedFiles: number;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly unknownLines: boolean;
  readonly unknownContents: boolean;
}

export type RepositoryComparison =
  | { readonly kind: 'available'; readonly checkoutId: string; readonly files: ReadonlyArray<ChangeFile>; readonly summary: ChangeSummary; readonly incomplete: boolean }
  | { readonly kind: 'unavailable'; readonly checkoutId: string };

export type RepositoryDelta =
  | { readonly kind: 'available'; readonly checkoutId: string; readonly summary: ChangeSummary; readonly incomplete: boolean }
  | { readonly kind: 'unavailable'; readonly checkoutId: string };

export interface HistoryComparison {
  readonly from: number;
  readonly to: number;
  readonly repositories: ReadonlyArray<RepositoryComparison>;
}

export type ChangePatch = { readonly kind: 'text' | 'preview'; readonly patch: string } | { readonly kind: 'binary' | 'omitted' | 'unavailable' };

export interface ReviewHistory {
  readonly id: string;
  readonly baselineId: number;
  readonly scope: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly points: ReadonlyArray<{
    readonly id: number;
    readonly timestamp: string;
    readonly anchor: 'none' | 'unresolved';
    readonly deltas: Readonly<Record<string, RepositoryDelta | undefined>>;
  }>;
}

type AvailableObservation = Extract<GitObservation, { kind: 'available' }>;
type RawChange = { readonly path: string; readonly oldPath?: string; readonly status: ChangeFile['status'] };
type Numstat = { readonly added: number | null; readonly removed: number | null };

function keyFor(path: string, oldPath?: string): string {
  return Buffer.from(JSON.stringify([path, oldPath ?? null])).toString('base64url');
}

function summary(files: ReadonlyArray<ChangeFile>, unknownContents = false): ChangeSummary {
  return {
    files: files.length,
    addedFiles: files.filter((file) => file.status === 'added').length,
    modifiedFiles: files.filter((file) => file.status === 'modified').length,
    deletedFiles: files.filter((file) => file.status === 'deleted').length,
    renamedFiles: files.filter((file) => file.status === 'renamed').length,
    addedLines: files.reduce((total, file) => total + (file.added ?? 0), 0),
    removedLines: files.reduce((total, file) => total + (file.removed ?? 0), 0),
    unknownLines: files.some((file) => file.added === null || file.removed === null),
    unknownContents,
  };
}

function rawChanges(data: Buffer): Array<RawChange> {
  const parts = data.toString('utf8').split('\0');
  const changes: Array<RawChange> = [];
  for (let i = 0; i < parts.length - 1; ) {
    const header = parts[i++];
    const match = /^:\d+ \d+ [0-9a-f]+ [0-9a-f]+ ([AMDRT])\d*$/.exec(header);
    if (!match) {
      throw new Error('Invalid Git diff record');
    }
    const first = parts[i++];
    const status = match[1] === 'A' ? 'added' : match[1] === 'D' ? 'deleted' : match[1] === 'R' ? 'renamed' : 'modified';
    if (status === 'renamed') {
      changes.push({ status, oldPath: first, path: parts[i++] });
    } else {
      changes.push({ status, path: first });
    }
  }
  return changes;
}

function numstats(data: Buffer): Map<string, Numstat> {
  const parts = data.toString('utf8').split('\0');
  const counts = new Map<string, Numstat>();
  for (let i = 0; i < parts.length - 1; ) {
    const record = parts[i++];
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(record);
    if (!match) {
      throw new Error('Invalid Git numstat record');
    }
    const oldPath = match[3] ? undefined : parts[i++];
    const path = match[3] || parts[i++];
    counts.set(keyFor(path, oldPath), {
      added: match[1] === '-' ? null : Number(match[1]),
      removed: match[2] === '-' ? null : Number(match[2]),
    });
  }
  return counts;
}

type GitRun = (args: Array<string>, input?: Buffer) => Promise<Buffer>;
type GitPreview = (args: Array<string>, limit: number) => Promise<{ output: Buffer; truncated: boolean }>;

async function withGit<T>(checkout: Checkout, operation: (run: GitRun, preview: GitPreview) => Promise<T>): Promise<T> {
  const temp = await mkdtemp(join(tmpdir(), 'pimote-history-review-'));
  try {
    const objectDirectory = join(checkout.commonGitDir, 'objects');
    const format = (
      await runRecorderGit(checkout.commonGitDir, ['rev-parse', '--show-object-format'], {
        gitDir: checkout.commonGitDir,
        objectDirectory,
        isolateEnvironment: true,
      })
    )
      .toString('utf8')
      .trim();
    if (format !== 'sha1' && format !== 'sha256') {
      throw new Error('Unknown Git object format');
    }
    await runRecorderGit(temp, ['-c', 'init.defaultBranch=main', 'init', '--bare', '--template=', `--object-format=${format}`, '.'], {
      isolateEnvironment: true,
    });
    const options: RecorderGitOptions = { gitDir: temp, objectDirectory, isolateEnvironment: true };
    const prefix = ['--literal-pathspecs', '--no-replace-objects'];
    const run: GitRun = (args, input) => runRecorderGit(temp, [...prefix, ...args], { ...options, input });
    const preview: GitPreview = (args, limit) => runRecorderGitPreview(temp, [...prefix, ...args], options, limit);
    return await operation(run, preview);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const DIFF_OPTIONS = ['-r', '--no-commit-id', '--no-ext-diff', '--no-textconv', '--no-color', '-M'];
const PATCH_LIMIT = 256 * 1024;
const MAX_CACHED_DELTAS = 4096;

async function verifyTreeObjects(run: GitRun, trees: ReadonlyArray<string>): Promise<void> {
  const objects = new Set(trees);
  for (const tree of new Set(trees)) {
    const entries = (await run(['ls-tree', '-r', '-t', '-z', '--full-tree', tree])).toString('utf8').split('\0').filter(Boolean);
    for (const entry of entries) {
      const match = /^\d+ (blob|tree|commit) ([0-9a-f]+)\t/.exec(entry);
      if (!match) {
        throw new Error('Invalid Git tree record');
      }
      if (match[1] !== 'commit') {
        objects.add(match[2]);
      }
    }
  }
  const ids = [...objects];
  const output = await run(['cat-file', '--batch-check=%(objectname) %(objecttype)'], Buffer.from(`${ids.join('\n')}\n`));
  const records = output.toString('utf8').trimEnd().split('\n');
  if (records.length !== ids.length || records.some((record, index) => !new RegExp(`^${ids[index]} (blob|tree)$`).test(record))) {
    throw new Error('Retained Git object unavailable');
  }
}

function renderPatch(output: Buffer, truncated: boolean): Extract<ChangePatch, { patch: string }> {
  const decoder = new StringDecoder('utf8');
  const text = decoder.write(output) + (truncated ? '' : decoder.end());
  if (Buffer.byteLength(text, 'utf8') <= PATCH_LIMIT) {
    return { kind: truncated ? 'preview' : 'text', patch: text };
  }
  const parts: Array<string> = [];
  const length = { bytes: 0 };
  for (const character of text) {
    const bytes = Buffer.byteLength(character, 'utf8');
    if (length.bytes + bytes > PATCH_LIMIT) {
      break;
    }
    parts.push(character);
    length.bytes += bytes;
  }
  return { kind: 'preview', patch: parts.join('') };
}

function treeSizes(data: Buffer): Map<string, number | null> {
  const sizes = new Map<string, number | null>();
  for (const record of data.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^\d+ \w+ [0-9a-f]+\s+(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!match) {
      throw new Error('Invalid Git tree record');
    }
    sizes.set(match[2], match[1] === '-' ? null : Number(match[1]));
  }
  return sizes;
}

function toFiles(changes: ReadonlyArray<RawChange>, stats: Map<string, Numstat>): Array<ChangeFile> {
  return changes.map((change) => {
    const key = keyFor(change.path, change.oldPath);
    const count = stats.get(key);
    if (!count) {
      throw new Error('Missing Git numstat record');
    }
    return { ...change, key, content: count.added === null ? 'binary' : 'text', ...count };
  });
}

async function compareTrees(checkout: Checkout, from: AvailableObservation, to: AvailableObservation): Promise<{ files: ReadonlyArray<ChangeFile>; unknownContents: boolean }> {
  return withGit(checkout, async (run) => {
    const [raw, numbers] = await Promise.all([
      run(['diff-tree', ...DIFF_OPTIONS, '--raw', '-z', from.tree, to.tree]),
      run(['diff-tree', ...DIFF_OPTIONS, '--numstat', '-z', from.tree, to.tree]),
    ]);
    const changes = rawChanges(raw);
    const omittedFrom = new Map(from.omitted.map((item) => [item.path, item]));
    const omittedTo = new Map(to.omitted.map((item) => [item.path, item]));
    const omittedPaths = new Set([...omittedFrom.keys(), ...omittedTo.keys()]);
    if (!omittedPaths.size) {
      return { files: toFiles(changes, numstats(numbers)), unknownContents: false };
    }

    const [beforeTree, afterTree] = await Promise.all([run(['ls-tree', '-r', '-l', '-z', '--full-tree', from.tree]), run(['ls-tree', '-r', '-l', '-z', '--full-tree', to.tree])]);
    const before = treeSizes(beforeTree);
    const after = treeSizes(afterTree);
    const touchesOmitted = (change: RawChange) => omittedPaths.has(change.path) || (change.oldPath !== undefined && omittedPaths.has(change.oldPath));
    const files = toFiles(
      changes.filter((change) => !touchesOmitted(change)),
      numstats(numbers),
    );
    const renamePaths = new Set(
      changes.flatMap((change) => (change.status === 'renamed' && change.oldPath !== undefined && touchesOmitted(change) ? [change.path, change.oldPath] : [])),
    );
    if (renamePaths.size) {
      const [fallbackRaw, fallbackNumbers] = await Promise.all([
        run(['diff-tree', ...DIFF_OPTIONS, '--no-renames', '--raw', '-z', from.tree, to.tree]),
        run(['diff-tree', ...DIFF_OPTIONS, '--no-renames', '--numstat', '-z', from.tree, to.tree]),
      ]);
      files.push(
        ...toFiles(
          rawChanges(fallbackRaw).filter((change) => renamePaths.has(change.path) && !omittedPaths.has(change.path)),
          numstats(fallbackNumbers),
        ),
      );
    }
    for (const path of omittedPaths) {
      const left = omittedFrom.get(path);
      const right = omittedTo.get(path);
      if (left && right && left.size === right.size && left.mtime === right.mtime) {
        continue;
      }
      const leftExists = Boolean(left) || before.has(path);
      const rightExists = Boolean(right) || after.has(path);
      files.push({
        key: keyFor(path),
        path,
        status: !leftExists ? 'added' : !rightExists ? 'deleted' : 'modified',
        content: 'omitted',
        added: null,
        removed: null,
        beforeSize: left?.size ?? before.get(path) ?? null,
        afterSize: right?.size ?? after.get(path) ?? null,
        beforeMtime: left?.mtime ?? null,
        afterMtime: right?.mtime ?? null,
      });
    }
    return { files, unknownContents: true };
  });
}

function point(history: ChangeHistory, id: number): ChangePoint {
  const result = history.points.find((item) => item.id === id);
  if (!result) {
    throw new RangeError('Unknown history point');
  }
  return result;
}

function selectedCheckouts(history: ChangeHistory, ids: ReadonlyArray<string>): Array<Checkout> {
  if (new Set(ids).size !== ids.length) {
    throw new RangeError('Duplicate checkout');
  }
  return ids.map((id) => {
    const checkout = history.scope.find((item) => item.id === id);
    if (!checkout) {
      throw new RangeError('Unknown checkout');
    }
    return checkout;
  });
}

function spansGap(history: ChangeHistory, checkoutId: string, from: number, to: number): boolean {
  const fromIndex = history.points.findIndex((item) => item.id === from);
  const toIndex = history.points.findIndex((item) => item.id === to);
  return history.points.slice(Math.min(fromIndex, toIndex) + 1, Math.max(fromIndex, toIndex)).some((item) => item.observations[checkoutId]?.kind !== 'available');
}

export class ChangeHistoryReview {
  private readonly adjacentCache = new Map<string, RepositoryDelta>();

  constructor(private readonly recorder: Pick<SessionChangeRecorder, 'read'>) {}

  async getHistory(rootId: string, historyId: string): Promise<ReviewHistory | undefined> {
    const history = await this.recorder.read(rootId, historyId);
    if (!history || !history.points.length) {
      return undefined;
    }
    const points: Array<ReviewHistory['points'][number]> = [];
    const previous = new Map<string, ChangePoint>();
    for (const current of history.points) {
      const deltas: Record<string, RepositoryDelta | undefined> = {};
      for (const checkout of history.scope) {
        const prior = previous.get(checkout.id);
        if (points.length > 0) {
          deltas[checkout.id] = prior ? await this.adjacent(history, checkout, prior, current) : { kind: 'unavailable', checkoutId: checkout.id };
        }
        if (current.observations[checkout.id]?.kind === 'available') {
          previous.set(checkout.id, current);
        }
      }
      points.push({ id: current.id, timestamp: current.timestamp, anchor: current.source ? 'unresolved' : 'none', deltas });
    }
    return { id: history.id, baselineId: history.points[0].id, scope: history.scope.map(({ id, label }) => ({ id, label })), points };
  }

  async compare(rootId: string, historyId: string, from: number, to: number, repoIds: ReadonlyArray<string>): Promise<HistoryComparison | undefined> {
    const history = await this.recorder.read(rootId, historyId);
    if (!history) {
      return undefined;
    }
    const first = point(history, from);
    const last = point(history, to);
    const checkouts = selectedCheckouts(history, repoIds);
    const repositories = await Promise.all(checkouts.map((checkout) => this.compareCheckout(history, checkout, first, last)));
    return { from, to, repositories };
  }

  async getPatch(rootId: string, historyId: string, from: number, to: number, repoId: string, fileKey: string): Promise<ChangePatch | undefined> {
    const history = await this.recorder.read(rootId, historyId);
    if (!history) {
      return undefined;
    }
    const first = point(history, from);
    const last = point(history, to);
    const checkout = selectedCheckouts(history, [repoId])[0];
    const comparison = await this.compareCheckout(history, checkout, first, last);
    if (comparison.kind === 'unavailable') {
      return { kind: 'unavailable' };
    }
    const file = comparison.files.find((item) => item.key === fileKey);
    if (!file) {
      throw new RangeError('Unknown comparison file');
    }
    if (file.content !== 'text') {
      return { kind: file.content };
    }
    const before = first.observations[repoId];
    const after = last.observations[repoId];
    if (before?.kind !== 'available' || after?.kind !== 'available') {
      return { kind: 'unavailable' };
    }
    try {
      const result = await withGit(checkout, (_run, preview) =>
        preview(['diff-tree', ...DIFF_OPTIONS, '--patch', before.tree, after.tree, '--', ...(file.oldPath ? [file.oldPath] : []), file.path], PATCH_LIMIT),
      );
      return renderPatch(result.output, result.truncated);
    } catch {
      return { kind: 'unavailable' };
    }
  }

  private async adjacent(history: ChangeHistory, checkout: Checkout, from: ChangePoint, to: ChangePoint): Promise<RepositoryDelta> {
    const key = JSON.stringify([
      history.rootSessionId,
      history.id,
      checkout.id,
      from.id,
      to.id,
      from.observations[checkout.id],
      to.observations[checkout.id],
      spansGap(history, checkout.id, from.id, to.id),
    ]);
    const cached = this.adjacentCache.get(key);
    if (cached) {
      const first = from.observations[checkout.id];
      const last = to.observations[checkout.id];
      if (first?.kind !== 'available' || last?.kind !== 'available') {
        return { kind: 'unavailable', checkoutId: checkout.id };
      }
      try {
        await withGit(checkout, (run) => verifyTreeObjects(run, [first.tree, last.tree]));
        return cached;
      } catch {
        return { kind: 'unavailable', checkoutId: checkout.id };
      }
    }
    const result = await this.compareCheckout(history, checkout, from, to);
    if (result.kind === 'unavailable') {
      return result;
    }
    const delta: RepositoryDelta = { kind: 'available', checkoutId: result.checkoutId, summary: result.summary, incomplete: result.incomplete };
    if (this.adjacentCache.size >= MAX_CACHED_DELTAS) {
      const oldest = this.adjacentCache.keys().next().value;
      if (oldest !== undefined) {
        this.adjacentCache.delete(oldest);
      }
    }
    this.adjacentCache.set(key, delta);
    return delta;
  }

  private async compareCheckout(history: ChangeHistory, checkout: Checkout, from: ChangePoint, to: ChangePoint): Promise<RepositoryComparison> {
    const first = from.observations[checkout.id];
    const last = to.observations[checkout.id];
    if (first?.kind !== 'available' || last?.kind !== 'available') {
      return { kind: 'unavailable', checkoutId: checkout.id };
    }
    try {
      const { files, unknownContents } = await compareTrees(checkout, first, last);
      return { kind: 'available', checkoutId: checkout.id, files, summary: summary(files, unknownContents), incomplete: spansGap(history, checkout.id, from.id, to.id) };
    } catch {
      return { kind: 'unavailable', checkoutId: checkout.id };
    }
  }
}
