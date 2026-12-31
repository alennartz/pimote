import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionUiRequestEvent, ExtensionUiResponseCommand, PimoteEvent } from '@pimote/shared';

const listeners = vi.hoisted(() => new Set<(event: PimoteEvent) => void>());
const restoreBarriers = vi.hoisted(() => new Set<(conversationId: string) => void>());
const transport = vi.hoisted(() => ({ send: vi.fn(async (_command: ExtensionUiResponseCommand) => ({ success: true })) }));
vi.mock('#lib/stores/connection.svelte.js', () => ({
  connection: {
    onEvent: (listener: (event: PimoteEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onConversationRestoreComplete: (listener: (conversationId: string) => void) => {
      restoreBarriers.add(listener);
      return () => restoreBarriers.delete(listener);
    },
    send: transport.send,
  },
}));
const registry = vi.hoisted(() => ({ viewedSurfaceConversationId: 's1' as string | null }));
vi.mock('#lib/stores/conversation-registry.svelte.js', () => ({ conversationRegistry: registry }));
import { getExtensionUiQueue } from './extension-ui-queue.svelte.js';

const touchedConversations = new Set<string>();

function emit(event: PimoteEvent) {
  if ('conversationId' in event && typeof event.conversationId === 'string') {
    touchedConversations.add(event.conversationId);
  }
  for (const listener of listeners) {
    listener(event);
  }
}

afterEach(() => {
  for (const conversationId of touchedConversations) {
    emit({ type: 'conversation_closed', conversationId });
  }
  touchedConversations.clear();
  transport.send.mockClear();
});

function questionRequest(conversationId: string): ExtensionUiRequestEvent {
  return { type: 'extension_ui_request', conversationId, requestId: 'ask', method: 'select', title: 'Choose', options: ['First', 'Second'], question: { voteCount: 0 } };
}

function resolveQuestion({ conversationId, requestId }: ExtensionUiRequestEvent): void {
  emit({ type: 'extension_ui_resolved', conversationId, requestId });
}

describe('extension question responses', () => {
  it('keeps an answered question open and refreshes the vote count in place until resolution', async () => {
    const queue = getExtensionUiQueue();
    const question = questionRequest('question-vote');
    emit(question);
    emit({ ...question, requestId: 'next', question: undefined });

    const vote = { optionIndex: 1, annotation: 'Use the second option.' };
    expect(await queue.sendResponse(question.requestId, question.conversationId, { vote })).toBe(true);
    expect(transport.send).toHaveBeenLastCalledWith({ type: 'extension_ui_response', requestId: question.requestId, conversationId: question.conversationId, vote });
    const countdown = { held: false, startedAtMs: 1000, deadlineMs: 4000 };
    emit({ ...question, question: { voteCount: 2, countdown, ownVote: vote } });
    const [first, next] = queue.all.filter((entry) => entry.conversationId === question.conversationId);
    expect(first?.requestId).toBe(question.requestId);
    expect(first?.question).toEqual({ voteCount: 2, countdown, ownVote: vote });
    expect(next?.requestId).toBe('next');

    expect(await queue.sendResponse(question.requestId, question.conversationId, { questionControl: 'finish' })).toBe(true);
    expect(queue.all.some((entry) => entry.conversationId === question.conversationId && entry.requestId === question.requestId)).toBe(true);
    resolveQuestion(question);
    expect(queue.all.filter((entry) => entry.conversationId === question.conversationId).map((entry) => entry.requestId)).toEqual(['next']);
  });

  it('keeps a local dismissal across snapshots and restore replay until the question resolves', async () => {
    const queue = getExtensionUiQueue();
    const question = questionRequest('question-dismiss');
    const { conversationId, requestId } = question;
    emit(question);
    expect(await queue.sendResponse(requestId, conversationId, { cancelled: true })).toBe(true);
    expect(transport.send).toHaveBeenLastCalledWith({ type: 'extension_ui_response', requestId, conversationId, cancelled: true });
    emit({ ...question, question: { voteCount: 1 } });
    expect(queue.hasRequestForConversation(conversationId)).toBe(false);

    emit({ type: 'conversation_restore', conversationId, mode: 'incremental_replay', status: 'started' });
    emit({ type: 'conversation_restore', conversationId, mode: 'incremental_replay', status: 'completed' });
    emit({ ...question, question: { voteCount: 2 } });
    for (const barrier of restoreBarriers) {
      barrier(conversationId);
    }
    expect(queue.hasRequestForConversation(conversationId)).toBe(false);
    emit({ ...question, question: { voteCount: 3 } });
    expect(queue.hasRequestForConversation(conversationId)).toBe(false);

    resolveQuestion(question);
    emit(question);
    expect(queue.hasRequestForConversation(conversationId)).toBe(true);
  });

  it.each(['close', 'restore'] as const)('forgets a dismissal after conversation %s removes the pending question', async (lifecycle) => {
    const queue = getExtensionUiQueue();
    const question = questionRequest(`question-${lifecycle}`);
    const { conversationId, requestId } = question;
    emit(question);
    await queue.sendResponse(requestId, conversationId, { cancelled: true });
    if (lifecycle === 'close') {
      emit({ type: 'conversation_closed', conversationId });
    } else {
      emit({ type: 'conversation_restore', conversationId, mode: 'incremental_replay', status: 'started' });
      emit({ type: 'conversation_restore', conversationId, mode: 'incremental_replay', status: 'completed' });
      for (const barrier of restoreBarriers) {
        barrier(conversationId);
      }
    }

    emit(question);
    expect(queue.hasRequestForConversation(conversationId)).toBe(true);
  });

  it('restores the latest pending question when the server rejects Cancel', async () => {
    const queue = getExtensionUiQueue();
    const question = questionRequest('question-cancel-failed');
    const { conversationId, requestId } = question;
    emit(question);
    transport.send.mockResolvedValueOnce({ success: false });
    const cancelled = queue.sendResponse(requestId, conversationId, { cancelled: true });
    expect(queue.hasRequestForConversation(conversationId)).toBe(false);
    emit({ ...question, question: { voteCount: 2 } });
    expect(queue.hasRequestForConversation(conversationId)).toBe(false);

    expect(await cancelled).toBe(false);
    expect(queue.all.find((entry) => entry.conversationId === conversationId)?.question?.voteCount).toBe(2);
  });
});

describe('extension dialog resolution', () => {
  it('closes only the matching conversation and request when another observer answers', () => {
    const queue = getExtensionUiQueue();
    emit({ type: 'extension_ui_request', conversationId: 's1', requestId: 'same', method: 'confirm', title: 'Continue?' });
    emit({ type: 'extension_ui_request', conversationId: 's2', requestId: 'same', method: 'confirm', title: 'Continue?' });
    emit({ type: 'extension_ui_request', conversationId: 's1', requestId: 'other', method: 'input', title: 'Name?' });
    emit({ type: 'extension_ui_resolved', conversationId: 's1', requestId: 'same' });
    expect(queue.all.map(({ conversationId, requestId }) => [conversationId, requestId])).toEqual([
      ['s2', 'same'],
      ['s1', 'other'],
    ]);
    emit({ type: 'extension_ui_resolved', conversationId: 's1', requestId: 'missing' });
    expect(queue.all).toHaveLength(2);
  });

  it('drops a conversation\u2019s dialogs when a restore starts and keeps the ones the server re-sends, once', () => {
    const queue = getExtensionUiQueue();
    // Answered elsewhere while this client was offline: never re-sent.
    emit({ type: 'extension_ui_request', conversationId: 'r1', requestId: 'stale', method: 'confirm', title: 'Old?' });
    emit({ type: 'extension_ui_request', conversationId: 'r1', requestId: 'live', method: 'confirm', title: 'Still?' });
    emit({ type: 'extension_ui_request', conversationId: 'r2', requestId: 'untouched', method: 'confirm', title: 'Other?' });

    emit({ type: 'conversation_restore', conversationId: 'r1', mode: 'incremental_replay', status: 'started' });
    emit({ type: 'extension_ui_request', conversationId: 'r1', requestId: 'live', method: 'confirm', title: 'Still?' });
    emit({ type: 'extension_ui_request', conversationId: 'r1', requestId: 'live', method: 'confirm', title: 'Still?' });

    const ids = queue.all.filter((r) => r.conversationId === 'r1' || r.conversationId === 'r2').map(({ conversationId, requestId }) => [conversationId, requestId]);
    expect(ids).toEqual([
      ['r2', 'untouched'],
      ['r1', 'live'],
    ]);
  });

  it('keeps editor drafts separate from visible requests and from other conversations', () => {
    const queue = getExtensionUiQueue();
    const first = { conversationId: 'draft-a', requestId: 'same-id', method: 'editor', prefill: 'first' };
    const second = { conversationId: 'draft-b', requestId: 'same-id', method: 'editor', prefill: 'second' };
    emit({ type: 'extension_ui_request', ...first });
    emit({ type: 'extension_ui_request', ...second });
    const firstEntry = queue.all.find((entry) => entry.conversationId === first.conversationId && entry.requestId === first.requestId);
    const secondEntry = queue.all.find((entry) => entry.conversationId === second.conversationId && entry.requestId === second.requestId);
    if (!firstEntry || !secondEntry) {
      throw new Error('editor requests not queued');
    }

    queue.setEditorValue(firstEntry, 'edited first');
    queue.setEditorValue(secondEntry, 'edited second');
    expect(queue.getEditorValue(firstEntry)).toBe('edited first');
    expect(queue.getEditorValue(secondEntry)).toBe('edited second');

    emit({ type: 'extension_ui_resolved', conversationId: first.conversationId, requestId: first.requestId });
    expect(queue.getEditorValue(firstEntry)).toBe('first');
    expect(queue.getEditorValue(secondEntry)).toBe('edited second');
  });

  it('preserves an empty editor draft and drops a clean draft', () => {
    const queue = getExtensionUiQueue();
    const request = { conversationId: 'draft-empty', requestId: 'editor', method: 'editor', prefill: 'seed' };
    emit({ type: 'extension_ui_request', ...request });
    const entry = queue.all.find((candidate) => candidate.conversationId === request.conversationId && candidate.requestId === request.requestId);
    if (!entry) {
      throw new Error('editor request not queued');
    }

    queue.setEditorValue(entry, '');
    expect(queue.getEditorValue(entry)).toBe('');
    queue.setEditorValue(entry, request.prefill);
    expect(queue.getEditorValue(entry)).toBe(request.prefill);
  });

  it('prunes stale drafts only after restore completion', () => {
    const queue = getExtensionUiQueue();
    const request = { conversationId: 'draft-stale', requestId: 'editor', method: 'editor', prefill: 'seed' };
    emit({ type: 'extension_ui_request', ...request });
    const entry = queue.all.find((candidate) => candidate.conversationId === request.conversationId && candidate.requestId === request.requestId);
    if (!entry) {
      throw new Error('editor request not queued');
    }
    queue.setEditorValue(entry, 'edited');

    emit({ type: 'conversation_restore', conversationId: request.conversationId, mode: 'incremental_replay', status: 'started' });
    expect(queue.getEditorValue(entry)).toBe('edited');
    expect(queue.hasRequestForConversation(request.conversationId)).toBe(false);
    emit({ type: 'conversation_restore', conversationId: request.conversationId, mode: 'incremental_replay', status: 'completed' });
    expect(queue.getEditorValue(entry)).toBe(request.prefill);
  });

  it('retains drafts through repeated interrupted restores and keeps replayed requests', () => {
    const queue = getExtensionUiQueue();
    const request = { conversationId: 'draft-repeated', requestId: 'editor', method: 'editor', prefill: 'seed' };
    emit({ type: 'extension_ui_request', ...request });
    const entry = queue.all.find((candidate) => candidate.conversationId === request.conversationId && candidate.requestId === request.requestId);
    if (!entry) {
      throw new Error('editor request not queued');
    }
    queue.setEditorValue(entry, 'edited');

    emit({ type: 'conversation_restore', conversationId: request.conversationId, mode: 'incremental_replay', status: 'started' });
    emit({ type: 'conversation_restore', conversationId: request.conversationId, mode: 'incremental_replay', status: 'started' });
    expect(queue.getEditorValue(entry)).toBe('edited');
    emit({ type: 'extension_ui_request', ...request });
    emit({ type: 'conversation_restore', conversationId: request.conversationId, mode: 'incremental_replay', status: 'completed' });
    expect(queue.getEditorValue(entry)).toBe('edited');
  });

  it('hides a root conversation\u2019s pending dialogs while a subagent child surface is viewed', () => {
    const root = 'surface-root';
    const child = 'surface-child';
    registry.viewedSurfaceConversationId = root;
    const queue = getExtensionUiQueue();
    emit({ type: 'extension_ui_request', conversationId: root, requestId: 'ask', method: 'select', title: 'Proceed?' });
    emit({ type: 'extension_ui_request', conversationId: root, requestId: 'text', method: 'editor', title: 'Text?' });
    expect(queue.inlineCurrent?.requestId).toBe('ask');
    expect(queue.modalCurrent?.requestId).toBe('text');

    registry.viewedSurfaceConversationId = child;
    expect(queue.inlineCurrent).toBeNull();
    expect(queue.modalCurrent).toBeNull();

    registry.viewedSurfaceConversationId = root;
    expect(queue.inlineCurrent?.requestId).toBe('ask');
    expect(queue.modalCurrent?.requestId).toBe('text');
  });

  it('does not requeue a response after an intervening resolution', async () => {
    const queue = getExtensionUiQueue();
    const request = { conversationId: 'response-stale', requestId: 'editor', method: 'editor', prefill: 'seed' };
    emit({ type: 'extension_ui_request', ...request });
    const entry = queue.all.find((candidate) => candidate.conversationId === request.conversationId && candidate.requestId === request.requestId);
    if (!entry) {
      throw new Error('editor request not queued');
    }
    queue.setEditorValue(entry, 'edited');

    let rejectSend!: (reason: unknown) => void;
    transport.send.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    void queue.sendResponse(request.requestId, request.conversationId, { value: 'edited' });
    emit({ type: 'extension_ui_resolved', conversationId: request.conversationId, requestId: request.requestId });
    rejectSend(new Error('offline'));
    await Promise.resolve();
    expect(queue.hasRequestForConversation(request.conversationId)).toBe(false);
    expect(queue.getEditorValue(entry)).toBe(request.prefill);
  });

  it('does not requeue a response after restore completion', async () => {
    const queue = getExtensionUiQueue();
    const request = { conversationId: 'response-restore', requestId: 'editor', method: 'editor', prefill: 'seed' };
    emit({ type: 'extension_ui_request', ...request });
    const entry = queue.all.find((candidate) => candidate.conversationId === request.conversationId && candidate.requestId === request.requestId);
    if (!entry) {
      throw new Error('editor request not queued');
    }

    let rejectSend!: (reason: unknown) => void;
    transport.send.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    void queue.sendResponse(request.requestId, request.conversationId, { value: 'edited' });
    emit({ type: 'conversation_restore', conversationId: request.conversationId, mode: 'incremental_replay', status: 'started' });
    emit({ type: 'conversation_restore', conversationId: request.conversationId, mode: 'incremental_replay', status: 'completed' });
    rejectSend(new Error('offline'));
    await Promise.resolve();
    expect(queue.hasRequestForConversation(request.conversationId)).toBe(false);
  });

  it('requeues a replayed input when its response fails after restore completion', async () => {
    const queue = getExtensionUiQueue();
    const request = { conversationId: 'response-input', requestId: 'input', method: 'input', title: 'Name?' };
    emit({ type: 'extension_ui_request', ...request });
    emit({ type: 'conversation_restore', conversationId: request.conversationId, mode: 'incremental_replay', status: 'started' });
    emit({ type: 'extension_ui_request', ...request });

    let rejectSend!: (reason: unknown) => void;
    transport.send.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    void queue.sendResponse(request.requestId, request.conversationId, { value: 'Ada' });
    emit({ type: 'conversation_restore', conversationId: request.conversationId, mode: 'incremental_replay', status: 'completed' });
    rejectSend(new Error('offline'));
    await Promise.resolve();
    expect(queue.hasRequestForConversation(request.conversationId)).toBe(true);
  });
});
