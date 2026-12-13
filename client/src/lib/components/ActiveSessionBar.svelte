<script lang="ts">
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import LayoutGrid from '@lucide/svelte/icons/layout-grid';
  import Lock from '@lucide/svelte/icons/lock';
  import LockOpen from '@lucide/svelte/icons/lock-open';
  import { openRotationLauncher } from '#lib/launcher/rotation-launcher.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { rotationGesture } from './rotation-gesture.js';
  import { elapsed, toggleParking, rotationClock, rotationView, type Panel } from './rotation-view.js';
  import RotationDecision from './RotationDecision.svelte';
  import RotationPanel from './RotationPanel.svelte';

  const id = $props.id();
  const view = $derived(rotationView());
  const queue = $derived.by(() => {
    for (const phase of ['waiting', 'done', 'draft'] as const) {
      const others = view.groups[phase].filter((entry) => entry !== view.current && entry.row);
      if (others.length) {
        const label = phase === 'draft' && others.length > 1 ? 'drafts' : phase;
        return { next: others[0], label: `${others.length} ${label}` };
      }
    }
  });
  const next = $derived(queue?.next);
  let panel = $state<Panel | null>(null);

  function toggle(kind: 'working' | 'done') {
    panel = panel?.kind === kind ? null : { kind };
  }
</script>

<RotationDecision {view} />
{#if isMobileViewport()}
  <nav aria-label="Sessions" data-rotation-bar class="border-border flex shrink-0 items-center gap-px border-y px-1.5 py-px text-sm font-medium">
    {#if !rotation.idle}
      <button type="button" class="text-muted-foreground" aria-label="Live overview" title="Live overview" onclick={() => rotation.openOverview()}>
        <LayoutGrid class="size-[17px]" />
      </button>
    {/if}
    <button
      type="button"
      class="text-status-active"
      aria-label="Working"
      aria-describedby="{id}-working"
      aria-haspopup="dialog"
      aria-expanded={panel?.kind === 'working'}
      onclick={() => toggle('working')}
      {@attach rotationGesture('bar', () => (panel = { kind: 'working' }))}
    >
      <LoaderCircle class="size-[17px]" /><span id="{id}-working">{view.groups.working.length}</span>
    </button>
    <button
      type="button"
      class="peek"
      data-rotation-queue
      aria-label={next ? `Next: ${next.name}` : 'New session'}
      aria-describedby={next ? `${id}-summary ${id}-gesture` : `${id}-gesture`}
      aria-haspopup="dialog"
      aria-expanded={panel?.kind === 'queue'}
      onclick={() => {
        panel = null;
        if (next) rotation.select(next.id);
        else openRotationLauncher();
      }}
      {@attach rotationGesture('bar', () => (panel = { kind: 'queue' }))}
    >
      <span class="sr-only" id="{id}-gesture">Swipe up or press Arrow Up to open the queue</span>
      {#if next?.row}
        <span id="{id}-summary" class="text-status-reconnecting max-w-full truncate text-xs">Next · {elapsed(next.row.since, $rotationClock)} · {queue?.label}</span>
        <strong class="max-w-full truncate">{next.name}</strong>
      {:else}<strong>New…</strong>{/if}
    </button>
    <button
      type="button"
      class="text-status-connected"
      aria-label="Done"
      aria-describedby="{id}-done"
      aria-haspopup="dialog"
      aria-expanded={panel?.kind === 'done'}
      onclick={() => toggle('done')}
      {@attach rotationGesture('bar', () => (panel = { kind: 'done' }))}
    >
      <CircleCheck class="size-[17px]" /><span id="{id}-done">{view.groups.done.length}</span>
    </button>
    {#if view.current?.row}
      {@const row = view.current.row}
      {@const label = row.locked ? 'Unlock session' : 'Lock session'}
      <div class="border-border mx-1 h-6 border-l"></div>
      {#key row.sessionId}
        <button
          type="button"
          class="text-muted-foreground aria-pressed:bg-secondary aria-pressed:text-foreground relative"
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
          {#if row.locked}<Lock class="mt-1.5 size-[17px]" />{:else}<LockOpen class="mt-1.5 size-[17px]" />{/if}
        </button>
      {/key}
    {/if}
  </nav>
  <RotationPanel {view} bind:panel onBar />
{/if}

<style>
  nav {
    background: color-mix(in oklab, var(--secondary) 23%, var(--background));
  }
  button {
    display: flex;
    min-height: 44px;
    min-width: 44px;
    padding: 0 6px;
    align-items: center;
    justify-content: center;
    gap: 5px;
    border-radius: var(--radius);
    touch-action: none;
    user-select: none;
    -webkit-touch-callout: none;
  }
  button:active,
  button[aria-expanded='true'] {
    background: var(--secondary);
  }
  button[aria-expanded='true'] {
    box-shadow: inset 0 2px currentColor;
  }
  .peek {
    min-width: 0;
    flex: 1;
    flex-direction: column;
    gap: 0;
    font-size: 13px;
    line-height: 17px;
  }
</style>
