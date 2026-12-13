import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';

export type HomeTarget =
  | { kind: 'tasks'; primary: string }
  | { kind: 'task'; primary: string; id: string }
  | { kind: 'primary'; path: string; action?: 'manage' }
  | { kind: 'directory' }
  | { kind: 'workspace' }
  | { kind: 'manager'; history?: boolean };

export const homeNavigation = $state<{ target?: HomeTarget }>({});

export function showHome(target: HomeTarget): void {
  homeNavigation.target = target;
  sessionRegistry.goHome();
}
