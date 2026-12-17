import { desktopPanes } from '#lib/desktop-panes.svelte.js';
import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';

export type HomeTarget =
  | { kind: 'task'; primary: string; id: string }
  | { kind: 'primary'; path: string; action?: 'manage' }
  | { kind: 'directory' }
  | { kind: 'workspace' }
  | { kind: 'search'; query?: string };

export const homeNavigation = $state<{ target?: HomeTarget; view?: 'tree' | 'queue'; mobileOpen: boolean; focusManager: boolean }>({ mobileOpen: false, focusManager: false });

export function showWorkspaces(target: HomeTarget): void {
  if (isMobileViewport()) {
    homeNavigation.mobileOpen = true;
  } else {
    desktopPanes.showLeft();
  }
  homeNavigation.view = 'tree';
  homeNavigation.target = target;
}

export function showManager(): void {
  homeNavigation.mobileOpen = false;
  homeNavigation.focusManager = true;
  sessionRegistry.goHome();
}
