<script lang="ts">
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import { openRotationLauncher } from '#lib/launcher/rotation-launcher.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { rotationGesture } from './rotation-gesture.js';
  import { elapsed, queuePhases, rotationClock, rotationView, type Panel } from './rotation-view.js';
  import RotationDecision from './RotationDecision.svelte';
  import CallInterpreterButton from './CallInterpreterButton.svelte';
  import DesktopQueue from './DesktopQueue.svelte';
  import RotationPanel from './RotationPanel.svelte';

  let { desktopQueue = 'auto', home = false }: { desktopQueue?: 'auto' | 'draft'; home?: boolean } = $props();
  const id = $props.id();
  const view = $derived(rotationView());
  const queue = $derived.by(() => {
    for (const phase of queuePhases) {
      const others = view.groups[phase].filter((entry) => entry !== view.current && entry.row);
      if (others.length) {
        const label = phase === 'draft' && others.length > 1 ? 'drafts' : phase;
        return { next: others[0], label: `${others.length} ${label}` };
      }
    }
  });
  const next = $derived(queue?.next);
  let panel = $state<Panel | null>(null);

  function cycleDone() {
    panel = null;
    const { done } = view.groups;
    const index = done.findIndex((entry) => entry === view.current);
    const target = done[index + 1] ?? done[0];
    if (target && target !== view.current) rotation.select(target.id);
  }
</script>

<RotationDecision {view} />
{#if isMobileViewport()}
  <nav aria-label="Sessions" data-rotation-bar class="border-border flex shrink-0 items-center gap-px border-y px-1.5 py-px text-sm font-medium">
    {#if !home}<CallInterpreterButton variant="icon" dismiss={() => (panel = null)} />{/if}
    <button
      type="button"
      class="text-status-active"
      aria-label="Live overview"
      aria-describedby="{id}-working"
      disabled={rotation.idle}
      onclick={() => {
        panel = null;
        rotation.openOverview();
      }}
    >
      <LoaderCircle class="size-[17px]" /><span id="{id}-working">{view.groups.working.length}<span class="sr-only"> working</span></span>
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
      aria-label="Next done session"
      aria-describedby="{id}-done"
      disabled={!view.groups.done.length}
      aria-haspopup="dialog"
      aria-expanded={panel?.kind === 'done'}
      onclick={cycleDone}
      {@attach rotationGesture('bar', () => (panel = { kind: 'done' }))}
    >
      <CircleCheck class="size-[17px]" /><span id="{id}-done">{view.groups.done.length}<span class="sr-only"> done. Swipe up or press Arrow Up to open the list</span></span>
    </button>
  </nav>
  <RotationPanel {view} bind:panel onBar />
{:else if view.entries.size}
  <DesktopQueue {view} draft={desktopQueue === 'draft'} />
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
