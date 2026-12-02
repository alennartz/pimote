import type { AgentPath } from './subagent-view-state.js';

export type MobileSessionSubview = 'details' | { agent: AgentPath };
type Screen = 'overview' | MobileSessionSubview;

// Present only when the pane pushed a parent entry. A direct link has no parent in this tab.
export interface MobileSessionHistory {
  backToChat?: 1 | 2;
}

interface Route {
  url: URL;
  history?: MobileSessionHistory;
}

interface Router {
  readRoute(): Route | null;
  navigate(url: URL, options: { replace: boolean; history?: MobileSessionHistory }): void;
  go(delta: number): void;
}

function readScreen(url: URL): Screen | null {
  switch (url.searchParams.get('pane')) {
    case 'session':
      return 'overview';
    case 'details':
      return 'details';
    case 'agent': {
      const agent = url.searchParams.get('agent')?.split('/');
      return agent?.every(Boolean) ? { agent } : 'overview';
    }
    default:
      return null;
  }
}

function screenUrl(base: URL, screen: Screen | null): URL {
  const url = new URL(base);
  url.searchParams.delete('pane');
  url.searchParams.delete('agent');
  if (screen === 'overview') {
    url.searchParams.set('pane', 'session');
  } else if (screen === 'details') {
    url.searchParams.set('pane', 'details');
  } else if (screen) {
    url.searchParams.set('pane', 'agent');
    url.searchParams.set('agent', screen.agent.join('/'));
  }
  return url;
}

export function createMobileSessionNavigation(router: Router) {
  return {
    get ready(): boolean {
      return router.readRoute() !== null;
    },
    get screen(): Screen | null {
      const route = router.readRoute();
      return route ? readScreen(route.url) : null;
    },
    open(): void {
      const route = router.readRoute();
      if (!route || readScreen(route.url)) {
        return;
      }
      router.navigate(screenUrl(route.url, 'overview'), { replace: false, history: { backToChat: 1 } });
    },
    openSubview(subview: MobileSessionSubview): void {
      const route = router.readRoute();
      if (!route || readScreen(route.url) !== 'overview') {
        return;
      }
      const history: MobileSessionHistory = route.history?.backToChat === 1 ? { backToChat: 2 } : {};
      router.navigate(screenUrl(route.url, subview), { replace: false, history });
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
        router.navigate(screenUrl(route.url, screen === 'overview' ? null : 'overview'), { replace: true });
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

export type MobileSessionNavigation = ReturnType<typeof createMobileSessionNavigation>;
