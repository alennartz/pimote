import { beforeEach, describe, expect, it, vi } from 'vitest';

const navigation = vi.hoisted(() => ({
  goto: vi.fn(),
  navigator: null as null | { toIdle(): void; toViewed(sessionId: string | null, options: { replace: boolean }): void; followsSelection?(): boolean },
  phone: { connected: false },
  page: { route: { id: '/' }, state: { phoneWorkspaces: false } },
}));

vi.mock('./phone.svelte.js', () => ({ phone: navigation.phone }));
vi.mock('$app/navigation', () => ({ goto: navigation.goto }));
vi.mock('$app/state', () => ({ page: navigation.page }));
vi.mock('$app/paths', () => ({
  resolve: (route: string, params?: { sessionId: string }) => (params ? route.replace('[sessionId]', params.sessionId) : route),
}));
vi.mock('./stores/session-registry.svelte.js', () => ({
  sessionRegistry: {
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
  it.each(['/', '/sessions', '/change-history/[sessionId]/[historyId]', '/change-history/[sessionId]/[historyId]/transcript/[pointId]'])(
    'does not follow passive session changes on %s',
    (route) => {
      navigation.page.route.id = route;
      expect(navigation.navigator?.followsSelection?.()).toBe(false);
    },
  );

  it('follows passive session changes on a session route', () => {
    navigation.page.route.id = '/sessions/[sessionId]';
    expect(navigation.navigator?.followsSelection?.()).toBe(true);
  });

  it.each([
    ['session-id', '/sessions/session-id'],
    ['space /?#%', '/sessions/space%20%2F%3F%23%25'],
    ['日本語', '/sessions/%E6%97%A5%E6%9C%AC%E8%AA%9E'],
  ])('navigates to the encoded session URL for %s', (sessionId, url) => {
    navigation.navigator?.toViewed(sessionId, { replace: false });

    expect(navigation.goto).toHaveBeenCalledWith(url, {
      replace: false,
      reset: false,
    });
  });

  it('keeps one session level above workspaces on the phone without backing out of a deep link', () => {
    const go = vi.fn();
    vi.stubGlobal('window', { history: { go } });
    navigation.phone.connected = true;
    const visit = (id: string | null) => navigation.navigator?.toViewed(id, { replace: false });
    visit('one');
    expect(navigation.goto).toHaveBeenLastCalledWith('/sessions/one', expect.objectContaining({ replace: false, state: { phoneWorkspaces: true } }));
    navigation.page.route.id = '/sessions/[sessionId]';
    navigation.page.state.phoneWorkspaces = true;
    visit('two');
    expect(navigation.goto).toHaveBeenLastCalledWith('/sessions/two', expect.objectContaining({ replace: true, state: { phoneWorkspaces: true } }));
    navigation.navigator?.toIdle();
    expect(navigation.goto).toHaveBeenLastCalledWith('/sessions', expect.objectContaining({ replace: true, state: { phoneWorkspaces: true } }));
    navigation.page.route.id = '/sessions';
    visit(null);
    expect(go).toHaveBeenCalledWith(-1);
    navigation.page.state.phoneWorkspaces = false;
    visit(null);
    expect(navigation.goto).toHaveBeenLastCalledWith('/', expect.objectContaining({ replace: true }));
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('replaces the current history entry when requested', () => {
    navigation.navigator?.toViewed('session-id', { replace: true });

    expect(navigation.goto).toHaveBeenCalledWith('/sessions/session-id', {
      replace: true,
      reset: false,
    });
  });

  it.each([null, ''])('navigates home when the viewed session is %s', (sessionId) => {
    navigation.navigator?.toViewed(sessionId, { replace: false });

    expect(navigation.goto).toHaveBeenCalledWith('/', {
      replace: false,
      reset: false,
    });
  });
});
