import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionUiRequestEvent, ExtensionUiResponseCommand, PimoteEvent } from '@pimote/shared';

const listeners = vi.hoisted(() => new Set<(event: PimoteEvent) => void>());
const restoreBarriers = vi.hoisted(() => new Set<(sessionId: string) => void>());
const transport = vi.hoisted(() => ({ send: vi.fn(async (_command: ExtensionUiResponseCommand) => ({ success: true })) }));
vi.mock('$lib/stores/connection.svelte.js', () => ({
  connection: {
    onEvent: (listener: (event: PimoteEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onSessionRestoreComplete: (listener: (sessionId: string) => void) => {
      restoreBarriers.add(listener);
      return () => restoreBarriers.delete(listener);
    },
    send: transport.send,
  },
}));
const registry = vi.hoisted(() => ({ viewedSurfaceSessionId: 's1' as string | null }));
vi.mock('$lib/stores/session-registry.svelte.js', () => ({ sessionRegistry: registry }));
import { getExtensionUiQueue } from './extension-ui-queue.svelte.js';

const touchedSessions = new Set<string>();

function emit(event: PimoteEvent) {
  if ('sessionId' in event && typeof event.sessionId === 'string') {
    touchedSessions.add(event.sessionId);
  }
  for (const listener of listeners) {
    listener(event);
  }
}

afterEach(() => {
  for (const sessionId of touchedSessions) {
    emit({ type: 'session_closed', sessionId });
  }
  touchedSessions.clear();
  transport.send.mockClear();
});

function questionRequest(sessionId: string): ExtensionUiRequestEvent {
  return { type: 'extension_ui_request', sessionId, requestId: 'ask', method: 'select', title: 'Choose', options: ['First', 'Second'], question: { voteCount: 0 } };
}

function resolveQuestion({ sessionId, requestId }: ExtensionUiRequestEvent): void {
  emit({ type: 'extension_ui_resolved', sessionId, requestId });
}

describe('extension question responses', () => {
  it('keeps an answered question open and refreshes the vote count in place until resolution', async () => {
    const queue = getExtensionUiQueue();
    const question = questionRequest('question-vote');
    emit(question);
    emit({ ...question, requestId: 'next', question: undefined });

    const vote = { optionIndex: 1, annotation: 'Use the second option.' };
    expect(await queue.sendResponse(question.requestId, question.sessionId, { vote })).toBe(true);
    expect(transport.send).toHaveBeenLastCalledWith({ type: 'extension_ui_response', requestId: question.requestId, sessionId: question.sessionId, vote });
    const countdown = { held: false, startedAtMs: 1000, deadlineMs: 4000 };
    emit({ ...question, question: { voteCount: 2, countdown, ownVote: vote } });
    const [first, next] = queue.all.filter((entry) => entry.sessionId === question.sessionId);
    expect(first?.requestId).toBe(question.requestId);
    expect(first?.question).toEqual({ voteCount: 2, countdown, ownVote: vote });
    expect(next?.requestId).toBe('next');

    expect(await queue.sendResponse(question.requestId, question.sessionId, { questionControl: 'finish' })).toBe(true);
    expect(queue.all.some((entry) => entry.sessionId === question.sessionId && entry.requestId === question.requestId)).toBe(true);
    resolveQuestion(question);
    expect(queue.all.filter((entry) => entry.sessionId === question.sessionId).map((entry) => entry.requestId)).toEqual(['next']);
  });

  it('keeps a local dismissal across snapshots and restore replay until the question resolves', async () => {
    const queue = getExtensionUiQueue();
    const question = questionRequest('question-dismiss');
    const { sessionId, requestId } = question;
    emit(question);
    expect(await queue.sendResponse(requestId, sessionId, { cancelled: true })).toBe(true);
    expect(transport.send).toHaveBeenLastCalledWith({ type: 'extension_ui_response', requestId, sessionId, cancelled: true });
    emit({ ...question, question: { voteCount: 1 } });
    expect(queue.hasRequestForSession(sessionId)).toBe(false);

    emit({ type: 'session_restore', sessionId, mode: 'incremental_replay', status: 'started' });
    emit({ type: 'session_restore', sessionId, mode: 'incremental_replay', status: 'completed' });
    emit({ ...question, question: { voteCount: 2 } });
    for (const barrier of restoreBarriers) {
      barrier(sessionId);
    }
    expect(queue.hasRequestForSession(sessionId)).toBe(false);
    emit({ ...question, question: { voteCount: 3 } });
    expect(queue.hasRequestForSession(sessionId)).toBe(false);

    resolveQuestion(question);
    emit(question);
    expect(queue.hasRequestForSession(sessionId)).toBe(true);
  });

  it.each(['close', 'restore'] as const)('forgets a dismissal after session %s removes the pending question', async (lifecycle) => {
    const queue = getExtensionUiQueue();
    const question = questionRequest(`question-${lifecycle}`);
    const { sessionId, requestId } = question;
    emit(question);
    await queue.sendResponse(requestId, sessionId, { cancelled: true });
    if (lifecycle === 'close') {
      emit({ type: 'session_closed', sessionId });
    } else {
      emit({ type: 'session_restore', sessionId, mode: 'incremental_replay', status: 'started' });
      emit({ type: 'session_restore', sessionId, mode: 'incremental_replay', status: 'completed' });
      for (const barrier of restoreBarriers) {
        barrier(sessionId);
      }
    }

    emit(question);
    expect(queue.hasRequestForSession(sessionId)).toBe(true);
  });

  it('restores the latest pending question when the server rejects Cancel', async () => {
    const queue = getExtensionUiQueue();
    const question = questionRequest('question-cancel-failed');
    const { sessionId, requestId } = question;
    emit(question);
    transport.send.mockResolvedValueOnce({ success: false });
    const cancelled = queue.sendResponse(requestId, sessionId, { cancelled: true });
    expect(queue.hasRequestForSession(sessionId)).toBe(false);
    emit({ ...question, question: { voteCount: 2 } });
    expect(queue.hasRequestForSession(sessionId)).toBe(false);

    expect(await cancelled).toBe(false);
    expect(queue.all.find((entry) => entry.sessionId === sessionId)?.question?.voteCount).toBe(2);
  });
});

describe('extension dialog resolution', () => {
  it('closes only the matching session and request when another observer answers', () => {
    const queue = getExtensionUiQueue();
    emit({ type: 'extension_ui_request', sessionId: 's1', requestId: 'same', method: 'confirm', title: 'Continue?' });
    emit({ type: 'extension_ui_request', sessionId: 's2', requestId: 'same', method: 'confirm', title: 'Continue?' });
    emit({ type: 'extension_ui_request', sessionId: 's1', requestId: 'other', method: 'input', title: 'Name?' });
    emit({ type: 'extension_ui_resolved', sessionId: 's1', requestId: 'same' });
    expect(queue.all.map(({ sessionId, requestId }) => [sessionId, requestId])).toEqual([
      ['s2', 'same'],
      ['s1', 'other'],
    ]);
    emit({ type: 'extension_ui_resolved', sessionId: 's1', requestId: 'missing' });
    expect(queue.all).toHaveLength(2);
  });

  it('drops a session\u2019s dialogs when a restore starts and keeps the ones the server re-sends, once', () => {
    const queue = getExtensionUiQueue();
    // Answered elsewhere while this client was offline: never re-sent.
    emit({ type: 'extension_ui_request', sessionId: 'r1', requestId: 'stale', method: 'confirm', title: 'Old?' });
    emit({ type: 'extension_ui_request', sessionId: 'r1', requestId: 'live', method: 'confirm', title: 'Still?' });
    emit({ type: 'extension_ui_request', sessionId: 'r2', requestId: 'untouched', method: 'confirm', title: 'Other?' });

    emit({ type: 'session_restore', sessionId: 'r1', mode: 'incremental_replay', status: 'started' });
    emit({ type: 'extension_ui_request', sessionId: 'r1', requestId: 'live', method: 'confirm', title: 'Still?' });
    emit({ type: 'extension_ui_request', sessionId: 'r1', requestId: 'live', method: 'confirm', title: 'Still?' });

    const ids = queue.all.filter((r) => r.sessionId === 'r1' || r.sessionId === 'r2').map(({ sessionId, requestId }) => [sessionId, requestId]);
    expect(ids).toEqual([
      ['r2', 'untouched'],
      ['r1', 'live'],
    ]);
  });

  it('keeps editor drafts separate from visible requests and from other sessions', () => {
    const queue = getExtensionUiQueue();
    const first = { sessionId: 'draft-a', requestId: 'same-id', method: 'editor', prefill: 'first' };
    const second = { sessionId: 'draft-b', requestId: 'same-id', method: 'editor', prefill: 'second' };
    emit({ type: 'extension_ui_request', ...first });
    emit({ type: 'extension_ui_request', ...second });
    const firstEntry = queue.all.find((entry) => entry.sessionId === first.sessionId && entry.requestId === first.requestId);
    const secondEntry = queue.all.find((entry) => entry.sessionId === second.sessionId && entry.requestId === second.requestId);
    if (!firstEntry || !secondEntry) {
      throw new Error('editor requests not queued');
    }

    queue.setEditorValue(firstEntry, 'edited first');
    queue.setEditorValue(secondEntry, 'edited second');
    expect(queue.getEditorValue(firstEntry)).toBe('edited first');
    expect(queue.getEditorValue(secondEntry)).toBe('edited second');

    emit({ type: 'extension_ui_resolved', sessionId: first.sessionId, requestId: first.requestId });
    expect(queue.getEditorValue(firstEntry)).toBe('first');
    expect(queue.getEditorValue(secondEntry)).toBe('edited second');
  });

  it('preserves an empty editor draft and drops a clean draft', () => {
    const queue = getExtensionUiQueue();
    const request = { sessionId: 'draft-empty', requestId: 'editor', method: 'editor', prefill: 'seed' };
    emit({ type: 'extension_ui_request', ...request });
    const entry = queue.all.find((candidate) => candidate.sessionId === request.sessionId && candidate.requestId === request.requestId);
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
    const request = { sessionId: 'draft-stale', requestId: 'editor', method: 'editor', prefill: 'seed' };
    emit({ type: 'extension_ui_request', ...request });
    const entry = queue.all.find((candidate) => candidate.sessionId === request.sessionId && candidate.requestId === request.requestId);
    if (!entry) {
      throw new Error('editor request not queued');
    }
    queue.setEditorValue(entry, 'edited');

    emit({ type: 'session_restore', sessionId: request.sessionId, mode: 'incremental_replay', status: 'started' });
    expect(queue.getEditorValue(entry)).toBe('edited');
    expect(queue.hasRequestForSession(request.sessionId)).toBe(false);
    emit({ type: 'session_restore', sessionId: request.sessionId, mode: 'incremental_replay', status: 'completed' });
    expect(queue.getEditorValue(entry)).toBe(request.prefill);
  });

  it('retains drafts through repeated interrupted restores and keeps replayed requests', () => {
    const queue = getExtensionUiQueue();
    const request = { sessionId: 'draft-repeated', requestId: 'editor', method: 'editor', prefill: 'seed' };
    emit({ type: 'extension_ui_request', ...request });
    const entry = queue.all.find((candidate) => candidate.sessionId === request.sessionId && candidate.requestId === request.requestId);
    if (!entry) {
      throw new Error('editor request not queued');
    }
    queue.setEditorValue(entry, 'edited');

    emit({ type: 'session_restore', sessionId: request.sessionId, mode: 'incremental_replay', status: 'started' });
    emit({ type: 'session_restore', sessionId: request.sessionId, mode: 'incremental_replay', status: 'started' });
    expect(queue.getEditorValue(entry)).toBe('edited');
    emit({ type: 'extension_ui_request', ...request });
    emit({ type: 'session_restore', sessionId: request.sessionId, mode: 'incremental_replay', status: 'completed' });
    expect(queue.getEditorValue(entry)).toBe('edited');
  });

  it('hides a root session\u2019s pending dialogs while a subagent child surface is viewed', () => {
    const root = 'surface-root';
    const child = 'surface-child';
    registry.viewedSurfaceSessionId = root;
    const queue = getExtensionUiQueue();
    emit({ type: 'extension_ui_request', sessionId: root, requestId: 'ask', method: 'select', title: 'Proceed?' });
    emit({ type: 'extension_ui_request', sessionId: root, requestId: 'text', method: 'editor', title: 'Text?' });
    expect(queue.inlineCurrent?.requestId).toBe('ask');
    expect(queue.modalCurrent?.requestId).toBe('text');

    registry.viewedSurfaceSessionId = child;
    expect(queue.inlineCurrent).toBeNull();
    expect(queue.modalCurrent).toBeNull();

    registry.viewedSurfaceSessionId = root;
    expect(queue.inlineCurrent?.requestId).toBe('ask');
    expect(queue.modalCurrent?.requestId).toBe('text');
  });

  it('does not requeue a response after an intervening resolution', async () => {
    const queue = getExtensionUiQueue();
    const request = { sessionId: 'response-stale', requestId: 'editor', method: 'editor', prefill: 'seed' };
    emit({ type: 'extension_ui_request', ...request });
    const entry = queue.all.find((candidate) => candidate.sessionId === request.sessionId && candidate.requestId === request.requestId);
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
    void queue.sendResponse(request.requestId, request.sessionId, { value: 'edited' });
    emit({ type: 'extension_ui_resolved', sessionId: request.sessionId, requestId: request.requestId });
    rejectSend(new Error('offline'));
    await Promise.resolve();
    expect(queue.hasRequestForSession(request.sessionId)).toBe(false);
    expect(queue.getEditorValue(entry)).toBe(request.prefill);
  });

  it('does not requeue a response after restore completion', async () => {
    const queue = getExtensionUiQueue();
    const request = { sessionId: 'response-restore', requestId: 'editor', method: 'editor', prefill: 'seed' };
    emit({ type: 'extension_ui_request', ...request });
    const entry = queue.all.find((candidate) => candidate.sessionId === request.sessionId && candidate.requestId === request.requestId);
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
    void queue.sendResponse(request.requestId, request.sessionId, { value: 'edited' });
    emit({ type: 'session_restore', sessionId: request.sessionId, mode: 'incremental_replay', status: 'started' });
    emit({ type: 'session_restore', sessionId: request.sessionId, mode: 'incremental_replay', status: 'completed' });
    rejectSend(new Error('offline'));
    await Promise.resolve();
    expect(queue.hasRequestForSession(request.sessionId)).toBe(false);
  });

  it('requeues a replayed input when its response fails after restore completion', async () => {
    const queue = getExtensionUiQueue();
    const request = { sessionId: 'response-input', requestId: 'input', method: 'input', title: 'Name?' };
    emit({ type: 'extension_ui_request', ...request });
    emit({ type: 'session_restore', sessionId: request.sessionId, mode: 'incremental_replay', status: 'started' });
    emit({ type: 'extension_ui_request', ...request });

    let rejectSend!: (reason: unknown) => void;
    transport.send.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    void queue.sendResponse(request.requestId, request.sessionId, { value: 'Ada' });
    emit({ type: 'session_restore', sessionId: request.sessionId, mode: 'incremental_replay', status: 'completed' });
    rejectSend(new Error('offline'));
    await Promise.resolve();
    expect(queue.hasRequestForSession(request.sessionId)).toBe(true);
  });
});
