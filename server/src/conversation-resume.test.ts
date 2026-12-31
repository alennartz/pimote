import type { SessionStartEvent } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import { createConversationResumeExtension, CONVERSATION_IDLE_MARKER, CONVERSATION_RESUME_MESSAGE } from './conversation-resume.js';

type Handler = (event: unknown, ctx: unknown) => void | Promise<void>;

const abortedTurn = {
  type: 'message',
  message: { role: 'assistant', content: [], stopReason: 'aborted' },
};

/**
 * A conversation whose transcript is the fake branch: `appendEntry` grows it the
 * way pi persists custom entries, so a test can see what a later load sees.
 */
function createSession(branch: Array<unknown>, options: { sessionFile?: string | null; isRuntimeTeardown?: () => boolean } = {}) {
  const handlers = new Map<string, Handler>();
  const appendEntry = vi.fn((customType: string, data?: unknown) => {
    branch.push({ type: 'custom', customType, data });
  });
  const sendMessage = vi.fn();
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    appendEntry,
    sendMessage,
  };
  const ctx = {
    sessionManager: {
      getSessionFile: () => (options.sessionFile === undefined ? '/tmp/session.jsonl' : options.sessionFile),
      getEntries: () => branch,
      getBranch: () => branch,
    },
  };
  void createConversationResumeExtension({ isRuntimeTeardown: options.isRuntimeTeardown ?? (() => false) })(pi as never);

  return {
    appendEntry,
    sendMessage,
    endTurn: () => handlers.get('agent_end')!({}, ctx),
    startSession: (reason: SessionStartEvent['reason'] = 'resume') => handlers.get('session_start')!({ type: 'session_start', reason }, ctx),
  };
}

describe('conversation resume', () => {
  it('marks a finished turn so the next load stays put', async () => {
    const session = createSession([]);

    await session.endTurn();

    expect(session.appendEntry).toHaveBeenCalledWith(CONVERSATION_IDLE_MARKER, { at: expect.any(String) });
    await session.startSession();
    expect(session.sendMessage).not.toHaveBeenCalled();
  });

  it('leaves a turn pimote aborted during teardown resumable', async () => {
    const branch: Array<unknown> = [{ type: 'message', message: { role: 'user', content: 'run the tests' } }];
    const session = createSession(branch, { isRuntimeTeardown: () => true });

    // pi records the abort and ends the run while the server is going down.
    branch.push(abortedTurn);
    await session.endTurn();
    expect(session.appendEntry).not.toHaveBeenCalled();

    // The next server start reloads this transcript.
    await session.startSession();
    expect(session.sendMessage).toHaveBeenCalledWith({ customType: CONVERSATION_RESUME_MESSAGE, content: '[conversation resumed]', display: false }, { triggerTurn: true });
  });

  it('keeps a fork from an aborted turn idle, including when it reopens', async () => {
    const branch: Array<unknown> = [{ type: 'message', message: { role: 'user', content: 'run the tests' } }, abortedTurn];
    const fork = createSession(branch);

    await fork.startSession('fork');
    expect(fork.sendMessage).not.toHaveBeenCalled();

    const reopened = createSession(branch);
    await reopened.startSession();
    expect(reopened.sendMessage).not.toHaveBeenCalled();
  });

  it('resumes a conversation whose last turn never finished', async () => {
    const session = createSession([
      { type: 'custom', customType: CONVERSATION_IDLE_MARKER, data: { at: '2026-11-16T21:36:23.896Z' } },
      { type: 'message', message: { role: 'user', content: 'continue' } },
    ]);

    await session.startSession();

    expect(session.sendMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    { prefix: '!', excludeFromContext: false },
    { prefix: '!!', excludeFromContext: true },
  ])('does not resume after an interrupted user bash command (%s)', async ({ excludeFromContext }) => {
    const session = createSession([
      { type: 'custom', customType: CONVERSATION_IDLE_MARKER, data: { at: '2026-11-16T21:36:23.896Z' } },
      {
        type: 'message',
        message: { role: 'bashExecution', command: 'sleep 30', output: '', cancelled: true, excludeFromContext },
      },
    ]);

    await session.startSession();

    expect(session.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'a session without a transcript file', sessionFile: null, branch: [] },
    { label: 'a session with no entries yet', sessionFile: '/tmp/session.jsonl', branch: [] },
  ])('does not resume $label', async ({ sessionFile, branch }) => {
    const session = createSession(branch, { sessionFile });

    await session.startSession();

    expect(session.sendMessage).not.toHaveBeenCalled();
  });
});
