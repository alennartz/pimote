import { beforeEach, describe, expect, it, vi } from 'vitest';

const navigation = vi.hoisted(() => ({
  goto: vi.fn(),
  navigator: null as null | { toViewed(sessionId: string | null, options: { replace: boolean }): void; followsSelection?(): boolean },
  page: { route: { id: '/' } },
}));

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
  navigation.page.route.id = '/';
});

describe('view navigation', () => {
  it.each(['/change-history/[sessionId]/[historyId]', '/change-history/[sessionId]/[historyId]/transcript/[pointId]'])('does not follow passive session changes on %s', (route) => {
    navigation.page.route.id = route;
    expect(navigation.navigator?.followsSelection?.()).toBe(false);
  });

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
      replaceState: false,
      keepFocus: true,
      noScroll: true,
    });
  });

  it('replaces the current history entry when requested', () => {
    navigation.navigator?.toViewed('session-id', { replace: true });

    expect(navigation.goto).toHaveBeenCalledWith('/sessions/session-id', {
      replaceState: true,
      keepFocus: true,
      noScroll: true,
    });
  });

  it.each([null, ''])('navigates home when the viewed session is %s', (sessionId) => {
    navigation.navigator?.toViewed(sessionId, { replace: false });

    expect(navigation.goto).toHaveBeenCalledWith('/', {
      replaceState: false,
      keepFocus: true,
      noScroll: true,
    });
  });
});
