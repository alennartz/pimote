<script lang="ts">
  import NativeVisual from '../components/NativeVisual.svelte';
  import type { ResolveVisual } from './blocks.js';

  let { ref, resolve }: { ref: string; resolve: ResolveVisual } = $props();
  const visual = $derived(resolve(ref));
</script>

{#if visual}
  <NativeVisual {visual} />
{:else}
  <p class="text-muted-foreground text-sm">Chart unavailable · {ref}</p>
{/if}
