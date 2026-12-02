import { goto } from '$app/navigation';
import { page } from '$app/state';
import { createMobileSessionNavigation } from './mobile-session-navigation.js';
import { panelStore } from './stores/panel-store.svelte.js';
import { sessionRegistry } from './stores/session-registry.svelte.js';

export const mobileSessionNavigation = createMobileSessionNavigation({
  readRoute() {
    if (!page.params.sessionId || page.params.sessionId !== sessionRegistry.viewedSessionId) {
      return null;
    }
    return { url: page.url, history: page.state.mobileSessionHistory };
  },
  navigate(url, { replace, history }) {
    void goto(url, { replaceState: replace, keepFocus: true, noScroll: true, state: { ...page.state, mobileSessionHistory: history } });
  },
  go(delta) {
    window.history.go(delta);
  },
});

panelStore.setDrawerNavigation(mobileSessionNavigation);
