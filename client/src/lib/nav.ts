import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { navigating, page } from '$app/state';
import { phone } from './phone.svelte.js';
import { conversationRegistry } from './stores/conversation-registry.svelte.js';

/**
 * URL sync for the registry's viewed-conversation state.
 *
 * The registry owns which conversation is open; the URL mirrors it so browser
 * back/forward and reloads restore the same UI state (Home at `/`,
 * idle at `/conversations`, conversations at `/conversations/<id>`). Registered here so the
 * registry module itself stays free of SvelteKit imports and unit-testable.
 * Before registration (SSR/tests) the registry just skips URL updates.
 */
conversationRegistry.setViewNavigator({
  followsSelection: () => page.route.id === '/conversations/[conversationId]',
  isIdle: () => page.route.id === '/conversations',
  canYield(parking) {
    if (navigating.to || (page.params.conversationId ?? null) !== conversationRegistry.viewedConversationId) {
      return false;
    }
    // Parking can defer an unanswered prompt, but not an answer being edited.
    const prompt = parking ? ':not([data-rotation-prompt])' : '';
    return !document.querySelector(`[data-rotation-protected], :is([role="dialog"], [role="alertdialog"], dialog[open]):not([hidden], [data-state="closed"])${prompt}`);
  },
  toIdle() {
    const state = phone.connected && page.state.phoneWorkspaces ? { phoneWorkspaces: true } : undefined;
    void goto(resolve('/conversations'), { replace: true, reset: false, state });
  },
  toViewed(conversationId, { replace }: { replace: boolean }) {
    const url = conversationId ? resolve('/conversations/[conversationId]', { conversationId: encodeURIComponent(conversationId) }) : resolve('/');
    if (phone.connected) {
      const home = page.route.id === '/';
      const peer = page.route.id === '/conversations/[conversationId]' || page.route.id === '/conversations';
      // Only traverse entries we pushed ourselves, never a sign-in redirect or deep link.
      if (!conversationId && peer && page.state.phoneWorkspaces) {
        window.history.go(-1 - (page.state.mobileConversationHistory?.backToChat ?? 0));
        return;
      }
      const phoneWorkspaces = !!conversationId && ((home && !replace) || (peer && page.state.phoneWorkspaces));
      void goto(url, { replace: replace || peer || !conversationId, reset: false, state: { phoneWorkspaces } });
      return;
    }
    void goto(url, { replace, reset: false });
  },
});
