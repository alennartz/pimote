<script lang="ts">
  import { ScrollArea } from '../components/ui/scroll-area/index.js';
  import PatchContent from '../change-history/PatchContent.svelte';
  import CopyButton from '../components/CopyButton.svelte';

  let { source }: { source: string } = $props();
  const modes = ['unified', 'split', 'source'] as const;
  let mode = $state<(typeof modes)[number]>('unified');
  const filename = $derived(source.match(/^\+\+\+ (?:b\/)?(.+)$/m)?.[1]);
</script>

<figure class="border-border my-3 overflow-hidden rounded-lg border bg-[var(--surface-sunken)]">
  <figcaption class="text-muted-foreground flex flex-wrap items-center gap-1 px-2 py-1 text-xs">
    <span class="mr-auto truncate px-1 font-medium">{filename ?? 'Changes'}</span>
    {#each modes as choice (choice)}
      <button
        type="button"
        class="hover:text-foreground aria-pressed:text-foreground aria-pressed:bg-muted rounded-md px-2 py-1 capitalize"
        aria-pressed={mode === choice}
        onclick={() => (mode = choice)}
      >
        {choice}
      </button>
    {/each}
    <CopyButton text={source} title="Copy diff" />
  </figcaption>
  <ScrollArea orientation="both" viewportProps={{ class: 'patch-pane max-h-96', 'aria-label': filename ?? 'Changes' }}>
    {#if mode === 'source'}
      <pre><code>{source}</code></pre>
    {:else}
      <PatchContent inline patch={{ kind: 'text', patch: source }} {mode} />
    {/if}
  </ScrollArea>
</figure>
