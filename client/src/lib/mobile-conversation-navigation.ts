type Screen = 'conversation' | 'boards' | 'agents';

// Only routes pushed by the drawer can safely travel back through this tab's history.
export interface MobileConversationHistory {
  backToChat?: 1 | 2;
}

interface Route {
  url: URL;
  history?: MobileConversationHistory;
}

interface Router {
  readRoute(): Route | null;
  navigate(url: URL, options: { replace: boolean; history?: MobileConversationHistory }): void;
  go(delta: number): void;
}

function readScreen(url: URL): Screen | null {
  const pane = url.searchParams.get('pane');
  if (pane === 'details') {
    return 'conversation';
  }
  return pane === 'conversation' || pane === 'boards' || pane === 'agents' ? pane : null;
}

function screenUrl(base: URL, screen: Screen | null): URL {
  const url = new URL(base);
  if (screen) {
    url.searchParams.set('pane', screen);
  } else {
    url.searchParams.delete('pane');
  }
  return url;
}

export function createMobileConversationNavigation(router: Router) {
  return {
    get ready(): boolean {
      return router.readRoute() !== null;
    },
    get screen(): Screen | null {
      const route = router.readRoute();
      return route ? readScreen(route.url) : null;
    },
    open(screen: Screen): void {
      const route = router.readRoute();
      if (!route) {
        return;
      }
      const current = readScreen(route.url);
      if (current === screen) {
        return;
      }
      if (current === 'boards' && screen === 'agents') {
        const backToChat = route.history?.backToChat === 1 ? 2 : undefined;
        router.navigate(screenUrl(route.url, screen), { replace: false, history: { backToChat } });
      } else if (!current) {
        router.navigate(screenUrl(route.url, screen), { replace: false, history: { backToChat: 1 } });
      }
    },
    back(): void {
      const route = router.readRoute();
      if (!route) {
        return;
      }
      const screen = readScreen(route.url);
      if (!screen) {
        return;
      }
      if (route.history) {
        router.go(-1);
      } else {
        router.navigate(screenUrl(route.url, screen === 'agents' ? 'boards' : null), { replace: true });
      }
    },
    close(): void {
      const route = router.readRoute();
      if (!route || !readScreen(route.url)) {
        return;
      }
      if (route.history?.backToChat) {
        router.go(-route.history.backToChat);
      } else {
        router.navigate(screenUrl(route.url, null), { replace: true });
      }
    },
  };
}

export type MobileConversationNavigation = ReturnType<typeof createMobileConversationNavigation>;
