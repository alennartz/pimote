import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ChangeHistoryPreviewDetails, ChangeQuoteRef } from '../../../shared/dist/index.js';
import { mapWithConcurrency } from '../concurrency.js';
import { runRecorderGit, runRecorderGitPreview } from '../git-process.js';
import type { RecorderGitOptions } from '../git-process.js';
import { matchingWorktreePaths } from './git.js';
import type { Checkout, GitObservation, OmittedFile } from './git.js';
import type { BranchCounts, ChangeHistory, ChangePoint } from './log.js';
import type { ConversationChangeRecorder } from './recorder.js';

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

function statusCounts(files: ReadonlyArray<RawChange>, unknownContents: boolean): NonNullable<BranchCounts> {
  const counts = { addedFiles: 0, modifiedFiles: 0, deletedFiles: 0, renamedFiles: 0, unknownContents };
  for (const { status } of files) {
    counts[`${status}Files`]++;
  }
  return counts;
}

function summary(files: ReadonlyArray<ChangeFile>, unknownContents = false): ChangeSummary {
  return {
    ...statusCounts(files, unknownContents),
    files: files.length,
    addedLines: files.reduce((total, file) => total + (file.added ?? 0), 0),
    removedLines: files.reduce((total, file) => total + (file.removed ?? 0), 0),
    unknownLines: files.some((file) => file.added === null || file.removed === null),
  };
}

