import { describe, it, expect, beforeEach } from 'vitest';
import type { CommandInfo } from '@pimote/shared';
import { createCommandStore } from './command-store.svelte.js';
import type { CommandStore } from './command-store.svelte.js';

const sampleCommands: Array<CommandInfo> = [
  { name: 'skill:brainstorm', description: 'Brainstorm ideas', hasArgCompletions: false },
  { name: 'deploy', description: 'Deploy to production', hasArgCompletions: true },
  { name: 'skill:code-review', description: 'Review code', hasArgCompletions: false },
];

describe('CommandStore', () => {
  let store: CommandStore;

  beforeEach(() => {
    store = createCommandStore();
  });

  describe('initial state', () => {
    it('returns empty array for unknown conversation', () => {
      expect(store.getCommands('nonexistent')).toEqual([]);
    });
  });

  describe('setCommands / getCommands', () => {
    it('keeps commands separate per conversation', () => {
      const otherCommands: Array<CommandInfo> = [{ name: 'test', description: 'Run tests', hasArgCompletions: false }];

      store.setCommands('conversation-1', sampleCommands);
      store.setCommands('conversation-2', otherCommands);

      expect(store.getCommands('conversation-1')).toEqual(sampleCommands);
      expect(store.getCommands('conversation-2')).toEqual(otherCommands);
    });

    it('overwrites previous commands for the same conversation', () => {
      store.setCommands('conversation-1', sampleCommands);

      const updated: Array<CommandInfo> = [{ name: 'new-cmd', description: 'New', hasArgCompletions: false }];
      store.setCommands('conversation-1', updated);

      expect(store.getCommands('conversation-1')).toEqual(updated);
    });
  });

  describe('removeConversation', () => {
    it('removes cached commands for a conversation', () => {
      store.setCommands('conversation-1', sampleCommands);
      store.removeConversation('conversation-1');
      expect(store.getCommands('conversation-1')).toEqual([]);
    });

    it('does not affect other conversations', () => {
      store.setCommands('conversation-1', sampleCommands);
      store.setCommands('conversation-2', [{ name: 'other', description: 'Other', hasArgCompletions: false }]);

      store.removeConversation('conversation-1');

      expect(store.getCommands('conversation-2')).toHaveLength(1);
    });

    it('is a no-op for unknown conversation', () => {
      expect(() => store.removeConversation('nonexistent')).not.toThrow();
    });
  });

  describe('clear', () => {
    it('removes all cached commands', () => {
      store.setCommands('conversation-1', sampleCommands);
      store.setCommands('conversation-2', [{ name: 'x', description: 'X', hasArgCompletions: false }]);

      store.clear();

      expect(store.getCommands('conversation-1')).toEqual([]);
      expect(store.getCommands('conversation-2')).toEqual([]);
    });
  });
});
