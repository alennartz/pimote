<script lang="ts">
  import Clock from '@lucide/svelte/icons/clock';
  import Lock from '@lucide/svelte/icons/lock';
  import LockOpen from '@lucide/svelte/icons/lock-open';
  import RotationPanel from './RotationPanel.svelte';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { rotationView, toggleParking, type Panel } from './rotation-view.js';

  const view = $derived(rotationView());
  const current = $derived(view.current);
  let panel = $state<Panel | null>(null);
  const icon =
    'text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:ring-ring aria-pressed:bg-primary aria-pressed:text-primary-foreground flex size-8 cursor-pointer items-center justify-center rounded-full transition-colors focus-visible:ring-2 focus-visible:outline-none';
</script>

{#if current?.row}
  {@const entry = current}
  {@const row = current.row}
  {@const label = row.locked ? 'Unlock session' : 'Lock session'}
  <div data-rotation-controls class="bg-popover border-border flex items-center gap-0.5 rounded-full border p-0.5 shadow-sm">
    <button
      type="button"
      class={icon}
      aria-label={label}
      title={row.locked ? 'Unlock session' : 'Lock session to stay here after sending'}
      aria-pressed={!!row.locked}
      onclick={() => void rotation.act({ op: 'lock', sessionId: entry.id, locked: !row.locked })}
    >
      {#if row.locked}<Lock size={16} />{:else}<LockOpen size={16} />{/if}
    </button>
    {#if row.park}
      <button type="button" class={icon} aria-label="Unpark session" title="Unpark session" aria-pressed="true" onclick={() => toggleParking(row)}><Clock size={16} /></button>
    {:else}
      <button type="button" class={icon} aria-label="Park session" title="Park session" onclick={() => (panel = { kind: 'park', id: entry.id })}><Clock size={16} /></button>
    {/if}
  </div>
  <RotationPanel {view} bind:panel />
{/if}
