<script lang="ts">
  import ActiveSessionBar from '#lib/components/ActiveSessionBar.svelte';
  import RotationDecision from '#lib/components/RotationDecision.svelte';
  import RotationIdle from '#lib/components/RotationIdle.svelte';
  import { rotationView } from '#lib/components/rotation-view.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';

  const mobile = $derived(isMobileViewport());
  const view = $derived(rotationView());
</script>

<RotationIdle />
{#if mobile}
  <ActiveSessionBar />
{:else}
  <RotationDecision {view} />
{/if}
