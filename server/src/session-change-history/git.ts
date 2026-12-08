import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readlink, realpath, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { FolderRegistry } from '../folder-registry.js';
import { runRecorderGit } from '../git-process.js';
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

const MAX_CONTENT_BYTES = 10 * 1024 * 1024;

function gitLine(output: Buffer): string {
  const text = output.toString('utf8');
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

async function pathIdentity(path: string): Promise<string> {
  const info = await stat(path, { bigint: true });
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

async function resolveCheckout(path: string, label: string, exact: boolean): Promise<Checkout | null> {
  try {
    const candidate = await realpath(path);
    const checkoutPath = await realpath(gitLine(await runRecorderGit(candidate, ['rev-parse', '--show-toplevel'])));
    if (exact && candidate !== checkoutPath) {
      return null;
    }
    const gitDir = await realpath(gitLine(await runRecorderGit(checkoutPath, ['rev-parse', '--absolute-git-dir'])));
    const commonGitDir = await realpath(gitLine(await runRecorderGit(checkoutPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])));
    const identity = {
      checkout: await pathIdentity(checkoutPath),
      gitDir: await pathIdentity(gitDir),
      commonGitDir: await pathIdentity(commonGitDir),
    };
    const id = createHash('sha256')
      .update(JSON.stringify([checkoutPath, gitDir, commonGitDir, identity.checkout, identity.gitDir, identity.commonGitDir]))
      .digest('hex');
    return { id, label, checkoutPath, gitDir, commonGitDir, identity };
  } catch {
    return null;
  }
}

/** Resolve one trusted cwd without expanding hub membership; null means no checkout could be resolved. */
export async function resolveCwdCheckout(cwd: string): Promise<Checkout | null> {
  return resolveCheckout(cwd, '.', false);
}

/** Resolve the root checkout and the folder registry's direct hub members. */
export async function discoverCheckouts(cwd: string, folders: Pick<FolderRegistry, 'listLazy'>): Promise<ReadonlyArray<Checkout>> {
  const canonicalCwd = await realpath(cwd).catch(() => null);
  if (canonicalCwd === null) {
    return [];
  }
  const root = await resolveCwdCheckout(canonicalCwd);
  const rows = await folders.listLazy();
  const folder = rows.find((row) => row.path === canonicalCwd) ?? rows.find((row) => row.path === root?.checkoutPath);
  const checkouts = new Map<string, Checkout>();
  if (root) {
    checkouts.set(root.id, root);
  }
  if (!folder) {
    return [...checkouts.values()];
  }

  for (const member of folder.members ?? []) {
    if (basename(member.name) !== member.name || member.name === '.' || member.name === '..') {
      continue;
    }
    const child = join(folder.path, member.name);
    const info = await lstat(child).catch(() => null);
    let candidate: string;
    if (member.representation === 'symlink') {
      if (!info?.isSymbolicLink()) {
        continue;
      }
      const [target, recorded] = await Promise.all([realpath(child).catch(() => null), realpath(member.path).catch(() => null)]);
      if (!target || target !== recorded) {
        continue;
      }
      candidate = target;
    } else {
      if (!info?.isDirectory() || !member.worktreePath || resolve(member.worktreePath) !== resolve(child)) {
        continue;
      }
      candidate = member.worktreePath;
    }
    const checkout = await resolveCheckout(candidate, member.name, true);
    if (checkout && !checkouts.has(checkout.id)) {
      checkouts.set(checkout.id, checkout);
    }
  }
  return [...checkouts.values()];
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

async function eligiblePaths(checkout: Checkout): Promise<Array<IndexPath>> {
  const options = gitOptions(checkout);
  const tracked = (await runRecorderGit(checkout.checkoutPath, ['ls-files', '--stage', '--full-name', '-z'], options)).toString('utf8');
  const untracked = (await runRecorderGit(checkout.checkoutPath, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z'], options)).toString('utf8');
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

function missing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

type ParentDirectory = { readonly path: string; readonly dev: number; readonly ino: number; readonly birthtimeMs: number };

/** Refuse paths whose intermediate directories are links or have disappeared. */
async function worktreePath(root: string, path: string): Promise<{ path: string; parents: Array<ParentDirectory> } | null> {
  const parts = path.split('/');
  const name = parts.at(-1);
  if (name === undefined || parts.some((part) => part === '' || part === '.' || part === '..' || part === '.git')) {
    return null;
  }
  const parents: Array<ParentDirectory> = [];
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    try {
      const info = await lstat(parent);
      if (!info.isDirectory()) {
        return null;
      }
      parents.push({ path: parent, dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs });
    } catch (error) {
      if (missing(error)) {
        return null;
      }
      throw error;
    }
  }
  return { path: join(parent, name), parents };
}

async function verifyParents(parents: ReadonlyArray<ParentDirectory>): Promise<void> {
  for (const parent of parents) {
    const info = await lstat(parent.path);
    if (!info.isDirectory() || info.dev !== parent.dev || info.ino !== parent.ino || info.birthtimeMs !== parent.birthtimeMs) {
      throw new Error('Directory changed during capture');
    }
  }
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
  const root = await realpath(gitLine(await runRecorderGit(path, ['rev-parse', '--show-toplevel'])));
  if (root !== (await realpath(path))) {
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
    const before = await file.stat();
    if (!before.isFile()) {
      throw new Error('File changed during capture');
    }
    if (before.size > MAX_CONTENT_BYTES) {
      return { kind: 'omitted', size: before.size, mtime: before.mtimeMs };
    }
    const buffer = Buffer.allocUnsafe(Math.min(before.size + 1, MAX_CONTENT_BYTES + 1));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    const after = await file.stat();
    if (after.size > MAX_CONTENT_BYTES) {
      return { kind: 'omitted', size: after.size, mtime: after.mtimeMs };
    }
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || length !== after.size) {
      throw new Error('File changed during capture');
    }
    return { kind: 'blob', mode: after.mode & 0o111 ? '100755' : '100644', bytes: buffer.subarray(0, length) };
  } finally {
    await file.close();
  }
}

async function readContent(root: string, entry: IndexPath): Promise<Content | null> {
  const target = await worktreePath(root, entry.path);
  if (!target) {
    return null;
  }
  let content: Content | null;
  try {
    const info = await lstat(target.path);
    if (info.isSymbolicLink()) {
      content = { kind: 'blob', mode: '120000', bytes: await readlink(target.path, { encoding: 'buffer' }) };
    } else if (info.isFile()) {
      content = await regularFile(target.path);
    } else if (info.isDirectory() && entry.gitlink) {
      content = { kind: 'gitlink', oid: await submoduleHead(target.path, entry.gitlink) };
    } else {
      content = null;
    }
  } catch (error) {
    if (!missing(error)) {
      throw error;
    }
    content = null;
  }
  await verifyParents(target.parents);
  return content;
}

async function writeTree(checkout: Checkout, indexFile: string): Promise<Extract<GitObservation, { kind: 'available' }>> {
  const options = gitOptions(checkout, indexFile);
  const records: Array<Buffer> = [];
  const omitted: Array<OmittedFile> = [];
  for (const entry of await eligiblePaths(checkout)) {
    const content = await readContent(checkout.checkoutPath, entry);
    if (!content) {
      continue;
    }
    if (content.kind === 'omitted') {
      omitted.push({ path: entry.path, size: content.size, mtime: content.mtime });
      continue;
    }
    const oid =
      content.kind === 'gitlink' ? content.oid : gitLine(await runRecorderGit(checkout.checkoutPath, ['hash-object', '-w', '--stdin'], { ...options, input: content.bytes }));
    const mode = content.kind === 'gitlink' ? '160000' : content.mode;
    records.push(Buffer.from(`${mode} ${oid}\t${entry.path}\0`));
  }
  await runRecorderGit(checkout.checkoutPath, ['read-tree', '--empty'], options);
  if (records.length) {
    await runRecorderGit(checkout.checkoutPath, ['update-index', '-z', '--index-info'], { ...options, input: Buffer.concat(records) });
  }
  const tree = gitLine(await runRecorderGit(checkout.checkoutPath, ['write-tree'], options));
  return { kind: 'available', tree, omitted };
}

/** Capture one baseline checkout without modifying its index, refs, or files. */
export async function captureCheckout(checkout: Checkout): Promise<GitObservation> {
  const current = await resolveCheckout(checkout.checkoutPath, checkout.label, true);
  if (!current || !sameCheckout(checkout, current)) {
    return { kind: 'unavailable' };
  }
  let staging: string | undefined;
  try {
    staging = await mkdtemp(join(tmpdir(), 'pimote-history-index-'));
    const observation = await writeTree(checkout, join(staging, 'index'));
    const after = await resolveCheckout(checkout.checkoutPath, checkout.label, true);
    return after && sameCheckout(checkout, after) ? observation : { kind: 'unavailable' };
  } catch {
    return { kind: 'unavailable' };
  } finally {
    if (staging) {
      await rm(staging, { recursive: true, force: true });
    }
  }
}
