import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';

export type HomeTarget =
  | { kind: 'task'; primary: string; id: string }
  | { kind: 'primary'; path: string; action?: 'manage' }
  | { kind: 'directory' }
  | { kind: 'agents' }
  | { kind: 'workspace' }
  | { kind: 'search'; query?: string };

export type ConversationDialog = { kind: 'agent' | 'team' } | { kind: 'manage'; id: string };

export const homeNavigation = $state<{ target?: HomeTarget; focusManager: boolean; agents: boolean; dialog?: ConversationDialog }>({ focusManager: false, agents: false });

export function showWorkspaces(target: HomeTarget): void {
  homeNavigation.target = target;
}

export function showManager(): void {
  homeNavigation.focusManager = true;
  conversationRegistry.goHome();
}
