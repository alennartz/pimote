<script lang="ts">
  import Clock from '@lucide/svelte/icons/clock';
  import Lock from '@lucide/svelte/icons/lock';
  import LockOpen from '@lucide/svelte/icons/lock-open';
  import * as Popover from '#lib/components/ui/popover/index.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import RotationParking from './RotationParking.svelte';
  import { rotationView, toggleParking } from './rotation-view.js';

  const current = $derived(rotationView().current);
  let open = $state(false);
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
      <Popover.Root bind:open>
        <Popover.Trigger class={icon} aria-label="Park session" title="Park session"><Clock size={16} /></Popover.Trigger>
        <Popover.Content
          side="top"
          align="end"
          sideOffset={8}
          collisionPadding={8}
          aria-label="Park session"
          class="max-h-[var(--bits-popover-content-available-height)] w-96 max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain p-2 text-sm"
        >
          <RotationParking {entry} dismiss={() => (open = false)} />
        </Popover.Content>
      </Popover.Root>
    {/if}
  </div>
{/if}
