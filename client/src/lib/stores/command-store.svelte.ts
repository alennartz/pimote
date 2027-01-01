/**
 * Reactive command store — holds the fetched command list per conversation.
 * Commands are fetched once when a conversation connects, then cached.
 */

import { SvelteMap } from 'svelte/reactivity';
import type { CommandInfo } from '@pimote/shared';

export interface CommandStore {
  /** Get the commands for a given conversation (empty array if not yet fetched). */
  getCommands(conversationId: string): Array<CommandInfo>;

  /** Store fetched commands for a conversation. */
  setCommands(conversationId: string, commands: Array<CommandInfo>): void;

  /** Remove cached commands when a conversation is closed. */
  removeConversation(conversationId: string): void;

  /** Clear all cached commands. */
  clear(): void;
}

/**
 * Create a new CommandStore instance.
 */
export function createCommandStore(): CommandStore {
  const store = new SvelteMap<string, Array<CommandInfo>>();

  return {
    getCommands(conversationId: string): Array<CommandInfo> {
      return store.get(conversationId) ?? [];
    },

    setCommands(conversationId: string, commands: Array<CommandInfo>): void {
      store.set(conversationId, commands);
    },

    removeConversation(conversationId: string): void {
      store.delete(conversationId);
    },

    clear(): void {
      store.clear();
    },
  };
}

/** Singleton command store for the app. */
export const commandStore = createCommandStore();
