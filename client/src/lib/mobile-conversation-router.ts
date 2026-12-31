import { goto } from '$app/navigation';
import { page } from '$app/state';
import { createMobileConversationNavigation } from './mobile-conversation-navigation.js';
import { conversationRegistry } from './stores/conversation-registry.svelte.js';

export const mobileConversationNavigation = createMobileConversationNavigation({
  readRoute() {
    if (!page.params.conversationId || page.params.conversationId !== conversationRegistry.viewedConversationId) {
      return null;
    }
    return { url: new URL(page.url.href), history: page.state.mobileConversationHistory };
  },
  navigate(url, { replace, history }) {
    void goto(url, { replace, reset: false, state: { ...page.state, mobileConversationHistory: history } });
  },
  go(delta) {
    window.history.go(delta);
  },
});
