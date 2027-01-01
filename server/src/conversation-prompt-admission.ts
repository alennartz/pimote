export const MAX_PROMPT_FRAME_BYTES = 9 * 1024 * 1024;
export const MAX_CHAT_CONTROL_FRAME_BYTES = 4096;
export const MAX_CHAT_CONTENT_BYTES = 8 * 1024 * 1024;
export const MAX_CHAT_PENDING_BYTES = 128 * 1024;
export const MAX_CHAT_QUEUED_POSTS = 64;
export const MAX_CHAT_QUEUED_BYTES = 32 * 1024 * 1024;
export const MAX_CHAT_STAGED_POSTS = 64;
export const MAX_CHAT_STAGED_BYTES = 32 * 1024 * 1024;

const MAX_ADMISSIONS = 16;
const MAX_ADMISSION_BYTES = 16 * 1024 * 1024;
const MAX_CHAT_TEXT_BYTES = 32 * 1024;
const MAX_CHAT_IMAGES = 8;

interface PromptInput {
  type: 'prompt' | 'steer' | 'follow_up' | 'submit_chat_message';
  message: string;
  images?: ReadonlyArray<string>;
  clientMessageId?: string;
}

export function promptInputBytes(input: PromptInput, wireBytes = 0): number {
  const textBytes = Buffer.byteLength(input.message);
  const contentBytes = input.images?.reduce((sum, image) => sum + Buffer.byteLength(image), textBytes) ?? textBytes;
  const bytes = Math.max(wireBytes, contentBytes + Buffer.byteLength(input.clientMessageId ?? ''));
  if (bytes > MAX_PROMPT_FRAME_BYTES) {
    throw new Error('Prompt command is too large');
  }
  if (input.type === 'submit_chat_message') {
    if (textBytes > MAX_CHAT_TEXT_BYTES || contentBytes > MAX_CHAT_CONTENT_BYTES || (input.images?.length ?? 0) > MAX_CHAT_IMAGES || (input.clientMessageId?.length ?? 0) > 256) {
      throw new Error('Chat message is too large');
    }
    if (!input.message.trim() && !input.images?.length) {
      throw new Error('Chat message is empty');
    }
  }
  return bytes;
}

export class PromptAdmission {
  private tail: Promise<void> = Promise.resolve();
  private count = 0;
  private bytes = 0;

  reserve(inputBytes: number): () => void {
    if (this.count >= MAX_ADMISSIONS || this.bytes + inputBytes > MAX_ADMISSION_BYTES) {
      throw new Error('Conversation is busy admitting prompts');
    }
    this.count++;
    this.bytes += inputBytes;
    return () => {
      this.count--;
      this.bytes -= inputBytes;
    };
  }

  async run<T>(action: () => Promise<T>, inputBytes?: number): Promise<T> {
    const release = inputBytes === undefined ? undefined : this.reserve(inputBytes);
    const admission = this.tail.then(action);
    this.tail = admission.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await admission;
    } finally {
      release?.();
    }
  }
}
