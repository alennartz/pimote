import type { ExternalPromptContext } from '@pimote/sdk/pimote';
import type { ExternalSessionRecord, ExternalStagedPost } from './external-session-storage.js';
import { resolveImageInputs } from './image-registry.js';
import { MAX_CHAT_CONTENT_BYTES, MAX_CHAT_STAGED_BYTES, MAX_CHAT_STAGED_POSTS } from './session-prompt-admission.js';

export function addStagedPost(previous: ReadonlyArray<ExternalStagedPost>, post: ExternalStagedPost): Array<ExternalStagedPost> {
  // Leave room for the next message that starts the turn.
  if (previous.length >= MAX_CHAT_STAGED_POSTS - 1 || previous.reduce((bytes, entry) => bytes + entry.bytes, post.bytes) > MAX_CHAT_STAGED_BYTES - MAX_CHAT_CONTENT_BYTES) {
    throw new Error('Next-run chat batch is full');
  }
  return [...previous, post];
}

export async function readStagedContext(record: ExternalSessionRecord): Promise<Array<ExternalPromptContext> | undefined> {
  if (!record.stagedContext?.length) {
    return undefined;
  }
  const messages = new Map(record.messages.map((message) => [message.entryId, message]));
  const context: Array<ExternalPromptContext> = [];
  for (const { entryId } of record.stagedContext) {
    const message = messages.get(entryId);
    if (message?.role !== 'user' || !message.username) {
      throw new Error('A staged message is unavailable.');
    }
    const text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n');
    const refs = message.content.flatMap((block) => (block.type === 'image' && block.image.url ? [block.image.url] : []));
    const images = await resolveImageInputs(refs, MAX_CHAT_CONTENT_BYTES - Buffer.byteLength(text));
    context.push({ username: message.username, text, images });
  }
  return context;
}
