import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { RotationFacts } from '../rotation-facts.js';
import { summarizeWorkspaceActivity } from '../workspace-live-activity.js';
import { AgentActivity } from './activity.js';
import { agentConversationId } from './id.js';
import type { AgentChat } from './runtime.js';

it('lists a pinned conversation when cold and follows the run through continuations, unload and restart', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'agent-activity-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'facts.json');
  const facts = new RotationFacts(file, vi.fn());
  const id = agentConversationId(folder);
  const chat = {
    id,
    folder,
    isStreaming: false,
    requestDone: false,
    subscribe: vi.fn<AgentChat['subscribe']>(() => vi.fn()),
    onClose: vi.fn<AgentChat['onClose']>(() => vi.fn()),
  };
  const activity = new AgentActivity<typeof chat>(facts);
  expect(activity.info(folder, 'Pat')).toMatchObject({ id, name: 'Pat', durable: true, archived: false, liveStatus: null, messageCount: 0 });
  expect(activity.listLiveConversations()).toHaveLength(0);
  activity.track(chat, 0);
  activity.track(chat, 0);
  expect(facts.get(id)?.phase).toBe('draft');
  const emit = chat.subscribe.mock.calls[0][0];
  emit({ type: 'agent_start' });
  emit({ type: 'message_end', message: { role: 'user', content: 'Check this', timestamp: Date.now() } });
  emit({ type: 'agent_end', messages: [], willRetry: false });
  expect(facts.get(id)?.phase).toBe('working');
  expect(activity.info(folder, 'Pat', ['Alice'])).toMatchObject({ liveStatus: 'working', messageCount: 1, openUsers: ['Alice'] });
  emit({ type: 'agent_settled', aborted: false });
  expect(summarizeWorkspaceActivity(activity.listLiveConversations().map(({ slotState }) => slotState))).toEqual({
    workspaceActiveConversationCount: 1,
    workspaceActiveStatus: 'attention',
  });
  expect(facts.get(id)?.phase).toBe('waiting');
  chat.onClose.mock.calls[0][0]();
  expect(activity.listLiveConversations()).toHaveLength(0);
  await facts.flush();
  const restored = new RotationFacts(file, vi.fn());
  await restored.load();
  expect(new AgentActivity(restored).info(folder, 'Pat')).toEqual({ ...activity.info(folder, 'Pat'), liveStatus: null, messageCount: 1 });
  expect(restored.get(id)).toEqual(facts.get(id));
  restored.recordAgent(id, folder, 'waiting', 246);
  const revision = restored.get(id)?.revision;
  const reopened = new AgentActivity<typeof chat>(restored);
  reopened.track(chat, 200);
  expect(reopened.info(folder, 'Pat').messageCount).toBe(246);
  expect(restored.get(id)?.revision).toBe(revision);
});
