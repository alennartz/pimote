import { beforeEach, describe, expect, it, vi } from 'vitest';

const navigation = vi.hoisted(() => ({
  goto: vi.fn(),
  navigator: null as null | { toIdle(): void; toViewed(conversationId: string | null, options: { replace: boolean }): void; followsSelection?(): boolean },
  phone: { connected: false },
  page: { route: { id: '/' }, state: { phoneWorkspaces: false } },
}));

vi.mock('./phone.svelte.js', () => ({ phone: navigation.phone }));
vi.mock('$app/navigation', () => ({ goto: navigation.goto }));
vi.mock('$app/state', () => ({ page: navigation.page }));
vi.mock('$app/paths', () => ({
  resolve: (route: string, params?: { conversationId: string }) => (params ? route.replace('[conversationId]', params.conversationId) : route),
}));
vi.mock('./stores/conversation-registry.svelte.js', () => ({
  conversationRegistry: {
    setViewNavigator(navigator: typeof navigation.navigator) {
      navigation.navigator = navigator;
    },
  },
}));

await import('./nav.js');

beforeEach(() => {
  navigation.goto.mockClear();
  navigation.phone.connected = false;
  navigation.page.state.phoneWorkspaces = false;
  vi.unstubAllGlobals();
  navigation.page.route.id = '/';
});

describe('view navigation', () => {
  it.each(['/', '/conversations', '/change-history/[conversationId]/[historyId]', '/change-history/[conversationId]/[historyId]/transcript/[pointId]'])(
    'does not follow passive conversation changes on %s',
    (route) => {
      navigation.page.route.id = route;
      expect(navigation.navigator?.followsSelection?.()).toBe(false);
    },
  );

  it('follows passive conversation changes on a conversation route', () => {
    navigation.page.route.id = '/conversations/[conversationId]';
    expect(navigation.navigator?.followsSelection?.()).toBe(true);
  });

  it.each([
    ['conversation-id', '/conversations/conversation-id'],
    ['space /?#%', '/conversations/space%20%2F%3F%23%25'],
    ['日本語', '/conversations/%E6%97%A5%E6%9C%AC%E8%AA%9E'],
  ])('navigates to the encoded conversation URL for %s', (conversationId, url) => {
    navigation.navigator?.toViewed(conversationId, { replace: false });

    expect(navigation.goto).toHaveBeenCalledWith(url, {
      replace: false,
      reset: false,
    });
  });

  it('keeps one conversation level above workspaces on the phone without backing out of a deep link', () => {
    const go = vi.fn();
    vi.stubGlobal('window', { history: { go } });
    navigation.phone.connected = true;
    const visit = (id: string | null) => navigation.navigator?.toViewed(id, { replace: false });
    visit('one');
    expect(navigation.goto).toHaveBeenLastCalledWith('/conversations/one', expect.objectContaining({ replace: false, state: { phoneWorkspaces: true } }));
    navigation.page.route.id = '/conversations/[conversationId]';
    navigation.page.state.phoneWorkspaces = true;
    visit('two');
    expect(navigation.goto).toHaveBeenLastCalledWith('/conversations/two', expect.objectContaining({ replace: true, state: { phoneWorkspaces: true } }));
    navigation.navigator?.toIdle();
    expect(navigation.goto).toHaveBeenLastCalledWith('/conversations', expect.objectContaining({ replace: true, state: { phoneWorkspaces: true } }));
    navigation.page.route.id = '/conversations';
    visit(null);
    expect(go).toHaveBeenCalledWith(-1);
    navigation.page.state.phoneWorkspaces = false;
    visit(null);
    expect(navigation.goto).toHaveBeenLastCalledWith('/', expect.objectContaining({ replace: true }));
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('replaces the current history entry when requested', () => {
    navigation.navigator?.toViewed('conversation-id', { replace: true });

    expect(navigation.goto).toHaveBeenCalledWith('/conversations/conversation-id', {
      replace: true,
      reset: false,
    });
  });

  it.each([null, ''])('navigates home when the viewed conversation is %s', (conversationId) => {
    navigation.navigator?.toViewed(conversationId, { replace: false });

    expect(navigation.goto).toHaveBeenCalledWith('/', {
      replace: false,
      reset: false,
    });
  });
});
