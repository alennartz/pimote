import { MAX_ATTACHMENT_BYTES, MAX_IMAGE_BASE64_LENGTH, withAttachments } from '@pimote/shared';
import type { ChatDelivery, FileAttachment } from '@pimote/shared';

export function fileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

interface Paste {
  text: string;
  lines: number;
  original: string;
  start: number;
  end: number;
}

interface DraftFile {
  file: File;
  image: boolean;
  paste?: Paste;
  progress?: number;
  error?: string;
  ref?: string;
}

function entry(file: File, paste?: Paste): DraftFile {
  // Other formats and oversized images can still be inspected with the agent's tools.
  const image = /^image\/(png|jpeg|gif|webp)$/i.test(file.type) && file.size > 0 && file.size <= (MAX_IMAGE_BASE64_LENGTH * 3) / 4;
  return { file, image, paste, error: file.size > MAX_ATTACHMENT_BYTES ? 'File exceeds 100 MiB' : undefined };
}

function upload(item: DraftFile, signal: AbortSignal, conversationId?: string): Promise<string> {
  const { file, image } = item;
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- one upload request
  const params = new URLSearchParams({ name: file.name });
  if (conversationId) {
    params.set('conversationId', conversationId);
  }
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', image ? '/api/images' : `/api/attachments?${params}`);
    request.setRequestHeader('Content-Type', image ? file.type : 'application/octet-stream');
    request.responseType = 'json';
    const cancel = () => request.abort();
    signal.addEventListener('abort', cancel, { once: true });
    request.onloadend = () => signal.removeEventListener('abort', cancel);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total) {
        item.progress = Math.round((100 * event.loaded) / event.total);
      }
    };
    const fail = () => reject(new Error(request.status === 413 ? 'File exceeds 100 MiB' : 'Upload failed'));
    request.onerror = request.onabort = request.ontimeout = fail;
    request.onload = () => {
      const result: unknown = request.response;
      if (request.status !== 201 || !result || typeof result !== 'object') {
        return fail();
      }
      if (image && 'url' in result && typeof result.url === 'string' && /^\/i\/[a-f0-9]{64}$/.test(result.url)) {
        return resolve(result.url);
      }
      if (!image && 'path' in result && typeof result.path === 'string' && result.path.startsWith('/')) {
        return resolve(result.path);
      }
      fail();
    };
    request.send(file);
  });
}

export class DraftFiles {
  items = $state<Array<DraftFile>>([]);
  retryDelivery: ChatDelivery = 'steer';
  private transfer = $state<AbortController>();

  get busy() {
    return !!this.transfer;
  }

  add(files: Iterable<File>) {
    this.items = [...this.items, ...Array.from(files, (file) => entry(file))];
  }

  paste(event: ClipboardEvent, input: HTMLTextAreaElement) {
    const data = event.clipboardData;
    if (!data) {
      return;
    }
    const files = Array.from(data.files);
    if (files.length) {
      this.add(files);
    }
    const text = data.getData('text/plain');
    if (files.length && !text) {
      event.preventDefault();
    }
    if (!text || /^[!/]/.test(input.value.trimStart())) {
      return;
    }
    const lines = (text.match(/\r\n?|\n/g)?.length ?? 0) + 1;
    if (text.length <= 4000 && lines <= 50) {
      return;
    }
    event.preventDefault();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- temporary lookup for a unique paste name
    const names = new Set(this.items.map((item) => item.file.name));
    let name = 'pasted.txt';
    for (let n = 2; names.has(name); n++) {
      name = `pasted-${n}.txt`;
    }
    const file = new File([text], name, { type: 'text/plain' });
    this.items = [...this.items, entry(file, { text, lines, original: input.value, start: input.selectionStart, end: input.selectionEnd })];
  }

  remove(item: DraftFile) {
    this.cancel();
    this.items = this.items.filter((other) => other !== item);
  }

  inline(item: DraftFile, input: HTMLTextAreaElement) {
    if (!item.paste) {
      return;
    }
    const { text, original, start, end } = item.paste;
    this.remove(item);
    input.focus();
    if (input.value === original) {
      input.setSelectionRange(start, end);
    }
    input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  cancel() {
    this.transfer?.abort();
  }

  get tooLarge() {
    return this.items.some((item) => item.file.size > MAX_ATTACHMENT_BYTES);
  }

  async prepare(text: string, conversationId?: string, recalled: ReadonlyArray<FileAttachment> = []) {
    if (this.transfer || this.tooLarge) {
      return;
    }
    const transfer = new AbortController();
    this.transfer = transfer;
    const files = [...recalled];
    const images: Array<string> = [];
    const items = this.items;
    try {
      for (const item of items) {
        if (!item.ref) {
          item.progress = 0;
          item.error = undefined;
          try {
            item.ref = await upload(item, transfer.signal, conversationId);
          } catch (error) {
            if (!transfer.signal.aborted) {
              item.error = error instanceof Error ? error.message : 'Upload failed';
            }
            return;
          } finally {
            item.progress = undefined;
          }
        }
        if (transfer.signal.aborted || items !== this.items) {
          return;
        }
        if (item.image) {
          images.push(item.ref);
        } else {
          files.push({ name: item.file.name, bytes: item.file.size, path: item.ref });
        }
      }
      return { message: withAttachments(text, files), images };
    } finally {
      this.transfer = undefined;
    }
  }
}
