import { access, constants, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runSlotLifecycle } from './session-manager.js';
import type { ManagedSlot } from './session-manager.js';
import type { FileSessionMetadataStore } from './session-metadata.js';

/** Archive under the caller's session operation lock. Return a transcript path only for a new, readable archive. */
export async function archiveSessionRecord(
  sessionFilePath: string,
  metadata: Pick<FileSessionMetadataStore, 'isArchived' | 'setArchived'>,
  live?: { slot: ManagedSlot; close: () => Promise<void> },
): Promise<string | undefined> {
  const archive = async (): Promise<string | undefined> => {
    const wasArchived = metadata.isArchived(sessionFilePath);
    await metadata.setArchived(sessionFilePath, true);
    await live?.close();
    return wasArchived ? undefined : readableTranscriptPath(sessionFilePath);
  };
  // Admit the close before writing the flag. A reset must not leave a half-archived record.
  return live ? runSlotLifecycle(live.slot, 'close', archive) : archive();
}

export async function readableTranscriptPath(sessionFilePath: string): Promise<string | undefined> {
  try {
    if (!(await stat(sessionFilePath)).isFile()) {
      return undefined;
    }
    await access(sessionFilePath, constants.R_OK);
    return resolve(sessionFilePath);
  } catch {
    return undefined;
  }
}
