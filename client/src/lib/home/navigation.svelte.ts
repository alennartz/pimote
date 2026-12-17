import { desktopPanes } from '#lib/desktop-panes.svelte.js';
import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';

export type HomeTarget =
  | { kind: 'task'; primary: string; id: string }
  | { kind: 'primary'; path: string; action?: 'manage' }
  | { kind: 'directory' }
  | { kind: 'workspace' }
  | { kind: 'search'; query?: string };

export const homeNavigation = $state<{ target?: HomeTarget; view?: 'tree' | 'queue'; focusManager: boolean }>({ focusManager: false });

export function showWorkspaces(target: HomeTarget): void {
  if (!isMobileViewport()) {
    desktopPanes.showLeft();
    homeNavigation.view = 'tree';
  }
  homeNavigation.target = target;
}

export function showManager(): void {
  homeNavigation.focusManager = true;
  sessionRegistry.goHome();
}
