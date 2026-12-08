import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { mapWithConcurrency } from '../concurrency.js';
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
    readonly availability: Readonly<Record<string, 'available' | 'unavailable'>>;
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
type VerifyTree = (tree: string) => Promise<boolean>;

function quoteAlternatePath(path: string): string {
  let quoted = '"';
  for (const byte of Buffer.from(path)) {
    quoted += byte >= 0x20 && byte < 0x7f && byte !== 0x22 && byte !== 0x5c ? String.fromCharCode(byte) : `\\${byte.toString(8).padStart(3, '0')}`;
  }
  return `${quoted}"\n`;
}

async function withGit<T>(checkout: Checkout, operation: (run: GitRun, preview: GitPreview, verify: VerifyTree) => Promise<T>): Promise<T> {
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
    await writeFile(join(temp, 'objects', 'info', 'alternates'), quoteAlternatePath(objectDirectory));
    const options: RecorderGitOptions = { gitDir: temp, isolateEnvironment: true };
    const prefix = ['--literal-pathspecs', '--no-replace-objects'];
    const run: GitRun = (args, input) => runRecorderGit(temp, [...prefix, ...args], { ...options, input });
    const preview: GitPreview = (args, limit) => runRecorderGitPreview(temp, [...prefix, ...args], options, limit);
    const verified = new Map<string, Promise<boolean>>();
    const verify: VerifyTree = (tree) => {
      let result = verified.get(tree);
      if (!result) {
        result = verifyTreeObjects(run, tree).then(
          () => true,
          () => false,
        );
        verified.set(tree, result);
      }
      return result;
    };
    return await operation(run, preview, verify);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const DIFF_OPTIONS = ['-r', '--no-commit-id', '--no-ext-diff', '--no-textconv', '--no-color', '-M'];
const PATCH_LIMIT = 256 * 1024;
const MAX_CACHED_DELTAS = 4096;

async function verifyTreeObjects(run: GitRun, tree: string): Promise<void> {
  const objects = new Set([tree]);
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
  const ids = [...objects];
  const output = await run(['cat-file', '--batch-check=%(objectname) %(objecttype)'], Buffer.from(`${ids.join('\n')}\n`));
  const records = output.toString('utf8').trimEnd().split('\n');
  if (records.length !== ids.length || records.some((record, index) => !new RegExp(`^${ids[index]} (blob|tree)$`).test(record))) {
    throw new Error('Retained Git object unavailable');
  }
}

async function singlePathTree(run: GitRun, tree: string, path: string): Promise<string> {
  const records = (await run(['ls-tree', '-z', '--full-tree', tree, '--', path])).toString('utf8').split('\0').filter(Boolean);
  let entry: { mode: string; type: string; id: string } | undefined;
  for (const record of records) {
    const match = /^(\d+) (blob|tree|commit) ([0-9a-f]+)\t([\s\S]*)$/.exec(record);
    if (!match) {
      throw new Error('Invalid Git tree record');
    }
    if (match[4] === path && match[2] !== 'tree') {
      entry = { mode: match[1], type: match[2], id: match[3] };
    }
  }
  if (!entry) {
    return (await run(['mktree', '-z', '--missing'], Buffer.alloc(0))).toString('utf8').trim();
  }
  for (const name of path.split('/').reverse()) {
    const input: Buffer = Buffer.from(`${entry.mode} ${entry.type} ${entry.id}\t${name}\0`);
    const id: string = (await run(['mktree', '-z', '--missing'], input)).toString('utf8').trim();
    entry = { mode: '040000', type: 'tree', id };
  }
  return entry.id;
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

async function compareTrees(run: GitRun, from: AvailableObservation, to: AvailableObservation): Promise<{ files: ReadonlyArray<ChangeFile>; unknownContents: boolean }> {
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

async function spansGap(history: ChangeHistory, checkoutId: string, from: number, to: number, verify: VerifyTree): Promise<boolean> {
  const fromIndex = history.points.findIndex((item) => item.id === from);
  const toIndex = history.points.findIndex((item) => item.id === to);
  for (const item of history.points.slice(Math.min(fromIndex, toIndex) + 1, Math.max(fromIndex, toIndex))) {
    const observation = item.observations[checkoutId];
    if (observation?.kind !== 'available' || !(await verify(observation.tree))) {
      return true;
    }
  }
  return false;
}

export class ChangeHistoryReview {
  private readonly adjacentCache = new Map<string, RepositoryDelta>();

  constructor(private readonly recorder: Pick<SessionChangeRecorder, 'read'>) {}

  async getHistory(rootId: string, historyId: string): Promise<ReviewHistory | undefined> {
    const history = await this.recorder.read(rootId, historyId);
    if (!history || !history.points.length) {
      return undefined;
    }
    const points = history.points.map((current) => ({
      id: current.id,
      timestamp: current.timestamp,
      anchor: current.source ? ('unresolved' as const) : ('none' as const),
      availability: {} as Record<string, 'available' | 'unavailable'>,
      deltas: {} as Record<string, RepositoryDelta | undefined>,
    }));
    await mapWithConcurrency([...history.scope], 4, async (checkout) => {
      for (const [index, projected] of points.entries()) {
        projected.availability[checkout.id] = 'unavailable';
        if (index > 0) {
          projected.deltas[checkout.id] = { kind: 'unavailable', checkoutId: checkout.id };
        }
      }
      try {
        await withGit(checkout, async (run, _preview, verify) => {
          let previous: ChangePoint | undefined;
          let gap = false;
          for (const [index, current] of history.points.entries()) {
            const observation = current.observations[checkout.id];
            const available = observation?.kind === 'available' && (await verify(observation.tree));
            if (available) {
              points[index].availability[checkout.id] = 'available';
              if (index > 0 && previous) {
                points[index].deltas[checkout.id] = await this.adjacent(history, checkout, previous, current, run, verify, gap);
              }
              previous = current;
              gap = false;
            } else {
              gap = true;
            }
          }
        });
      } catch {
        // The checkout remains unavailable when its review context cannot be opened.
      }
    });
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
    const before = first.observations[repoId];
    const after = last.observations[repoId];
    if (before?.kind !== 'available' || after?.kind !== 'available') {
      return { kind: 'unavailable' };
    }
    let result: ChangePatch | null;
    try {
      result = await withGit(checkout, async (run, preview, verify) => {
        const comparison = await this.compareWithGit(checkout, first, last, run, verify, false);
        if (comparison.kind === 'unavailable') {
          return { kind: 'unavailable' };
        }
        const file = comparison.files.find((item) => item.key === fileKey);
        if (!file) {
          return null;
        }
        if (file.content !== 'text') {
          return { kind: file.content };
        }
        const [beforeTree, afterTree] = await Promise.all([singlePathTree(run, before.tree, file.oldPath ?? file.path), singlePathTree(run, after.tree, file.path)]);
        const patch = await preview(['diff-tree', ...DIFF_OPTIONS, '--patch', beforeTree, afterTree], PATCH_LIMIT);
        return renderPatch(patch.output, patch.truncated);
      });
    } catch {
      return { kind: 'unavailable' };
    }
    if (!result) {
      throw new RangeError('Unknown comparison file');
    }
    return result;
  }

  private async adjacent(
    history: ChangeHistory,
    checkout: Checkout,
    from: ChangePoint,
    to: ChangePoint,
    run: GitRun,
    verify: VerifyTree,
    incomplete: boolean,
  ): Promise<RepositoryDelta> {
    const key = JSON.stringify([history.rootSessionId, history.id, checkout.id, from.id, to.id, from.observations[checkout.id], to.observations[checkout.id], incomplete]);
    const cached = this.adjacentCache.get(key);
    if (cached) {
      return cached;
    }
    const result = await this.compareWithGit(checkout, from, to, run, verify, incomplete);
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
    try {
      return await withGit(checkout, async (run, _preview, verify) => {
        const comparison = await this.compareWithGit(checkout, from, to, run, verify, false);
        if (comparison.kind === 'unavailable') {
          return comparison;
        }
        return { ...comparison, incomplete: await spansGap(history, checkout.id, from.id, to.id, verify) };
      });
    } catch {
      return { kind: 'unavailable', checkoutId: checkout.id };
    }
  }

  private async compareWithGit(checkout: Checkout, from: ChangePoint, to: ChangePoint, run: GitRun, verify: VerifyTree, incomplete: boolean): Promise<RepositoryComparison> {
    const first = from.observations[checkout.id];
    const last = to.observations[checkout.id];
    if (first?.kind !== 'available' || last?.kind !== 'available' || !(await verify(first.tree)) || !(await verify(last.tree))) {
      return { kind: 'unavailable', checkoutId: checkout.id };
    }
    try {
      const { files, unknownContents } = await compareTrees(run, first, last);
      return { kind: 'available', checkoutId: checkout.id, files, summary: summary(files, unknownContents), incomplete };
    } catch {
      return { kind: 'unavailable', checkoutId: checkout.id };
    }
  }
}
