import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contentText, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import type { FauxResponseFactory, UserMessage } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { ChatCommand, ChatDelivery, PimoteAgentMessage, ConversationChatSnapshot } from '@pimote/shared';
import { SEND_TOOL } from './fixture.js';
import { createRoundTrip, drive, until } from './harness.js';
import type { FixtureCall } from './fixture.js';
import type { RoundTrip } from './harness.js';
import type { ConversationSurface, ConversationSurfaceOptions } from '../../../server/src/conversation-surface.js';

const fixtures = new Set<RoundTrip>();
const directories = new Set<string>();

async function openChat(users = ['alice'], sessionManager?: SessionManager, sendToClient?: ConversationSurfaceOptions['sendToClient']) {
  const trip = await createRoundTrip({ sessionManager, connectedUsers: () => users, sendToClient, fakeDate: true });
  fixtures.add(trip);
  const { surface } = trip;
  const command = (username: string, input: ChatCommand) => drive(surface.dispatch(input, { clientId: `${username}-browser`, username }), input.type);
  const submit = (username: string, message: string, delivery: ChatDelivery = 'steer') => command(username, { type: 'submit_chat_message', message, delivery });
  return { trip, surface, command, submit };
}

async function closeChat(trip: RoundTrip) {
  fixtures.delete(trip);
  await trip.dispose();
}

function chatSnapshot(surface: ConversationSurface): ConversationChatSnapshot {
  const chat = surface.snapshot().chat;
  if (!chat) {
    throw new Error('the conversation surface did not expose chat state');
  }
  return chat;
}

function userRows(messages: ReadonlyArray<PimoteAgentMessage>) {
  return messages.flatMap((row) =>
    row.role === 'user'
      ? [{ text: row.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join(''), username: row.username, submissionId: row.submissionId }]
      : [],
  );
}

function observeReply(requests: Array<Array<string>>, reply: string): FauxResponseFactory {
  return (context) => {
    requests.push(context.messages.flatMap((message) => (message.role === 'user' ? [contentText(message.content, '')] : [])));
    return fauxAssistantMessage(reply);
  };
}

async function runWaitingOnTool(trip: RoundTrip, replies: Array<FauxResponseFactory>): Promise<FixtureCall> {
  const id = 'work-in-progress';
  trip.root.faux.setResponses([fauxAssistantMessage([fauxToolCall(SEND_TOOL, { to: 'worker', message: 'Check the build.' }, { id })], { stopReason: 'toolUse' }), ...replies]);
  await trip.prompt('Check the build.');
  await until(() => trip.fixture.call(id) !== undefined, 'the tool to start');
  const call = trip.fixture.call(id);
  if (!call) {
    throw new Error('the tool did not start');
  }
  return call;
}

afterEach(async () => {
  for (const trip of fixtures) {
    await closeChat(trip);
  }
  for (const dir of directories) {
    await rm(dir, { recursive: true, force: true });
  }
  directories.clear();
  vi.restoreAllMocks();
});

