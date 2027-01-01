<script lang="ts">
  import { createHotkey, formatForDisplay, type RegisterableHotkey } from '@tanstack/svelte-hotkeys';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { shortcutHelpStore } from '#lib/stores/shortcut-help-store.svelte.js';

  interface ShortcutRow {
    keys: RegisterableHotkey;
    label: string;
  }

  interface ShortcutSection {
    title: string;
    rows: ShortcutRow[];
  }

  createHotkey('?', (event) => {
    if (shortcutHelpStore.isOpen) {
      shortcutHelpStore.close();
      return;
    }
    // Never fight an open modal for the key.
    if (event.target instanceof Element && event.target.closest('[role="dialog"]') !== null) return;
    shortcutHelpStore.open();
  });

  const sections: ShortcutSection[] = [
    {
      title: 'Global',
      rows: [
        { keys: 'Mod+K', label: 'Open or close the launcher' },
        { keys: 'Mod+L', label: 'Lock or unlock the current conversation' },
        { keys: 'Mod+Shift+P', label: 'Park for the default duration' },
        { keys: '?', label: 'Show or hide this shortcut map' },
      ],
    },
    {
      title: 'Work queue (desktop)',
      rows: [
        { keys: 'ArrowLeft', label: 'From the start of the composer, focus the browser preview or queue' },
        { keys: 'ArrowUp', label: 'From the browser preview, focus the bottom queue row' },
        { keys: 'ArrowUp', label: 'Focus the row above, wrapping at the top' },
        { keys: 'ArrowDown', label: 'Focus the row below, wrapping at the bottom' },
        { keys: 'Enter', label: 'Open the focused conversation' },
        { keys: 'ArrowRight', label: 'Open options for the focused conversation' },
        { keys: 'Tab', label: 'Return to the composer' },
      ],
    },
    {
      title: 'Done actions',
      rows: [
        { keys: 'Tab', label: 'Move through the actions to the composer' },
        { keys: 'ArrowDown', label: 'Jump to the composer' },
      ],
    },
    {
      title: 'Launcher',
      rows: [
        { keys: '#', label: 'Search workspaces only' },
        { keys: '@', label: 'Search conversations only' },
        { keys: '>', label: 'Search commands only' },
        { keys: 'ArrowDown', label: 'Select the next result' },
        { keys: 'ArrowUp', label: 'Select the previous result' },
        { keys: 'Enter', label: 'Start a conversation, resume one, or run a command' },
        { keys: 'ArrowRight', label: 'Show primary or task workspace actions' },
        { keys: 'ArrowLeft', label: 'Back to search results' },
        { keys: 'Escape', label: 'Go back or close the launcher' },
      ],
    },
    {
      title: 'Workspaces',
      rows: [
        { keys: '/', label: 'Focus workspace search' },
        { keys: 'ArrowDown', label: 'Select a search result' },
        { keys: 'Escape', label: 'Deselect a result' },
        { keys: 'Enter', label: 'Open the selected result' },
        { keys: 'Mod+/', label: 'Focus workspace search while typing' },
      ],
    },
    {
      title: 'Transcript',
      rows: [
        { keys: 'Mod+F', label: 'Find in conversation' },
        { keys: 'Escape', label: 'Close find' },
        { keys: 'Alt+ArrowUp', label: 'Jump to the previous prompt' },
        { keys: 'Mod+End', label: 'Stick to the bottom' },
      ],
    },
    {
      title: 'Composer',
      rows: [
        { keys: 'Enter', label: 'While idle: send' },
        { keys: 'Mod+Enter', label: 'While Pi is idle: with next message' },
        { keys: 'Enter', label: 'While running: steer' },
        { keys: 'Mod+Enter', label: 'While running: follow up' },
        { keys: 'Shift+Enter', label: 'New line' },
        { keys: 'Tab', label: 'Accept autocomplete suggestion' },
        { keys: 'Escape', label: 'Dismiss suggestion or abort while streaming' },
        { keys: 'ArrowUp', label: 'Recall your previous message' },
        { keys: 'ArrowDown', label: 'Next message or back to your draft' },
        { keys: 'End', label: 'From history: jump straight to your draft' },
      ],
    },
  ];

  function formatShortcut(keys: RegisterableHotkey): string {
    return formatForDisplay(keys);
  }
</script>

<Dialog.Root bind:open={shortcutHelpStore.isOpen}>
  <Dialog.Content class="max-h-[80dvh] overflow-y-auto sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>Keyboard shortcuts</Dialog.Title>
      <Dialog.Description>Every Pimote shortcut in one place.</Dialog.Description>
    </Dialog.Header>
    <div class="flex flex-col gap-5">
      {#each sections as section (section.title)}
        <section>
          <h3 class="text-muted-foreground mb-1 text-xs font-medium">{section.title}</h3>
          <ul class="flex flex-col">
            {#each section.rows as row (row.keys + row.label)}
              <li class="border-border/60 flex items-center justify-between gap-4 border-b py-1.5 text-sm last:border-b-0">
                <span>{row.label}</span>
                <kbd class="bg-muted text-muted-foreground shrink-0 rounded px-1.5 py-0.5 font-mono text-xs">{formatShortcut(row.keys)}</kbd>
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    </div>
  </Dialog.Content>
</Dialog.Root>