function rawChanges(data: Buffer): Array<RawChange> {
  const parts = data.toString('utf8').split('\0');
  const changes: Array<RawChange> = [];
  for (let i = 0; i < parts.length - 1;) {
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

function rawAndNumstats(data: Buffer) {
  const parts = data.toString('utf8').split('\0');
  const changes: Array<RawChange> = [];
  let i = 0;
  while (i < parts.length - 1 && parts[i].startsWith(':')) {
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
  const stats = new Map<string, Numstat>();
  while (i < parts.length - 1) {
    const record = parts[i++];
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(record);
    if (!match) {
      throw new Error('Invalid Git numstat record');
    }
    const oldPath = match[3] ? undefined : parts[i++];
    const path = match[3] || parts[i++];
    stats.set(keyFor(path, oldPath), {
      added: match[1] === '-' ? null : Number(match[1]),
      removed: match[2] === '-' ? null : Number(match[2]),
    });
  }
  return { changes, stats };
}

type GitRun = (args: Array<string>, input?: Buffer) => Promise<Buffer>;
type GitPreview = (args: Array<string>, limit: number, input?: Buffer) => Promise<{ output: Buffer; truncated: boolean }>;
type VerifyTrees = (trees: ReadonlyArray<string>) => Promise<boolean>;

function quoteAlternatePath(path: string): string {
  let quoted = '"';
  for (const byte of Buffer.from(path)) {
    quoted += byte >= 0x20 && byte < 0x7f && byte !== 0x22 && byte !== 0x5c ? String.fromCharCode(byte) : `\\${byte.toString(8).padStart(3, '0')}`;
  }
  return `${quoted}"\n`;
}

const MAX_VERIFIED_TREES = 1024;
const MAX_CACHED_LOOSE_OBJECTS = 256;

interface VerifiedTreeRecord {
  readonly packSignature: string;
  readonly looseObjects: ReadonlyArray<{ readonly path: string; readonly signature: string }>;
}

function statSignature(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/** Snapshot the pack directory and verify no external alternates exist. Returns
 *  null when alternates are present or the object directory cannot be inspected
 *  (forces full Git verification). */
async function readPackSignature(objectDirectory: string): Promise<string | null> {
  try {
    await stat(join(objectDirectory, 'info', 'alternates'));
    return null;
  } catch (error) {
    if (!isEnoent(error)) {
      return null;
    }
  }
  const packDir = join(objectDirectory, 'pack');
  let entries: Array<string>;
  try {
    entries = (await readdir(packDir)).filter((name) => name.endsWith('.pack') || name.endsWith('.idx')).sort();
  } catch (error) {
    if (isEnoent(error)) {
      return 'no-pack';
    }
    return null;
  }
  try {
    const stats = await Promise.all(entries.map(async (name) => `${name}=${statSignature(await stat(join(packDir, name), { bigint: true }))}`));
    return stats.join('\n');
  } catch {
    return null;
  }
}

async function snapshotVerifiedTree(objectDirectory: string, objectIds: ReadonlyArray<string>): Promise<VerifiedTreeRecord | null> {
  const packSignature = await readPackSignature(objectDirectory);
  if (packSignature === null) {
    return null;
  }
  const looseObjects: Array<{ path: string; signature: string }> = [];
  for (const oid of objectIds) {
    const loosePath = join(objectDirectory, oid.slice(0, 2), oid.slice(2));
    try {
      const info = await stat(loosePath, { bigint: true });
      if (looseObjects.length >= MAX_CACHED_LOOSE_OBJECTS) {
        return null;
      }
      looseObjects.push({ path: loosePath, signature: statSignature(info) });
    } catch (error) {
      if (!isEnoent(error)) {
        return null;
      }
    }
  }
  return { packSignature, looseObjects };
}

class VerifiedTreeCache {
  private readonly entries = new Map<string, VerifiedTreeRecord>();

  private key(objectDirectory: string, tree: string): string {
    return `${objectDirectory}\0${tree}`;
  }

  async isIntact(objectDirectory: string, trees: ReadonlyArray<string>): Promise<boolean> {
    const unique = [...new Set(trees)];
    if (!unique.length) {
      return true;
    }
    const records: Array<{ key: string; record: VerifiedTreeRecord }> = [];
    for (const tree of unique) {
      const key = this.key(objectDirectory, tree);
      const record = this.entries.get(key);
      if (!record) {
        return false;
      }
      records.push({ key, record });
    }
    const currentPack = await readPackSignature(objectDirectory);
    if (currentPack === null) {
      for (const { key } of records) {
        this.entries.delete(key);
      }
      return false;
    }
    const looseToCheck = new Map<string, string>();
    for (const { key, record } of records) {
      if (record.packSignature !== currentPack) {
        this.entries.delete(key);
        return false;
      }
      for (const item of record.looseObjects) {
        const prev = looseToCheck.get(item.path);
        if (prev !== undefined && prev !== item.signature) {
          this.entries.delete(key);
          return false;
        }
        looseToCheck.set(item.path, item.signature);
      }
    }
    const checks = await Promise.all(
      [...looseToCheck].map(async ([path, expected]) => {
        try {
          return statSignature(await stat(path, { bigint: true })) === expected;
        } catch {
          return false;
        }
      }),
    );
    if (checks.some((ok) => !ok)) {
      for (const { key } of records) {
        this.entries.delete(key);
      }
      return false;
    }
    for (const { key, record } of records) {
      this.entries.delete(key);
      this.entries.set(key, record);
    }
    return true;
  }

  remember(objectDirectory: string, trees: ReadonlyArray<string>, record: VerifiedTreeRecord): void {
    for (const tree of trees) {
      const key = this.key(objectDirectory, tree);
      this.entries.delete(key);
      this.entries.set(key, record);
      if (this.entries.size > MAX_VERIFIED_TREES) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) {
          this.entries.delete(oldest);
        }
      }
    }
  }
}

async function withGit<T>(
  checkout: Checkout,
  operation: (run: GitRun, preview: GitPreview, verify: VerifyTrees) => Promise<T>,
  verifiedCache?: VerifiedTreeCache,
  timeoutMs?: number,
): Promise<T> {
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
    const options: RecorderGitOptions = { gitDir: temp, isolateEnvironment: true, timeoutMs };
    const prefix = ['--literal-pathspecs', '--no-replace-objects'];
    const run: GitRun = (args, input) => runRecorderGit(temp, [...prefix, ...args], { ...options, input });
    const preview: GitPreview = (args, limit, input) => runRecorderGitPreview(temp, [...prefix, ...args], { ...options, input }, limit);
    const verifiedTrees = new Map<string, boolean>();
    const verifiedBlobs = new Set<string>();
    const verify: VerifyTrees = async (trees) => {
      const unique = [...new Set(trees)];
      if (unique.some((tree) => verifiedTrees.get(tree) === false)) {
        return false;
      }
      const unchecked = unique.filter((tree) => !verifiedTrees.has(tree));
      if (!unchecked.length) {
        return true;
      }
      if (verifiedCache && (await verifiedCache.isIntact(objectDirectory, unchecked))) {
        for (const tree of unchecked) {
          verifiedTrees.set(tree, true);
        }
        return true;
      }
      try {
        const { blobs, ids } = await verifyTreeObjects(run, preview, unchecked, verifiedBlobs, format === 'sha1' ? 40 : 64);
        for (const blob of blobs) {
          verifiedBlobs.add(blob);
        }
        for (const tree of unchecked) {
          verifiedTrees.set(tree, true);
        }
        if (verifiedCache) {
          const snapshot = await snapshotVerifiedTree(objectDirectory, ids);
          if (snapshot) {
            verifiedCache.remember(objectDirectory, unchecked, snapshot);
          }
        }
        return true;
      } catch {
        if (unchecked.length === 1) {
          verifiedTrees.set(unchecked[0], false);
        }
        return false;
      }
    };
    return await operation(run, preview, verify);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const DIFF_OPTIONS = ['-r', '--no-commit-id', '--no-ext-diff', '--no-textconv', '--no-color', '-M'];
const PATCH_LIMIT = 256 * 1024;
const MAX_CACHED_DELTAS = 4096;
const MAX_COMPARISONS = 64;
const MAX_COMPARISON_BYTES = 8 * 1024 * 1024;

type FileList = Pick<Extract<RepositoryComparison, { kind: 'available' }>, 'files' | 'summary'>;

function comparisonKey(history: ChangeHistory, checkout: Checkout, from: ChangePoint, to: ChangePoint): string {
  const scope = [history.rootConversationId, history.id, checkout, from.id, to.id, from.observations[checkout.id], to.observations[checkout.id]];
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

class ComparisonCache {
  private readonly entries = new Map<string, { value: FileList; bytes: number }>();
  private bytes = 0;

  get(key: string): FileList | undefined {
    return this.entries.get(key)?.value;
  }

  set(key: string, value: FileList): void {
    if (this.entries.has(key)) {
      return;
    }
    // Budget for the summary and file records, including up to two bytes per string character.
    let bytes = 512;
    for (const file of value.files) {
      bytes += 256 + 2 * (file.key.length + file.path.length + (file.oldPath?.length ?? 0));
      if (bytes > MAX_COMPARISON_BYTES) {
        return;
      }
    }
    for (const [oldest, entry] of this.entries) {
      if (this.entries.size < MAX_COMPARISONS && this.bytes + bytes <= MAX_COMPARISON_BYTES) {
        break;
      }
      this.entries.delete(oldest);
      this.bytes -= entry.bytes;
    }
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
  }
}

async function verifyTreeObjects(
  run: GitRun,
  preview: GitPreview,
  trees: ReadonlyArray<string>,
  verifiedBlobs: ReadonlySet<string>,
  oidLength: number,
): Promise<{ blobs: Array<string>; ids: Array<string> }> {
  const oidPattern = new RegExp(`^[0-9a-f]{${oidLength}}$`);
  if (trees.some((tree) => !oidPattern.test(tree))) {
    throw new Error('Invalid retained tree ID');
  }
  const input = Buffer.from(`${trees.join('\n')}\n`);
  const reachable = (await run(['rev-list', '--objects', '--no-object-names', '--stdin'], input)).toString('utf8').trimEnd().split('\n');
  if (reachable.some((id) => !oidPattern.test(id))) {
    throw new Error('Invalid Git object record');
  }
  const roots = new Set(trees);
  const ids = [...new Set([...trees, ...reachable])];
  const output = await run(['cat-file', '--batch-check=%(objectname) %(objecttype)'], Buffer.from(`${ids.join('\n')}\n`));
  const records = output.toString('utf8').trimEnd().split('\n');
  const blobs: Array<string> = [];
  if (records.length !== ids.length) {
    throw new Error('Invalid Git object batch');
  }
  for (const [index, id] of ids.entries()) {
    const record = records[index];
    if (record === `${id} blob` && !roots.has(id)) {
      if (!verifiedBlobs.has(id)) {
        blobs.push(id);
      }
    } else if (record !== `${id} tree`) {
      throw new Error('Retained Git object unavailable');
    }
  }
  if (blobs.length) {
    // Unlike cat-file --batch, pack-objects fails for missing objects and forces a full read without retaining the output.
    await preview(['pack-objects', '--stdout', '--no-reuse-object', '--window=0', '--compression=0'], 0, Buffer.from(`${blobs.join('\n')}\n`));
  }
  return { blobs, ids };
}

async function availableTrees(trees: ReadonlyArray<string>, verify: VerifyTrees): Promise<Set<string>> {
  const available = new Set<string>();
  const check = async (batch: ReadonlyArray<string>): Promise<void> => {
    if (!batch.length) {
      return;
    }
    if (await verify(batch)) {
      for (const tree of batch) {
        available.add(tree);
      }
    } else if (batch.length > 1) {
      const middle = Math.floor(batch.length / 2);
      await check(batch.slice(0, middle));
      await check(batch.slice(middle));
    }
  };
  await check([...new Set(trees)]);
  return available;
}

async function treeEntries(run: GitRun, tree: string, paths: ReadonlySet<string>) {
  const records = (await run(['ls-tree', '-z', '--full-tree', tree, '--', ...paths])).toString('utf8').split('\0').filter(Boolean);
  const entries = new Map<string, { mode: string; type: string; id: string }>();
  for (const record of records) {
    const match = /^(\d+) (blob|tree|commit) ([0-9a-f]+)\t([\s\S]*)$/.exec(record);
    if (!match) {
      throw new Error('Invalid Git tree record');
    }
    if (paths.has(match[4]) && match[2] !== 'tree') {
      entries.set(match[4], { mode: match[1], type: match[2], id: match[3] });
    }
  }
  return entries;
}

async function singlePathTree(run: GitRun, tree: string, path: string): Promise<string> {
  let entry = (await treeEntries(run, tree, new Set([path]))).get(path);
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

async function patchArgs(run: GitRun, before: string, after: string, file: ChangeFile): Promise<Array<string>> {
  const args = ['diff-tree', ...DIFF_OPTIONS, '--patch'];
  if (file.oldPath !== undefined) {
    const trees = await Promise.all([singlePathTree(run, before, file.oldPath), singlePathTree(run, after, file.path)]);
    return [...args, ...trees];
  }
  if (file.status === 'added' || file.status === 'deleted') {
    // The missing side can contain a directory at the same path. Exclude all its descendants.
    const empty = (await run(['mktree'], Buffer.alloc(0))).toString('utf8').trim();
    return [...args, file.status === 'added' ? empty : before, file.status === 'deleted' ? empty : after, '--', file.path];
  }
  return [...args, before, after, '--', file.path];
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

type OmittedChange = RawChange & { before?: OmittedFile; after?: OmittedFile };

async function reconcileOmissions<T extends RawChange>(
  from: AvailableObservation,
  to: AvailableObservation,
  readChanges: (detectRenames: boolean) => Promise<Array<T>>,
): Promise<{ captured: Array<T>; omitted: Array<OmittedChange>; unknownContents: boolean }> {
  const changes = from.tree === to.tree ? [] : await readChanges(true);
  const omittedFrom = new Map(from.omitted.map((item) => [item.path, item]));
  const omittedTo = new Map(to.omitted.map((item) => [item.path, item]));
  const omittedPaths = new Set([...omittedFrom.keys(), ...omittedTo.keys()]);
  if (!omittedPaths.size) {
    return { captured: changes, omitted: [], unknownContents: false };
  }

  // An omitted path is absent from that endpoint's Git tree. If the other tree contains it, the raw diff includes it.
  const before = new Set(changes.filter((change) => change.status !== 'added').map((change) => change.oldPath ?? change.path));
  const after = new Set(changes.filter((change) => change.status !== 'deleted').map((change) => change.path));
  const touchesOmitted = (change: RawChange) => omittedPaths.has(change.path) || (change.oldPath !== undefined && omittedPaths.has(change.oldPath));
  const captured = changes.filter((change) => !touchesOmitted(change));
  const renamePaths = new Set(
    changes.flatMap((change) => (change.status === 'renamed' && change.oldPath !== undefined && touchesOmitted(change) ? [change.path, change.oldPath] : [])),
  );
  if (renamePaths.size) {
    for (const change of await readChanges(false)) {
      if (renamePaths.has(change.path) && !omittedPaths.has(change.path)) {
        captured.push(change);
      }
    }
  }
  const omitted: Array<OmittedChange> = [];
  for (const path of omittedPaths) {
    const left = omittedFrom.get(path);
    const right = omittedTo.get(path);
    if (left && right && left.size === right.size && left.mtime === right.mtime) {
      continue;
    }
    const leftExists = Boolean(left) || before.has(path);
    const rightExists = Boolean(right) || after.has(path);
    omitted.push({ path, status: !leftExists ? 'added' : !rightExists ? 'deleted' : 'modified', before: left, after: right });
  }
  return { captured, omitted, unknownContents: true };
}

function diffTreeArgs(from: AvailableObservation, to: AvailableObservation, detectRenames: boolean, formats: ReadonlyArray<'--raw' | '--numstat'>): Array<string> {
  return ['diff-tree', ...DIFF_OPTIONS, ...(detectRenames ? [] : ['--no-renames']), ...formats, '-z', from.tree, to.tree];
}

async function readTreeSizesForPaths(run: GitRun, tree: string, paths: ReadonlyArray<string>): Promise<Map<string, number | null>> {
  if (paths.length === 0) {
    return new Map();
  }
  // Scope ls-tree to the omitted paths so large repositories avoid a full tree walk.
  const args = paths.length <= 256 ? ['ls-tree', '-r', '-l', '-z', '--full-tree', tree, '--', ...paths] : ['ls-tree', '-r', '-l', '-z', '--full-tree', tree];
  return treeSizes(await run(args));
}

async function compareTrees(
  run: GitRun,
  from: AvailableObservation,
  to: AvailableObservation,
  includeSizes = true,
): Promise<{ files: ReadonlyArray<ChangeFile>; unknownContents: boolean }> {
  const { captured, omitted, unknownContents } = await reconcileOmissions(from, to, async (detectRenames) => {
    const { changes, stats } = rawAndNumstats(await run(diffTreeArgs(from, to, detectRenames, ['--raw', '--numstat'])));
    return toFiles(changes, stats);
  });
  if (!omitted.length) {
    return { files: captured, unknownContents };
  }
  const beforePaths = omitted.filter((item) => item.before === undefined).map((item) => item.path);
  const afterPaths = omitted.filter((item) => item.after === undefined).map((item) => item.path);
  const [before, after] = includeSizes ? await Promise.all([readTreeSizesForPaths(run, from.tree, beforePaths), readTreeSizesForPaths(run, to.tree, afterPaths)]) : [];
  for (const item of omitted) {
    captured.push({
      key: keyFor(item.path),
      path: item.path,
      status: item.status,
      content: 'omitted',
      added: null,
      removed: null,
      beforeSize: item.before?.size ?? before?.get(item.path) ?? null,
      afterSize: item.after?.size ?? after?.get(item.path) ?? null,
      beforeMtime: item.before?.mtime ?? null,
      afterMtime: item.after?.mtime ?? null,
    });
  }
  return { files: captured, unknownContents };
}

export async function branchDetails(checkout: Checkout, from: GitObservation | undefined, to: GitObservation | undefined): Promise<ChangeHistoryPreviewDetails | undefined> {
  if (from?.kind !== 'available' || to?.kind !== 'available' || ![from.tree, to.tree].every((id) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id))) {
    return undefined;
  }
  try {
    return await withGit(
      checkout,
      async (_, preview) => {
        const { files } = await compareTrees(
          async (args) => {
            const { output, truncated } = await preview(args, 512 * 1024);
            if (truncated) {
              throw new Error('Git preview exceeds size limit');
            }
            return output;
          },
          from,
          to,
          false,
        );
        const { addedLines, removedLines, unknownLines } = summary(files);
        return {
          addedLines,
          removedLines,
          unknownLines,
          files: files.slice(0, 6).map(({ path, oldPath, status, added, removed }) => ({ path, oldPath, status, added, removed })),
        };
      },
      undefined,
      1500,
    );
  } catch {
    return undefined;
  }
}

export async function branchCounts(checkout: Checkout, from: GitObservation | undefined, to: GitObservation | undefined): Promise<BranchCounts> {
  if (from?.kind !== 'available' || to?.kind !== 'available') {
    return null;
  }
  const counts = async (readChanges: (detectRenames: boolean) => Promise<Array<RawChange>>) => {
    const { captured, omitted, unknownContents } = await reconcileOmissions(from, to, readChanges);
    return statusCounts([...captured, ...omitted], unknownContents);
  };
  if (![from.tree, to.tree].every((id) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id))) {
    return null;
  }
  if (from.tree === to.tree) {
    return counts(async () => []);
  }
  try {
    return await withGit(checkout, (run) => counts(async (detectRenames) => rawChanges(await run(diffTreeArgs(from, to, detectRenames, ['--raw'])))));
  } catch {
    return null;
  }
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

async function spansGap(history: ChangeHistory, checkoutId: string, from: number, to: number, verify: VerifyTrees): Promise<boolean> {
  const fromIndex = history.points.findIndex((item) => item.id === from);
  const toIndex = history.points.findIndex((item) => item.id === to);
  const trees: Array<string> = [];
  for (const item of history.points.slice(Math.min(fromIndex, toIndex) + 1, Math.max(fromIndex, toIndex))) {
    const observation = item.observations[checkoutId];
    if (observation?.kind !== 'available') {
      return true;
    }
    trees.push(observation.tree);
  }
  return !(await verify(trees));
}

export class ChangeHistoryReview {
  private readonly adjacentCache = new Map<string, RepositoryDelta>();
  private readonly comparisons = new ComparisonCache();
  private readonly verifiedTrees = new VerifiedTreeCache();

  constructor(private readonly recorder: Pick<ConversationChangeRecorder, 'read'>) {}

  async getHistory(rootId: string, historyId: string): Promise<ReviewHistory | undefined> {
    const history = await this.recorder.read(rootId, historyId);
    if (!history || !history.points.length) {
      return undefined;
    }
    return (await this.project(history)).history;
  }

  /** Compute the baseline..latest comparison for a history (used when an
   *  incremental timeline refresh misses its known prefix). */
  async compareInitial(history: ChangeHistory, initialComparison: { repoIds?: ReadonlyArray<string> }): Promise<HistoryComparison> {
    const first = history.points[0];
    const last = history.points.at(-1);
    if (!last) {
      throw new Error('Empty history');
    }
    const requested = initialComparison.repoIds ? selectedCheckouts(history, initialComparison.repoIds) : history.scope;
    const repositories = await Promise.all(requested.map((checkout) => this.compareCheckout(history, checkout, first, last)));
    return { from: first.id, to: last.id, repositories };
  }

  async project(history: ChangeHistory, initialComparison?: { repoIds?: ReadonlyArray<string> }): Promise<{ history: ReviewHistory; comparison?: HistoryComparison }> {
    const first = history.points[0];
    const last = history.points.at(-1);
    if (!last) {
      throw new Error('Empty history');
    }
    const requested = initialComparison?.repoIds ? selectedCheckouts(history, initialComparison.repoIds) : initialComparison ? history.scope : [];
    const comparisons = new Map<string, RepositoryComparison>(requested.map(({ id }) => [id, { kind: 'unavailable', checkoutId: id }]));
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
        await withGit(
          checkout,
          async (run, _preview, verify) => {
            const trees = history.points.flatMap((item) => {
              const observation = item.observations[checkout.id];
              return observation?.kind === 'available' ? [observation.tree] : [];
            });
            const available = await availableTrees(trees, verify);
            const summary = comparisons.has(checkout.id)
              ? this.compareWithGit(history, checkout, first, last, run, verify, trees.length !== points.length || trees.some((tree) => !available.has(tree)))
              : undefined;
            let previous: ChangePoint | undefined;
            let gap = false;
            const adjacentJobs: Array<{ index: number; previous: ChangePoint; current: ChangePoint; gap: boolean }> = [];
            for (const [index, current] of history.points.entries()) {
              const observation = current.observations[checkout.id];
              const isAvailable = observation?.kind === 'available' && available.has(observation.tree);
              if (isAvailable) {
                points[index].availability[checkout.id] = 'available';
                if (index > 0 && previous) {
                  adjacentJobs.push({ index, previous, current, gap });
                }
                previous = current;
                gap = false;
              } else {
                gap = true;
              }
            }
            await mapWithConcurrency(adjacentJobs, 4, async ({ index, previous: prev, current, gap: hasGap }) => {
              if (summary && prev === first && current === last) {
                const result = await summary;
                points[index].deltas[checkout.id] =
                  result.kind === 'available' ? { kind: 'available', checkoutId: checkout.id, summary: result.summary, incomplete: hasGap } : result;
              } else {
                points[index].deltas[checkout.id] = await this.adjacent(history, checkout, prev, current, run, verify, hasGap);
              }
            });
            if (summary) {
              comparisons.set(checkout.id, await summary);
            }
          },
          this.verifiedTrees,
        );
      } catch {
        // The checkout remains unavailable when its review context cannot be opened.
      }
    });
    const timeline = { id: history.id, baselineId: first.id, scope: history.scope.map(({ id, label }) => ({ id, label })), points };
    return initialComparison ? { history: timeline, comparison: { from: first.id, to: last.id, repositories: [...comparisons.values()] } } : { history: timeline };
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
      result = await withGit(
        checkout,
        async (run, preview, verify) => {
          const comparison = await this.compareWithGit(history, checkout, first, last, run, verify, false);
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
          const patch = await preview(await patchArgs(run, before.tree, after.tree, file), PATCH_LIMIT);
          return renderPatch(patch.output, patch.truncated);
        },
        this.verifiedTrees,
      );
    } catch {
      return { kind: 'unavailable' };
    }
    if (!result) {
      throw new RangeError('Unknown comparison file');
    }
    return result;
  }

  /** Resolve opaque file keys against the exact recorded comparisons before
   * consulting disk. Neither client paths nor a decoded key are trusted. */
  async unchangedQuotes(history: ChangeHistory, checkout: Checkout, quotes: ReadonlyArray<ChangeQuoteRef>): Promise<Array<ChangeQuoteRef>> {
    const latest = history.points.at(-1);
    const after = latest?.observations[checkout.id];
    if (!latest || after?.kind !== 'available') {
      return [];
    }
    return withGit(
      checkout,
      async (run, _preview, verify) => {
        const files = new Map<ChangeQuoteRef, ChangeFile>();
        for (const from of new Set(quotes.map((quote) => quote.from))) {
          const first = history.points.find((item) => item.id === from);
          if (!first || first === latest) {
            continue;
          }
          const comparison = await this.compareWithGit(history, checkout, first, latest, run, verify, false);
          if (comparison.kind !== 'available') {
            continue;
          }
          for (const quote of quotes) {
            if (quote.from === from) {
              const file = comparison.files.find((item) => item.key === quote.fileKey);
              if (file?.content === 'text') {
                files.set(quote, file);
              }
            }
          }
        }
        if (!files.size) {
          return [];
        }
        const paths = new Set([...files.values()].flatMap((file) => (file.oldPath ? [file.oldPath, file.path] : [file.path])));
        const recorded = await treeEntries(run, after.tree, paths);
        const matches = await matchingWorktreePaths(checkout, paths, recorded);
        return [...files].flatMap(([quote, file]) => {
          const present = recorded.has(file.path) === (file.status !== 'deleted');
          return present && matches.has(file.path) && (!file.oldPath || matches.has(file.oldPath)) ? [quote] : [];
        });
      },
      this.verifiedTrees,
    );
  }

  private async adjacent(
    history: ChangeHistory,
    checkout: Checkout,
    from: ChangePoint,
    to: ChangePoint,
    run: GitRun,
    verify: VerifyTrees,
    incomplete: boolean,
  ): Promise<RepositoryDelta> {
    const key = `${comparisonKey(history, checkout, from, to)}:${incomplete}`;
    const cached = this.adjacentCache.get(key);
    if (cached) {
      return cached;
    }
    const result = await this.compareWithGit(history, checkout, from, to, run, verify, incomplete, false);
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
    // Fast path: when the comparison is already cached AND the object store
    // fingerprint for the endpoints and intermediate trees is still intact,
    // serve directly without creating a temporary Git repository.
    const key = comparisonKey(history, checkout, from, to);
    const cachedList = this.comparisons.get(key);
    if (cachedList) {
      const objectDirectory = join(checkout.commonGitDir, 'objects');
      if (await this.verifiedTrees.isIntact(objectDirectory, [first.tree, last.tree])) {
        const fromIndex = history.points.findIndex((item) => item.id === from.id);
        const toIndex = history.points.findIndex((item) => item.id === to.id);
        const intermediate = history.points.slice(Math.min(fromIndex, toIndex) + 1, Math.max(fromIndex, toIndex));
        let hasUnavailableIntermediate = false;
        const intermediateTrees: Array<string> = [];
        for (const item of intermediate) {
          const obs = item.observations[checkout.id];
          if (obs?.kind !== 'available') {
            hasUnavailableIntermediate = true;
            break;
          }
          intermediateTrees.push(obs.tree);
        }
        if (hasUnavailableIntermediate) {
          return { kind: 'available', checkoutId: checkout.id, ...cachedList, incomplete: true };
        }
        if (await this.verifiedTrees.isIntact(objectDirectory, intermediateTrees)) {
          return { kind: 'available', checkoutId: checkout.id, ...cachedList, incomplete: false };
        }
      }
    }
    try {
      return await withGit(
        checkout,
        async (run, _preview, verify) => {
          const comparison = await this.compareWithGit(history, checkout, from, to, run, verify, false);
          if (comparison.kind === 'unavailable') {
            return comparison;
          }
          return { ...comparison, incomplete: await spansGap(history, checkout.id, from.id, to.id, verify) };
        },
        this.verifiedTrees,
      );
    } catch {
      return { kind: 'unavailable', checkoutId: checkout.id };
    }
  }

  private async compareWithGit(
    history: ChangeHistory,
    checkout: Checkout,
    from: ChangePoint,
    to: ChangePoint,
    run: GitRun,
    verify: VerifyTrees,
    incomplete: boolean,
    cacheResult = true,
  ): Promise<RepositoryComparison> {
    const first = from.observations[checkout.id];
    const last = to.observations[checkout.id];
    if (first?.kind !== 'available' || last?.kind !== 'available' || !(await verify([first.tree, last.tree]))) {
      return { kind: 'unavailable', checkoutId: checkout.id };
    }
    try {
      const key = comparisonKey(history, checkout, from, to);
      let list = this.comparisons.get(key);
      if (!list) {
        const { files, unknownContents } = await compareTrees(run, first, last);
        list = { files, summary: summary(files, unknownContents) };
        if (cacheResult) {
          this.comparisons.set(key, list);
        }
      }
      return { kind: 'available', checkoutId: checkout.id, ...list, incomplete };
    } catch {
      return { kind: 'unavailable', checkoutId: checkout.id };
    }
  }
}
