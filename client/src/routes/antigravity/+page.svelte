<script lang="ts">
  import { page } from '$app/state';
  import AntigravityChat from '#lib/components/AntigravityChat.svelte';

  const folder = $derived(page.url.searchParams.get('folder'));
</script>

<svelte:head><title>Antigravity</title></svelte:head>

{#key folder}
  <AntigravityChat {folder} />
{/key}
