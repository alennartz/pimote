export const editorTextRequest = $state({ sessionId: '', text: '', seq: 0 });

export function setEditorText(sessionId: string, text: string) {
  editorTextRequest.sessionId = sessionId;
  editorTextRequest.text = text;
  editorTextRequest.seq++;
}

export const sharedFilesRequest = $state({ seq: 0 });
const pendingFiles: Array<File> = [];

export function pushSharedFiles(files: Array<File>) {
  if (files.length === 0) {
    return;
  }
  pendingFiles.push(...files);
  sharedFilesRequest.seq++;
}

/** Keep all shares until a composer is eligible to receive them. */
export function consumeSharedFiles(): Array<File> {
  return pendingFiles.splice(0);
}

export async function restorePendingShare(shareId: string) {
  const cache = await caches.open('pimote-share-target');
  const key = `/_share/${encodeURIComponent(shareId)}`;
  const response = await cache.match(key);
  if (!response || !(await cache.delete(key))) {
    return;
  }

  if (shareId === 'pending') {
    const images: unknown = await response.json();
    if (Array.isArray(images) && images.every((image): image is string => typeof image === 'string')) {
      pushSharedImages(images);
    }
  } else {
    const data = await response.formData();
    pushSharedFiles([...data.values()].filter((entry) => typeof entry !== 'string'));
  }
}

// Older service workers send and cache shared images as data URIs.
export const sharedImagesRequest = $state({ images: [] as Array<string>, seq: 0 });

export function pushSharedImages(images: Array<string>) {
  if (images.length === 0) {
    return;
  }
  sharedImagesRequest.images = images;
  sharedImagesRequest.seq++;
}

/** Consume the pending Web Share payload once a composer is eligible to receive it. */
export function consumeSharedImages(): Array<string> {
  if (sharedImagesRequest.images.length === 0) {
    return [];
  }
  const images = [...sharedImagesRequest.images];
  sharedImagesRequest.images = [];
  return images;
}
