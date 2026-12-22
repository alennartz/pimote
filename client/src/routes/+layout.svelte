<script lang="ts">
  import './layout.css';
  import { page } from '$app/state';
  import AppShell from './AppShell.svelte';

  let { children } = $props();
</script>

{#if page.route.id === '/response'}
  {@render children()}
{:else}
  <AppShell {children} />
{/if}
