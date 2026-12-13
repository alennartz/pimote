<script lang="ts">
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import Plus from '@lucide/svelte/icons/plus';
  import { Button } from '#lib/components/ui/button/index.js';
  import { openRotationLauncher } from '#lib/launcher/rotation-launcher.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { rotationView, type Panel } from './rotation-view.js';
  import RotationGroups from './RotationGroups.svelte';
  import RotationPanel from './RotationPanel.svelte';

  let panel = $state<Panel | null>(null);
  const view = $derived(rotationView());
  const next = $derived(view.groups.waiting[0] ?? view.groups.done[0]);
</script>

<div class="flex min-h-0 flex-1 overflow-y-auto px-3.5 py-5 text-center text-sm">
  <div class="m-auto w-full max-w-[440px]">
    <CircleCheck class="text-status-connected mx-auto size-9" />
    <h1 class="mt-3 mb-1 text-xl font-semibold">{next ? 'Your queue' : 'You’re caught up'}</h1>
    <p class="text-muted-foreground mb-4">{view.groups.working.length} working</p>
    {#if next}
      <Button class="h-11" onclick={() => rotation.select(next.id)}>Open next</Button>
    {:else if isMobileViewport()}
      <Button class="h-11" onclick={openRotationLauncher}><Plus /> New…</Button>
    {/if}
    {#if view.groups.parked.length}
      <div class="border-border mt-5 border-t text-left">
        <RotationGroups {view} groups={['parked']} surface="bg-background" menu={(entry, anchor) => (panel = { kind: 'actions', id: entry.id, anchor })} />
      </div>
    {/if}
  </div>
</div>
<RotationPanel {view} bind:panel />
