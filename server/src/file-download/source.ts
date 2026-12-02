import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, isAbsolute, sep } from 'node:path';

interface DownloadSourcePath {
  sourcePath: string;
  workspaceRoot: string;
}

interface DownloadSourceFacts {
  filename: string;
  sizeBytes: number;
}

export interface OpenedDownloadSource extends DownloadSourceFacts {
  handle: FileHandle;
}

function sourcePath({ sourcePath, workspaceRoot }: DownloadSourcePath): string {
  if (!workspaceRoot || !sourcePath) {
    throw new Error('download source and workspace root must be paths');
  }
  // Leave '..' intact for the filesystem to resolve after following symlinks.
  return isAbsolute(sourcePath) ? sourcePath : workspaceRoot + (workspaceRoot.endsWith(sep) ? '' : sep) + sourcePath;
}

export async function openDownloadSource(input: DownloadSourcePath): Promise<OpenedDownloadSource> {
  const path = await realpath(sourcePath(input));
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error('download source is not a regular file');
    }
    return { handle, filename: basename(path), sizeBytes: stat.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function validateDownloadSource(input: DownloadSourcePath): Promise<DownloadSourceFacts> {
  const { handle, filename, sizeBytes } = await openDownloadSource(input);
  await handle.close();
  return { filename, sizeBytes };
}
