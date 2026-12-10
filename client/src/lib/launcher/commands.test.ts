import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/stores/connection.svelte.js', () => ({
  connection: new Proxy(
    { status: 'connected', managerRoot: null, send: vi.fn(async () => ({ success: true, data: {} })) },
    {
      get(target, property) {
        return property in target ? target[property as keyof typeof target] : vi.fn();
      },
    },
  ),
}));

const { getDefaultLauncherCommands } = await import('./commands.js');
const { shortcutHelpStore } = await import('#lib/stores/shortcut-help-store.svelte.js');
const { sessionRegistry } = await import('#lib/stores/session-registry.svelte.js');
const { branchTreeStore } = await import('#lib/stores/branch-tree-store.svelte.js');

describe('launcher command catalog', () => {
  it('includes a keyboard shortcuts command that opens the cheat sheet', async () => {
    const command = getDefaultLauncherCommands().find((candidate) => candidate.id === 'view-keyboard-shortcuts');
    expect(command).toBeDefined();
    expect(command!.isAvailable?.() ?? true).toBe(true);
    expect(shortcutHelpStore.isOpen).toBe(false);
    await command!.run();
    expect(shortcutHelpStore.isOpen).toBe(true);
  });

  it('offers branch exploration only when the selected session supports it', async () => {
    sessionRegistry.addSession('launcher-tree', '/workspace', 'workspace', { harnessId: 'registered-tool', features: ['imageInput', 'treeNavigation'] });
    sessionRegistry.switchTo('launcher-tree');
    const command = getDefaultLauncherCommands().find((candidate) => candidate.id === 'open-branch-explorer')!;
    const open = vi.spyOn(branchTreeStore, 'open').mockResolvedValue(undefined);
    try {
      expect(command.isAvailable?.()).toBe(true);
      await command.run();
      expect(open).toHaveBeenCalledWith('launcher-tree');

      open.mockClear();
      sessionRegistry.sessions['launcher-tree'].features = ['imageInput'];
      expect(command.isAvailable?.()).toBe(false);
      await command.run();
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      sessionRegistry.removeSession('launcher-tree');
    }
  });

  it('keeps every command id unique', () => {
    const commands = getDefaultLauncherCommands();
    const ids = commands.map((command) => command.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
