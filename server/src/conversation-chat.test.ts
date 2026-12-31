import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationChat } from './conversation-chat.js';
import { CHAT_POST, CHAT_POST_HANDLED, userMessageForPost } from './conversation-chat-posts.js';
import type { ChatPost } from './conversation-chat-posts.js';

const chats = new Set<ConversationChat>();
const directories = new Set<string>();

afterEach(async () => {
  for (const chat of chats) {
    chat.close();
  }
  chats.clear();
  vi.useRealTimers();
  for (const path of directories) {
    await rm(path, { recursive: true, force: true });
  }
  directories.clear();
});

function openChat(manager = SessionManager.inMemory('/project'), users = ['alice', 'bob'], options: Partial<ConstructorParameters<typeof ConversationChat>[0]> = {}) {
  const requests: Array<Array<string>> = [];
  const start = vi.fn<ConstructorParameters<typeof ConversationChat>[0]['start']>(async (starter, context, started) => {
    requests.push([starter.message, ...context.map(({ content }) => String(content))]);
    started();
    for (const message of [userMessageForPost(starter), ...context]) {
      if (message.submission) {
        const entryId = manager.appendMessage(message, message.submission);
        chat.persistMessage(entryId, message, message.submission);
      }
    }
    return 'started';
  });
  const chat: ConversationChat = new ConversationChat({
    connectedUsers: () => users,
    busy: () => false,
    streaming: () => false,
    admit: async (action) => action(),
    readBranch: () => manager.getBranch(),
    savePost: (post) => manager.appendCustomEntry(CHAT_POST, post, { persist: true }),
    markHandled: (id) => {
      manager.appendCustomEntry(CHAT_POST_HANDLED, id, { persist: true });
    },
    start,
    nextTurnMessage: userMessageForPost,
    queue: async () => 'idle',
    nativeQueueIds: () => [],
    recall: () => false,
    publishChat: () => {},
    publishMessage: () => {},
    ...options,
  });
  chats.add(chat);
  const submit = (message: string, delivery: ChatPost['delivery'] = 'steer', username = 'alice') =>
    chat.submit({ type: 'submit_chat_message', message, delivery }, { username }, () => {});
  const runNow = () => chat.requestRunNow(() => {});
  return { chat, start, requests, submit, runNow };
}

