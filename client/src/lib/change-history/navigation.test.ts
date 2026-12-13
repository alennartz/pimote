import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({
  goto: vi.fn(),
  page: { route: { id: '/change-history/[sessionId]/[historyId]' } },
}));
vi.mock('$app/navigation', () => ({ goto: app.goto }));
vi.mock('$app/state', () => ({ page: app.page }));
vi.mock('$app/paths', () => ({ resolve: (route: string, params?: { sessionId: string }) => (params ? route.replace('[sessionId]', params.sessionId) : route) }));

const { sessionRegistry } = await import('../stores/session-registry.svelte.js');
await import('../nav.js');

beforeEach(() => {
  app.goto.mockClear();
  sessionRegistry.sessions = {};
  sessionRegistry.adoptHomeRoute();
  sessionRegistry.selectedSessionId = null;
  sessionRegistry.addSession('active', '/work', 'work');
});
afterEach(() => {
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
});

describe('review route session navigation', () => {
  it.each(['/change-history/[sessionId]/[historyId]', '/change-history/[sessionId]/[historyId]/transcript/[pointId]'])(
    'keeps %s open on shared selection while preserving explicit navigation',
    (route) => {
      app.page.route.id = route;
      sessionRegistry.applyUserSessionFacts({ order: ['active'], selectedSessionId: 'active', orderVersion: 1 });
      expect(app.goto).not.toHaveBeenCalled();
      expect(sessionRegistry.selectedSessionId).toBe('active');

      sessionRegistry.switchTo('active');
      expect(app.goto).toHaveBeenCalledWith('/sessions/active', expect.anything());
      app.goto.mockClear();
      app.page.route.id = '/';
      sessionRegistry.adoptHomeRoute();
      sessionRegistry.addSession('other', '/work', 'work');
      sessionRegistry.applyUserSessionFacts({ order: ['active', 'other'], selectedSessionId: 'other', orderVersion: 2 });
      expect(app.goto).not.toHaveBeenCalled();
      expect(sessionRegistry.selectedSessionId).toBe('other');
      expect(sessionRegistry.viewedSessionId).toBeNull();
    },
  );
});
