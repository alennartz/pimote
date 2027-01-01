import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function readOptional(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await file.stat()).isFile()) {
      throw new Error(`Expected a regular file: ${path}`);
    }
    return await file.readFile('utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  } finally {
    await file?.close();
  }
}

export async function directory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) {
    throw new Error(`Expected a directory: ${path}`);
  }
}

export async function syncDirectory(path) {
  const dir = await open(path, 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

async function create(path, text) {
  await directory(dirname(path));
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(text);
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function backup(path, text) {
  await create(path, text);
  await syncDirectory(dirname(path));
}

export async function writeAtomic(path, text) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await create(temporary, text);
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
  await syncDirectory(dirname(path));
}
