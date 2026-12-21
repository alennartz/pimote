export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;

export interface FileAttachment {
  name: string;
  bytes: number;
  path: string;
}

// The agent, history and queued messages all carry the same readable references.
const heading = 'Attached files (local paths):\n';

export function withAttachments(text: string, files: Array<FileAttachment>): string {
  if (!files.length) {
    return text;
  }
  return (text ? text + '\n\n' : '') + heading + JSON.stringify(files);
}

function isAttachment(value: unknown): value is FileAttachment {
  return (
    !!value &&
    typeof value === 'object' &&
    Object.keys(value).length === 3 &&
    'name' in value &&
    typeof value.name === 'string' &&
    'bytes' in value &&
    typeof value.bytes === 'number' &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes >= 0 &&
    'path' in value &&
    typeof value.path === 'string' &&
    value.path.startsWith('/') &&
    value.path.includes('/pimote/attachments/')
  );
}

export function splitAttachments(message: string) {
  const index = message.lastIndexOf(heading);
  if (index === 0 || (index > 1 && message.slice(index - 2, index) === '\n\n')) {
    try {
      const files: unknown = JSON.parse(message.slice(index + heading.length));
      if (Array.isArray(files) && files.length && files.every(isAttachment)) {
        return { text: index ? message.slice(0, index - 2) : '', files };
      }
    } catch {
      // An ordinary message can contain the heading too.
    }
  }
  return { text: message, files: [] };
}

export function attachmentPreview(message: string): string {
  const { text, files } = splitAttachments(message);
  return [text, ...files.map((file) => `[${file.name}]`)].filter(Boolean).join(' ');
}
