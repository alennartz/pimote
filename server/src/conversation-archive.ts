import { access, constants, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runSlotLifecycle } from './conversation-manager.js';
import type { ManagedSlot } from './conversation-manager.js';
import type { FileConversationMetadataStore } from './conversation-metadata.js';

/** Check shared ownership and activity under the conversation's operation lock, before closing any runtime. */
export function assertArchiveAllowed(rotation: { assertManualArchive?(id: string, actor?: string): void } | undefined, id: string, busy: boolean, actor?: string): void {
  rotation?.assertManualArchive?.(id, actor);
  if (busy) {
    throw new Error('Conversation is busy; wait for idle before archiving.');
  }
}

/** Stop only after archive admission, while the close guard excludes new input. */
export async function abortForArchive(slot: ManagedSlot | undefined): Promise<void> {
  const surface = slot?.conversationSurface;
  if (!surface) {
    throw new Error('Conversation changed. Refresh and try again.');
  }
  await surface.dispatch({ type: 'abort' }, { archiving: true });
}

/** Archive under the caller's conversation operation lock. Return a transcript path only for a new, readable archive. */
export async function archiveConversationRecord(
  sessionFilePath: string,
  metadata: Pick<FileConversationMetadataStore, 'isArchived' | 'setArchived'>,
  live?: { slot: ManagedSlot; abort?: true; close: () => Promise<void> },
  actor?: string,
): Promise<string | undefined> {
  const archive = async (): Promise<string | undefined> => {
    const wasArchived = metadata.isArchived(sessionFilePath);
    await metadata.setArchived(sessionFilePath, true, actor);
    if (live?.abort) {
      try {
        await abortForArchive(live.slot);
      } catch (error) {
        await metadata.setArchived(sessionFilePath, wasArchived);
        throw error;
      }
    }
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
