import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from '@earendil-works/chord/context';
import { defineExtension, ROOT_CONVERSATION_ID, section } from '@earendil-works/pi-durable';
import type { ContextEdit, Conversation, EntryId, Submission } from '@earendil-works/pi-durable';
import type { Models } from '@earendil-works/pi-ai/models';
import type { AgentRuntime } from 'p-agents';
import type { ConversationMember } from '../../../shared/dist/index.js';
import { resolveVoiceModel } from '../voice/model.js';
import type { SpeechCorrection, VoiceResident } from '../voice/resident.js';
import { waitUnlessCancelled } from '../voice/wait-for-idle.js';
import { humanMessage, voiceGreeting, withdraw } from './posts.js';
import { validEntryId } from './stream.js';
import type { AgentStream } from './stream.js';

export type AgentVoice = VoiceResident & { abortForeground(): Promise<void> };
export type VoiceAuthor = (username: string) => Promise<ConversationMember>;

export function voicePrompt() {
  let prompt: string | undefined;
  return {
    extension: defineExtension({
      name: 'pimote-voice',
      sections: [section('voice', ({ conversationId }) => (conversationId === ROOT_CONVERSATION_ID ? prompt : undefined))],
    }),
    set(value: string | undefined) {
      prompt = value;
    },
  };
}

function target(id: string | undefined): EntryId {
  const value = Number(/^agent-entry-([1-9]\d*)$/.exec(id ?? '')?.[1]);
  if (!validEntryId(value)) {
    throw new Error('Missing Agent speech entry');
  }
  return value;
}

async function reconcile(runtime: AgentRuntime, thread: Conversation, corrections: ReadonlyArray<SpeechCorrection>) {
  const changes = new Map<EntryId, Array<SpeechCorrection>>();
  for (const change of corrections) {
    const id = target(change.entryId);
    const blocks = changes.get(id) ?? [];
    blocks.push(change);
    changes.set(id, blocks);
  }
  await runtime.harness.commit(async (tx) => {
    const edits: Array<ContextEdit> = [];
    for (const [id, blocks] of changes) {
      const entry = await tx.entry(id);
      const message = entry?.model?.[0];
      if (entry?.conversationId !== thread.id || entry.kind !== 'pi.assistant' || message?.role !== 'assistant') {
        continue;
      }
      const content = [...message.content];
      for (const { contentIndex, heard } of blocks.sort((a, b) => b.contentIndex - a.contentIndex)) {
        if (content[contentIndex]?.type === 'text') {
          content.splice(contentIndex, 1, ...(heard ? [{ type: 'text' as const, text: heard }] : []));
        }
      }
      edits.push(content.length ? { target: id, action: 'replace', messages: [{ ...message, content }] } : { target: id, action: 'omit' });
    }
    // pi-durable places writes before steers at both post-tool and final boundaries.
    if (edits.length) {
      await thread.admit(tx, { type: 'write', entry: { kind: 'pimote.heard', edits } });
    }
  }, ctx);
}

export function agentVoice(
  cwd: string,
  runtime: AgentRuntime,
  thread: Conversation,
  stream: AgentStream,
  prompt: ReturnType<typeof voicePrompt>,
  models: Models,
  resolve?: VoiceAuthor,
): AgentVoice {
  let stopping: Promise<void> | undefined;
  const pending = new Map<string, Submission>();
  let author: Promise<ConversationMember> | undefined;
  return {
    cwd,
    subscribe: (listener) =>
      stream.subscribeVoice((event) => {
        if (event.type === 'message_start' && event.clientMessageId) {
          pending.delete(event.clientMessageId);
        }
        listener(event);
      }),
    setVoicePrompt(value) {
      prompt.set(value);
      author = undefined;
    },
    abortForeground() {
      return (stopping ??= thread
        .abort(ctx)
        .then(() => {})
        .finally(() => {
          stopping = undefined;
        }));
    },
    async prepare(signal, voiceModel) {
      signal.throwIfAborted();
      await thread.abort(withAbortSignal(signal, ctx));
      signal.throwIfAborted();
      if (stream.isStreaming) {
        await new Promise<void>((done) => {
          const end = () => {
            off();
            signal.removeEventListener('abort', end);
            done();
          };
          const off = stream.subscribe((event) => {
            if (event.type === 'agent_settled') {
              end();
            }
          });
          signal.addEventListener('abort', end, { once: true });
        });
      }
      if (!voiceModel || signal.aborted) {
        return;
      }
      const { model, thinkingLevel } = runtime.configuration;
      const override = await resolveVoiceModel(models, voiceModel, thinkingLevel ?? 'off', signal);
      if (!override || signal.aborted) {
        return;
      }
      // Queue restoration on the same Harness commit line even if the call
      // disconnects while the first write is pending.
      const change = thread.configure({ model: { provider: override.model.provider, modelId: override.model.id }, thinkingLevel: override.thinkingLevel }, ctx);
      signal.addEventListener(
        'abort',
        () => {
          void thread.configure({ model, thinkingLevel }, ctx).catch((error: unknown) => console.error('[voice] Cannot restore Agent model', error));
        },
        { once: true },
      );
      await change;
    },
    async submit({ username, greeting, id, text }, signal) {
      signal.throwIfAborted();
      const caller = greeting ? undefined : await (author ??= resolve?.(username) ?? Promise.resolve({ kind: 'human', id: username, name: username, handle: username }));
      if (caller && (caller.kind !== 'human' || caller.id !== username)) {
        throw new Error('Expected the voice caller');
      }
      // A steer placed after the abort mark can be stranded when the stopped run goes idle.
      while (stopping) {
        if (!(await waitUnlessCancelled(stopping, signal))) {
          return;
        }
      }
      signal.throwIfAborted();
      const submission = greeting
        ? await thread.submit({ type: 'input', content: text, requestId: id, entry: { kind: voiceGreeting.kind, data: { username, requestId: id } }, whenBusy: 'steer' }, ctx)
        : await runtime.submit(thread, { ...humanMessage(text, id, caller), whenBusy: 'steer' });
      pending.set(id, submission);
      if (signal.aborted) {
        this.withdraw(id);
      } else if ((await submission.status(ctx)).status !== 'queued') {
        pending.delete(id);
      }
    },
    withdraw(id) {
      const submission = pending.get(id);
      if (submission) {
        pending.delete(id);
        withdraw(submission);
      }
    },
    reconcile: (corrections) => reconcile(runtime, thread, corrections),
  };
}
