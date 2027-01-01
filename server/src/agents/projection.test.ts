import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import type { PimoteEvent } from '../../../shared/dist/index.js';
import { transcriptEvent } from '../transcript-event.js';
import { agentProjection } from './projection.js';

type Chat = Parameters<typeof agentProjection>[0];
type Listener = Parameters<Chat['subscribe']>[0];

type Page = Awaited<ReturnType<Chat['historyPage']>>;
type Message = Page['entries'][number]['message'];
function fixture(messages: Array<Message>) {
  const subscribers = new Set<Listener>();
  const chat = {
    id: 'agent-conversation',
    folder: '/agents/Designer',
    isStreaming: true,
    settings: { model: { provider: 'test', id: 'test-model', name: 'Test' }, thinkingLevel: 'off', availableThinkingLevels: ['off'] },
    streamingMessage: undefined as Chat['streamingMessage'],
    queue: { steering: ['clarification'], followUp: [] },
    runningToolCallIds: ['tool'],
    usage: { models: {}, tools: {} },
    async totalUsage() {
      return this.usage;
    },
    async historyPage(before?: string, limit = 50, after?: string) {
      const index = (id: string) => Number(id.split('-').at(-1));
      const start = after ? index(after) : 0;
      const end = before ? index(before) - 1 : messages.length;
      const left = after ? start : Math.max(0, end - limit);
      const right = after ? Math.min(end, start + limit) : end;
      return {
        entries: messages.slice(left, right).map((message, i) => ({ id: `agent-entry-${left + i + 1}`, message })),
        before: left > 0 ? `agent-entry-${left + 1}` : undefined,
        after: right < end ? `agent-entry-${right}` : undefined,
      };
    },
    subscribe(listener: Listener) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    onClose: () => () => {},
  } satisfies Chat;
  return {
    chat,
    emit(event: Parameters<Listener>[0]) {
      for (const listener of subscribers) {
        listener(event);
      }
    },
  };
}

const question = { role: 'user', content: 'Check', timestamp: 1 } as const;
const initial = { anchor: { kind: 'tail' }, count: 1 } as const;

it('keeps a single linked transcript across concurrent opens, a tool result arriving during history load and a cold reopen', async () => {
  const call = fauxAssistantMessage(fauxToolCall('read', {}, { id: 'tool' }));
  const result = { role: 'toolResult', toolCallId: 'tool', toolName: 'read', isError: false, content: [fauxText('body'.repeat(10_000))], timestamp: 4 } as const;
  const { chat, emit } = fixture([question, call]);
  const opening = agentProjection(chat);
  const observer = agentProjection(chat);
  emit({ type: 'message_end', message: result, entryId: 'agent-entry-3' });
  const projection = await opening;
  expect(await observer).toBe(projection);
  const sync = projection.transcriptSync({ initial });
  const [user, assistant, tool] = projection.snapshot().messages;
  expect(sync).toMatchObject({
    state: { messageCount: 3, cwd: chat.folder, model: { id: 'test-model' } },
    leafId: tool.entryId,
    pendingSteeringMessages: ['clarification'],
    runningToolCallIds: ['tool'],
    window: {
      hasOlder: true,
      entries: [
        { id: assistant.entryId, parentId: user.entryId },
        { id: tool.entryId, ownerEntryId: assistant.entryId, message: { deferred: true } },
      ],
    },
  });
  const reopened = await agentProjection(fixture([question, call, result]).chat);
  expect((await reopened.history.content([sync.leafId!])).entries[0].message).toEqual(tool);
  expect((await reopened.history.window({ anchor: { kind: 'before', entryId: assistant.entryId! }, count: 1 })).entries[0].message).toEqual(user);
});

it('pages in both directions outside the retained tail and respects a historic leaf', async () => {
  const { chat } = fixture(Array.from({ length: 500 }, (_, i) => ({ ...question, content: String(i) })));
  const { snapshot, history } = await agentProjection(chat);
  const tail = snapshot();
  expect(tail.hasOlder).toBe(true);
  expect(tail.messages.length).toBeLessThan(500);
  const before = await history.window({ anchor: { kind: 'before', entryId: tail.messages[0].entryId! }, count: 3 });
  expect(before.entries).toHaveLength(3);
  expect(before.hasOlder).toBe(true);
  expect(before.hasNewer).toBe(true);
  const after = await history.window({ anchor: { kind: 'after', entryId: before.lastId! }, count: 2, leafId: tail.messages[0].entryId });
  expect(after.entries.map((e) => e.message)).toEqual(tail.messages.slice(0, 1));
  expect(after.hasNewer).toBe(false);
  const earlier = await history.window({ anchor: { kind: 'previous', role: 'user', entryId: before.firstId }, count: 1 });
  expect(earlier.anchorId).toBe(before.entries[0].parentId);
  await expect(history.content([tail.messages[0].entryId!], before.lastId)).rejects.toThrow();
});

it('correlates live prompts and deltas, snapshots a partial once, and includes non-transcript spend in turn metadata', async () => {
  const { chat, emit } = fixture([]);
  const projection = await agentProjection(chat);
  const live: Array<PimoteEvent> = [];
  projection.subscribe((event) => live.push(transcriptEvent(event, projection.history)));
  emit({ type: 'message_start', message: question, clientMessageId: 'client' });
  emit({ type: 'message_end', message: question, entryId: 'agent-entry-1', clientMessageId: 'client' });
  const partial = fauxAssistantMessage('O');
  chat.streamingMessage = partial;
  emit({ type: 'message_update', message: partial, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'O', partial } });
  const snapshot = projection.snapshot();
  expect(snapshot.messages).toHaveLength(1);
  expect(snapshot.streamingMessage?.content).toMatchObject([{ text: 'O' }]);
  expect(live).toMatchObject([
    { type: 'message_start', clientMessageId: 'client' },
    { type: 'message_end', clientMessageId: 'client', entry: { id: snapshot.messages[0].entryId, parentId: null } },
    { type: 'message_update', content: { text: 'O' }, cursor: snapshot.cursor },
  ]);
  chat.streamingMessage = undefined;
  const reply = fauxAssistantMessage('OK');
  const usage = { ...reply.usage, input: 2, totalTokens: 2, cost: { ...reply.usage.cost, input: 0.25, total: 0.25 } };
  chat.usage = { models: { assistant: usage, 'capture:provider/decision': usage }, tools: { search: usage } };
  emit({ type: 'message_end', message: reply, entryId: 'agent-entry-2' });
  emit({ type: 'turn_end', message: reply, toolResults: [] });
  expect(projection.snapshot().messages).toHaveLength(2);
  expect(live.at(-1)).toMatchObject({
    type: 'turn_end',
    meta: { durable: true, lifetimeCostUsd: 0.5, backgroundCostUsd: 0.25, usageBreakdown: { tokens: { input: 4 }, cost: { input: 0.5 } } },
  });
});
