import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { navigating, page } from '$app/state';
import { sessionRegistry } from './stores/session-registry.svelte.js';

/**
 * URL sync for the registry's viewed-session state.
 *
 * The registry owns which conversation is open; the URL mirrors it so browser
 * back/forward and reloads restore the same UI state (Home at `/`,
 * idle at `/sessions`, conversations at `/sessions/<id>`). Registered here so the
 * registry module itself stays free of SvelteKit imports and unit-testable.
 * Before registration (SSR/tests) the registry just skips URL updates.
 */
sessionRegistry.setViewNavigator({
  followsSelection: () => page.route.id === '/sessions/[sessionId]',
  isHome: () => page.route.id === '/',
  isIdle: () => page.route.id === '/sessions',
  canYield(parking) {
    if (navigating.to || (page.params.sessionId ?? null) !== sessionRegistry.viewedSessionId) {
      return false;
    }
    // Parking can defer an unanswered prompt, but not an answer being edited.
    const prompt = parking ? ':not([data-rotation-prompt])' : '';
    return !document.querySelector(`[data-rotation-protected], :is([role="dialog"], [role="alertdialog"], dialog[open]):not([hidden], [data-state="closed"])${prompt}`);
  },
  toIdle() {
    void goto(resolve('/sessions'), { replace: true, reset: false });
  },
  toViewed(sessionId, { replace }: { replace: boolean }) {
    const url = sessionId ? resolve('/sessions/[sessionId]', { sessionId: encodeURIComponent(sessionId) }) : resolve('/');
    void goto(url, { replace, reset: false });
  },
});
