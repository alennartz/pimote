// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import PendingSteeringMessages from './PendingSteeringMessages.svelte';
import { connection } from '#lib/stores/connection.svelte.js';
import { abortConversation, conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';

function setupConversation(conversationId = 's1') {
  conversationRegistry.addConversation(conversationId, `/workspace/${conversationId}`, conversationId);
  conversationRegistry.switchTo(conversationId);
  return conversationRegistry.conversations[conversationId];
}

afterEach(() => {
  vi.restoreAllMocks();
  conversationRegistry.clearSubagentRoot('s1');
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
});

describe('PendingSteeringMessages draft restoration', () => {
  it('keeps queued Agent inputs visible after Stop without offering to withdraw them', async () => {
    const conversation = setupConversation();
    conversation.durable = true;
    conversation.isStreaming = true;
    const target = document.createElement('div');
    const component = mount(PendingSteeringMessages, { target });
    const event = { type: 'queue_update' as const, conversationId: conversation.conversationId, cursor: 1, steering: ['Use blue'], followUp: ['Check it'] };
    conversationRegistry.handleEvent(event);
    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'abort', success: true });
    await abortConversation(conversation.conversationId);
    await tick();
    expect(target.textContent).toContain('Use blue');
    expect(target.textContent).toContain('Check it');
    expect(target.querySelector('button')).toBeNull();
    conversationRegistry.handleEvent({ ...event, cursor: 2, steering: [], followUp: [] });
    await tick();
    expect(target.textContent?.trim()).toBe('');
    await unmount(component);
  });

  it('pulls the selected child queue back without changing the root queue', async () => {
    const conversation = setupConversation();
    conversation.pendingSteeringMessages = ['root message'];
    conversationRegistry.handleEvent({
      type: 'subagent_view_snapshot',
      conversationId: 's1',
      childConversationId: 'child',
      path: ['worker'],
      incarnation: 'inc-1',
      viewCursor: 1,
      state: {
        conversationId: 'child',
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: true,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: 0,
      },
      messages: [],
      pendingSteeringMessages: ['queued before opening'],
    });
    conversationRegistry.selectSubagentView('s1', ['worker']);
    const target = document.createElement('div');
    const component = mount(PendingSteeringMessages, { target });
    await tick();
    expect(target.textContent).toContain('queued before opening');
    expect(target.querySelector('button')?.title).toBe('Pull back pending steering messages for editing');
    conversationRegistry.handleEvent({
      type: 'subagent_view_event',
      conversationId: 's1',
      childConversationId: 'child',
      path: ['worker'],
      incarnation: 'inc-1',
      viewCursor: 2,
      event: { type: 'queue_update', conversationId: 'child', cursor: 2, steering: ['child message'], followUp: [] },
    });
    await tick();
    expect(target.textContent).toContain('child message');
    expect(target.textContent).not.toContain('root message');
    conversationRegistry.getSubagentAttachment('s1', ['worker'])!.draftText = 'child draft';
    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'dequeue-child', success: true, data: { steering: ['child message'], followUp: [] } });
    target.querySelector('button')!.click();
    await tick();
    expect(conversationRegistry.getSubagentAttachment('s1', ['worker'])?.draftText).toBe('child message\nchild draft');
    expect(conversation.pendingSteeringMessages).toEqual(['root message']);
    await vi.waitFor(() => expect(target.textContent).not.toContain('child message'));
    await unmount(component);
  });

  it('prefixes the latest target draft when the response arrives after switching away', async () => {
    const conversation = setupConversation();
    conversation.pendingSteeringMessages = ['queued one', 'queued two'];
    conversation.draftText = 'original draft';
    let resolve!: (response: unknown) => void;
    const response = new Promise((complete) => {
      resolve = complete;
    });
    vi.spyOn(connection, 'send').mockReturnValue(response as never);

    const target = document.createElement('div');
    const component = mount(PendingSteeringMessages, { target });
    await tick();
    target.querySelector('button')!.click();
    await tick();

    const other = setupConversation('s2');
    other.draftText = 'other draft';
    conversationRegistry.conversations.s1 = { ...conversation, draftText: 'latest draft' };
    resolve({
      id: 'dequeue-1',
      success: true,
      data: { steering: ['queued one', 'queued two'], followUp: [] },
    });
    await response;
    await tick();

    expect(conversationRegistry.conversations.s1.draftText).toBe('queued one\nqueued two\nlatest draft');
    expect(conversationRegistry.conversations.s2.draftText).toBe('other draft');
    await unmount(component);
  });
});
