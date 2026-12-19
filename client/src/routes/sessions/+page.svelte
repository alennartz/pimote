<script lang="ts">
  import ActiveSessionBar from '#lib/components/ActiveSessionBar.svelte';
  import QueueDrawer from '#lib/components/QueueDrawer.svelte';
  import RotationDecision from '#lib/components/RotationDecision.svelte';
  import RotationIdle from '#lib/components/RotationIdle.svelte';
  import { rotationView } from '#lib/components/rotation-view.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';

  const mobile = $derived(isMobileViewport());
  const view = $derived(rotationView());
</script>

<div class="relative flex min-h-0 flex-1 flex-col">
  <RotationIdle />
  {#if !mobile}
    <div
      class="[&>button]:border-border [&>button]:bg-popover [&>button:hover]:bg-accent pointer-events-none absolute inset-3 z-20 flex items-end [&>*]:pointer-events-auto [&>button]:border [&>button]:shadow-md"
    >
      <QueueDrawer {view} />
    </div>
  {/if}
</div>
{#if mobile}
  <ActiveSessionBar />
{:else}
  <RotationDecision {view} />
{/if}