describe('conversation chat contract', () => {
  it('publishes one participant per connected username without delaying a solo send', async () => {
    const connected = ['alice', 'alice'];
    const { trip, surface, submit } = await openChat(connected);
    const requests: Array<Array<string>> = [];
    trip.root.faux.setResponses([observeReply(requests, 'Done.')]);
    expect(surface.sync().snapshot?.chat?.participants).toEqual(['alice']);

    await submit('alice', 'Run the checks.');
    expect(chatSnapshot(surface).kickoff).toBeUndefined();
    await trip.idle();
    expect(requests.map((messages) => messages.at(-1))).toEqual([expect.stringContaining('Run the checks.')]);

    connected.push('bob');
    expect(surface.sync().snapshot?.chat?.participants).toEqual(expect.arrayContaining(['alice', 'bob']));
    connected.pop();
    expect(surface.sync().snapshot?.chat?.participants).toEqual(['alice']);
  });

  it('shows the idle batch in post order and waits at zero when held', async () => {
    const users = ['alice', 'bob'];
    const { trip, surface, submit, command } = await openChat(users);
    const requests: Array<Array<string>> = [];
    trip.root.faux.setResponses([observeReply(requests, 'Done.')]);
    const starter = 'Run all the checks.';
    const addition = 'Please include tests for the new settings page.';

    await submit('alice', starter);
    const initial = chatSnapshot(surface).kickoff;
    expect(initial?.held).toBe(false);
    await submit('bob', addition, 'nextTurn');
    const extended = chatSnapshot(surface).kickoff;
    expect(extended!.deadlineMs - initial!.deadlineMs).toBe(2400);
    expect(userRows(surface.snapshot().messages).map(({ text, username }) => [text, username])).toEqual([
      [starter, 'alice'],
      [addition, 'bob'],
    ]);
    expect(chatSnapshot(surface).pending).toEqual([]);
    const idlePost = userRows(surface.snapshot().messages)[0];
    expect(idlePost.submissionId).toBeTruthy();
    await expect(command('alice', { type: 'recall_chat_message', submissionId: idlePost.submissionId! })).rejects.toThrow();

    await command('bob', { type: 'set_chat_hold', held: true });
    users.splice(0);
    await vi.advanceTimersByTimeAsync(extended!.deadlineMs - Date.now() + 10);
    expect(requests).toHaveLength(0);
    users.push('alice');
    expect(surface.sync().snapshot?.chat?.kickoff).toMatchObject({ held: true, deadlineMs: extended!.deadlineMs });

    await command('alice', { type: 'set_chat_hold', held: false });
    await until(() => requests.length > 0, 'the held batch to start');
    await trip.idle();
    expect(requests).toEqual([[expect.stringContaining(starter), expect.stringContaining(addition)]]);
  });

  it('caps shared wait time and lets Run now start a held batch immediately', async () => {
    const { trip, surface, submit, command } = await openChat(['alice', 'bob']);
    const requests: Array<Array<string>> = [];
    trip.root.faux.setResponses([observeReply(requests, 'Done.')]);
    const starter = Array.from({ length: 300 }, () => 'word').join(' ');
    await submit('alice', starter);
    const remaining = chatSnapshot(surface).kickoff!.deadlineMs - Date.now();
    expect(remaining).toBeGreaterThan(59_900);
    expect(remaining).toBeLessThanOrEqual(60_000);

    await command('bob', { type: 'set_chat_hold', held: true });
    expect(requests).toHaveLength(0);
    await command('alice', { type: 'run_chat_now' });
    await trip.idle();
    expect(requests).toEqual([[expect.stringContaining(starter)]]);
    expect(chatSnapshot(surface).kickoff).toBeUndefined();
  });

  it('starts an unheld shared batch on schedule after everyone disconnects', async () => {
    const users = ['alice', 'bob'];
    const { trip, surface, submit } = await openChat(users);
    const requests: Array<Array<string>> = [];
    trip.root.faux.setResponses([observeReply(requests, 'Done.'), observeReply(requests, 'Solo again.')]);
    await submit('alice', 'Run the checks.');
    const deadline = chatSnapshot(surface).kickoff!.deadlineMs;
    users.splice(0);
    await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
    expect(requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => requests.length > 0, 'the countdown to start the run');
    await trip.idle();
    expect(requests).toEqual([[expect.stringContaining('Run the checks.')]]);

    users.push('bob');
    await submit('bob', 'Run another check.');
    expect(chatSnapshot(surface).kickoff).toBeUndefined();
    await trip.idle();
    expect(requests.at(-1)?.at(-1)).toContain('Run another check.');
  });

  it('keeps the native steer order and never drains next-run context into the running queues', async () => {
    const { trip, surface, submit } = await openChat();
    const requests: Array<Array<string>> = [];
    const call = await runWaitingOnTool(
      trip,
      ['Steered A.', 'Steered B.', 'Followed up.', 'Started fresh.'].map((reply) => observeReply(requests, reply)),
    );
    await submit('alice', 'Steer A.');
    await submit('alice', 'Follow-up C.', 'followUp');
    await submit('alice', 'Steer B.');
    await submit('alice', 'Fresh context D.', 'nextTurn');
    expect(userRows(surface.snapshot().messages).map(({ text }) => text)).not.toContain('Steer A.');
    call.complete('Build checked.');
    await trip.idle();
    expect(requests.map((messages) => messages.at(-1))).toEqual([
      expect.stringContaining('Steer A.'),
      expect.stringContaining('Steer B.'),
      expect.stringContaining('Follow-up C.'),
    ]);
    expect(requests.flat().join('\n')).not.toContain('Fresh context D.');

    await submit('alice', 'Fresh kickoff E.');
    await trip.idle();
    expect(requests.at(-1)?.slice(-2)).toEqual([expect.stringContaining('Fresh kickoff E.'), expect.stringContaining('Fresh context D.')]);
  });

  it('recovers a solo sender’s still-queued chat text on Abort, not posted context', async () => {
    const { trip, surface, submit } = await openChat();
    await runWaitingOnTool(trip, []);
    await submit('alice', 'Steer.', 'steer');
    await surface.dispatch({ type: 'steer', message: 'Direct steer.' }, { clientId: 'alice-browser' });
    await submit('alice', 'Another steer.', 'steer');
    await submit('alice', 'Follow up.', 'followUp');
    await submit('alice', 'Next run.', 'nextTurn');

    const drafts = await drive(surface.dispatch({ type: 'abort' }, { clientId: 'alice-browser', username: 'alice' }), 'abort with queued chat');

    expect(drafts).toEqual({ steering: ['Steer.', 'Direct steer.', 'Another steer.'], followUp: ['Follow up.'] });
    expect(chatSnapshot(surface).pending).toEqual([]);
    expect(userRows(surface.snapshot().messages).map(({ text }) => text)).toContain('Next run.');
  });

  it('recovers cleared chat only to its sending tab, including a peer that reconnects', async () => {
    const delivered = vi.fn<NonNullable<ConversationSurfaceOptions['sendToClient']>>().mockReturnValue(false);
    const { trip, surface, submit } = await openChat(['alice', 'bob'], undefined, delivered);
    await runWaitingOnTool(trip, []);
    await submit('bob', 'Same text.');
    await submit('alice', 'Same text.');
    await submit('bob', 'Peer follow-up.', 'followUp');

    const drafts = await drive(surface.dispatch({ type: 'abort' }, { clientId: 'alice-browser', username: 'alice' }), 'abort with peer chat');

    expect(drafts).toEqual({ steering: ['Same text.'], followUp: [] });
    expect(delivered.mock.calls.map(([clientId]) => clientId)).toEqual(['bob-browser']);
    delivered.mockClear().mockReturnValue(true);
    surface.restoreQueuedDrafts('alice-browser');
    surface.restoreQueuedDrafts('bob-browser');
    surface.restoreQueuedDrafts('bob-browser');
    expect(delivered.mock.calls).toEqual([
      ['bob-browser', { type: 'queued_drafts_restored', conversationId: trip.conversationId, steering: ['Same text.'], followUp: ['Peer follow-up.'] }],
    ]);
  });

  it('recalls only an author’s submission when two people send identical steers', async () => {
    const { trip, surface, submit, command } = await openChat(['alice', 'bob']);
    const requests: Array<Array<string>> = [];
    const call = await runWaitingOnTool(trip, [observeReply(requests, 'Steered.')]);
    const text = 'Check the warnings.';
    await submit('alice', text);
    await submit('bob', text);
    const [mine, theirs] = chatSnapshot(surface).pending;
    expect(mine).toMatchObject({ username: 'alice', message: text });
    expect(theirs).toMatchObject({ username: 'bob', message: text });
    expect(mine.submissionId).not.toBe(theirs.submissionId);

    await expect(command('alice', { type: 'recall_chat_message', submissionId: theirs.submissionId })).rejects.toThrow();
    await command('alice', { type: 'recall_chat_message', submissionId: mine.submissionId });
    call.complete('Build checked.');
    await trip.idle();
    const delivered = userRows(surface.sync().snapshot!.messages).filter((row) => row.text === text);
    expect(delivered).toEqual([{ text, username: 'bob', submissionId: theirs.submissionId }]);
    expect(requests.at(-1)?.at(-1)).toContain(text);
    expect(requests.at(-1)?.join('\n')).toContain('bob');
    await expect(command('bob', { type: 'recall_chat_message', submissionId: theirs.submissionId })).rejects.toThrow();
  });

  it('reopens a post made before the first run and does not replay it after delivery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pimote-chat-reopen-'));
    directories.add(dir);
    const first = await openChat(['alice'], SessionManager.create(dir, join(dir, 'sessions')));
    const text = 'Context for the next run.';
    await first.submit('alice', text, 'nextTurn');
    const rows = userRows(first.surface.snapshot().messages);
    expect(rows).toEqual([{ text, username: 'alice', submissionId: expect.any(String) }]);
    expect(first.trip.root.faux.state.callCount).toBe(0);
    const file = first.trip.root.session.sessionFile;
    if (!file) {
      throw new Error('the posted session has no transcript file');
    }
    await closeChat(first.trip);

    const persisted = SessionManager.open(file);
    expect(persisted.buildSessionContext().messages.filter((message) => message.role === 'user')).toEqual([]);
    const restored = await openChat(['bob'], persisted);
    expect(userRows(restored.surface.sync().snapshot!.messages)).toEqual(rows);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(restored.trip.root.faux.state.callCount).toBe(0);

    const requests: Array<Array<string>> = [];
    restored.trip.root.faux.setResponses([observeReply(requests, 'Done.')]);
    await restored.submit('bob', 'Start the run.');
    await restored.trip.idle();
    expect(requests).toEqual([[expect.stringContaining('Start the run.'), expect.stringContaining(text)]]);
    await closeChat(restored.trip);

    const after = await openChat(['bob'], SessionManager.open(file));
    const delivered = userRows(after.surface.sync().snapshot!.messages);
    expect(delivered.map((row) => [row.text, row.username])).toEqual([
      [text, 'alice'],
      ['Start the run.', 'bob'],
    ]);
    expect(delivered[0].submissionId).toBe(rows[0].submissionId);
  });
});

describe('Pi kickoff contract', () => {
  it('accepts a startup batch of ordinary user messages alongside the starting prompt', async () => {
    const { trip } = await openChat();
    const requests: Array<Array<string>> = [];
    trip.root.faux.setResponses([observeReply(requests, 'Done.')]);
    const nextTurnMessages: Array<UserMessage> = [{ role: 'user', content: 'Staged context.', timestamp: Date.now() }];
    const options = { expandPromptTemplates: false, nextTurnMessages };
    await drive(trip.root.session.prompt('Start the run.', options), 'the kickoff batch to finish');

    expect(requests).toEqual([['Start the run.', 'Staged context.']]);
    expect(trip.root.session.sessionManager.buildSessionContext().messages.flatMap((message) => (message.role === 'user' ? [contentText(message.content, '')] : []))).toEqual([
      'Start the run.',
      'Staged context.',
    ]);
  });
});
