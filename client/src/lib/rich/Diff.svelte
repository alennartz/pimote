<script lang="ts">
  import PatchContent from '../change-history/PatchContent.svelte';
  import CopyButton from '../components/CopyButton.svelte';

  let { source }: { source: string } = $props();
  const modes = ['unified', 'split', 'source'] as const;
  let mode = $state<(typeof modes)[number]>('unified');
  const filename = $derived(source.match(/^\+\+\+ (?:b\/)?(.+)$/m)?.[1]);
</script>

<figure class="border-border my-3 overflow-hidden rounded-xl border text-sm">
  <figcaption class="flex flex-wrap items-center gap-1 p-2">
    <span class="mr-auto truncate px-1 font-medium">{filename ?? 'Changes'}</span>
    {#each modes as choice (choice)}
      <button type="button" class="hover:bg-surface-hover aria-pressed:bg-muted rounded-md px-2 py-1 capitalize" aria-pressed={mode === choice} onclick={() => (mode = choice)}>
        {choice}
      </button>
    {/each}
    <CopyButton text={source} title="Copy diff" />
  </figcaption>
  <div class="patch-pane max-h-96 overflow-auto">
    {#if mode === 'source'}
      <pre><code>{source}</code></pre>
    {:else}
      <PatchContent beforeLabel="Original" afterLabel="Revised" patch={{ kind: 'text', patch: source }} {mode} />
    {/if}
  </div>
</figure>
