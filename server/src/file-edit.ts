import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readlink, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { isInstructionVariantName } from '../../shared/dist/index.js';
import type { FileGetResponseData, FilePutResponseData, ListInstructionVariantsResponseData } from '../../shared/dist/index.js';

/**
 * Expands leading `~`/`~/` against homeDir; resolves everything else via
 * `path.resolve` (relative paths resolve against the process working
 * directory). Throws on empty path.
 */
export function resolveFilePath(path: string, homeDir: string): string {
  if (path === '') {
    throw new Error('path is required');
  }
  if (path === '~' || path.startsWith('~/')) {
    return resolve(homeDir, `.${path.slice(1)}`);
  }
  return resolve(path);
}

export async function listInstructionVariants(workspacePath: string): Promise<ListInstructionVariantsResponseData> {
  const root = await realpath(resolveFilePath(workspacePath, homedir()));
  const entries = await readdir(root, { withFileTypes: true });
  // Save all must never write two different drafts to the same symlink target.
  const variants = new Map<string, string>();
  for (const entry of entries) {
    if (!isInstructionVariantName(entry.name)) {
      continue;
    }
    const path = resolve(root, entry.name);
    if (entry.isFile()) {
      variants.set(path, entry.name);
    } else if (entry.isSymbolicLink()) {
      const target = await realpath(path).catch(() => null);
      if (target && !variants.has(target) && (await stat(target).catch(() => null))?.isFile()) {
        variants.set(target, entry.name);
      }
    }
  }
  const base = await realpath(resolve(root, 'AGENTS.md')).catch(() => null);
  if (base) {
    variants.delete(base);
  }
  return { names: [...variants.values()].sort() };
}

function checkEditableSize(bytes: number): void {
  if (bytes > 4 * 1024 * 1024) {
    throw new Error('File is too large to edit (4 MiB maximum).');
  }
}

function decodeUtf8Strict(bytes: Buffer, path: string): string {
  if (bytes.includes(0)) {
    throw new Error(`Cannot edit a binary file: ${path}`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw new Error(`File is not valid UTF-8: ${path}`, { cause: error });
  }
}

/** Pure. True when the fs error means "no such file or directory". */
function isMissingFileError(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/** Symlink hops followed before giving up (mirrors the kernel's ELOOP budget). */
const MAX_SYMLINK_HOPS = 40;

/**
 * The real file a write lands on: the symlink chain is resolved so a symlinked
 * file (e.g. `AGENTS.md` → dotfiles repo) stays a link and the edit reaches the
 * target. Dangling links are followed too; a genuinely missing file resolves
 * against its directory.
 */
async function locateWriteTarget(resolved: string): Promise<{ target: string; mode?: number }> {
  let target = resolved;
  for (let hop = 0; ; hop += 1) {
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if (isMissingFileError(error)) {
        return { target };
      }
      throw error;
    }
    if (!info.isSymbolicLink()) {
      if (!info.isFile()) {
        throw new Error(`Not a regular file: ${resolved}`);
      }
      return { target, mode: info.mode & 0o7777 };
    }
    if (hop === MAX_SYMLINK_HOPS) {
      throw new Error(`Too many levels of symbolic links: ${resolved}`);
    }
    const link = await readlink(target);
    // Keep '..' intact: only the filesystem knows where a symlinked directory leads.
    target = isAbsolute(link) ? link : `${dirname(target)}${sep}${link}`;
  }
}

/**
 * Resolves, reads UTF-8. Missing file → { path, exists: false, content: '' }.
 * Throws on a directory, an unreadable file, or a non-UTF-8 read failure.
 */
export async function readEditableFile(path: string): Promise<FileGetResponseData> {
  const resolved = resolveFilePath(path, homedir());
  let file;
  try {
    file = await open(resolved, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (isMissingFileError(error)) {
      return { path: resolved, exists: false, content: '' };
    }
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) {
      throw new Error(`Not a regular file: ${resolved}`);
    }
    const size = info.size;
    checkEditableSize(size);
    // Probe one byte past the reported size rather than handing the editor a truncated file.
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
      if (!bytesRead) {
        break;
      }
      offset += bytesRead;
    }
    if (offset !== size) {
      throw new Error('File changed while opening. Please reopen it.');
    }
    return { path: resolved, exists: true, content: decodeUtf8Strict(bytes.subarray(0, size), resolved) };
  } finally {
    await file.close();
  }
}

/**
 * Resolves, mkdir -p parent, atomic write (temp + rename) onto the real target.
 * Symlinks are followed so the link (and its target) survive, and an existing
 * file's permission bits are carried over to the new content. Returns { path }.
 * Creates the file when missing; last-write-wins.
 */
export async function writeEditableFile(path: string, content: string): Promise<FilePutResponseData> {
  const resolved = resolveFilePath(path, homedir());
  checkEditableSize(Buffer.byteLength(content));
  if (content.includes('\0')) {
    throw new Error('Cannot save binary content in the text editor.');
  }
  const { target, mode } = await locateWriteTarget(resolved);
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  const tempPath = `${dir}${sep}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, content, { mode });
    if (mode !== undefined) {
      await chmod(tempPath, mode);
    }
    await rename(tempPath, target);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
  return { path: resolved };
}
