<script lang="ts">
  import MobileSessionPane from '$lib/components/MobileSessionPane.svelte';
  import type { MobileSessionNavigation } from '$lib/mobile-session-navigation.js';
  import { panelStore } from '$lib/stores/panel-store.svelte.js';

  let { navigation }: { navigation: MobileSessionNavigation } = $props();
</script>

{#if panelStore.isDrawer}
  <MobileSessionPane {navigation} />
{/if}
