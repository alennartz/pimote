/**
 * Generic per-conversation JSON persistence seam.
 *
 * Feature adapters (for example static hosting and file downloads) own their
 * document shape while this module owns the process-level storage contract.
 */
import { readdir, readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export interface ConversationJsonStore<TDocument> {
  /** Read a conversation document, or `undefined` when no document exists. */
  read(conversationId: string): Promise<TDocument | undefined>;

  /** Atomically replace a conversation document. */
  write(conversationId: string, document: TDocument): Promise<void>;

  /** Remove a conversation document; absence is not an error. */
  remove(conversationId: string): Promise<void>;
}

/** True when a thrown value looks like a Node.js filesystem error. */
function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error;
}

/** Filesystem-backed implementation of the common conversation JSON seam. */
export class FileConversationJsonStore<TDocument> implements ConversationJsonStore<TDocument> {
  constructor(
    private readonly storeDir: string,
    private readonly isDocument: (value: unknown) => value is TDocument,
  ) {}

  private pathFor(conversationId: string): string {
    return join(this.storeDir, `${conversationId}.json`);
  }

  async read(conversationId: string): Promise<TDocument | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.pathFor(conversationId), 'utf8');
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }

    try {
      const parsed: unknown = JSON.parse(raw);
      return this.isDocument(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  async write(conversationId: string, document: TDocument): Promise<void> {
    await mkdir(this.storeDir, { recursive: true });
    const finalPath = this.pathFor(conversationId);
    const temporaryPath = `${finalPath}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
    await rename(temporaryPath, finalPath);
  }

  async remove(conversationId: string): Promise<void> {
    try {
      await unlink(this.pathFor(conversationId));
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return;
      }
      throw error;
    }
  }
}

/**
 * Remove orphaned per-conversation documents and abandoned temporary writes at
 * boot. Callers must skip this operation when conversation enumeration failed.
 */
export async function gcConversationJsonStore(args: { storeDir: string; validConversationIds: Set<string> }): Promise<void> {
  let entries;
  try {
    entries = await readdir(args.storeDir, { withFileTypes: true });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return;
    }
    throw error;
  }

  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isFile()) {
        return;
      }

      const isTemporary = entry.name.endsWith('.json.tmp');
      const isDocument = entry.name.endsWith('.json');
      if (!isTemporary && !isDocument) {
        return;
      }
      if (isDocument && args.validConversationIds.has(entry.name.slice(0, -'.json'.length))) {
        return;
      }

      try {
        await unlink(join(args.storeDir, entry.name));
      } catch (error) {
        if (isErrnoException(error) && error.code !== 'ENOENT') {
          throw error;
        }
      }
    }),
  );
}
