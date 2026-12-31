import { afterEach, expect, it, vi } from 'vitest';
import { connection } from './connection.svelte.js';
import { conversationRegistry } from './conversation-registry.svelte.js';

afterEach(() => {
  vi.restoreAllMocks();
  conversationRegistry.removeConversation('race-investigation');
});

it('preserves a newer idle event when a reconnect snapshot finishes later', async () => {
  const conversationId = 'race-investigation';
  conversationRegistry.addConversation(conversationId, '/repo', 'repo');
  conversationRegistry.handleEvent({ type: 'agent_start', conversationId, cursor: 1 } as never);
  conversationRegistry.startBash(conversationId, { id: 'pending-bash', command: 'pwd', excludeFromContext: false });
  let releaseState!: () => void;
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_state') {
      await new Promise<void>((resolve) => {
        releaseState = resolve;
      });
      return {
        id: 'state',
        success: true,
        data: { state: { model: null, thinkingLevel: 'off', isStreaming: true, isCompacting: false, autoCompactionEnabled: false, messageCount: 0 } },
      };
    }
    if (command.type === 'get_messages') {
      return { id: 'messages', success: true, data: { messages: [] } };
    }
    if (command.type === 'get_commands') {
      return { id: 'commands', success: true, data: { commands: [] } };
    }
    return { id: 'other', success: true };
  });
  connection.onReconnected!();
  await Promise.resolve();
  conversationRegistry.handleEvent({ type: 'agent_end', conversationId, cursor: 2 } as never);
  conversationRegistry.handleEvent({ type: 'agent_settled', conversationId, cursor: 3 } as never);
  expect(conversationRegistry.conversations[conversationId].isStreaming).toBe(false);
  releaseState();
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  expect(conversationRegistry.conversations[conversationId].isStreaming).toBe(false);
  expect(conversationRegistry.conversations[conversationId].status).toBe('idle');
});
