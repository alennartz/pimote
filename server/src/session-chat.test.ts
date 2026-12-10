import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionChat } from './session-chat.js';
import { CHAT_POST, CHAT_POST_HANDLED, userMessageForPost } from './session-chat-posts.js';
import type { ChatPost } from './session-chat-posts.js';

const chats = new Set<SessionChat>();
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

function openChat(manager = SessionManager.inMemory('/project'), users = ['alice', 'bob']) {
  const requests: Array<Array<string>> = [];
  const start = vi.fn<ConstructorParameters<typeof SessionChat>[0]['start']>(async (starter, context, started) => {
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
  const chat: SessionChat = new SessionChat({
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
  });
  chats.add(chat);
  const submit = (message: string, delivery: ChatPost['delivery'] = 'steer') => chat.submit({ type: 'submit_chat_message', message, delivery }, { username: 'alice' }, () => {});
  const runNow = () => chat.requestRunNow(() => {});
  return { chat, start, requests, submit, runNow };
}

describe('chat kickoff', () => {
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
    const dir = await mkdtemp(join(tmpdir(), 'pimote-session-chat-'));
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
    const reopened = openChat(SessionManager.open(file));
    reopened.start.mockResolvedValueOnce('handled');
    expect(reopened.chat.snapshot().kickoff?.held).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reopened.start).not.toHaveBeenCalled();

    await reopened.runNow();
    expect(reopened.chat.snapshot().kickoff?.held).toBe(true);
    await reopened.runNow();
    expect(reopened.requests).toEqual([['Second start.', 'Waiting context.']]);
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
