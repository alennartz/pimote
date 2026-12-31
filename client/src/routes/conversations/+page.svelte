<script lang="ts">
  import ActiveConversationBar from '#lib/components/ActiveConversationBar.svelte';
  import RotationDecision from '#lib/components/RotationDecision.svelte';
  import RotationIdle from '#lib/components/RotationIdle.svelte';
  import { rotationView } from '#lib/components/rotation-view.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';

  const mobile = $derived(isMobileViewport());
  const view = $derived(rotationView());
</script>

<RotationIdle />
{#if mobile}
  <ActiveConversationBar />
{:else}
  <RotationDecision {view} />
{/if}
