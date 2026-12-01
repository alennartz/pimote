<script lang="ts">
  import MobileSessionPane from '$lib/components/MobileSessionPane.svelte';
  import { panelStore } from '$lib/stores/panel-store.svelte.js';
</script>

{#if panelStore.isDrawer}
  <MobileSessionPane />
{/if}
