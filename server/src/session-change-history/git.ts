import { constants, watch } from 'node:fs';
import type { BigIntStats, FSWatcher } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readlink, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { debuglog, TextDecoder } from 'node:util';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { mapWithConcurrency } from '../concurrency.js';
import { RecorderGitError, runRecorderGit } from '../git-process.js';
import type { RecorderGitOptions } from '../git-process.js';

export interface Checkout {
  readonly id: string;
  readonly label: string;
  readonly checkoutPath: string;
  readonly gitDir: string;
  readonly commonGitDir: string;
  readonly identity: { readonly checkout: string; readonly gitDir: string; readonly commonGitDir: string };
}

export interface OmittedFile {
  readonly path: string;
  readonly size: number;
  readonly mtime: number;
}

export type GitObservation = { readonly kind: 'available'; readonly tree: string; readonly omitted: ReadonlyArray<OmittedFile> } | { readonly kind: 'unavailable' };

export type GitDiscovery<T> = { readonly kind: 'found'; readonly value: T } | { readonly kind: 'none' } | { readonly kind: 'unavailable' };

const debug = debuglog('pimote-history');
const MAX_CONTENT_BYTES = 10 * 1024 * 1024;
/** Upper bound on in-memory blob bytes retained during one capture so missing
 *  blobs do not need a second disk read while keeping memory bounded. */
