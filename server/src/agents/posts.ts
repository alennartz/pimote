import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { defineEntry, LiveDoc } from '@earendil-works/pi-durable';
import type { Conversation, Harness, Submission } from '@earendil-works/pi-durable';
import type { UserMessage } from '@earendil-works/pi-ai';
import type { ConversationMember } from '../../../shared/dist/index.js';

type Post = { author: Pick<ConversationMember, 'kind' | 'id' | 'name' | 'handle'>; text: string };
export const conversationPost = defineEntry<Post & { requestId: string; timestamp: number }>('pimote.conversationPost');
export const queueNotice = defineEntry<{ requestId: string }>('pimote.queueNotice');
export const voiceGreeting = defineEntry<{ requestId: string; username: string }>('pimote.voiceGreeting');
export const humanInput = defineEntry<Partial<Post> & { requestId: string }>('human_input');

export function humanMessage(text: string, requestId: string, author?: ConversationMember) {
  const data: Partial<Post> & { requestId: string } = { requestId };
  if (author) {
    const { kind, id, handle, name } = author;
    data.author = { kind, id, handle, name };
    data.text = text;
  }
  return { requestId, text: author ? `@${author.handle}: ${text}` : text, entry: { kind: humanInput.kind, data } };
}

export function withdraw(submission: Submission) {
  // A placed submission is no longer ours to withdraw. Its run continues on hangup.
  void submission.abort(ctx).catch((error: unknown) => console.error('[Agent] Failed to withdraw input', error));
}

export async function submitNotice(thread: Conversation, text: string, signal: AbortSignal): Promise<'queued' | 'started'> {
  signal.throwIfAborted();
  const requestId = randomUUID();
  const submission = await thread.submit(
    {
      type: 'input',
      requestId,
      content: text,
      entry: { kind: queueNotice.kind, data: { requestId } },
      whenBusy: 'followUp',
      onAbort: 'keep',
    },
    ctx,
  );
  const cancel = () => withdraw(submission);
  if (signal.aborted) {
    cancel();
  } else {
    signal.addEventListener('abort', cancel, { once: true });
    const remove = () => signal.removeEventListener('abort', cancel);
    void submission.wait(ctx).then(remove, remove);
  }
  return (await submission.status(ctx)).status === 'queued' ? 'queued' : 'started';
}

export async function appendPost(harness: Harness, thread: Conversation, text: string, author: ConversationMember, requestId: string) {
  const input = humanMessage(text, requestId, author);
  const data = { ...input.entry.data, timestamp: Date.now() };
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
