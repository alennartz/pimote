import type { ExternalPromptContext } from '@pimote/sdk/pimote';
import type { PimoteAgentMessage } from '../../shared/dist/index.js';
import type { ExternalConversationRecord, ExternalStagedPost } from './external-conversation-storage.js';
import { resolveImageInputs } from './image-registry.js';
import { MAX_CHAT_CONTENT_BYTES, MAX_CHAT_STAGED_BYTES, MAX_CHAT_STAGED_POSTS } from './conversation-prompt-admission.js';

export function hasStagedWork(record: ExternalConversationRecord | undefined): boolean {
  return !!record?.kickoff || !!record?.stagedContext?.some((entry) => !entry.directed);
}

export function addStagedPost(previous: ReadonlyArray<ExternalStagedPost>, post: ExternalStagedPost, reserveStarter = true): Array<ExternalStagedPost> {
  const posts = MAX_CHAT_STAGED_POSTS - (reserveStarter ? 1 : 0);
  const bytes = MAX_CHAT_STAGED_BYTES - (reserveStarter ? MAX_CHAT_CONTENT_BYTES : 0);
  if ((!post.directed && previous.filter((entry) => !entry.directed).length >= posts) || previous.reduce((total, entry) => total + entry.bytes, post.bytes) > bytes) {
    throw new Error('Next-run chat batch is full');
  }
  return [...previous, post];
}

export async function readStagedContext(record: ExternalConversationRecord, exclude?: string): Promise<Array<ExternalPromptContext> | undefined> {
  if (!record.stagedContext?.length) {
    return undefined;
  }
  const messages = new Map(record.messages.map((message) => [message.entryId, message]));
  const context: Array<ExternalPromptContext> = [];
  for (const { entryId } of record.stagedContext) {
    if (entryId !== exclude) {
      context.push(await stagedPrompt(messages.get(entryId)));
    }
  }
  return context.length ? context : undefined;
}

export async function stagedPrompt(message: PimoteAgentMessage | undefined): Promise<ExternalPromptContext> {
  if (message?.role !== 'user' || !message.username) {
    throw new Error('A staged message is unavailable.');
  }
  const text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n');
  const refs = message.content.flatMap((block) => (block.type === 'image' && block.image.url ? [block.image.url] : []));
  const images = await resolveImageInputs(refs, MAX_CHAT_CONTENT_BYTES - Buffer.byteLength(text));
  return { username: message.author?.handle ?? message.username, text, images };
}
