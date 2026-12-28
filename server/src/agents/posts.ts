import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { defineEntry, LiveDoc } from '@earendil-works/pi-durable';
import type { Conversation, Harness } from '@earendil-works/pi-durable';
import type { UserMessage } from '@earendil-works/pi-ai';
import type { ConversationMember } from '../../../shared/dist/index.js';

type Post = { author: Pick<ConversationMember, 'kind' | 'id' | 'name' | 'handle'>; text: string };
export const conversationPost = defineEntry<Post & { requestId: string; timestamp: number }>('pimote.conversationPost');
export const humanInput = defineEntry<Partial<Post> & { requestId: string }>('human_input');

export function attributedInput(text: string, { kind, id, handle, name }: ConversationMember) {
  const entryData: Post = { author: { kind, id, handle, name }, text };
  return { text: `@${handle}: ${text}`, entryData };
}

export async function appendPost(harness: Harness, thread: Conversation, text: string, author: ConversationMember, requestId: string) {
  const input = attributedInput(text, author);
  const data = { ...input.entryData, requestId, timestamp: Date.now() };
  const model: Array<UserMessage> = [{ role: 'user', content: input.text, timestamp: data.timestamp }];
  await harness.commit(async (tx) => {
    if (await tx.submissionByRequest(thread.id, requestId)) {
      return;
    }
    const post = { kind: conversationPost.kind, data };
    if ((await tx.doc(LiveDoc, thread.id)).run) {
      // Show the post immediately; model context can only change at a safe tool boundary.
      await thread.admit(tx, { type: 'write', requestId, entry: { kind: 'pimote.postContext', model } });
      await tx.appendEntry(thread.id, post);
    } else {
      // A normal model write drains any inputs retained after abort, waking the resident.
      const entry = await tx.appendEntry(thread.id, { ...post, model });
      await tx.createSubmission({ conversationId: thread.id, type: 'write', requestId, status: 'done', entry: entry.id });
    }
  }, ctx);
}
