<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotationGesture } from './rotation-gesture.js';
  import Clock from '@lucide/svelte/icons/clock';
  import Lock from '@lucide/svelte/icons/lock';
  import LockOpen from '@lucide/svelte/icons/lock-open';
  import RotationPanel from './RotationPanel.svelte';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { rotationView, toggleParking, type Panel } from './rotation-view.js';

  const id = $props.id();
  const view = $derived(rotationView());
  const current = $derived(view.current);
  let panel = $state<Panel | null>(null);
  const icon =
    'bg-foreground/[0.06] text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-ring aria-pressed:bg-primary/10 aria-pressed:text-primary flex size-8 cursor-pointer items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:outline-none';
</script>

{#if current?.row}
  {@const entry = current}
  {@const row = current.row}
  {@const label = row.locked ? 'Unlock session' : 'Lock session'}
  {#if isMobileViewport()}
    <button
      type="button"
      data-rotation-controls
      class="bg-popover border-border text-muted-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground relative z-10 flex size-11 touch-none items-center justify-center rounded-full border shadow-lg select-none [-webkit-touch-callout:none]"
      onpointerdown={(event) => event.preventDefault()}
      aria-label={label}
      aria-describedby="{id}-park"
      title={`${label} · Swipe up or hold ${row.park ? 'to unpark' : 'for parking options'}`}
      aria-pressed={!!row.locked}
      aria-haspopup={row.park ? undefined : 'dialog'}
      aria-expanded={row.park ? undefined : panel?.kind === 'park'}
      onclick={() => {
        panel = null;
        void rotation.act({ op: 'lock', sessionId: row.sessionId, locked: !row.locked });
      }}
      {@attach rotationGesture('lock', () => (panel = toggleParking(row)))}
    >
      <span id="{id}-park" class="sr-only">Swipe up, hold or press Arrow Up {row.park ? 'to unpark' : 'for parking options'}</span>
      <ChevronUp class="absolute top-0.5 size-3" />
      {#if row.locked}<Lock class="mt-1.5 size-[18px]" />{:else}<LockOpen class="mt-1.5 size-[18px]" />{/if}
    </button>
  {:else}
    <div data-rotation-controls class="flex shrink-0 items-center gap-2">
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
        <div class="flex items-center">
          <button
            type="button"
            class="{icon} rounded-r-none"
            aria-label="Park session"
            title="Park until I unpark"
            onclick={() => void rotation.act({ op: 'park', sessionId: entry.id, park: { kind: 'manual' } })}
          >
            <Clock size={16} />
          </button>
          <button
            type="button"
            class="{icon} border-border w-6 rounded-l-none border-l"
            aria-label="Parking options"
            title="Parking options"
            aria-haspopup="dialog"
            aria-expanded={panel?.kind === 'park'}
            onclick={(event) => (panel = panel?.kind === 'park' ? null : toggleParking(row, event.currentTarget))}
          >
            <ChevronDown size={14} />
          </button>
        </div>
      {/if}
    </div>
  {/if}
  <RotationPanel {view} bind:panel />
{/if}