describe('chat typing hold', () => {
  it('keeps a batch paused until every user clears or expires, including users who leave', async () => {
    vi.useFakeTimers();
    const users = ['alice', 'bob', 'charlie', 'dana'];
    const { chat, submit, requests } = openChat(undefined, users);
    for (const username of ['bob', 'charlie', 'dana']) {
      chat.setTyping(username, true);
    }
    await submit('Start the run.');
    const kickoff = chat.snapshot().kickoff!;
    const remaining = kickoff.deadlineMs - kickoff.startedAtMs;
    expect(chat.snapshot().typingUsers).toEqual(['bob', 'charlie', 'dana']);
    expect(kickoff).toMatchObject({ held: true, autoHeld: true, manualHeld: false, pausedAtMs: Date.now() });

    users.splice(3, 1);
    chat.publishSnapshot();
    await vi.advanceTimersByTimeAsync(19_000);
    chat.setTyping('bob', true);
    chat.setTyping('charlie', false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(chat.snapshot().typingUsers).toEqual(['bob']);
    expect(chat.snapshot().kickoff?.pausedAtMs).toBe(kickoff.pausedAtMs);
    await vi.advanceTimersByTimeAsync(18_999);
    expect(requests).toEqual([]);
    expect(chat.snapshot().kickoff?.held).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(chat.snapshot().typingUsers ?? []).toEqual([]);
    expect(chat.snapshot().kickoff).toMatchObject({ held: false, autoHeld: false, deadlineMs: kickoff.deadlineMs + 39_000, startedAtMs: kickoff.startedAtMs + 39_000 });
    expect(chat.snapshot().kickoff?.pausedAtMs).toBeUndefined();
    await vi.advanceTimersByTimeAsync(remaining - 1);
    expect(requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toEqual([['Start the run.']]);
  });

  it('expires typing while the conversation cannot admit a run', async () => {
    vi.useFakeTimers();
    const { chat, submit, requests } = openChat(undefined, undefined, {
      busy: () => true,
      admit: async () => {
        throw new Error('Admission is blocked');
      },
    });
    await submit('Start the run.');
    chat.setTyping('bob', true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(chat.snapshot().typingUsers ?? []).toEqual([]);
    expect(chat.snapshot().kickoff).toMatchObject({ held: false, autoHeld: false });
    expect(requests).toEqual([]);
  });

  it('keeps a named manual hold after typing expires and lets its countdown reach zero', async () => {
    vi.useFakeTimers();
    const { chat, submit, requests } = openChat();
    await submit('Start the run.');
    await vi.advanceTimersByTimeAsync(500);
    chat.setTyping('bob', true);
    chat.hold(true, 'alice');
    await vi.advanceTimersByTimeAsync(25_000);
    expect(chat.snapshot().kickoff).toMatchObject({ held: true, manualHeld: true, heldBy: 'alice', autoHeld: false });
    expect(requests).toEqual([]);
    chat.hold(false, 'bob');
    expect(chat.snapshot().kickoff?.heldBy).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toEqual([['Start the run.']]);
  });

  it('keeps typing independent from manual release and adds contribution time to the frozen clock', async () => {
    vi.useFakeTimers();
    const { chat, submit, requests } = openChat(undefined, ['alice', 'bob', 'charlie']);
    await submit('Start the run.');
    chat.setTyping('bob', true);
    chat.setTyping('charlie', true);
    chat.hold(true, 'alice');
    chat.hold(false, 'alice');
    expect(chat.snapshot().kickoff).toMatchObject({ held: true, manualHeld: false, autoHeld: true });
    expect(chat.snapshot().kickoff?.heldBy).toBeUndefined();
    const deadline = chat.snapshot().kickoff!.deadlineMs;
    await vi.advanceTimersByTimeAsync(10_000);
    chat.setTyping('bob', false);
    await submit('More context.', 'nextTurn', 'bob');
    expect(chat.snapshot().typingUsers).toEqual(['charlie']);
    expect(chat.snapshot().kickoff?.deadlineMs).toBe(deadline + 600);
    expect(requests).toEqual([]);
    chat.setTyping('charlie', false);
    expect(chat.snapshot().kickoff?.deadlineMs).toBe(deadline + 600 + 10_000);
    const remaining = chat.snapshot().kickoff!.deadlineMs - Date.now();
    await vi.advanceTimersByTimeAsync(remaining);
    expect(requests).toEqual([['Start the run.', 'More context.']]);
  });

  it('lets Run now override manual and all typing holds', async () => {
    vi.useFakeTimers();
    const { chat, submit, requests, runNow } = openChat(undefined, ['alice', 'bob', 'charlie']);
    await submit('Start the run.');
    chat.hold(true, 'alice');
    for (const username of ['alice', 'bob', 'charlie']) {
      chat.setTyping(username, true);
    }
    await runNow();
    expect(requests).toEqual([['Start the run.']]);
    expect(chat.snapshot().kickoff).toBeUndefined();
    expect(chat.snapshot().typingUsers ?? []).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(requests).toEqual([['Start the run.']]);
  });

  it('rejects stale automatic admission when a user starts typing', async () => {
    vi.useFakeTimers();
    const admissions: Array<() => Promise<void>> = [];
    const { chat, submit, requests } = openChat(undefined, undefined, {
      admit: (action) =>
        new Promise((resolve, reject) => {
          admissions.push(async () => {
            try {
              resolve(await action());
            } catch (error) {
              reject(error);
            }
          });
        }),
    });
    await submit('Start the run.');
    await vi.advanceTimersByTimeAsync(chat.snapshot().kickoff!.deadlineMs - Date.now());
    chat.setTyping('bob', true);
    await admissions.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toEqual([]);
    chat.setTyping('bob', false);
    await vi.advanceTimersByTimeAsync(0);
    await admissions.shift()!();
    expect(requests).toEqual([['Start the run.']]);
  });
});

describe('chat kickoff', () => {
  it('dispatches once per author when Pi starts the shared batch, not on post, hold release or failed preflight', async () => {
    vi.useFakeTimers();
    const rotationDispatch = vi.fn<(users: ReadonlyArray<string>) => void>();
    const rotationPending = vi.fn();
    const { chat, submit, start, runNow } = openChat(undefined, ['alice', 'bob', 'reader'], { rotationDispatch, rotationPending });
    await submit('Background.', 'nextTurn', 'bob');
    expect(rotationPending).toHaveBeenLastCalledWith(true);
    await submit('Start.');
    chat.hold(true, 'reader');
    await submit('One more detail.', 'nextTurn');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rotationDispatch).not.toHaveBeenCalled();

    start.mockRejectedValueOnce(new Error('No model'));
    chat.hold(false, 'reader');
    await vi.advanceTimersByTimeAsync(0);
    expect(chat.snapshot().kickoff?.error).toBe('No model');
    expect(rotationDispatch).not.toHaveBeenCalled();
    expect(rotationPending).toHaveBeenLastCalledWith(true);

    await submit('For later.', 'nextTurn', 'reader');
    await runNow();
    expect(rotationDispatch).toHaveBeenCalledTimes(1);
    expect([...rotationDispatch.mock.calls[0][0]].sort()).toEqual(['alice', 'bob']);
    expect(rotationPending).toHaveBeenLastCalledWith(true);
    await submit('Next batch.', 'steer', 'reader');
    await runNow();
    expect(rotationDispatch).toHaveBeenLastCalledWith(['reader']);
    expect(rotationPending).toHaveBeenLastCalledWith(false);
  });

  it('freezes a failed batch for explicit retry and stages later posts separately', async () => {
    vi.useFakeTimers();
    const { chat, submit, start, requests, runNow } = openChat();
    start.mockRejectedValueOnce(new Error('Model is unavailable'));
    await submit('First context.', 'nextTurn');
    await submit('Start the batch.');
    await vi.advanceTimersByTimeAsync(10_000);

    expect(chat.snapshot().kickoff?.error).toBe('Model is unavailable');
    expect(chat.blocksReap).toBe(true);
    await submit('Later context.', 'nextTurn');
    await submit('Later start.');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(requests).toEqual([]);
    await runNow();
    expect(requests).toEqual([['Start the batch.', 'First context.']]);
    expect(chat.snapshot().kickoff?.held).toBe(true);
    await runNow();
    expect(requests).toEqual([
      ['Start the batch.', 'First context.'],
      ['Later start.', 'Later context.'],
    ]);
    expect(chat.snapshot().kickoff).toBeUndefined();
    expect(chat.blocksReap).toBe(false);
  });

  it('keeps a held batch inert on reopen and preserves the next starter after handled input', async () => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), 'pimote-conversation-chat-'));
    directories.add(dir);
    const session = SessionManager.create(dir, dir);
    const first = openChat(session);
    await first.submit('Waiting context.', 'nextTurn');
    await first.submit('Handled command.');
    await first.submit('Second start.');
    first.chat.close();
    const file = session.getSessionFile();
    if (!file) {
      throw new Error('Expected a session file');
    }
    const rotationDispatch = vi.fn();
    const reopened = openChat(SessionManager.open(file), undefined, { rotationDispatch });
    reopened.start.mockResolvedValueOnce('handled');
    expect(reopened.chat.snapshot().kickoff).toMatchObject({ held: true, manualHeld: true, autoHeld: false });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reopened.start).not.toHaveBeenCalled();

    await reopened.runNow();
    expect(rotationDispatch).not.toHaveBeenCalled();
    expect(reopened.chat.snapshot().kickoff?.held).toBe(true);
    await reopened.runNow();
    expect(reopened.requests).toEqual([['Second start.', 'Waiting context.']]);
    expect(rotationDispatch).toHaveBeenCalledExactlyOnceWith(['alice']);
  });

  it('starts a solo send immediately after rewind and includes waiting context', async () => {
    vi.useFakeTimers();
    const manager = SessionManager.inMemory('/project');
    const { chat, submit, requests } = openChat(manager, ['alice', 'alice']);
    await submit('Original prompt.');
    const postEntry = manager.getBranch().find((entry) => entry.type === 'custom' && entry.customType === CHAT_POST);
    if (!postEntry) {
      throw new Error('Expected a saved chat post');
    }
    manager.branch(postEntry.id);
    chat.resetBranch();
    requests.length = 0;

    await submit('More context.', 'nextTurn');
    expect(requests).toEqual([]);
    await submit('New prompt.');

    expect(requests).toEqual([['New prompt.', 'Original prompt.', 'More context.']]);
    expect(chat.snapshot().kickoff).toBeUndefined();
  });

  it('retries only posts Pi did not save before settlement', async () => {
    vi.useFakeTimers();
    const { chat, start, submit, runNow, requests } = openChat();
    start.mockImplementationOnce(async (post, _context, started) => {
      started();
      chat.persistMessage('saved-entry', userMessageForPost(post), post.submission);
      return 'started';
    });
    await submit('First start.');
    await submit('Still waiting.', 'nextTurn');
    await submit('Second start.');
    await runNow();
    expect(chat.blocksReap).toBe(true);

    chat.settle();
    expect(chat.snapshot().kickoff?.held).toBe(true);
    await runNow();
    expect(requests).toEqual([['Second start.', 'Still waiting.']]);
    expect(chat.blocksReap).toBe(false);
  });

  it('returns only unpersisted legacy-startup context after settlement', async () => {
    const { chat, submit } = openChat();
    await submit('First context.', 'nextTurn');
    await submit('Second context.', 'nextTurn');
    const staged = chat.contextForDirectPrompt();
    if (!staged?.length) {
      throw new Error('Expected staged context');
    }
    chat.registerStartingPosts(staged);
    chat.persistMessage('saved-entry', userMessageForPost(staged[0]), staged[0].submission);
    chat.settle();
    expect(chat.contextForDirectPrompt()?.map(({ message }) => message)).toEqual(['Second context.']);
  });

  it('adds only the new post time when a held countdown already reached zero', async () => {
    vi.useFakeTimers();
    const { chat, submit, requests } = openChat();
    await submit('Start now.');
    chat.hold(true);
    await vi.advanceTimersByTimeAsync(7000);
    await submit('Extra context.', 'nextTurn');
    expect(chat.snapshot().kickoff?.deadlineMs).toBe(Date.now() + 600);
    chat.hold(false);
    await vi.advanceTimersByTimeAsync(599);
    expect(requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toEqual([['Start now.', 'Extra context.']]);
  });
});
