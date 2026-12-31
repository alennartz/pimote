import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PimoteResponse } from '@pimote/shared';
import { ConversationRegistry } from './conversation-registry.svelte.js';
import { connection } from './connection.svelte.js';

function accepted(orderVersion: number): PimoteResponse {
  return { id: 'reorder', success: true, data: { accepted: true, orderVersion } };
}

/** What the bar does for one flow gesture: move the chip locally, then push. */
function moveAndPushChipOrder(registry: ConversationRegistry, fromIndex: number, toIndex: number): void {
  if (registry.moveConversation(fromIndex, toIndex)) {
    registry.pushConversationOrder();
  }
}

describe('ConversationRegistry user conversation facts', () => {
  let registry: ConversationRegistry;

  beforeEach(() => {
    registry = new ConversationRegistry();
    registry.addConversation('a', '/w/alpha', 'alpha');
    registry.addConversation('b', '/w/beta', 'beta');
    registry.addConversation('c', '/w/gamma', 'gamma');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const ids = (target: ConversationRegistry) => target.activeConversations.map((conversation) => conversation.conversationId);

  describe('order projection', () => {
    it('lists the chips in the server order', () => {
      registry.applyUserConversationFacts({ order: ['c', 'a', 'b'], selectedConversationId: null, orderVersion: 3 });

      expect(ids(registry)).toEqual(['c', 'a', 'b']);
    });

    it('drops ids it does not hold and appends conversations the order omits', () => {
      registry.addConversation('fresh', '/w/fresh', 'fresh');

      registry.applyUserConversationFacts({ order: ['closed-elsewhere', 'c', 'b', 'a'], selectedConversationId: null, orderVersion: 1 });

      expect(ids(registry)).toEqual(['c', 'b', 'a', 'fresh']);
    });

    it('falls back to registration order when the order is empty', () => {
      registry.applyUserConversationFacts({ order: [], selectedConversationId: null, orderVersion: 0 });

      expect(ids(registry)).toEqual(['a', 'b', 'c']);
    });
  });

  describe('whole-order write', () => {
    it('moves the chip and pushes the full ordered id list with the last seen epoch', () => {
      const send = vi.spyOn(connection, 'send').mockResolvedValue(accepted(4));
      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: null, orderVersion: 3 });

      moveAndPushChipOrder(registry, 0, 2);

      expect(ids(registry)).toEqual(['b', 'c', 'a']);
      expect(send).toHaveBeenCalledWith({ type: 'reorder_conversations', order: ['b', 'c', 'a'], baseVersion: 3 });
    });

    it('sends nothing for a move that changes no slot', () => {
      const send = vi.spyOn(connection, 'send').mockResolvedValue(accepted(1));
      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: null, orderVersion: 1 });

      moveAndPushChipOrder(registry, 1, 1);

      expect(send).not.toHaveBeenCalled();
    });

    it('carries the epoch the accepted write returned into the next write', async () => {
      const send = vi.spyOn(connection, 'send').mockResolvedValue(accepted(5));
      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: null, orderVersion: 4 });

      moveAndPushChipOrder(registry, 0, 1);
      await Promise.resolve();
      moveAndPushChipOrder(registry, 1, 2);

      expect(send).toHaveBeenLastCalledWith({ type: 'reorder_conversations', order: ['b', 'c', 'a'], baseVersion: 5 });
    });

    it('keeps a flow gesture at one write for several passes', () => {
      const send = vi.spyOn(connection, 'send').mockResolvedValue(accepted(2));
      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: null, orderVersion: 1 });

      registry.moveConversation(0, 1);
      registry.moveConversation(1, 2);
      registry.pushConversationOrder();

      expect(ids(registry)).toEqual(['b', 'c', 'a']);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('lets the facts a refused write pushes back put the server order in charge', () => {
      vi.spyOn(connection, 'send').mockResolvedValue({ id: 'reorder', success: true, data: { accepted: false, orderVersion: 7 } });
      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: null, orderVersion: 7 });

      moveAndPushChipOrder(registry, 0, 2);
      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: null, orderVersion: 7 });

      expect(ids(registry)).toEqual(['a', 'b', 'c']);
    });
  });

  describe('follow', () => {
    beforeEach(() => {
      registry.viewedConversationId = 'a';
    });

    it('moves the view to the selection another connection made', () => {
      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: 'b', orderVersion: 1 });

      expect(registry.viewedConversationId).toBe('b');
    });

    it('answers no follow with a view_conversation of its own', () => {
      const send = vi.spyOn(connection, 'send').mockResolvedValue(accepted(1));

      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: 'b', orderVersion: 1 });

      expect(send).not.toHaveBeenCalled();
    });

    it('stays when the view already matches the selection', () => {
      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: 'a', orderVersion: 1 });

      expect(registry.viewedConversationId).toBe('a');
    });

    it('stays when the selection is a conversation this connection cannot view', () => {
      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: 'elsewhere', orderVersion: 1 });

      expect(registry.viewedConversationId).toBe('a');
    });

    it('lands a reconnecting connection on the selection', () => {
      // The connect burst carries the facts once; the client applies them once.
      registry.viewedConversationId = null;

      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: 'c', orderVersion: 9 });

      expect(registry.viewedConversationId).toBe('c');
    });

    it('keeps a history route open when a remote close removes the viewed conversation', () => {
      const toViewed = vi.fn();
      registry.setViewNavigator({ toViewed, followsSelection: () => false });

      registry.removeConversation('a', { passive: true });

      expect(registry.conversations.a).toBeUndefined();
      expect(registry.viewedConversationId).toBe('b');
      expect(toViewed).not.toHaveBeenCalled();
    });

    it('keeps a history route open when a remote replacement changes the viewed conversation', () => {
      const toViewed = vi.fn();
      registry.setViewNavigator({ toViewed, followsSelection: () => false });

      registry.replaceConversation('a', 'replacement', '/w/alpha', 'alpha', { passive: true });

      expect(registry.conversations.a).toBeUndefined();
      expect(registry.conversations.replacement).toBeDefined();
      expect(registry.viewedConversationId).toBe('replacement');
      expect(toViewed).not.toHaveBeenCalled();
    });

    it('still navigates for an explicit close while a history route is open', () => {
      const toViewed = vi.fn();
      registry.setViewNavigator({ toViewed, followsSelection: () => false });

      registry.removeConversation('a');

      expect(toViewed).toHaveBeenCalledWith('b', { replace: true });
    });

    it('selecting records the selection and tells the server with the workspace', () => {
      const send = vi.spyOn(connection, 'send').mockResolvedValue(accepted(1));

      registry.selectConversation('b');

      expect(registry.selectedConversationId).toBe('b');
      expect(send).toHaveBeenCalledWith({ type: 'view_conversation', conversationId: 'b', workspacePath: '/w/beta' });
    });
  });

  describe('attention', () => {
    it('raises none for the conversation the user selected on another connection', () => {
      registry.viewedConversationId = 'a';
      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: 'c', orderVersion: 1 });

      registry.handleEvent({ type: 'agent_settled', conversationId: 'c', cursor: 0 } as never);

      expect(registry.conversations['c'].needsAttention).toBe(false);
    });

    it('raises attention for a conversation the user is not looking at', () => {
      registry.viewedConversationId = 'a';
      registry.applyUserConversationFacts({ order: ['a', 'b', 'c'], selectedConversationId: 'c', orderVersion: 1 });

      registry.handleEvent({ type: 'agent_settled', conversationId: 'b', cursor: 0 } as never);

      expect(registry.conversations['b'].needsAttention).toBe(true);
    });
  });
});
