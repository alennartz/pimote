<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import { createHotkey, formatForDisplay } from '@tanstack/svelte-hotkeys';
  import MobileConversationActions from './MobileConversationActions.svelte';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import Clock from '@lucide/svelte/icons/clock';
  import Hand from '@lucide/svelte/icons/hand';
  import Inbox from '@lucide/svelte/icons/inbox';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { failed, resultHeld } from '#lib/subagent-view-state.js';
  import Lock from '@lucide/svelte/icons/lock';
  import LockOpen from '@lucide/svelte/icons/lock-open';
  import RotationPanel from './RotationPanel.svelte';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { parkingShortcut } from './parking-duration.js';
  import { rotationView, toggleParking, type Panel } from './rotation-view.js';

  let { onabort }: { onabort?: () => void } = $props();
  const view = $derived(rotationView());
  const row = $derived(view.current?.row);
  const shortcut = $derived(parkingShortcut(rotation.snapshot.parkMinutes));
  let panel = $state<Panel | null>(null);

  let pending = $state(false);
  const hold = $derived.by(() => {
    const node = conversationRegistry.viewedSubagentNode;
    const child = conversationRegistry.viewedSubagentAttachment;
    if (!node || !child || (!node.held && failed(node))) return;
    const parent = node.path.at(-2) ?? 'root';
    return {
      label: resultHeld(node) ? `Release to ${parent}` : node.held ? 'Release hold' : 'Hold results',
      pressed: node.held,
      icon: node.held ? Inbox : Hand,
      disabled: pending,
      async run() {
        pending = true;
        const fallback = `Could not update the hold on ${node.path.join('/')}.`;
        try {
          const response = await conversationRegistry.setSubagentHold(child.rootConversationId, node.path, node.incarnation, !node.held);
          if (!response.success) rotation.error = response.error || fallback;
        } catch {
          rotation.error = fallback;
        } finally {
          pending = false;
        }
      },
    };
  });

  function toggleLock() {
    if (row) void rotation.act({ op: 'lock', conversationId: row.conversationId, locked: !row.locked });
  }

  createHotkey(
    'Mod+L',
    (event) => {
      if (!row || (event.target instanceof Element && event.target.closest('[role="dialog"], [aria-modal="true"]'))) return;
      event.preventDefault();
      if (!event.repeat) toggleLock();
    },
    { ignoreInputs: false, ignoreDefaultPrevented: true, preventDefault: false },
  );

  createHotkey(
    'Mod+Shift+P',
    (event) => {
      if (!row || row.park || event.isComposing || (event.target instanceof Element && event.target.closest('[role="dialog"], [aria-modal="true"]'))) return;
      event.preventDefault();
      if (!event.repeat) toggleQuickPark();
    },
    { ignoreInputs: false, ignoreDefaultPrevented: true, preventDefault: false },
  );

  function toggleQuickPark() {
    if (row) void rotation.act({ op: 'park', conversationId: row.conversationId, park: row.park ? null : shortcut.park() });
  }

  const icon =
    'bg-foreground/[0.06] text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-ring aria-pressed:bg-primary/10 aria-pressed:text-primary flex size-8 cursor-pointer items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:outline-none';
</script>

{#if isMobileViewport()}
  <MobileConversationActions
    {onabort}
    {hold}
    onlock={row ? toggleLock : undefined}
    onpark={row ? toggleQuickPark : undefined}
    parkLabel={shortcut.label}
    locked={!!row?.locked}
    parked={!!row?.park}
    onparking={() => (panel = row ? toggleParking(row) : null)}
  />
{:else if row || hold}
  <div data-rotation-controls class="flex shrink-0 items-center gap-2">
    {#if row}
      {@const label = row.locked ? 'Unlock conversation' : 'Lock conversation'}
      <button
        type="button"
        class={icon}
        aria-label={label}
        title="{row.locked ? 'Unlock conversation' : 'Lock conversation to stay here after sending'} ({formatForDisplay('Mod+L')})"
        aria-pressed={!!row.locked}
        onclick={toggleLock}
      >
        {#if row.locked}<Lock size={16} />{:else}<LockOpen size={16} />{/if}
      </button>
      {#if row.park}
        <button type="button" class={icon} aria-label="Unpark conversation" title="Unpark conversation" aria-pressed="true" onclick={toggleQuickPark}><Clock size={16} /></button>
      {:else}
        <div class="flex items-center">
          <button type="button" class="{icon} rounded-r-none" aria-label={shortcut.label} title="{shortcut.label} ({formatForDisplay('Mod+Shift+P')})" onclick={toggleQuickPark}>
            <Clock size={16} />
          </button>
          <button
            type="button"
            class="{icon} border-border w-6 rounded-l-none border-l"
            aria-label="Parking options"
            title="Parking options"
            aria-haspopup="dialog"
            aria-expanded={panel?.kind === 'park'}
            onclick={(event) => (panel = !row || panel?.kind === 'park' ? null : toggleParking(row, event.currentTarget))}
          >
            <ChevronDown size={14} />
          </button>
        </div>
      {/if}
    {/if}
    {#if hold}
      <button type="button" class={icon} aria-label={hold.label} title={hold.label} aria-pressed={hold.pressed} disabled={hold.disabled} onclick={hold.run}>
        <hold.icon size={16} />
      </button>
    {/if}
  </div>
{/if}
{#if row}
  <RotationPanel {view} bind:panel />
{/if}
