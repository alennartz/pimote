import type { ConversationState } from '@pimote/shared';
import type { DraftFiles } from '#lib/draft-files.svelte.js';
import { hasConversationFeature } from '#lib/conversation-harness.js';

export const shareTarget = $state({ loading: false, count: 0, error: '' });
const pendingFiles: Array<File> = [];
const pendingImages: Array<string> = [];

export function queueSharedFiles(files: Array<File>) {
  pendingFiles.push(...files);
  shareTarget.count += files.length;
}

// Older service workers send and cache shared images as data URIs.
export function queueSharedImages(images: Array<string>) {
  pendingImages.push(...images);
  shareTarget.count += images.length;
}

export function dismissShare() {
  pendingFiles.length = 0;
  pendingImages.length = 0;
  shareTarget.count = 0;
  shareTarget.error = '';
}

export function stageShareInDraft(conversation: (Pick<ConversationState, 'features'> & { draftFiles: DraftFiles; chatDraftImages?: ReadonlyArray<string> }) | null) {
  if (!conversation || !shareTarget.count) {
    return false;
  }
  const acceptsImages = hasConversationFeature(conversation, 'imageInput');
  const files: Array<File> = [];
  for (const file of pendingFiles.splice(0)) {
    if (!acceptsImages && file.type.startsWith('image/')) {
      pendingFiles.push(file);
    } else {
      files.push(file);
    }
  }
  if (files.length) {
    conversation.draftFiles.add(files);
  }
  if (!acceptsImages && (pendingFiles.length || pendingImages.length)) {
    shareTarget.count -= files.length;
    shareTarget.error = 'Choose a conversation that supports image input to attach the shared images.';
    return files.length > 0;
  }
  if (pendingImages.length) {
    conversation.chatDraftImages = [...(conversation.chatDraftImages ?? []), ...pendingImages];
  }
  dismissShare();
  return true;
}

export async function restorePendingShare(shareId: string) {
  shareTarget.loading = true;
  try {
    const cache = await caches.open('pimote-share-target');
    const key = `/_share/${encodeURIComponent(shareId)}`;
    const response = await cache.match(key);
    if (!response) {
      throw new Error('Share not found');
    }

    if (shareId === 'pending') {
      const images: unknown = await response.json();
      if (Array.isArray(images) && images.every((image): image is string => typeof image === 'string') && (await cache.delete(key))) {
        queueSharedImages(images);
        return;
      }
    } else {
      const data = await response.formData();
      const files = [...data.values()].filter((entry) => typeof entry !== 'string');
      if (files.length && (await cache.delete(key))) {
        queueSharedFiles(files);
        return;
      }
    }
    throw new Error('No shared files');
  } catch {
    shareTarget.error = 'Couldn’t load the shared files. Try sharing them again.';
  } finally {
    shareTarget.loading = false;
  }
}
