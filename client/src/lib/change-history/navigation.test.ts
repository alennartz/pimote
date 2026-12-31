import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({
  goto: vi.fn(),
  page: { route: { id: '/change-history/[conversationId]/[historyId]' } },
}));
vi.mock('$app/navigation', () => ({ goto: app.goto }));
vi.mock('$app/state', () => ({ page: app.page }));
vi.mock('$app/paths', () => ({ resolve: (route: string, params?: { conversationId: string }) => (params ? route.replace('[conversationId]', params.conversationId) : route) }));

const { conversationRegistry } = await import('../stores/conversation-registry.svelte.js');
await import('../nav.js');

beforeEach(() => {
  app.goto.mockClear();
  conversationRegistry.conversations = {};
  conversationRegistry.adoptHomeRoute();
  conversationRegistry.selectedConversationId = null;
  conversationRegistry.addConversation('active', '/work', 'work');
});
afterEach(() => {
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
});

describe('review route conversation navigation', () => {
  it.each(['/change-history/[conversationId]/[historyId]', '/change-history/[conversationId]/[historyId]/transcript/[pointId]'])(
    'keeps %s open on shared selection while preserving explicit navigation',
    (route) => {
      app.page.route.id = route;
      conversationRegistry.applyUserConversationFacts({ order: ['active'], selectedConversationId: 'active', orderVersion: 1 });
      expect(app.goto).not.toHaveBeenCalled();
      expect(conversationRegistry.selectedConversationId).toBe('active');

      conversationRegistry.switchTo('active');
      expect(app.goto).toHaveBeenCalledWith('/conversations/active', expect.anything());
      app.goto.mockClear();
      app.page.route.id = '/';
      conversationRegistry.adoptHomeRoute();
      conversationRegistry.addConversation('other', '/work', 'work');
      conversationRegistry.applyUserConversationFacts({ order: ['active', 'other'], selectedConversationId: 'other', orderVersion: 2 });
      expect(app.goto).not.toHaveBeenCalled();
      expect(conversationRegistry.selectedConversationId).toBe('other');
      expect(conversationRegistry.viewedConversationId).toBeNull();
    },
  );
});