const MAX_BUFFERED_BLOB_BYTES = 32 * 1024 * 1024;
const pathDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function gitLine(output: Buffer): string {
  const text = pathDecoder.decode(output);
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

async function canonicalPath(path: string): Promise<string> {
  return pathDecoder.decode(await realpath(path, { encoding: 'buffer' }));
}

async function pathIdentity(path: string): Promise<string> {
  const info = await stat(path, { bigint: true });
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

async function hasNoGitMarkers(cwd: string, stopAtBoundary = false): Promise<boolean> {
  let current = cwd;
  for (;;) {
    let device: number;
    try {
      const info = await stat(current);
      if (!info.isDirectory()) {
        return false;
      }
      device = info.dev;
    } catch {
      return false;
    }
    try {
      await lstat(join(current, '.git'));
      return false;
    } catch (error) {
      if (!missing(error)) {
        return false;
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      return !stopAtBoundary;
    }
    if (stopAtBoundary) {
      try {
        if ((await stat(parent)).dev !== device) {
          return true;
        }
      } catch {
        return false;
      }
    }
    current = parent;
  }
}

async function confirmedNoCheckout(cwd: string, error: unknown): Promise<boolean> {
  if (!(error instanceof RecorderGitError) || error.exitCode !== 128 || error.signal !== null) {
    return false;
  }
  if (/^fatal: not a git repository \(or any of the parent directories\): \.git(?:\n|$)/.test(error.stderr)) {
    return hasNoGitMarkers(cwd);
  }
  if (
    /^fatal: not a git repository \(or any parent up to mount point [\s\S]*\)\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.(?:\n|$)/.test(
      error.stderr,
    )
  ) {
    return hasNoGitMarkers(cwd, true);
  }
  if (error.stderr.startsWith('fatal: this operation must be run in a work tree')) {
    try {
      return gitLine(await runRecorderGit(cwd, ['rev-parse', '--is-bare-repository'])) === 'true';
    } catch {
      return false;
    }
  }
  return false;
}

async function resolveCheckout(path: string, label: string, exact: boolean): Promise<GitDiscovery<Checkout>> {
  const candidate = await canonicalPath(path).catch(() => null);
  if (!candidate) {
    return { kind: 'unavailable' };
  }
  let rawTop: string;
  let rawGitDir: string | undefined;
  let rawCommonGitDir: string | undefined;
  if (!candidate.includes('\n')) {
    try {
      const output = gitLine(await runRecorderGit(candidate, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']));
      const lines = output.split('\n');
      if (lines.length === 3) {
        [rawTop, rawGitDir, rawCommonGitDir] = lines;
      } else {
        // Fallback when one of the resolved paths itself contains a newline.
        rawTop = gitLine(await runRecorderGit(candidate, ['rev-parse', '--show-toplevel']));
      }
    } catch (error) {
      return (await confirmedNoCheckout(candidate, error)) ? { kind: 'none' } : { kind: 'unavailable' };
    }
  } else {
    try {
      rawTop = gitLine(await runRecorderGit(candidate, ['rev-parse', '--show-toplevel']));
    } catch (error) {
      return (await confirmedNoCheckout(candidate, error)) ? { kind: 'none' } : { kind: 'unavailable' };
    }
  }
  const checkoutPath = await canonicalPath(rawTop).catch(() => null);
  if (!checkoutPath) {
    return { kind: 'unavailable' };
  }
  if (exact && candidate !== checkoutPath) {
    return { kind: 'none' };
  }
  try {
    const [gitDir, commonGitDir] =
      rawGitDir !== undefined && rawCommonGitDir !== undefined
        ? await Promise.all([canonicalPath(rawGitDir), canonicalPath(rawCommonGitDir)])
        : await Promise.all([
            runRecorderGit(checkoutPath, ['rev-parse', '--absolute-git-dir']).then((out) => canonicalPath(gitLine(out))),
            runRecorderGit(checkoutPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']).then((out) => canonicalPath(gitLine(out))),
          ]);
    const [checkoutId, gitDirId, commonGitDirId] = await Promise.all([pathIdentity(checkoutPath), pathIdentity(gitDir), pathIdentity(commonGitDir)]);
    const identity = {
      checkout: checkoutId,
      gitDir: gitDirId,
      commonGitDir: commonGitDirId,
    };
    const id = createHash('sha256')
      .update(JSON.stringify([checkoutPath, gitDir, commonGitDir, identity.checkout, identity.gitDir, identity.commonGitDir]))
      .digest('hex');
    return { kind: 'found', value: { id, label, checkoutPath, gitDir, commonGitDir, identity } };
  } catch {
    return { kind: 'unavailable' };
  }
}

function isInsideCheckout(path: string, checkoutPath: string): boolean {
  const suffix = relative(checkoutPath, path);
  return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`));
}

/** Resolve one trusted cwd without expanding hub membership. */
export async function resolveCwdCheckout(cwd: string, knownCheckouts: ReadonlyArray<Checkout> = []): Promise<GitDiscovery<Checkout>> {
  const result = await resolveCheckout(cwd, '.', false);
  if (result.kind === 'unavailable' || knownCheckouts.length === 0) {
    return result;
  }
  const canonicalCwd = await canonicalPath(cwd).catch(() => null);
  if (!canonicalCwd) {
    return { kind: 'unavailable' };
  }
  const enclosing = knownCheckouts.filter((checkout) => isInsideCheckout(canonicalCwd, checkout.checkoutPath));
  if (enclosing.length === 0) {
    return result;
  }
  if (result.kind === 'none') {
    return { kind: 'unavailable' };
  }
  if (enclosing.some((checkout) => checkout.checkoutPath !== result.value.checkoutPath && isInsideCheckout(checkout.checkoutPath, result.value.checkoutPath))) {
    return { kind: 'unavailable' };
  }
  return result;
}

/** Resolve the root checkout and the workspace registry's direct hub members. */
export async function discoverCheckouts(
  cwd: string,
  workspaces: Pick<WorkspaceRegistry, 'readHistoryWorkspace'>,
  resolvedRoot?: GitDiscovery<Checkout>,
): Promise<GitDiscovery<ReadonlyArray<Checkout>>> {
  const canonicalCwd = await canonicalPath(cwd).catch(() => null);
  if (!canonicalCwd) {
    return { kind: 'unavailable' };
  }
  const root = resolvedRoot ?? (await resolveCwdCheckout(canonicalCwd));
  if (root.kind === 'unavailable') {
    return root;
  }
  const listing = await workspaces.readHistoryWorkspace(canonicalCwd, root.kind === 'found' ? root.value.checkoutPath : undefined).catch(() => ({ kind: 'unavailable' as const }));
  if (listing.kind === 'unavailable') {
    return listing;
  }
  const checkouts = new Map<string, Checkout>();
  if (root.kind === 'found') {
    checkouts.set(root.value.id, root.value);
  }
  const workspace = listing.kind === 'found' ? listing.value : undefined;
  for (const member of workspace?.members ?? []) {
    if (!workspace || basename(member.name) !== member.name || member.name === '.' || member.name === '..') {
      return { kind: 'unavailable' };
    }
    const child = join(workspace.path, member.name);
    const info = await lstat(child).catch(() => null);
    let candidate: string;
    if (member.representation === 'symlink') {
      if (!info?.isSymbolicLink()) {
        return { kind: 'unavailable' };
      }
      const target = await canonicalPath(child).catch(() => null);
      if (!target) {
        return { kind: 'unavailable' };
      }
      const recorded = await canonicalPath(member.path).catch(() => null);
      if (target !== recorded) {
        return { kind: 'unavailable' };
      }
      candidate = target;
    } else {
      if (!info?.isDirectory() || !member.worktreePath || resolve(member.worktreePath) !== resolve(child)) {
        return { kind: 'unavailable' };
      }
      candidate = member.worktreePath;
    }
    const checkout = await resolveCheckout(candidate, member.name, true);
    if (checkout.kind === 'unavailable') {
      return checkout;
    }
    if (checkout.kind === 'found' && !checkouts.has(checkout.value.id)) {
      checkouts.set(checkout.value.id, checkout.value);
    }
  }
  return checkouts.size ? { kind: 'found', value: [...checkouts.values()] } : { kind: 'none' };
}

/** Match checkout identity independently of labels and recorded IDs. */
export function sameCheckout(left: Checkout, right: Checkout): boolean {
  return (
    left.checkoutPath === right.checkoutPath &&
    left.gitDir === right.gitDir &&
    left.commonGitDir === right.commonGitDir &&
    left.identity.checkout === right.identity.checkout &&
    left.identity.gitDir === right.identity.gitDir &&
    left.identity.commonGitDir === right.identity.commonGitDir
  );
}

function gitOptions(checkout: Checkout, indexFile?: string): RecorderGitOptions {
  return {
    gitDir: checkout.gitDir,
    workTree: checkout.checkoutPath,
    objectDirectory: join(checkout.commonGitDir, 'objects'),
    indexFile,
  };
}

type IndexPath = { readonly path: string; readonly gitlink?: string };

const collision = Symbol('capture collision');

class CaptureCollision extends Error {
  readonly [collision] = true;
}

async function eligiblePaths(checkout: Checkout): Promise<Array<IndexPath>> {
  const options = { ...gitOptions(checkout), rejectStderr: true };
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const tracked = decoder.decode(await runRecorderGit(checkout.checkoutPath, ['ls-files', '--stage', '--full-name', '-z'], options));
  const untracked = decoder.decode(await runRecorderGit(checkout.checkoutPath, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z'], options));
  const paths = new Map<string, IndexPath>();
  for (const record of tracked.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    const match = /^(\d+) ([0-9a-f]+) ([0-3])$/.exec(record.slice(0, tab));
    if (tab < 0 || !match) {
      throw new Error('Invalid index entry');
    }
    const path = record.slice(tab + 1);
    const current = paths.get(path);
    if (!current || match[3] === '0' || (match[3] === '2' && !current.gitlink)) {
      paths.set(path, match[1] === '160000' ? { path, gitlink: match[2] } : { path });
    }
  }
  for (const path of untracked.split('\0').filter(Boolean)) {
    if (!paths.has(path)) {
      paths.set(path, { path });
    }
  }
  return [...paths.values()].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

async function verifyEligiblePaths(checkout: Checkout, expected: ReadonlyArray<IndexPath>): Promise<void> {
  if (JSON.stringify(await eligiblePaths(checkout)) !== JSON.stringify(expected)) {
    throw new CaptureCollision('Eligible paths changed during capture');
  }
}

function missing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

type ParentDirectory = { readonly path: string; readonly dev: number; readonly ino: number; readonly birthtimeMs: number };

/** Refuse paths whose intermediate directories are links or have disappeared.
 *  When `parentCache` is supplied, intermediate directory `lstat` results are
 *  memoized across the capture and re-verified once after all reads complete. */
async function worktreePath(
  root: string,
  path: string,
  parentCache?: Map<string, ParentDirectory | null>,
): Promise<{ path: string; parents: Array<ParentDirectory> } | 'missing' | null> {
  const parts = path.split('/');
  const name = parts.at(-1);
  if (name === undefined || parts.some((part) => part === '' || part === '.' || part === '..' || part === '.git')) {
    return null;
  }
  const parents: Array<ParentDirectory> = [];
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    if (parentCache?.has(parent)) {
      const cached = parentCache.get(parent);
      if (!cached) {
        return null;
      }
      parents.push(cached);
      continue;
    }
    try {
      const info = await lstat(parent);
      if (!info.isDirectory()) {
        parentCache?.set(parent, null);
        return null;
      }
      const record: ParentDirectory = { path: parent, dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs };
      parentCache?.set(parent, record);
      parents.push(record);
    } catch (error) {
      if (missing(error)) {
        parentCache?.set(parent, null);
        return 'missing';
      }
      throw error;
    }
  }
  return { path: join(parent, name), parents };
}

async function verifyParents(parents: Iterable<ParentDirectory>): Promise<void> {
  await mapWithConcurrency([...parents], 24, async (parent) => {
    const info = await lstat(parent.path).catch((error: unknown) => {
      if (!missing(error)) {
        throw error;
      }
      return null;
    });
    if (!info?.isDirectory() || info.dev !== parent.dev || info.ino !== parent.ino || info.birthtimeMs !== parent.birthtimeMs) {
      throw new CaptureCollision('Directory changed during capture');
    }
  });
}

type Content =
  | { readonly kind: 'blob'; readonly mode: string; readonly bytes: Buffer }
  | { readonly kind: 'gitlink'; readonly oid: string }
  | { readonly kind: 'omitted'; readonly size: number; readonly mtime: number };

async function submoduleHead(path: string, indexOid: string): Promise<string> {
  const gitEntry = await lstat(join(path, '.git')).catch((error: unknown) => {
    if (missing(error)) {
      return null;
    }
    throw error;
  });
  if (!gitEntry) {
    return indexOid;
  }
  const root = await canonicalPath(gitLine(await runRecorderGit(path, ['rev-parse', '--show-toplevel'])));
  if (root !== (await canonicalPath(path))) {
    throw new Error('Invalid submodule checkout');
  }
  const head = gitLine(await runRecorderGit(path, ['rev-parse', '--verify', 'HEAD']));
  if (!/^[0-9a-f]+$/.test(head)) {
    throw new Error('Invalid submodule HEAD');
  }
  return head;
}

async function regularFile(path: string): Promise<Content> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) {
      throw new CaptureCollision('File changed during capture');
    }
    if (before.size > MAX_CONTENT_BYTES) {
      return omittedContent(before);
    }
    const buffer = Buffer.allocUnsafe(Number(before.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (!sameMarkerStats(before, after) || BigInt(length) !== after.size) {
      throw new CaptureCollision('File changed during capture');
    }
    return { kind: 'blob', mode: after.mode & 0o100n ? '100755' : '100644', bytes: buffer.subarray(0, length) };
  } finally {
    await file.close();
  }
}

async function readContent(root: string, entry: IndexPath, parentCache?: Map<string, ParentDirectory | null>): Promise<Content | null> {
  const target = await worktreePath(root, entry.path, parentCache);
  if (!target || target === 'missing') {
    return null;
  }
  const info = await fileInfo(target.path);
  const content =
    info &&
    (await readPathContent(target.path, entry, info).catch((error: unknown) => {
      if (!missing(error)) {
        throw error;
      }
      return null;
    }));
  if (!parentCache) {
    await verifyParents(target.parents);
  }
  return content;
}

async function fileInfo(path: string): Promise<BigIntStats | null> {
  return lstat(path, { bigint: true }).catch((error: unknown) => {
    if (!missing(error)) {
      throw error;
    }
    return null;
  });
}

function omittedContent(info: BigIntStats): Content {
  const nanosPerSecond = 1_000_000_000n;
  const mtime = Number(info.mtimeNs / nanosPerSecond) * 1000 + Number(info.mtimeNs % nanosPerSecond) / 1e6;
  return { kind: 'omitted', size: Number(info.size), mtime };
}

async function readPathContent(path: string, entry: IndexPath, info: BigIntStats): Promise<Content | null> {
  if (info.isSymbolicLink()) {
    return { kind: 'blob', mode: '120000', bytes: await readlink(path, { encoding: 'buffer' }) };
  }
  if (info.isFile()) {
    return info.size > MAX_CONTENT_BYTES ? omittedContent(info) : regularFile(path);
  }
  if (info.isDirectory() && entry.gitlink) {
    return { kind: 'gitlink', oid: await submoduleHead(path, entry.gitlink) };
  }
  return null;
}

function blobOid(format: 'sha1' | 'sha256', bytes: Buffer): string {
  return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function sameMarkerStats(before: BigIntStats, after: BigIntStats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mode === after.mode &&
    before.birthtimeNs === after.birthtimeNs &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

async function writeMissingBlobs(
  checkout: Checkout,
  stagingDir: string,
  format: 'sha1' | 'sha256',
  options: RecorderGitOptions,
  missingItems: ReadonlyArray<{ readonly oid: string; readonly entry: IndexPath; readonly bytes?: Buffer }>,
): Promise<void> {
  if (missingItems.length === 0) {
    return;
  }
  const resolveBytes = async (item: { readonly oid: string; readonly entry: IndexPath; readonly bytes?: Buffer }): Promise<Buffer> => {
    if (item.bytes !== undefined) {
      return item.bytes;
    }
    const content = await readContent(checkout.checkoutPath, item.entry);
    if (!content || content.kind !== 'blob' || blobOid(format, content.bytes) !== item.oid) {
      throw new CaptureCollision('File changed during capture');
    }
    return content.bytes;
  };

  if (missingItems.length === 1 || stagingDir.includes('\n')) {
    for (const item of missingItems) {
      const bytes = await resolveBytes(item);
      const written = gitLine(await runRecorderGit(checkout.checkoutPath, ['hash-object', '-w', '--stdin'], { ...options, input: bytes }));
      if (written !== item.oid) {
        throw new Error('Invalid written Git blob');
      }
    }
    return;
  }

  // Batch multiple missing blobs into one `git hash-object -w --no-filters --stdin-paths`
  // invocation using private staging files so worktree paths are never exposed to Git.
  const blobDir = join(stagingDir, 'blobs');
  await mkdir(blobDir, { recursive: true });
  try {
    const filePaths: Array<string> = [];
    for (let index = 0; index < missingItems.length; index++) {
      const bytes = await resolveBytes(missingItems[index]);
      const filePath = join(blobDir, String(index));
      await writeFile(filePath, bytes);
      filePaths.push(filePath);
    }
    const output = await runRecorderGit(checkout.checkoutPath, ['hash-object', '-w', '--no-filters', '--stdin-paths'], {
      ...options,
      input: Buffer.from(`${filePaths.join('\n')}\n`),
    });
    const written = output.toString('utf8').trimEnd().split('\n');
    if (written.length !== missingItems.length) {
      throw new Error('Invalid written Git blob batch');
    }
    for (let index = 0; index < missingItems.length; index++) {
      if (written[index] !== missingItems[index].oid) {
        throw new Error('Invalid written Git blob');
      }
    }
  } finally {
    await rm(blobDir, { recursive: true, force: true });
  }
}

type AvailableSnapshot = Extract<GitObservation, { kind: 'available' }>;
type SnapshotFile = {
  readonly info: BigIntStats;
  readonly object: { readonly mode: string; readonly oid: string } | Omit<OmittedFile, 'path'>;
};
type CheckoutSnapshot = {
  readonly format: 'sha1' | 'sha256';
  readonly files: ReadonlyMap<string, SnapshotFile>;
  readonly observation: AvailableSnapshot;
  readonly directories: ReadonlyArray<string>;
};

async function scanCheckout(checkout: Checkout, previous?: CheckoutSnapshot, dirty?: ReadonlySet<string>): Promise<CheckoutSnapshot> {
  const format = gitLine(await runRecorderGit(checkout.checkoutPath, ['rev-parse', '--show-object-format'], gitOptions(checkout)));
  if (format !== 'sha1' && format !== 'sha256') {
    throw new Error('Unknown Git object format');
  }
  const priorFiles = previous?.format === format ? previous.files : undefined;
  const files = new Map<string, SnapshotFile>();
  const blobs = new Map<string, { entry: IndexPath; bytes?: Buffer }>();
  let bufferedBytes = 0;
  let changed = !priorFiles;
  const parentCache = new Map<string, ParentDirectory | null>();
  const eligible = await eligiblePaths(checkout);
  const paths = await mapWithConcurrency(eligible, 24, async (entry) => {
    const target = await worktreePath(checkout.checkoutPath, entry.path, parentCache);
    return target && target !== 'missing' ? { path: target.path, info: await fileInfo(target.path) } : null;
  });
  for (const [index, entry] of eligible.entries()) {
    const path = paths[index];
    if (!path?.info) {
      continue;
    }
    const { info } = path;
    const old = priorFiles?.get(entry.path);
    if (old && !entry.gitlink && !dirty?.has(entry.path) && sameMarkerStats(old.info, info)) {
      files.set(entry.path, old);
      continue;
    }
    const content = await readPathContent(path.path, entry, info).catch((error: unknown) => {
      if (missing(error) || (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ELOOP')) {
        throw new CaptureCollision('File changed during capture');
      }
      throw error;
    });
    if (!content) {
      continue;
    }
    const current = await fileInfo(path.path);
    if (!current || !sameMarkerStats(info, current)) {
      throw new CaptureCollision('File changed during capture');
    }
    if (content.kind === 'omitted') {
      const { size, mtime } = content;
      const object = { size, mtime };
      files.set(entry.path, { info, object });
      changed ||= !old || !('size' in old.object) || old.object.size !== size || old.object.mtime !== mtime;
      continue;
    }
    const oid = content.kind === 'gitlink' ? content.oid : blobOid(format, content.bytes);
    const mode = content.kind === 'gitlink' ? '160000' : content.mode;
    const sameEntry = old && 'oid' in old.object && old.object.oid === oid && old.object.mode === mode;
    if (!sameEntry && content.kind === 'blob' && !blobs.has(oid)) {
      if (bufferedBytes + content.bytes.length <= MAX_BUFFERED_BLOB_BYTES) {
        bufferedBytes += content.bytes.length;
        blobs.set(oid, { entry, bytes: content.bytes });
      } else {
        blobs.set(oid, { entry });
      }
    }
    files.set(entry.path, { info, object: { mode, oid } });
    changed ||= !sameEntry;
  }
  const parents = Array.from(parentCache.values()).filter((parent): parent is ParentDirectory => parent !== null);
  await verifyParents(parents);
  const directories = [checkout.checkoutPath, ...parents.map((parent) => parent.path)];
  if (previous && !changed && files.size === priorFiles?.size) {
    return { format, files, directories, observation: previous.observation };
  }
  await verifyEligiblePaths(checkout, eligible);
  const staging = await mkdtemp(join(tmpdir(), 'pimote-history-index-'));
  try {
    const observation = await writeSnapshotTree(checkout, join(staging, 'index'), format, files, blobs, eligible);
    return { format, files, directories, observation };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function writeSnapshotTree(
  checkout: Checkout,
  indexFile: string,
  format: 'sha1' | 'sha256',
  files: ReadonlyMap<string, SnapshotFile>,
  blobs: ReadonlyMap<string, { entry: IndexPath; bytes?: Buffer }>,
  eligible: ReadonlyArray<IndexPath>,
): Promise<AvailableSnapshot> {
  const options = { ...gitOptions(checkout, indexFile), disableHooks: true };
  const ids = [...blobs.keys()];
  if (ids.length) {
    const probe = join(dirname(indexFile), 'probe.git');
    await runRecorderGit(dirname(indexFile), ['init', '--bare', '--template=', `--object-format=${format}`, probe], {
      isolateEnvironment: true,
      disableHooks: true,
    });
    const output = await runRecorderGit(probe, ['--no-replace-objects', 'cat-file', '--batch-check=%(objectname) %(objecttype)'], {
      gitDir: probe,
      objectDirectory: join(checkout.commonGitDir, 'objects'),
      isolateEnvironment: true,
      disableHooks: true,
      input: Buffer.from(`${ids.join('\n')}\n`),
    });
    const results = output.toString('utf8').trimEnd().split('\n');
    if (results.length !== ids.length) {
      throw new Error('Invalid Git object batch');
    }
    const missingItems: Array<{ oid: string; entry: IndexPath; bytes?: Buffer }> = [];
    for (let index = 0; index < ids.length; index++) {
      const oid = ids[index];
      if (results[index] === `${oid} blob`) {
        continue;
      }
      if (results[index] !== `${oid} missing`) {
        throw new Error('Invalid Git blob');
      }
      const source = blobs.get(oid);
      if (!source) {
        throw new Error('Missing Git blob source');
      }
      missingItems.push({ oid, entry: source.entry, bytes: source.bytes });
    }
    await writeMissingBlobs(checkout, dirname(indexFile), format, options, missingItems);
  }
  await verifyEligiblePaths(checkout, eligible);
  const records: Array<Buffer> = [];
  const omitted: Array<OmittedFile> = [];
  for (const [path, { object }] of files) {
    if ('oid' in object) {
      records.push(Buffer.from(`${object.mode} ${object.oid}\t${path}\0`));
    } else {
      omitted.push({ path, ...object });
    }
  }
  await runRecorderGit(checkout.checkoutPath, ['read-tree', '--empty'], options);
  if (records.length) {
    await runRecorderGit(checkout.checkoutPath, ['update-index', '-z', '--index-info'], { ...options, input: Buffer.concat(records) });
  }
  const tree = gitLine(await runRecorderGit(checkout.checkoutPath, ['write-tree'], options));
  return { kind: 'available', tree, omitted };
}

async function verifyCheckoutUnchanged(checkout: Checkout, gitMarkerBefore: BigIntStats): Promise<boolean> {
  try {
    const [canonical, checkoutId, gitDirId, commonGitDirId, gitMarkerAfter] = await Promise.all([
      canonicalPath(checkout.checkoutPath),
      pathIdentity(checkout.checkoutPath),
      pathIdentity(checkout.gitDir),
      pathIdentity(checkout.commonGitDir),
      lstat(join(checkout.checkoutPath, '.git'), { bigint: true }),
    ]);
    return (
      canonical === checkout.checkoutPath &&
      checkoutId === checkout.identity.checkout &&
      gitDirId === checkout.identity.gitDir &&
      commonGitDirId === checkout.identity.commonGitDir &&
      // A normal Git index/ref rewrite can touch the .git directory metadata without replacing it.
      ((gitMarkerBefore.isDirectory() && gitMarkerAfter.isDirectory()) || sameMarkerStats(gitMarkerBefore, gitMarkerAfter))
    );
  } catch {
    return false;
  }
}

async function absent(root: string, path: string): Promise<boolean> {
  const target = await worktreePath(root, path);
  if (!target || target === 'missing') {
    return target === 'missing';
  }
  const gone = await lstat(target.path).then(() => false, missing);
  await verifyParents(target.parents);
  return gone;
}

/** Check only paths resolved from recorded changes. A missing blob requires
 * actual absence, not just an unreadable file or a path behind a symlink. */
export async function matchingWorktreePaths(checkout: Checkout, paths: ReadonlySet<string>, recorded: ReadonlyMap<string, { mode: string; id: string }>): Promise<Set<string>> {
  const matches = new Set<string>();
  const marker = await lstat(join(checkout.checkoutPath, '.git'), { bigint: true });
  const current = await resolveCheckout(checkout.checkoutPath, checkout.label, true);
  if (current.kind !== 'found' || !sameCheckout(checkout, current.value)) {
    return matches;
  }
  for (const path of paths) {
    const expected = recorded.get(path);
    try {
      if (!expected) {
        if (await absent(checkout.checkoutPath, path)) {
          matches.add(path);
        }
        continue;
      }
      const content = await readContent(checkout.checkoutPath, { path });
      if (content?.kind === 'blob' && content.mode === expected.mode && blobOid(expected.id.length === 40 ? 'sha1' : 'sha256', content.bytes) === expected.id) {
        matches.add(path);
      }
    } catch {
      // An unreadable file makes only its own quotes stale.
    }
  }
  return (await verifyCheckoutUnchanged(checkout, marker)) ? matches : new Set();
}

async function captureSnapshot(checkout: Checkout, previous?: CheckoutSnapshot, dirty?: ReadonlySet<string>): Promise<CheckoutSnapshot | undefined> {
  const current = await resolveCheckout(checkout.checkoutPath, checkout.label, true);
  if (current.kind !== 'found' || !sameCheckout(checkout, current.value)) {
    debug('Checkout identity not confirmed before capture: %s', current.kind);
    return;
  }
  const gitMarkerBefore = await fileInfo(join(checkout.checkoutPath, '.git'));
  if (!gitMarkerBefore) {
    return;
  }
  const snapshot = await scanCheckout(checkout, previous, dirty);
  if (await verifyCheckoutUnchanged(checkout, gitMarkerBefore)) {
    return snapshot;
  }
  debug('Checkout identity changed during capture');
}

/** Capture one checkout without modifying its index, refs, or files. */
export async function captureCheckout(checkout: Checkout): Promise<GitObservation> {
  try {
    return (await captureSnapshot(checkout))?.observation ?? { kind: 'unavailable' };
  } catch (error) {
    debug('Could not capture Git tree: %s', error);
    return { kind: 'unavailable' };
  }
}

const MAX_WATCHED_CHECKOUTS = 8;
const MAX_WATCHED_DIRECTORIES = 128;
const MAX_WATCH_EVENTS = 2048;

class WatchedCheckout {
  snapshot?: CheckoutSnapshot;
  private readonly watchers = new Map<string, FSWatcher>();
  private dirty: Set<string> | undefined = new Set();

  constructor(readonly checkout: Checkout) {}

  takeDirty(): Set<string> | undefined {
    const dirty = this.dirty;
    this.dirty = new Set();
    return dirty;
  }

  watchDirectories(directories: ReadonlyArray<string>): void {
    const selected = new Set(directories.slice(0, MAX_WATCHED_DIRECTORIES));
    for (const [path, watcher] of this.watchers) {
      if (!selected.has(path)) {
        watcher.close();
        this.watchers.delete(path);
      }
    }
    for (const path of selected) {
      if (this.watchers.has(path)) {
        continue;
      }
      try {
        const watcher = watch(path, { persistent: false, encoding: 'buffer' }, (_event, rawName) => {
          const name = rawName?.toString('utf8');
          if (!rawName || !name || !Buffer.from(name).equals(rawName) || (this.dirty?.size ?? 0) >= MAX_WATCH_EVENTS) {
            this.dirty = undefined;
          } else if (name !== '.git') {
            this.dirty?.add(relative(this.checkout.checkoutPath, join(path, name)).split(sep).join('/'));
          }
        });
        watcher.on('error', () => {
          this.dirty = undefined;
          watcher.close();
          this.watchers.delete(path);
        });
        this.watchers.set(path, watcher);
      } catch {
        // A metadata sweep still checks paths outside working watches.
      }
    }
  }

  close(): void {
    for (const watcher of this.watchers.values()) {
      watcher.close();
    }
    this.watchers.clear();
  }
}

export class CheckoutCaptureCache {
  private readonly checkouts = new Map<string, WatchedCheckout>();

  async capture(checkout: Checkout): Promise<GitObservation> {
    const key = checkout.checkoutPath;
    const known = this.checkouts.get(key);
    if (known && !sameCheckout(known.checkout, checkout)) {
      this.evict(key);
    }
    const state = this.checkouts.get(key) ?? new WatchedCheckout(checkout);
    this.checkouts.delete(key);
    this.checkouts.set(key, state);
    const oldest = this.checkouts.keys().next().value;
    if (this.checkouts.size > MAX_WATCHED_CHECKOUTS && oldest !== undefined) {
      this.evict(oldest);
    }
    const dirty = state.takeDirty();
    // Events invalidate cached paths; Git's path listing and file metadata also
    // catch queued/missed events, index and ignore changes, and unwatched directories.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const snapshot = await captureSnapshot(checkout, dirty ? state.snapshot : undefined, dirty);
        if (!snapshot) {
          break;
        }
        state.snapshot = snapshot;
        if (this.checkouts.get(key) === state) {
          state.watchDirectories(snapshot.directories);
        }
        return snapshot.observation;
      } catch (error) {
        if (attempt === 0 && typeof error === 'object' && error !== null && collision in error) {
          continue;
        }
        console.warn('[session-change-history] Snapshot scan failed:', error);
        break;
      }
    }
    if (this.checkouts.get(key) === state) {
      this.evict(key);
    }
    return { kind: 'unavailable' };
  }

  invalidate(checkout: Checkout): void {
    this.evict(checkout.checkoutPath);
  }

  private evict(key: string): void {
    this.checkouts.get(key)?.close();
    this.checkouts.delete(key);
  }
}
